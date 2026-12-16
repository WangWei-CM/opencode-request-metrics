import assert from "node:assert/strict"
import test from "node:test"
import { compareCache, cacheComparisonDetail, cacheComparisonReason, promptTokenFeatures, type CacheComparison, type CacheSample } from "../src/cache-reuse.ts"
import { snapshotPrompt } from "../src/prompt-snapshot.ts"
import { guardResult, initialGuard } from "../src/guard-policy.ts"
import { ModelGuard } from "../src/model-guard.ts"
import { estimateTokens, observeTokens, tokenFeatures, type TokenCalibration } from "../src/token-estimator.ts"

const prompt = (messages: unknown[], patch: Record<string, unknown> = {}) => snapshotPrompt({
  model: { providerID: "provider", id: "model" }, system: [{ type: "text", text: "system" }],
  messages, tools: { read: { description: "Read a file", input: { type: "object" } } }, options: {}, ...patch,
})
const previous: CacheSample = { messageID: "previous", providerID: "provider", modelID: "model", input: 100_000,
  cacheRead: 90_000, prompt: prompt([{ role: "user", content: "question" }]) }
const current: CacheSample = { ...previous, messageID: "current", input: 200_000, cacheRead: 98_000,
  prompt: prompt([{ role: "user", content: "question" }, { role: "assistant", content: "tool call" }, { role: "tool", content: "x".repeat(100_000) }]) }
const tokens = { input: 102_000, output: 100, reasoning: 0, cache: { read: 98_000, write: 0 } }

function partialPrefix(count = 9) {
  const history = [{ role: "user", content: "shared question" }]
  const before = { ...previous, prompt: prompt([...history, { role: "assistant", content: "previous detailed answer ".repeat(80) }]) }
  const after = { ...current, prompt: prompt([...history, { role: "assistant", content: "compacted summary" }]) }
  let calibration: TokenCalibration | undefined
  // Large Latin-only observations validate predictions without identifying the
  // small shared prefix's other text and structural features.
  for (let i = 0; i < count; i++) {
    const text = "tokenizerVariable".repeat(1_000 + i * 100)
    calibration = observeTokens(calibration, tokenFeatures(text), text.length / 4)
  }
  return { before, after, features: promptTokenFeatures(before.prompt, history.length)!, calibration: calibration! }
}

test("100k new input can dilute raw hits to 49% while retaining 98% of the previous prompt", () => {
  const comparison = compareCache(current, previous)
  assert.equal(tokens.cache.read / current.input!, 0.49)
  assert.deepEqual(comparison, { status: "estimated", previousMessageID: "previous", previousInput: 100_000, addedInput: 100_000, lostInput: 2_000, reusedRate: 0.98 })
  const assessed = guardResult(initialGuard(), { id: "large-tool", tokens, cacheComparison: comparison }, 10)
  assert.ok(assessed.cost! > 0.01)
  assert.equal(assessed.reason, "healthy")
  assert.equal(assessed.hitRate, 0.98)
  assert.match(cacheComparisonDetail(comparison), /不是 tokenizer 精确差分/)
})

test("low reuse of an unchanged prior prompt still trips the shared model guard", () => {
  const comparison = compareCache({ ...current, cacheRead: 10_000 }, previous)
  assert.equal(comparison.lostInput, 90_000)
  const guard = new ModelGuard({ enabled: true })
  const cold = { ...tokens, input: 190_000, cache: { read: 10_000, write: 0 } }
  for (const id of ["one", "two"]) guard.result({ sessionID: "session", messageID: id, tokens: cold, hundredths: 10, cacheComparison: comparison })
  assert.equal(guard.snapshot().blocked, true)
  assert.equal(guard.snapshot().bad, 2)
  guard.configure({ enabled: false })
})

