import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { projectDir } from "../../src/base/project"
import { diskStore } from "../../src/base/store"
import { pastSessions } from "../../src/loop/past"
import { withIndex } from "../../src/loop/recall"

// A session file in the Store: its project line, then messages.
const session = (home: string, id: string, project: string, lines: ReadonlyArray<readonly [string, string, number]>) => {
  mkdirSync(join(home, "sessions", id), { recursive: true })
  const entries = [{ role: "project", text: project, checks: projectDir(project), ts: 0 }, ...lines.map(([role, text, ts]) => ({ role, text, ts }))]
  writeFileSync(join(home, "sessions", id, "main.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n")
}

test("pastSessions: a bare query still works (discover): this project's matching sessions with session ids and times; other projects and the current session left out", async () => {
  const home = mkdtempSync(join(tmpdir(), "empty-vessel-home-"))
  writeFileSync(join(home, "config.json"), JSON.stringify({ ui: "plain", systemOne: { use: "fake" }, systemTwo: { use: "fake" } }))
  const here = mkdtempSync(join(tmpdir(), "empty-vessel-proj-")), elsewhere = mkdtempSync(join(tmpdir(), "empty-vessel-other-"))
  session(home, "01-old", here, [["user", "Should the cache use Redis?", 1000], ["assistant", "We decided: no Redis, an LRU cache in memory.", 2000], ["thread", "Redis cache internals", 2500]])
  session(home, "02-other", elsewhere, [["assistant", "Redis cache for the other project", 3000]])
  session(home, "03-new", here, [["assistant", "Redis cache is back on the table", 4000]])
  session(home, "04-current", here, [["user", "what did we decide about the redis cache?", 5000]])

  const found = await Effect.runPromise(pastSessions("redis CACHE", { cwd: here, exclude: "04-current" }).pipe(Effect.provide(diskStore(home))))

  expect(found.sessions.map((s) => s.session).sort()).toEqual(["01-old", "03-new"])
  const old = found.sessions.find((s) => s.session === "01-old")!
  expect(old.messages.map((m) => m.role).sort()).toEqual(["assistant", "user"])
  expect(old.messages.find((m) => m.role === "assistant")!.at).toBe(new Date(2000).toISOString())
  expect(old.messages.find((m) => m.role === "assistant")!.text).toContain("LRU **cache**")
  expect((await Effect.runPromise(pastSessions({ query: "redis", limit: 1 }, { cwd: here }).pipe(Effect.provide(diskStore(home))))).sessions).toHaveLength(1)
  expect((await Effect.runPromise(pastSessions("  ", { cwd: here }).pipe(Effect.provide(diskStore(home))))).sessions).toEqual([])
})

test("Chat recall searches earlier exchanges in this session only, then scrolls to the original text", async () => {
  const home = mkdtempSync(join(tmpdir(), "empty-vessel-chat-"))
  session(home, "main", home, [["user", "Use a thimble", 1], ["assistant", "Understood", 2], ["user", "What about the thimble?", 3]])
  session(home, "other", home, [["assistant", "Another thimble", 4]])
  const options = { cwd: home, exclude: "main", chat: "main" }
  const query = { query: "thimble", session: "current", allProjects: true }
  const search = await Effect.runPromise(pastSessions(query, options).pipe(Effect.provide(diskStore(home))))
  expect(search.sessions.map(s => s.session)).toEqual(["main"])
  expect(search.sessions[0]!.messages.map(m => m.seq)).toEqual([1])
  const scroll = await Effect.runPromise(pastSessions({ mode: "scroll", session: "current", seq: 1, window: 1 }, options).pipe(Effect.provide(diskStore(home))))
  expect(scroll.sessions[0]!.messages.map(m => m.text)).toEqual(["Use a thimble", "Understood"])
  await expect(Effect.runPromise(pastSessions(query, { cwd: home, exclude: "main" }).pipe(Effect.provide(diskStore(home))))).rejects.toThrow("only available in Chat")
})

test("first Chat lookup backfills mid-turn corrections in an existing recall index", async () => {
  const home = mkdtempSync(join(tmpdir(), "empty-vessel-chat-"))
  session(home, "main", home, [["user", "Make it blue", 1], ["steer", "Actually vermilion", 2], ["assistant", "Done", 3]])
  const store = diskStore(home)
  await Effect.runPromise(pastSessions("blue", { cwd: home }).pipe(Effect.provide(store)))
  const options = { cwd: home, exclude: "main", chat: "main" }
  for (let i = 0; i < 2; i++) {
    const search = await Effect.runPromise(pastSessions({ query: "vermilion", session: "current" }, options).pipe(Effect.provide(store)))
    expect(search.sessions[0]!.messages.map(m => m.seq)).toEqual([2])
  }
})

test("Chat recall hides silent jobs in existing indexes, across appends, and when reading around a result", async () => {
  const home = mkdtempSync(join(tmpdir(), "empty-vessel-chat-"))
  session(home, "main", home, [["user", "Check status?", 1], ["assistant", "User update", 2]])
  const file = join(home, "sessions/main/main.jsonl")
  const record = (role: string, text: string, origin?: string) =>
    appendFileSync(file, JSON.stringify({ role, text, origin, ts: 3 }) + "\n")
  const options = { cwd: home, exclude: "main", chat: "main" }
  const store = diskStore(home)
  const search = (query: string) => Effect.runPromise(pastSessions({ query, session: "current" }, options).pipe(Effect.provide(store)))
  record("user", "Check status?", "cron")
  record("assistant", "[SILENT] obsolete")
  // A pre-upgrade index has the quiet reply and a version-1 Chat marker.
  await Effect.runPromise(pastSessions("obsolete", { cwd: home }).pipe(Effect.provide(store)))
  await Effect.runPromise(withIndex(db => Effect.sync(() => {
    db.run("INSERT OR REPLACE INTO meta (key,value) VALUES ('chat:main',1)")
  })).pipe(Effect.provide(store)))
  expect((await search("obsolete")).sessions).toEqual([])
  record("user", "Check status?", "cron")
  record("steer", "private correction")
  expect((await search("correction")).sessions).toEqual([])
  record("assistant", "[SILENT] hidden")
  record("user", "Check status?", "cron")
  expect((await search("hidden")).sessions).toEqual([])
  record("assistant", "Scheduled update")
  expect((await search("update")).sessions[0]!.messages.map(m => m.seq).sort()).toEqual([2, 9])
  expect((await search("correction")).sessions).toEqual([])
  const read = await Effect.runPromise(pastSessions({ mode: "read", session: "current" }, options).pipe(Effect.provide(store)))
  expect(read.sessions[0]!.messages.map(m => m.seq)).toEqual([1, 2, 8, 9])
})
