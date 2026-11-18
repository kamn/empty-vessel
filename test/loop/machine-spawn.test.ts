import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Deferred, Effect, Schema } from "effect"
import { ConfigSchema } from "../../src/base/config"
import { CurrentSession, logEntries, makeSession, SESSIONS, type SessionHandle } from "../../src/base/session"
import { diskStore } from "../../src/base/store"
import { makeHost, MAX_SPAWNS_PER_TURN } from "../../src/loop/kernel"
import { type MachineTask, type TimerService, Timers } from "../../src/loop/jobs"
import { resumeWork, unfinishedTurn } from "../../src/loop/resume"
import { newConversation } from "../../src/loop/turnkit"
import { newCallState } from "../../src/system-two/dispatch"
import { makeGuardedKernel } from "../../src/tools/kernel-service"

// spawn(task, { machine, folder }): a job whose run asks the host (the agent's Timers service) to run the task on a paired
// machine; the host is faked here (or absent, as in the plain TUI).
const folders: Array<string> = []
const temporary = () => { const path = mkdtempSync(join(tmpdir(), "empty-vessel-machine-")); folders.push(path); return path }
afterAll(() => { for (const path of folders) rmSync(path, { recursive: true, force: true }) })

const config = Schema.decodeUnknownSync(ConfigSchema)({})
type Entry = { role: string; text: string; extra: Record<string, unknown> }

const setup = (timers?: Partial<TimerService>, depth = 0) => {
  const conversation = newConversation(), entries: Array<Entry> = []
  const session = { key: "sessions/root-1", record: (role: string, text: string, extra: Record<string, unknown> = {}) => Effect.sync(() => { entries.push({ role, text, extra }) }) }
  const ctx = { depth, config, conversation, session, spawn: (task: string) => Effect.never.pipe(Effect.as(task)) }
  const services = Effect.runSync(Effect.context<never>().pipe(timers ? Effect.provideService(Timers, { ...Timers.defaultValue(), ...timers }) : (e) => e))
  const h = makeHost(ctx as never, services as never)
  const call = (name: string, arg?: unknown): Promise<unknown> => Effect.runPromise(h[name]!(arg) as Effect.Effect<unknown, unknown>)
  const refused = (name: string, arg?: unknown) => Effect.runPromise(Effect.flip(h[name]!(arg) as Effect.Effect<unknown, unknown>)).then(String)
  const wait = (id: string) => call("wait", { ids: [id], seconds: 5 }) as Promise<Record<string, { status: string; answer?: string }>>
  return { conversation, entries, call, refused, wait }
}

test("spawn with a machine is a job: the host gets the child id, task, machine, folder and session key, and wait returns its answer", async () => {
  const seen: Array<MachineTask> = []
  const { call, wait, entries } = setup({ machine: (t) => Effect.sync(() => { seen.push(t); return "tests pass on the laptop" }) })

  const id = await call("spawn", { task: "run the tests", machine: "laptop", folder: "app" }) as string

  const r = (await wait(id))[id]!
  expect(seen).toHaveLength(1)
  expect(r).toEqual({ status: "done", answer: `tests pass on the laptop\n(the laptop session: pastSessions({ mode: "read", session: "root-1/${seen[0]!.id}" }))` })
  expect(seen[0]).toMatchObject({ task: "run the tests", machine: "laptop", folder: "app", parentKey: "sessions/root-1" })
  expect(seen[0]!.id).toMatch(/^[0-9a-f-]{36}$/)
  expect(entries.map((e) => [e.role, e.extra.child])).toEqual([["spawn", seen[0]!.id], ["result", seen[0]!.id]])
  expect(entries[1]!.text).toBe("tests pass on the laptop")
})

test("the spawn entry with the child id is recorded before the host is called", async () => {
  let before: Array<string> = []
  const { call, wait, entries } = setup({ machine: () => Effect.sync(() => { before = entries.map((e) => e.role); return "ok" }) })

  const id = await call("spawn", { task: "t", machine: "laptop", folder: "app" }) as string
  await wait(id)

  expect(before).toEqual(["spawn"])
  expect(entries[0]).toMatchObject({ role: "spawn", text: "t", extra: { machine: "laptop", folder: "app" } })
})

test("a host error fails the job with that reason, and the result entry records the failure", async () => {
  const { call, wait, entries } = setup({ machine: () => Effect.fail(new Error("laptop is away")) })

  const id = await call("spawn", { task: "t", machine: "laptop", folder: "app" }) as string

  const r = (await wait(id))[id]!
  expect(r.status).toBe("failed")
  expect(r.answer).toContain("laptop is away")
  const result = entries.find((e) => e.role === "result")!
  expect(result.text).toContain("laptop is away")
  expect(result.extra).toMatchObject({ child: entries[0]!.extra.child, failed: true })
})

test("Covers AE2. A machine spawn in a run a scheduled job started is allowed, and its failure is reported, not refused", async () => {
  const { call, wait } = setup({ origin: () => "cron", machine: () => Effect.fail(new Error("laptop is away")) })

  const id = await call("spawn", { task: "t", machine: "laptop", folder: "app" }) as string

  expect((await wait(id))[id]).toMatchObject({ status: "failed", answer: expect.stringContaining("laptop is away") })
})