test("repeated large additions do not trip or inflate the cost estimate", () => {
  const guard = new ModelGuard({ enabled: true })
  const comparison = compareCache(current, previous)
  for (const id of ["one", "two", "three"]) guard.result({ sessionID: "session", messageID: id, tokens, hundredths: 10, cacheComparison: comparison })
  assert.equal(guard.snapshot().blocked, false)
  assert.equal(guard.snapshot().recent, 3)
  assert.equal(guard.snapshot().bad, 0)
  assert.equal(guard.snapshot().cost, (102_000 * 2 + 98_000 * 0.1 + 100 * 10) / 1_000_000 * 0.1)
})

test("unknown, compressed and switched prompts occupy neither failure nor recovery samples", async () => {
  for (const cacheComparison of [compareCache(current), compareCache({ ...current, input: 50_000 }, previous),
    compareCache({ ...current, modelID: "other" }, previous), compareCache({ ...current, prompt: undefined }, previous),
    compareCache({ ...current, prompt: prompt([{ role: "user", content: "changed question" }]) }, previous)]) {
    const guard = new ModelGuard({ enabled: true })
    const unknown = guard.result({ sessionID: "session", messageID: "missing", tokens, hundredths: 10, cacheComparison })
    assert.equal(unknown.reason, "unknown")
    assert.equal(unknown.recent, 0)
    guard.restore({ enabled: true, blocked: true, until: 0, strikes: 1, generation: 1, warmedSessionIDs: ["session"] })
    const permit = await guard.enter("session")
    const trial = guard.result({ sessionID: "session", messageID: "trial-unknown", tokens, hundredths: 10, cacheComparison, ...permit })
    assert.equal(trial.trialSamples, 0)
    assert.equal(trial.trialBad, 0)
    guard.configure({ enabled: false })
  }
})

test("context rewrites, changed instructions/tools/options, and model variants reset the comparison", () => {
  for (const changed of [
    prompt([{ role: "user", content: "rewritten" }, { role: "tool", content: "new" }]),
    prompt([], {}),
    prompt([{ role: "user", content: "question" }], { system: [{ type: "text", text: "new system" }] }),
    prompt([{ role: "user", content: "question" }], { tools: {} }),
    prompt([{ role: "user", content: "question" }], { options: { body: { instructions: "override" } } }),
    prompt([{ role: "user", content: "question" }], { model: { providerID: "provider", id: "model", variant: "high" } }),
  ]) assert.equal(compareCache({ ...current, prompt: changed }, previous).status, "context-changed")
})

test("a reduced output budget with appended history preserves the previous prompt comparison", () => {
  const history = [{ role: "user", content: "question" }]
  const before = { ...previous, prompt: prompt(history, { options: { maxTokens: 8_192, reasoningEffort: "high" } }) }
  const after = { ...current, prompt: prompt([...history,
    { role: "assistant", content: "tool call" }, { role: "tool", content: "new result" },
  ], { options: { maxTokens: 4_096, reasoningEffort: "high" } }) }
  assert.deepEqual(compareCache(after, before), {
    status: "estimated", previousMessageID: "previous", previousInput: 100_000,
    addedInput: 100_000, lostInput: 2_000, reusedRate: 0.98,
  })
})

test("portable generation settings do not invalidate snapshots but provider input and reasoning options do", () => {
  const history = [{ role: "user", content: "question" }]
  const first = prompt(history)
  for (const options of [
    { maxTokens: 4_096 }, { temperature: 0.2 }, { topP: 0.9 }, { topK: 20 },
    { frequencyPenalty: 0.5 }, { presencePenalty: 0.5 }, { seed: 42 }, { stop: ["END"] },
  ]) assert.deepEqual(prompt(history, { options }), first)
  const before = { ...previous, prompt: prompt(history, { options: {
    maxTokens: 8_192, body: { instructions: "original" }, reasoningEffort: "high", thinking: { budgetTokens: 2_048 },
  } }) }
  for (const options of [
    { body: { instructions: "changed" }, reasoningEffort: "high", thinking: { budgetTokens: 2_048 } },
    { body: { instructions: "original" }, reasoningEffort: "low", thinking: { budgetTokens: 2_048 } },
    { body: { instructions: "original" }, reasoningEffort: "high", thinking: { budgetTokens: 1_024 } },
  ]) assert.equal(compareCache({ ...current, prompt: prompt([...history, { role: "tool", content: "new result" }], {
    options: { ...options, maxTokens: 4_096 },
  }) }, before).status, "context-changed")
  assert.notDeepEqual(prompt(history, { options: { body: { maxTokens: 4_096 } } }), first)
})

