import type { MountedSession } from "@opencode/plugin/gui"
import { CacheReuse, Channels } from "./rpc.ts"
import { defaultMultiplier, requests, type RequestMetric } from "./metrics.ts"
import { storedSettings } from "./settings.ts"
import type { CacheComparison } from "./cache-reuse.ts"

type Client = MountedSession["server"]["client"]
type Info = Awaited<ReturnType<Client["session"]["get"]>>
export type FeedEntry = { sessionID: string; sessionTitle: string; hundredths: number; metric: RequestMetric }
export type FeedInput = { sessionID: string; providerID?: string; modelID?: string; limit?: number; cursor?: string; onlyCurrent?: boolean; refresh?: boolean; cacheOnly?: boolean; light?: boolean; budget?: number }
export type FeedPage = { requests: FeedEntry[]; truncated: boolean; next?: string }
type Source = { info: Info; buffer: FeedEntry[]; position: number; loaded: boolean; cursor?: string; bound: number }
type Snapshot = {
  id: string; key: string; touched: number; sources: Map<string, Source>; entries: FeedEntry[]
  truncated: boolean; sessionCursor?: string; sessionBound: number; discovered: number
  pending: Promise<unknown>; tokens: Map<number, string>
}
const order = (a: FeedEntry, b: FeedEntry) => b.metric.created - a.metric.created
  || b.metric.id.localeCompare(a.metric.id) || a.sessionID.localeCompare(b.sessionID)
const signature = (input: FeedInput) => JSON.stringify([input.sessionID, input.providerID, input.modelID, input.onlyCurrent === true, input.cacheOnly === true])
const ttl = 10 * 60_000

