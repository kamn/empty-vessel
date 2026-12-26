import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { GraphMemory } from "../../src/base/graph-memory"
import { graphOnStore } from "../../src/plugins/graph"
import { ActiveAgent } from "../../src/base/memory"
import { diskStore, Store } from "../../src/base/store"
import { Reviewer } from "../../src/learning/reviewer"
import { routineResult, captureSessions, graphStats } from "../../src/learning/graph-capture"

const dirs = () => ({ home: mkdtempSync(join(tmpdir(), "empty-vessel-home-")), root: mkdtempSync(join(tmpdir(), "empty-vessel-proj-")) })

// Each call opens the graph afresh, as a cron run or a new process would.
const graphIn = (home: string, root: string) =>
  <A, E>(f: Effect.Effect<A, E, GraphMemory | Store>) =>
    Effect.runPromise(f.pipe(Effect.provide(graphOnStore(root).pipe(Layer.provideMerge(diskStore(home)))), Effect.provideService(ActiveAgent, "root"), Effect.scoped))

const line = (e: object) => JSON.stringify(e) + "\n"
const writeSession = (home: string, id: string, entries: ReadonlyArray<object>) => {
  mkdirSync(join(home, "sessions", id), { recursive: true })
  writeFileSync(join(home, "sessions", id, "main.jsonl"), entries.map(line).join(""))
}

// A fixture session: a user turn with a command, a check and a file effect, then a job's turn in a named agent.
const fixture = (root: string) => [
  { role: "project", text: root, ts: 1000 },
  { role: "user", text: "make the tests pass", ts: 1001 },
  { role: "command", text: "kernel", args: { summary: "Run the tests" }, output: "exit 1", ts: 1002 },
  { role: "effect", text: "write src/a.ts", id: "e1", cell: 1, ts: 1003 },
  { role: "effect", text: "write src/a.ts", id: "e1", outcome: "ok", cell: 1, ts: 1004 },
  { role: "check", text: "bun test", verdict: "passed", ts: 1005 },
  { role: "assistant", text: "The tests pass now.", ts: 1006 },
  { role: "agent", text: "reviewer", ts: 1007 },
  { role: "user", text: "the user wants weekly reports", origin: "cron", ts: 1008 },
  { role: "assistant", text: "Noted.", ts: 1009 },
]

const observations = (home: string, root: string) =>
  graphIn(home, root)(Effect.flatMap(GraphMemory, (gm) => gm.use((ops) =>
    ops.observations({ sourcePrefix: "session:", after: { at: -1, id: "" }, limit: 1000 }).toSorted((a, b) => (a.valid_from ?? 0) - (b.valid_from ?? 0)))))

