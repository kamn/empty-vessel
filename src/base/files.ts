import { execFileSync } from "node:child_process"
import { closeSync, openSync, readSync } from "node:fs"
import { appendFile, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises"
import { dirname } from "node:path"
import { Effect } from "effect"

// Files shared by several empty-vessel processes at once (sessions in different repos, the reviewer).

// Write a whole file so readers see the old version or the new one, never half: write a temp file, then rename
// it over the real one (a rename is all-or-nothing on the same disk).
export const writeAtomic = (path: string, text: string) =>
  Effect.promise(async () => {
    await mkdir(dirname(path), { recursive: true })
    const temp = `${path}.${crypto.randomUUID()}.tmp` // unique even for two writes in the same millisecond
    await Bun.write(temp, text)
    await rename(temp, path)
  })

const STALE_MS = 30_000 // a lock this old is checked: is its holder still running?
const WAIT_MS = 50, GIVE_UP_MS = 30_000

// The lock's holder, as written by withLock; undefined for a lock still being written or from an older version.
const holderOf = (text: string): Owner | undefined => {
  try {
    const held = JSON.parse(text) as Partial<Owner>
    return typeof held.pid === "number" && typeof held.startedAt === "string" ? held as Owner : undefined
  } catch { return undefined }
}

// Remove `lock` if it still holds `seen`. One waiter at a time breaks it (under `<lock>.break`), so two waiters can't
// both break one lock, the second removing the fresh lock the first just took.
// ponytail: a `.break` older than STALE_MS is from a waiter that crashed mid-break and is removed check-then-remove;
// that crash lasts milliseconds, so two waiters racing on it is not handled.
const breakLock = async (lock: string, seen: string) => {
  const guard = `${lock}.break`
  try {
    await (await open(guard, "wx")).close()
  } catch {
    const age = await stat(guard).then((s) => Date.now() - s.mtimeMs, () => 0)
    if (age > STALE_MS) await rm(guard, { force: true })
    return
  }

  try {
    if ((await readFile(lock, "utf8").catch(() => undefined)) === seen) await rm(lock, { force: true })
  } finally {
    await rm(guard, { force: true })
  }
}

// Run `use` while holding `<path>.lock`, so read → change → write by two processes can't lose one's change.
// The lock is a file created with "fail if it exists", holding its holder ({ pid, startedAt }) and a token of its own.
// A lock older than STALE_MS is broken only if its holder is gone (crashed); a live holder, however slow, is waited for.
// It's removed afterwards, even if `use` fails, but only if it still holds this token.
// A live holder keeping it past GIVE_UP_MS fails the caller (a defect naming that pid) rather than writing without it.
export const withLock = <A, E, R>(path: string, use: Effect.Effect<A, E, R>) => {
  const lock = `${path}.lock`
  const token = crypto.randomUUID()
  const acquire = Effect.promise(async () => {
    await mkdir(dirname(lock), { recursive: true })
    let holder: Owner | undefined

    for (const started = Date.now(); Date.now() - started < GIVE_UP_MS; await Bun.sleep(WAIT_MS)) {
      try {
        const file = await open(lock, "wx")
        await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: myStart(), token }))
        await file.close()
        return undefined
      } catch {}

      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0)
      if (age <= STALE_MS) continue
      const seen = await readFile(lock, "utf8").catch(() => undefined)
      if (seen === undefined) continue
      holder = holderOf(seen)
      if (!holder || processStart(holder.pid) !== holder.startedAt) await breakLock(lock, seen)
    }

    return `${lock} is held by a live process (pid ${holder?.pid ?? "unknown"}) for over ${GIVE_UP_MS / 1000}s`
  }).pipe(Effect.flatMap((stuck) => stuck ? Effect.die(new Error(stuck)) : Effect.void))
  const release = () => Effect.promise(async () => {
    const text = await readFile(lock, "utf8").catch(() => "")
    if ((holderOf(text) as { token?: string } | undefined)?.token === token) await rm(lock, { force: true })
  })

  return Effect.acquireUseRelease(acquire, () => use, release)
}

// One line per change to a shared file (what, why, from where), so an automatic change can be found and undone.
// Small appends of one line don't interleave, so no lock is needed.
export const appendHistory = (path: string, entry: Readonly<Record<string, unknown>>) =>
  Effect.promise(() => mkdir(dirname(path), { recursive: true }).then(() => appendFile(path, `${JSON.stringify({ ...entry, ts: Date.now() })}\n`)))

// When process `pid` started, as `ps` prints it (the same text each time for one process), or undefined if there's no
// such process. With the pid, it names one process even after the pid is reused.
export const processStart = (pid: number): string | undefined => {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C" } }).trim() || undefined
  } catch { return undefined }
}
let ownStart: string | undefined
// This process's start, as processStart gives it (asked once).
export const myStart = () => (ownStart ??= processStart(process.pid) ?? "unknown")

// An owner lease (KTD8): `path` names the one process that owns something, as { pid, startedAt }. Taking it succeeds
// (undefined) when nobody holds it, or its holder is gone: its pid is dead, is this process, or now belongs to a process
// that started at another time. Otherwise it gives the live holder, and leaves the lease as it was.
// The check and the write happen under withLock, so two processes taking a dead holder's lease at once can't both win.
export type Owner = { readonly pid: number; readonly startedAt: string }
export const takeLease = (path: string) =>
  withLock(path, Effect.gen(function* () {
    const held = yield* Effect.promise(() => readFile(path, "utf8").then((t) => JSON.parse(t) as Partial<Owner>, () => undefined))
    const live = typeof held?.pid === "number" && held.pid !== process.pid && processStart(held.pid) === held.startedAt
    if (live) return held as Owner

    yield* writeAtomic(path, JSON.stringify({ pid: process.pid, startedAt: myStart() }))
    return undefined
  }))

// The bytes of `file` from `offset` up to its last whole line (a line being appended right now waits for the next pass).
export const tail = (file: string, offset: number, size: number) => {
  const bytes = Buffer.alloc(size - offset)
  const fd = openSync(file, "r")
  try { readSync(fd, bytes, 0, bytes.length, offset) } finally { closeSync(fd) }

  const end = bytes.lastIndexOf(10) + 1
  return { text: bytes.subarray(0, end).toString("utf8"), read: end }
}
