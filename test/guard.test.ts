import assert from "node:assert/strict"
import test from "node:test"
import { guardResult, initialGuard } from "../src/guard-policy.ts"
import type { Usage } from "../src/metrics.ts"

const cold: Usage = { input: 100000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
const warm: Usage = { input: 40000, output: 100, reasoning: 0, cache: { read: 60000, write: 0 } }

test("cold expensive calls escalate the NEXT call from one to five minutes and cap there", () => {
  let state = initialGuard()
  for (let i = 1; i <= 7; i++) {
    state = guardResult(state, { id: String(i), tokens: cold }, 10)
    assert.equal(state.pendingMinutes, Math.min(i, 5))
    assert.equal(state.strikes, Math.min(i, 5))
  }
  assert.equal(guardResult(state, { id: "7", tokens: cold }, 10), state)
})

test("60 percent recovers immediately; a later cold run restarts at one minute", () => {
  const bad = guardResult(initialGuard(), { id: "1", tokens: cold }, 10)
  const recovered = guardResult(bad, { id: "2", tokens: warm }, 10)
  assert.equal(recovered.strikes, 0)
  assert.equal(recovered.pendingMinutes, 0)
  assert.equal(guardResult(recovered, { id: "3", tokens: cold }, 10).pendingMinutes, 1)
  assert.equal(guardResult(bad, { id: "launch-warm", tokens: warm, exemption: "subagent" }, 10).strikes, 0)
})

test("exactly one cent is excluded, and a cheap low-cache call preserves the accumulated count", () => {
  const bad = guardResult(initialGuard(), { id: "1", tokens: cold }, 10)
  const exactCent = { ...cold, input: 50000, output: 0 }
  const cheap = guardResult(bad, { id: "2", tokens: exactCent }, 10)
  assert.equal(cheap.pendingMinutes, 0)
  assert.equal(cheap.strikes, 1)
  assert.equal(guardResult(cheap, { id: "3", tokens: cold }, 10).pendingMinutes, 2)
  assert.equal(guardResult(initialGuard(), { id: "4", tokens: { ...exactCent, input: 50001 } }, 10).pendingMinutes, 1)
})

test("session and subagent first calls are exempt; unknown usage is not treated as zero-cache spend", () => {
  for (const exemption of ["first", "subagent"] as const) {
    const state = guardResult(initialGuard(), { id: "1", tokens: cold, exemption }, 10)
    assert.equal(state.strikes, 0)
    assert.equal(state.pendingMinutes, 0)
  }
  assert.equal(guardResult(initialGuard(), { id: "missing" }, 10).pendingMinutes, 0)
  assert.equal(guardResult(initialGuard(), { id: "free", tokens: cold }, 0).pendingMinutes, 0)
})
