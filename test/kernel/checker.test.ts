import { expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { checkWithServer, closeChecker, warmChecker } from "../../src/kernel/checker"

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

test("a shared checker is reused, overlapping closes await exit, and later checks restart it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-checker-lifetime-"))
  const tsc = join(dir, "tsc")
  const pids = join(dir, "pids")
  const fallback = join(dir, "fallback")
  const fixture = new URL("./fixtures/fake-tsc.ts", import.meta.url).pathname
  writeFileSync(tsc, `#!/bin/sh\necho $$ >> ${quote(pids)}\nexec ${quote(process.execPath)} ${quote(fixture)} ${quote(JSON.stringify({ kind: "full", items: [] }))} ${quote(fallback)} --slow-exit "$@"\n`)
  chmodSync(tsc, 0o755)
  const processes = () => readFileSync(pids, "utf8").trim().split("\n").map(Number)
  const check = async (project: string) => {
    mkdirSync(project, { recursive: true })
    const cell = join(project, "cell.ts")
    writeFileSync(cell, "export const n = 1")
    expect(await checkWithServer(tsc, project, cell, [])).toBe("")
  }

  try {
    const first = join(dir, "first")
    await check(first)
    await check(join(dir, "second"))
    expect(processes()).toHaveLength(1) // one server, even across temporary projects
    const [pid] = processes()
    expect(() => process.kill(pid!, 0)).not.toThrow()

    const closing = closeChecker(tsc)
    try {
      await closeChecker(tsc) // an overlapping close must also wait for the delayed exit
      expect(() => process.kill(pid!, 0)).toThrow()
    } finally {
      await closing
    }
    await closeChecker(tsc) // idempotent
    rmSync(first, { recursive: true }) // the old server's cwd can now be removed

    await check(join(dir, "third"))
    expect(processes()).toHaveLength(2)
    expect(processes()[1]).not.toBe(pid)
    expect(existsSync(fallback)).toBe(false)
    const restarted = processes()[1]!
    await closeChecker(tsc)
    expect(() => process.kill(restarted, 0)).toThrow()
  } finally {
    await closeChecker(tsc)
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

test("opening a project twice overlaps just one virtual warmup with a separate real check", async () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-checker warmup-"))
  const tsc = join(dir, "tsc")
  const fallback = join(dir, "fallback")
  const fixture = new URL("./fixtures/fake-tsc.ts", import.meta.url).pathname
  writeFileSync(tsc, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${quote(JSON.stringify({ kind: "full", items: [] }))} ${quote(fallback)} --trace "$@"\n`)
  chmodSync(tsc, 0o755)
  const runtime = join(dir, "runtime.ts")
  const file = join(dir, "cell-1.ts")
  writeFileSync(file, "export const answer = 42")

  try {
    warmChecker(tsc, dir, runtime)
    warmChecker(tsc, dir, runtime)
    expect(await checkWithServer(tsc, dir, file, [])).toBe("")
    warmChecker(tsc, dir, runtime)
    expect(await checkWithServer(tsc, dir, file, [])).toBe("")

    const trace = readFileSync(`${fallback}.trace`, "utf8").trim().split("\n").map(line => JSON.parse(line))
    const opened = trace.filter(m => m.method === "textDocument/didOpen").map(m => m.params.textDocument)
    const checked = trace.filter(m => m.method === "textDocument/diagnostic").map(m => m.params.textDocument.uri)
    expect(opened[0].text).toContain(JSON.stringify(runtime))
    expect(opened[0].uri).not.toBe(pathToFileURL(file).href)
    expect(existsSync(new URL(opened[0].uri))).toBe(false)
    expect(checked).toEqual([opened[0].uri, pathToFileURL(file).href, pathToFileURL(file).href])
    expect(trace.some(m => m.method === "textDocument/didClose" && m.params.textDocument.uri === opened[0].uri)).toBe(true)
    expect(existsSync(fallback)).toBe(false)
  } finally {
    await closeChecker(tsc)
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)
