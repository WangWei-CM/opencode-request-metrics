import { addFeatures, estimateTokens, featureNames, type TokenCalibration, type TokenFeatures } from "./token-estimator.ts"

/** Token-count estimates for an observed, continuous retained input prefix. */
export interface CacheComparison {
  status: "estimated" | "first" | "model-changed" | "context-changed" | "input-shrank" | "unknown"
  previousMessageID?: string
  previousInput?: number
  addedInput?: number
  lostInput?: number
  reusedRate?: number
  globalInputsUnchanged?: boolean
  retainedMessages?: number
  basis?: "retained-prefix"
  retainedInput?: number
  retainedLower?: number
  retainedUpper?: number
  reuseLower?: number
  reuseUpper?: number
  estimateSamples?: number
  validationSamples?: number
  estimateError?: number
  estimateReason?: "features-missing" | "uncalibrated" | "uncertain" | "inconsistent" | "opaque" | "no-prefix" | "format-changed"
  unavailableReason?: "current-input" | "current-cache" | "cache-exceeds-input" | "previous-input" | "current-prompt" | "previous-prompt" | "both-prompts"
}

export interface PromptSnapshot {
  signature: string
  messages: readonly string[]
  profile?: string
  features?: { version: 1; global: TokenFeatures; messages: TokenFeatures[]; globalOpaque: boolean; messageOpaque: boolean[] }
}

export interface CacheSample {
  messageID: string
  providerID: string
  modelID: string
  input?: number
  cacheRead?: number
  prompt?: PromptSnapshot
}

const valid = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value >= 0

/** Old digest-only snapshots remain valid baselines, but cannot train the model. */
export function promptTokenFeatures(prompt: PromptSnapshot, count = prompt.messages.length): TokenFeatures | undefined {
  const features = prompt.features
  if (!features || features.version !== 1 || features.globalOpaque || !Array.isArray(features.messages)
    || !Array.isArray(features.messageOpaque) || features.messages.length !== prompt.messages.length
    || features.messageOpaque.length !== prompt.messages.length || features.messageOpaque.slice(0, count).some(Boolean)) return undefined
  const parts = [features.global, ...features.messages.slice(0, count)]
  if (parts.some((part) => !Array.isArray(part) || part.length !== featureNames.length
    || part.some((value) => !Number.isFinite(value) || value < 0))) return undefined
  return addFeatures(...parts)
}
/** Appended outputs and tools are new input; no output tokens are added a second time. */
export function compareCache(current: CacheSample, previous?: CacheSample, calibration?: TokenCalibration): CacheComparison {
  if (!previous) return { status: "first" }
  const baseline = { previousMessageID: previous.messageID, ...(valid(previous.input) ? { previousInput: previous.input } : {}) }
  if (current.providerID !== previous.providerID || current.modelID !== previous.modelID) return { ...baseline, status: "model-changed" }
  if (!valid(current.input)) return { ...baseline, status: "unknown", unavailableReason: "current-input" }
  if (!valid(current.cacheRead)) return { ...baseline, status: "unknown", unavailableReason: "current-cache" }
  if (current.cacheRead > current.input) return { ...baseline, status: "unknown", unavailableReason: "cache-exceeds-input" }
  if (!valid(previous.input) || previous.input <= 0) return { ...baseline, status: "unknown", unavailableReason: "previous-input" }
  const retained = current.prompt && previous.prompt ? {
    globalInputsUnchanged: current.prompt.signature === previous.prompt.signature,
    retainedMessages: (() => {
      let count = 0
      while (count < previous.prompt!.messages.length && current.prompt!.messages[count] === previous.prompt!.messages[count]) count++
      return count
    })(),
  } : {}
  if (!current.prompt || !previous.prompt) return { ...baseline, status: "unknown",
    unavailableReason: !current.prompt && !previous.prompt ? "both-prompts" : !current.prompt ? "current-prompt" : "previous-prompt" }
  if (current.prompt.profile !== previous.prompt.profile) return { ...baseline, ...retained, status: "context-changed", estimateReason: "format-changed" }
  const full = retained.globalInputsUnchanged && retained.retainedMessages === previous.prompt.messages.length
  if (full) {
    if (current.input < previous.input) return { ...baseline, ...retained, status: "input-shrank" }
    return { ...baseline, status: "estimated", addedInput: current.input - previous.input,
      lostInput: Math.max(0, previous.input - current.cacheRead),
      reusedRate: Math.min(1, current.cacheRead / previous.input) }
  }
  const unresolved: CacheComparison = { ...baseline, ...retained, status: current.input < previous.input ? "input-shrank" : "context-changed" }
  if (!retained.globalInputsUnchanged) return unresolved
  const features = promptTokenFeatures(previous.prompt, retained.retainedMessages)
  if (!features) return { ...unresolved, estimateReason: previous.prompt.features ? "opaque" : "features-missing" }
  // A message after the first change is not part of a cacheable shared prefix.
  const visible = features.reduce((total, count, index) => total + (["fixed", "messages", "tools", "blocks"].includes(featureNames[index]) ? 0 : count), 0)
  if (!visible) return { ...unresolved, estimateReason: "no-prefix" }
  const estimate = estimateTokens(features, calibration)
  const reuseLower = Math.min(1, current.cacheRead / Math.max(estimate.upper, 1))
  const reuseUpper = estimate.lower > 0 ? Math.min(1, current.cacheRead / estimate.lower) : 1
  const result: CacheComparison = { ...unresolved, basis: "retained-prefix", retainedInput: estimate.tokens,
    retainedLower: estimate.lower, retainedUpper: estimate.upper, reuseLower, reuseUpper,
    estimateSamples: estimate.samples, validationSamples: estimate.validationSamples, estimateError: estimate.relativeError }
  // Prior validation is still required; interval width and feature uncertainty
  // describe the estimate but never suppress its point value or threshold band.
  if (estimate.validationSamples < 8) return { ...result, estimateReason: "uncalibrated" }
  if (estimate.tokens <= 0 || estimate.tokens > Math.min(previous.input, current.input)) return { ...result, estimateReason: "inconsistent" }
  return { ...result, status: "estimated", lostInput: Math.max(0, estimate.tokens - current.cacheRead),
    reusedRate: Math.min(1, current.cacheRead / estimate.tokens) }
}

