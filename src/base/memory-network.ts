import { createHash } from "node:crypto"
import type { GraphOps, GraphWhy } from "./graph-memory"
import { claimsOf, topicsFor, type Detail } from "./memory-knowledge"

type Point = { topic?: string; claims?: string[]; detail?: Detail; id: string; kind: "fact" | "observation" | "source"; label: string; x: number; y: number }
type Edge = { from: string; to: string; type: string; kind: "source" | "evidence" | "relation" | "shared" }
type Item = { id: string; text: string; scope: string; evidence: GraphWhy["evidence"] }

export const sourceName = (ref?: string) => !ref ? "Fact" : ref === "migration" ? "Notes" : ref === "user" ? "User"
  : ref.startsWith("session:") ? "Session" : ref.startsWith("run:") ? "Run" : "Other"

// Only compare terms from the visible facts. These optional hints never become graph evidence.
const ignore = new Set("this that from with about after before under empty vessel here should must always every using have these those only when what where into another first last requested other instead include use need keep live user separate their using without explicit your does through prefer than them will also they more following".split(" "))
function sharedTerms(items: Item[], edges: Edge[]) {
  const terms = new Map<string, Set<number>>()
  for (const [i, item] of items.entries()) {
    const words = item.text.replace(/https?:\/\/\S+|\S*\/\S+/g, " ").match(/\p{L}[\p{L}-]{3,}/gu) ?? []
    for (const word of words) {
      const key = word.toLowerCase()
      if (ignore.has(key)) continue
      if (!terms.has(key)) terms.set(key, new Set())
      terms.get(key)!.add(i)
    }
  }
  const pairs = new Map<string, { a: number; b: number; terms: string[] }>()
  for (const [word, ids] of terms) {
    if (ids.size < 2 || ids.size > 6) continue
    for (const a of ids) for (const b of ids) if (a < b) {
      const key = a + ":" + b
      if (!pairs.has(key)) pairs.set(key, { a, b, terms: [] })
      pairs.get(key)!.terms.push(word)
    }
  }
  const degree = items.map(() => 0)
  for (const { a, b, terms } of [...pairs.values()].sort((x, y) => y.terms.length - x.terms.length)) {
    if (degree[a]! >= 3 || degree[b]! >= 3) continue
    if (terms.length === 1 && terms[0]!.length < 6 && ![a,b].every(i =>
      items[i]!.text.split(/[^\p{L}-]/u).some(w => /^[A-Z]/.test(w) && w.toLowerCase() === terms[0]))) continue
    edges.push({ from: items[a]!.id, to: items[b]!.id, kind: "shared", type: terms.slice(0, 3).join(", ") })
    degree[a]!++
    degree[b]!++
  }
}

// Seed neighboring scopes together, pull linked facts closer and separate their labels.
// Settle once per snapshot. Large networks keep their spiral placement to bound work.
function place(facts: Point[], edges: Edge[]) {
  const n = facts.length
  if (n < 2 || n > 240) return
  const byID = new Map(facts.map((p, i) => [p.id, i]))
  const springs = edges.flatMap(e => {
    const a = byID.get(e.from), b = byID.get(e.to)
    return a === undefined || b === undefined ? [] : [{ a, b, strength: e.kind === "shared" ? .035 : .075 }]
  })
  const seed = facts.map(p => ({ ...p }))
  for (let pass = 0; pass < 85; pass++) {
    const delta = facts.map((p, i) => ({ x: (seed[i]!.x - p.x) * .032, y: (seed[i]!.y - p.y) * .032 }))
    function push(i: number, j: number, target: number, strength: number, repel = false) {
      const a = facts[i]!, b = facts[j]!, dx = a.x - b.x, dy = a.y - b.y
      const d = Math.max(0.01, Math.hypot(dx, dy * 1.35))
      if (repel && d >= target) return
      const amount = (target - d) * strength / d
      delta[i]!.x += dx * amount
      delta[i]!.y += dy * amount
      delta[j]!.x -= dx * amount
      delta[j]!.y -= dy * amount
    }
    for (const s of springs) push(s.a, s.b, 120, s.strength)
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) push(i, j, 127, .36, true)
    }
    facts.forEach((p, i) => {
      p.x += delta[i]!.x
      p.y += delta[i]!.y
      const d = Math.hypot(p.x, p.y)
      if (d < 150 && d > 0) { p.x *= 150 / d; p.y *= 150 / d }
    })
  }
}

