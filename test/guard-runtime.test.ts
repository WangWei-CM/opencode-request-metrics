import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { CacheSample } from "../src/cache-reuse.ts"
import { installGuard } from "../src/guard.ts"
import type { TokenCalibration } from "../src/token-estimator.ts"

const minute = 60_000
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const drain = async () => { await flush(); await flush() }
let sequence = 0

type Ref = { providerID: string; modelID: string }
type Status = {
  providerID: string; modelID: string; available: boolean; enabled: boolean
  minMinutes: number; maxMinutes: number; highDelayStep: boolean; phase: "closed" | "cooldown" | "trial"
  blocked: boolean; strikes: number; until: number; probing: boolean; leader?: string
  waiting: number; recent: number; bad: number; trialSamples: number; trialBad: number
  unrestricted?: boolean; inherited?: boolean
}
type Config = Pick<Status, "enabled" | "minMinutes" | "maxMinutes" | "highDelayStep">
type Info = { id: string; parentID?: string; model?: { providerID: string; id: string }; time: { busy: number }; metadata: Record<string, unknown> }
type Message = {
  id: string; type: "assistant"; model: { providerID: string; id: string }; time: { created: number }
  finish: string; content: { type: "tool"; name: string }[]
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
}
type Event = { type: string; created?: number; data: { sessionID: string; assistantMessageID?: string; reason?: string; tokens?: Message["tokens"]; finish?: string; name?: string; started?: number; model?: Message["model"] } }
type Draft = { system: unknown[]; messages: unknown[]; tools: Record<string, unknown>; options: Record<string, unknown> }
type Hook = (event: { sessionID: string; kind: string; model: { providerID: string; id: string }; system?: unknown[]; messages?: unknown[]; tools?: unknown; options?: unknown; request?: Request; frame?: string }) => Promise<void>
type Methods = {
  get: (input: { sessionID: string } & Partial<Ref>) => Promise<Status>
  update: (input: Ref & Partial<Config>) => Promise<Status>
  thread: (input: { sessionID: string; unrestricted?: boolean }) => Promise<{ sessionID: string; unrestricted: boolean; inherited: boolean }>
}
type Shared = {
  models: Map<string, Promise<{ guard: { configure: (patch: Partial<Config>) => unknown }; saving: Promise<unknown> }>>
  sessions: Map<string, unknown>; queues: Map<string, Promise<unknown>>; listeners: Map<symbol, unknown>; epochs?: Map<string, number>
  calibrations?: Map<string, TokenCalibration | undefined>; calibrationLoaded?: Set<string>
}
const shared = (globalThis as typeof globalThis & { [key: symbol]: Shared })[Symbol.for("request-metrics.model-guard.v4")]
const calibrationKey = (ref: Ref, profile: string) => `token-calibration/v1/${encodeURIComponent(JSON.stringify([ref.providerID, ref.modelID, profile]))}`

function logicalContext(draft: Draft) {
  draft.system = [{ type: "text", text: "Review code in private-workspace. Preserve sensitive-prompt-marker and explain each change." }]
  draft.messages = [{ role: "user", content: [{ type: "text", text: "检查缓存复用。\nconst total = rows.reduce((sum, row) => sum + row.tokens, 0);\nReturn the result for 12 rows." }] }]
  draft.tools = { read: { description: "Read a file from private-workspace", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }
}

function watch(promise: Promise<void>) {
  const result = { promise, settled: false }
  void promise.then(() => { result.settled = true }, () => { result.settled = true })
  return result
}

function fixture(t: TestContext) {
  const prefix = `runtime-${++sequence}`
  const ref = { providerID: `${prefix}-provider`, modelID: `${prefix}-model` }
  const stored = new Map<string, unknown>()
  const info = new Map<string, Info>()
  const goals = new Map<string, { status: string }>()
  const guards: Awaited<ReturnType<typeof installGuard>>[] = []
  const requests: Promise<void>[] = []
  let messageSequence = 0
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 + sequence * 1_000_000 })

  t.after(async () => {
    for (const guard of guards) await guard.dispose()
    await drain()
    await Promise.allSettled([...shared.queues.values()])
    // Disposing locations releases their requests. Disable the remaining model
    // timers before resetting the clock or clearing the module's shared maps.
    const entries = await Promise.all([...shared.models.values()])
    for (const entry of entries) entry.guard.configure({ enabled: false })
    await Promise.allSettled(requests)
    await Promise.allSettled(entries.map((entry) => entry.saving))
    await drain()
    t.mock.timers.reset()
    shared.models.clear()
    shared.sessions.clear()
    shared.queues.clear()
    shared.listeners.clear()
    shared.epochs?.clear()
    shared.calibrations?.clear()
    shared.calibrationLoaded?.clear()
  })

  function host(location: string, chosen: Ref = ref) {
    const history = new Map<string, Message[]>()
    const updates: Status[] = []
    const comparisons: { sessionID: string; messageID: string; comparison: import("../src/cache-reuse.ts").CacheComparison }[] = []
    const events: Event[] = []
    const goalReads: string[] = []
    let next: ((value: IteratorResult<Event>) => void) | undefined
    let hook: Hook | undefined
    let contextHook: Hook | undefined
    const transportHooks = new Map<string, Hook>()
    let methods: Methods | undefined
    let hookDisposed = false
    const emit = (event: Event) => {
      if (next) {
        const resolve = next
        next = undefined
        resolve({ value: event, done: false })
      } else events.push(event)
    }
    const rpc = Object.assign((contract: { id?: string }) => {
      assert.equal(contract.id, "opencode.goal")
      return { get: async ({ sessionID }: { sessionID: string }) => {
        goalReads.push(sessionID)
        return goals.get(sessionID) ?? null
      } }
    }, { register: async (contract: { id: string }, registered: Methods) => {
      if (contract.id === "request-metrics.cache-guard") methods = registered
      return { events: { emit: async (name: string, status: Status) => {
        assert.equal(name, "updated")
        if (contract.id === "request-metrics.cache-guard") updates.push(structuredClone(status))
        else comparisons.push(structuredClone(status) as unknown as typeof comparisons[number])
      } } }
    } })
    const ctx = {
      storage: {
        get: async (key: string) => structuredClone(stored.get(key)),
        set: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)) },
      },
      model: { default: async () => ({ data: { providerID: chosen.providerID, id: chosen.modelID } }) },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          assert.ok(info.has(sessionID), `unknown session ${sessionID}`)
          return info.get(sessionID)
        },
        update: async ({ sessionID, ...patch }: { sessionID: string; metadata?: Record<string, unknown> }) => {
          assert.ok(info.has(sessionID), `unknown session ${sessionID}`)
          Object.assign(info.get(sessionID)!, structuredClone(patch))
          return info.get(sessionID)
        },
        context: async ({ sessionID }: { sessionID: string }) => {
          assert.ok(history.has(sessionID), `${location} has no history for ${sessionID}`)
          return [...history.get(sessionID)!]
        },
        hook: async (name: string, callback: Hook) => {
          assert.ok(["context", "model.request", "http.request", "experimental.ws.send"].includes(name))
          if (name === "context") contextHook = callback
          else if (name === "model.request") hook = callback
          else transportHooks.set(name, callback)
          return { dispose: async () => { hookDisposed = true } }
        },
      },
      rpc,
      event: { subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]() {
          const abort = () => { next?.({ done: true, value: undefined }); next = undefined }
          signal.addEventListener("abort", abort, { once: true })
          return {
            next: () => signal.aborted ? Promise.resolve({ done: true as const, value: undefined })
              : events.length ? Promise.resolve({ done: false as const, value: events.shift()! })
                : new Promise<IteratorResult<Event>>((resolve) => { next = resolve }),
          }
        },
      }) },
    } as unknown as Plugin.Context
    const session = (name: string, parentID?: string) => {
      const id = `${prefix}-${location}-${name}`
      info.set(id, { id, parentID, time: { busy: Date.now() }, metadata: { "request-metrics": { hundredths: 10 } } })
      history.set(id, [])
      return id
    }
    const gate = (sessionID: string, kind = "primary", capture: { afterAdmission?: boolean; transport?: "http" | "ws"; skip?: boolean; system?: unknown[]; noTransport?: boolean;
      request?: Request; frame?: string; laterContext?: (draft: Draft) => void } = {}) => {
      assert.equal(hookDisposed, false)
      assert.ok(hook)
      const event = { sessionID, kind, model: { providerID: chosen.providerID, id: chosen.modelID } }
      const captureContext = async () => {
        const draft = { ...event, system: capture.system ?? [], tools: {}, options: {},
          messages: history.get(sessionID)!.map((message) => ({ role: "assistant", content: message.id })),
        }
        await contextHook?.(draft)
        capture.laterContext?.(draft)
      }
      const promise = (async () => {
        if (kind === "primary" && !capture.skip && !capture.afterAdmission) await captureContext()
        await hook!(event)
        if (kind === "primary" && !capture.skip && capture.afterAdmission) await captureContext()
        if (kind === "primary" && !capture.noTransport) await transportHooks.get(capture.transport === "ws" ? "experimental.ws.send" : "http.request")?.({
          ...event, ...(capture.request ? { request: capture.request } : {}), ...(capture.frame === undefined ? {} : { frame: capture.frame }),
        })
      })()
      requests.push(promise)
      return promise
    }
    const append = (sessionID: string, quality: "cold" | "healthy" | "cheap" = "cold", options: { created?: number; launch?: string; tokens?: Message["tokens"] } = {}) => {
      const message: Message = {
        id: `${prefix}-message-${++messageSequence}`, type: "assistant",
        model: { providerID: chosen.providerID, id: chosen.modelID },
        time: { created: options.created ?? Date.now() + messageSequence }, finish: "tool-calls",
        content: options.launch ? [{ type: "tool", name: options.launch }] : [],
        tokens: options.tokens ?? { input: quality === "cheap" ? 1 : quality === "healthy" ? 10_000 : 100_000, output: 100, reasoning: 0,
          cache: { read: quality === "healthy" ? 90_000 : quality === "cheap" ? 99_999 : 0, write: 0 } },
      }
      emit({ type: "session.step.started", created: message.time.created, data: { sessionID, assistantMessageID: message.id, started: message.time.created, model: message.model } })
      history.get(sessionID)!.push(message)
      return message
    }
    const ended = (sessionID: string, message: Message) => emit({ type: "session.step.ended", created: message.time.created + 1,
      data: { sessionID, assistantMessageID: message.id, tokens: message.tokens, finish: message.finish } })
    const settle = async (sessionID: string, quality: "cold" | "healthy" | "cheap" = "cold", options: { created?: number; launch?: string; tokens?: Message["tokens"] } = {}) => {
      const message = append(sessionID, quality, options)
      ended(sessionID, message)
      await drain()
      return message
    }
    const prime = async (sessionID: string) => { await gate(sessionID); await settle(sessionID) }
    const complete = async (sessionID: string, quality: "cold" | "healthy" | "cheap" = "cold") => { await gate(sessionID); return settle(sessionID, quality) }
    return {
      ctx, history, updates, comparisons, goalReads, session, gate, append, ended, settle, prime, complete, emit,
      status: (sessionID: string, explicit?: Ref) => methods!.get({ sessionID, ...explicit }),
      thread: (sessionID: string, unrestricted?: boolean) => methods!.thread({ sessionID, ...(unrestricted === undefined ? {} : { unrestricted }) }),
      enable: (patch: Partial<Config> = {}) => methods!.update({ ...chosen, enabled: true, minMinutes: 1, maxMinutes: 5, highDelayStep: false, ...patch }),
      update: (patch: Partial<Config>, selected = chosen) => methods!.update({ ...selected, ...patch }),
    }
  }
  const install = async (h: ReturnType<typeof host>) => { const guard = await installGuard(h.ctx); guards.push(guard); return guard }
  const saved = () => stored.get(`model-guard/v2/${encodeURIComponent(JSON.stringify([ref.providerID, ref.modelID]))}`) as Status
  return { ref, info, goals, stored, host, install, saved }
}