export function cacheComparisonUnavailableReason(value: CacheComparison): string | undefined {
  return value.unavailableReason && ({
    "current-input": "本次总输入缺失或无效",
    "current-cache": "本次缓存读取量缺失或无效",
    "cache-exceeds-input": "本次缓存读取量超过总输入",
    "previous-input": "上次总输入缺失、无效或为 0",
    "current-prompt": "缺少本次请求快照",
    "previous-prompt": "缺少上次请求快照",
    "both-prompts": "本次与上次请求快照均缺失",
  } as const)[value.unavailableReason]
}

export function cacheComparisonReason(value: CacheComparison | undefined): string {
  if (!value) return "缺少该次请求的比较记录（旧历史或采集遗漏）"
  const unavailable = cacheComparisonUnavailableReason(value)
  if (unavailable) return unavailable
  if (value.basis === "retained-prefix" && value.status === "estimated") return "已识别连续保留前缀，使用多特征拟合估算 token 数"
  if (value.estimateReason) {
    const reason = {
    "features-missing": "保留前缀缺少数字特征（旧版快照），无法估算 token 数",
    uncalibrated: (value.validationSamples ?? 0) < 8 ? "已识别保留前缀，但尚未完成 8 次先预测后验证" : "旧记录受前缀覆盖或估算范围限制，新请求已取消这些限制",
    uncertain: "旧记录因估算范围跨阈值或超出实际用量而未比较，新请求已取消范围限制",
    inconsistent: "前缀估算值为 0 或超过本次／上次实际总输入",
    opaque: "保留前缀含无法计量的内容，或数字特征不完整",
    "no-prefix": "没有可计量的连续共同前缀，不能将替换输入算作缓存丢失",
    "format-changed": "接口、输入选项或模型变体发生变化，正在建立新的比较基线",
    }[value.estimateReason]
    if (value.globalInputsUnchanged) return `${reason}。系统、工具及输入选项摘要相同${value.retainedMessages ? `，还保留了前 ${value.retainedMessages} 条消息` : ""}；保留部分尚不满足比较条件，无法计算可用的复用百分比`
    return reason
  }
  const reason = {
    estimated: "已观察到上次请求的逻辑输入前缀保留",
    first: "首个可观察请求，正在建立基线",
    "model-changed": "提供商或模型发生变化",
    "context-changed": "系统、工具定义或原有输入发生变化（包括压缩、裁剪和历史改写）",
    "input-shrank": "总输入减少，可能发生压缩或裁剪；移除的历史不等于缓存丢失",
    unknown: "旧比较记录未保存具体缺项，无法区分缺少快照还是用量无效",
  }[value.status]
  if (value.globalInputsUnchanged) return `${reason}。系统、工具及输入选项摘要相同${value.retainedMessages ? `，还保留了前 ${value.retainedMessages} 条消息` : ""}；保留部分的 token 数未知，无法计算其复用百分比`
  return reason
}

