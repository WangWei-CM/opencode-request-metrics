import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { installGuard } from "../src/guard.ts"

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
type Event = { type: string; created?: number; data: { sessionID: string; assistantMessageID?: string; reason?: string } }
type Hook = (event: { sessionID: string; kind: string; model: { providerID: string; id: string } }) => Promise<void>
type Methods = {
  get: (input: { sessionID: string } & Partial<Ref>) => Promise<Status>
  update: (input: Ref & Partial<Config>) => Promise<Status>
  thread: (input: { sessionID: string; unrestricted?: boolean }) => Promise<{ sessionID: string; unrestricted: boolean; inherited: boolean }>
}
type Shared = {
  models: Map<string, Promise<{ guard: { configure: (patch: Partial<Config>) => unknown }; saving: Promise<unknown> }>>
  sessions: Map<string, unknown>; queues: Map<string, Promise<unknown>>; listeners: Map<symbol, unknown>; epochs?: Map<string, number>
}
const shared = (globalThis as typeof globalThis & { [key: symbol]: Shared })[Symbol.for("request-metrics.model-guard.v3")]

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
  })

  function host(location: string, chosen: Ref = ref) {
    const history = new Map<string, Message[]>()
    const updates: Status[] = []
    const events: Event[] = []
    const goalReads: string[] = []
    let next: ((value: IteratorResult<Event>) => void) | undefined
    let hook: Hook | undefined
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
    }, { register: async (_contract: unknown, registered: Methods) => {
      methods = registered
      return { events: { emit: async (name: string, status: Status) => {
        assert.equal(name, "updated")
        updates.push(structuredClone(status))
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
          assert.equal(name, "model.request")
          hook = callback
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
    const gate = (sessionID: string, kind = "primary") => {
      assert.equal(hookDisposed, false)
      assert.ok(hook)
      const promise = hook({ sessionID, kind, model: { providerID: chosen.providerID, id: chosen.modelID } })
      requests.push(promise)
      return promise
    }
    const append = (sessionID: string, quality: "cold" | "healthy" | "cheap" = "cold", options: { created?: number; launch?: string } = {}) => {
      const message: Message = {
        id: `${prefix}-message-${++messageSequence}`, type: "assistant",
        model: { providerID: chosen.providerID, id: chosen.modelID },
        time: { created: options.created ?? Date.now() + messageSequence }, finish: "tool-calls",
        content: options.launch ? [{ type: "tool", name: options.launch }] : [],
        tokens: { input: quality === "cheap" ? 1 : 100_000, output: 100, reasoning: 0,
          cache: { read: quality === "healthy" ? 900_000 : 0, write: 0 } },
      }
      history.get(sessionID)!.push(message)
      return message
    }
    const ended = (sessionID: string, message: Message) => emit({ type: "session.step.ended", data: { sessionID, assistantMessageID: message.id } })
    const settle = async (sessionID: string, quality: "cold" | "healthy" | "cheap" = "cold", options: { created?: number; launch?: string } = {}) => {
      const message = append(sessionID, quality, options)
      ended(sessionID, message)
      await drain()
      return message
    }
    const prime = async (sessionID: string) => { await gate(sessionID); await settle(sessionID) }
    const complete = async (sessionID: string, quality: "cold" | "healthy" | "cheap" = "cold") => { await gate(sessionID); return settle(sessionID, quality) }
    return {
      ctx, history, updates, goalReads, session, gate, append, ended, settle, prime, complete, emit,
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
    enabled: true, minMinutes: 3, maxMinutes: 7, highDelayStep: true, blocked: false, history: [true, false],
  })
  await f.install(h)
  expectStatus(await h.status(id), { ...f.ref, available: true, enabled: true, minMinutes: 3, maxMinutes: 7, highDelayStep: true, recent: 2, bad: 1 })
  const selected = { providerID: `${f.ref.providerID}-selected`, modelID: `${f.ref.modelID}-selected` }
  f.info.get(id)!.model = { providerID: selected.providerID, id: selected.modelID }
  expectStatus(await h.status(id), { ...selected, enabled: false, recent: 0 })
  expectStatus(await h.status(id, f.ref), { ...f.ref, enabled: true, minMinutes: 3, maxMinutes: 7, recent: 2 })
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
  const retry = watch(a.gate(retryID))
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
