import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { MountedSession } from "@opencode/plugin/gui"
import { createRequestFeed } from "../src/request-feed.ts"
import { cost, type Message } from "../src/metrics.ts"
import type { CacheComparison } from "../src/cache-reuse.ts"

type Info = { id: string; title: string; time: { updated: number }; parentID?: string; metadata?: Record<string, unknown>; revert?: { messageID: string } }
const id = (n: number) => `msg_${String(n).padStart(8, "0")}`
const call = (n: number, patch: Partial<Message> = {}): Message => ({
  id: id(n), type: "assistant", time: { created: n, completed: n + 1000 },
  model: { id: "model", providerID: "provider" },
  tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } },
  ...patch,
})
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function fixture(t: TestContext) {
  const infos = new Map<string, Info>()
  const histories = new Map<string, Message[]>()
  const stored = new Map<string, string>()
  const comparisons = new Map<string, CacheComparison>()
  const reads = {
    list: [] as { limit: number; cursor?: string }[], get: [] as string[],
    messages: [] as { sessionID: string; limit: number; type: string; order?: string; cursor?: string }[],
    channels: [] as { sessionID: string; responseIDs: string[] }[],
    comparisons: [] as { sessionID: string; messageIDs: string[] }[], active: 0, maximum: 0,
  }
  let beforeRead: ((sessionID: string) => Promise<void>) | undefined
  let beforeComparison: ((sessionID: string) => Promise<void>) | undefined
  const client = {
    session: {
      list: async (input: { limit: number; cursor?: string }, options: { signal: AbortSignal }) => {
        options.signal.throwIfAborted()
        assert.deepEqual(Object.keys(input).sort(), input.cursor ? ["cursor", "limit"] : ["limit"])
        assert.ok(input.limit <= 20)
        reads.list.push(structuredClone(input))
        const all = [...infos.values()].sort((a, b) => b.time.updated - a.time.updated)
        const offset = input.cursor ? Number(input.cursor) : 0
        return { data: structuredClone(all.slice(offset, offset + input.limit)), cursor: { next: all.length > offset + input.limit ? String(offset + input.limit) : undefined } }
      },
      get: async ({ sessionID }: { sessionID: string }, options: { signal: AbortSignal }) => {
        options.signal.throwIfAborted()
        reads.get.push(sessionID)
        assert.ok(infos.has(sessionID))
        return structuredClone(infos.get(sessionID))
      },
      context: () => assert.fail("Full session context must never be loaded"),
    },
    message: { list: async (input: { sessionID: string; limit: number; type: string; order?: string; cursor?: string }, options: { signal: AbortSignal }) => {
      options.signal.throwIfAborted()
      assert.equal(input.type, "assistant")
      assert.ok(input.limit >= 1 && input.limit <= 30)
      if (input.cursor) assert.equal("order" in input, false, "Native cursor already carries its ordering")
      else assert.equal(input.order, "desc")
      reads.messages.push(structuredClone(input))
      reads.active++
      reads.maximum = Math.max(reads.maximum, reads.active)
      try {
        await beforeRead?.(input.sessionID)
        options.signal.throwIfAborted()
        const all = histories.get(input.sessionID)!.filter((message) => message.type === "assistant"
          && (!input.cursor || message.id < input.cursor))
          .sort((a, b) => b.time.created - a.time.created || b.id.localeCompare(a.id))
        const data = all.slice(0, input.limit)
        return { data: structuredClone(data), cursor: { next: all.length > data.length ? data.at(-1)!.id : undefined } }
      } finally { reads.active-- }
    } },
    rpc: (contract: { id: string }) => {
      if (contract.id === "request-metrics.cache-reuse") return { get: async (input: { sessionID: string; messageIDs: string[] }, options: { signal: AbortSignal }) => {
        options.signal.throwIfAborted()
        assert.deepEqual(Object.keys(input).sort(), ["messageIDs", "sessionID"], "Only selected message IDs cross the comparison RPC")
        assert.ok(input.messageIDs.length > 0 && input.messageIDs.length <= 500)
        reads.comparisons.push(structuredClone(input))
        reads.active++
        reads.maximum = Math.max(reads.maximum, reads.active)
        try {
          await beforeComparison?.(input.sessionID)
          options.signal.throwIfAborted()
          return Object.fromEntries(input.messageIDs.flatMap((messageID) => {
            const comparison = comparisons.get(`${input.sessionID}/${messageID}`)
            return comparison === undefined ? [] : [[messageID, comparison]]
          }))
        } finally { reads.active-- }
      } }
      assert.equal(contract.id, "request-metrics.channels")
      return { get: async (input: { sessionID: string; responseIDs: string[] }, options: { signal: AbortSignal }) => {
        options.signal.throwIfAborted()
        assert.deepEqual(Object.keys(input).sort(), ["responseIDs", "sessionID"], "No provider-log requests in the feed")
        reads.channels.push(structuredClone(input))
        return Object.fromEntries(input.responseIDs.flatMap((responseID) => {
          const channel = stored.get(`${input.sessionID}/${responseID}`)
          return channel === undefined ? [] : [[responseID, channel]]
        }))
      } }
    },
  }
  const mounted = { id: "current", key: "server\ncurrent", location: { directory: "C:/current" }, server: { client } } as unknown as MountedSession
  const feed = createRequestFeed(mounted)
  t.after(() => feed.dispose())
  const session = (sessionID: string, history: Message[], patch: Partial<Info> = {}) => {
    infos.set(sessionID, {
      id: sessionID, title: `Title ${sessionID}`,
      time: { updated: Math.max(0, ...history.map((message) => message.time.created)) }, ...patch,
    })
    histories.set(sessionID, history)
    return sessionID
  }
  return { feed, infos, histories, stored, comparisons, reads, session,
    beforeRead: (hook: typeof beforeRead) => { beforeRead = hook },
    beforeComparison: (hook: typeof beforeComparison) => { beforeComparison = hook } }
}