test("equal-size replacements and delete-then-add growth cannot masquerade as appended content", () => {
  assert.equal(compareCache({ ...current, input: 100_000, prompt: prompt([{ role: "user", content: "replacement" }]) }, previous).status, "context-changed")
  assert.equal(compareCache({ ...current, prompt: prompt([{ role: "tool", content: "bigger replacement" }]) }, previous).status, "context-changed")
})

test("unavailable comparisons identify invalid usage and each missing prompt snapshot", () => {
  const invalid = [undefined, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]
  const cases: { current: CacheSample; previous: CacheSample; reason: CacheComparison["unavailableReason"]; detail: RegExp }[] = [
    ...invalid.map((input) => ({ current: { ...current, input }, previous, reason: "current-input" as const, detail: /本次总输入缺失或无效/ })),
    ...invalid.map((cacheRead) => ({ current: { ...current, cacheRead }, previous, reason: "current-cache" as const, detail: /本次缓存读取量缺失或无效/ })),
    ...[0, ...invalid].map((input) => ({ current, previous: { ...previous, input }, reason: "previous-input" as const, detail: /上次总输入缺失、无效或为 0/ })),
    { current: { ...current, cacheRead: 200_001 }, previous, reason: "cache-exceeds-input", detail: /本次缓存读取量超过总输入/ },
    { current: { ...current, prompt: undefined }, previous, reason: "current-prompt", detail: /缺少本次请求快照/ },
    { current, previous: { ...previous, prompt: undefined }, reason: "previous-prompt", detail: /缺少上次请求快照/ },
    { current: { ...current, prompt: undefined }, previous: { ...previous, prompt: undefined }, reason: "both-prompts", detail: /本次与上次请求快照均缺失/ },
  ]
  for (const row of cases) {
    const comparison = compareCache(row.current, row.previous)
    assert.equal(comparison.status, "unknown", row.reason)
    assert.equal(comparison.unavailableReason, row.reason)
    assert.equal(comparison.reusedRate, undefined)
    assert.equal(comparison.lostInput, undefined)
    assert.match(cacheComparisonReason(comparison), row.detail)
    assert.match(cacheComparisonDetail(comparison), row.detail)
  }
})

test("validated prefixes use point estimates despite broad intervals and uncertain feature coverage", () => {
  const { before, after, features, calibration } = partialPrefix()
  const estimate = estimateTokens(features, calibration)
  assert.equal(estimate.validationSamples, 8)
  assert.equal(estimate.calibrated, false)
  assert.ok(estimate.relativeError > 0.5)
  assert.ok(estimate.tokens > 0)
  const baseline = { ...before, input: estimate.tokens * 2 }
  assert.ok(estimate.upper > baseline.input, "the interval exceeds even the larger actual input")
  for (const [input, cacheRead] of [
    [estimate.tokens, Math.floor(estimate.tokens * 0.75)],
    [estimate.tokens * 2, estimate.tokens + 1],
  ]) {
    const comparison = compareCache({ ...after, input, cacheRead }, baseline, calibration)
    assert.equal(comparison.status, "estimated")
    assert.equal(comparison.basis, "retained-prefix")
    assert.equal(comparison.retainedMessages, 1)
    assert.equal(comparison.validationSamples, 8)
    assert.equal(comparison.estimateReason, undefined)
    assert.equal(comparison.retainedInput, estimate.tokens)
    assert.equal(comparison.lostInput, Math.max(0, estimate.tokens - cacheRead))
    assert.equal(comparison.reusedRate, Math.min(1, cacheRead / estimate.tokens))
    assert.ok(comparison.reuseLower! < 0.6 && comparison.reuseUpper! > 0.85,
      "crossing both reuse thresholds must not suppress the point estimate")
  }
})

