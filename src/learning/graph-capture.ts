import { statSync } from "node:fs"
import { Effect, Option } from "effect"
import { GraphMemory, type GraphOps, projectOf } from "../base/graph-memory"
import { type LogEntry, logEntries, SESSIONS } from "../base/session"
import { Store } from "../base/store"
import { digest, fingerprint, planCapture, reviewPairs, type Item } from "./novelty"
import { Reviewer } from "./reviewer"
import { tail } from "../base/files"

// The capture (KTD14, R23): what sessions did, as observation facts in the graph, with optional review of close paraphrases. Each root session is
// read from where the last capture stopped (its byte offset, kept in the graph's meta with what the session was doing
// then), so capturing again writes nothing twice; the offsets and the facts are written in one GraphMemory.use (one
// transaction), so two captures at once take turns. A fork is captured from its last `forked` line on, as the recall index does.
// Observations: a turn (the user's goal and the answer), a command, a check and its verdict, a file effect and how it
// went. Each carries source session:<id>#<byte offset of its line>, source_trust asserted, valid_from when it happened,
// and attributes project, origin (user, or the job's: cron …) and agent (a named agent's; none for empty-vessel itself).
// Each project gets one existence fact the first time a session of it is seen.
// ponytail: root sessions only (as recall); a sub-agent's session would be captured with origin subagent if it's needed.
const CAPTURED = "empty-vessel.captured" // meta key: { <session id>: Seen }
type Seen = { offset: number; project: string; origin: string; agent?: string; goal?: string; goalHash?: string }

const short = (text: unknown, n = 300) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, n)

// Silence controls delivery, not memory. Match the whole answer, never a prefix:
// "[SILENT] refreshed …" and explanations of a problem still carry information.
// "Notes in sync", but not "not in sync"; "no action needed", but not "no longer needed".
const inSync = /^(?!(?:not|never|nothing|none|partially|partly|barely) )[\w-]+ in sync[.!]?$/i
const noChange = /^(?:snapshots? unchanged|nothing to report|no changes?(?: detected)?|no updates?|nothing new|already up[- ]to[- ]date|no (?!longer )(?:[\w-]+ ){1,3}(?:needed|required))[.!]?$/i
export function routineResult(origin: unknown, goal: string, answer: string) {
  const text = answer.trim()
  const said = text.replace(/^\[SILENT\]\s*/, "")
  // A sync tool run by hand (/tool notesSync) that marks its own answer silent says as little as its scheduled run.
  if (/^\/tool \S+$/.test(goal.trim()) && said !== text && inSync.test(said)) return true
  if (origin !== "cron") return false
  return text === "[SILENT]" || noChange.test(said) || inSync.test(said)
}

// Older stores already contain these observations. Leave them and any links in
// place, but don't ask the curator to learn from old routine acknowledgements.
export function routineObservation(f: { kind: string; text: string; attrs: Readonly<Record<string, unknown>> }) {
  if (f.kind !== "turn") return false
  const split = f.text.indexOf(" → ")
  return split < 0 ? routineResult(f.attrs.origin, "", f.text)
    : routineResult(f.attrs.origin, f.text.slice(0, split), f.text.slice(split + 3))
}

// What one entry is as an observation, if anything; `seen` follows the turn (its goal, origin and agent).
const observe = (e: LogEntry, seen: Seen): { kind: string; text: string } | undefined => {
  if (e.role === "agent") return void (seen.agent = e.text)
  if (e.role === "user") return void Object.assign(seen, { goal: short(e.text), goalHash: digest(e.text), origin: e.origin ?? "user" })
  if (e.role === "command") return { kind: "command", text: short(`${e.text}${e.args?.summary ?? e.args?.command ? `: ${e.args.summary ?? e.args.command}` : ""}`) }
  if (e.role === "check") return { kind: "check", text: short(`check ${e.verdict}: ${e.text}`) }
  if (e.role === "effect" && e.outcome !== undefined) return { kind: "effect", text: short(`${e.text} → ${e.outcome}`) }
  if (e.role !== "assistant") return

  const goal = seen.goal
  delete seen.goal
  delete seen.goalHash
  if (routineResult(seen.origin, goal ?? "", e.text)) return
  return { kind: "turn", text: `${goal ? `${goal} → ` : ""}${short(e.text)}` }
}