test("first page downloads one 30-message page, not 879 current calls or 100 full contexts", async (t) => {
  const f = fixture(t)
  const current = f.session("current", Array.from({ length: 879 }, (_, i) => call(1000 + i)))
  for (let i = 0; i < 99; i++) f.session(`foreign-${i}`, [call(i + 1)])
  const page = await f.feed.get({ sessionID: current })
  assert.equal(page.requests.length, 30)
  assert.equal(page.requests[0].metric.id, id(1878))
  assert.equal(page.requests[29].metric.id, id(1849))
  assert.ok(page.next)
  assert.ok(page.next.length < 80)
  assert.equal(page.truncated, true)
  assert.deepEqual(f.reads.messages.map((input) => input.sessionID), [current])
  assert.deepEqual(f.reads.list, [{ limit: 20 }])
  assert.deepEqual(f.reads.comparisons, [{ sessionID: current, messageIDs: page.requests.map((entry) => entry.metric.id) }])
  const next = await f.feed.get({ sessionID: current, cursor: page.next })
  assert.equal(next.requests.length, 30)
  assert.equal(next.requests[0].metric.id, id(1848))
  assert.equal(f.reads.messages.length, 2)
  assert.equal(f.reads.messages[1].cursor, id(1849))
  assert.equal("order" in f.reads.messages[1], false)
  assert.equal(f.reads.list.length, 1)
  assert.deepEqual(f.reads.comparisons[1], { sessionID: current, messageIDs: next.requests.map((entry) => entry.metric.id) })
})

test("merges native pages globally, includes children, and lazily opens only competitive sessions", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(100), call(300), call(500)])
  f.session("foreign", [call(200), call(400)], { parentID: current })
  f.session("old", [call(1)])
  const page = await f.feed.get({ sessionID: current, limit: 3 })
  assert.deepEqual(page.requests.map(({ metric }) => metric.created), [500, 400, 300])
  assert.deepEqual(f.reads.messages.map(({ sessionID }) => sessionID), [current, "foreign"])
  const next = await f.feed.get({ sessionID: current, limit: 3, cursor: page.next })
  assert.deepEqual(next.requests.map(({ metric }) => metric.created), [200, 100, 1])
  assert.equal(next.next, undefined)
  assert.equal(next.truncated, false)
})

