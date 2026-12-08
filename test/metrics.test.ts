import assert from "node:assert/strict"
import test from "node:test"
import { cost, dollars, metric, performanceColor, requests, stepMultiplier, type Message } from "../src/metrics.ts"

const sample: Message = {
  id: "request-1", type: "assistant", model: { id: "model", providerID: "provider" },
  time: { created: 1000, firstToken: 2000, streamed: 4000, completed: 20000 },
  tokens: { input: 100, output: 200, reasoning: 50, cache: { read: 800, write: 100 } },
}

test("gradients reach the requested yellow and red thresholds", () => {
  for (const [kind, yellow, red] of [["ttft", 10, 20], ["duration", 30, 50], ["tps", 30, 15], ["hitRate", 0.9, 0.8]] as const) {
    assert.equal(performanceColor(kind, yellow), "var(--rm-warning)")
    assert.equal(performanceColor(kind, red), "var(--rm-bad)")
    assert.match(performanceColor(kind, (yellow + red) / 2), /var\(--rm-warning\), var\(--rm-bad\) 50%/)
    assert.equal(performanceColor(kind, undefined), "var(--rm-muted)")
  }
  assert.equal(performanceColor("tps", 100), "var(--rm-good)")
  assert.equal(performanceColor("hitRate", 0), "var(--rm-bad)")
})

test("normalizes cached input and excludes tool time and TTFT from output TPS", () => {
  const result = metric(sample)
  assert.equal(result.input, 1000)
  assert.equal(result.uncached, 100)
  assert.equal(result.uncached, result.input! - result.cacheRead! - result.cacheWrite!)
  assert.equal(result.hitRate, 0.8)
  assert.equal(result.tps, 100)
  assert.equal(result.ttft, 1)
  assert.equal(result.reasoning, 50)
  assert.equal(result.duration, 3)
})

test("matches the supplied invoice example and rounds to six decimal places", () => {
  const value = metric({ ...sample, tokens: { input: 173782, output: 93, reasoning: 0, cache: { read: 0, write: 0 } } })
  assert.equal(dollars(cost(value, 8)), "$0.027880")
  assert.equal(dollars(cost(value, 10)), "$0.034849")
})

test("cache reads receive the discounted rate and changing a multiplier recalculates old usage", () => {
  const value = metric(sample)
  assert.equal(cost(value, 10), (200 * 2 + 800 * 0.1 + 200 * 10) / 1_000_000 * 0.1)
  assert.equal(cost(value, 20), cost(value, 10)! * 2)
  assert.equal(cost(value, 0), 0)
  assert.equal(cost(metric({ ...sample, tokens: undefined }), 10), undefined)
})

test("multiplier buttons use exact 0.01 increments and stop at zero", () => {
  let value = 10
  for (let index = 0; index < 100; index++) value = stepMultiplier(value, 1)
  assert.equal(value, 110)
  for (let index = 0; index < 120; index++) value = stepMultiplier(value, -1)
  assert.equal(value, 0)
})

test("missing usage and timestamps stay unavailable, including zero-duration streams", () => {
  const pending = metric({ ...sample, tokens: undefined, time: { created: 1000 } })
  assert.equal(pending.input, undefined)
  assert.equal(pending.hitRate, undefined)
  assert.equal(pending.tps, undefined)
  assert.equal(pending.state, "running")
  assert.equal(metric({ ...sample, time: { created: 1000, firstToken: 2000, streamed: 2000 } }).tps, undefined)
  assert.equal(metric({ ...sample, time: { created: 1000, completed: 20000 } }).tps, undefined)
})

test("zero cache is a valid zero hit rate; zero total has no percentage", () => {
  assert.equal(metric({ ...sample, tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }).hitRate, 0)
  assert.equal(metric({ ...sample, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }).hitRate, undefined)
})

test("each assistant step stays separate, ordered newest first, and respects undo", () => {
  const messages = [sample, { ...sample, id: "user-2", type: "user", time: { created: 21000 } },
    { ...sample, id: "request-2", time: { created: 22000 } }]
  assert.deepEqual(requests(messages).map((value) => value.id), ["request-2", "request-1"])
  assert.deepEqual(requests(messages, "user-2").map((value) => value.id), ["request-1"])
})

test("retain file ownership to align merged patch results with their original model request", () => {
  const result = metric({ ...sample, content: [
    { type: "tool", id: "patch-one", state: { metadata: { files: [
      { file: "C:/project/src/first.ts", patch: "+changed", additions: 1, deletions: 0, status: "modified" },
      { file: "C:/project/src/unchanged.ts", patch: "", additions: 0, deletions: 0, status: "modified" },
    ] } } },
    { type: "tool", id: "edit-two", name: "edit", state: { input: { path: "C:/project/src/second.ts" } } },
  ] })
  assert.deepEqual(result.toolFiles, { "patch-one": ["C:/project/src/first.ts"], "edit-two": ["C:/project/src/second.ts"] })
})
