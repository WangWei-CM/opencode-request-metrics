import type { Plugin } from "@opencode/plugin"
import { CacheGuard, GoalStatus } from "./rpc.ts"
import { defaultMultiplier } from "./metrics.ts"
import { settingsMetadata, storedSettings } from "./settings.ts"
import { ModelGuard, type GuardConfig, type Permit } from "./model-guard.ts"

type Ref = { providerID: string; modelID: string }
type Entry = Ref & { guard: ModelGuard; saving: Promise<unknown> }
interface SessionState {
  initialized: boolean
  cursor?: string
  cursorTime?: number
  rootFirstConsumed: boolean
  runStart?: number
  epoch: number
  claim?: { key: string; owner: symbol; boundary?: string; run: number; probeToken?: number; warmup?: boolean; generation?: number; exempt: boolean; admission?: Promise<Permit> }
  candidate?: { hasGoal: boolean; isSubagent: boolean; unrestricted: boolean }
  models: Set<string>
}
interface Shared {
  models: Map<string, Promise<Entry>>
  sessions: Map<string, SessionState>
  queues: Map<string, Promise<unknown>>
  listeners: Map<symbol, { notify: (entry: Entry) => void; save: (key: string, value: unknown) => Promise<void> }>
  epochs: Map<string, number>
}
const symbol = Symbol.for("request-metrics.model-guard.v3")
const root = globalThis as typeof globalThis & { [symbol]?: Shared }
const shared: Shared = root[symbol] ??= { models: new Map(), sessions: new Map(), queues: new Map(), listeners: new Map(), epochs: new Map() }
shared.epochs ??= new Map()
const keyOf = (ref: Ref) => JSON.stringify([ref.providerID, ref.modelID])
const modelStorage = (ref: Ref) => `model-guard/v2/${encodeURIComponent(keyOf(ref))}`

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
    const saved = entry.guard.serialize()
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
        if (saved) entry.guard.restore(saved as Parameters<ModelGuard["restore"]>[0])
        return entry
      })()
      shared.models.set(key, pending)
      void pending.catch(() => { if (shared.models.get(key) === pending) shared.models.delete(key) })
    }
    return shared.models.get(key)!
  }
  const state = async (id: string) => {
    if (!shared.sessions.has(id)) {
      const saved = await ctx.storage.get(`model-guard-session/v2/${id}`) as { cursor?: string; cursorTime?: number; initialized?: boolean; rootFirstConsumed?: boolean } | undefined
      shared.sessions.set(id, { initialized: saved?.initialized ?? false, rootFirstConsumed: saved?.rootFirstConsumed ?? false,
        cursor: saved?.cursor, cursorTime: saved?.cursorTime, epoch: 0, models: new Set() })
    }
    return shared.sessions.get(id)!
  }
  const saveSession = async (id: string, value: SessionState) => {
    await ctx.storage.set(`model-guard-session/v2/${id}`, { initialized: true, rootFirstConsumed: value.rootFirstConsumed,
      ...(value.cursor ? { cursor: value.cursor } : {}), ...(value.cursorTime === undefined ? {} : { cursorTime: value.cursorTime }) })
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
  shared.listeners.set(owner, { save: (key, value) => ctx.storage.set(key, JSON.parse(JSON.stringify(value))), notify: (entry) => { void rpc.events.emit("updated", view(entry)).catch(() => {}) } })

  async function reconcile(id: string, liveMessageID?: string) {
    const value = await state(id)
    const epoch = value.epoch
    const info = await ctx.session.get({ sessionID: id })
    const history = await ctx.session.context({ sessionID: id }, { signal: controller.signal })
    if (disposed || value.epoch !== epoch) return undefined
    value.runStart = info.time.busy
    const assistants = history.filter((message) => message.type === "assistant")
    const settled = assistants.filter((message) => message.tokens && !message.error && !message.retry && message.finish)
    // Existing history is a baseline on first installation, rather than retroactive global failures.
    if (!value.initialized) {
      const boundary = liveMessageID ? settled.findIndex((message) => message.id === liveMessageID) : settled.length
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
      const launch = message.content.some((part) => part.type === "tool" && ["subagent", "task"].includes(part.name))
      entry.guard.result({ sessionID: id, messageID: `${id}/${message.id}`, tokens: message.tokens,
        hundredths: storedSettings(info.metadata).hundredths ?? defaultMultiplier,
        exempt: claim?.exempt || firstRoot || firstChild || launch, probeToken: claim?.probeToken,
        warmup: claim?.warmup, generation: claim?.generation })
      if (claim) value.claim = undefined
      if (!info.parentID) value.rootFirstConsumed = true
      value.cursor = message.id; value.cursorTime = message.time.created
    }
    await saveSession(id, value)
    return { value, epoch, info, assistants, history }
  }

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
      // The request hook repeats on retries. A successful settlement advances the cursor.
      if (value.claim?.key === key && value.claim.boundary === value.cursor && value.claim.run === run) {
        if (value.claim.admission) return { permit: value.claim.admission, entry, value, epoch, claim: value.claim }
        if (entry.guard.validPermit(event.sessionID, value.claim)) return undefined
      }
      if (value.claim && value.claim.key !== key) (await shared.models.get(value.claim.key))?.guard.endSession(event.sessionID)
      const exempt = info.parentID ? !assistants.some((message) => message.time.created >= run)
        : !value.rootFirstConsumed && !assistants.length && !history.some((message) => message.type === "compaction")
      value.models.add(key)
      const claim: NonNullable<SessionState["claim"]> = { key, owner, boundary: value.cursor, run, exempt }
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
    for (const key of value.models) void shared.models.get(key)?.then((entry) => entry.guard.endSession(id, completed))
  }
  const events = ctx.event.subscribe({ types: ["session.step.ended", "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted"], signal: controller.signal })
  void (async () => {
    for await (const event of events) {
      const id = event.data.sessionID
      if (event.type === "session.step.ended") {
        void serial(id, () => reconcile(id, event.data.assistantMessageID)).catch(() => {})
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
      for (const value of shared.sessions.values()) if (value.claim?.owner === owner) { value.epoch++; value.claim = undefined }
      for (const pending of shared.models.values()) void pending.then((entry) => entry.guard.releaseOwner(owner))
      await hook.dispose()
    },
  }
}
