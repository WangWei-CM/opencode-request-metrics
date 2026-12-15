import { createHash } from "node:crypto"
import type { PromptSnapshot } from "./cache-reuse.ts"
import { addFeatures, emptyFeatures, featureNames, tokenFeatures, type TokenFeatures } from "./token-estimator.ts"

/** Canonical JSON, so object key ordering does not look like a prompt edit. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item)]))
  return value
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")
const outgoing = (value: unknown): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  // Message metadata is explicitly not sent to the provider. Keep content intact.
  const { metadata: _metadata, ...rest } = value as Record<string, unknown>
  return rest
}
// Portable sampling knobs from @opencode/ai's GenerationOptionsFields do not edit input.
// Retain all provider options (including reasoning and body overrides) conservatively.
const generationOptions = new Set(["maxTokens", "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed", "stop"])
const promptOptions = (value: unknown): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !generationOptions.has(key)))
}

const structure = (name: "messages" | "tools" | "blocks" | "fixed", count = 1) => {
  const features = emptyFeatures()
  features[featureNames.indexOf(name)] = count
  return features
}
const featureCache = new Map<string, { features: TokenFeatures; opaque: boolean }>()
function cachedFeatures(digest: string, compute: () => { features: TokenFeatures; opaque: boolean }) {
  const result = featureCache.get(digest) ?? compute()
  featureCache.delete(digest)
  featureCache.set(digest, result)
  if (featureCache.size > 512) featureCache.delete(featureCache.keys().next().value!)
  return result
}

// Features describe visible content rather than the raw request JSON. Providers
// supply their own role markers and tool rendering; calibration learns that cost.
function contentFeatures(value: unknown): { features: TokenFeatures; opaque: boolean } {
  if (typeof value === "string") return { features: tokenFeatures(value), opaque: false }
  if (Array.isArray(value)) {
    const parts = value.map(contentFeatures)
    return { features: addFeatures(...parts.map((part) => part.features)), opaque: parts.some((part) => part.opaque) }
  }
  if (!value || typeof value !== "object") return { features: emptyFeatures(), opaque: false }
  const part = value as Record<string, unknown>
  const block = structure("blocks")
  if (part.type === "media" || part.type === "image" || part.type === "audio" || part.type === "video"
    || part.encrypted !== undefined || part.encrypted_content !== undefined || part.providerMetadata !== undefined) return { features: block, opaque: true }
  if (part.type === "text" || part.type === "reasoning" || part.type === "compaction") return {
    features: addFeatures(block, tokenFeatures(typeof part.text === "string" ? part.text : "")), opaque: false,
  }
  if (part.type === "tool-call") return {
    features: addFeatures(block, tokenFeatures(JSON.stringify(canonical({ id: part.id, name: part.name, namespace: part.namespace, input: part.input })))), opaque: false,
  }
  if (part.type === "tool-result") {
    const result = part.result as { type?: string; value?: unknown } | undefined
    const content = result?.type === "content" ? contentFeatures(result.value)
      : { features: tokenFeatures(typeof result?.value === "string" ? result.value : JSON.stringify(canonical(result?.value)) ?? ""), opaque: false }
    return { features: addFeatures(block, tokenFeatures(String(part.name ?? "")), content.features), opaque: content.opaque }
  }
  if (part.type === "effort") return { features: emptyFeatures(), opaque: false }
  // Unrecognized typed blocks can conceal media, native checkpoints or a new
  // provider encoding. Do not train a text model on their serialized byte size.
  return { features: addFeatures(block, tokenFeatures(JSON.stringify(canonical(part)))), opaque: part.type !== undefined }
}

/** Persist only hashes and numeric features; retain no prompt or tool text. */
export function snapshotPrompt(input: {
  model: { providerID: string; id: string; variant?: string }
  system: readonly unknown[]
  messages: readonly unknown[]
  tools: unknown
  options: unknown
}): PromptSnapshot {
  const signature = hash({ model: input.model, system: input.system.map(outgoing), tools: input.tools, options: promptOptions(input.options) })
  const digests = input.messages.map((message) => hash(outgoing(message)))
  const options = promptOptions(input.options) as Record<string, unknown> | undefined
  const globals = cachedFeatures(signature, () => {
    const content = contentFeatures(input.system.map(outgoing))
    const tools = Object.entries(input.tools && typeof input.tools === "object" ? input.tools : {})
    const overlay = options && ["body", "extraBody", "bodyOverride", "input", "messages", "system", "instructions", "tools", "prompt"].some((key) => options[key] !== undefined)
    return { features: addFeatures(structure("fixed"), content.features, structure("tools", tools.length),
      ...tools.map(([name, value]) => tokenFeatures(JSON.stringify(canonical({ name, ...(value as object) }))))),
      opaque: content.opaque || !!overlay }
  })
  const messages = input.messages.map((value, index) => cachedFeatures(digests[index], () => {
    const message = outgoing(value) as { content?: unknown; tools?: unknown; providerMetadata?: unknown }
    const content = contentFeatures(message?.content)
    return { features: addFeatures(structure("messages"), content.features),
      opaque: content.opaque || message?.tools !== undefined || message?.providerMetadata !== undefined }
  }))
  return {
    signature,
    messages: digests,
    profile: hash({ variant: input.model.variant, options }),
    features: { version: 1,
      global: globals.features,
      messages: messages.map((message) => message.features),
      globalOpaque: globals.opaque,
      messageOpaque: messages.map((message) => message.opaque),
    },
  }
}