// Evidence observations keep their own IDs. Source identifiers may contain private paths or
// session keys. Only supply scoped, sanitized excerpts when the owner requests them.
export function memoryNetwork(items: Item[], relations: ReturnType<NonNullable<GraphOps["relations"]>>, details?: Map<string, Detail>) {
  const edges: Edge[] = relations.map(({ from, to, type }) => ({ from, to, type, kind: "relation" }))
  const n = items.length
  const facts = items.map((item, i): Point => {
    const a = n > 240 ? i * 2.39996 : (i + .35) * Math.PI * 2 / n - 2.9
    const r = n > 240 ? 64 * Math.sqrt(i + 1) : Math.max(175, 58 * Math.sqrt(n)) * (.77 + (i * .618 % 1) * .63)
    const label = item.text.replace(/[`*_#“”"]/g, "").split(/[:;,.!?]|\s[–—]/)[0]!.trim().split(/\s+/).slice(0, 3).join(" ")
    return { id: item.id, kind: "fact", label: (label || item.text).slice(0, 25), x: Math.cos(a)*r, y: Math.sin(a)*r }
  })
  if (details) {
    const topics = topicsFor(items)
    facts.forEach((node, i) => {
      node.topic = topics[i]!
      const claims = claimsOf(items[i]!.text)
      if (claims.length > 1) node.claims = claims
    })
  }
  const visible = new Set(facts.map(p => p.id))
  const sources = new Map<string, Point>(), observations = new Map<string, Point>()
  const refs = new Map<string, string>()
  for (const item of items) for (const e of item.evidence) {
    const from = e.fact.id
    if (e.source && !observations.has(from)) {
      const key = "src-" + createHash("sha256").update(e.source.id).digest("hex").slice(0, 20)
      sources.set(key, { id: key, label: sourceName(e.source.id), kind: "source", x: 0, y: 0 })
      const detail = details?.get(from)
      if (detail?.locator.startsWith("Session ")) sources.get(key)!.label = detail.locator.split(" · ")[0]!
      observations.set(from, { id: from, ...(detail ? { detail } : {}), label: detail?.title ?? e.fact.kind, kind: "observation", x: 0, y: 0 })
      refs.set(from, item.id)
      edges.push({ from: key, to: from, kind: "source", type: "records" })
    }
    if (e.source || visible.has(from)) edges.push({ from, to: item.id, type: e.type, kind: "evidence" })
  }
  sharedTerms(items, edges)
  place(facts, edges)
  const byID = new Map(facts.map(p => [p.id, p]))
  const counts = new Map<string, number>()
  for (const p of observations.values()) {
    const target = byID.get(refs.get(p.id)!)!
    const i = counts.get(target.id) ?? 0
    counts.set(target.id, i + 1)
    const a = Math.atan2(target.y, target.x) + (i % 2 ? -1 : 1) * Math.ceil(i / 2) * .69
    const r = 60 + Math.floor(i / 8) * 25
    p.x = target.x - r * Math.cos(a)
    p.y = target.y - r * Math.sin(a)
  }
  if (sources.size > 1) {
    const homes = new Map<string, Point>()
    for (const edge of edges) if (edge.kind === "source") homes.set(edge.from, observations.get(edge.to)!)
    let i = 0
    for (const source of sources.values()) {
      const p = homes.get(source.id)!
      const angle = Math.atan2(p.y, p.x) + .28 * (++i % 3 - 1)
      source.x = p.x - Math.cos(angle) * 60
      source.y = p.y - Math.sin(angle) * 60
    }
  }
  const nodes = [...facts, ...observations.values(), ...sources.values()]
  // Keep even small evidence markers individually selectable, including shared evidence.
  if (nodes.length <= 400) for (let pass = 0; pass < 24; pass++) {
    for (let i = 1; i < nodes.length; i++) for (let j = 0; j < i; j++) {
      const a = nodes[i]!, b = nodes[j]!
      const gap = a.kind === "observation" && b.kind === "observation" ? 34 : 56
      const dx = a.x - b.x, dy = a.y - b.y
      if (Math.abs(dx) >= gap || Math.abs(dy) >= gap) continue
      const d = Math.hypot(dx, dy)
      if (d >= gap) continue
      const x = d ? dx / d : 1, y = d ? dy / d : 0
      const move = (gap - d) / 2
      a.x += x * move; a.y += y * move
      b.x -= x * move; b.y -= y * move
    }
  }
  for (const node of nodes) { node.x = Math.round(node.x); node.y = Math.round(node.y) }
  return { nodes, edges }
}