function expectStatus(actual: Status, expected: Partial<Status>) {
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key as keyof Status], value, key)
}

test("a compaction cannot hide the low-cache call it removes before settlement", async (t) => {
  const f = fixture(t), h = f.host("compaction-settlement"), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  await h.gate(id)
  const message = h.append(id, "cold")
  // The host context API exposes only the latest compaction window.
  h.history.set(id, [])
  h.ended(id, message)
  await drain()
  assert.equal(h.comparisons.at(-1)!.messageID, message.id)
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated")
  assert.equal(h.comparisons.at(-1)!.comparison.lostInput, 100_000)
  expectStatus(await h.status(id), { recent: 1, bad: 1 })
  const observed = h.comparisons.length
  h.ended(id, message)
  await drain()
  assert.equal(h.comparisons.length, observed, "a duplicate event cannot settle the pruned call twice")

  await h.gate(id)
  await h.settle(id, "healthy", { tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 45_000, write: 0 } } })
  const comparison = h.comparisons.at(-1)!.comparison
  assert.equal(comparison.status, "input-shrank")
  assert.equal(comparison.previousMessageID, message.id)
  assert.equal(comparison.globalInputsUnchanged, true)
  assert.equal(comparison.reusedRate, undefined)
  expectStatus(await h.status(id), { recent: 1, bad: 1 })
})

test("a launch removed by compaction retains its existing guard exemption", async (t) => {
  const f = fixture(t), h = f.host("compaction-launch"), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  await h.gate(id)
  const message = h.append(id, "cold", { launch: "subagent" })
  h.emit({ type: "session.tool.input.started", data: { sessionID: id, assistantMessageID: message.id, name: "subagent" } })
  h.history.set(id, [])
  h.ended(id, message)
  await drain()
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated")
  expectStatus(await h.status(id), { recent: 0, bad: 0 })
})

test("two locations share the model's five-response window and ignore a settlement already in flight at trip", async (t) => {
  const f = fixture(t), a = f.host("a"), b = f.host("b")
  const first = a.session("root"), second = b.session("root")
  await f.install(a); await f.install(b)
  expectStatus(await a.status(first), { ...f.ref, available: true, enabled: false, phase: "closed", minMinutes: 1, maxMinutes: 5, highDelayStep: false })
  await a.enable()
  f.goals.set(first, { status: "active" })
  await a.prime(first); await b.prime(second)
  expectStatus(await b.status(second), { enabled: true, recent: 0, bad: 0, blocked: false })
  await a.complete(first)
  await b.complete(second, "healthy")
  await a.complete(first, "cheap")
  await b.complete(second, "healthy")
  expectStatus(await a.status(first), { recent: 4, bad: 1, blocked: false })

  // This call passed the hook before the second bad result closed the model.
  await b.gate(second)
  await a.complete(first)
  const deadline = Date.now() + minute
  expectStatus(await b.status(second), { phase: "cooldown", blocked: true, recent: 5, bad: 2, until: deadline })
  await b.settle(second, "healthy")
  expectStatus(await a.status(first), { phase: "cooldown", blocked: true, trialSamples: 0, trialBad: 0 })

  const leader = watch(a.gate(first)), follower = watch(b.gate(second))
  await drain()
  assert.equal(leader.settled, false)
  assert.equal(follower.settled, false)
  expectStatus(await b.status(second), { waiting: 2, until: deadline })
  await b.gate(second, "title")
  expectStatus(await a.status(first), { waiting: 2 })
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(leader.settled, true)
  assert.equal(follower.settled, false)
  expectStatus(await b.status(second), { phase: "trial", probing: true, waiting: 1, trialSamples: 0 })
  assert.ok(a.updates.some((status) => status.blocked))
  assert.ok(b.updates.some((status) => status.blocked))

  const otherProvider = { ...f.ref, providerID: `${f.ref.providerID}-other` }
  const otherModel = { ...f.ref, modelID: `${f.ref.modelID}-other` }
  for (const ref of [otherProvider, otherModel]) {
    await b.update({ enabled: true }, ref)
    expectStatus(await a.status(first, ref), { ...ref, blocked: false, recent: 0 })
  }
})

test("request-context fallback evicts old failures and holds the request after two nonconsecutive failures", async (t) => {
  const f = fixture(t), h = f.host("window"), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  await h.gate(id)
  for (const quality of ["cold", "healthy", "cheap", "healthy", "healthy", "healthy"] as const) {
    h.append(id, quality)
    await h.gate(id)
  }
  expectStatus(await h.status(id), { recent: 5, bad: 0, blocked: false })
  h.append(id)
  await h.gate(id)
  h.append(id, "healthy")
  await h.gate(id)
  expectStatus(await h.status(id), { recent: 5, bad: 1, blocked: false })
  h.append(id)
  const waiting = watch(h.gate(id))
  await drain()
  assert.equal(waiting.settled, false)
  expectStatus(await h.status(id), { recent: 5, bad: 2, phase: "cooldown", blocked: true })
})

