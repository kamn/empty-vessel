import { Effect } from "effect"
import { Config } from "./base/config"
import { CORRECTION, REVIEW, REVIEW_AT } from "./loop/endturn"
import { CHECK, SURE } from "./loop/handoff"
import { libraryDir, loadLibrary, loadPool, SHOW, SHOW_AT, systemOneTools, usableWith } from "./loop/library"
import { HIDE_BELOW, LINES } from "./loop/prune"
import { KEEP_AT, MAX_CANDIDATES, MAX_CHARS, MAX_FACTS } from "./loop/pull"
import { OPTIONS } from "./loop/steps"
import { DONE_AT, LIBRARY_SURE_AT, SURE_AT, VETO_BELOW } from "./loop/turn"
import { APPROVAL, DONE, NEXT } from "./plugins/index"
import { BUDGET_BYTES, MAX_CALLS, OPEN_AT, PICK_AT } from "./system-one/explore"
import { PRUNE_OVER } from "./system-two/dispatch"
import { DOUBTFUL_BELOW, UNCLEAR } from "./tools/judge-rules"

// What System One decides, for people (the apps' System One page), as a tree: when, then which decision, then where each
// answer leads. Built from the constants the loop runs on and the words System One reads, so it can't drift from them;
// only the sentences around the numbers are written here. What config.json turns off is under TURNED_OFF, with why.
export type SystemOneNode = {
  readonly label: string
  readonly level?: string // how sure it must be to get here, or a tool's own name
  readonly does?: "acts" | "asks" | "systemTwo" | "nothing" // what this answer leads to; a node on the way has none
  readonly about?: string
  readonly rules?: ReadonlyArray<string>
  readonly open?: boolean // shown open at first
  readonly branches?: ReadonlyArray<SystemOneNode>
}
export const TURNED_OFF = "Turned off"

const pct = (n: number) => `${Math.round(n * 100)}%`
const from = (n: number) => `${pct(n)} or more`
const under = (n: number) => `under ${pct(n)}`
const count = (n: number) => n.toLocaleString("en-US")
const upper = (s: string) => s[0]!.toUpperCase() + s.slice(1)
const words = (name: string) => upper(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase())
const acts = "acts", asks = "asks", systemTwo = "systemTwo", nothing = "nothing"

