import { Context, Effect } from "effect"
import { Memory, MemoryPull, type PullCandidate } from "./memory"

// An eval supplies its own files and attachments. Never resolve paths in a replayed message on the host.
export const Replay = Context.Reference<{ forced?: readonly string[] } | undefined>("empty-vessel/Replay", {
  defaultValue: () => undefined,
})

export type ReplayMemory = {
  notes: { agent: readonly string[]; project: readonly string[]; user: readonly string[] }
  candidates?: readonly PullCandidate[]
  graph: boolean
}

// Capture only the inputs to retrieval for this goal. No usage feedback, other sessions or graph database.
export const memoryForReplay = (goal: string, graph: boolean) =>
  Effect.gen(function* () {
    const memory = yield* Memory
    const notes = {
      agent: yield* memory.entries("agent"),
      project: yield* memory.entries("project"),
      user: yield* memory.entries("user"),
    }
    const { candidates } = yield* MemoryPull
    const offered = candidates ? (yield* candidates(goal)).slice(0, 40) : undefined
    const snapshot: ReplayMemory = { notes, candidates: offered, graph }
    return JSON.stringify(snapshot).length <= 100_000 ? snapshot : undefined
  })
