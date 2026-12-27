import { Effect } from "effect"
import { ROOT } from "./answer"
import { listAgents, loadAgent } from "./base/agents"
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

// What System One decides, for people (the apps' System One page): each decision's choices, in the words System One
// reads, and the rules code applies to its answer. Built from the constants the loop runs on, so it can't drift from them;
// only the sentences around the numbers are written here.
export type SystemOneDecision = {
  readonly title: string
  readonly about: string
  readonly choices: ReadonlyArray<{ readonly name: string; readonly when: string; readonly tag?: string }>
  readonly rules: ReadonlyArray<string>
  readonly off?: string // why this decision isn't being made now
}

const pct = (n: number) => `${Math.round(n * 100)}%`
const count = (n: number) => n.toLocaleString("en-US")
const yesNo = (questions: Readonly<Record<string, { readonly question: string; readonly yes: string }>>) =>
  Object.values(questions).map((q) => ({ name: q.question, when: `Yes: ${q.yes}` }))

export const systemOneGuide = (project: string, home?: string): Effect.Effect<ReadonlyArray<SystemOneDecision>, never, Config> => Effect.gen(function* () {
  const config = yield* Config
  const dir = libraryDir(project, home), usable = usableWith(config.kernel.tools)
  const learned = systemOneTools(loadLibrary(dir)).filter(usable), trial = loadPool(dir).filter((e) => e.for === "systemOne").filter(usable)
  const agents = yield* Effect.forEach(listAgents(home), ({ name }) => loadAgent(name, home).pipe(Effect.option)).pipe(Effect.map((all) => all.flatMap((a) => a._tag === "Some" ? [a.value] : [])))
  const guard = config.actionGuard.use.includes("jev-guard")
  const policy = (config.plugins["jev-guard"]?.config as { prompt?: unknown } | undefined)?.prompt

  return [
    {
      title: "Choose the next step",
      about: "Before every step, System One picks one of these actions, says how sure it is, and says whether the goal is done.",
      choices: [
        { name: "Gather files", when: OPTIONS.gather },
        { name: "Hand to System Two", when: OPTIONS.escalate },
        ...learned.map((e) => ({ name: e.name, when: e.description, tag: "Learned tool" })),
        ...trial.map((e) => ({ name: e.name, when: e.description, tag: "On trial" })),
      ],
      rules: [
        `It’s asked: “${NEXT}”`,
        `If it’s less than ${pct(SURE_AT)} sure, System Two takes the step.`,
        `A tool needs ${pct(LIBRARY_SURE_AT)}. From ${pct(SURE_AT)} up to that, System One is asked once more whether the tool fits; anything but yes goes to System Two.`,
        `A tool that already ran this turn isn’t offered again.`,
        ...(learned.length > SHOW ? [`With more than ${SHOW} learned tools, only the best ${SHOW} that score at least ${pct(SHOW_AT)} for the request are offered.`] : []),
        ...(trial.length ? [`At most ${config.adoption.offerSystemOne} tools on trial are offered each turn.`] : []),
        `If you choose a skill yourself, the first step goes straight to System Two.`,
        `A turn has at most ${config.maxSteps} steps.`,
      ],
    },
    {
      title: "Decide when it’s done",
      about: `Asked with every step: “${DONE}”`,
      choices: [],
      rules: [
        `A turn never ends before there’s an answer.`,
        `Once there is one, it ends when “done” is at least ${pct(DONE_AT)}.`,
        `Right after System Two answers, it ends unless “done” is below ${pct(VETO_BELOW)}; then System Two continues.`,
        `A question for you always ends the turn.`,
      ],
    },
    {
      title: "Judge a check",
      about: "When System Two hands over a check, such as a test run, System One reads the end of its output.",
      choices: Object.entries(CHECK).map(([name, when]) => ({ name: name[0]!.toUpperCase() + name.slice(1), when })),
      rules: [
        `A command that exits with an error never counts as passed.`,
        `A pass ends the turn only if System Two said the check finishes the work and System One is at least ${pct(SURE)} sure. Otherwise System Two reads the output.`,
        `If System One can’t answer, the command’s exit code decides.`,
      ],
      ...(config.kernel.tools.shell ? {} : { off: "The agent can’t run commands." }),
    },
    {
      title: "Pick files to read",
      about: "After choosing Gather files, System One scores folders and files by how much the goal needs them.",
      choices: [],
      rules: [
        `A folder or file is opened at ${pct(OPEN_AT)} or more.`,
        `After its first lines are read, a file is kept at ${pct(PICK_AT)} or more.`,
        `It stops after ${MAX_CALLS} looks or ${count(BUDGET_BYTES / 1000)} KB of files.`,
      ],
      ...(config.kernel.tools.files === "none" ? { off: "The agent can’t read files." } : {}),
    },
    {
      title: "Pick memories",
      about: "At the start of a turn, System One scores up to " + MAX_CANDIDATES + " remembered facts by how much they help.",
      choices: [],
      rules: [`Facts at ${pct(KEEP_AT)} or more are used, best first: at most ${MAX_FACTS} facts and ${count(MAX_CHARS)} characters.`],
      ...(config.memory.use === "graph" || config.memory.pull ? {} : { off: "This agent’s memory doesn’t offer facts at the start of a turn." }),
    },
    {
      title: "Shorten long output",
      about: `When a command prints more than ${count(PRUNE_OVER)} characters, System One scores each part for System Two.`,
      choices: [{ name: "Keep", when: LINES.yes }, { name: "Hide", when: LINES.no }],
      rules: [`A part is hidden only below ${pct(HIDE_BELOW)}.`, `The first and last parts always stay, and System Two can ask for what’s hidden.`],
    },
    {
      title: "Answer System Two’s questions",
      about: "System Two can ask it to judge evidence, choosing from answers System Two writes. One answer is always added:",
      choices: [{ name: "Unclear", when: UNCLEAR }],
      rules: [`With two or three answers, less than ${pct(DOUBTFUL_BELOW)} sure counts as unsure.`],
      ...(config.kernel.tools.systemOne ? {} : { off: "System Two isn’t allowed to ask it." }),
    },
    {
      title: "Pick an agent",
      about: "For the first message of a conversation, System One picks who should handle it.",
      choices: [{ name: "Itself", when: ROOT }, ...agents.map((a) => ({ name: a.name, when: a.description || a.name, tag: `Needs ${pct(a.confidence)}` }))],
      rules: ["Below an agent’s own bar, the main agent handles it."],
      ...(agents.length ? {} : { off: "No other agents are set up." }),
    },
    {
      title: "Approve commands",
      about: "Before a shell command runs, System One checks it against your policy.",
      choices: Object.entries(APPROVAL).map(([name, when]) => ({ name: name[0]!.toUpperCase() + name.slice(1), when })),
      rules: [...(typeof policy === "string" && policy.trim() ? [`Your policy: ${policy.trim()}`] : []), "If System One gives no valid answer, the command is blocked."],
      ...(guard ? {} : { off: "Command approval by System One isn’t turned on." }),
    },
    {
      title: "Notice corrections",
      about: "After you reply, System One decides whether you were correcting the agent. That counts toward a memory review.",
      choices: yesNo(CORRECTION),
      rules: [`Yes at ${pct(REVIEW_AT)} or more.`],
      ...(config.nudges ? {} : { off: "Memory reviews are turned off." }),
    },
    {
      title: "Review a finished turn",
      about: "After System Two worked, System One decides whether the turn is worth learning from.",
      choices: yesNo(REVIEW),
      rules: [`Any yes at ${pct(REVIEW_AT)} or more starts a review.`],
      ...(config.learnAfterTurn ? {} : { off: "Learning after every turn is turned off." }),
    },
  ]
})