test("capture: a fixture session becomes turn, command, effect and check observations, with project, agent and origin", async () => {
  const { home, root } = dirs()
  writeSession(home, "s1", fixture(root))

  const captured = await graphIn(home, root)(captureSessions)
  const seen = await observations(home, root)

  expect(captured).toEqual({ sessions: 1, observations: 5 })
  expect(seen.map((o) => [o.kind, o.text])).toEqual([
    ["command", "kernel: Run the tests"],
    ["effect", "write src/a.ts → ok"],
    ["check", "check passed: bun test"],
    ["turn", "make the tests pass → The tests pass now."],
    ["turn", "the user wants weekly reports → Noted."],
  ])
  const project = seen[0]!.attrs.project as string
  expect(seen[0]!.attrs).toEqual({ project, origin: "user" })
  expect(seen[4]!.attrs).toEqual({ project, origin: "cron", agent: "reviewer" })
  expect(seen[0]!).toMatchObject({ source: expect.stringMatching(/^session:s1#\d+$/), source_trust: "asserted", valid_from: 1002 })
  expect(new Set(seen.map((o) => o.source)).size).toBe(5)

  // One existence fact for the project, created on first sight.
  const existence = await graphIn(home, root)(Effect.flatMap(GraphMemory, (gm) => gm.use((ops) => ops.query({ attrs: { role: "existence" } }))))
  expect(existence.map((f) => f.text)).toEqual([project])
})

test("capture twice over the same sessions writes each observation once; a grown session adds only its new lines", async () => {
  const { home, root } = dirs()
  writeSession(home, "s1", fixture(root))
  const run = graphIn(home, root)

  await run(captureSessions)
  expect(await run(captureSessions)).toEqual({ sessions: 0, observations: 0 })

  appendFileSync(join(home, "sessions/s1/main.jsonl"), line({ role: "check", text: "bun run lint", verdict: "failed", ts: 1010 }) + '{"role":"check","te') // a torn last line waits
  expect(await run(captureSessions)).toEqual({ sessions: 1, observations: 1 })
  expect((await observations(home, root)).length).toBe(6)
})

test("concurrent capture counts each occurrence once and keeps independent writes", async () => {
  const { home, root } = dirs()
  writeSession(home, "s1", fixture(root))
  writeSession(home, "s2", fixture(root))

  const results = await Promise.all([graphIn(home, root)(captureSessions), graphIn(home, root)(captureSessions)])

  expect(results.reduce((n, r) => n + r.observations, 0)).toBe(6)
  const seen = await observations(home, root)
  expect(seen.filter(f => f.kind === "effect")).toHaveLength(2)
  expect(seen.filter(f => f.attrs.occurrences === 2)).toHaveLength(4)
  expect(await graphIn(home, root)(captureSessions)).toEqual({ sessions: 0, observations: 0 })
})

test("a session without effect lines still yields turn and command observations", async () => {
  const { home, root } = dirs()
  writeSession(home, "s1", fixture(root).filter((e) => e.role !== "effect"))

  await graphIn(home, root)(captureSessions)

  expect((await observations(home, root)).map((o) => o.kind)).toEqual(["command", "check", "turn", "turn"])
})

test("graph stats: counts by kind and status", async () => {
  const { home, root } = dirs()
  writeSession(home, "s1", fixture(root))
  await graphIn(home, root)(captureSessions)

  const stats = await graphIn(home, root)(graphStats)

  expect(stats).toBe(["check: 1 supported", "command: 1 supported", "effect: 1 supported", "project: 1 unverified", "turn: 2 supported"].join("\n"))
})

test("quiet cron jobs stay in the session and advance capture without adding observations", async () => {
  const { home, root } = dirs()
  const lines = [{ role: "project", text: root, ts: 1 }, ...[
    "[SILENT] Notes in sync", "[SILENT] Notes in sync", "[SILENT] snapshots unchanged",
    "[SILENT] nothing to report", "[SILENT] no backup run needed", "[SILENT]", "No changes detected.",
  ].flatMap((text, i) => [
    { role: "user", origin: "cron", text: "/tool notesSync", ts: 2 + i*4 },
    { role: "command", text: "kernel", output: "exit 0", ts: 3 + i*4 },
    { role: "check", verdict: "passed", text: "status", ts: 4 + i*4 },
    { role: "assistant", text, ts: 5 + i*4 },
  ])]
  writeSession(home, "sync", lines)
  const run = graphIn(home, root)
  const file = join(home, "sessions/sync/main.jsonl")
  expect(await run(captureSessions)).toEqual({ sessions: 1, observations: 0 })
  expect(await run(captureSessions)).toEqual({ sessions: 0, observations: 0 })
  expect(await Bun.file(file).text()).toBe(lines.map(line).join(""))
  expect(await observations(home, root)).toEqual([])
})

test("routine replies: a tool in sync is quiet; not in sync, no longer needed and a user's own question aren't", () => {
  expect(routineResult("user", "/tool notesSync", "[SILENT] Notes in sync")).toBe(true)
  expect(routineResult("cron", "sync", "Notes in sync.")).toBe(true)
  expect(routineResult("cron", "sync", "[SILENT] No action needed")).toBe(true)
  for (const text of ["[SILENT] not in sync", "[SILENT] partially in sync", "Backup no longer needed", "no longer needed", "Notes in sync, 2 conflicts"])
    expect(routineResult("cron", "/tool notesSync", text)).toBe(false)
  expect(routineResult("user", "are my notes in sync?", "Notes in sync")).toBe(false)
})

test("interrupted and partial jobs keep byte offsets and do not discard meaningful events", async () => {
  const { home, root } = dirs()
  const run = graphIn(home, root)
  const file = join(home, "sessions/jobs/main.jsonl")
  const entries = [
    { role: "project", text: root, ts: 1 },
    { role: "user", origin: "cron", text: "check café", ts: 2 },
    { role: "command", text: "poll", ts: 3 },
  ]
  writeSession(home, "jobs", entries)
  expect((await run(captureSessions)).observations).toBe(0)
  const reply = line({ role: "assistant", text: "[SILENT] nothing to report", ts: 4 })
  appendFileSync(file, reply.slice(0,-1))
  expect((await run(captureSessions)).observations).toBe(0)
  const next = [
    { role: "user", origin: "cron", text: "sync", ts: 5 },
    { role: "command", text: "fetch", ts: 6 },
    { role: "check", verdict: "failed", text: "offline", ts: 7 },
  ]
  appendFileSync(file, "\n" + next.map(line).join(""))
  expect((await run(captureSessions)).observations).toBe(2)
  appendFileSync(file, [
    { role: "assistant", text: "[SILENT] no changes detected, sync blocked", ts: 8 },
    { role: "user", origin: "cron", text: "sync", ts: 9 },
    { role: "assistant", text: "Notes sync works again.", ts: 10 },
    { role: "user", origin: "cron", text: "snapshot", ts: 11 },
    { role: "assistant", text: "[SILENT] refreshed file.md", ts: 12 },
    { role: "user", origin: "cron", text: "metrics", ts: 13 },
    { role: "effect", text: "write log", outcome: "ok", ts: 14 },
    { role: "assistant", text: "[SILENT]", ts: 15 },
    { role: "user", text: "any news?", ts: 16 },
    { role: "assistant", text: "Nothing to report", ts: 17 },
    { role: "user", text: "/tool notesSync", ts: 18 },
    { role: "assistant", text: "[SILENT] Notes in sync", ts: 19 },
  ].map(line).join(""))
  await run(captureSessions)
  const facts = await observations(home, root)
  expect(facts.map(f => f.text)).toEqual([
    "fetch", "check failed: offline", "sync → [SILENT] no changes detected, sync blocked",
    "sync → Notes sync works again.", "snapshot → [SILENT] refreshed file.md",
    "write log → ok", "any news? → Nothing to report",
  ])
  const beforeFetch = entries.map(line).join("") + reply + line(next[0]!)
  expect(facts[0]!.source).toBe("session:jobs#" + Buffer.byteLength(beforeFetch))
  expect((await run(captureSessions)).observations).toBe(0)
})

const turn = (ts: number, text: string, goal = "check account", origin = "cron") => [
  { role: "user", origin, text: goal, ts: ts - 1 },
  { role: "assistant", text, ts },
]

test("novelty compares across captures, counts confirmations and keeps failure and recovery in event order", async () => {
  const { home, root } = dirs()
  const run = graphIn(home, root)
  const head = { role: "project", text: root, ts: 1 }
  const ok = "Acme Personal is authenticated."
  writeSession(home, "first", [head, ...turn(3, ok)])
  expect((await run(captureSessions)).observations).toBe(1)
  const first = (await observations(home, root))[0]!
  const data = [head, ...turn(5, ok), ...turn(7, "Successfully connected to Acme Personal.")]
  writeSession(home, "again", data)
  expect((await run(captureSessions)).observations).toBe(0)
  expect(await Bun.file(join(home, "sessions/again/main.jsonl")).text()).toBe(data.map(line).join(""))
  expect(await observations(home, root)).toMatchObject([{
    id: first.id, source: first.source, valid_from: 3, learned_at: first.learned_at,
    attrs: { occurrences: 3, lastSeenAt: 7, lastSource: `session:again#${Buffer.byteLength(data.slice(0,-1).map(line).join(""))}` },
  }])
  writeSession(home, "z", [head, ...turn(9, "Acme Personal authentication has expired.")])
  writeSession(home, "a", [head, ...turn(11, ok)])
  expect((await run(captureSessions)).observations).toBe(2)
  expect((await observations(home, root)).map(f => f.valid_from)).toEqual([3, 9, 11])
  expect((await run(captureSessions)).sessions).toBe(0)
})

test("novelty isolates prompts, agents, projects, origins, and the hidden ends of long results", async () => {
  const { home, root } = dirs()
  const head = { role: "project", text: root, ts: 1 }
  const prefix = "x".repeat(310)
  const data = [head, ...turn(3, prefix+"1"), ...turn(5, prefix+"2"), ...turn(7, prefix+"2", "check account", "user"),
    ...turn(9, "ok", prefix+"a"), ...turn(11, "ok", prefix+"b"),
    { role: "agent", text: "other", ts: 12 }, ...turn(14, prefix+"2")]
  writeSession(home, "s", data)
  writeSession(home, "t", [{ ...head, text: dirs().root }, ...turn(17, prefix+"2")])
  expect((await graphIn(home, root)(captureSessions)).observations).toBe(7)
})

test("tool results match full payloads and retain changed output, arguments, failures and recoveries", async () => {
  const { home, root } = dirs()
  const cmd = { role: "command", text: "kernel", args: { summary: "test", command: "bun test" }, output: "ok" }
  const check = { role: "check", text: "test", verdict: "passed" }
  writeSession(home, "tools", [
    { role: "project", text: root, ts: 1 },
    ...[cmd, cmd, { ...cmd, output: "different" }, { ...cmd, args: { ...cmd.args, command: "npm test" } },
      check, check, { ...check, verdict: "failed" }, check].map((e,i) => ({ ...e, ts: i+2, seq: i })),
  ])
  expect((await graphIn(home, root)(captureSessions)).observations).toBe(6)
  expect((await observations(home, root)).map(f => f.attrs.occurrences ?? 1)).toEqual([2,1,1,2,1,1])
})

test("retired evidence cannot absorb a fresh observation", async () => {
  const { home, root } = dirs()
  const run = graphIn(home, root)
  writeSession(home, "s", [{ role: "project", text: root, ts: 1 }, ...turn(3, "ok")])
  await run(captureSessions)
  const first = (await observations(home, root))[0]!
  await run(Effect.flatMap(GraphMemory, gm => gm.use(ops => ops.retireSource(first.source!))))
  appendFileSync(join(home, "sessions/s/main.jsonl"), turn(5,"ok").map(line).join(""))
  expect((await run(captureSessions)).observations).toBe(1)
})

test("only ambiguous prose needs review, and changes survive even an over-eager reviewer", async () => {
  const { home, root } = dirs()
  const asked: string[] = []
  const reviewer = Reviewer.of({
    review: () => Effect.die("not used"),
    ask: (_, __, input) => {
      asked.push(input)
      return Effect.succeed({ value: { equivalent: [0,1,2,3] }, tokens: { input: 0, output: 0 } }) as never
    },
  })
  const run = graphIn(home, root)
  const before = "The backup archive is healthy."
  const after = "The backup archive looks healthy."
  const data = [{ role: "project", text: root, ts: 1 }, ...turn(3,before), ...turn(5,after),
    ...turn(7,"The backup archive is not healthy."), ...turn(9,"The backup archive has 5 files."),
    ...turn(11,"The backup archive has 6 files."),
    ...turn(13,"Acme Personal is authenticated."), ...turn(15,"Acme Parents is authenticated.")]
  writeSession(home, "review", data)
  expect((await run(captureSessions.pipe(Effect.provideService(Reviewer,reviewer)))).observations).toBe(6)
  expect(asked.map(s => JSON.parse(s))).toEqual([[{ before, after }]])
  expect((await observations(home, root))[0]!.attrs.occurrences).toBe(2)
})

test("a reviewer outage keeps both ambiguous observations and advances the cursor", async () => {
  const { home, root } = dirs()
  const run = graphIn(home, root)
  const reviewer = Reviewer.of({ review: () => Effect.die("not used"), ask: () => Effect.fail(new Error("offline")) as never })
  writeSession(home, "s", [{ role: "project", text: root, ts: 1 },
    ...turn(3, "The backup archive is healthy."), ...turn(5, "The backup archive looks healthy.")])
  expect((await run(captureSessions.pipe(Effect.provideService(Reviewer, reviewer)))).observations).toBe(2)
  expect((await run(captureSessions)).sessions).toBe(0)
})

test("a reviewed paraphrase is remembered across restarts until the state changes", async () => {
  const { home, root } = dirs()
  const run = graphIn(home, root)
  let calls = 0
  const reviewer = Reviewer.of({
    review: () => Effect.die("not used"),
    ask: () => {
      calls++
      return Effect.succeed({ value: { equivalent: [0] }, tokens: { input: 0, output: 0 } }) as never
    },
  })
  const before = "The backup archive is healthy."
  const after = "The backup archive looks healthy."
  const capture = captureSessions.pipe(Effect.provideService(Reviewer, reviewer))
  writeSession(home, "s", [{ role: "project", text: root, ts: 1 }, ...turn(3, before)])
  const append = (ts: number, text: string) => appendFileSync(join(home, "sessions/s/main.jsonl"), turn(ts, text).map(line).join(""))
  expect((await run(capture)).observations).toBe(1)
  append(5, after)
  expect((await run(capture)).observations).toBe(0)
  append(7, after)
  expect((await run(capture)).observations).toBe(0)
  append(9, "The backup archive is missing.")
  append(11, after)
  expect((await run(capture)).observations).toBe(2)
  expect(calls).toBe(1)
  expect((await observations(home, root)).map(f => f.attrs.occurrences ?? 1)).toEqual([3, 1, 1])
})
