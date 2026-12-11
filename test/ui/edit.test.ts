import { expect, test } from "bun:test"
import { backspace, beforeCursor, chars, deleteAfter, deleteToEnd, deleteWord, type Draft, end, home, insert, left, lineDown, lineUp, right, wordLeft, wordRight } from "../../src/ui/tui/edit"

// "|" marks the cursor, to write drafts and check them at a glance.
const d = (s: string): Draft => ({ input: s.replace("|", ""), after: chars(s).length - 1 - chars(s).indexOf("|") })
const show = (x: Draft | undefined) => (x ? `${beforeCursor(x)}|${chars(x.input).slice(chars(x.input).length - x.after).join("")}` : undefined)

test("moving and typing in the middle", () => {
  expect(show(insert(d("helo|"), "!"))).toBe("helo!|")
  expect(show(insert(left(d("helo|")), "l"))).toBe("hell|o")
  expect(show(right(d("ab|")))).toBe("ab|") // at the end already
  expect(show(left(d("|ab")))).toBe("|ab")
  expect(show(backspace(d("ab|cd")))).toBe("a|cd")
  expect(show(deleteAfter(d("ab|cd")))).toBe("ab|d")
  expect(show(insert(d("a|🙂b"), "x"))).toBe("ax|🙂b")
  expect(show(left(d("a🙂|b")))).toBe("a|🙂b") // an emoji is one character
})

test("words: jump, and Ctrl+W", () => {
  expect(show(wordLeft(d("fix the bug|")))).toBe("fix the |bug")
  expect(show(wordLeft(d("fix the |bug")))).toBe("fix |the bug")
  expect(show(wordRight(d("|fix the bug")))).toBe("fix| the bug")
  expect(show(deleteWord(d("fix the bug|")))).toBe("fix the |")
  expect(show(deleteWord(d("fix the |bug")))).toBe("fix |bug")
})

test("lines: Home / End, Ctrl+K, and Up / Down between lines (undefined at the edges: history then)", () => {
  const draft = d("first line\nsec|ond\nthird")
  expect(show(home(draft))).toBe("first line\n|second\nthird")
  expect(show(end(draft))).toBe("first line\nsecond|\nthird")
  expect(show(deleteToEnd(draft))).toBe("first line\nsec|\nthird")
  expect(show(deleteToEnd(d("a|\nb")))).toBe("a|b") // at a line's end: the line break
  expect(show(lineUp(draft))).toBe("fir|st line\nsecond\nthird")
  expect(show(lineDown(draft))).toBe("first line\nsecond\nthi|rd")
  expect(show(lineDown(d("a long line\nsho|rt\nx")))).toBe("a long line\nshort\nx|") // clamped to a shorter line
  expect(lineUp(d("fi|rst\nsecond"))).toBeUndefined()
  expect(lineDown(d("first\nsec|ond"))).toBeUndefined()
})

test.each(["\r\n", "\n"])("line editing recognizes %j without changing line endings", (newline) => {
  const draft = d(`first line${newline}sec|ond${newline}third`)
  expect(show(home(draft))).toBe(`first line${newline}|second${newline}third`)
  expect(show(end(draft))).toBe(`first line${newline}second|${newline}third`)
  expect(show(deleteToEnd(draft))).toBe(`first line${newline}sec|${newline}third`)
  expect(show(deleteToEnd(d(`a|${newline}b`)))).toBe("a|b")
  expect(show(lineUp(draft))).toBe(`fir|st line${newline}second${newline}third`)
  expect(show(lineDown(draft))).toBe(`first line${newline}second${newline}thi|rd`)
  expect(show(lineDown(d(`abc|${newline}x`)))).toBe(`abc${newline}x|`)
  expect(show(lineUp(d(`x${newline}abc|`)))).toBe(`x|${newline}abc`)
  expect(lineUp(d(`fi|rst${newline}second`))).toBeUndefined()
  expect(lineDown(d(`first${newline}sec|ond`))).toBeUndefined()
})

test("backspace takes a text label as a whole", () => {
  expect(show(backspace(d("explain [Text #1]|")))).toBe("explain |")
  expect(show(backspace(d("[Text #12]| next")))).toBe("| next")
  expect(show(backspace(d("[Text #1][Text #2]|")))).toBe("[Text #1]|")
  expect(show(backspace(d("[Text #1] |")))).toBe("[Text #1]|")
  expect(show(backspace(d("hello|")))).toBe("hell|")
})

test("backspace takes an image label as a whole", () => {
  expect(show(backspace(d("look at [Image #1]|")))).toBe("look at |")
  expect(show(backspace(d("look at [Image #1] |")))).toBe("look at [Image #1]|")
})

test("emoji made of several code points are one character: Backspace takes them whole, the cursor steps over them", () => {
  for (const emoji of ["👨‍👩‍👧", "🇺🇸", "👍🏽"]) {
    expect(backspace({ input: `a${emoji}`, after: 0 })).toEqual({ input: "a", after: 0 })
    expect(left({ input: `a${emoji}`, after: 0 })).toEqual({ input: `a${emoji}`, after: 1 })
    expect(insert(left({ input: `a${emoji}`, after: 0 }), "b")).toEqual({ input: `ab${emoji}`, after: 1 })
  }
})

test("mixed line endings and emoji keep grapheme columns", () => {
  const draft = d("👍🏽a\r\n🙂|b\nz")
  expect(show(home(draft))).toBe("👍🏽a\r\n|🙂b\nz")
  expect(show(end(draft))).toBe("👍🏽a\r\n🙂b|\nz")
  expect(show(lineUp(draft))).toBe("👍🏽|a\r\n🙂b\nz")
  expect(show(lineDown(draft))).toBe("👍🏽a\r\n🙂b\nz|")
  expect(show(deleteToEnd(draft))).toBe("👍🏽a\r\n🙂|\nz")
})

test("CRLF empty lines and trailing line breaks", () => {
  expect(show(lineDown(d("a|\r\n\r\nb")))).toBe("a\r\n|\r\nb")
  expect(show(lineUp(d("a\r\n\r\nb|")))).toBe("a\r\n|\r\nb")
  expect(show(deleteToEnd(d("a\r\n|\r\nb")))).toBe("a\r\n|b")
  expect(show(lineDown(d("a|\r\n")))).toBe("a\r\n|")
  expect(lineDown(d("a\r\n|"))).toBeUndefined()
})
