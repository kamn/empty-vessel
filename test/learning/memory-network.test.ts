import { expect, test } from "bun:test"
import { memoryNetwork } from "../../src/base/memory-network"

test("shared terms are separate from direct relations, and placement is stable", () => {
  const items = ["Calendar event", "Calendar reminders", "Workbench"].map((text, i) =>
    ({ id: String(i), text, scope: "project", evidence: [] }))
  const links = [{ from: "0", to: "2", type: "depends on" }]
  const graph = memoryNetwork(items, links)
  expect(graph).toEqual(memoryNetwork(items, links))
  expect(graph.edges).toEqual([
    { kind: "relation", type: "depends on", from: "0", to: "2" },
    { kind: "shared", type: "calendar", from: "0", to: "1" },
  ])
  expect(new Set(graph.nodes.map(p => [p.x, p.y].join(","))).size).toBe(3)
})

test("a shared observation is drawn once and no session text or cross-project fact leaks through", () => {
  const summary = { id: "observation", text: "PRIVATE transcript", kind: "turn", status: "supported" as const,
    usefulness: 0.5, evidence: 0, valid_from: null, valid_until: null }
  const source = { id: "session:PRIVATE", label: "PRIVATE", trust: "asserted" }
  const graph = memoryNetwork(["A","B"].map((id,i) => ({
    id, text: id, scope: "user", evidence: [
      { fact: summary, source, type: i ? "contradicts" as const : "supports" as const, weight: 1 },
      { fact: { ...summary, id: "PRIVATE" }, source: null, type: "supports" as const, weight: 1 },
    ],
  })), [])
  expect(graph.nodes.length).toBe(4)
  expect(graph.edges.map(e => e.type)).toEqual(["records","supports","contradicts"])
  expect(JSON.stringify(graph)).not.toContain("PRIVATE")
})

import { claimsOf, observationDetail, topicPull, topicsFor } from "../../src/base/memory-knowledge"
import type { GraphFact } from "../../src/base/graph-memory"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("atomic clauses and scoped, cited topic pull", () => {
  const rows = ["Calendar requires a key.", "Calendar sync is enabled.", "Build with Bun."].map((text,i) => ({id:"fact"+i,text,kind:"note"}))
  expect(topicsFor(rows)).toEqual(["Calendar","Calendar","Agent notes"])
  expect(topicPull(rows,"Calendar setup")[0]).toMatchObject({kind:"topic",citations:["fact0","fact1"]})
  expect(topicPull(rows,"Build")).toEqual(rows)
  expect(claimsOf("Personal is connected; OAuth requires read, and status can be checked.")).toHaveLength(3)
  expect(claimsOf("The shell runs `date; whoami`.")).toHaveLength(1)
})

test("excerpts verify log location, withhold secrets, reject unrelated sessions and never guess a quote", () => {
  const dir = mkdtempSync(join(tmpdir(),"km-"))
  try {
    const file = join(dir,"test")
    const text = "Access granted.\nCalendar is ready."
    const f = {source:"session:foo#0",attrs:{project:"here"},valid_from:10,kind:"turn",text:"Test → Access granted. Calendar is ready."} as unknown as GraphFact
    const detail = (changes: Partial<GraphFact>) => observationDetail({...f,...changes}, "here", null, () => file)
    writeFileSync(file,JSON.stringify({ts:10,role:"assistant",text})+"\n")
    expect(detail({})).toMatchObject({excerpt:text,origin:"Assistant reply"})
    expect(detail({attrs:{project:"away"}})).toBeUndefined()
    expect(detail({attrs:{project:"here",agent:"other"}})).toBeUndefined()
    expect(detail({valid_from:11})?.origin).toBe("Captured observation")
    expect(detail({text:"https://example.com/?code=SECRET&state=PRIVATE"})?.excerpt).toBe("[private URL]")
    expect(detail({text:"authorization: Basic SECRET"})?.excerpt).toBeUndefined()
    expect(detail({source:"session:../outside#0"})).toBeUndefined()
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

test("a verified user passage retains attribution without leaking callback parameters", () => {
  const dir = mkdtempSync(join(tmpdir(), "km-turn-"))
  try {
    const goal = "Sign in https://example.org/callback?code=PRIVATE&state=SECRET"
    const prompt = JSON.stringify({role:"user",text:goal,ts:1})+"\n"
    const file = join(dir, "session")
    writeFileSync(file, prompt + JSON.stringify({role:"assistant",text:"Signed in.",ts:2})+"\n")
    const f = {source:"session:chat#"+Buffer.byteLength(prompt),attrs:{project:"here"},valid_from:2,kind:"turn",
      text:goal+" → Signed in."} as unknown as GraphFact
    const detail = observationDetail(f, "here", null, () => file)
    expect(detail?.excerpt).toBe("User · Sign in [private URL]\nAssistant · Signed in.")
    expect(detail?.locator).not.toContain("chat")
    expect(topicsFor([{text:"Use Calendar"}, {text:"Use Calendar sync"}])).toEqual(["Calendar","Calendar"])
  } finally { rmSync(dir, {recursive:true,force:true}) }
})