test("machine with detach, tools or agent is refused, and nothing reaches the host", async () => {
  let called = 0
  const { refused, conversation } = setup({ machine: () => Effect.sync(() => { called++; return "x" }) })

  for (const extra of [{ detach: true }, { tools: { shell: false } }, { agent: "reviewer" }])
    expect(await refused("spawn", { task: "t", machine: "laptop", folder: "app", ...extra })).toContain("a machine spawn can't")

  expect(called).toBe(0)
  expect(conversation.jobs.list()).toEqual({})
})

test("a sub-agent's machine spawn is refused, and nothing reaches the host", async () => {
  let called = 0
  const { refused, conversation } = setup({ machine: () => Effect.sync(() => { called++; return "x" }) }, 1)

  expect(await refused("spawn", { task: "t", machine: "laptop", folder: "app" })).toContain("a machine spawn starts from the main agent only")

  expect(called).toBe(0)
  expect(conversation.jobs.list()).toEqual({})
})

test("cancelling the job interrupts the host call", async () => {
  const started = Effect.runSync(Deferred.make<void>()), stopped = Effect.runSync(Deferred.make<void>())
  const { call, conversation } = setup({ machine: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)), Effect.as("never")) })

  const id = await call("spawn", { task: "t", machine: "laptop", folder: "app" }) as string
  await Effect.runPromise(Deferred.await(started))
  await call("cancel", id)

  await Effect.runPromise(Deferred.await(stopped).pipe(Effect.timeout("2 seconds")))
  expect(conversation.jobs.list()[id]?.status).toBe("cancelled")
})

test("without a host machine op (the plain TUI), the job fails with machines aren't available here", async () => {
  const { call, wait } = setup()

  const id = await call("spawn", { task: "t", machine: "laptop", folder: "app" }) as string

  expect((await wait(id))[id]).toMatchObject({ status: "failed", answer: expect.stringContaining("machines aren't available here") })
})

test("the per-turn spawn cap counts machine spawns", async () => {
  const { call, refused } = setup({ machine: () => Effect.never })

  for (let i = 0; i < MAX_SPAWNS_PER_TURN; i++) await call("spawn", { task: `t${i}`, machine: "laptop", folder: "app" })

  expect(await refused("spawn", { task: "one more", machine: "laptop", folder: "app" })).toContain("no more sub-agents this turn")
  expect(await refused("spawn", "an in-process one")).toContain("no more sub-agents this turn")
})

test("a machine spawn is effectful: the cell records an intent naming the machine before the host runs, and a resumed turn hands it back as interrupted without calling the host again", async () => {
  // A real guarded kernel: the built-in sends machine and folder in the call object, and the journal records the intent first.
  const dir = temporary(), recorded: Array<Entry> = []
  const kernel = makeGuardedKernel({ dir, builtins: resolve("src/tools/kernel-builtins.ts"), spareWorker: false, timeoutMs: 20_000 })
  const session = { id: "s", key: "sessions/s", dir, record: (role: string, text: string, extra: Record<string, unknown> = {}) => Effect.sync(() => { recorded.push({ role, text, extra }) }) } as unknown as SessionHandle
  let journaledFirst = false
  const host = { spawn: (arg: unknown) => Effect.sync(() => { journaledFirst = recorded.some((e) => e.role === "effect"); return `job for ${JSON.stringify(arg)}` }) }
  const code = `import { spawn } from "kernel"\nexport default spawn("run the tests", { machine: "laptop", folder: "app" })`
  const cell = await Effect.runPromise(kernel.run(code, host).pipe(Effect.provideService(CurrentSession, session)))

  expect(journaledFirst).toBe(true)
  expect(JSON.stringify(cell)).toContain('\\"machine\\":\\"laptop\\"')
  const intent = recorded.find((e) => e.role === "effect")!
  expect(intent.text).toContain('"machine":"laptop"')

  // The restart cut that cell off: resume hands it back as interrupted, listing the spawn, and never runs it again.
  let ran = 0
  const { note, entries } = await Effect.runPromise(Effect.gen(function* () {
    const s = yield* makeSession(SESSIONS)
    for (const l of [{ role: "user", text: "test it on the laptop" }, { role: "call", text: "kernel: spawn", tool: "kernel", args: { code }, started: true }, { role: "effect", text: intent.text, id: "e1", cell: 1, kernel: dir }])
      yield* s.record(l.role as "user", l.text, l)
    const note = yield* resumeWork(unfinishedTurn(s.dir)!, { kernel: () => Effect.sync(() => `ran ${++ran}`) }, newCallState(), 10_000).pipe(Effect.provideService(CurrentSession, s))
    return { note, entries: logEntries(readFileSync(join(s.dir, "main.jsonl"), "utf8")) }
  }).pipe(Effect.provide(diskStore(temporary()))))

  expect(ran).toBe(0)
  expect(note).toContain("interrupted")
  expect(note).toContain('"machine":"laptop"')
  expect(entries.filter((e) => e.role === "call").at(-1)).toMatchObject({ tool: "kernel", interrupted: true })
}, 30_000)
