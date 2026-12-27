import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Config, decodeConfig } from "../src/base/config"
import { libraryDir, saveLibrary } from "../src/loop/library"
import { OPTIONS } from "../src/loop/steps"
import { systemOneGuide } from "../src/system-one-guide"

const guide = (raw: object, project: string) =>
  Effect.runPromise(systemOneGuide(project, project).pipe(Effect.provideServiceEffect(Config, decodeConfig(raw as never, "test"))))

test("The guide says the options as System One reads them, this config's limits, and what is off", async () => {
  const project = mkdtempSync(join(tmpdir(), "guide-"))
  try {
    const all = await guide({ maxSteps: 7 }, project), named = (title: string) => all.find((d) => d.title === title)!
    expect(named("Choose the next step").choices.map((c) => c.when)).toEqual([OPTIONS.gather, OPTIONS.escalate])
    expect(named("Choose the next step").rules.join("\n")).toContain("at most 7 steps")
    expect(named("Judge a check").choices.map((c) => c.name)).toEqual(["Passed", "Failed", "Broken"])
    expect(named("Approve commands").off).toBeDefined()
    expect(named("Pick memories").off).toBeDefined()

    const dir = libraryDir(project, project)
    saveLibrary(dir, [{ name: "weather", description: "Today's forecast", file: join(dir, "weather.ts"), from: "t" }, { name: "helper", description: "For System Two", file: join(dir, "helper.ts"), from: "t", for: "systemTwo" }])
    const on = await guide({ memory: { use: "graph" }, learnAfterTurn: true, actionGuard: { use: ["jev-guard"] }, plugins: { "jev-guard": { config: { prompt: "Never delete backups." } }, jev: { config: { apiKey: "hidden-key" } } } }, project)
    for (const title of ["Pick memories", "Review a finished turn", "Approve commands"]) expect(on.find((d) => d.title === title)!.off).toBeUndefined()
    expect(on[0]!.choices.slice(2)).toEqual([{ name: "weather", when: "Today's forecast", tag: "Learned tool" }])
    expect(JSON.stringify(on)).toContain("Never delete backups.")
    expect(JSON.stringify(on)).not.toContain("hidden-key")
  } finally { rmSync(project, { recursive: true }) }
})
