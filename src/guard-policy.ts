import { cost, metric, prices, type Usage } from "./metrics.ts"
import type { CacheComparison } from "./cache-reuse.ts"

export type GuardReason = "disabled" | "ready" | "first" | "subagent" | "healthy" | "low-cache" | "cheap" | "unknown"
export interface GuardState {
  strikes: number
  pendingMinutes: number
  lastMessageID?: string
  hitRate?: number
  cost?: number
  reason: GuardReason
}
export const initialGuard = (): GuardState => ({ strikes: 0, pendingMinutes: 0, reason: "ready" })

/** Evaluate a settled model call once; a cheap cold call does not erase the previous streak. */
export function guardResult(previous: GuardState, input: {
  id: string
  tokens?: Usage
  exemption?: "first" | "subagent"
  cacheComparison?: CacheComparison
}, hundredths: number): GuardState {
  if (previous.lastMessageID === input.id) return previous
  const value = metric({ id: input.id, type: "assistant", time: { created: 0 }, tokens: input.tokens })
  const amount = cost(value, hundredths)
  const hitRate = input.cacheComparison ? input.cacheComparison.status === "estimated" ? input.cacheComparison.reusedRate : undefined : value.hitRate
  const next = { ...previous, pendingMinutes: 0, lastMessageID: input.id, hitRate, cost: amount }
  if (hitRate !== undefined && hitRate >= 0.6) return { ...next, strikes: 0, reason: "healthy" }
  if (input.exemption) return { ...next, reason: input.exemption }
  if (hitRate === undefined || !Number.isFinite(hitRate) || amount === undefined || !input.tokens) return { ...next, reason: "unknown" }
  const usage = input.tokens
  // Integer price units avoid treating exactly $0.01 as $0.010000000000000002.
  const priceUnits = (usage.input + usage.cache.write) * (prices.input * 10)
    + usage.cache.read * (prices.cacheRead * 10) + usage.output * (prices.output * 10)
  if (priceUnits * hundredths <= 10_000_000) return { ...next, reason: "cheap" }
  const strikes = Math.min(5, previous.strikes + 1)
  return { ...next, strikes, pendingMinutes: strikes, reason: "low-cache" }
}