test("one session keeps the trial across tool steps; its warmup and launch results do not count toward five", async (t) => {
  const f = fixture(t), a = f.host("trial-a"), b = f.host("trial-b")
  const root = a.session("leader"), followerID = b.session("follower")
  f.goals.set(root, { status: "active" })
  await f.install(a); await f.install(b); await a.enable()
  await a.prime(root); await b.prime(followerID)
  await a.complete(root); await a.complete(root)
  const leader = watch(a.gate(root)), follower = watch(b.gate(followerID))
  await drain()
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(leader.settled, true)
  assert.equal(follower.settled, false)
  await a.settle(root, "cold")
  expectStatus(await b.status(followerID), { phase: "trial", leader: root, probing: false, waiting: 1, trialSamples: 0, trialBad: 0 })
  await a.gate(root)
  await a.settle(root, "cold", { launch: "task" })
  expectStatus(await a.status(root), { trialSamples: 0, trialBad: 0, leader: root })
  for (let index = 0; index < 5; index++) {
    assert.equal(follower.settled, false, "the follower cannot borrow another session's trial")
    await a.gate(root)
    expectStatus(await b.status(followerID), {
      blocked: true, phase: "trial", probing: true, waiting: 1, leader: root,
      trialSamples: index, trialBad: index > 1 ? 1 : 0,
    })
    await a.settle(root, index === 1 ? "cold" : "healthy")
  }
  assert.equal(follower.settled, true)
  expectStatus(await a.status(root), {
    phase: "closed", blocked: false, probing: false, waiting: 0, until: 0,
    strikes: 0, trialSamples: 0, trialBad: 0,
  })
  // A follower's first dispatched response after the trip remains warmup even
  // when the elected leader has already recovered the model.
  await b.settle(followerID, "cold")
  expectStatus(await b.status(followerID), { recent: 0, bad: 0, blocked: false })
  await b.complete(followerID)
  expectStatus(await a.status(root), { recent: 1, bad: 1, blocked: false })
})

test("two bad trial results restart cooldown at minMinutes + 1 and respect the configured maximum", async (t) => {
  const f = fixture(t), h = f.host("escalation")
  const root = h.session("leader"), followerID = h.session("follower")
  f.goals.set(root, { status: "active" })
  await f.install(h); await h.enable({ minMinutes: 2, maxMinutes: 3 })
  await h.prime(root); await h.prime(followerID)
  await h.complete(root); await h.complete(root)
  const first = watch(h.gate(root)), follower = watch(h.gate(followerID))
  await drain()
  t.mock.timers.tick(2 * minute)
  await drain()
  assert.equal(first.settled, true)
  await h.settle(root)
  expectStatus(await h.status(root), { phase: "trial", trialSamples: 0, trialBad: 0 })
  await h.complete(root)
  expectStatus(await h.status(root), { phase: "trial", trialSamples: 1, trialBad: 1 })
  await h.complete(root)
  expectStatus(await h.status(root), {
    phase: "cooldown", blocked: true, probing: false, strikes: 2,
    until: Date.now() + 3 * minute, trialSamples: 0, trialBad: 0,
  })
  t.mock.timers.tick(3 * minute - 1)
  await drain()
  assert.equal(follower.settled, false)
  const next = watch(h.gate(root))
  await drain()
  t.mock.timers.tick(1)
  await drain()
  assert.equal(next.settled, true)
  await h.settle(root)
  expectStatus(await h.status(root), { trialSamples: 0, trialBad: 0, strikes: 2 })
  await h.complete(root); await h.complete(root)
  assert.equal(follower.settled, false)
  expectStatus(await h.status(root), { phase: "cooldown", strikes: 3, until: Date.now() + 3 * minute })
})

test("session stop releases a waiting leader and hands an abandoned trial slot to another location", async (t) => {
  const f = fixture(t), a = f.host("stop-a"), b = f.host("stop-b")
  const first = a.session("first"), leaderID = a.session("leader"), followerID = b.session("follower")
  f.goals.set(leaderID, { status: "active" })
  f.goals.set(followerID, { status: "active" })
  await f.install(a); await f.install(b); await a.enable()
  await a.prime(first); await a.prime(leaderID); await b.prime(followerID)
  await a.complete(first); await a.complete(leaderID)
  const leader = watch(a.gate(leaderID)), follower = watch(b.gate(followerID)), tail = watch(a.gate(first))
  await drain()
  a.emit({ type: "session.execution.interrupted", data: { sessionID: leaderID, reason: "user" } })
  await drain()
  assert.equal(leader.settled, true)
  assert.equal(follower.settled, false)
  expectStatus(await b.status(followerID), { waiting: 2, blocked: true })
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(follower.settled, true)
  assert.equal(tail.settled, false)
  b.emit({ type: "session.execution.failed", data: { sessionID: followerID } })
  await drain()
  assert.equal(tail.settled, true)
  expectStatus(await a.status(first), { phase: "trial", probing: true, leader: first, trialSamples: 0, trialBad: 0 })
  a.emit({ type: "session.execution.succeeded", data: { sessionID: first } })
  await drain()
  expectStatus(await a.status(first), { phase: "trial", probing: false, waiting: 0, trialSamples: 0 })
  const deleted = watch(b.gate(followerID))
  await drain()
  assert.equal(deleted.settled, true)
  b.emit({ type: "session.deleted", data: { sessionID: followerID } })
  await drain()
  expectStatus(await b.status(followerID), { probing: false, waiting: 0, trialSamples: 0 })
})

test("RPC range changes persist globally, reject invalid ranges, and disabling releases every location", async (t) => {
  const f = fixture(t), a = f.host("config-a"), b = f.host("config-b")
  const first = a.session("root"), second = b.session("root")
  await f.install(a); await f.install(b); await a.enable({ minMinutes: 2, maxMinutes: 4, highDelayStep: true })
  await a.prime(first); await b.prime(second)
  await a.complete(first); await b.complete(second)
  const one = watch(a.gate(first)), two = watch(b.gate(second))
  await drain()
  await b.update({ minMinutes: 1, maxMinutes: 3 })
  expectStatus(await a.status(first), { enabled: true, minMinutes: 1, maxMinutes: 3, highDelayStep: true, until: Date.now() + 2 * minute, waiting: 2 })
  expectStatus(f.saved(), { enabled: true, minMinutes: 1, maxMinutes: 3, highDelayStep: true, blocked: true })
  assert.equal(one.settled, false)
  assert.equal(two.settled, false)
  await assert.rejects(a.update({ minMinutes: 4, maxMinutes: 2 }), RangeError)
  await assert.rejects(a.update({ minMinutes: 0 }), RangeError)
  await assert.rejects(a.update({ highDelayStep: "true" as unknown as boolean }), TypeError)
  expectStatus(await b.status(second), { minMinutes: 1, maxMinutes: 3, waiting: 2 })
  expectStatus(f.saved(), { minMinutes: 1, maxMinutes: 3 })
  await b.update({ enabled: false })
  await Promise.all([one.promise, two.promise])
  expectStatus(await a.status(first), {
    enabled: false, minMinutes: 1, maxMinutes: 3, phase: "closed", blocked: false,
    until: 0, probing: false, waiting: 0, trialSamples: 0, trialBad: 0,
  })
  expectStatus(f.saved(), { enabled: false, minMinutes: 1, maxMinutes: 3, blocked: false })
  t.mock.timers.tick(10 * minute)
  await drain()
  expectStatus(await b.status(second), { enabled: false, phase: "closed", blocked: false, waiting: 0 })
})

test("RPC restores persisted model configuration and resolves both default and session-selected models", async (t) => {
  const f = fixture(t), h = f.host("restore"), id = h.session("root")
  f.stored.set(`model-guard/v2/${encodeURIComponent(JSON.stringify([f.ref.providerID, f.ref.modelID]))}`, {
    enabled: true, minMinutes: 3, maxMinutes: 7, highDelayStep: true, blocked: false, history: [true, false], cachePolicy: 1,
  })
  await f.install(h)
  expectStatus(await h.status(id), { ...f.ref, available: true, enabled: true, minMinutes: 3, maxMinutes: 7, highDelayStep: true, recent: 2, bad: 1 })
  const selected = { providerID: `${f.ref.providerID}-selected`, modelID: `${f.ref.modelID}-selected` }
  f.info.get(id)!.model = { providerID: selected.providerID, id: selected.modelID }
  expectStatus(await h.status(id), { ...selected, enabled: false, recent: 0 })
  expectStatus(await h.status(id, f.ref), { ...f.ref, enabled: true, minMinutes: 3, maxMinutes: 7, recent: 2 })
})

test("upgrading from raw hit rates preserves delay settings and drops incompatible failure samples", async (t) => {
  const f = fixture(t), h = f.host("policy-upgrade"), id = h.session("root")
  f.stored.set(`model-guard/v2/${encodeURIComponent(JSON.stringify([f.ref.providerID, f.ref.modelID]))}`, {
    enabled: true, minMinutes: 2, maxMinutes: 7, highDelayStep: true,
    blocked: true, history: [true, true], strikes: 4, until: Date.now() + 8 * minute,
  })
  await f.install(h)
  expectStatus(await h.status(id), { enabled: true, minMinutes: 2, maxMinutes: 7, highDelayStep: true,
    blocked: false, strikes: 0, recent: 0, bad: 0 })
})

