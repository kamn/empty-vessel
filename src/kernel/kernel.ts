import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { Cause, Effect, Fiber } from "effect"
import { checkWithServer, warmChecker } from "./checker"
import { cellProblems, kernelImports } from "./rules"
import { FILE_FEEDBACK } from "./instructions-marker"
import { effectExports } from "./effect-exports"

// The kernel: code runs in cells, and what cells define stays available to later ones. A library: it knows
// nothing about who uses it. The host gives it a folder, optionally a module of
// built-ins (every cell can import its exports) and a table of host functions (cells reach them with `call`).
//
// A cell is a TypeScript module. It imports what it needs from "kernel" (Effect, the built-ins, `call`, `result`, and
// every earlier definition). Its named exports are definitions, kept for later cells; its default export is its
// action (an Effect, a function or a value), run once, and the result is stored as $N. Each cell runs in a fresh
// Worker with only the environment the host allows: files are the kernel's memory, not a live process.
// The rules (src/kernel/rules.ts, guard.ts): the top level only defines things, so
// loading a cell costs nothing and later cells can import every earlier one; side effects go through the built-ins'
// services, so they show in each Effect's requirements.

export type HostFunctions = Readonly<Record<string, (arg: unknown) => Effect.Effect<unknown, unknown>>>
// Asked before each host call is made (its name and argument): a failure is the call's, and the call isn't made.
export type BeforeCall = (fn: string, arg: unknown) => Effect.Effect<void, unknown>

// A tool source: tools from outside (an MCP server, later a CLI or an API), which cells
// use like any other built-in, grouped under the source's name: `yield* posthog.insights_query({ … })`. How the tools
// are provided is the source's business; to the kernel they're a list and a call.
// `readOnlyHint`: the source says the tool changes nothing (MCP's annotation), so a cell that used it can run again.
export type SourceTool = { readonly name: string; readonly description: string; readonly inputSchema?: unknown; readonly readOnlyHint?: boolean }
export type ToolSource = {
  readonly name: string // a TypeScript name: what cells import
  readonly list: Effect.Effect<ReadonlyArray<SourceTool>, Error>
  readonly call: (tool: string, args: unknown) => Effect.Effect<unknown, Error>
  readonly instructions?: () => string | undefined // how to use it, from the source itself (known once `list` has run)
  readonly ask?: boolean // a human approves every call (the host's business: src/tools/kernel-service.ts)
}
export type KernelOptions = {
  readonly dir: string // where cells, scopes and results live
  readonly builtins?: string // absolute path of a module whose exports every cell can import (and whose `layer`, if any, is provided to actions)
  readonly env?: Readonly<Record<string, string>> // the Worker's environment; default: a few safe variables, never the host's secrets
  readonly timeoutMs?: number // default 10 minutes
  readonly tsc?: string // a TypeScript compiler to type-check each cell before it runs; none: no type check
  readonly typeRoots?: ReadonlyArray<string> // where the type check finds @types/bun; default: next to the kernel's Effect
  readonly sources?: ReadonlyArray<ToolSource> // outside tools, each a built-in grouped under its name
  // The two speed-ups, each on unless turned off (same results either way: test/kernel/kernel.test.ts runs the kernel
  // rules both ways). `languageServer`: the type check from one shared tsc --lsp (src/kernel/checker.ts); off: a fresh
  // tsc per cell. `spareWorker`: the next cell's Worker started ahead; off: started when the cell runs.
  readonly languageServer?: boolean
  readonly spareWorker?: boolean
  // Trusted, side-effect-free runtime for interactive turns. Never preload a generated scope or library.
  readonly preload?: string
}
// `rules`: written under the rules above; cells from before them (an old session's) may do work when loaded, so later
// cells don't import them.
export type Cell = { readonly n: number; readonly status: "ok" | "error" | "type-error" | "refused" | "timeout"; readonly defines: ReadonlyArray<string>; readonly rules?: true; readonly summary: string; readonly title?: string }
export type CellResult = Cell & { readonly logs: string; readonly value?: unknown; readonly error?: string; readonly fileFeedback?: string }

