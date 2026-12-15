import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { CacheGuard, CacheReuse, GoalStatus } from "./rpc.ts"
import { defaultMultiplier, type Usage } from "./metrics.ts"
import { compareCache, promptTokenFeatures, type CacheComparison, type CacheSample, type PromptSnapshot } from "./cache-reuse.ts"
import { observeTokens, type TokenCalibration } from "./token-estimator.ts"
import { snapshotPrompt } from "./prompt-snapshot.ts"
import { settingsMetadata, storedSettings } from "./settings.ts"
import { ModelGuard, type GuardConfig, type Permit } from "./model-guard.ts"

type Ref = { providerID: string; modelID: string }
type Entry = Ref & { guard: ModelGuard; saving: Promise<unknown> }
type PendingPrompt = () => PromptSnapshot
interface SessionState {
  initialized: boolean
  cursor?: string
  cursorTime?: number
  rootFirstConsumed: boolean
  runStart?: number
  epoch: number
  baseline?: CacheSample
  context?: { key: string; owner: symbol; capture: PendingPrompt }
  claim?: { key: string; model: { providerID: string; id: string }; owner: symbol; boundary?: string; run: number; step?: { id: string; created: number }; probeToken?: number; warmup?: boolean; generation?: number; exempt: boolean; launch?: boolean; admission?: Promise<Permit>; prompt?: PromptSnapshot; capture?: PendingPrompt }
  candidate?: { hasGoal: boolean; isSubagent: boolean; unrestricted: boolean }
  models: Set<string>
}
interface Shared {
  models: Map<string, Promise<Entry>>
  sessions: Map<string, SessionState>
  queues: Map<string, Promise<unknown>>
  listeners: Map<symbol, { notify: (entry: Entry) => void; comparison: (sessionID: string, messageID: string, comparison: CacheComparison) => void; save: (key: string, value: unknown) => Promise<void> }>
  epochs: Map<string, number>
  calibrations?: Map<string, TokenCalibration | undefined>
  calibrationLoaded?: Set<string>
}
const symbol = Symbol.for("request-metrics.model-guard.v4")
const root = globalThis as typeof globalThis & { [symbol]?: Shared }
const shared: Shared = root[symbol] ??= { models: new Map(), sessions: new Map(), queues: new Map(), listeners: new Map(), epochs: new Map() }
shared.epochs ??= new Map()
shared.calibrations ??= new Map()
shared.calibrationLoaded ??= new Set()
const keyOf = (ref: Ref) => JSON.stringify([ref.providerID, ref.modelID])
const modelStorage = (ref: Ref) => `model-guard/v2/${encodeURIComponent(keyOf(ref))}`
const comparisonStorage = (sessionID: string, messageID: string) => `cache-reuse/v1/${encodeURIComponent(sessionID)}/${encodeURIComponent(messageID)}`

function serial<T>(id: string, work: () => Promise<T>): Promise<T> {
  const task = (shared.queues.get(id) ?? Promise.resolve()).catch(() => {}).then(work)
  shared.queues.set(id, task)
  void task.then(() => { if (shared.queues.get(id) === task) shared.queues.delete(id) }, () => { if (shared.queues.get(id) === task) shared.queues.delete(id) })
  return task
}

