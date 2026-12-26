import type { LogEntry } from "../base/session"
import type { Conversation, Exchange } from "./turnkit"

export const CHAT_EXCHANGES = 10
export const systemEntry = (input: string, origin: string | undefined) =>
  origin === undefined || origin === "user" ? input : `[System entry, not from the user (origin: ${origin})]\n${input}`

export const quietJob = (origin: string | undefined, answer: string) =>
  origin === "cron" && (!answer.trim() || answer.trimStart().startsWith("[SILENT]"))

// Rows retain their original sequence numbers. A job's input is held until
// its answer is known so a quiet job never flashes in Chat or search.
export function visibleJournal<T extends LogEntry>(rows: readonly T[], origins?: ReadonlyMap<string, string>) {
  const visible: T[] = []
  let scheduled = -1
  for (const row of rows) {
    if (row.role === "user") {
      if (scheduled >= 0) visible.length = scheduled
      const origin = typeof row.origin === "string" ? row.origin : origins?.get(row.run)
      scheduled = origin === "cron" ? visible.length : -1
      visible.push(origin === row.origin ? row : { ...row, origin })
    } else if (row.role === "assistant" && scheduled >= 0) {
      if (quietJob("cron", row.text)) visible.length = scheduled
      else visible.push(row)
      scheduled = -1
    } else visible.push(row)
  }
  if (scheduled >= 0) visible.length = scheduled
  return visible
}

const gap = "\n[… shortened for Chat …]\n"
const chatText = (text: string) => text.length <= 8000 ? text : text.slice(0, 4000) + gap + text.slice(-(4000 - gap.length))

export const withFollowUps = (input: string, steers: readonly string[] = []) =>
  [input, ...steers.map(s => "User follow-up: " + s)].join("\n")

// Keep authorship separate until rendering. Corrections travel with their
// original request, including when the window slides past older exchanges.
export function exchanges(c: Pick<Conversation, "history" | "chatSteers">, count: number, chat: boolean, end = c.history.length) {
  const result: Exchange[] = []
  for (let i = end - 1; i >= 0 && result.length < count; i--) {
    const h = c.history[i]!
    if (chat && quietJob(h.origin, h.answer)) continue
    const user = withFollowUps(h.user, c.chatSteers?.get(i))
    result.push({ ...h, user: chat ? chatText(user) : user, answer: chat ? chatText(h.answer) : h.answer })
  }
  return result.reverse()
}

// A saved eval carries the same bounded data as a new Chat turn, with no
// provider-specific items, tool output, or messages after the selected turn.
export function chatHistory(entries: readonly LogEntry[]) {
  const history: Exchange[] = [], chatSteers = new Map<number, string[]>()
  let pending: Pick<Exchange, "user" | "origin"> | undefined
  for (const e of entries) {
    if (e.role === "user") {
      pending = { user: e.text, ...(typeof e.origin === "string" && e.origin !== "user" ? { origin: e.origin } : {}) }
      chatSteers.delete(history.length)
    } else if (pending && e.role === "steer") {
      if (!chatSteers.has(history.length)) chatSteers.set(history.length, [])
      chatSteers.get(history.length)!.push(e.text)
    } else if (pending && e.role === "assistant") {
      history.push({ ...pending, answer: e.text })
      pending = undefined
    }
  }
  return exchanges({ history, chatSteers }, CHAT_EXCHANGES, true)
}