test("current-only skips global discovery, defaults to 30, clamps at 100, and paginates every call once", async (t) => {
  const f = fixture(t)
  const current = f.session("current", Array.from({ length: 241 }, (_, i) => call(i + 1)))
  f.session("foreign", [call(999)])
  const first = await f.feed.get({ sessionID: current, onlyCurrent: true, limit: 1000 })
  assert.equal(first.requests.length, 100)
  let page = first
  const ids = first.requests.map(({ metric }) => metric.id)
  while (page.next) {
    page = await f.feed.get({ sessionID: current, onlyCurrent: true, cursor: page.next })
    assert.ok(page.requests.length <= 30)
    ids.push(...page.requests.map(({ metric }) => metric.id))
  }
  assert.equal(ids.length, 241)
  assert.equal(new Set(ids).size, 241)
  assert.equal(ids[0], id(241))
  assert.equal(ids.at(-1), id(1))
  assert.equal(f.reads.list.length, 0)
  assert.deepEqual(f.reads.get, [current])
  assert.equal(f.reads.messages.length, 9)
  assert.deepEqual(f.reads.comparisons.flatMap((input) => input.messageIDs), ids, "Comparison hydration follows returned pages without reading ahead")
  assert.ok(f.reads.comparisons.every((input) => input.sessionID === current && input.messageIDs.length <= 100))
})

test("provider and model filters run before the page limit and persist in cursor identity", async (t) => {
  const f = fixture(t)
  const current = f.session("current", Array.from({ length: 80 }, (_, i) => call(i + 1, {
    model: { id: i % 2 ? "wanted" : "other", providerID: "provider" },
  })))
  const input = { sessionID: current, onlyCurrent: true, providerID: "provider", modelID: "wanted", limit: 5 }
  const first = await f.feed.get(input)
  assert.deepEqual(first.requests.map(({ metric }) => metric.created), [80, 78, 76, 74, 72])
  const next = await f.feed.get({ ...input, cursor: first.next })
  assert.deepEqual(next.requests.map(({ metric }) => metric.created), [70, 68, 66, 64, 62])
  assert.equal(f.reads.messages.length, 1)
  await assert.rejects(f.feed.get({ ...input, cursor: first.next, modelID: "other" }), /filters changed/)
  await assert.rejects(f.feed.get({ ...input, cursor: first.next, onlyCurrent: false }), /filters changed/)
  await assert.rejects(f.feed.get({ ...input, cursor: "unknown" }), /cursor expired/)
})

test("cost multipliers belong to each session; channels and comparisons hydrate only returned IDs", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(1, { native: { responseId: "old" } }), call(3, { native: { responseId: "current-response" } })], {
    metadata: { "request-metrics": { hundredths: 0 } },
  })
  f.session("foreign/session", [call(2, { native: { responseId: "foreign/response" } })], { metadata: { "request-metrics": { hundredths: 25 } } })
  f.stored.set("foreign/session/foreign/response", "007")
  const comparison: CacheComparison = { status: "estimated", previousMessageID: id(1), previousInput: 100, addedInput: 50, reusedRate: 0.5, lostInput: 50 }
  f.comparisons.set(`${current}/${id(3)}`, comparison)
  f.comparisons.set(`foreign/session/${id(2)}`, { status: "first" })
  const page = await f.feed.get({ sessionID: current, limit: 2 })
  assert.deepEqual(page.requests.map(({ hundredths }) => hundredths), [0, 25])
  assert.equal(cost(page.requests[0].metric, page.requests[0].hundredths), 0)
  assert.equal(page.requests[1].sessionTitle, "Title foreign/session")
  assert.equal(page.requests[1].metric.channel, "007")
  assert.deepEqual(page.requests[0].metric.cacheComparison, comparison)
  assert.deepEqual(page.requests[1].metric.cacheComparison, { status: "first" })
  assert.equal(page.requests[0].metric.hitRate, 1 / 3, "Comparison estimates do not replace the raw cache hit rate")
  assert.equal(page.requests[0].metric.input, 150)
  assert.equal(page.requests[0].metric.cacheRead, 50)
  assert.equal(page.requests[0].metric.responseID, "current-response")
  assert.deepEqual(f.reads.channels, [
    { sessionID: current, responseIDs: ["current-response"] },
    { sessionID: "foreign/session", responseIDs: ["foreign/response"] },
  ])
  assert.deepEqual(f.reads.comparisons, [
    { sessionID: current, messageIDs: [id(3)] },
    { sessionID: "foreign/session", messageIDs: [id(2)] },
  ])
})

