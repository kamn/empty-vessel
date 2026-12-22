import { expect, test } from "bun:test"
import { limitsNote, newCallState } from "../../src/system-two/dispatch"

// System Two sees the run's limits with each tool result (src/system-two/dispatch.ts limitsNote).
test("limits: none set, nothing shown; rounds, minutes and context when set; a warning near the last round", () => {
  let t = 0
  const state = newCallState(new Map(), () => t)
  expect(limitsNote(state)).toBeUndefined()

  t = 4 * 60_000
  state.limits = { round: 5, maxRounds: 30, size: 42_300 }
  expect(limitsNote(state)).toBe("[Limits: round 5 of 30 · 4 min into this run · context ~42k tokens.]")

  state.limits = { round: 28, maxRounds: 30 }
  expect(limitsNote(state)).toContain("2 rounds left; the last has no tools.")
  state.limits = { round: 29, maxRounds: 30 }
  expect(limitsNote(state)).toContain("Next round has no tools")

  state.limits = { maxRounds: 30, limitMs: 15 * 60_000 }
  expect(limitsNote(state)).toBe("[Limits: up to 30 rounds · 4 of 15 minutes used.]")
})