const pass = (ops: GraphOps, folder: (key: string) => string, ids: ReadonlyArray<string>, approved?: Set<string>) => {
  const captured = (ops.meta.get(CAPTURED) ?? {}) as Record<string, Seen>
  let sessions = 0
  const projects = new Set<string>()
  const items: Item[] = []

  for (const id of ids) {
    const file = folder(`${SESSIONS}/${id}/main.jsonl`)
    let size: number
    try { size = statSync(file).size } catch { continue }
    const known = captured[id]
    if (size <= (known?.offset ?? 0)) continue // ponytail: a file rewritten shorter is left as captured

    // Its new whole lines, each with where it starts.
    const { text, read } = tail(file, known?.offset ?? 0, size)
    let lines: Array<{ at: number; e: LogEntry }> = []
    let at = known?.offset ?? 0
    for (const raw of text.split("\n").slice(0, -1)) {
      const e = logEntries(raw)[0]
      if (e) lines.push({ at, e })
      at += Buffer.byteLength(raw) + 1
    }

    let seen = known
    if (!seen) {
      const head = lines[0]?.e
      if (head?.role !== "project") continue // not a session's start yet: next capture
      seen = { offset: 0, project: projectOf(head.text), origin: "user" }
      lines = lines.slice(Math.max(0, lines.findLastIndex((l) => l.e.role === "forked")))
      projects.add(seen.project)
    }

    // A capture can land mid-job. Keep the cursor at that job's first line
    // until the result is known, without copying pending content into metadata.
    // A new user line closes an interrupted job. Keep failures immediately.
    let offset = (known?.offset ?? 0) + read
    let quiet = false
    for (const [i, { at, e }] of lines.entries()) {
      if (e.role === "user") {
        quiet = false
        if (e.origin === "cron") {
          let j = i + 1
          while (j < lines.length && !["assistant", "user", "parked"].includes(lines[j]!.e.role)) j++
          const end = lines[j]?.e
          const problem = lines.slice(i + 1, j).some(({ e }) =>
            (e.role === "check" && e.verdict !== "passed") ||
            (e.role === "effect" && e.outcome !== undefined && !/^(?:ok$|success)/i.test(String(e.outcome))) ||
            (e.role === "command" && (e.error || /\b(?:error|failed|exit [1-9])\b/i.test(e.output ?? ""))))
          if (!end && !problem) { offset = at; break }
          quiet = !problem && end?.role === "assistant" && routineResult(e.origin, e.text, end.text)
        }
      }
      // Completed file effects have independent value even on silent runs.
      if (quiet && (e.role === "command" || e.role === "check")) continue
      const goalHash = seen.goalHash
      const o = observe(e, seen)
      if (e.role === "assistant") quiet = false
      if (!o) continue
      const attrs = { project: seen.project, origin: seen.origin, ...(seen.agent ? { agent: seen.agent } : {}) }
      items.push({ ...o, attrs, source: `session:${id}#${at}`, valid_from: e.ts, ...fingerprint(e, attrs, goalHash) })
    }

    captured[id] = { ...seen, offset }
    sessions++
  }

  const plan = planCapture(ops, items, approved)
  if (plan.pairs.size) return { pairs: plan.pairs }
  for (const project of projects) {
    if (!ops.query({ attrs: { role: "existence", project }, limit: 1 }).length)
      ops.add({ kind: "project", text: project, attrs: { role: "existence", project } })
  }
  const observations = plan.commit()
  if (sessions) ops.meta.set(CAPTURED, captured)
  return { result: { sessions, observations } }
}

// Capture every root session in the Store into the graph: how many sessions had new lines, and the observations written.
export const captureSessions = Effect.gen(function* () {
  const store = yield* Store
  const ids = yield* store.list(SESSIONS)
  const gm = yield* GraphMemory

  const reviewer = Option.getOrUndefined(yield* Effect.serviceOption(Reviewer))
  const first = yield* gm.use(ops => pass(ops, store.folder, ids, reviewer ? undefined : new Set()))
  if (first.result) return first.result

  // No transaction spans a model call. A concurrent capture may have already
  // advanced the cursor. Only apply verdicts bound to the same pair and task.
  const approved = yield* reviewPairs(reviewer!, first.pairs)
  return yield* gm.use(ops => pass(ops, store.folder, ids, approved).result!)
})

// `empty-vessel graph stats`: the facts not retired, counted by kind and status, one line per kind.
export const graphStats = Effect.flatMap(GraphMemory, (gm) => gm.use((ops) => {
  const kinds = Map.groupBy(ops.stats(), (r) => r.kind)
  return [...kinds].map(([kind, rs]) => `${kind}: ${rs.map((r) => `${r.count} ${r.status}`).join(", ")}`).join("\n") || "the graph is empty"
}))
