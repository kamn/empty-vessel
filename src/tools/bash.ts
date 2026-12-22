import { randomUUIDv7 } from "bun"
import { closeSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { raw } from "../kernel/guard"
import * as Effect from "effect/Effect"
import { type Action, authorizeAction, withActionGuard } from "./action-guard"

// Output limits, the same as Pi's: at most 2000 lines or 50KB, whichever comes first, and the full output saved to a temp
// file. Kept from both ends: a third from the start (what ran, the first error) and the rest from the end (the verdict).
export const MAX_LINES = 2000
export const MAX_BYTES = 50 * 1024

// Whole lines from the start of `lines` (or the end, `fromEnd`) that fit `maxLines` and `maxBytes`.
const fit = (lines: ReadonlyArray<string>, maxLines: number, maxBytes: number, fromEnd: boolean) => {
  const kept: Array<string> = []
  let bytes = 0

  for (const line of fromEnd ? [...lines].reverse() : lines) {
    const size = Buffer.byteLength(line) + 1
    if (kept.length >= maxLines || bytes + size > maxBytes) break
    kept.push(line)
    bytes += size
  }

  return fromEnd ? kept.reverse() : kept
}

// `text` cut to the limits: its start and its end, with a note between them saying what was left out and where it is.
// A line too long to fit whole (minified JS, one huge JSON) is cut by bytes, without the half character a cut may leave.
export const truncateMiddle = (text: string) => {
  const lines = text.split("\n")
  const head = fit(lines, Math.floor(MAX_LINES / 3), Math.floor(MAX_BYTES / 3), false)
  const tail = fit(lines.slice(head.length), MAX_LINES - head.length, MAX_BYTES - Buffer.byteLength(head.join("\n")), true)
  if (head.length + tail.length === lines.length) return text

  const path = join(tmpdir(), `empty-vessel-bash-${randomUUIDv7()}.txt`)
  writeFileSync(path, text)

  const start = head.length > 0 ? head.join("\n") : Buffer.from(lines[0]!).subarray(0, MAX_BYTES / 3).toString().replace(/�+$/, "")
  const end = tail.length > 0 ? tail.join("\n") : Buffer.from(lines.at(-1)!).subarray(-Math.floor((MAX_BYTES * 2) / 3)).toString().replace(/^�+/, "")
  const first = head.length + 1
  const last = lines.length - tail.length
  const range = first >= last ? `line ${last}` : `lines ${first}-${last}`
  const omitted = head.length === 0 || tail.length === 0 ? `part of ${range}` : range // a line cut by bytes is partly shown
  return `${start}\n\n[... ${omitted} of ${lines.length} left out. Full output: ${path} (grep -n it, or read it with offset) ...]\n\n${end}`
}

// Progress bars and spinners redraw a line with \r: keep only what each line showed last.
export const collapseCarriageReturns = (text: string) =>
  !text.includes("\r") ? text
  : text.replace(/\r\n/g, "\n").split("\n").map((line) => line.split("\r").findLast((part) => part !== "") ?? "").join("\n")

// Run a shell command only after ActionGuard authorizes its exact proposal. With no configured guard, behavior is unchanged.
// This policy boundary is not OS isolation: use a sandbox/container for that.
// Returns the exit code plus the whole output as text, stopped after `timeoutMs`: code reads it (a cell's bash(), git's
// output in scope.ts), and a cut would make it silently wrong. Whoever shows it to a model or the user cuts it
// (truncateMiddle).
// A command's time limit unless it says otherwise: long enough for a repo's tests or build (30 s cut real runs short, and
// the model reran the same batch, which timed out again).
export const BASH_TIMEOUT_SECONDS = 120

export const runBash = (command: string, timeoutMs = BASH_TIMEOUT_SECONDS * 1000, authorize: (action: Action) => Effect.Effect<unknown, unknown> = authorizeAction) =>
  Effect.gen(function* () {
    const action = Object.freeze({ kind: "shell" as const, command, cwd: process.cwd(), timeoutMs })
    return yield* withActionGuard(action, executeBash(action), Effect.suspend(() => authorize(action)))
  })

// Non-interactive bash starts `cmd &` jobs with SIGINT ignored, and exec keeps it ignored: that's how a background job
// (a server the agent started) is told apart from the foreground command. Linux only (/proc); elsewhere nothing is.
const isBackgroundJob = (pid: number) => {
  try {
    const ignored = readFileSync(`/proc/${pid}/status`, "utf8").match(/^SigIgn:\s*([0-9a-f]+)/m)?.[1]
    return ignored !== undefined && (BigInt(`0x${ignored}`) & 2n) !== 0n // SIGINT is signal 2: bit 1
  } catch {
    return false
  }
}

const groupMembers = (pgid: number) =>
  readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
    try {
      return Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[2]) === pgid // field 5: pgrp
    } catch {
      return false
    }
  })

const signal = (pid: number, name: NodeJS.Signals) => { try { process.kill(pid, name) } catch {} } // already gone: nothing to do

// A timeout stops the foreground command and leaves background jobs running: SIGINT to the group (background jobs ignore
// it), then, if the shell is still there after 2 s, SIGKILL to every member that isn't a background job.
// ponytail: on macOS (no /proc) a foreground command that survives SIGINT gets the whole group killed, background jobs too.
const stopForeground = async (pgid: number, exited: () => boolean) => {
  signal(-pgid, "SIGINT")
  for (let waited = 0; waited < 2000 && !exited(); waited += 50) await Bun.sleep(50)
  if (exited()) return

  if (process.platform !== "linux") return signal(-pgid, "SIGKILL")
  for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL")
  signal(pgid, "SIGKILL") // the shell itself
}

const executeBash = ({ command, timeoutMs, cwd }: Extract<Action, { kind: "shell" }>) =>
  // The command runs in its own process group, writing stdout and stderr to a file rather than a pipe: a background job
  // that keeps the output open can't hold the call until the timeout, or block (a full pipe) once nobody reads it.
  // A stop (Ctrl+C aborts `signal`) kills the whole group, background jobs included.
  Effect.tryPromise(async (signal_) => {
    const out = join(tmpdir(), `empty-vessel-run-${randomUUIDv7()}.txt`)
    const fd = openSync(out, "w")
    const proc = raw.spawn(["bash", "-c", command], { cwd, stdin: "ignore", stdout: fd, stderr: fd, detached: true })
    closeSync(fd)

    let exited = false
    let timedOut = false
    const killGroup = () => signal(-proc.pid, "SIGKILL")
    const timer = setTimeout(() => { timedOut = true; void stopForeground(proc.pid, () => exited) }, timeoutMs)
    signal_.addEventListener("abort", killGroup)

    const code = await proc.exited
    exited = true
    clearTimeout(timer)
    signal_.removeEventListener("abort", killGroup)
    // ponytail: a background job still writing keeps the unlinked file's space until it exits; a log rotation is the upgrade.
    const text = collapseCarriageReturns(readFileSync(out, "utf8")).trim() || "(no output)"
    unlinkSync(out)

    // A timeout says what to do next: rerunning the same command only times out again.
    const limit = timeoutMs / 1000
    const stopped = ` (timed out after ${limit}s and was stopped; background jobs it started are still running. What it printed until then is below. To let it run longer, give it a longer timeout, e.g. bash(command, ${limit * 4}) in a cell; or split it into shorter commands)`
    return `exit ${code}${timedOut ? stopped : ""}\n${text}`
  }).pipe(Effect.orElseSucceed(() => `could not run: ${command}`))