// The kernel's own files, which cells import and Workers run: next to this source, or, in the compiled empty-vessel (a
// single executable), in its kit, unpacked on disk (scripts/entry.ts sets where, before this module loads).
const KIT = (globalThis as { __emptyVesselKit?: string }).__emptyVesselKit
const EFFECT = KIT ? `${KIT}/node_modules/effect/dist/index.js` : new URL(import.meta.resolve("effect")).pathname // a plain path: TypeScript can't read file:// URLs
const TYPES = `${EFFECT.slice(0, EFFECT.lastIndexOf("/node_modules/") + "/node_modules/".length)}@types` // for the type check: bun's types
const RUNTIME = KIT ? `${KIT}/src/kernel/runtime.ts` : new URL("./runtime.ts", import.meta.url).pathname
const WORKER = KIT ? `${KIT}/src/kernel/worker.ts` : new URL("./worker.ts", import.meta.url).pathname
const SAFE_ENV = ["PATH", "HOME", "LANG", "TERM", "TMPDIR", "USER", "SHELL"] // what a cell may see of the host's environment
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

// "$7 = [120 items] …": a result shortened for a model's context; the whole value stays in results/7.json.
export const summarize = (n: number, value: unknown, max = 4000) => {
  const json = JSON.stringify(value, null, 1) ?? "undefined"
  const what = Array.isArray(value) ? `${value.length} items` : value === null ? "null" : typeof value
  return `$${n} (${what}) = ${json.length > max ? `${json.slice(0, max)}\n[… ${json.length - max} more characters: result(${n}) in a later cell]` : json}`
}

// What a model reads after a cell: its status, what it defined, its value ($N, shortened) and its logs.
export const describeCell = (r: CellResult) =>
  [
    `cell ${r.n}: ${r.status}`,
    r.fileFeedback ? FILE_FEEDBACK + r.fileFeedback : "",
    r.summary,
    r.logs ? `logs:\n${r.logs.length > 4000 ? `${r.logs.slice(0, 2000)}\n[…]\n${r.logs.slice(-2000)}` : r.logs}` : "",
  ].filter(Boolean).join("\n")

