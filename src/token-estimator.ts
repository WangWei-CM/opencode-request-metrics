/** Composition counts only; no tokenizer, model catalogue, or retained prompt text. */
export const featureNames = [
  "han", "latinShort", "latinLong", "latinRuns", "digits", "digitRuns",
  "asciiPunctuation", "spaces", "newlines", "otherUtf8Bytes",
  "messages", "tools", "blocks", "fixed",
] as const

export type TokenFeatures = number[]

export interface TokenEstimate {
  tokens: number
  lower: number
  upper: number
  samples: number
  validationSamples: number
  /** Conservative interval radius / estimated tokens, not a guaranteed error rate. */
  relativeError: number
  /** Supported locally by varied observations and prior validation; does not imply 2% accuracy. */
  calibrated: boolean
}

export interface TokenCalibration {
  version: 1
  samples: { features: number[]; tokens: number }[]
  /** Relative errors measured BEFORE adding each observation to the fit. */
  errors: number[]
}

const dimensions = featureNames.length
const sampleLimit = 128
const errorLimit = 32
const maxFeature = 1e9
const maxUsage = 1e12
// Rough starting assumptions, deliberately accompanied by broad coefficient uncertainty.
const prior = [1.25, 0.30, 0.25, 0.20, 0.25, 0.15, 0.50, 0.10, 0.35, 0.40, 3, 8, 1, 3]
const spread = [1, 0.40, 0.35, 0.50, 0.40, 0.50, 0.80, 0.30, 1, 0.65, 8, 32, 6, 12]
const maximum = [4, 2, 2, 4, 2, 4, 2, 2, 4, 2, 64, 256, 32, 128]
const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0)
const blank = (): TokenCalibration => ({ version: 1, samples: [], errors: [] })
const validFeatures = (value: unknown): value is TokenFeatures => Array.isArray(value)
  && value.length === dimensions
  && Array.from(value).every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= maxFeature)
const validUsage = (value: unknown): value is number => typeof value === "number"
  && Number.isFinite(value) && value > 0 && value <= maxUsage

function requireFeatures(value: unknown): asserts value is TokenFeatures {
  if (!validFeatures(value)) throw new RangeError(`Expected ${dimensions} finite, nonnegative features no greater than ${maxFeature}`)
}

/** Validate persisted state and copy only the numeric schema, stripping unrelated fields. */
function calibration(value: TokenCalibration | undefined): TokenCalibration {
  if (!value || value.version !== 1 || !Array.isArray(value.samples) || !Array.isArray(value.errors)) return blank()
  const candidates = value.samples.slice(-sampleLimit)
  const samples = candidates.filter((sample) => sample && validFeatures(sample.features)
    && sample.features.some((feature) => feature > 0) && validUsage(sample.tokens))
    .map((sample) => ({ features: sample.features.slice(), tokens: sample.tokens }))
  // Damaged observations cannot leave behind an apparently validated model.
  const errors = samples.length === candidates.length && samples.length > 1
    ? value.errors.slice(-Math.min(errorLimit, samples.length - 1))
      .filter((error) => typeof error === "number" && Number.isFinite(error) && error >= 0)
      .map((error) => Math.min(error, 1e6))
    : []
  return { version: 1, samples, errors }
}

export function emptyFeatures(): TokenFeatures {
  return Array<number>(dimensions).fill(0)
}

/** Add disjoint text/structure segments. Structural counts are always supplied by the caller. */
export function addFeatures(...values: readonly TokenFeatures[]): TokenFeatures {
  const result = emptyFeatures()
  for (const value of values) {
    requireFeatures(value)
    for (let i = 0; i < dimensions; i++) result[i] += value[i]
  }
  requireFeatures(result)
  return result
}

/** Short Latin runs have 1–4 ASCII letters; all remaining scripts count as UTF-8 bytes. */
export function tokenFeatures(text: string): TokenFeatures {
  if (typeof text !== "string") throw new TypeError("Expected text")
  const result = emptyFeatures()
  let latin = 0
  let digits = false
  let carriageReturn = false
  const flushLatin = () => {
    if (latin) {
      result[latin <= 4 ? 1 : 2] += latin
      result[3]++
      latin = 0
    }
  }
  for (const character of text) {
    const code = character.codePointAt(0)!
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      latin++
      digits = false
      carriageReturn = false
      continue
    }
    flushLatin()
    if (code >= 48 && code <= 57) {
      result[4]++
      if (!digits) result[5]++
    } else if (/\p{Script=Han}/u.test(character)) result[0]++
    else if (character === "\r" || character === "\n") {
      if (character !== "\n" || !carriageReturn) result[8]++
    } else if (character === " " || character === "\t") result[7]++
    else if ((code >= 33 && code <= 47) || (code >= 58 && code <= 64)
      || (code >= 91 && code <= 96) || (code >= 123 && code <= 126)) result[6]++
    else result[9] += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    digits = code >= 48 && code <= 57
    carriageReturn = character === "\r"
  }
  flushLatin()
  requireFeatures(result)
  return result
}