export const systemOneGuide = (project: string, home?: string): Effect.Effect<ReadonlyArray<SystemOneNode>, never, Config> => Effect.gen(function* () {
  const config = yield* Config
  const dir = libraryDir(project, home), usable = usableWith(config.kernel.tools)
  const learned = systemOneTools(loadLibrary(dir)).filter(usable), trial = loadPool(dir).filter((e) => e.for === "systemOne").filter(usable)
  const tools = [...learned.map((e) => ({ label: words(e.name), level: e.name, about: e.description })), ...trial.map((e) => ({ label: words(e.name), level: `${e.name}, on trial`, about: e.description }))]
  const policy = (config.plugins["jev-guard"]?.config as { prompt?: unknown } | undefined)?.prompt

  const off: Array<SystemOneNode> = []
  // The decision if config.json has it on; if not, why goes under TURNED_OFF.
  const when = (on: boolean, why: string, node: SystemOneNode) => {
    if (on) return [node]
    off.push({ label: node.label, does: nothing, about: why })
    return []
  }

  const arrives = when(config.memory.use === "graph" || !!config.memory.pull, "This agent’s memory doesn’t offer facts when a message arrives.", {
    label: "Pick memories", about: `It scores up to ${MAX_CANDIDATES} remembered facts by how much they help with the message.`,
    rules: [`The best come first: at most ${MAX_FACTS} facts and ${count(MAX_CHARS)} characters.`],
    branches: [{ label: "Use the memory", level: from(KEEP_AT), does: acts }, { label: "Leave it out", level: under(KEEP_AT), does: nothing }],
  })

  const step: Array<SystemOneNode> = [
    {
      label: "Choose the next step", open: true, about: `It’s asked: “${NEXT}”`,
      rules: ["If you choose a skill yourself, the first step goes straight to System Two.", `A turn has at most ${config.maxSteps} steps.`],
      branches: [
        { label: "Hand to System Two", level: `or ${under(SURE_AT)} on anything`, does: systemTwo, about: OPTIONS.escalate },
        {
          label: "Run a tool", open: true,
          branches: [
            { label: "Run it", does: acts, open: true, branches: [
              config.kernel.tools.files === "none" ? { label: "Gather files", does: nothing, about: "The agent can’t read files." } : {
                label: "Gather files", level: from(SURE_AT), does: acts, about: OPTIONS.gather, rules: ["It only reads, so it needs less certainty than a learned tool.", `It stops after ${MAX_CALLS} looks or ${count(BUDGET_BYTES / 1000)} KB of files.`],
                branches: [
                  { label: "Open a folder or file", level: from(OPEN_AT), does: acts, about: "It scores folders and files by how much the goal needs them." },
                  { label: "Keep it after a first look", level: from(PICK_AT), does: acts, about: "It reads a file’s first lines, then scores it again." },
                ],
              },
              ...(tools.length ? [{
                label: "Learned tools", level: from(LIBRARY_SURE_AT), does: acts, about: `Tools the agent wrote for this project, each for one kind of request. It can choose from ${tools.length === 1 ? "one tool" : `${tools.length} tools`}.`,
                rules: [
                  "A tool that already ran this turn isn’t offered again.",
                  ...(learned.length > SHOW ? [`With more than ${SHOW} learned tools, only the best ${SHOW} that score at least ${pct(SHOW_AT)} for the request are offered.`] : []),
                  ...(trial.length ? [`At most ${config.adoption.offerSystemOne} tools on trial are offered each turn.`] : []),
                ],
                branches: tools,
              } satisfies SystemOneNode] : []),
            ] },
            ...(tools.length ? [{ label: "Ask again: does it fit?", level: `a learned tool at ${pct(SURE_AT)} to ${pct(LIBRARY_SURE_AT)}`, does: asks, about: "It’s asked one yes-or-no question about just that tool.",
              branches: [{ label: "Yes: run it", does: acts }, { label: "Anything else", level: "System Two takes the step", does: systemTwo }] } satisfies SystemOneNode] : []),
          ],
        },
      ],
    },
    {
      label: "Decide when it’s done", about: `It’s asked: “${DONE}”`, rules: ["A turn never ends before there’s an answer."],
      branches: [
        { label: "After a step with an answer", branches: [{ label: "Finish", level: from(DONE_AT), does: acts }, { label: "Take another step", level: under(DONE_AT), does: nothing }] },
        { label: "After System Two answers", rules: ["If System Two was sent back and says the same again, the turn finishes."], branches: [{ label: "Finish", level: from(VETO_BELOW), does: acts }, { label: "System Two continues", level: under(VETO_BELOW), does: systemTwo }] },
        { label: "The answer asks you something", level: "always finishes", does: acts, about: "A question, or a request such as “reply done” or “paste it here”." },
      ],
    },
  ]

  const works = [
    ...when(config.kernel.tools.shell, "The agent can’t run commands.", {
      label: "Judge a check", about: "System Two hands over a check, such as a test run, and System One reads the end of its output.",
      rules: ["A command that exits with an error never counts as passed.", "If System One can’t answer, the command’s exit code decides."],
      branches: [
        { label: "Passed", about: CHECK.passed, rules: ["It finishes the turn only if System Two said this check finishes the work."],
          branches: [{ label: "Finish", level: from(SURE), does: acts }, { label: "System Two reads the output", level: under(SURE), does: systemTwo }] },
        { label: "Failed", level: "back to System Two", does: systemTwo, about: CHECK.failed },
        { label: "Broken", level: "back to System Two", does: systemTwo, about: CHECK.broken },
      ],
    }),
    {
      label: "Shorten long output", about: `When a command prints more than ${count(PRUNE_OVER)} characters, it scores each part.`,
      rules: ["The first and last parts always stay, and System Two can ask for what’s hidden."],
      branches: [{ label: "Keep the lines", level: from(HIDE_BELOW), does: acts, about: LINES.yes }, { label: "Hide them", level: under(HIDE_BELOW), does: nothing, about: LINES.no }],
    } satisfies SystemOneNode,
    ...when(config.kernel.tools.systemOne, "System Two isn’t allowed to ask it.", {
      label: "Answer System Two’s questions", about: `System Two writes the question and its answers. One answer is always added: “${UNCLEAR}”`, rules: ["The limit is for questions with two or three answers."],
      branches: [{ label: "The answer stands", level: from(DOUBTFUL_BELOW), does: acts }, { label: "Counts as unsure", level: under(DOUBTFUL_BELOW), does: systemTwo }],
    }),
    ...when(config.actionGuard.use.includes("jev-guard"), "Command approval by System One isn’t turned on.", {
      label: "Approve commands", about: "Before a shell command runs, it checks the command against your policy.",
      rules: [...(typeof policy === "string" && policy.trim() ? [`Your policy: ${policy.trim()}`] : []), "If System One gives no valid answer, the command is blocked."],
      branches: Object.entries(APPROVAL).map(([name, about]) => ({ label: upper(name), about, does: name === "allow" ? acts : name === "revise" ? systemTwo : name === "ask" ? asks : nothing })),
    }),
  ]

  const after = [
    ...when(config.nudges, "Memory reviews are turned off.", {
      label: "Notice corrections", about: CORRECTION.corrected.question, rules: ["A correction counts toward a memory review."],
      branches: [{ label: "A correction", level: from(REVIEW_AT), does: acts, about: CORRECTION.corrected.yes }, { label: "Not a correction", level: under(REVIEW_AT), does: nothing, about: CORRECTION.corrected.no }],
    }),
    ...when(config.learnAfterTurn, "Learning after every turn is turned off.", {
      label: "Review a finished turn", about: "After System Two worked, it decides whether the turn is worth learning from.", rules: Object.values(REVIEW).map((q) => q.question),
      branches: [{ label: "Start a review", level: `any yes at ${from(REVIEW_AT)}`, does: acts }, { label: "Move on", does: nothing }],
    }),
  ]

  return [
    ...(arrives.length ? [{ label: "When a message arrives", branches: arrives }] : []),
    { label: "Before every step", open: true, branches: step },
    { label: "While System Two works", branches: works },
    ...(after.length ? [{ label: "After a turn", branches: after }] : []),
    ...(off.length ? [{ label: TURNED_OFF, does: nothing, branches: off } satisfies SystemOneNode] : []),
  ]
})
