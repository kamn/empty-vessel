import { createHash } from "node:crypto"
import type { GraphFact, GraphOps } from "./graph-memory"
import { tail } from "./files"

// A read-only decomposition. Original links stay on the note, never copied onto
// individual clauses. Don't split in a command, link, quoted string or example.
export function claimsOf(text: string): string[] {
  const claims: string[] = []
  let start = 0
  for (const match of text.matchAll(/`[^`]*`|"[^"]*"|“[^”]*”|;\s+|[.!?]\s+(?=[A-Z])|,\s+(?:and|but)\s+(?=[\w-]+(?:\s+[\w-]+){0,3}\s+(?:can|will|is|are|has|uses?|requires?|must|should|was|were)\b)/g)) {
    const token = match[0]
    if (!/^[;,.!?]/.test(token)) continue
    const end = match.index! + (/^[.!?]/.test(token) ? 1 : 0)
    const part = text.slice(start, end).trim()
    if (part.length < 8 || /\b(?:e\.g|i\.e|Dr|Mr|Mrs|vs)\.$/.test(part)) continue
    claims.push(part)
    start = match.index! + token.length
  }
  const rest = text.slice(start).trim()
  if (rest) claims.push(rest)
  return claims
}

// Extractive summaries are rebuilt from visible facts. A sentence is never
// generated from an observation or from information outside this snapshot.
const skip = new Set("the and for can you are should was has its not but any add use all new get run live existing each have used only our how where what when then from your that these those such explicitly here which will one two make set take read write see other via like who want keep want using empty-vessel task tasks command commands tools tool calls call cli clis check checks note here ask about more than into some both way may don this that when with from there they their user always uses using prefer prefers should before after must project agent empty vessel working setup only have need about into does other first every never also through without default where which current available under each requires source personal files file them config notes your avoid".split(" "))
export function topicsFor(items: readonly { text: string; scope?: string }[]) {
  const freq = new Map<string, number>(), labels = new Map<string, string>()
  const rows = items.map(({ text }) => {
    const words = text.replace(/https?:\/\/\S+|\S*\/\S+/g, " ").match(/\p{L}[\p{L}\d-]{2,24}/gu) ?? []
    const keys = new Set<string>()
    for (const word of words) {
      const key = word.toLowerCase()
      if (skip.has(key) || keys.has(key) || /\d{3}/.test(key)) continue
      keys.add(key)
      freq.set(key, (freq.get(key) ?? 0) + 1)
      if (!labels.has(key) || /^[A-Z]/.test(word)) labels.set(key, word)
    }
    return [...keys]
  })
  return rows.map((keys, i) => {
    let best = "", high = 0
    keys.forEach((key, j) => {
      const n = freq.get(key)!
      if (n < 2 || (n > Math.max(5, items.length * 0.4) && j !== 0)) return
      const score = 12 / (1 + j) + Math.min(5, n) + (/[A-Z]/.test(labels.get(key)!) ? 4 : 0)
      if (score > high) { best = key; high = score }
    })
    const name = labels.get(best)
    return name ? name[0]!.toUpperCase() + name.slice(1) :
      items[i]!.scope === "project" ? "Project notes" : items[i]!.scope === "user" ? "User preferences" : "Agent notes"
  })
}

export type Detail = { title: string; excerpt?: string; at: number; locator: string; origin: string }

// Redact before truncation. Never transmit raw session identifiers, arbitrary
// source labels, URL parameters, environment strings or source attributes.
export function excerpt(text: string) {
  if (/-----BEGIN .*PRIVATE KEY|\b(?:password|passwd|authorization|secret|cookie|api[_ -]?key|access[_ -]?token|refresh[_ -]?token)\b\s*["']?\s*(?:[:=]|is\b)|\bBearer\s+\S+/i.test(text)) return undefined
  const safe = text.replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[a-z\d_-]+/gi, "[redacted]")
    .replace(/\b[A-Z][A-Z_\d]*=(?:"[^"]*"|'[^']*'|\S+)/g, "[redacted]")
    .replace(/https?:\/\/[^\s<>]*[?@#][^\s<>]*/gi, "[private URL]")
    .replace(/\b(?:code|state|token|key|signature|password)=[^\s&]+/gi, "[redacted]")
    .replace(/[\w.+/-]{28,}={0,2}/g, "[redacted]")
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim()
  return safe.length > 420 ? Array.from(safe).slice(0,420).join("") + "…" : safe || undefined
}

// Read a bounded slice at the captured byte offset. A replaced journal must
// match the captured time, role and text before we label a passage original.
function original(f: GraphFact, file: string, offset: number) {
  try {
    const line = tail(file, offset, offset + 65536).text.split("\n",1)[0]
    if (!line) return
    const e = JSON.parse(line)
    if (e.ts !== f.valid_from || typeof e.text !== "string") return
    const normalize = (s: string) => s.replace(/\s+/g," ").trim().slice(0,300)
    if (f.kind === "turn" && e.role === "assistant" && normalize(e.text) && f.text.endsWith(normalize(e.text))) {
      return e.text.trim()
    }
    if (f.kind === "check" && e.role === "check" && normalize("check " + e.verdict + ": " + e.text) === f.text) return e.text
    if (f.kind === "effect" && e.role === "effect" && normalize(e.text + " → " + e.outcome) === f.text) return e.text
    if (f.kind === "command" && e.role === "command" && normalize(e.text) === f.text) return e.text
  } catch { /* missing or rotated session: keep the captured record */ }
}

export function observationDetail(f: GraphFact, project: string, agent: string | null, folder: (key: string) => string): Detail | undefined {
  const at = f.valid_from ?? f.learned_at
  if (f.source === "migration" || f.source === "user") {
    return { title: f.source === "migration" ? "Imported note" : "User statement", origin: "Stored text",
      locator: f.source === "migration" ? "Markdown import" : "Memory entry", at, excerpt: excerpt(f.text) }
  }
  if (f.attrs.project !== project || (f.attrs.agent ?? null) !== agent) return
  const match = /^session:([a-zA-Z0-9_-]+)#(\d+)$/.exec(f.source ?? "")
  if (!match) {
    if (typeof f.attrs.quote !== "string") return
    return { title: "Document", origin: "Stored quotation", at, locator: "Document excerpt", excerpt: excerpt(f.attrs.quote) }
  }
  const title = f.kind === "turn" ? "Conversation" : f.kind === "check" ? (f.text.startsWith("check passed:") ? "Passed check" : f.text.startsWith("check failed:") ? "Failed check" : "Check") : f.kind === "effect" ? "File change" : "Command"
  const offset = Number(match[2])
  if (!Number.isSafeInteger(offset)) return
  const file = folder("sessions/" + match[1] + "/main.jsonl")
  const raw = original(f, file, offset)
  const ref = createHash("sha256").update(match[1]!).digest("hex").slice(0, 8)
  // A turn's evidence may be in what the user said. Include a user passage only
  // if the previous user record and this answer reproduce that captured pair.
  let prompt: string | undefined
  if (raw && f.kind === "turn" && offset) {
    try {
      const lines = tail(file, Math.max(0, offset - 65536), offset).text.trimEnd().split("\n")
      for (const line of lines.reverse()) {
        const entry = JSON.parse(line)
        if (entry.role === "assistant" || entry.role === "forked") break
        if (entry.role !== "user") continue
        const short = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300)
        if (typeof entry.text === "string" && short(entry.text) + " → " + short(raw) === f.text) {
          prompt = excerpt(entry.text)
        }
        break
      }
    } catch { /* the matching prompt is outside the bounded slice */ }
  }
  const quote = excerpt(raw ?? f.text)
  const clip = (s: string) => s.length > 200 ? Array.from(s).slice(0, 200).join("") + "…" : s
  return { title, at, locator: "Session " + ref + " · byte " + offset,
    origin: prompt && quote ? "Conversation excerpts" : raw ? (f.kind === "turn" ? "Assistant reply" : "Source excerpt") : "Captured observation",
    excerpt: prompt && quote ? "User · " + clip(prompt) + "\nAssistant · " + clip(quote) : quote }
}

export function detailsFor(ops: GraphOps, ids: Set<string>, project: string, agent: string | null) {
  return [...ids].map(id => ops.show(id)).filter((f): f is GraphFact =>
    !!f && f.retired_at === null && (f.source === "migration" || f.source === "user" ||
      (f.attrs.project === project && (f.attrs.agent ?? null) === agent)))
}

// For a named topic, let the existing relevance pass score a short, cited
// extract first. Keep every underlying id for usage accounting.
export function topicPull(rows: { id: string; text: string; kind?: string; scope?: string }[], goal: string) {
  const topics = topicsFor(rows)
  const words = new Set(goal.toLowerCase().match(/\p{L}[\p{L}\d-]{2,24}/gu))
  const used = new Set<string>()
  const briefs = []
  for (const topic of new Set(topics)) {
    if (!words.has(topic.toLowerCase())) continue
    const members = rows.filter((r,i) => topics[i] === topic && r.text.length <= 240).slice(0,3)
    if (members.length < 2) continue
    for (const m of members) used.add(m.id)
    briefs.push({ kind: "topic", id: members[0]!.id, citations: members.map(m => m.id),
      text: topic + "\n" + members.map(m => "[" + m.id.slice(-8) + "] " + m.text).join("\n") })
  }
  return [...briefs, ...rows.filter(r => !used.has(r.id)).map(({scope, ...r}) => r)]
}
