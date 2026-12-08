import { channelID } from "./channel.ts"

export interface LogRequest {
  responseID: string
  provider: string
  model: string
  created: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
}

export interface ChannelLog {
  requestID: string
  channel: string
  model: string
  created: number
  input: number
  output: number
  cacheRead: number
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Keep only the fields needed for correlation; discard account names, IPs and raw log bodies. */
export function tokenLogs(value: unknown): ChannelLog[] {
  const envelope = record(value)
  if (envelope.success === false || !Array.isArray(envelope.data)) return []
  return envelope.data.flatMap((item) => {
    const entry = record(item)
    if (entry.type !== 2 || entry.is_health_probe === true) return []
    let other = entry.other
    if (typeof other === "string") { try { other = JSON.parse(other) } catch { return [] } }
    const cacheRead = record(other).cache_tokens
    const channel = channelID(entry.channel)
    const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    if (channel === undefined || typeof entry.request_id !== "string" || !entry.request_id
      || typeof entry.model_name !== "string" || !integer(entry.created_at)
      || !integer(entry.prompt_tokens) || !integer(entry.completion_tokens) || !integer(cacheRead)) return []
    return [{ requestID: entry.request_id, channel, model: entry.model_name, created: entry.created_at * 1000,
      input: entry.prompt_tokens, output: entry.completion_tokens, cacheRead }]
  })
}

/** Exact model/usage fingerprint plus a bounded clock window; require uniqueness on both sides. */
export function matchTokenLogs(requests: readonly LogRequest[], logs: readonly ChannelLog[]): Record<string, string> {
  const byID = new Map<string, ChannelLog>()
  const conflicts = new Set<string>()
  for (const entry of logs) {
    const old = byID.get(entry.requestID)
    if (old && (old.channel !== entry.channel || old.model !== entry.model || old.created !== entry.created
      || old.input !== entry.input || old.output !== entry.output || old.cacheRead !== entry.cacheRead)) conflicts.add(entry.requestID)
    byID.set(entry.requestID, entry)
  }
  const unique = [...byID.values()].filter((entry) => !conflicts.has(entry.requestID))
  const candidates = requests.map((request) => unique.filter((entry) => entry.model === request.model
    && entry.input === request.input && entry.output === request.output + request.reasoning
    && entry.cacheRead === request.cacheRead && Math.abs(entry.created - request.created) <= 10 * 60_000))
  const owners = new Map<string, number>()
  for (const entries of candidates) for (const entry of entries) owners.set(entry.requestID, (owners.get(entry.requestID) ?? 0) + 1)
  return Object.fromEntries(requests.flatMap((request, index) => {
    const entries = candidates[index]
    return entries.length === 1 && owners.get(entries[0].requestID) === 1 ? [[request.responseID, entries[0].channel]] : []
  }))
}

/** A short shared cache avoids one account-log request per card or pane. Credentials stay server-side. */
export function tokenLogReader(fetcher: typeof fetch = fetch) {
  const cache = new Map<string, { until: number; key: string; task: Promise<ChannelLog[]> }>()
  return async (settings: unknown): Promise<ChannelLog[]> => {
    const options = record(settings)
    if (typeof options.baseURL !== "string" || typeof options.apiKey !== "string" || !options.apiKey) return []
    let base: URL
    try { base = new URL(options.baseURL) } catch { return [] }
    // This adapter is specific to the TokenBits API confirmed by the user.
    if (base.protocol !== "https:" || base.hostname !== "api.tokenbits.net" || base.username || base.password) return []
    const key = options.apiKey
    const cached = cache.get(base.origin)
    if (cached && cached.key === key && cached.until > Date.now()) return cached.task
    const task = (async () => {
      const response = await fetcher(new URL("/api/log/token", base.origin), {
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) throw new Error("TokenBits usage log unavailable")
      const body: unknown = await response.json()
      if (record(body).success === false) throw new Error("TokenBits usage log unavailable")
      return tokenLogs(body)
    })()
    cache.set(base.origin, { until: Date.now() + 3000, key, task })
    try { return await task } catch { if (cache.get(base.origin)?.task === task) cache.delete(base.origin); return [] }
  }
}
