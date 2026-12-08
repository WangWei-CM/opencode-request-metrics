/** Only explicit channel fields count; status codes, fingerprints and response IDs do not. */
export function channelID(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value)
  if (typeof value === "string" && /^\d{1,12}$/.test(value.trim())) return value.trim()
}

export function channelFrom(value: unknown, depth = 0): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 4) return
  const fields = value as Record<string, unknown>
  for (const [key, field] of Object.entries(fields)) {
    const name = key.toLowerCase().replace(/[-_]/g, "")
    if (["channel", "channelid", "xchannelid", "xoneapichannelid", "xnewapichannelid"].includes(name)) {
      const id = channelID(field) ?? (field && typeof field === "object" ? channelID((field as Record<string, unknown>).id) : undefined)
      if (id !== undefined) return id
    }
  }
  // Deliberately do not search output/content/tool arguments for a claimed channel.
  for (const key of ["metadata", "response", "data", "native", "headers", "request-metrics"]) {
    const id = channelFrom(fields[key], depth + 1)
    if (id !== undefined) return id
  }
}

export function responseID(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return
  const fields = value as Record<string, unknown>
  const response = fields.response as Record<string, unknown> | undefined
  const id = response?.id ?? fields.response_id ?? fields.responseId
    ?? (fields.object === "response" || fields.object === "chat.completion.chunk" || fields.object === "chat.completion" ? fields.id : undefined)
  return typeof id === "string" && id.length > 0 && id.length < 256 ? id : undefined
}

/** Observe envelope fields without changing or buffering the response delivered to OpenCode. */
export function channelObserver(report: (responseID: string, channel: string) => void, headerChannel?: string, json = false) {
  const decoder = new TextDecoder()
  let buffer = "", oversized = false
  let id: string | undefined, channel = headerChannel, reported = ""
  const accept = (raw: string) => {
    try {
      const value: unknown = JSON.parse(raw)
      id = responseID(value) ?? id
      channel = channelFrom(value) ?? channel
      if (id && channel !== undefined && reported !== `${id}\n${channel}`) {
        reported = `${id}\n${channel}`
        report(id, channel)
      }
    } catch { /* Ignore non-JSON SSE sentinels and malformed diagnostic frames. */ }
  }
  const push = (chunk: Uint8Array) => {
    const text = decoder.decode(chunk, { stream: true })
    if (json) {
      if (!oversized) buffer += text
      if (buffer.length > 1_048_576) { buffer = ""; oversized = true }
      return
    }
    // SSE gateway envelopes are one JSON data line. Bound a partial line to 1 MiB.
    for (const [index, piece] of text.split("\n").entries()) {
      if (index > 0) {
        if (!oversized && buffer.startsWith("data:")) accept(buffer.slice(5))
        buffer = ""; oversized = false
      }
      if (!oversized) buffer += piece
      if (buffer.length > 1_048_576) { buffer = ""; oversized = true }
    }
  }
  return {
    push,
    finish() { if (!oversized) accept(json ? buffer : buffer.startsWith("data:") ? buffer.slice(5) : "") },
  }
}
