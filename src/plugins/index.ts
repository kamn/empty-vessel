import { Context, Effect, Layer } from "effect"
import { ActionGuard, combineActionGuards } from "../tools/action-guard"
import { Config, ConfigError } from "../base/config"
import type { Plugin, Provides } from "./plugin"
import { detailsFor, observationDetail, type Detail } from "../base/memory-knowledge"
import { Store } from "../base/store"
import { memoryNetwork, sourceName } from "../base/memory-network"
import { factsIn, GraphMemory, type GraphWhy } from "../base/graph-memory"
import { Memory, memoryLimits, memoryOnStore, notesPull, SCOPES, usedChars } from "../base/memory"
import type { PluginSetup } from "../base/plugin-setup"
import { diskStore } from "../base/store"
import { FakeSystemOne } from "../system-one/systemone"
import { FakeAsk } from "../system-two/ask"
import { FakeFill } from "../system-two/fill"
import { FakeSystemTwo } from "../system-two/systemtwo"
import { claude } from "./claude"
import { graph, graphOnStore } from "./graph"
import { codex } from "./codex"
import { jev, jevMock } from "./jev"
import { openai, openaiAs } from "./openai"
import { telegram } from "./telegram"
import { noAbsoluteRm } from "./no-absolute-rm"
import { jevGuard } from "./jev-guard"
import { loadOutside } from "./outside"

// For `empty-vessel model`: the models an OpenAI-compatible server lists, and the ones Codex last saw on your plan.
export { listModels } from "./openai/setup"
export { cachedModels as codexModels } from "./codex/config"
export { DEFAULT_BASE_URL } from "./openai/config"
// For what a client shows of System One (src/system-one-guide.ts): what each step asks, and the guard's answers.
export { DONE, NEXT } from "./jev/jev"
export { APPROVAL } from "./jev-guard"

// The plugins bundled with empty-vessel, and which of them the config picks. The only file that
// knows the list: the core uses the contracts (src/base/plugin.ts and the services it names), a plugin never imports
// another. Plugins from outside (plugins.<name>.path) join them the first time a kind is chosen (src/plugins/outside.ts).

// The core's fakes, as a plugin: fixed rules, no model.
const fake: Plugin = {
  name: "fake",
  provides: {
    systemOne: Effect.succeed(FakeSystemOne),
    systemTwo: Effect.succeed({ systemTwo: FakeSystemTwo, fill: FakeFill, ask: FakeAsk, describe: { long: "fake", short: "fake" } }),
  },
}

// The core's own store and memory: ~/.empty-vessel, and notes kept in the store (for the project empty-vessel was started in).
// With memory.pull on, the notes also offer System One the turn-start pull (KTD13: the evals' notes-in-System-One arm);
// off by default, so a notes user's turns are as before.
const disk: Plugin = { name: "disk", provides: { store: Effect.succeed(diskStore()) } }
const notes: Plugin = { name: "notes", provides: { memory: Effect.gen(function* () {
  const { memory } = yield* Config
  const store = memoryOnStore(process.cwd(), memoryLimits(memory))
  return memory.pull ? notesPull.pipe(Layer.provideMerge(store)) : store
}) } }

export const PLUGINS: ReadonlyArray<Plugin> = [fake, disk, notes, graph, jev, jevMock, codex, claude, openai, telegram, noAbsoluteRm, jevGuard]

// What each plugin needs before it can be used, for `empty-vessel setup`, in the order offered.
export const SETUPS: ReadonlyArray<PluginSetup> = PLUGINS.flatMap((p) => (p.setup ? [p.setup] : []))

// The settings each plugin declares, by name (for doctor).
export const SETTINGS = Object.fromEntries(PLUGINS.flatMap((p) => (p.settings ? [[p.name, p.settings]] : [])))

// The outside plugins a config's plugin sections name, loaded once per process (for each set of sections).
const loaded = new Map<string, Effect.Success<ReturnType<typeof loadOutside>>>()
export const outsideIn = (sections: Readonly<Record<string, { readonly path?: string; readonly enabled?: boolean }>>) =>
  Effect.gen(function* () {
    const key = JSON.stringify(sections)
    if (!loaded.has(key)) loaded.set(key, yield* loadOutside(sections, PLUGINS.map((p) => p.name)))
    return loaded.get(key)!
  })