export function cacheComparisonDetail(value: CacheComparison | undefined): string {
  const fit = value?.basis === "retained-prefix" ? `连续保留前缀 ≈ ${(value.retainedInput ?? 0).toLocaleString("en-US")} tokens；估算范围 ${(value.retainedLower ?? 0).toLocaleString("en-US")}～${(value.retainedUpper ?? 0).toLocaleString("en-US")}。\n`
    + `复用率范围 ${((value.reuseLower ?? 0) * 100).toFixed(1)}%～${((value.reuseUpper ?? 1) * 100).toFixed(1)}%；校准样本 ${value.estimateSamples ?? 0}，先预测后验证 ${value.validationSamples ?? 0} 次。\n`
    + "范围根据已观察误差与特征覆盖估算，不是保证误差或统计置信区间；尚未证明所有模型误差小于 2%。\n" : ""
  if (value?.status === "estimated") {
    if (value.basis === "retained-prefix") return `缓存丢失 ≈ ${(value.lostInput ?? 0).toLocaleString("en-US")} tokens（估算）\n`
      + fit + `复用缓存率 ≈ ${((value.reusedRate ?? 0) * 100).toFixed(1)}%\n`
      + "计算方式：max(估算连续保留前缀 − 本次缓存读取, 0)；复用率为本次缓存读取 / 估算前缀，最高 100%。\n"
      + "已移除历史不算缓存丢失；压缩后的摘要及首处变更之后的消息不计入共同前缀。\n"
      + "按连续前缀缓存估算；提供商进一步处理输入或分段缓存时，复用率可能偏高、丢失量可能偏低。"
    return `缓存丢失 ≈ ${(value.lostInput ?? 0).toLocaleString("en-US")} tokens（估算）\n`
      + "计算方式：max(上次总输入 − 本次缓存读取, 0)，不将新增内容算作丢失。\n"
      + `复用缓存率 ≈ ${((value.reusedRate ?? 0) * 100).toFixed(1)}%\n`
      + `输入净增 ≈ ${(value.addedInput ?? 0).toLocaleString("en-US")} tokens；上次输入 ${(value.previousInput ?? 0).toLocaleString("en-US")} tokens\n`
      + "已观察到上次请求的逻辑输入前缀保留；复用率 = 本次缓存读取 / 上次总输入，最高 100%。\n"
      + "新增量由两次输入用量相减估算，包含上次回复与工具结果；不是 tokenizer 精确差分。\n"
      + "按连续前缀缓存估算；提供商进一步处理输入或分段缓存时，复用率可能偏高、丢失量可能偏低，无法仅凭用量确认丢失原因。\n"
      + ((value.reusedRate ?? 0) >= 0.6 ? "复用估算达到 60%；整体命中率低可能由新增内容造成。" : "复用估算低于 60%；仍需结合费用与豁免判断异常。")
  }
  return `缓存丢失：—\n无法比较：${cacheComparisonReason(value)}。\n${fit}灰色表示未知，不代表缓存正常；该次调用未参与低缓存异常或恢复采样。`
}