test("partial prefixes still require eight prior validations and a point estimate within both actual inputs", () => {
  const { before, after, features, calibration } = partialPrefix(8)
  const uncalibrated = compareCache(after, before, calibration)
  assert.equal(uncalibrated.status, "context-changed")
  assert.equal(uncalibrated.validationSamples, 7)
  assert.equal(uncalibrated.estimateReason, "uncalibrated")
  assert.equal(uncalibrated.reusedRate, undefined)
  assert.equal(uncalibrated.lostInput, undefined)
  const text = "tokenizerVariable".repeat(1_800)
  const validated = observeTokens(calibration, tokenFeatures(text), text.length / 4)
  const estimate = estimateTokens(features, validated)
  for (const [currentInput, previousInput] of [[estimate.tokens - 1, before.input!], [after.input!, estimate.tokens - 1]]) {
    const comparison = compareCache({ ...after, input: currentInput, cacheRead: 0 }, { ...before, input: previousInput }, validated)
    assert.equal(comparison.status, currentInput < previousInput ? "input-shrank" : "context-changed")
    assert.equal(comparison.validationSamples, 8)
    assert.equal(comparison.estimateReason, "inconsistent")
    assert.equal(comparison.retainedInput, estimate.tokens)
    assert.equal(comparison.reusedRate, undefined)
    assert.equal(comparison.lostInput, undefined)
  }
})

test("compression reports the retained static prefix without inventing its token count", () => {
  const comparison = compareCache({ ...current, input: 50_000, cacheRead: 3_000,
    prompt: prompt([{ role: "user", content: "compressed summary" }]) }, previous)
  assert.equal(comparison.status, "input-shrank")
  assert.equal(comparison.globalInputsUnchanged, true)
  assert.equal(comparison.retainedMessages, 0)
  assert.equal(comparison.reusedRate, undefined)
  assert.equal(comparison.lostInput, undefined)
  assert.match(cacheComparisonReason(comparison), /系统、工具及输入选项摘要相同/)
  assert.match(cacheComparisonDetail(comparison), /不代表缓存正常/)
  const rewritten = compareCache({ ...current,
    prompt: prompt([{ role: "user", content: "question" }, { role: "tool", content: "changed result" }]) },
    { ...previous, prompt: prompt([{ role: "user", content: "question" }, { role: "tool", content: "old result" }]) })
  assert.equal(rewritten.retainedMessages, 1)
  assert.match(cacheComparisonReason(rewritten), /前 1 条消息/)
  assert.match(cacheComparisonReason(undefined), /缺少该次请求的比较记录/)
})

test("cache reads exceeding the previous input cap reuse at 100%", () => {
  assert.equal(compareCache({ ...current, cacheRead: 150_000 }, previous).reusedRate, 1)
  assert.equal(compareCache({ ...current, cacheRead: 150_000 }, previous).lostInput, 0)
  assert.equal(compareCache({ ...current, input: 100_000, cacheRead: 60_000 }, previous).reusedRate, 0.6)
})

test("snapshots retain only digests and ignore non-transmitted message metadata", () => {
  const first = prompt([{ role: "user", content: "secret content", metadata: { note: "first" } }])
  const second = prompt([{ content: "secret content", metadata: { note: "second" }, role: "user" }])
  assert.deepEqual(first, second)
  assert.doesNotMatch(JSON.stringify(first), /secret|question|system|Read a file/)
  assert.ok(first.messages.every((digest) => /^[a-f0-9]{64}$/.test(digest)))
  // A real field called metadata inside tool/user content must remain part of the prompt.
  assert.notDeepEqual(prompt([{ role: "tool", content: { metadata: "a" } }]), prompt([{ role: "tool", content: { metadata: "b" } }]))
})