const outside = Effect.gen(function* () { return yield* outsideIn((yield* Config).plugins) })

// The bundled plugins a config section can copy (plugins.<name>.from), each copy reading its settings from that section.
const COPYABLE: Readonly<Record<string, (name: string) => Plugin>> = { openai: openaiAs }
export const copies = (sections: Readonly<Record<string, { readonly from?: string; readonly enabled?: boolean }>>) =>
  Object.entries(sections).filter(([, s]) => s.from && s.enabled !== false).map(([name, s]) =>
    PLUGINS.some((p) => p.name === name) ? { name, error: `${name} is a bundled plugin's name` }
    : COPYABLE[s.from!] ? { name, plugin: COPYABLE[s.from!]!(name) }
    : { name, error: `from is "${s.from}", but only ${Object.keys(COPYABLE).join(", ")} can be copied` })

// Every plugin the config can choose: the bundled ones, their copies, and the outside ones that loaded (with why the
// others didn't).
export const allPlugins = Effect.gen(function* () {
  const others = [...(yield* outside), ...copies((yield* Config).plugins)]
  return {
    plugins: [...PLUGINS, ...others.flatMap((o) => ("plugin" in o && o.plugin ? [o.plugin] : []))],
    outside: others.map((o) => ({ name: o.name, ...("error" in o ? { error: o.error } : {}) })),
  }
})

// What the config chose for a kind (<kind>.use): made by the plugin of that name that provides it, bundled or outside.
// "plugin:model" (claude:opus, openrouter:org/some-model) is that plugin with its model setting replaced, for this use.
const chosen = <K extends keyof Provides>(kind: K, selected?: string) =>
  Effect.gen(function* () {
    const config = yield* Config
    const use = selected ?? (config[kind].use as string)
    const [name, model] = kind === "actionGuard" ? [use, ""] : [use.split(":")[0]!, use.split(":").slice(1).join(":")]
    const { plugins: all, outside: others } = yield* allPlugins
    const plugin = all.find((p) => p.name === name && p.provides[kind])
    const failed = others.find((o) => o.name === name && o.error)
    if (failed?.error) return yield* new ConfigError({ message: `${kind}.use is "${use}", a plugin that didn't load: ${failed.error}` })
    if (!plugin) {
      const offered = all.filter((p) => p.provides[kind]).map((p) => p.name).join(", ")
      return yield* new ConfigError({ message: `${kind}.use is "${use}", but no plugin provides a ${kind} by that name (there are: ${offered})` })
    }

    const section = config.plugins[name] ?? {}
    const plugins = model ? { ...config.plugins, [name]: { ...section, config: { ...(section.config as object), model } } } : config.plugins
    const made = plugin.provides[kind]! as Effect.Effect<Effect.Success<NonNullable<Provides[K]>>, ConfigError, Config>
    return yield* made.pipe(Effect.provideService(Config, { ...config, plugins }))
  })

// Build each guard independently: merging layers would let the last provider replace earlier guards.
// Layer.build shares this layer's scope, keeping acquired provider resources alive until shutdown.
export const ActionGuardFromConfig = Layer.effect(ActionGuard, Effect.gen(function* () {
  const { actionGuard } = yield* Config
  const guards = yield* Effect.forEach(actionGuard.use, (name) => Effect.gen(function* () {
    const layer = yield* chosen("actionGuard", name)
    const context = yield* Layer.build(layer)
    // A malformed provider must not silently inherit the reference's default allow.
    if (!context.mapUnsafe.has(ActionGuard.key)) {
      return yield* new ConfigError({ message: `actionGuard.use is "${name}", but its layer did not provide ActionGuard` })
    }
    return Context.get(context, ActionGuard)
  }))
  return combineActionGuards(guards)
}))

// Only nonterminal routing builds this layer; terminal is the entry point's built-in sentinel.
export const ChannelFromConfig = Layer.unwrap(chosen("channel"))

