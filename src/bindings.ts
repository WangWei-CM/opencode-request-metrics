import type { RequestMetric } from "./metrics.ts"

export interface PartAnchor {
  partID?: string
  partIDs?: string
  text?: boolean
  group?: boolean
}

/** One binding per assistant message; a rendered tool group can represent several messages. */
export function bindRequests(values: readonly RequestMetric[], anchors: readonly PartAnchor[]): Map<string, number> {
  const owners = new Map(values.flatMap((value) => value.partIDs.map((id) => [id, value.id] as const)))
  const known = new Set(values.map((value) => value.id))
  const bindings = new Map<string, number>()
  const ranks = new Map<string, number>()
  anchors.forEach((anchor, index) => {
    for (const partID of [anchor.partID, ...(anchor.partIDs?.split(",") ?? [])]) {
      if (!partID) continue
      // Synthetic text/reasoning ids are also available before content finishes streaming.
      const synthetic = /^(.*):(?:text|reasoning):\d+$/.exec(partID)?.[1]
      const owner = owners.get(partID) ?? (synthetic && known.has(synthetic) ? synthetic : undefined)
      const tool = owners.has(partID) && !synthetic
      const direct = partID === anchor.partID
      const rank = tool ? (direct ? 6 : anchor.group ? 3 : 5) : anchor.text ? 4 : direct ? 2 : 1
      if (!owner || rank <= (ranks.get(owner) ?? 0)) continue
      bindings.set(owner, index)
      ranks.set(owner, rank)
    }
  })
  return bindings
}
