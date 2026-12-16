export interface SessionSettings {
  hundredths: number
  toolsExpanded: boolean
  cacheHitCurve: boolean
  cacheGuardUnrestricted: boolean
  cacheGuardUnrestrictedOwner: string
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function storedSettings(metadata: unknown): Partial<SessionSettings> {
  const value = record(record(metadata)["request-metrics"])
  return {
    ...(typeof value.hundredths === "number" && Number.isSafeInteger(value.hundredths) && value.hundredths >= 0 ? { hundredths: value.hundredths } : {}),
    ...(typeof value.toolsExpanded === "boolean" ? { toolsExpanded: value.toolsExpanded } : {}),
    ...(typeof value.cacheHitCurve === "boolean" ? { cacheHitCurve: value.cacheHitCurve } : {}),
    ...(typeof value.cacheGuardUnrestricted === "boolean" ? { cacheGuardUnrestricted: value.cacheGuardUnrestricted } : {}),
    ...(typeof value.cacheGuardUnrestrictedOwner === "string" ? { cacheGuardUnrestrictedOwner: value.cacheGuardUnrestrictedOwner } : {}),
  }
}

export function settingsMetadata(metadata: unknown, update: Partial<SessionSettings>): Record<string, unknown> {
  const current = record(metadata)
  return { ...current, "request-metrics": { ...record(current["request-metrics"]), ...update } }
}