// A cell's imports point at its own scope file, which exports everything a cell may use (latest definition wins).
export const rewriteImports = (code: string, n: number) => code.replace(/(from\s+|import\s*\(\s*)(["'])kernel\2/g, `$1"./scope-${n}.ts"`)

// Everything Effect exports, then by name (so they win over Effect's names, e.g. a built-in called Clock): the kernel's
// call and result, the built-ins, and each earlier definition. A cell's definition wins over a built-in of the same name.
// Named imports expose only the requested Effect modules; namespace imports keep the complete API.
// Every earlier cell written under the rules: loading one only defines things, so offering them all has no side effects.
// A text cell from before them too: its file is only a string constant.
export const underRules = (c: Cell) => c.rules === true || c.summary.startsWith("text cell: defined ")
export const scopeFor = (cells: ReadonlyArray<Cell>, builtins?: string, sources: ReadonlyArray<string> = [], names?: ReadonlyArray<string>) => {
  const latest = new Map<string, number>()
  for (const c of cells) if (c.status === "ok" && underRules(c)) for (const d of c.defines) latest.set(d, c.n)
  const own = builtins ? new Bun.Transpiler({ loader: "ts" }).scan(readFileSync(builtins, "utf8")).exports.filter((e) => e !== "default" && !latest.has(e)) : []

  return [
    ...effectExports(EFFECT, names?.filter(name => !latest.has(name) && !own.includes(name) && !sources.includes(name))),
    // `call` (the host, untyped) only when there are no built-ins: with them, cells reach the host through their
    // services, so every Effect's requirements say what it touches (and remember can check them).
    `export { ${[...(builtins ? [] : ["call"]), "result"].filter((e) => !latest.has(e)).join(", ")} } from ${JSON.stringify(RUNTIME)}`,
    ...(own.length ? [`export { ${own.join(", ")} } from ${JSON.stringify(builtins)}`] : []),
    ...(sources.filter((s) => !latest.has(s)).length ? [`export { ${sources.filter((s) => !latest.has(s)).join(", ")} } from "./sources.ts"`] : []),
    ...[...latest].map(([name, n]) => `export { ${name} } from "./cell-${n}.ts"`),
  ].join("\n")
}

// A tool's name as a TypeScript name: MCP tools are often dashed (`insights-query` becomes `insights_query`).
export const toolName = (name: string) => {
  const cleaned = name.replace(/[^A-Za-z0-9_$]/g, "_")
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

// sources.ts: one export per tool source, an object of its tools; each tool uses the Sources service (the worker
// provides it as calls to the host's $source, which routes it to the source with the tool's own name). ponytail: arguments are an object and results `any`; types from the tools'
// schemas come later (tool-sources.md).
// A tool that isn't listed (its source can't be reached now, or dropped it) is still a function, whose Effect fails with
// the source's own reason. An earlier cell may define an Effect that names it, and every later cell loads that cell:
// undefined there broke all of them.
export const sourcesModule = (lists: ReadonlyArray<{ source: string; tools: ReadonlyArray<SourceTool> }>) =>
  [
    `import type { Effect } from ${JSON.stringify(EFFECT)}`,
    `import { Sources } from ${JSON.stringify(RUNTIME)}`,
    `const withMissing = <T extends object>(source: string, tools: T): T => new Proxy(tools, { get: (t, k) => typeof k !== "string" || k in t || k === "then" || k === "toJSON" ? Reflect.get(t, k) : (args: Record<string, unknown> = {}) => Sources.use((s) => s.call(source, k, args)) })`,
    ...lists.map(({ source, tools }) => {
      const seen = new Set<string>()
      const entries = tools.map((t) => {
        let key = toolName(t.name)
        while (seen.has(key)) key = `${key}_`
        seen.add(key)
        const doc = t.description.replace(/\*\//g, "*\\/").split("\n")[0]!.slice(0, 200)
        return `  /** ${doc} */\n  ${key}: (args: Record<string, unknown> = {}): Effect.Effect<any, Error, Sources> => Sources.use((s) => s.call(${JSON.stringify(source)}, ${JSON.stringify(t.name)}, args)),`
      })
      const type = tools.length ? "" : "<Record<string, (args?: Record<string, unknown>) => Effect.Effect<any, Error, Sources>>>"
      return `export const ${source} = withMissing${type}(${JSON.stringify(source)}, {\n${entries.join("\n")}\n})`
    }),
  ].join("\n")

// The compiler options every check uses. tsconfig.json (the folder's cells, for the language server) and
// tsconfig.check.json (one cell, for a fresh tsc) share them.
const compilerOptions = (options: KernelOptions) => ({ strict: true, noEmit: true, incremental: true, tsBuildInfoFile: "tsbuildinfo", module: "preserve", moduleResolution: "bundler", target: "esnext", skipLibCheck: true, allowImportingTsExtensions: true, types: ["bun"], typeRoots: options.typeRoots ?? [TYPES] })

// The type check's output if it found problems (or couldn't run), undefined if the cell is fine: from the folder's
// language server (src/kernel/checker.ts) when it answers, else a fresh tsc for this cell.
// The fresh tsc is killed at the cell's time limit, or when the cell is stopped (the run interrupted): left alone, a
// stuck compiler held the cell forever and outlived the turn.
const typeCheck = (options: KernelOptions, file: string, changed: ReadonlyArray<string>) =>
  Effect.tryPromise(async (signal) => {
    const served = options.languageServer === false ? undefined : await checkWithServer(options.tsc!, options.dir, file, changed)
    if (served !== undefined) return served || undefined

    writeFileSync(`${options.dir}/tsconfig.check.json`, JSON.stringify({ compilerOptions: compilerOptions(options), files: [file] }))
    const proc = Bun.spawn([options.tsc!, "-p", `${options.dir}/tsconfig.check.json`], { cwd: options.dir, stdout: "pipe", stderr: "pipe" })
    const limit = options.timeoutMs ?? 600_000
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; proc.kill() }, limit)
    const stop = () => proc.kill()
    signal.addEventListener("abort", stop)

    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    const exit = await proc.exited
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)

    if (timedOut) return `the type check didn't finish within ${limit} ms and was stopped`
    return exit === 0 ? undefined : out.trim() || `the type check failed: compiler exited with code ${exit} without diagnostics`
  }).pipe(Effect.catch((e) => Effect.succeed(`the type check couldn't run: ${e}`)))

const SPARE_IDLE_MS = 60_000 // how long a Worker started ahead waits for a cell before it ends itself

// A fresh Worker for one cell. It loads the kernel's runtime (Effect, the guard) while the type check runs, and gets the
// cell only after it passes: the two overlap instead of adding up.
const startWorker = (options: KernelOptions) => {
  const env = options.env ?? Object.fromEntries(SAFE_ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])))
  return new Worker(WORKER, { env: { ...env, KERNEL_DIR: options.dir } }) as Worker & Pick<Bun.Worker, "ref" | "unref"> // Bun's, whichever lib types win
}