for (const transport of ["http", "ws"] as const) test(`${transport} dispatch associates a later context snapshot and persists cache loss without false trips`, async (t) => {
  const f = fixture(t), h = f.host(`growth-${transport}`), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  await h.gate(id, "primary", { afterAdmission: true, transport })
  // A retry is the same logical call, so it must keep one observation.
  await h.gate(id, "primary", { skip: true, transport })
  const message = await h.settle(id, "cold", { tokens: {
    input: 102_000, output: 100, reasoning: 0, cache: { read: 98_000, write: 0 },
  } })
  const comparison = h.comparisons.at(-1)!.comparison
  assert.equal(comparison.status, "estimated")
  assert.equal(comparison.lostInput, 2_000)
  assert.equal(comparison.reusedRate, 0.98)
  assert.equal(comparison.addedInput, 100_000)
  assert.deepEqual(f.stored.get(`cache-reuse/v1/${encodeURIComponent(id)}/${encodeURIComponent(message.id)}`), comparison)
  expectStatus(await h.status(id), { recent: 1, bad: 0, blocked: false })
  await h.gate(id, "primary", { afterAdmission: true, transport })
  await h.settle(id, "cold", { tokens: {
    input: 204_000, output: 100, reasoning: 0, cache: { read: 196_000, write: 0 },
  } })
  assert.equal(h.comparisons.at(-1)!.comparison.lostInput, 4_000)
  expectStatus(await h.status(id), { recent: 2, bad: 0, blocked: false })
})

for (const transport of ["http", "ws", "non-native"] as const) test(`${transport} trains once per settlement despite retries and duplicate ended events`, async (t) => {
  const f = fixture(t), h = f.host(`calibration-${transport}`), id = h.session("root")
  await f.install(h); await h.enable()
  const capture = { afterAdmission: true, transport: transport === "ws" ? "ws" as const : "http" as const,
    noTransport: transport === "non-native", ...(transport === "ws" ? { frame: '{"type":"response.create"}' } : {}) }
  await h.gate(id, "primary", { ...capture, laterContext: logicalContext })
  await h.gate(id, "primary", { ...capture, skip: true })
  assert.equal([...f.stored.keys()].some((key) => key.startsWith("token-calibration/")), false, "dispatches cannot train before usage arrives")
  const first = await h.settle(id, "cold", { tokens: {
    input: 120, output: 900, reasoning: 300, cache: { read: 0, write: 40 },
  } })
  const baseline = (f.stored.get(`model-guard-session/v2/${id}`) as { baseline: CacheSample }).baseline
  const prompt = baseline.prompt!
  const key = calibrationKey(f.ref, prompt.profile!)
  const initial = f.stored.get(key) as TokenCalibration
  assert.equal(h.comparisons.at(-1)!.comparison.status, "first")
  assert.equal(initial.samples.length, 1, "the exempt first result still trains")
  assert.equal(initial.samples[0].tokens, 160, "input includes cache writes, excluding output and reasoning")
  assert.equal(initial.errors.length, 0)
  assert.equal(prompt.features!.messages.length, 1, "features come from the later context hook")
  assert.deepEqual(initial.samples[0].features, prompt.features!.global.map((value, index) =>
    value + prompt.features!.messages.reduce((total, message) => total + message[index], 0)))
  expectStatus(await h.status(id), { recent: 0, bad: 0 })
  h.ended(id, first)
  await drain()
  assert.deepEqual(f.stored.get(key), initial)
  assert.equal(h.comparisons.length, 1)

  await h.gate(id, "primary", { ...capture, laterContext: (draft) => {
    logicalContext(draft)
    draft.messages.push({ role: "assistant", content: "The total is 144 tokens." })
  } })
  await h.update({ enabled: false }); await h.enable()
  await h.gate(id, "primary", { ...capture, skip: true })
  assert.deepEqual(f.stored.get(key), initial, "a renewed retry permit cannot train")
  const second = await h.settle(id, "healthy", { tokens: {
    input: 70, output: 1_200, reasoning: 400, cache: { read: 150, write: 30 },
  } })
  const updated = f.stored.get(key) as TokenCalibration
  assert.deepEqual(updated.samples.map((sample) => sample.tokens), [160, 250])
  assert.deepEqual(updated.samples[0], initial.samples[0])
  assert.equal(updated.errors.length, 1)
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated")
  assert.equal(h.comparisons.at(-1)!.comparison.lostInput, 10)
  h.ended(id, second)
  await drain()
  await h.gate(id, "primary", { ...capture, skip: true })
  assert.deepEqual(f.stored.get(key), updated, "duplicate events and request reconciliation cannot train again")
  assert.equal(h.comparisons.length, 2)

  await h.gate(id, "primary", { ...capture, laterContext: logicalContext })
  const third = h.append(id, "cold", { tokens: {
    input: 130, output: 100, reasoning: 20, cache: { read: 40, write: 10 },
  } })
  // The next model.request can discover completed usage before its ended event.
  await h.gate(id, "primary", { ...capture, skip: true })
  const reconciled = f.stored.get(key) as TokenCalibration
  assert.deepEqual(reconciled.samples.map((sample) => sample.tokens), [160, 250, 180])
  assert.equal(reconciled.errors.length, 2)
  assert.equal(h.comparisons.length, 3)
  h.ended(id, third)
  await drain()
  assert.deepEqual(f.stored.get(key), reconciled, "a late ended event cannot retrain a request-reconciled call")
  assert.equal(h.comparisons.length, 3)
})

test("a partial-prefix comparison uses prior calibration before observing its own usage", async (t) => {
  const f = fixture(t), h = f.host("calibration-order"), id = h.session("root")
  await f.install(h); await h.enable()
  await h.gate(id, "primary", { laterContext: (draft) => {
    logicalContext(draft)
    draft.messages.push({ role: "assistant", content: "Previous analysis of every row. ".repeat(40) })
  } })
  await h.settle(id, "cold", { tokens: { input: 600, output: 80, reasoning: 20, cache: { read: 0, write: 0 } } })
  const capture = { laterContext: (draft: Draft) => {
    logicalContext(draft)
    draft.messages.push({ role: "assistant", content: "Compacted summary: all rows use the same schema." })
  } }
  await h.gate(id, "primary", capture)
  await h.settle(id, "healthy", { tokens: { input: 150, output: 40, reasoning: 0, cache: { read: 100, write: 0 } } })
  const comparison = h.comparisons.at(-1)!.comparison
  assert.equal(comparison.status, "input-shrank")
  assert.equal(comparison.basis, "retained-prefix")
  assert.equal(comparison.retainedMessages, 1)
  assert.equal(comparison.estimateReason, "uncalibrated")
  assert.equal(comparison.estimateSamples, 1, "the current call cannot validate its own comparison")
  assert.equal(comparison.validationSamples, 0)
  assert.equal(comparison.reusedRate, undefined)
  assert.equal(comparison.lostInput, undefined)
  const baseline = (f.stored.get(`model-guard-session/v2/${id}`) as { baseline: CacheSample }).baseline
  const calibration = f.stored.get(calibrationKey(f.ref, baseline.prompt!.profile!)) as TokenCalibration
  assert.deepEqual(calibration.samples.map((sample) => sample.tokens), [600, 250])
  assert.equal(calibration.errors.length, 1)
  expectStatus(await h.status(id), { recent: 0, bad: 0, blocked: false })
  await h.gate(id, "primary", capture)
  await h.settle(id, "healthy", { tokens: { input: 25, output: 40, reasoning: 0, cache: { read: 225, write: 0 } } })
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated", "the new baseline still supports full-prefix comparisons")
  expectStatus(await h.status(id), { recent: 1, bad: 0, blocked: false })
})

test("locations serialize calibration for the same arbitrary provider and model", async (t) => {
  const f = fixture(t), a = f.host("calibration-a"), b = f.host("calibration-b")
  const first = a.session("root"), second = b.session("root")
  await f.install(a); await f.install(b)
  await Promise.all([a.gate(first, "primary", { laterContext: logicalContext }), b.gate(second, "primary", { laterContext: logicalContext })])
  const messages = await Promise.all([
    a.settle(first, "cold", { tokens: { input: 160, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } }),
    b.settle(second, "healthy", { tokens: { input: 60, output: 50, reasoning: 0, cache: { read: 120, write: 30 } } }),
  ])
  const one = (f.stored.get(`model-guard-session/v2/${first}`) as { baseline: CacheSample }).baseline
  const two = (f.stored.get(`model-guard-session/v2/${second}`) as { baseline: CacheSample }).baseline
  assert.equal(one.prompt!.profile, two.prompt!.profile)
  const key = calibrationKey(f.ref, one.prompt!.profile!)
  const calibration = f.stored.get(key) as TokenCalibration
  assert.deepEqual(calibration.samples.map((sample) => sample.tokens).sort((x, y) => x - y), [160, 210])
  assert.equal(calibration.errors.length, 1, "both locations must append to the same calibration")
  a.ended(first, messages[0]); b.ended(second, messages[1])
  await drain()
  assert.deepEqual(f.stored.get(key), calibration)
})