/** Location hooks share one coordinator in the server realm; storage is also plugin-wide. */
export async function installGuard(ctx: Plugin.Context) {
  const owner = Symbol("request-metrics location")
  const controller = new AbortController()
  let disposed = false
  const publicStatus = (guard: ModelGuard) => {
    const { enabled, minMinutes, maxMinutes, highDelayStep, blocked, strikes, until, phase, probing, waiting, recent, bad, trialSamples, trialBad, leader } = guard.snapshot()
    return { enabled, minMinutes, maxMinutes, highDelayStep, blocked, strikes, until, phase, probing, waiting, recent, bad, trialSamples, trialBad,
      ...(leader === undefined ? {} : { leader }) }
  }
  const view = (entry: Entry) => ({ ...publicStatus(entry.guard), providerID: entry.providerID, modelID: entry.modelID, available: true })
  const notify = (entry: Entry) => {
    const saved = { ...entry.guard.serialize(), cachePolicy: 1 }
    const listener = shared.listeners.values().next().value
    if (listener) entry.saving = entry.saving.catch(() => {}).then(() => listener.save(modelStorage(entry), saved))
    for (const listener of shared.listeners.values()) listener.notify(entry)
  }
  const model = (ref: Ref): Promise<Entry> => {
    const key = keyOf(ref)
    if (!shared.models.has(key)) {
      const pending = (async () => {
        const saved = await ctx.storage.get(modelStorage(ref))
        const entry: Entry = { ...ref, guard: new ModelGuard(undefined, () => notify(entry)), saving: Promise.resolve() }
        if (saved) {
          const snapshot = saved as Parameters<ModelGuard["restore"]>[0] & { cachePolicy?: number }
          // Old raw-rate failures must not trip the new reuse-based policy.
          entry.guard.restore(snapshot.cachePolicy === 1 ? snapshot : {
            enabled: snapshot.enabled, minMinutes: snapshot.minMinutes, maxMinutes: snapshot.maxMinutes, highDelayStep: snapshot.highDelayStep,
          })
        }
        return entry
      })()
      shared.models.set(key, pending)
      void pending.catch(() => { if (shared.models.get(key) === pending) shared.models.delete(key) })
    }
    return shared.models.get(key)!
  }
  const state = async (id: string) => {
    if (!shared.sessions.has(id)) {
      const saved = await ctx.storage.get(`model-guard-session/v2/${id}`) as { cursor?: string; cursorTime?: number; initialized?: boolean; rootFirstConsumed?: boolean; baseline?: CacheSample } | undefined
      shared.sessions.set(id, { initialized: saved?.initialized ?? false, rootFirstConsumed: saved?.rootFirstConsumed ?? false,
        cursor: saved?.cursor, cursorTime: saved?.cursorTime, baseline: saved?.baseline, epoch: 0, models: new Set() })
    }
    return shared.sessions.get(id)!
  }
  const saveSession = async (id: string, value: SessionState) => {
    const baseline = value.baseline
    const saved = { initialized: true, rootFirstConsumed: value.rootFirstConsumed,
      ...(value.cursor ? { cursor: value.cursor } : {}), ...(value.cursorTime === undefined ? {} : { cursorTime: value.cursorTime }),
      ...(baseline ? { baseline: { messageID: baseline.messageID, providerID: baseline.providerID, modelID: baseline.modelID,
        ...(baseline.input === undefined ? {} : { input: baseline.input }),
        ...(baseline.cacheRead === undefined ? {} : { cacheRead: baseline.cacheRead }),
         ...(baseline.prompt ? { prompt: baseline.prompt } : {}) } } : {}) }
    await ctx.storage.set(`model-guard-session/v2/${id}`, JSON.parse(JSON.stringify(saved)))
  }
  const selected = async (input: { sessionID: string; providerID?: string; modelID?: string }): Promise<Ref | undefined> => {
    if (input.providerID && input.modelID) return { providerID: input.providerID, modelID: input.modelID }
    const info = await ctx.session.get({ sessionID: input.sessionID })
    const chosen = info.model ?? (await ctx.model.default()).data
    return chosen ? { providerID: chosen.providerID, modelID: chosen.id } : undefined
  }
  const thread = async (id: string) => {
    const info = await ctx.session.get({ sessionID: id })
    const localFlag = (session: typeof info) => {
      const settings = storedSettings(session.metadata)
      return settings.cacheGuardUnrestricted && (!settings.cacheGuardUnrestrictedOwner || settings.cacheGuardUnrestrictedOwner === session.id)
    }
    let current = info
    const visited = new Set<string>()
    let unrestricted = !!localFlag(info)
    let inherited = false
    while (current.parentID && !visited.has(current.parentID)) {
      visited.add(current.parentID)
      current = await ctx.session.get({ sessionID: current.parentID })
      if (localFlag(current)) { unrestricted = true; inherited = true; break }
    }
    return { sessionID: id, unrestricted, inherited }
  }
  const rpc = await ctx.rpc.register(CacheGuard, {
    get: async (input) => {
      const ref = await selected(input as { sessionID: string; providerID?: string; modelID?: string })
      return ref ? view(await model(ref)) : { ...publicStatus(new ModelGuard()), providerID: "", modelID: "", available: false }
    },
    update: async (input) => {
      const { providerID, modelID, ...patch } = input as Ref & Partial<GuardConfig>
      const entry = await model({ providerID, modelID })
      entry.guard.configure(patch)
      await entry.saving
      return view(entry)
    },
    thread: async (input) => {
      const { sessionID, unrestricted } = input as { sessionID: string; unrestricted?: boolean }
      if (unrestricted !== undefined) {
        await serial(sessionID, async () => {
          const session = await ctx.session.get({ sessionID })
          await ctx.session.update({ sessionID, metadata: settingsMetadata(session.metadata, { cacheGuardUnrestricted: unrestricted, cacheGuardUnrestrictedOwner: sessionID }) as NonNullable<typeof session.metadata> })
        })
        // Descendants inherit the live flag even when they were already waiting.
        await Promise.all([...shared.sessions.entries()].map(async ([id, value]) => {
          const preference = await thread(id)
          const candidate = { hasGoal: value.candidate?.hasGoal ?? false, isSubagent: value.candidate?.isSubagent ?? false, unrestricted: preference.unrestricted }
          value.candidate = candidate
          for (const key of value.models) (await shared.models.get(key))?.guard.updateCandidate(id, candidate)
        }))
      }
      return thread(sessionID)
    },
  })
  const comparisons = await ctx.rpc.register(CacheReuse, {
    get: async (input) => {
      const { sessionID, messageIDs } = input as { sessionID: string; messageIDs: string[] }
      const result: Record<string, CacheComparison> = {}
      await Promise.all([...new Set(messageIDs)].map(async (id) => {
        const saved = await ctx.storage.get(comparisonStorage(sessionID, id))
        if (saved && typeof saved === "object" && !Array.isArray(saved)) result[id] = saved as unknown as CacheComparison
      }))
      return result
    },
  })
  shared.listeners.set(owner, { save: (key, value) => ctx.storage.set(key, JSON.parse(JSON.stringify(value))),
    notify: (entry) => { void rpc.events.emit("updated", view(entry)).catch(() => {}) },
    comparison: (sessionID, messageID, comparison) => { void comparisons.events.emit("updated", { sessionID, messageID, comparison }).catch(() => {}) },
  })

  async function reconcile(id: string, settlement?: { id: string; tokens: Usage; finish: string }) {
    const value = await state(id)
    const epoch = value.epoch
    const info = await ctx.session.get({ sessionID: id })
    const history = await ctx.session.context({ sessionID: id }, { signal: controller.signal })
    if (disposed || value.epoch !== epoch) return undefined
    value.runStart = info.time.busy
    const assistants = history.filter((message) => message.type === "assistant")
    const settled: { id: string; model: { providerID: string; id: string }; time: { created: number }; tokens?: Usage; content: readonly { type: string; name?: string }[] }[] =
      assistants.filter((message) => message.tokens && !message.error && !message.retry && message.finish)
    // A completed compaction can remove the just-finished call from context
    // before its queued settlement runs. Its event still carries the usage.
    if (settlement && settlement.finish !== "error" && !settled.some((message) => message.id === settlement.id)
      && value.claim?.boundary === value.cursor && value.claim?.step?.id === settlement.id) {
      settled.push({ id: settlement.id, model: value.claim.model, time: { created: value.claim.step.created }, tokens: settlement.tokens, content: [] })
      settled.sort((a, b) => a.time.created - b.time.created)
    }
    // Existing history is a baseline on first installation, rather than retroactive global failures.
    if (!value.initialized) {
      const boundary = settlement ? settled.findIndex((message) => message.id === settlement.id) : settled.length
      const previous = settled[(boundary < 0 ? settled.length : boundary) - 1]
      value.cursor = previous?.id; value.cursorTime = previous?.time.created
      if (!info.parentID && (previous || (!assistants.length && ((info.tokens?.input ?? 0) + (info.tokens?.output ?? 0) + (info.tokens?.cache.read ?? 0)) > 0))) value.rootFirstConsumed = true
      value.initialized = true
    }
    const cursorIndex = value.cursor ? settled.findIndex((message) => message.id === value.cursor) : -1
    const unseen = cursorIndex >= 0 ? settled.slice(cursorIndex + 1)
      : settled.filter((message) => value.cursorTime === undefined || message.time.created > value.cursorTime!)
    for (const message of unseen) {
      const entry = await model({ providerID: message.model.providerID, modelID: message.model.id })
      if (disposed || value.epoch !== epoch) return undefined
      const key = keyOf(entry)
      value.models.add(key)
      const claim = value.claim?.key === key ? value.claim : undefined
      const firstRoot = !info.parentID && !value.rootFirstConsumed && !history.some((message) => message.type === "compaction") && assistants[0]?.id === message.id
      const firstChild = !!info.parentID && assistants.find((item) => item.time.created >= (info.time.busy ?? Infinity))?.id === message.id
      const launch = claim?.launch || message.content.some((part) => part.type === "tool" && part.name && ["subagent", "task"].includes(part.name))
      const previous = settled[settled.findIndex((item) => item.id === message.id) - 1]
      const usage = message.tokens!
      // Non-native providers may not issue a transport hook. At settlement all
      // context hooks have completed, so the final logical draft is available.
      if (claim?.boundary === value.cursor && value.context?.key === key && claim && !claim.prompt && !claim.capture) {
        claim.capture = value.context.capture
        value.context = undefined
      }
      if (claim?.capture) { claim.prompt = claim.capture(); claim.capture = undefined }
      const sample: CacheSample = { messageID: message.id, providerID: message.model.providerID, modelID: message.model.id,
        input: usage.input + usage.cache.read + usage.cache.write, cacheRead: usage.cache.read,
        ...(claim?.boundary === value.cursor && (!previous || claim?.boundary === previous.id) && claim?.prompt ? { prompt: claim.prompt } : {}),
      }
      const baseline = value.baseline?.messageID === (previous?.id ?? value.cursor) ? value.baseline : previous ? {
        messageID: previous.id, providerID: previous.model.providerID, modelID: previous.model.id,
        input: previous.tokens!.input + previous.tokens!.cache.read + previous.tokens!.cache.write,
      } : undefined
       const calibrationKey = `token-calibration/v1/${encodeURIComponent(JSON.stringify([sample.providerID, sample.modelID, sample.prompt?.profile ?? "logical"]))}`
       const cacheComparison = await serial(calibrationKey, async () => {
         if (!shared.calibrationLoaded!.has(calibrationKey)) {
           shared.calibrations!.set(calibrationKey, await ctx.storage.get(calibrationKey) as TokenCalibration | undefined)
           shared.calibrationLoaded!.add(calibrationKey)
         }
         const calibration = shared.calibrations!.get(calibrationKey)
         // Assess with earlier samples. The current usage must not validate its own prediction.
         const comparison = compareCache(sample, baseline, calibration)
         const features = sample.prompt && promptTokenFeatures(sample.prompt)
         if (features) {
           const updated = observeTokens(calibration, features, sample.input!)
           await ctx.storage.set(calibrationKey, JSON.parse(JSON.stringify(updated)))
           shared.calibrations!.set(calibrationKey, updated)
         }
         return comparison
       })
      await ctx.storage.set(comparisonStorage(id, message.id), { ...cacheComparison })
      if (disposed || value.epoch !== epoch) return undefined
      for (const listener of shared.listeners.values()) listener.comparison(id, message.id, cacheComparison)
      entry.guard.result({ sessionID: id, messageID: `${id}/${message.id}`, tokens: message.tokens,
        cacheComparison,
        hundredths: storedSettings(info.metadata).hundredths ?? defaultMultiplier,
        exempt: claim?.exempt || firstRoot || firstChild || launch, probeToken: claim?.probeToken,
        warmup: claim?.warmup, generation: claim?.generation })
      if (claim) value.claim = undefined
      value.baseline = sample
      if (!info.parentID) value.rootFirstConsumed = true
      value.cursor = message.id; value.cursorTime = message.time.created
    }
    await saveSession(id, value)
    return { value, epoch, info, assistants, history }
  }

  const contextHook = await ctx.session.hook("context", async (event) => {
    if (disposed) return
    await serial(event.sessionID, async () => {
      const value = await state(event.sessionID)
      // Later context hooks share this mutable draft. Hash at dispatch, after
      // they finish; release the transient reference as soon as it is consumed.
      value.context = { key: keyOf({ providerID: event.model.providerID, modelID: event.model.id }), owner, capture: () => snapshotPrompt(event) }
    })
  })
  // Native dispatch also associates the snapshot when a host invokes context
  // after model.request. Retries without a new context retain the same snapshot.
  const dispatched = async (event: { sessionID: string; kind: string; model: { providerID: string; id: string }; request?: Request; frame?: string }) => {
    if (event.kind !== "primary" || disposed) return
    await serial(event.sessionID, async () => {
      const value = await state(event.sessionID)
      const key = keyOf({ providerID: event.model.providerID, modelID: event.model.id })
      if (value.claim?.key === key && value.claim.boundary === value.cursor) {
        const capture = value.context?.key === key ? value.context.capture : value.claim.capture
        if (capture) value.claim.prompt = capture()
        if (value.claim.prompt && capture) {
          // Only persist a route digest: URLs can contain private paths or query credentials.
          const route = event.request ? (() => { const url = new URL(event.request.url); return [url.origin, url.pathname] })() : event.frame !== undefined ? ["websocket"] : ["transport"]
          value.claim.prompt.profile += `:${createHash("sha256").update(JSON.stringify(route)).digest("hex")}`
        }
        value.claim.capture = undefined
        if (value.context?.key === key) value.context = undefined
      }
    })
  }
  const httpHook = await ctx.session.hook("http.request", dispatched)
  const wsHook = await ctx.session.hook("experimental.ws.send", dispatched)
  const hook = await ctx.session.hook("model.request", async (event) => {
    if (event.kind !== "primary" || disposed) return
    const executionEpoch = shared.epochs.get(event.sessionID) ?? 0
    const prepared = await serial(event.sessionID, async () => {
      const current = await reconcile(event.sessionID)
      if (!current || disposed || executionEpoch !== (shared.epochs.get(event.sessionID) ?? 0)) return undefined
      const { value, epoch, info, assistants, history } = current
      const entry = await model({ providerID: event.model.providerID, modelID: event.model.id })
      if (disposed || value.epoch !== epoch || executionEpoch !== (shared.epochs.get(event.sessionID) ?? 0)) return undefined
      const key = keyOf(entry), run = info.time.busy ?? 0
      let capture = value.context?.key === key ? value.context.capture : undefined
      let prompt: PromptSnapshot | undefined
      value.context = undefined
      // The request hook repeats on retries. A successful settlement advances the cursor.
      if (value.claim?.key === key && value.claim.boundary === value.cursor && value.claim.run === run) {
        if (capture) value.claim.capture = capture
        if (value.claim.admission) return { permit: value.claim.admission, entry, value, epoch, claim: value.claim }
        if (entry.guard.validPermit(event.sessionID, value.claim)) return undefined
        // A retry can need a new permit after another session trips the guard.
        // It still belongs to the same logical call, even without new context.
        prompt = value.claim.prompt
        capture ??= value.claim.capture
      }
      if (value.claim && value.claim.key !== key) (await shared.models.get(value.claim.key))?.guard.endSession(event.sessionID)
      const exempt = info.parentID ? !assistants.some((message) => message.time.created >= run)
        : !value.rootFirstConsumed && !assistants.length && !history.some((message) => message.type === "compaction")
      value.models.add(key)
      const claim: NonNullable<SessionState["claim"]> = { key, model: event.model, owner, boundary: value.cursor, run, exempt, prompt, capture }
      value.claim = claim
      const preference = await thread(event.sessionID)
      const goal = (info.parentID ? null : await ctx.rpc(GoalStatus).get({ sessionID: event.sessionID }, { signal: controller.signal }).catch(() => null)) as { status: string } | null
      if (disposed || value.epoch !== epoch || executionEpoch !== (shared.epochs.get(event.sessionID) ?? 0)) return undefined
      value.candidate = { hasGoal: goal?.status === "active", isSubagent: !!info.parentID, unrestricted: preference.unrestricted }
      const permit = entry.guard.enter(event.sessionID, owner, value.candidate)
      claim.admission = permit
      return { permit, entry, value, epoch, claim }
    })
    if (!prepared) return
    const permit = await prepared.permit
    if (disposed || prepared.value.epoch !== prepared.epoch || prepared.value.claim !== prepared.claim) {
      prepared.entry.guard.endSession(event.sessionID)
      return
    }
    Object.assign(prepared.claim, permit)
    prepared.claim.admission = undefined
    if (prepared.claim.exempt) {
      prepared.value.rootFirstConsumed = true
      await saveSession(event.sessionID, prepared.value)
    }
  })
  const end = (id: string, endedAt: number, completed = false) => {
    const value = shared.sessions.get(id)
    if (value?.runStart !== undefined && endedAt < value.runStart) return
    shared.epochs.set(id, (shared.epochs.get(id) ?? 0) + 1)
    if (!value) return
    value.epoch++
    value.claim = undefined
    value.context = undefined
    for (const key of value.models) void shared.models.get(key)?.then((entry) => entry.guard.endSession(id, completed))
  }
  const events = ctx.event.subscribe({ types: ["session.step.started", "session.step.ended", "session.tool.input.started", "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted"], signal: controller.signal })
  void (async () => {
    for await (const event of events) {
      const id = event.data.sessionID
      if (event.type === "session.step.started") {
        const data = event.data
        void serial(id, async () => {
          const value = await state(id)
          if (value.claim?.key === keyOf({ providerID: data.model.providerID, modelID: data.model.id }) && value.claim.boundary === value.cursor) {
            value.claim.step = { id: data.assistantMessageID, created: data.started }
          }
        }).catch(() => {})
      } else if (event.type === "session.step.ended") {
        const data = event.data
        void serial(id, () => reconcile(id, { id: data.assistantMessageID, tokens: data.tokens, finish: data.finish })).catch(() => {})
      } else if (event.type === "session.tool.input.started") {
        const data = event.data
        if (["subagent", "task"].includes(data.name)) void serial(id, async () => {
          const value = await state(id)
          if (value.claim?.step?.id === data.assistantMessageID) value.claim.launch = true
        }).catch(() => {})
      } else {
        // Invalidate an assessment immediately; also release after queued settlement work.
        if (event.type !== "session.execution.succeeded") end(id, event.created)
        void serial(id, async () => {
          end(id, event.created, event.type === "session.execution.succeeded")
          if (event.type === "session.deleted") shared.sessions.delete(id)
        }).catch(() => {})
      }
    }
  })().catch(() => {})

  return {
    async dispose() {
      disposed = true
      controller.abort()
      shared.listeners.delete(owner)
      for (const value of shared.sessions.values()) {
        if (value.context?.owner === owner) value.context = undefined
        if (value.claim?.owner === owner) { value.epoch++; value.claim = undefined }
      }
      for (const pending of shared.models.values()) void pending.then((entry) => entry.guard.releaseOwner(owner))
      await hook.dispose()
      await contextHook.dispose()
      await httpHook.dispose()
      await wsHook.dispose()
    },
  }
}