/** A panel-local reader. Only native message pages cross the client connection. */
export function createRequestFeed(session: MountedSession) {
  const controller = new AbortController()
  const snapshots = new Map<string, Snapshot>()
  const cursors = new Map<string, { snapshot: Snapshot; position: number }>()
  const first = new Map<string, { expires: number; promise: Promise<Snapshot> }>()
  let sequence = 0
  let active = 0
  const waiting: (() => void)[] = []
  async function limited<T>(read: () => Promise<T>): Promise<T> {
    if (active < 8) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      controller.signal.throwIfAborted()
      return await read()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
  const options = () => ({ signal: controller.signal })
  const add = (snapshot: Snapshot, info: Info) => {
    if (!snapshot.sources.has(info.id)) snapshot.sources.set(info.id, {
      info, buffer: [], position: 0, loaded: false, bound: info.time.updated,
    })
  }
  async function discover(snapshot: Snapshot) {
    const limit = Math.min(20, 100 - snapshot.discovered)
    const page = await limited(() => session.server.client.session.list({ limit, ...(snapshot.sessionCursor ? { cursor: snapshot.sessionCursor } : {}) }, options()))
    for (const info of page.data) add(snapshot, info)
    snapshot.discovered += page.data.length
    snapshot.sessionCursor = page.cursor.next ?? undefined
    snapshot.sessionBound = page.data.at(-1)?.time.updated ?? -Infinity
    if (snapshot.discovered >= 100 && snapshot.sessionCursor) {
      snapshot.truncated = true
      snapshot.sessionCursor = undefined
    }
  }
  async function create(input: FeedInput): Promise<Snapshot> {
    const snapshot: Snapshot = {
      id: `snapshot-${++sequence}`, key: signature(input), touched: Date.now(), sources: new Map(), entries: [],
      truncated: false, sessionBound: Infinity, discovered: 0, pending: Promise.resolve(), tokens: new Map(),
    }
    if (!input.onlyCurrent) await discover(snapshot)
    if (!snapshot.sources.has(input.sessionID)) {
      add(snapshot, await limited(() => session.server.client.session.get({ sessionID: input.sessionID }, options())))
    }
    snapshots.set(snapshot.id, snapshot)
    return snapshot
  }
  async function load(source: Source, input: FeedInput, snapshot: Snapshot) {
    try {
      const page = await limited(() => session.server.client.message.list({
        sessionID: source.info.id, type: "assistant", limit: input.cacheOnly ? Math.max(1, Math.min(30, input.limit ?? 30)) : 30,
        ...(source.cursor ? { cursor: source.cursor } : { order: "desc" as const }),
      }, options()))
      const previous = source.cursor
      source.cursor = page.cursor.next ?? undefined
      if (previous && source.cursor === previous) throw new Error("Message pagination did not advance")
      source.loaded = true
      source.bound = page.data.reduce((oldest, message) => Math.min(oldest, message.time.created), source.bound)
      const revertID = source.info.revert?.messageID
      const hundredths = storedSettings(source.info.metadata).hundredths ?? defaultMultiplier
      // Message IDs use ascending() in the installed SDK's session-message schema.
      // Comparing against the user/tool boundary also works for assistant-only pages.
      const visible = page.data.filter((message) => !revertID || message.id < revertID)
      source.buffer = requests(visible.map((message) => ({ ...message, content: undefined })))
        .filter((metric) => (input.providerID === undefined || metric.provider === input.providerID)
          && (input.modelID === undefined || metric.model === input.modelID)
          && (!input.cacheOnly || (metric.state === "completed" && metric.hitRate !== undefined && Number.isFinite(metric.hitRate))))
        .map((metric) => ({ sessionID: source.info.id, sessionTitle: source.info.title ?? "", hundredths, metric }))
      source.position = 0
    } catch (error) {
      if (controller.signal.aborted || source.info.id === input.sessionID) throw error
      source.loaded = true
      source.buffer = []
      source.cursor = undefined
      snapshot.truncated = true
    }
  }
  async function extend(snapshot: Snapshot, end: number, input: FeedInput) {
    let reads = 0
    const budget = input.budget === undefined ? Infinity : Math.max(1, Math.min(32, Math.floor(input.budget) || 1))
    while (snapshot.entries.length < end) {
      controller.signal.throwIfAborted()
      let candidate: Source | undefined
      let unread: Source | undefined
      for (const source of snapshot.sources.values()) {
        const next = source.buffer[source.position]
        if (next) {
          if (!candidate || order(next, candidate.buffer[candidate.position]) < 0) candidate = source
        } else if (!source.loaded || source.cursor) {
          if (!unread || source.bound > unread.bound) unread = source
        }
      }
      const candidateTime = candidate?.buffer[candidate.position].metric.created ?? -Infinity
      if (snapshot.sessionCursor && snapshot.sessionBound >= candidateTime && (!unread || snapshot.sessionBound >= unread.bound)) {
        await discover(snapshot)
        continue
      }
      if (unread && unread.bound >= candidateTime) {
        if (reads >= budget) {
          snapshot.truncated = true
          // Sparse or busy models can exhaust the lookahead budget before the
          // next global candidate is certain. Keep the recent samples already
          // read for the rail instead of dropping all useful history.
          if (input.cacheOnly) {
            const available = [...snapshot.sources.values()].flatMap((source) =>
              source.buffer.slice(source.position).map((entry) => ({ source, entry }))).sort((a, b) => order(a.entry, b.entry))
            for (const { source, entry } of available.slice(0, end - snapshot.entries.length)) {
              snapshot.entries.push(entry)
              source.position++
            }
          }
          return
        }
        reads++
        await load(unread, input, snapshot)
        continue
      }
      if (!candidate) return
      snapshot.entries.push(candidate.buffer[candidate.position++])
    }
  }
  const remaining = (snapshot: Snapshot) => !!snapshot.sessionCursor || [...snapshot.sources.values()].some((source) =>
    !source.loaded || source.cursor || source.position < source.buffer.length)
  function forget(snapshot: Snapshot) {
    snapshots.delete(snapshot.id)
    for (const token of snapshot.tokens.values()) cursors.delete(token)
    for (const [key, cached] of first) void cached.promise.then((value) => { if (value === snapshot && first.get(key) === cached) first.delete(key) }, () => {})
  }
  function prune() {
    for (const snapshot of snapshots.values()) if (snapshot.touched + ttl <= Date.now()) forget(snapshot)
    for (const [key, cached] of first) if (cached.expires <= Date.now()) first.delete(key)
    while (snapshots.size > 32) forget(snapshots.values().next().value!)
  }
  return {
    async get(input: FeedInput, requestOptions?: { signal?: AbortSignal }): Promise<FeedPage> {
      requestOptions?.signal?.throwIfAborted()
      controller.signal.throwIfAborted()
      prune()
      const key = signature(input)
      const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(100, input.limit!)) : 30
      let snapshot: Snapshot
      let position = 0
      if (input.cursor && !input.refresh) {
        const cursor = cursors.get(input.cursor)
        if (!cursor || cursor.snapshot.key !== key) throw new Error("Request feed cursor expired or filters changed; refresh the feed")
        snapshot = cursor.snapshot
        position = cursor.position
      } else {
        let cached = first.get(key)
        if (!cached || input.refresh || cached.expires <= Date.now()) {
          cached = { expires: Date.now() + 5000, promise: create(input) }
          first.set(key, cached)
          const entry = cached
          void entry.promise.catch(() => { if (first.get(key) === entry) first.delete(key) })
        }
        snapshot = await cached.promise
      }
      snapshot.touched = Date.now()
      const end = position + limit
      const task = snapshot.pending.catch(() => {}).then(() => extend(snapshot, end, input))
      snapshot.pending = task
      await task
      requestOptions?.signal?.throwIfAborted()
      const selected = snapshot.entries.slice(position, end)
      const channels = new Map<string, Record<string, string>>()
      const comparisons = new Map<string, Record<string, CacheComparison>>()
      await Promise.all([...new Set(selected.map((entry) => entry.sessionID))].map((sessionID) => limited(async () => {
        const entries = selected.filter((entry) => entry.sessionID === sessionID)
        const responseIDs = entries.flatMap((entry) => entry.metric.responseID ? [entry.metric.responseID] : [])
        // No `requests`: Channels.get reads persisted channel keys without provider-log lookups.
        if (!input.light && responseIDs.length) {
          const saved = await session.server.client.rpc(Channels).get({ sessionID, responseIDs }, { ...options(), location: session.location }).catch(() => ({}))
          channels.set(sessionID, saved as Record<string, string>)
        }
        // The light rail still needs comparisons for its colors, only for the returned IDs.
        const saved = await session.server.client.rpc(CacheReuse).get({ sessionID, messageIDs: entries.map((entry) => entry.metric.id) },
          { ...options(), location: session.location }).catch(() => ({}))
        comparisons.set(sessionID, saved as Record<string, CacheComparison>)
      })))
      controller.signal.throwIfAborted()
      requestOptions?.signal?.throwIfAborted()
      const more = snapshot.entries.length > end || remaining(snapshot)
      let next: string | undefined
      if (more) {
        next = snapshot.tokens.get(end)
        if (!next) {
          next = `page-${++sequence}`
          snapshot.tokens.set(end, next)
          cursors.set(next, { snapshot, position: end })
        }
      }
      const result = selected.map((entry) => {
        const channel = entry.metric.channel ?? (entry.metric.responseID ? channels.get(entry.sessionID)?.[entry.metric.responseID] : undefined)
        const cacheComparison = entry.metric.cacheComparison ?? comparisons.get(entry.sessionID)?.[entry.metric.id]
        return channel !== undefined || cacheComparison !== undefined
          ? { ...entry, metric: { ...entry.metric, channel, cacheComparison } } : entry
      })
      return { requests: result, truncated: snapshot.truncated || more, ...(next ? { next } : {}) }
    },
    /** Live events invalidate the next first page; existing cursors keep their merge state. */
    invalidate() { first.clear() },
    dispose() {
      controller.abort()
      first.clear()
      snapshots.clear()
      cursors.clear()
    },
  }
}