test("actual HTTP routes, WebSocket frames and logical fallback keep calibration profiles separate", async (t) => {
  const f = fixture(t), h = f.host("route-profiles")
  await f.install(h)
  const profiles: string[] = []
  const routes = [
    { request: new Request("https://provider.invalid/v1/responses?key=api-key-marker"), tokens: 160 },
    { request: new Request("https://provider.invalid/v1/chat/completions?key=api-key-marker"), tokens: 170 },
    { transport: "ws" as const, frame: '{"type":"response.create","input":"frame-private-marker"}', tokens: 180 },
    { noTransport: true, tokens: 190 },
  ]
  for (const [index, route] of routes.entries()) {
    const id = h.session(`route-${index}`)
    await h.gate(id, "primary", { ...route, laterContext: logicalContext })
    await h.settle(id, "cold", { tokens: { input: route.tokens, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } })
    const baseline = (f.stored.get(`model-guard-session/v2/${id}`) as { baseline: CacheSample }).baseline
    profiles.push(baseline.prompt!.profile!)
    const calibration = f.stored.get(calibrationKey(f.ref, baseline.prompt!.profile!)) as TokenCalibration
    assert.deepEqual(calibration.samples.map((sample) => sample.tokens), [route.tokens])
  }
  assert.equal(new Set(profiles).size, 4, "the same model and logical text cannot combine distinct transport profiles")
  const id = h.session("responses-with-another-key")
  await h.gate(id, "primary", { request: new Request("https://provider.invalid/v1/responses?key=another-api-key-marker"), laterContext: logicalContext })
  await h.settle(id, "cold", { tokens: { input: 200, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } })
  const baseline = (f.stored.get(`model-guard-session/v2/${id}`) as { baseline: CacheSample }).baseline
  assert.equal(baseline.prompt!.profile, profiles[0], "query credentials do not split a route profile")
  assert.deepEqual((f.stored.get(calibrationKey(f.ref, profiles[0])) as TokenCalibration).samples.map((sample) => sample.tokens), [160, 200])
  assert.doesNotMatch(JSON.stringify([...f.stored]), /provider\.invalid|\/v1\/responses|chat\/completions|api-key-marker|frame-private-marker/)
})

test("opaque media, provider metadata and body overrides never train calibration", async (t) => {
  const f = fixture(t), h = f.host("opaque-calibration"), id = h.session("root")
  await f.install(h)
  await h.gate(id, "primary", { laterContext: logicalContext })
  await h.settle(id, "cold", { tokens: { input: 160, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } })
  const calibrations = () => [...f.stored].filter(([key]) => key.startsWith("token-calibration/"))
  const initial = structuredClone(calibrations())
  const opaqueContexts: ((draft: Draft) => void)[] = [
    (draft) => { draft.messages.push({ role: "user", content: [{ type: "media", mediaType: "image/png", data: "opaque-image-marker" }] }) },
    (draft) => { draft.messages.push({ role: "assistant", content: "Provider state", providerMetadata: { checkpoint: "opaque-checkpoint-marker" } }) },
    (draft) => { draft.options.bodyOverride = { input: "opaque-body-marker" } },
  ]
  for (const opaque of opaqueContexts) {
    await h.gate(id, "primary", { laterContext: (draft) => { logicalContext(draft); opaque(draft) } })
    const message = await h.settle(id, "cold", { tokens: { input: 800, output: 100, reasoning: 0, cache: { read: 100, write: 100 } } })
    h.ended(id, message)
    await drain()
    const prompt = (f.stored.get(`model-guard-session/v2/${id}`) as { baseline: CacheSample }).baseline.prompt!
    assert.ok(prompt.features!.globalOpaque || prompt.features!.messageOpaque.some(Boolean))
    assert.deepEqual(calibrations(), initial, "opaque usage must neither update an existing fit nor persist a new one")
  }
  await h.gate(id, "primary", { laterContext: logicalContext })
  await h.settle(id, "cold", { tokens: { input: 170, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } })
  assert.equal(calibrations().length, 1)
  assert.deepEqual((calibrations()[0][1] as TokenCalibration).samples.map((sample) => sample.tokens), [160, 170])
  assert.doesNotMatch(JSON.stringify([...f.stored]), /opaque-image-marker|opaque-checkpoint-marker|opaque-body-marker/)
})

test("captured baseline features and calibration survive plugin reload without storing prompt content", async (t) => {
  const f = fixture(t), h = f.host("baseline"), id = h.session("root")
  const installed = await f.install(h)
  await h.gate(id, "primary", { laterContext: logicalContext })
  const first = await h.settle(id, "cold", { tokens: { input: 120, output: 90, reasoning: 30, cache: { read: 0, write: 40 } } })
  const sessionKey = `model-guard-session/v2/${id}`
  const saved = f.stored.get(sessionKey) as { cursor: string; rootFirstConsumed: boolean; baseline: CacheSample }
  const prompt = structuredClone(saved.baseline.prompt!)
  assert.equal(saved.cursor, first.id)
  assert.equal(saved.rootFirstConsumed, true)
  assert.equal(prompt.features!.version, 1)
  assert.equal(prompt.features!.messages.length, prompt.messages.length)
  assert.ok(prompt.features!.global.some((value) => value > 0))
  assert.ok(prompt.features!.messages[0].some((value) => value > 0))
  const key = calibrationKey(f.ref, prompt.profile!)
  const initial = structuredClone(f.stored.get(key) as TokenCalibration)
  await installed.dispose()
  await drain()
  f.stored.set(sessionKey, JSON.parse(JSON.stringify(saved)))
  f.stored.set(key, JSON.parse(JSON.stringify(initial)))
  shared.sessions.delete(id)
  shared.calibrations!.clear()
  shared.calibrationLoaded!.clear()
  const reloaded = f.host("baseline-reloaded")
  reloaded.history.set(id, [...h.history.get(id)!])
  await f.install(reloaded)
  await reloaded.gate(id, "primary", { laterContext: (draft) => {
    logicalContext(draft)
    draft.messages.push({ role: "assistant", content: "The total is 144 tokens." })
  } })
  assert.deepEqual((f.stored.get(sessionKey) as { baseline: CacheSample }).baseline.prompt, prompt, "restoring the cursor cannot strip baseline features")
  await reloaded.settle(id, "healthy", { tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 150, write: 0 } } })
  assert.equal(reloaded.comparisons.at(-1)!.comparison.status, "estimated")
  assert.equal(reloaded.comparisons.at(-1)!.comparison.lostInput, 10)
  assert.equal(reloaded.comparisons.at(-1)!.comparison.previousMessageID, first.id)
  const calibration = f.stored.get(key) as TokenCalibration
  assert.deepEqual(calibration.samples[0], initial.samples[0], "the first post-reload observation extends the saved fit")
  assert.deepEqual(calibration.samples.map((sample) => sample.tokens), [160, 250])
  assert.equal(calibration.errors.length, 1)
  const stored = f.stored.get(sessionKey) as { baseline: CacheSample }
  assert.ok(stored.baseline.prompt!.messages.every((value) => /^[a-f0-9]{64}$/.test(value)))
  assert.equal(stored.baseline.prompt!.features!.messages.length, 2)
  assert.doesNotMatch(JSON.stringify([...f.stored]), /sensitive-prompt-marker|private-workspace|检查缓存|role|assistant|content/)
})