/** Small positive-definite matrix inverse via Cholesky, with a fixed identity ridge. */
function inverse(matrix: number[][]): number[][] {
  const lower = matrix.map(() => emptyFeatures())
  for (let i = 0; i < dimensions; i++) {
    for (let j = 0; j <= i; j++) {
      let value = matrix[i][j]
      for (let k = 0; k < j; k++) value -= lower[i][k] * lower[j][k]
      lower[i][j] = i === j ? Math.sqrt(Math.max(value, 1e-9)) : value / lower[j][j]
    }
  }
  const result = matrix.map(() => emptyFeatures())
  for (let column = 0; column < dimensions; column++) {
    const forward = emptyFeatures()
    for (let i = 0; i < dimensions; i++) {
      let value = i === column ? 1 : 0
      for (let j = 0; j < i; j++) value -= lower[i][j] * forward[j]
      forward[i] = value / lower[i][i]
    }
    for (let i = dimensions - 1; i >= 0; i--) {
      let value = forward[i]
      for (let j = i + 1; j < dimensions; j++) value -= lower[j][i] * result[j][column]
      result[i][column] = value / lower[i][i]
    }
  }
  return result
}

function fit(samples: TokenCalibration["samples"]) {
  const matrix = Array.from({ length: dimensions }, (_, i) => emptyFeatures().map((_, j) => i === j ? 1 : 0))
  const right = emptyFeatures()
  samples.forEach((sample, index) => {
    // Relative weighting keeps huge requests from erasing the evidence of smaller ones.
    // The prior-based floor also keeps badly inconsistent usage numerically bounded.
    const noise = Math.max(2, sample.tokens * 0.02, dot(sample.features, prior) * 0.02)
    const weight = 0.97 ** (samples.length - 1 - index)
    const row = sample.features.map((value, i) => value * spread[i] / noise)
    const residual = (sample.tokens - dot(sample.features, prior)) / noise
    for (let i = 0; i < dimensions; i++) {
      right[i] += weight * row[i] * residual
      for (let j = 0; j < dimensions; j++) matrix[i][j] += weight * row[i] * row[j]
    }
  })
  const covariance = inverse(matrix)
  const minimum = prior.map((value, i) => -value / spread[i])
  const limit = prior.map((value, i) => (maximum[i] - value) / spread[i])
  const clamp = (value: number, i: number) => Math.max(minimum[i], Math.min(limit[i], value))
  const coefficients = covariance.map((row, i) => clamp(dot(row, right), i))
  // Solve the bounded ridge objective, retaining the unconstrained covariance as a
  // conservative uncertainty approximation even when a coefficient hits a bound.
  for (let iteration = 0; iteration < 120; iteration++) {
    let change = 0
    for (let i = 0; i < dimensions; i++) {
      const next = clamp(coefficients[i] + (right[i] - dot(matrix[i], coefficients)) / matrix[i][i], i)
      change = Math.max(change, Math.abs(next - coefficients[i]))
      coefficients[i] = next
    }
    if (change < 1e-7) break
  }
  return {
    coefficients: coefficients.map((value, i) => Math.max(0, Math.min(maximum[i], prior[i] + value * spread[i]))),
    covariance,
    // A repeated single composition supplies one direction, regardless of sample count.
    diversity: covariance.reduce((sum, row, i) => sum + Math.max(0, 1 - row[i]), 0),
  }
}

/**
 * Empirical bounds, not statistical coverage guarantees or a universal accuracy claim.
 * Prefix uncertainty uses the inverse ridge matrix, so unidentifiable small components
 * remain uncertain even after excellent fits of much larger complete requests.
 */
export function estimateTokens(features: TokenFeatures, state?: TokenCalibration): TokenEstimate {
  requireFeatures(features)
  const current = calibration(state)
  const model = fit(current.samples)
  const tokens = Math.max(0, Math.round(dot(features, model.coefficients)))
  const query = features.map((value, i) => value * spread[i])
  const priorVariance = dot(query, query)
  const variance = Math.max(0, dot(query, model.covariance.map((row) => dot(row, query))))
  const ordered = current.errors.slice().sort((a, b) => a - b)
  const empirical = Math.max(0, ordered[Math.max(0, Math.ceil(ordered.length * 0.9) - 1)] ?? 0,
    ...current.errors.slice(-4))
  const radius = priorVariance === 0 ? 0
    : Math.max(tokens * 0.02, tokens * empirical * 1.25) + 2 * Math.sqrt(variance) + 1
  const relativeError = radius / Math.max(tokens, 1)
  return {
    tokens,
    lower: Math.max(0, Math.floor(tokens - radius)),
    upper: Math.ceil(tokens + radius),
    samples: current.samples.length,
    validationSamples: current.errors.length,
    relativeError,
    calibrated: current.errors.length >= 8 && model.diversity >= 3
      && priorVariance > 0 && variance <= priorVariance * 0.2 && relativeError <= 0.25,
  }
}

/** Invalid usage/observations are ignored; valid state and inputs are never mutated. */
export function observeTokens(state: TokenCalibration | undefined, features: TokenFeatures, tokens: number): TokenCalibration {
  const current = calibration(state)
  if (!validFeatures(features) || !features.some((feature) => feature > 0) || !validUsage(tokens)) return current
  // Score the prediction using only prior observations, before training on this usage.
  if (current.samples.length) {
    const prediction = estimateTokens(features, current).tokens
    current.errors.push(Math.min(1e6, Math.abs(prediction - tokens) / Math.max(tokens, 1)))
  }
  current.samples.push({ features: features.slice(), tokens })
  return { version: 1, samples: current.samples.slice(-sampleLimit), errors: current.errors.slice(-errorLimit) }
}