test("revert boundaries hide later assistant pages and feed metrics discard file ownership and content", async (t) => {
  const f = fixture(t)
  const privateContent = "private prompt, credentials and massive patch"
  const current = f.session("current", Array.from({ length: 65 }, (_, i) => call(i + 1, {
    content: [{ type: "tool", id: "tool", name: "write", state: { input: { path: privateContent } } }],
    native: { responseId: `response-${i}`, privateContent }, metadata: { privateContent },
  })), { revert: { messageID: id(34) } })
  const first = await f.feed.get({ sessionID: current, onlyCurrent: true })
  assert.deepEqual(first.requests.map(({ metric }) => metric.created), Array.from({ length: 30 }, (_, i) => 33 - i))
  const second = await f.feed.get({ sessionID: current, onlyCurrent: true, cursor: first.next })
  assert.deepEqual(second.requests.map(({ metric }) => metric.created), [3, 2, 1])
  assert.equal(second.next, undefined)
  for (const { metric } of first.requests) {
    assert.deepEqual(metric.partIDs, [])
    assert.deepEqual(metric.toolFiles, {})
    assert.equal("content" in metric, false)
    assert.equal("metadata" in metric, false)
    assert.equal("native" in metric, false)
  }
  assert.equal(JSON.stringify(first).includes(privateContent), false)
  assert.equal(f.reads.messages.length, 3)
})

test("current older than the discovered frontier is retained without downloading its history on the first page", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(1)])
  for (let i = 1; i <= 25; i++) f.session(`recent-${i}`, [call(100 + i)])
  const first = await f.feed.get({ sessionID: current, limit: 5 })
  assert.deepEqual(f.reads.get, [current])
  assert.equal(f.reads.messages.some(({ sessionID }) => sessionID === current), false)
  assert.equal(f.reads.messages.length, 5)
  assert.equal(f.reads.list.length, 1)
  let page = first
  const ids = first.requests.map(({ sessionID }) => sessionID)
  while (page.next) {
    page = await f.feed.get({ sessionID: current, limit: 5, cursor: page.next })
    ids.push(...page.requests.map(({ sessionID }) => sessionID))
  }
  assert.equal(ids.at(-1), current)
  assert.equal(ids.length, 26)
  assert.equal(new Set(ids).size, 26)
  assert.equal(f.reads.list.length, 2)
})