// Run one cell in its Worker: host calls answered, logs collected, stopped at the timeout or when interrupted.
const runInWorker = (options: KernelOptions, file: string, host: HostFunctions, worker: Worker, beforeCall?: BeforeCall) =>
  Effect.callback<{ defines: ReadonlyArray<string>; value?: string; ran?: boolean; error?: string; logs: string; timedOut?: boolean }>((resume) => {
    const logs: Array<string> = []
    const calls = new Set<Fiber.Fiber<unknown, unknown>>() // host calls still in flight for this cell
    let finished = false
    // `stopping`: the cell is being stopped (time limit, interruption), not finished: ask the Worker to stop its action
    // first, so commands it started are killed, then end it (after 2 s at most).
    const finish = (r: { defines: ReadonlyArray<string>; value?: string; ran?: boolean; error?: string; timedOut?: boolean }, stopping = false) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (stopping) {
        const end = setTimeout(() => worker.terminate(), 2000)
        worker.onmessage = (e: MessageEvent) => { if (e.data?.type === "stopped") { clearTimeout(end); worker.terminate() } }
        worker.postMessage({ type: "stop" })
      } else worker.terminate()
      // The cell is over (done, timed out, stopped): so is anything the host was still doing for it. Otherwise a
      // host call (e.g. a sub-agent) would run on with nobody to answer.
      for (const call of calls) Effect.runFork(Fiber.interrupt(call))
      resume(Effect.succeed({ ...r, logs: logs.join("\n") }))
    }
    const timer = setTimeout(() => finish({ defines: [], timedOut: true, error: `stopped after ${options.timeoutMs ?? 600_000} ms` }, true), options.timeoutMs ?? 600_000)

    worker.onmessage = (e: MessageEvent) => {
      const m = e.data
      if (m.type === "log") logs.push(m.text)
      else if (m.type === "done") finish(m)
      else if (m.type === "call") {
        const fn = host[m.fn]
        const reply = fn
          // Any failure is the cell's error, a crash or a throw while making the call too: unanswered, the cell would wait
          // out its whole time limit (and a throw here would escape onmessage).
          ? Effect.suspend(() => (beforeCall ? beforeCall(m.fn, m.arg).pipe(Effect.andThen(Effect.suspend(() => fn(m.arg)))) : fn(m.arg))).pipe(Effect.matchCause({
            onSuccess: (value) => ({ id: m.id, value }),
            onFailure: (cause) => ({ id: m.id, error: Cause.hasFails(cause) ? String(Cause.squash(cause)) : Cause.pretty(cause) }),
          }))
          : Effect.succeed({ id: m.id, error: `no host function "${m.fn}" (there are: ${Object.keys(host).join(", ") || "none"})` })
        const call: Fiber.Fiber<unknown, unknown> = Effect.runFork(reply.pipe(
          Effect.tap((r) => Effect.sync(() => { if (!finished) worker.postMessage({ type: "reply", ...r }) })),
          Effect.ensuring(Effect.sync(() => { calls.delete(call) })),
        ))
        calls.add(call)
      }
    }
    worker.onerror = (e: ErrorEvent) => finish({ defines: [], error: e.message })
    worker.addEventListener("close", () => finish({ defines: [], error: "the cell's worker exited before finishing (process.exit?)" }))
    worker.postMessage({ type: "run", file, builtins: options.builtins })
    return Effect.sync(() => finish({ defines: [], error: "stopped" }, true)) // interrupted (e.g. Ctrl+C): the worker goes too
  })

