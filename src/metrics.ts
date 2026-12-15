import { channelFrom } from "./channel.ts"
import type { CacheComparison } from "./cache-reuse.ts"

export interface Usage {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export interface Message {
  id: string
  type: string
  time: { created: number; firstToken?: number; streamed?: number; completed?: number }
  model?: { id: string; providerID: string }
  tokens?: Usage
  error?: unknown
  native?: Record<string, unknown>
  metadata?: Record<string, unknown>
  content?: readonly ({ type: "text" | "reasoning" } | { type: "tool"; id: string; name?: string; state?: { status?: string; input?: unknown; metadata?: unknown } })[]
}

export interface RequestMetric {
  id: string
  created: number
  partIDs: readonly string[]
  toolFiles: Readonly<Record<string, readonly string[]>>
  model: string
  provider: string
  channel: string | undefined
  responseID: string | undefined
  input: number | undefined
  uncached: number | undefined
  output: number | undefined
  reasoning: number | undefined
  cacheRead: number | undefined
  cacheWrite: number | undefined
  hitRate: number | undefined
  cacheComparison?: CacheComparison
  seconds: number | undefined
  tps: number | undefined
  ttft: number | undefined
  duration: number | undefined
  state: "running" | "completed" | "error"
}

export function metric(message: Message): RequestMetric {
  const usage = message.tokens
  const input = usage ? usage.input + usage.cache.read + usage.cache.write : undefined
  // streamed ends before tool execution; completed can include tool latency.
  const elapsed = message.time.firstToken !== undefined && message.time.streamed !== undefined
    ? (message.time.streamed - message.time.firstToken) / 1000
    : undefined
  const seconds = elapsed !== undefined && elapsed > 0 ? elapsed : undefined
  const ordinals = { text: 0, reasoning: 0 }
  return {
    id: message.id,
    created: message.time.created,
    partIDs: message.content?.map((part) => part.type === "tool"
      ? part.id : `${message.id}:${part.type}:${ordinals[part.type]++}`) ?? [],
    toolFiles: Object.fromEntries((message.content ?? []).flatMap((part) => {
      if (part.type !== "tool") return []
      const metadata = part.state?.metadata as { files?: unknown } | undefined
      const input = part.state?.input as { path?: unknown } | undefined
      const files = Array.isArray(metadata?.files) && metadata.files.length ? metadata.files.flatMap((file) => (
        file && typeof file.file === "string" && typeof file.patch === "string"
          && typeof file.additions === "number" && typeof file.deletions === "number"
          && ["added", "modified", "deleted"].includes(file.status) && (file.additions > 0 || file.deletions > 0)
      ) ? [file.file as string] : [])
        : ["edit", "write"].includes(part.name ?? "") && typeof input?.path === "string" ? [input.path] : []
      return files.length ? [[part.id, files]] : []
    })),
    model: message.model?.id ?? "—",
    provider: message.model?.providerID ?? "—",
    channel: channelFrom(message.metadata) ?? channelFrom(message.native),
    responseID: typeof message.native?.responseId === "string" ? message.native.responseId : undefined,
    input,
    uncached: usage?.input,
    output: usage?.output,
    reasoning: usage?.reasoning,
    cacheRead: usage?.cache.read,
    cacheWrite: usage?.cache.write,
    hitRate: usage && input !== undefined && input > 0 ? usage.cache.read / input : undefined,
    seconds,
    tps: usage && seconds !== undefined ? usage.output / seconds : undefined,
    ttft: message.time.firstToken !== undefined
      ? Math.max(0, message.time.firstToken - message.time.created) / 1000
      : undefined,
    duration: message.time.streamed !== undefined
      ? Math.max(0, message.time.streamed - message.time.created) / 1000
      : undefined,
    state: message.error ? "error" : usage || message.time.completed !== undefined ? "completed" : "running",
  }
}

export function requests(messages: readonly Message[], revertID?: string): RequestMetric[] {
  const boundary = revertID ? messages.findIndex((message) => message.id === revertID) : -1
  const visible = boundary >= 0 ? messages.slice(0, boundary) : messages
  return visible.filter((message) => message.type === "assistant").map(metric)
    .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id))
}

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 })
export const count = (value: number | undefined): string => value === undefined ? "—" : integer.format(value)
export const decimal = (value: number | undefined): string => value === undefined ? "—" : value.toFixed(1)
export const percent = (value: number | undefined): string => value === undefined ? "—" : `${(value * 100).toFixed(1)}%`
export type PerformanceMetric = "ttft" | "duration" | "tps" | "hitRate"
export function performanceColor(kind: PerformanceMetric, value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "var(--rm-muted)"
  const [good, warning, bad] = {
    ttft: [0, 10, 20], duration: [0, 30, 50], tps: [60, 30, 15], hitRate: [1, 0.9, 0.8],
  }[kind] as [number, number, number]
  const direction = bad > good ? 1 : -1
  const score = value * direction
  const start = good * direction, middle = warning * direction, end = bad * direction
  if (score <= start) return "var(--rm-good)"
  if (score >= end) return "var(--rm-bad)"
  if (score === middle) return "var(--rm-warning)"
  const first = score < middle
  const weight = Math.round((first ? (score - start) / (middle - start) : (score - middle) / (end - middle)) * 10000) / 100
  return `color-mix(in oklab, var(--rm-${first ? "good" : "warning"}), var(--rm-${first ? "warning" : "bad"}) ${weight}%)`
}
export const line = (value: RequestMetric): string =>
  `输入 ${count(value.input)} · 输出 ${count(value.output)} · 缓存 ${percent(value.hitRate)} · ${decimal(value.tps)} TPS`

export const prices = { input: 2, output: 10, cacheRead: 0.1 } as const
export const defaultMultiplier = 10 // Integer hundredths avoid floating point drift on repeated clicks.
export function stepMultiplier(hundredths: number, direction: -1 | 1): number {
  return Math.max(0, hundredths + direction)
}

export function cost(value: RequestMetric, hundredths: number): number | undefined {
  if (value.uncached === undefined || value.output === undefined || value.cacheRead === undefined || value.cacheWrite === undefined) return undefined
  // No separate cache-write price was supplied; writes use the ordinary input price.
  return ((value.uncached + value.cacheWrite) * prices.input + value.cacheRead * prices.cacheRead
    + value.output * prices.output) / 1_000_000 * (hundredths / 100)
}

export const dollars = (value: number | undefined): string => value === undefined ? "—" : `$${value.toFixed(6)}`
export function billingDetail(value: RequestMetric, hundredths: number): string {
  return `输入单价 $2.000000 / 1M tokens\n补全单价 $10.000000 / 1M tokens\n缓存读取 $0.100000 / 1M tokens\n`
    + `（普通输入 ${count(value.uncached)} × $2 + 缓存写入 ${count(value.cacheWrite)} × $2 + 缓存读取 ${count(value.cacheRead)} × $0.1 + 输出 ${count(value.output)} × $10）/ 1M × ${(hundredths / 100).toFixed(2)} = ${dollars(cost(value, hundredths))}\n缓存写入暂按普通输入价计费；估算费用，以供应商账单为准。`
}