for (const keepProfile of [true, false]) test(`a digest-only baseline ${keepProfile ? "with a profile preserves" : "without a profile reestablishes"} full-prefix comparisons`, async (t) => {
  const f = fixture(t), h = f.host(`digest-migration-${keepProfile}`), id = h.session("root")
  const installed = await f.install(h)
  await h.enable()
  await h.gate(id, "primary", { laterContext: logicalContext })
  await h.settle(id, "cold", { tokens: { input: 160, output: 40, reasoning: 0, cache: { read: 0, write: 0 } } })
  const sessionKey = `model-guard-session/v2/${id}`
  const saved = structuredClone(f.stored.get(sessionKey)) as { cursor: string; cursorTime: number; rootFirstConsumed: boolean; baseline: CacheSample }
  delete saved.baseline.prompt!.features
  if (!keepProfile) delete saved.baseline.prompt!.profile
  await installed.dispose()
  await drain()
  f.stored.set(sessionKey, saved)
  shared.sessions.delete(id)
  const reloaded = f.host(`digest-reloaded-${keepProfile}`)
  reloaded.history.set(id, [...h.history.get(id)!])
  await f.install(reloaded)
  await reloaded.gate(id, "primary", { laterContext: logicalContext })
  assert.deepEqual(f.stored.get(sessionKey), saved, "migration preserves the baseline, cursor and consumed root exemption")
  await reloaded.settle(id, "healthy", { tokens: { input: 40, output: 40, reasoning: 0, cache: { read: 140, write: 0 } } })
  const first = reloaded.comparisons.at(-1)!.comparison
  assert.equal(first.status, keepProfile ? "estimated" : "context-changed")
  if (keepProfile) assert.equal(first.lostInput, 20)
  else assert.equal(first.estimateReason, "format-changed")
  assert.equal(first.previousMessageID, saved.cursor)
  assert.equal((f.stored.get(sessionKey) as { baseline: CacheSample }).baseline.prompt!.features!.version, 1)
  await reloaded.gate(id, "primary", { laterContext: logicalContext })
  await reloaded.settle(id, "healthy", { tokens: { input: 40, output: 40, reasoning: 0, cache: { read: 160, write: 0 } } })
  const next = reloaded.comparisons.at(-1)!.comparison
  assert.equal(next.status, "estimated")
  assert.equal(next.lostInput, 20)
  assert.equal(next.reusedRate, 160 / 180)
  expectStatus(await reloaded.status(id), { recent: keepProfile ? 2 : 1, bad: 0, blocked: false })
})

test("system prompt changes skip classification and establish a fresh comparison baseline", async (t) => {
  const f = fixture(t), h = f.host("instructions"), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  for (let index = 0; index < 2; index++) {
    await h.gate(id, "primary", { system: [{ type: "text", text: "changed instructions" }] })
    await h.settle(id)
    assert.equal(h.comparisons.at(-1)!.comparison.status, index ? "estimated" : "context-changed")
    expectStatus(await h.status(id), { recent: index, bad: index, blocked: false })
  }
})

for (const transport of ["http", "ws", "non-native"] as const) test(`${transport} captures changes from later context hooks before comparing inputs`, async (t) => {
  const f = fixture(t), h = f.host(`late-context-${transport}`), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  const options = { transport: transport === "ws" ? "ws" as const : "http" as const,
    noTransport: transport === "non-native", afterAdmission: transport !== "http" }
  for (let index = 0; index < 2; index++) {
    await h.gate(id, "primary", { ...options, laterContext: (draft) => { draft.system = [{ type: "text", text: "later plugin instructions" }] } })
    await h.settle(id)
    assert.equal(h.comparisons.at(-1)!.comparison.status, index ? "estimated" : "context-changed")
    expectStatus(await h.status(id), { recent: index, bad: index, blocked: false })
  }
  await h.gate(id, "primary", { ...options, laterContext: (draft) => {
    draft.system = [{ type: "text", text: "later plugin instructions" }]
    draft.messages[0] = { role: "assistant", content: "rewritten history" }
    draft.tools = { read: { description: "changed tool", input: { type: "object" } } }
  } })
  await h.settle(id)
  assert.equal(h.comparisons.at(-1)!.comparison.status, "context-changed")
  expectStatus(await h.status(id), { recent: 1, bad: 1, blocked: false })
})

test("a retry without new context retains its snapshot when guard settings invalidate the permit", async (t) => {
  const f = fixture(t), h = f.host("retry-config"), id = h.session("root")
  await f.install(h); await h.enable(); await h.prime(id)
  await h.gate(id)
  await h.update({ enabled: false }); await h.enable()
  await h.gate(id, "primary", { skip: true })
  await h.settle(id, "healthy")
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated")
  expectStatus(await h.status(id), { recent: 0, bad: 0 }) // renewed permit is a warmup
  await h.complete(id, "healthy")
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated")
  expectStatus(await h.status(id), { recent: 1, bad: 0 })
})

test("retry hooks at the same cursor neither duplicate waiters nor consume a second trial permit", async (t) => {
  const f = fixture(t), a = f.host("retry-a"), b = f.host("retry-b")
  const root = a.session("root"), followerID = b.session("root")
  f.goals.set(root, { status: "active" })
  await f.install(a); await f.install(b); await a.enable()
  await a.prime(root); await b.prime(followerID)
  await a.gate(root); await a.gate(root)
  await a.settle(root)
  expectStatus(await a.status(root), { recent: 1, bad: 1 })
  await a.complete(root)
  const original = watch(a.gate(root)), follower = watch(b.gate(followerID))
  await drain()
  const queuedRetry = watch(a.gate(root))
  await drain()
  assert.equal(queuedRetry.settled, false, "a retry joins the original pending admission")
  expectStatus(await a.status(root), { waiting: 2, probing: false })
  assert.equal(original.settled, false)
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(original.settled, true)
  assert.equal(queuedRetry.settled, true, "both hooks resume after their shared admission")
  assert.equal(follower.settled, false)
  await a.gate(root)
  expectStatus(await a.status(root), { phase: "trial", waiting: 1, probing: true, trialSamples: 0 })
  const response = await a.settle(root, "healthy")
  a.ended(root, response)
  await drain()
  assert.equal(follower.settled, false)
  expectStatus(await b.status(followerID), { phase: "trial", waiting: 1, probing: false, leader: root, trialSamples: 0, trialBad: 0 })
  await a.gate(root); await a.gate(root)
  const counted = await a.settle(root, "healthy")
  a.ended(root, counted)
  await drain()
  expectStatus(await b.status(followerID), { phase: "trial", waiting: 1, probing: false, leader: root, trialSamples: 1, trialBad: 0 })
})

test("a retry admitted before another session trips must wait for cooldown and receive a new warmup permit", async (t) => {
  const f = fixture(t), a = f.host("stale-retry-a"), b = f.host("stale-retry-b")
  const retryID = a.session("retry"), triggerID = b.session("trigger")
  await f.install(a); await f.install(b); await a.enable()
  await a.prime(retryID); await b.prime(triggerID)
  await a.gate(retryID)
  await b.complete(triggerID); await b.complete(triggerID)
  const deadline = Date.now() + minute
  expectStatus(await a.status(retryID), { phase: "cooldown", blocked: true, until: deadline, waiting: 0 })

  // This repeats the original cursor and execution. Its earlier permit belongs
  // to the generation before the trip and cannot authorize another dispatch.
  const retry = watch(a.gate(retryID, "primary", { skip: true }))
  await drain()
  assert.equal(retry.settled, false, "a stale permit must not bypass cooldown")
  expectStatus(await a.status(retryID), { phase: "cooldown", waiting: 1, trialSamples: 0, trialBad: 0 })
  t.mock.timers.tick(minute - 1)
  await drain()
  assert.equal(retry.settled, false)
  t.mock.timers.tick(1)
  await drain()
  assert.equal(retry.settled, true)
  expectStatus(await a.status(retryID), { phase: "trial", leader: retryID, probing: true, waiting: 0 })
  await a.settle(retryID, "cold")
  assert.equal(a.comparisons.at(-1)!.comparison.status, "estimated")
  expectStatus(await b.status(triggerID), { phase: "trial", leader: retryID, probing: false, trialSamples: 0, trialBad: 0, strikes: 1 })
  await a.complete(retryID, "healthy")
  expectStatus(await a.status(retryID), { trialSamples: 1, trialBad: 0, strikes: 1 })
})

test("child runs and resumed runs exempt their first result; event and request reconciliation count later results once", async (t) => {
  const f = fixture(t), h = f.host("child"), root = h.session("root"), child = h.session("child", root)
  h.append(child, "cold", { created: Date.now() - 2_000 })
  h.append(child, "cold", { created: Date.now() - 1_000 })
  await f.install(h); await h.enable()
  await h.gate(child)
  expectStatus(await h.status(child), { recent: 0, bad: 0 })
  await h.settle(child)
  expectStatus(await h.status(child), { recent: 0, bad: 0, blocked: false })
  await h.gate(child)
  const second = h.append(child)
  // No ended event: the next request must reconcile the completed response.
  await h.gate(child)
  assert.equal(h.comparisons.at(-1)!.comparison.status, "estimated", "request reconciliation must retain the completed call's dispatched snapshot")
  expectStatus(await h.status(child), { recent: 1, bad: 1, blocked: false })
  h.ended(child, second)
  h.emit({ type: "session.execution.succeeded", data: { sessionID: child } })
  await drain()
  t.mock.timers.tick(1_000)
  f.info.get(child)!.time.busy = Date.now()
  // Resumed execution can report its first settlement before its hook runs.
  await h.settle(child)
  expectStatus(await h.status(child), { recent: 1, bad: 1, blocked: false })
  await h.gate(child)
  await h.settle(child)
  expectStatus(await h.status(child), { recent: 1, bad: 1, blocked: false })
  assert.equal(h.comparisons.at(-1)!.comparison.status, "unknown", "an unobserved resumed request cannot supply the next baseline")
  await h.complete(child)
  expectStatus(await h.status(child), { recent: 2, bad: 2, blocked: true, phase: "cooldown" })
  const waiting = watch(h.gate(child))
  await drain()
  assert.equal(waiting.settled, false)
})

