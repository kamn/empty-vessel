import { expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { ALL } from "../../src/base/grants"
import { closeChecker } from "../../src/kernel/checker"
import { makeKernel } from "../../src/kernel/kernel"
import { BUILTINS, builtinsModule, TSC } from "../../src/loop/library"
import { makeGuardedKernel } from "../../src/tools/kernel-service"

test("two fresh runtimes are ready before the first cell, but only a real cell loads the library", async () => {
  const root = mkdtempSync(join(tmpdir(), "empty-vessel-spares-"))
  const dir = join(root, "cells")
  const preload = join(root, "runtime.ts")
  const builtins = join(root, "builtins.ts")
  const library = join(root, "loaded")
  const prefix = join(root, "worker-")
  // A fresh marker for each Worker that evaluated this module. Importing it again in that Worker returns the same id.
  writeFileSync(preload, `import { mkdtempSync } from "node:fs"\nexport const id = mkdtempSync(${JSON.stringify(prefix)})`)
  writeFileSync(builtins, `export { id } from "./runtime.ts"\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(library)}, "loaded")`)
  const workers = () => readdirSync(root).filter(f => f.startsWith("worker-")).map(f => join(root, f))
  const waitFor = async (count: number) => {
    const until = Date.now() + 5000
    while (workers().length < count && Date.now() < until) await Bun.sleep(10)
    expect(workers()).toHaveLength(count)
    return workers()
  }
  const k = makeKernel({ dir, builtins, preload, timeoutMs: 5000 })
  const run = () => Effect.runPromise(k.run('import { id } from "kernel"\nexport default id'))

  try {
    const ready = await waitFor(2)
    expect(existsSync(library)).toBe(false)
    expect(k.cells()).toEqual([])

    const first = await run()
    const second = await run()
    expect(first.status).toBe("ok")
    expect(second.status).toBe("ok")
    expect([first.value, second.value].sort()).toEqual(ready.sort())
    expect(existsSync(library)).toBe(true)
    await waitFor(4) // two replacements
    const terminate = spyOn(Worker.prototype, "terminate")
    try {
      k.close()
      k.close()
      expect(terminate).toHaveBeenCalledTimes(2)
    } finally {
      terminate.mockRestore()
    }
  } finally {
    k.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("a warm kernel still checks each real cell and applies its grants, including on an immediate first request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-warm-grants-"))
  const builtins = join(dir, "builtins.ts")
  const file = join(dir, "example.txt")
  writeFileSync(file, "hello")
  writeFileSync(builtins, builtinsModule([], { ...ALL, shell: false, files: "read-only" }))
  const k = makeGuardedKernel({ dir, builtins, preload: BUILTINS, tsc: TSC })
  const run = (code: string) => Effect.runPromise(k.run(code))

  try {
    expect(k.cells()).toEqual([])
    expect(readdirSync(dir).sort()).toEqual(["builtins.ts", "example.txt", "tsconfig.json"])
    expect(await run('export const n: number = "wrong"')).toMatchObject({ n: 1, status: "type-error" })
    const denied = await run('import { bash, write } from "kernel"\nexport default [bash, write]')
    expect(denied.status).toBe("type-error")
    expect(denied.error).toContain("bash")
    expect(denied.error).toContain("write")
    expect(await run(`import { readText } from "kernel"\nexport const path = ${JSON.stringify(file)}\nexport default readText(path)`))
      .toMatchObject({ n: 3, status: "ok", value: "hello" })
    expect(await run('import { Effect, path } from "kernel"\nexport default Effect.succeed(path)'))
      .toMatchObject({ n: 4, status: "ok", value: file })
  } finally {
    k.close()
    await closeChecker(TSC)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test("interrupting a warm cell stops its host call and leaves a fresh worker for the next cell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-warm-stop-"))
  const k = makeKernel({ dir, preload: BUILTINS, timeoutMs: 5000 })
  const started = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const hold = () => Effect.sync(started.resolve).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(stopped.resolve)))
  const fiber = Effect.runFork(k.run('import { call } from "kernel"\nexport default call("hold")', { hold }))

  try {
    await started.promise
    await Effect.runPromise(Fiber.interrupt(fiber))
    await stopped.promise
    expect(k.cells()[0]?.status).toBe("error")
    expect(await Effect.runPromise(k.run("export default 42"))).toMatchObject({ n: 2, status: "ok", value: 42 })
  } finally {
    k.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)
