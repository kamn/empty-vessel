// bun scripts/profile-kernel-warmup.ts
// One process, checker and session per sample. Compare the original single spare with the interactive pair.
// Time a real guarded Effect cell, a second with no pause, then one after 140 ms. No model, library or external tools.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { closeChecker } from "../src/kernel/checker"
import { BUILTINS, builtinsModule, TSC } from "../src/loop/library"
import { makeGuardedKernel } from "../src/tools/kernel-service"

const sample = async (preload: boolean, leadMs: number) => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vessel-warmup-"))
  const builtins = join(dir, "builtins.ts")
  writeFileSync(builtins, builtinsModule([]))
  const start = performance.now()
  const k = makeGuardedKernel({ dir, builtins, tsc: TSC, preload: preload ? BUILTINS : undefined })
  const open = performance.now() - start
  const cell = async (n: number) => {
    const code = `import { Effect } from "kernel"\nexport default Effect.succeed(${n} * 2)`
    const before = performance.now()
    const result = await Effect.runPromise(k.run(code))
    const elapsed = performance.now() - before
    if (result.status !== "ok" || result.n !== n || result.value !== n * 2) throw new Error(JSON.stringify(result))
    return elapsed
  }

  try {
    if (leadMs) await Bun.sleep(leadMs)
    const first = await cell(1)
    const second = await cell(2)
    await Bun.sleep(140)
    return { open, first, second, later: await cell(3) }
  } finally {
    k.close()
    await closeChecker(TSC)
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === "--sample") {
  console.log(JSON.stringify(await sample(process.argv[3] === "pair", Number(process.argv[4]))))
} else {
  const rounds = 11
  const cases = ["single", "pair"].flatMap(mode => [0, 300].map(leadMs => ({
    mode, leadMs, samples: [] as Awaited<ReturnType<typeof sample>>[],
  })))

  for (let round = 0; round < rounds; round++) {
    for (const { mode, leadMs, samples } of round % 2 ? cases.toReversed() : cases) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, "--sample", mode, String(leadMs)])
      if (!child.success) throw new Error(child.stderr.toString())
      samples.push(JSON.parse(child.stdout.toString()))
    }
  }

  console.log(`Bun ${Bun.version}, median milliseconds over ${rounds} runs. Lead time is excluded.`)
  console.table(cases.map(({ mode, leadMs, samples }) => {
    const median = (key: keyof typeof samples[number]) => Number(samples.map(s => s[key]).sort((a, b) => a - b)[Math.floor(rounds / 2)]!.toFixed(2))
    return { mode, leadMs, open: median("open"), first: median("first"), second: median("second"), later: median("later") }
  }))
}