test("refresh and invalidation create fresh first pages while previous cursors remain stable and repeatable", async (t) => {
  const f = fixture(t)
  const current = f.session("current", Array.from({ length: 65 }, (_, i) => call(i + 1)))
  const first = await f.feed.get({ sessionID: current, onlyCurrent: true })
  f.histories.get(current)!.push(call(66))
  f.infos.get(current)!.time.updated = 66
  f.infos.get(current)!.metadata = { "request-metrics": { hundredths: 0 } }
  assert.equal((await f.feed.get({ sessionID: current, onlyCurrent: true })).requests[0].metric.created, 65)
  const refreshed = await f.feed.get({ sessionID: current, onlyCurrent: true, refresh: true, cursor: first.next })
  assert.equal(refreshed.requests[0].metric.created, 66)
  assert.equal(refreshed.requests[0].hundredths, 0)
  const oldPage = await f.feed.get({ sessionID: current, onlyCurrent: true, cursor: first.next })
  assert.equal(oldPage.requests[0].metric.created, 35)
  assert.equal(oldPage.requests[0].hundredths, 10)
  assert.deepEqual(await f.feed.get({ sessionID: current, onlyCurrent: true, cursor: first.next }), oldPage)
  f.feed.invalidate()
  await f.feed.get({ sessionID: current, onlyCurrent: true })
  assert.equal(f.reads.get.length, 3)
})

test("a fresh assistant call remains visible when the session update timestamp lags behind it", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(200)], { time: { updated: 100 } })
  const page = await f.feed.get({ sessionID: current, onlyCurrent: true })
  assert.equal(page.requests[0].metric.created, 200)
})

test("five-second cache shares concurrent first pages; caller abort and disposal are respected", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 })
  const f = fixture(t)
  const current = f.session("current", [call(1)])
  f.beforeRead(async () => { await flush() })
  await Promise.all([f.feed.get({ sessionID: current }), f.feed.get({ sessionID: current })])
  assert.equal(f.reads.list.length, 1)
  assert.equal(f.reads.messages.length, 1)
  t.mock.timers.tick(5000)
  await f.feed.get({ sessionID: current })
  assert.equal(f.reads.list.length, 2)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(f.feed.get({ sessionID: current }, { signal: controller.signal }), { name: "AbortError" })
  f.feed.dispose()
  await assert.rejects(f.feed.get({ sessionID: current }), { name: "AbortError" })
  assert.ok(f.reads.maximum <= 8)
})

test("light cache rail hydrates returned comparisons and keeps unknown calls without loading channels", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(10, { native: { responseId: "current-response" } }), call(40, { tokens: undefined, time: { created: 40 } })])
  f.session("child", [call(20, { native: { responseId: "child-response" }, tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
    call(30, { error: { message: "failed" } })], { parentID: current })
  f.session("different-provider", [call(50, { model: { id: "model", providerID: "other" } })])
  f.session("different-model", [call(60, { model: { id: "other", providerID: "provider" } })])
  const comparison: CacheComparison = { status: "estimated", previousInput: 50, reusedRate: 1, addedInput: 100, lostInput: 0 }
  f.comparisons.set(`${current}/${id(10)}`, comparison)
  f.comparisons.set(`child/${id(20)}`, { status: "unknown" })
  const result = await f.feed.get({ sessionID: current, providerID: "provider", modelID: "model", cacheOnly: true, light: true, limit: 5, budget: 8 })
  assert.deepEqual(result.requests.map((entry) => [entry.sessionID, entry.metric.created, entry.metric.hitRate]), [
    ["child", 20, 0], [current, 10, 1 / 3],
  ])
  assert.deepEqual(result.requests.map((entry) => entry.metric.cacheComparison), [{ status: "unknown" }, comparison])
  assert.deepEqual(f.reads.comparisons, [
    { sessionID: "child", messageIDs: [id(20)] }, { sessionID: current, messageIDs: [id(10)] },
  ])
  assert.ok(f.reads.messages.length <= 8)
  assert.equal(f.reads.messages.every((entry) => entry.limit === 5), true)
  assert.equal(f.reads.channels.length, 0)
})

