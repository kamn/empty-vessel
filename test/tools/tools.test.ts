import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { collapseCarriageReturns, truncateMiddle } from "../../src/tools/bash"
import { applyEdits, readLines } from "../../src/tools/tools"

const lines = (n: number, width = 5) => Array.from({ length: n }, (_, i) => `${i + 1}`.padEnd(width, "x")).join("\n")

test("readLines: pages with offset/limit and says where to continue", () => {
  const text = lines(5000)
  expect(readLines(text, 1)).toEndWith("[Showing lines 1-2000 of 5000. Use offset=2001 to continue.]") // 2000-line cap
  expect(readLines(text, 10, 3)).toBe("10xxx\n11xxx\n12xxx\n\n[Showing lines 10-12 of 5000. Use offset=13 to continue.]")
  expect(readLines("a\nb\n", 1)).toBe("a\nb") // a final newline ends the last line; it doesn't start a new one
  expect(readLines("a\nb", 5)).toBe("offset 5 is past the end of the file (2 lines)")
  expect(readLines(lines(100, 1000), 1)).toContain("[Showing lines 1-51 of 100. Use offset=52 to continue.]") // 50 KB cap
})

test("applyEdits: every oldText matched once against the original; clear errors otherwise", () => {
  const text = "const a = 1\nconst b = 2\nconst c = 3"
  expect(applyEdits(text, "f.ts", [{ oldText: "const a = 1", newText: "const a = 100" }, { oldText: "const c = 3", newText: "const c = 30" }]))
    .toMatchObject({ result: "const a = 100\nconst b = 2\nconst c = 30", lines: [1, 3] })
  // matched against the original: edit 1 creates "b = 3"… but edit 2 still means the original "c = 3"
  expect(applyEdits("b = 2\nc = 3", "f.ts", [{ oldText: "b = 2", newText: "b = 3" }, { oldText: "c = 3", newText: "c = 4" }]))
    .toMatchObject({ result: "b = 3\nc = 4", lines: [1, 2] })
  expect(applyEdits(text, "f.ts", [{ oldText: "nope", newText: "x" }])).toEqual({ error: "edits[0].oldText was not found in f.ts. It must match the file exactly, including whitespace and indentation." })
  expect(applyEdits("x\nx", "f.ts", [{ oldText: "x", newText: "y" }])).toEqual({ error: "edits[0].oldText occurs 2 times in f.ts. It must be unique: include more surrounding lines." })
  expect(applyEdits(text, "f.ts", [{ oldText: "", newText: "y" }]).error).toStartWith("edits[0].oldText is empty.")
  expect(applyEdits(text, "f.ts", [{ oldText: "const a = 1\nconst b", newText: "x" }, { oldText: "const b = 2", newText: "y" }]).error)
    .toBe("edits[0] and edits[1] overlap in f.ts. Merge them into one edit or target separate regions.")
})

test("applyEdits: returns the whole changed lines, numbered in the new file", () => {
  const text = "a\nb\nc\nd"
  // edit 1 adds a line, so edit 2's line moves from 4 to 5 in the new file
  expect(applyEdits(text, "f.ts", [{ oldText: "a", newText: "a1\na2" }, { oldText: "d", newText: "D" }]).diff)
    .toBe("@@ line 1\n- a\n+ a1\n+ a2\n@@ line 5\n- d\n+ D")
  expect(applyEdits("let x = 1 // keep", "f.ts", [{ oldText: "1", newText: "2" }]).diff).toBe("@@ line 1\n- let x = 1 // keep\n+ let x = 2 // keep")
  expect(applyEdits("a\nb\nc", "f.ts", [{ oldText: "b\n", newText: "" }]).diff).toBe("@@ line 2\n- b\n- c\n+ c") // deleted line
  expect(applyEdits("x".repeat(5000), "f.ts", [{ oldText: "x".repeat(5000), newText: "y" }]).diff).toEndWith("[... diff cut; read the file to see the rest]")
})

test("truncateMiddle: keeps the start (first error) and the end (verdict), saves the full output, handles one huge line", () => {
  expect(truncateMiddle("short")).toBe("short")

  const long = lines(3000)
  const cut = truncateMiddle(long)
  expect(cut).toStartWith("1xxxx\n2xxxx\n") // the start
  expect(cut).toEndWith("\n3000x") // the end
  const note = cut.match(/\[\.\.\. lines 667-1666 of 3000 left out\. Full output: (\S+) /)
  expect(note).toBeTruthy()
  expect(cut.split("\n").length).toBeLessThan(2010)
  expect(readFileSync(note![1]!, "utf8")).toBe(long)

  const huge = "y".repeat(60 * 1024)
  expect(truncateMiddle(huge)).toContain("[... part of line 1 of 1 left out.")

  // Multi-byte characters: the limit is bytes, and no broken character is shown
  const wide = truncateMiddle("界".repeat(30 * 1024))
  const [start, end] = [wide.split("\n\n[...")[0]!, wide.split("...]\n\n")[1]!]
  expect(Buffer.byteLength(start) + Buffer.byteLength(end)).toBeLessThanOrEqual(50 * 1024)
  expect(start).toMatch(/^界+$/)
  expect(end).toMatch(/^界+$/)
})

test("collapseCarriageReturns: a redrawn line keeps what it showed last", () => {
  expect(collapseCarriageReturns("plain\ntext")).toBe("plain\ntext")
  expect(collapseCarriageReturns("10%\r50%\r100%\ndone\r\n")).toBe("100%\ndone\n")
  expect(collapseCarriageReturns("x\r")).toBe("x") // a trailing \r doesn't blank the line
})

test("runBash: a timeout stops the foreground command; background jobs survive", async () => {
  const { Effect } = await import("effect")
  const { runBash } = await import("../../src/tools/bash")
  const out = await Effect.runPromise(runBash("echo started; sleep 7.31 & sleep 7.32; echo never", 500))
  expect(out).toContain("timed out after 0.5s")
  expect(out).toContain("started")
  expect(Bun.spawnSync(["pgrep", "-fx", "sleep 7.32"]).exitCode).toBe(1) // the foreground command is gone
  expect(Bun.spawnSync(["pgrep", "-fx", "sleep 7.31"]).exitCode).toBe(0) // the background job ignored the SIGINT
  Bun.spawnSync(["pkill", "-fx", "sleep 7.31"])
})

test("runBash: a background job that keeps the output open doesn't hold the call", async () => {
  const { Effect } = await import("effect")
  const { runBash } = await import("../../src/tools/bash")
  const started = Date.now()
  const out = await Effect.runPromise(runBash("(sleep 7.33; echo late) & echo ok", 5000))
  expect(Date.now() - started).toBeLessThan(2000)
  expect(out).toBe("exit 0\nok")
  Bun.spawnSync(["pkill", "-fx", "sleep 7.33"])
})

test("bash output: code gets all of it, the bash tool shows it cut", async () => {
  const { Effect } = await import("effect")
  const { runBash } = await import("../../src/tools/bash")
  const { TOOLS } = await import("../../src/tools/tools")
  const whole = await Effect.runPromise(runBash("seq 1 5000"))
  expect(whole.split("\n").slice(1)).toEqual(Array.from({ length: 5000 }, (_, i) => `${i + 1}`))
  expect(await Effect.runPromise(TOOLS.find((t) => t.name === "bash")!.call({ command: "seq 1 5000" }))).toContain("of 5001 left out. Full output:")
})
