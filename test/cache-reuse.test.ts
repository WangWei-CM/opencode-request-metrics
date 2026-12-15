import assert from "node:assert/strict"
import test from "node:test"
import { compareCache, cacheComparisonDetail, cacheComparisonReason, type CacheSample } from "../src/cache-reuse.ts"
import { snapshotPrompt } from "../src/prompt-snapshot.ts"
import { guardResult, initialGuard } from "../src/guard-policy.ts"
import { ModelGuard } from "../src/model-guard.ts"

const prompt = (messages: unknown[], patch: Record<string, unknown> = {}) => snapshotPrompt({
  model: { providerID: "provider", id: "model" }, system: [{ type: "text", text: "system" }],
  messages, tools: { read: { description: "Read a file", input: { type: "object" } } }, options: {}, ...patch,
})
const previous: CacheSample = { messageID: "previous", providerID: "provider", modelID: "model", input: 100_000,
  cacheRead: 90_000, prompt: prompt([{ role: "user", content: "question" }]) }
const current: CacheSample = { ...previous, messageID: "current", input: 200_000, cacheRead: 98_000,
  prompt: prompt([{ role: "user", content: "question" }, { role: "assistant", content: "tool call" }, { role: "tool", content: "x".repeat(100_000) }]) }
const tokens = { input: 102_000, output: 100, reasoning: 0, cache: { read: 98_000, write: 0 } }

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

test("zero, missing and invalid input cannot become a zero-percent cache failure", () => {
  assert.equal(compareCache({ ...current, input: undefined }, previous).status, "unknown")
  assert.equal(compareCache(current, { ...previous, input: 0 }).status, "unknown")
  for (const cacheRead of [-1, NaN, Infinity, 200_001]) assert.equal(compareCache({ ...current, cacheRead }, previous).status, "unknown")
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
