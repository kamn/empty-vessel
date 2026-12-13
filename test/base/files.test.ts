import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { myStart, withLock } from "../../src/base/files"

test("withLock removes its own lock afterwards, but never a lock someone else holds by then", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-lock-"))
  const path = join(dir, "memory.md"), lock = `${path}.lock`

  await Effect.runPromise(withLock(path, Effect.sync(() => { expect(existsSync(lock)).toBe(true) })))
  expect(existsSync(lock)).toBe(false)

  // While held, another process takes the lock (as one that judged it stale would): releasing leaves theirs.
  await Effect.runPromise(withLock(path, Effect.sync(() => { writeFileSync(lock, JSON.stringify({ pid: 1, startedAt: "x", token: "someone else" })) })))
  expect(readFileSync(lock, "utf8")).toContain("someone else")
})

const old = (file: string) => utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))

test("a lock older than 30s is waited for while its holder is alive, not broken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-lock-"))
  const path = join(dir, "memory.md"), order: string[] = []

  const slow = withLock(path, Effect.gen(function* () {
    old(`${path}.lock`) // this process holds it, so its holder is alive
    yield* Effect.sleep("300 millis")
    order.push("slow done")
  }))
  const next = Effect.andThen(Effect.sleep("50 millis"), withLock(path, Effect.sync(() => { order.push("next") })))
  await Effect.runPromise(Effect.all([slow, next], { concurrency: 2 }))

  expect(order).toEqual(["slow done", "next"])
})

test("a crashed holder's lock is broken once, and 20 racing writers lose no update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-lock-"))
  const path = join(dir, "count"), lock = `${path}.lock`
  writeFileSync(path, "0")
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: `not ${myStart()}`, token: "dead" }))
  old(lock)

  const bump = withLock(path, Effect.promise(async () => {
    const n = Number(readFileSync(path, "utf8"))
    await Bun.sleep(1)
    writeFileSync(path, String(n + 1))
  }))
  await Effect.runPromise(Effect.all(Array.from({ length: 20 }, () => bump), { concurrency: "unbounded" }))

  expect(readFileSync(path, "utf8")).toBe("20")
  expect(existsSync(lock)).toBe(false)
})
