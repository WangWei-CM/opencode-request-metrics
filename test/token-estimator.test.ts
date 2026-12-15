import assert from "node:assert/strict"
import test from "node:test"
import {
  addFeatures, emptyFeatures, estimateTokens, featureNames, observeTokens, tokenFeatures,
  type TokenCalibration, type TokenFeatures,
} from "../src/token-estimator.ts"

const index = (name: typeof featureNames[number]) => featureNames.indexOf(name)
const feature = (name: typeof featureNames[number], count: number) => {
  const result = emptyFeatures()
  result[index(name)] = count
  return result
}
const weights = [1.7, 0.42, 0.19, 0.33, 0.38, 0.24, 0.64, 0.16, 0.8, 0.46, 5, 13, 2, 7]
const actual = (features: TokenFeatures) => features.reduce((sum, value, i) => sum + value * weights[i], 0)

// Deterministic varied mixed-language/code prompts, including independently varying
// structure, so the test measures a real out-of-sample fit rather than memorization.
function example(seed: number): TokenFeatures {
  let value = seed + 1
  const random = (max: number) => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0
    return value % max
  }
  const text = "汉字测试".repeat(random(160))
    + " a to cat ".repeat(random(100))
    + "function tokenizerVariable ".repeat(random(60))
    + "01234567890123456789 ".repeat(random(50))
    + "1 22 3 ".repeat(random(50))
    + "{}[]();=>! ".repeat(random(80))
    + "\n".repeat(random(100)) + "é🙂かな".repeat(random(50))
  const result = tokenFeatures(text)
  result[index("messages")] = 1 + random(40)
  result[index("tools")] = random(20)
  result[index("blocks")] = 1 + random(60)
  result[index("fixed")] = 1
  return result
}

function trained(count = 128): TokenCalibration {
  let state: TokenCalibration | undefined
  for (let i = 0; i < count; i++) {
    const features = example(i)
    state = observeTokens(state, features, actual(features))
  }
  return state!
}

test("Unicode, code, digit runs and CRLF have explicit additive composition counts", () => {
  const features = tokenFeatures("汉𠀀 abc longer 12 345\r\n\t{}🙂éかな\rX\n")
  const counts = Object.fromEntries(featureNames.map((name, i) => [name, features[i]]))
  assert.deepEqual(counts, {
    han: 2, latinShort: 4, latinLong: 6, latinRuns: 3,
    digits: 5, digitRuns: 2, asciiPunctuation: 2, spaces: 5, newlines: 3,
    otherUtf8Bytes: 12, messages: 0, tools: 0, blocks: 0, fixed: 0,
  })
  assert.equal(tokenFeatures("\ud800")[index("otherUtf8Bytes")], 3)
  const left = tokenFeatures("private text")
  const before = left.slice()
  assert.deepEqual(addFeatures(left, feature("messages", 2)), left.map((value, i) => value + (i === index("messages") ? 2 : 0)))
  assert.deepEqual(left, before)
  assert.deepEqual(addFeatures(), emptyFeatures())
  assert.notEqual(emptyFeatures(), emptyFeatures())
})

test("rough priors are finite and openly uncertain, including unsupported structure", () => {
  const estimate = estimateTokens(addFeatures(tokenFeatures("未知模型 some text 123!"), feature("fixed", 1)))
  assert.ok(estimate.tokens > 0)
  assert.ok(estimate.lower < estimate.tokens && estimate.upper > estimate.tokens)
  assert.ok(estimate.relativeError > 0.5)
  assert.equal(estimate.calibrated, false)
  assert.equal(estimate.samples, 0)
  assert.equal(estimate.validationSamples, 0)
  assert.deepEqual(estimateTokens(emptyFeatures()), {
    tokens: 0, lower: 0, upper: 0, samples: 0, validationSamples: 0, relativeError: 0, calibrated: false,
  })
})

test("real usage learns a mixed-language rule and supports independent unseen prompts", () => {
  const state = trained()
  for (const seed of [200, 207, 233, 251, 313]) {
    const features = example(seed)
    const expected = actual(features)
    const estimate = estimateTokens(features, state)
    assert.ok(Math.abs(estimate.tokens - expected) / expected < 0.04, JSON.stringify({ seed, expected, estimate }))
    assert.ok(estimate.lower <= expected && estimate.upper >= expected)
    assert.ok(estimate.relativeError < 0.15, JSON.stringify(estimate))
    assert.ok(estimate.relativeError >= 0.02)
    assert.equal(estimate.calibrated, true)
    assert.equal(estimate.validationSamples, 32)
  }
  const prefix = addFeatures(tokenFeatures("汉字测试".repeat(30) + " a to cat ".repeat(25)
    + "function tokenizerVariable ".repeat(15) + "1 22 3 ".repeat(15) + "{}[]();=>! ".repeat(20)
    + "\n".repeat(25) + "é🙂かな".repeat(15)), feature("messages", 8), feature("tools", 4), feature("blocks", 12), feature("fixed", 1))
  const estimate = estimateTokens(prefix, state)
  assert.ok(estimate.relativeError < 0.15, JSON.stringify(estimate))
  assert.ok(Math.abs(estimate.tokens - actual(prefix)) / actual(prefix) < 0.05)
  assert.equal(estimate.calibrated, true)
})