// A fresh worker for each cell. Prepare two for an interactive turn so a second cell can
// follow the first immediately. Short-lived kernels (e.g. a promotion check) keep one spare.
const spareWorkers = (options: KernelOptions) => {
  const capacity = options.spareWorker === false ? 0 : options.preload ? 2 : 1
  const spares = new Map<ReturnType<typeof startWorker>, ReturnType<typeof setTimeout>>()
  let closed = false

  const discard = (worker: ReturnType<typeof startWorker>) => {
    clearTimeout(spares.get(worker))
    if (spares.delete(worker)) worker.terminate()
  }

  const fill = () => {
    while (!closed && spares.size < capacity) {
      const worker = startWorker(options)
      worker.unref()
      const idle = setTimeout(() => discard(worker), SPARE_IDLE_MS)
      idle.unref()
      spares.set(worker, idle)
      if (options.preload) worker.postMessage({ type: "preload", file: options.preload, builtins: options.builtins })
    }
  }

  const take = () => {
    const first = spares.entries().next()
    if (first.done) return startWorker(options)
    const [worker, idle] = first.value
    spares.delete(worker)
    clearTimeout(idle)
    worker.ref()
    return worker
  }

  const close = () => {
    closed = true
    for (const worker of spares.keys()) discard(worker)
  }

  fill()
  return { take, fill, close }
}

