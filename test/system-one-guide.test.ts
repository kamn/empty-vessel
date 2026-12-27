import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Config, decodeConfig } from "../src/base/config"
import { libraryDir, saveLibrary } from "../src/loop/library"
import { OPTIONS } from "../src/loop/steps"
import { type SystemOneNode, systemOneGuide } from "../src/system-one-guide"

const guide = (raw: object, project: string) =>
  Effect.runPromise(systemOneGuide(project, project).pipe(Effect.provideServiceEffect(Config, decodeConfig(raw as never, "test"))))
const at = (nodes: ReadonlyArray<SystemOneNode> | undefined, ...path: ReadonlyArray<string>): SystemOneNode | undefined =>
  path.reduce<SystemOneNode | undefined>((n, label) => n?.branches?.find((b) => b.label === label), { label: "", branches: nodes ?? [] })

test("The guide says the options as System One reads them, this config's limits, and what is off", async () => {
  const project = mkdtempSync(join(tmpdir(), "guide-"))
  try {
    const plain = await guide({ maxSteps: 7 }, project), next = at(plain, "Before every step", "Choose the next step")!
    expect(next.branches!.map((b) => b.label)).toEqual(["Hand to System Two", "Run a tool"])
    expect(next.branches![0]!.about).toBe(OPTIONS.escalate)
    // No learned tools here: gathering is all it can run, and there's nothing to ask again about.
    expect(at(plain, "Before every step", "Choose the next step", "Run a tool")!.branches!.map((b) => b.label)).toEqual(["Run it"])
    expect(at(plain, "Before every step", "Choose the next step", "Run a tool", "Run it")!.branches).toMatchObject([{ label: "Gather files", level: "50% or more", about: OPTIONS.gather }])
    expect(next.rules!.join("\n")).toContain("at most 7 steps")
    expect(at(plain, "Turned off")!.branches!.map((b) => b.label)).toEqual(["Pick memories", "Approve commands", "Review a finished turn"])

    const dir = libraryDir(project, project)
    saveLibrary(dir, [{ name: "weatherToday", description: "Today's forecast", file: join(dir, "weather.ts"), from: "t" }, { name: "helper", description: "For System Two", file: join(dir, "helper.ts"), from: "t", for: "systemTwo" }])
    const on = await guide({ memory: { use: "graph" }, learnAfterTurn: true, actionGuard: { use: ["jev-guard"] }, plugins: { "jev-guard": { config: { prompt: "Never delete backups." } }, jev: { config: { apiKey: "hidden-key" } } } }, project)
    expect(at(on, "Turned off")).toBeUndefined()
    expect(at(on, "When a message arrives", "Pick memories", "Use the memory")!.level).toBe("60% or more")
    expect(at(on, "Before every step", "Choose the next step", "Run a tool", "Run it")!.branches).toMatchObject([{ label: "Gather files", level: "50% or more" }, { label: "Learned tools", level: "95% or more", branches: [{ label: "Weather today", level: "weatherToday", about: "Today's forecast" }] }])
    expect(at(on, "Before every step", "Choose the next step", "Run a tool", "Ask again: does it fit?")!.level).toBe("a learned tool at 50% to 95%")
    expect(at(on, "While System Two works", "Approve commands")!.rules).toContain("Your policy: Never delete backups.")
    expect(JSON.stringify(on)).not.toContain("hidden-key")

    // Siblings have names of their own: the apps tell nodes apart by their path.
    const distinct = (nodes: ReadonlyArray<SystemOneNode>): boolean => new Set(nodes.map((n) => n.label)).size === nodes.length && nodes.every((n) => distinct(n.branches ?? []))
    expect(distinct(on) && distinct(plain)).toBe(true)
  } finally { rmSync(project, { recursive: true }) }
})