export const SystemOneFromConfig = Layer.unwrap(chosen("systemOne"))
export const SystemTwoFromConfig = Layer.unwrap(chosen("systemTwo").pipe(Effect.map((p) => p.systemTwo)))
// The Fill (a small model filling in tool arguments) that goes with it.
export const FillFromConfig = Layer.unwrap(chosen("systemTwo").pipe(Effect.map((p) => p.fill)))
// Ask (one structured question to the main model: the reviewer, adoption), so empty-vessel's looks back at a turn use the
// backend you chose.
export const AskFromConfig = Layer.unwrap(chosen("systemTwo").pipe(Effect.map((p) => p.ask)))
// The store, and the memory kept in it: together, since the memory needs the store.
export const StoreAndMemoryFromConfig = Layer.unwrap(chosen("memory")).pipe(Layer.provideMerge(Layer.unwrap(chosen("store"))))
// Show the provenance of visible facts without shipping session excerpts, paths or other projects' facts.
const evidenceFor = (evidence: GraphWhy["evidence"]) => {
  const groups = new Map<string, { source: string; type: "supports" | "contradicts"; count: number }>()

  for (const edge of evidence) {
    const source = sourceName(edge.source?.id)
    const key = source + edge.type
    const group = groups.get(key) ?? { source, type: edge.type, count: 0 }
    group.count++
    groups.set(key, group)
  }

  return [...groups.values()]
}

// Read entries and metadata in one transaction so edits cannot shift a link onto the wrong fact.
// Older clients still receive the original entries array.
const readGraph = (details: boolean) => Effect.gen(function* () {
  const store = yield* Store
  const graph = yield* GraphMemory
  const files = yield* graph.files
  const project = files.find(f => f.scope === "project")!.filter.project!
  const agent = files.find(f => f.scope === "agent")!.filter.agent ?? null
  const data = yield* graph.use(ops => {
    const items: Parameters<typeof memoryNetwork>[0] = []
    const scopes = SCOPES.map(scope => {
      const visible = factsIn(ops, files.find(file => file.scope === scope)!.filter)
      const facts = visible.map(f => {
        const evidence = ops.why(f.id)?.evidence ?? []
        items.push({ id: f.id, text: f.text, scope, evidence })
        return { id: f.id, status: f.status, learnedAt: f.learned_at, evidence: evidenceFor(evidence) }
      })
      return { scope, entries: visible.map(f => f.text), facts }
    })
    const ids = new Set(items.flatMap(f => f.evidence.filter(e => e.source).map(e => e.fact.id)))
    const observations = details ? detailsFor(ops, ids, project, agent) : []
    return { items, scopes, observations, relations: ops.relations?.(items.map(f => f.id)) ?? [] }
  })

  // No file reads while holding a SQLite transaction.
  const excerpts = new Map<string, Detail>()
  for (const f of data.observations) {
    const detail = observationDetail(f, project, agent, store.folder)
    if (detail) excerpts.set(f.id, detail)
  }
  return { scopes: data.scopes, network: memoryNetwork(data.items, data.relations, details ? excerpts : undefined) }
})

// A client's attached project can differ from the host's working directory.
export const readMemory = (root: string, details = false) => Effect.gen(function* () {
  const { memory } = yield* Config
  const backend = memory.use
  const store = Layer.unwrap(chosen("store"))
  if (backend === "graph") {
    const view = yield* readGraph(details).pipe(Effect.provide(graphOnStore(root)), Effect.provide(store))
    return { backend, ...view }
  }
  if (backend !== "notes") return yield* new ConfigError({ message: "This memory provider does not support browsing." })

  const limits = memoryLimits(memory)
  const scopes = yield* Effect.gen(function* () {
    const service = yield* Memory
    return yield* Effect.forEach(SCOPES, (scope) => Effect.gen(function* () {
      const entries = yield* service.entries(scope)
      return { scope, entries: entries.map(line => line.replace(/^- /, "")), used: usedChars(entries), limit: limits[scope] }
    }))
  }).pipe(Effect.provide(memoryOnStore(root, limits)), Effect.provide(store))

  return { backend, scopes }
}).pipe(Effect.provide(Config.layer))

// System Two in words, for the start of a session: long and short.
export const describeSystemTwo = chosen("systemTwo").pipe(Effect.map((p) => p.describe))