test("light cache rail comparison batches follow selected pages rather than message lookahead", async (t) => {
  const f = fixture(t)
  const current = f.session("current", Array.from({ length: 65 }, (_, index) => call(index + 1, { native: { responseId: `response-${index}` } })))
  const input = { sessionID: current, onlyCurrent: true, providerID: "provider", modelID: "model", cacheOnly: true, light: true, limit: 40, budget: 8 }
  const first = await f.feed.get(input)
  assert.equal(first.requests.length, 40)
  assert.equal(f.reads.messages.length, 2)
  assert.deepEqual(f.reads.comparisons, [{ sessionID: current, messageIDs: first.requests.map((entry) => entry.metric.id) }])
  assert.ok(first.requests.every((entry) => entry.metric.cacheComparison === undefined), "Missing comparisons remain unknown without discarding raw usage")
  const next = await f.feed.get({ ...input, cursor: first.next })
  assert.equal(next.requests.length, 25)
  assert.equal(next.next, undefined)
  assert.equal(f.reads.messages.length, 3)
  assert.deepEqual(f.reads.comparisons[1], { sessionID: current, messageIDs: next.requests.map((entry) => entry.metric.id) })
  assert.equal(new Set(f.reads.comparisons.flatMap((entry) => entry.messageIDs)).size, 65)
  assert.equal(f.reads.channels.length, 0)
})

test("light comparison hydration stays within eight concurrent reads and tolerates unavailable comparisons", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(100, { native: { responseId: "response" } })])
  for (let index = 0; index < 11; index++) f.session(`child-${index}`, [call(99 - index, { native: { responseId: `response-${index}` } })], { parentID: current })
  f.beforeComparison(async () => { await flush() })
  const input = { sessionID: current, providerID: "provider", modelID: "model", cacheOnly: true, light: true, limit: 20, budget: 8 }
  const first = await f.feed.get(input)
  assert.equal(f.reads.messages.length, 8)
  assert.equal(first.requests.length, 8)
  assert.equal(f.reads.comparisons.length, 8)
  assert.equal(f.reads.maximum, 8)
  assert.equal(f.reads.channels.length, 0)
  f.beforeComparison(async () => { throw new Error("Cache comparison extension unavailable") })
  const next = await f.feed.get({ ...input, refresh: true })
  assert.deepEqual(next.requests.map((entry) => [entry.sessionID, entry.metric.hitRate]), first.requests.map((entry) => [entry.sessionID, entry.metric.hitRate]))
  assert.ok(next.requests.every((entry) => entry.metric.cacheComparison === undefined))
  assert.equal(f.reads.channels.length, 0)
  assert.ok(f.reads.maximum <= 8)
})

test("a sparse cache rail stops at its read budget rather than downloading model history", async (t) => {
  const f = fixture(t)
  const current = f.session("current", Array.from({ length: 879 }, (_, index) => call(index + 1, {
    model: { id: index === 0 ? "wanted" : "different", providerID: "provider" },
  })))
  const result = await f.feed.get({ sessionID: current, providerID: "provider", modelID: "wanted", cacheOnly: true, light: true, limit: 10, budget: 2 })
  assert.equal(f.reads.messages.length, 2)
  assert.equal(result.requests.length, 0)
  assert.equal(result.truncated, true)
  assert.equal(f.reads.channels.length, 0)
  assert.equal(f.reads.comparisons.length, 0)
  const normal = await f.feed.get({ sessionID: current, limit: 3 })
  assert.deepEqual(normal.requests.map((entry) => entry.metric.created), [879, 878, 877])
})

test("a busy cross-session cache rail retains already-read samples when lookahead reaches its budget", async (t) => {
  const f = fixture(t)
  const current = f.session("current", [call(100), call(50)])
  for (let index = 0; index < 12; index++) f.session(`other-${index}`, [call(99 - index), call(40 - index)])
  const page = await f.feed.get({ sessionID: current, providerID: "provider", modelID: "model", cacheOnly: true, light: true, limit: 20, budget: 2 })
  assert.equal(f.reads.messages.length, 2)
  assert.equal(page.truncated, true)
  assert.deepEqual(page.requests.map((entry) => entry.metric.created), [100, 99, 50, 40])
  assert.deepEqual(f.reads.comparisons, [
    { sessionID: current, messageIDs: [id(100), id(50)] },
    { sessionID: "other-0", messageIDs: [id(99), id(40)] },
  ])
  assert.equal(f.reads.channels.length, 0)
})