test("excellent whole-request fits do not identify a tiny static prefix", () => {
  const prefix = addFeatures(tokenFeatures("系统指令"), feature("tools", 1), feature("fixed", 1))
  let state: TokenCalibration | undefined
  for (let i = 0; i < 100; i++) {
    const request = addFeatures(prefix, feature("latinLong", 200_000 + i * 5_000))
    state = observeTokens(state, request, actual(request))
  }
  const whole = addFeatures(prefix, feature("latinLong", 600_000))
  const wholeEstimate = estimateTokens(whole, state)
  assert.ok(Math.abs(wholeEstimate.tokens - actual(whole)) / actual(whole) < 0.01)
  const estimate = estimateTokens(prefix, state)
  assert.ok(estimate.relativeError > 0.5, JSON.stringify(estimate))
  assert.ok(estimate.lower <= actual(prefix) && estimate.upper >= actual(prefix))
  assert.equal(estimate.calibrated, false)
  // An unseen composition remains uncertain even when its total size is familiar.
  const unseen = estimateTokens(feature("otherUtf8Bytes", 600_000), state)
  assert.ok(unseen.relativeError > 0.5)
  assert.equal(unseen.calibrated, false)
})

test("sample count alone cannot claim calibration for one repeated composition", () => {
  const features = example(4)
  let state: TokenCalibration | undefined
  for (let i = 0; i < 80; i++) state = observeTokens(state, features, actual(features))
  assert.ok(estimateTokens(features, state).relativeError < 0.1)
  assert.equal(estimateTokens(features, state).calibrated, false)
})

test("validation is pre-update and a changed model immediately broadens the interval", () => {
  const features = example(350)
  let state = trained()
  const before = estimateTokens(features, state)
  const changedUsage = actual(features) * 2
  const expectedError = Math.abs(before.tokens - changedUsage) / changedUsage
  state = observeTokens(state, features, changedUsage)
  assert.equal(state.errors.at(-1), expectedError)
  const after = estimateTokens(features, state)
  assert.ok(after.relativeError > before.relativeError * 2)
  assert.equal(after.calibrated, false)
  for (let i = 400; i < 480; i++) {
    const next = example(i)
    state = observeTokens(state, next, actual(next) * 2)
  }
  const recovered = estimateTokens(example(600), state)
  assert.ok(Math.abs(recovered.tokens - actual(example(600)) * 2) / (actual(example(600)) * 2) < 0.08)
  assert.ok(recovered.relativeError < after.relativeError)
})

test("one observation never validates itself, and observations do not mutate inputs", () => {
  const features = example(1)
  const copy = features.slice()
  const state = observeTokens(undefined, features, actual(features))
  assert.equal(state.errors.length, 0)
  assert.equal(estimateTokens(features, state).calibrated, false)
  const snapshot = JSON.stringify(state)
  const next = observeTokens(state, example(2), actual(example(2)))
  assert.equal(next.errors.length, 1)
  assert.equal(JSON.stringify(state), snapshot)
  features[0]++
  assert.deepEqual(state.samples[0].features, copy)
})

test("numeric boundaries and incompatible persisted states cannot poison calibration", () => {
  const features = example(1)
  const state = observeTokens(undefined, features, actual(features))
  for (const tokens of [0, -1, NaN, Infinity, 1e13]) assert.deepEqual(observeTokens(state, features, tokens), state)
  for (const invalid of [[], [1], Array<number>(featureNames.length), features.map(() => NaN), features.map(() => Infinity), feature("han", -1), feature("han", 1e10)]) {
    assert.throws(() => estimateTokens(invalid), RangeError)
    assert.throws(() => addFeatures(invalid), RangeError)
    assert.deepEqual(observeTokens(state, invalid, 100), state)
  }
  assert.throws(() => addFeatures(feature("han", 1e9), feature("han", 1)), RangeError)
  for (const invalid of [
    { version: 2, samples: state.samples, errors: [] },
    { version: 1, samples: [{ features: [1], tokens: 100 }], errors: [0, 0, 0] },
    { version: 1, samples: null, errors: [] },
  ]) {
    const estimate = estimateTokens(features, invalid as unknown as TokenCalibration)
    assert.equal(estimate.samples, 0)
    assert.equal(estimate.validationSamples, 0)
    assert.equal(estimate.calibrated, false)
  }
  assert.deepEqual(observeTokens(state, emptyFeatures(), 100), state)
})

test("state is bounded numeric data only, including after serialization and extreme fits", () => {
  let state = trained()
  for (let i = 128; i < 150; i++) state = observeTokens(state, example(i), actual(example(i)))
  assert.equal(state.samples.length, 128)
  assert.equal(state.errors.length, 32)
  const serialized = JSON.stringify(state)
  assert.doesNotMatch(serialized, /private|tokenizerVariable|function|汉字/)
  assert.deepEqual(Object.keys(state), ["version", "samples", "errors"])
  assert.deepEqual(Object.keys(state.samples[0]), ["features", "tokens"])
  assert.deepEqual(estimateTokens(example(240), JSON.parse(serialized)), estimateTokens(example(240), state))
  const extreme = emptyFeatures().map(() => 1e9)
  for (const usage of [1, 1e12]) {
    const unusual = observeTokens(undefined, extreme, usage)
    const estimate = estimateTokens(extreme, unusual)
    assert.ok([estimate.tokens, estimate.lower, estimate.upper, estimate.relativeError].every(Number.isFinite))
    assert.ok(estimate.lower >= 0 && estimate.tokens >= estimate.lower && estimate.upper >= estimate.tokens)
  }
})