test("a child's first live ended event baselines old history and exempts exactly that response", async (t) => {
  const f = fixture(t), h = f.host("early-child"), root = h.session("root"), child = h.session("child", root)
  h.append(child, "cold", { created: Date.now() - 1_000 })
  await f.install(h); await h.enable()
  await h.settle(child)
  expectStatus(await h.status(child), { recent: 0, bad: 0 })
  await h.complete(child)
  expectStatus(await h.status(child), { recent: 0, bad: 0, blocked: false })
  assert.equal(h.comparisons.at(-1)!.comparison.status, "unknown")
  await h.complete(child)
  expectStatus(await h.status(child), { recent: 1, bad: 1, blocked: false })
  await h.complete(child)
  expectStatus(await h.status(child), { recent: 2, bad: 2, blocked: true })
})

test("subagent and task launch responses do not enter the model's bad-response window", async (t) => {
  const f = fixture(t), h = f.host("launch"), root = h.session("root")
  await f.install(h); await h.enable(); await h.prime(root)
  for (const launch of ["subagent", "task"]) {
    await h.gate(root)
    await h.settle(root, "cold", { launch })
    expectStatus(await h.status(root), { blocked: false })
    await h.complete(root)
  }
  expectStatus(await h.status(root), { recent: 2, bad: 2, blocked: true, phase: "cooldown" })
})

test("stale terminal events cannot release a newer execution's waiting request or trial flight", async (t) => {
  const f = fixture(t), a = f.host("stale-a"), b = f.host("stale-b")
  const root = a.session("root"), followerID = b.session("root")
  f.goals.set(root, { status: "active" })
  await f.install(a); await f.install(b); await a.enable()
  await a.prime(root); await b.prime(followerID)
  await a.complete(root); await a.complete(root)
  const deadline = (await a.status(root)).until
  t.mock.timers.tick(200)
  f.info.get(root)!.time.busy = Date.now()
  const staleCreated = Date.now() - 50
  const current = watch(a.gate(root)), follower = watch(b.gate(followerID))
  await drain()
  const terminalTypes = ["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"]
  for (const type of terminalTypes) {
    a.emit({ type, created: staleCreated, data: { sessionID: root } })
    await drain()
    assert.equal(current.settled, false, `${type} must not release the newer execution's wait`)
    assert.equal(follower.settled, false)
    expectStatus(await a.status(root), { phase: "cooldown", blocked: true, waiting: 2, until: deadline })
  }
  t.mock.timers.tick(deadline - Date.now())
  await drain()
  assert.equal(current.settled, true)
  for (const type of terminalTypes) {
    a.emit({ type, created: staleCreated, data: { sessionID: root } })
    await drain()
    assert.equal(follower.settled, false, `${type} must not hand off the newer execution's trial flight`)
    expectStatus(await b.status(followerID), {
      phase: "trial", blocked: true, probing: true, leader: root, waiting: 1, trialSamples: 0, trialBad: 0,
    })
  }
  await a.settle(root, "healthy")
  assert.equal(follower.settled, false)
  expectStatus(await b.status(followerID), { phase: "trial", probing: false, leader: root, trialSamples: 0, trialBad: 0 })
  await a.complete(root, "healthy")
  expectStatus(await b.status(followerID), { phase: "trial", probing: false, leader: root, trialSamples: 1, trialBad: 0 })
})

test("empty replacement context and a session reload do not renew a root's first-result exemption", async (t) => {
  const f = fixture(t), h = f.host("compaction"), root = h.session("root")
  const guard = await f.install(h)
  await h.enable(); await h.prime(root); await h.complete(root)
  expectStatus(await h.status(root), { recent: 1, bad: 1, blocked: false })
  const sessionKey = `model-guard-session/v2/${root}`
  assert.equal((f.stored.get(sessionKey) as { rootFirstConsumed?: boolean }).rootFirstConsumed, true)

  // The SDK exposes only replacement context, without the prior assistants or
  // a compaction marker. There are no pending calls or model timers to release.
  h.history.set(root, [])
  await guard.dispose()
  await drain()
  await Promise.all([...shared.models.values()].map(async (entry) => (await entry).saving))
  // Evict the disposed session so the new installation must restore its saved
  // first-result flag, while retaining the shared model's one bad observation.
  shared.sessions.delete(root)
  const reloaded = f.host("compaction-reloaded")
  reloaded.history.set(root, [])
  await f.install(reloaded)
  t.mock.timers.tick(1_000)
  await reloaded.gate(root)
  reloaded.append(root)
  // The saved baseline identifies the context replacement without renewing
  // the root exemption; only the following observed comparison can count.
  await reloaded.gate(root)
  expectStatus(await reloaded.status(root), { recent: 1, bad: 1, blocked: false })
  assert.equal(reloaded.comparisons.at(-1)!.comparison.status, "context-changed")
  reloaded.append(root)
  // Exercise request-context reconciliation rather than an ended event.
  const waiting = watch(reloaded.gate(root))
  await drain()
  assert.equal(waiting.settled, false, "the second costly cold result must hold the next request")
  expectStatus(await reloaded.status(root), {
    recent: 2, bad: 2, blocked: true, phase: "cooldown", waiting: 1, until: Date.now() + minute,
  })
  assert.equal((f.stored.get(sessionKey) as { rootFirstConsumed?: boolean }).rootFirstConsumed, true)
})

test("active goal roots outrank normal roots, which outrank subagents even when the child has a goal", async (t) => {
  const f = fixture(t), h = f.host("priority")
  const root = h.session("root"), goal = h.session("goal"), child = h.session("child", root)
  f.goals.set(root, { status: "completed" })
  f.goals.set(goal, { status: "active" })
  f.goals.set(child, { status: "active" })
  await f.install(h); await h.enable()
  for (const id of [root, goal, child]) await h.prime(id)
  await h.complete(root); await h.complete(root)
  const subagent = watch(h.gate(child)), ordinary = watch(h.gate(root)), active = watch(h.gate(goal))
  await drain()
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(active.settled, true)
  assert.equal(ordinary.settled, false)
  assert.equal(subagent.settled, false)
  expectStatus(await h.status(root), { leader: goal, trialSamples: 0 })
  assert.ok(h.goalReads.includes(goal), "goal priority comes from the goal RPC")

  h.emit({ type: "session.execution.failed", data: { sessionID: goal } })
  await drain()
  assert.equal(ordinary.settled, true)
  assert.equal(subagent.settled, false)
  expectStatus(await h.status(root), { leader: root, phase: "trial", trialSamples: 0, strikes: 1 })
  h.emit({ type: "session.execution.interrupted", data: { sessionID: root } })
  await drain()
  assert.equal(subagent.settled, true)
  expectStatus(await h.status(child), { leader: child, phase: "trial", trialSamples: 0, strikes: 1 })
})

test("equally ranked roots use a random tie break rather than arrival order", async (t) => {
  const f = fixture(t), h = f.host("tie"), first = h.session("first"), second = h.session("second")
  t.mock.method(Math, "random", () => 0.999)
  await f.install(h); await h.enable()
  await h.prime(first); await h.prime(second)
  await h.complete(first); await h.complete(first)
  const earlier = watch(h.gate(first)), later = watch(h.gate(second))
  await drain()
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(earlier.settled, false)
  assert.equal(later.settled, true)
  expectStatus(await h.status(first), { leader: second, phase: "trial", waiting: 1 })
})