export const makeKernel = (given: KernelOptions) => {
  const options = { ...given, ...(given.tsc ? { tsc: resolve(given.tsc) } : {}) } // the check runs in dir: a relative path would miss
  const index = `${options.dir}/index.json`
  const cells = (): ReadonlyArray<Cell> => (existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : [])

  // The folder's type checker, warming up alongside the spare (its tsconfig.json: every cell in the folder).
  if (options.tsc && options.languageServer !== false) {
    mkdirSync(options.dir, { recursive: true })
    writeFileSync(`${options.dir}/tsconfig.json`, JSON.stringify({ compilerOptions: compilerOptions(options) }))
    warmChecker(options.tsc, options.dir, options.preload)
  }

  const workers = spareWorkers(options)

  // Run code as the next cell and keep what it defines. `beforeCall`: asked before each of its host calls.
  const run = (code: string, host: HostFunctions = {}, title?: string, beforeCall?: BeforeCall) =>
    Effect.gen(function* () {
      mkdirSync(`${options.dir}/results`, { recursive: true })
      const before = cells()
      const n = before.length + 1
      const file = `${options.dir}/cell-${n}.ts`
      // The tool sources' tools, listed (each source keeps its own list after the first time) and written as built-ins.
      const sources = options.sources ?? []
      const lists = yield* Effect.forEach(sources, (s) => s.list.pipe(Effect.map((tools) => ({ source: s.name, tools })), Effect.orElseSucceed(() => ({ source: s.name, tools: [] }))), { concurrency: "unbounded" })
      if (sources.length) writeFileSync(`${options.dir}/sources.ts`, sourcesModule(lists))
      writeFileSync(`${options.dir}/scope-${n}.ts`, scopeFor(before, options.builtins, sources.map((s) => s.name), kernelImports(code)))
      // Calls to a source's tools reach it through the host function $source.
      const withSources: HostFunctions = sources.length ? { ...host, $source: (arg) => {
        const { source, tool, args } = arg as { source: string; tool: string; args: unknown }
        const found = sources.find((s) => s.name === source)
        return found ? found.call(tool, args).pipe(Effect.mapError((e) => new Error(`${source}.${toolName(tool)}: ${e.message}`))) : Effect.fail(new Error(`no tool source named ${source}`))
      } } : host
      writeFileSync(file, rewriteImports(code, n))

      const save = (cell: CellResult) => {
        writeFileSync(index, JSON.stringify([...before, { n: cell.n, status: cell.status, defines: cell.defines, ...(cell.rules ? { rules: true } : {}), summary: cell.summary, ...(title ? { title } : {}) }], null, 1))
        return { ...cell, ...(title ? { title } : {}) }
      }
      // Its number is taken now, as a failure until it ends: a cell that never finished (stopped, the process killed)
      // stays failed in the index, and the next cell gets the next number instead of writing over this one's files.
      save({ n, status: "error", defines: [], summary: "the cell didn't finish (stopped, or the process ended while it ran)", logs: "" })

      // Syntax (instant, Bun's parser), the rules (src/kernel/rules.ts: "refused"), then types (a TypeScript compiler,
      // if given): problems go back before anything runs.
      const syntax = (() => { try { new Bun.Transpiler({ loader: "ts" }).scan(code); return undefined } catch (e) { return String(e) } })()
      const refused = syntax ? undefined : cellProblems(code).join("\n") || undefined
      if (refused) return save({ n, status: "refused", defines: [], summary: `not run: it breaks the kernel's rules:\n${refused}`, logs: "", error: refused })
      if (syntax) return save({ n, status: "type-error", defines: [], summary: syntax.slice(0, 4000), logs: "", error: syntax })
      const worker = workers.take()
      const changed = [`${options.dir}/scope-${n}.ts`, ...(sources.length ? [`${options.dir}/sources.ts`] : [])]
      const types = options.tsc ? yield* typeCheck(options, file, changed).pipe(Effect.onInterrupt(() => Effect.sync(() => worker.terminate()))) : undefined
      if (types) {
        worker.terminate()
        return save({ n, status: "type-error", defines: [], summary: types.slice(0, 4000), logs: "", error: types })
      }

      const r = yield* runInWorker(options, file, withSources, worker, beforeCall)
      // An error can carry a command's whole output (throw new Error(yield* bash(…))): its start and end are shown.
      if (r.error !== undefined) return save({ n, status: r.timedOut ? "timeout" : "error", defines: [], summary: r.error.length > 50_000 ? `${r.error.slice(0, 15_000)}\n[…]\n${r.error.slice(-35_000)}` : r.error, logs: r.logs, error: r.error })

      const value = r.value === undefined ? undefined : JSON.parse(r.value)
      if (r.ran) writeFileSync(`${options.dir}/results/${n}.json`, r.value ?? "null")

      const summary = [r.defines.length ? `defined: ${r.defines.join(", ")}` : "", r.ran ? summarize(n, value) : ""].filter(Boolean).join("\n")
      return save({ n, status: "ok", defines: r.defines, rules: true, summary, logs: r.logs, value })
    }).pipe(Effect.ensuring(Effect.sync(workers.fill)))

  // A text cell: `content` as-is (Python, Markdown, a prompt, a rubric…) under a name, for later code cells to use,
  // e.g. write(path, reportPy). It never passes through TypeScript, so backticks, ${…} and backslashes stay as they
  // are: cell-N.ts defines it as a string constant (JSON-escaped), which costs nothing to load.
  const text = (name: string, content: string, title?: string) =>
    Effect.sync((): CellResult => {
      const before = cells()
      const n = before.length + 1
      const summary = `text cell: defined ${name} (${content.split("\n").length} lines, ${content.length} characters)`
      const save = (cell: CellResult) => {
        writeFileSync(index, JSON.stringify([...before, { n: cell.n, status: cell.status, defines: cell.defines, ...(cell.rules ? { rules: true } : {}), summary: cell.summary, ...(title ? { title } : {}) }], null, 1))
        return { ...cell, ...(title ? { title } : {}) }
      }

      if (!IDENTIFIER.test(name)) return save({ n, status: "error", defines: [], summary: `"${name}" can't be a name: use letters, digits and _ (e.g. reportPy)`, logs: "", error: "bad name" })
      writeFileSync(`${options.dir}/cell-${n}.ts`, `export const ${name}: string = ${JSON.stringify(content)}\n`)
      return save({ n, status: "ok", defines: [name], rules: true, summary, logs: "" })
    })

  return { run, text, cells, close: workers.close }
}