for (const scenario of [
  { samples: 3, bad: 0, terminal: "succeeded", recover: true },
  { samples: 4, bad: 1, terminal: "succeeded", recover: true },
  { samples: 2, bad: 0, terminal: "succeeded", recover: false },
  { samples: 3, bad: 1, terminal: "succeeded", recover: false },
  { samples: 3, bad: 0, terminal: "interrupted", recover: false },
  { samples: 4, bad: 1, terminal: "failed", recover: false },
] as const) {
  test(`${scenario.terminal} after ${scenario.samples}/${scenario.bad} trial results ${scenario.recover ? "recovers" : "hands off without recovery"}`, async (t) => {
    const f = fixture(t), a = f.host("completion-a"), b = f.host("completion-b")
    const root = a.session("leader"), followerID = b.session("follower")
    f.goals.set(root, { status: "active" })
    await f.install(a); await f.install(b); await a.enable()
    await a.prime(root); await b.prime(followerID)
    await a.complete(root); await a.complete(root)
    const leader = watch(a.gate(root)), follower = watch(b.gate(followerID))
    await drain()
    const deadline = (await a.status(root)).until
    t.mock.timers.tick(deadline - Date.now())
    await drain()
    assert.equal(leader.settled, true)
    await a.settle(root, "cold")
    for (let index = 0; index < scenario.samples; index++) {
      await a.complete(root, index < scenario.bad ? "cold" : "healthy")
    }
    expectStatus(await a.status(root), { phase: "trial", leader: root, trialSamples: scenario.samples, trialBad: scenario.bad })
    assert.equal(follower.settled, false)
    a.emit({ type: `session.execution.${scenario.terminal}`, data: { sessionID: root } })
    await drain()
    assert.equal(follower.settled, true, "completion or stop hands off without another cooldown")
    if (scenario.recover) {
      expectStatus(await b.status(followerID), { phase: "closed", blocked: false, strikes: 0, until: 0, trialSamples: 0, trialBad: 0 })
      await b.settle(followerID, "cold")
      expectStatus(await b.status(followerID), { recent: 0, bad: 0 })
    } else {
      expectStatus(await b.status(followerID), { phase: "trial", blocked: true, leader: followerID, strikes: 1, until: deadline, trialSamples: 0, trialBad: 0 })
      await b.settle(followerID, "cold")
      expectStatus(await b.status(followerID), { trialSamples: 0, trialBad: 0, strikes: 1 })
      await b.complete(followerID, "healthy")
      expectStatus(await b.status(followerID), { trialSamples: 1, trialBad: 0, strikes: 1 })
    }
  })
}

test("highDelayStep doubles each configured cooldown step including the maximum", async (t) => {
  const f = fixture(t), h = f.host("high-delay"), root = h.session("root")
  await f.install(h); await h.enable({ minMinutes: 2, maxMinutes: 5, highDelayStep: true })
  await h.prime(root); await h.complete(root); await h.complete(root)
  expectStatus(await h.status(root), { strikes: 1, until: Date.now() + 4 * minute })
  for (const [delay, nextDelay] of [[4, 6], [6, 8], [8, 10], [10, 10]] as const) {
    const waiting = watch(h.gate(root))
    await drain()
    t.mock.timers.tick(delay * minute)
    await drain()
    assert.equal(waiting.settled, true)
    await h.settle(root, "cold")
    expectStatus(await h.status(root), { trialSamples: 0, trialBad: 0 })
    await h.complete(root); await h.complete(root)
    expectStatus(await h.status(root), { phase: "cooldown", until: Date.now() + nextDelay * minute, highDelayStep: true })
  }
  expectStatus(f.saved(), { strikes: 5, highDelayStep: true, minMinutes: 2, maxMinutes: 5 })
})

test("natural completion accounts for a final step queued immediately before its terminal event", async (t) => {
  const f = fixture(t), h = f.host("completion-order"), root = h.session("leader"), followerID = h.session("follower")
  f.goals.set(root, { status: "active" })
  await f.install(h); await h.enable()
  await h.prime(root); await h.prime(followerID)
  await h.complete(root); await h.complete(root)
  const leader = watch(h.gate(root)), follower = watch(h.gate(followerID))
  await drain()
  t.mock.timers.tick(minute)
  await drain()
  assert.equal(leader.settled, true)
  await h.settle(root, "cold")
  await h.complete(root, "healthy"); await h.complete(root, "healthy")
  expectStatus(await h.status(root), { trialSamples: 2, trialBad: 0, blocked: true })
  await h.gate(root)
  const final = h.append(root, "healthy")
  h.ended(root, final)
  h.emit({ type: "session.execution.succeeded", data: { sessionID: root } })
  await drain()
  assert.equal(follower.settled, true)
  expectStatus(await h.status(followerID), { phase: "closed", blocked: false, strikes: 0, trialSamples: 0 })
})

test("thread RPC persists a session preference, preserves other metadata, and inherits through every descendant", async (t) => {
  const f = fixture(t), a = f.host("thread-a"), b = f.host("thread-b")
  const root = a.session("root"), child = b.session("child", root), grandchild = b.session("grandchild", child), other = a.session("other")
  f.info.get(root)!.metadata.custom = { retained: true }
  await f.install(a); await f.install(b)
  assert.deepEqual(await b.thread(child), { sessionID: child, unrestricted: false, inherited: false })
  assert.deepEqual(await a.thread(root, true), { sessionID: root, unrestricted: true, inherited: false })
  assert.deepEqual(await b.thread(grandchild), { sessionID: grandchild, unrestricted: true, inherited: true })
  assert.deepEqual(await b.thread(child, false), { sessionID: child, unrestricted: true, inherited: true })
  assert.deepEqual(await a.thread(other), { sessionID: other, unrestricted: false, inherited: false })
  assert.deepEqual(f.info.get(root)!.metadata.custom, { retained: true })
  assert.equal((f.info.get(root)!.metadata["request-metrics"] as { hundredths: number; cacheGuardUnrestricted: boolean }).hundredths, 10)
  assert.equal((f.info.get(root)!.metadata["request-metrics"] as { cacheGuardUnrestricted: boolean }).cacheGuardUnrestricted, true)
  await a.thread(root, false)
  assert.deepEqual(await b.thread(grandchild), { sessionID: grandchild, unrestricted: false, inherited: false })
  await b.thread(child, true)
  assert.deepEqual(await b.thread(grandchild), { sessionID: grandchild, unrestricted: true, inherited: true })
  assert.deepEqual(await a.thread(root), { sessionID: root, unrestricted: false, inherited: false })
})

test("a child with copied parent exemption metadata becomes restricted when the parent's exemption is disabled", async (t) => {
  const f = fixture(t), a = f.host("copied-owner-a"), b = f.host("copied-owner-b")
  const root = a.session("root")
  await f.install(a); await f.install(b); await a.enable()
  await a.thread(root, true)
  const child = b.session("child", root)
  f.info.get(child)!.metadata = structuredClone(f.info.get(root)!.metadata)
  assert.equal((f.info.get(child)!.metadata["request-metrics"] as { cacheGuardUnrestrictedOwner: string }).cacheGuardUnrestrictedOwner, root)
  assert.deepEqual(await b.thread(child), { sessionID: child, unrestricted: true, inherited: true })
  await a.prime(root); await b.prime(child)

  await a.thread(root, false)
  assert.deepEqual(await b.thread(child), { sessionID: child, unrestricted: false, inherited: false })
  // The copied true flag remains in the child metadata; only its owner and the
  // live ancestor preference determine whether it grants an exemption.
  assert.equal((f.info.get(child)!.metadata["request-metrics"] as { cacheGuardUnrestricted: boolean }).cacheGuardUnrestricted, true)
  await a.complete(root); await a.complete(root)
  const waiting = watch(b.gate(child))
  await drain()
  assert.equal(waiting.settled, false, "the copied flag must not bypass the parent's restored restriction")
  expectStatus(await b.status(child), { phase: "cooldown", blocked: true, waiting: 1 })
})

test("unrestricting an ancestor releases queued descendants during cooldown and one free leader alone counts recovery", async (t) => {
  const f = fixture(t), a = f.host("free-a"), b = f.host("free-b")
  const root = a.session("root"), child = b.session("child", root), other = b.session("other")
  f.goals.set(other, { status: "active" })
  await f.install(a); await f.install(b); await a.enable()
  for (const [h, id] of [[a, root], [b, child], [b, other]] as const) await h.prime(id)
  await a.complete(root); await a.complete(root)
  const ordinary = watch(b.gate(other)), descendant = watch(b.gate(child))
  await drain()
  assert.equal(ordinary.settled, false)
  assert.equal(descendant.settled, false)
  const started = Date.now()
  await a.thread(root, true)
  await drain()
  assert.equal(Date.now(), started, "the preference upgrade must not wait out cooldown")
  assert.equal(descendant.settled, true)
  assert.equal(ordinary.settled, false)
  expectStatus(await b.status(other), { phase: "trial", leader: child, strikes: 1, trialSamples: 0 })
  await b.settle(child, "cold")
  expectStatus(await b.status(child), { trialSamples: 0, trialBad: 0 })

  // The root is also unrestricted. Its responses can run freely, but they must
  // not contribute to the child's already elected five-response trial.
  await a.complete(root, "cold")
  expectStatus(await b.status(child), { leader: child, trialSamples: 0, trialBad: 0, strikes: 1 })
  for (let index = 0; index < 5; index++) {
    await b.complete(child, index === 1 ? "cold" : "healthy")
    if (index < 4) {
      assert.equal(ordinary.settled, false)
      expectStatus(await b.status(child), { leader: child, trialSamples: index + 1, trialBad: index >= 1 ? 1 : 0 })
      await a.complete(root, "cold")
    }
  }
  assert.equal(ordinary.settled, true)
  expectStatus(await b.status(other), { phase: "closed", blocked: false, strikes: 0, trialSamples: 0, trialBad: 0 })
  await b.settle(other, "cold")
  expectStatus(await b.status(other), { recent: 0, bad: 0 })
})
