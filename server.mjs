// src/index.ts
import { Plugin } from "@opencode/plugin";

// src/channel.ts
function channelID(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^\d{1,12}$/.test(value.trim())) return value.trim();
}
function channelFrom(value, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 4) return;
  const fields = value;
  for (const [key, field] of Object.entries(fields)) {
    const name = key.toLowerCase().replace(/[-_]/g, "");
    if (["channel", "channelid", "xchannelid", "xoneapichannelid", "xnewapichannelid"].includes(name)) {
      const id = channelID(field) ?? (field && typeof field === "object" ? channelID(field.id) : void 0);
      if (id !== void 0) return id;
    }
  }
  for (const key of ["metadata", "response", "data", "native", "headers", "request-metrics"]) {
    const id = channelFrom(fields[key], depth + 1);
    if (id !== void 0) return id;
  }
}
function responseID(value) {
  if (!value || typeof value !== "object") return;
  const fields = value;
  const response = fields.response;
  const id = response?.id ?? fields.response_id ?? fields.responseId ?? (fields.object === "response" || fields.object === "chat.completion.chunk" || fields.object === "chat.completion" ? fields.id : void 0);
  return typeof id === "string" && id.length > 0 && id.length < 256 ? id : void 0;
}
function channelObserver(report, headerChannel, json = false) {
  const decoder = new TextDecoder();
  let buffer = "", oversized = false;
  let id, channel = headerChannel, reported = "";
  const accept = (raw) => {
    try {
      const value = JSON.parse(raw);
      id = responseID(value) ?? id;
      channel = channelFrom(value) ?? channel;
      if (id && channel !== void 0 && reported !== `${id}
${channel}`) {
        reported = `${id}
${channel}`;
        report(id, channel);
      }
    } catch {
    }
  };
  const push = (chunk) => {
    const text = decoder.decode(chunk, { stream: true });
    if (json) {
      if (!oversized) buffer += text;
      if (buffer.length > 1048576) {
        buffer = "";
        oversized = true;
      }
      return;
    }
    for (const [index, piece] of text.split("\n").entries()) {
      if (index > 0) {
        if (!oversized && buffer.startsWith("data:")) accept(buffer.slice(5));
        buffer = "";
        oversized = false;
      }
      if (!oversized) buffer += piece;
      if (buffer.length > 1048576) {
        buffer = "";
        oversized = true;
      }
    }
  };
  return {
    push,
    finish() {
      if (!oversized) accept(json ? buffer : buffer.startsWith("data:") ? buffer.slice(5) : "");
    }
  };
}

// src/rpc.ts
import { Rpc } from "@opencode/plugin/rpc";
var Preferences = Rpc.define({
  id: "request-metrics.preferences",
  methods: {
    update: {
      input: { type: "object", properties: { sessionID: { type: "string" }, hundredths: { type: "integer", minimum: 0 }, toolsExpanded: { type: "boolean" }, cacheHitCurve: { type: "boolean" }, initialize: { type: "boolean" } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { hundredths: { type: "integer", minimum: 0 }, toolsExpanded: { type: "boolean" }, cacheHitCurve: { type: "boolean" } }, required: ["hundredths", "toolsExpanded", "cacheHitCurve"], additionalProperties: false }
    }
  },
  events: {}
});
var guardStatus = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    modelID: { type: "string" },
    available: { type: "boolean" },
    enabled: { type: "boolean" },
    minMinutes: { type: "integer", minimum: 1 },
    maxMinutes: { type: "integer", minimum: 1 },
    highDelayStep: { type: "boolean" },
    blocked: { type: "boolean" },
    strikes: { type: "integer", minimum: 0 },
    until: { type: "number", minimum: 0 },
    phase: { type: "string", enum: ["closed", "cooldown", "trial"] },
    probing: { type: "boolean" },
    leader: { type: "string" },
    waiting: { type: "integer", minimum: 0 },
    recent: { type: "integer", minimum: 0, maximum: 5 },
    bad: { type: "integer", minimum: 0, maximum: 5 },
    trialSamples: { type: "integer", minimum: 0, maximum: 5 },
    trialBad: { type: "integer", minimum: 0, maximum: 5 }
  },
  required: ["providerID", "modelID", "available", "enabled", "minMinutes", "maxMinutes", "highDelayStep", "blocked", "strikes", "until", "phase", "probing", "waiting", "recent", "bad", "trialSamples", "trialBad"],
  additionalProperties: false
};
var CacheGuard = Rpc.define({
  id: "request-metrics.cache-guard",
  methods: { get: {
    input: { type: "object", properties: { sessionID: { type: "string" }, providerID: { type: "string" }, modelID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
    output: guardStatus
  }, update: {
    input: { type: "object", properties: { providerID: { type: "string", minLength: 1 }, modelID: { type: "string", minLength: 1 }, enabled: { type: "boolean" }, minMinutes: { type: "integer", minimum: 1 }, maxMinutes: { type: "integer", minimum: 1 }, highDelayStep: { type: "boolean" } }, required: ["providerID", "modelID"], additionalProperties: false },
    output: guardStatus
  }, thread: {
    input: { type: "object", properties: { sessionID: { type: "string" }, unrestricted: { type: "boolean" } }, required: ["sessionID"], additionalProperties: false },
    output: { type: "object", properties: { sessionID: { type: "string" }, unrestricted: { type: "boolean" }, inherited: { type: "boolean" } }, required: ["sessionID", "unrestricted", "inherited"], additionalProperties: false }
  } },
  events: { updated: { schema: guardStatus } }
});
var GoalStatus = Rpc.define({
  id: "opencode.goal",
  methods: { get: {
    input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
    output: { anyOf: [{ type: "null" }, { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: true }] }
  } },
  events: {}
});
var Channels = Rpc.define({
  id: "request-metrics.channels",
  methods: {
    get: {
      input: { type: "object", properties: {
        sessionID: { type: "string" },
        responseIDs: { type: "array", items: { type: "string" }, maxItems: 500 },
        requests: { type: "array", maxItems: 500, items: { type: "object", properties: {
          responseID: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          created: { type: "number", minimum: 0 },
          input: { type: "integer", minimum: 0 },
          output: { type: "integer", minimum: 0 },
          reasoning: { type: "integer", minimum: 0 },
          cacheRead: { type: "integer", minimum: 0 }
        }, required: ["responseID", "provider", "model", "created", "input", "output", "reasoning", "cacheRead"], additionalProperties: false } }
      }, required: ["sessionID", "responseIDs"], additionalProperties: false },
      output: { type: "object", additionalProperties: { type: "string" } }
    }
  },
  events: {
    updated: { schema: { type: "object", properties: { sessionID: { type: "string" }, responseID: { type: "string" }, channel: { type: "string" } }, required: ["sessionID", "responseID", "channel"], additionalProperties: false } }
  }
});
var cacheComparison = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["estimated", "first", "model-changed", "context-changed", "input-shrank", "unknown"] },
    previousMessageID: { type: "string" },
    previousInput: { type: "number", minimum: 0 },
    addedInput: { type: "number" },
    reusedRate: { type: "number", minimum: 0, maximum: 1 },
    lostInput: { type: "number", minimum: 0 },
    globalInputsUnchanged: { type: "boolean" },
    retainedMessages: { type: "integer", minimum: 0 },
    basis: { type: "string", enum: ["retained-prefix"] },
    retainedInput: { type: "number", minimum: 0 },
    retainedLower: { type: "number", minimum: 0 },
    retainedUpper: { type: "number", minimum: 0 },
    reuseLower: { type: "number", minimum: 0, maximum: 1 },
    reuseUpper: { type: "number", minimum: 0, maximum: 1 },
    estimateSamples: { type: "integer", minimum: 0 },
    validationSamples: { type: "integer", minimum: 0 },
    estimateError: { type: "number", minimum: 0 },
    estimateReason: { type: "string", enum: ["features-missing", "uncalibrated", "uncertain", "inconsistent", "opaque", "no-prefix", "format-changed"] },
    unavailableReason: { type: "string", enum: ["current-input", "current-cache", "cache-exceeds-input", "previous-input", "current-prompt", "previous-prompt", "both-prompts"] }
  },
  required: ["status"],
  additionalProperties: false
};
var CacheReuse = Rpc.define({
  id: "request-metrics.cache-reuse",
  methods: { get: {
    input: { type: "object", properties: {
      sessionID: { type: "string" },
      messageIDs: { type: "array", items: { type: "string" }, maxItems: 500 }
    }, required: ["sessionID", "messageIDs"], additionalProperties: false },
    output: { type: "object", additionalProperties: cacheComparison }
  } },
  events: { updated: { schema: {
    type: "object",
    properties: { sessionID: { type: "string" }, messageID: { type: "string" }, comparison: cacheComparison },
    required: ["sessionID", "messageID", "comparison"],
    additionalProperties: false
  } } }
});

// src/settings.ts
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function storedSettings(metadata) {
  const value = record(record(metadata)["request-metrics"]);
  return {
    ...typeof value.hundredths === "number" && Number.isSafeInteger(value.hundredths) && value.hundredths >= 0 ? { hundredths: value.hundredths } : {},
    ...typeof value.toolsExpanded === "boolean" ? { toolsExpanded: value.toolsExpanded } : {},
    ...typeof value.cacheHitCurve === "boolean" ? { cacheHitCurve: value.cacheHitCurve } : {},
    ...typeof value.cacheGuardUnrestricted === "boolean" ? { cacheGuardUnrestricted: value.cacheGuardUnrestricted } : {},
    ...typeof value.cacheGuardUnrestrictedOwner === "string" ? { cacheGuardUnrestrictedOwner: value.cacheGuardUnrestrictedOwner } : {}
  };
}
function settingsMetadata(metadata, update) {
  const current = record(metadata);
  return { ...current, "request-metrics": { ...record(current["request-metrics"]), ...update } };
}

// src/provider-log.ts
function record2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function tokenLogs(value) {
  const envelope = record2(value);
  if (envelope.success === false || !Array.isArray(envelope.data)) return [];
  return envelope.data.flatMap((item) => {
    const entry = record2(item);
    if (entry.type !== 2 || entry.is_health_probe === true) return [];
    let other = entry.other;
    if (typeof other === "string") {
      try {
        other = JSON.parse(other);
      } catch {
        return [];
      }
    }
    const cacheRead = record2(other).cache_tokens;
    const channel = channelID(entry.channel);
    const integer2 = (value2) => typeof value2 === "number" && Number.isSafeInteger(value2) && value2 >= 0;
    if (channel === void 0 || typeof entry.request_id !== "string" || !entry.request_id || typeof entry.model_name !== "string" || !integer2(entry.created_at) || !integer2(entry.prompt_tokens) || !integer2(entry.completion_tokens) || !integer2(cacheRead)) return [];
    return [{
      requestID: entry.request_id,
      channel,
      model: entry.model_name,
      created: entry.created_at * 1e3,
      input: entry.prompt_tokens,
      output: entry.completion_tokens,
      cacheRead
    }];
  });
}
function matchTokenLogs(requests, logs) {
  const byID = /* @__PURE__ */ new Map();
  const conflicts = /* @__PURE__ */ new Set();
  for (const entry of logs) {
    const old = byID.get(entry.requestID);
    if (old && (old.channel !== entry.channel || old.model !== entry.model || old.created !== entry.created || old.input !== entry.input || old.output !== entry.output || old.cacheRead !== entry.cacheRead)) conflicts.add(entry.requestID);
    byID.set(entry.requestID, entry);
  }
  const unique = [...byID.values()].filter((entry) => !conflicts.has(entry.requestID));
  const candidates = requests.map((request) => unique.filter((entry) => entry.model === request.model && entry.input === request.input && entry.output === request.output + request.reasoning && entry.cacheRead === request.cacheRead && Math.abs(entry.created - request.created) <= 10 * 6e4));
  const owners = /* @__PURE__ */ new Map();
  for (const entries of candidates) for (const entry of entries) owners.set(entry.requestID, (owners.get(entry.requestID) ?? 0) + 1);
  return Object.fromEntries(requests.flatMap((request, index) => {
    const entries = candidates[index];
    return entries.length === 1 && owners.get(entries[0].requestID) === 1 ? [[request.responseID, entries[0].channel]] : [];
  }));
}
function tokenLogReader(fetcher = fetch) {
  const cache = /* @__PURE__ */ new Map();
  return async (settings) => {
    const options = record2(settings);
    if (typeof options.baseURL !== "string" || typeof options.apiKey !== "string" || !options.apiKey) return [];
    let base;
    try {
      base = new URL(options.baseURL);
    } catch {
      return [];
    }
    if (base.protocol !== "https:" || base.hostname !== "api.tokenbits.net" || base.username || base.password) return [];
    const key = options.apiKey;
    const cached = cache.get(base.origin);
    if (cached && cached.key === key && cached.until > Date.now()) return cached.task;
    const task = (async () => {
      const response = await fetcher(new URL("/api/log/token", base.origin), {
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15e3)
      });
      if (!response.ok) throw new Error("TokenBits usage log unavailable");
      const body = await response.json();
      if (record2(body).success === false) throw new Error("TokenBits usage log unavailable");
      return tokenLogs(body);
    })();
    cache.set(base.origin, { until: Date.now() + 3e3, key, task });
    try {
      return await task;
    } catch {
      if (cache.get(base.origin)?.task === task) cache.delete(base.origin);
      return [];
    }
  };
}

// src/guard.ts
import { createHash as createHash2 } from "node:crypto";

// src/metrics.ts
function metric(message) {
  const usage = message.tokens;
  const input = usage ? usage.input + usage.cache.read + usage.cache.write : void 0;
  const elapsed = message.time.firstToken !== void 0 && message.time.streamed !== void 0 ? (message.time.streamed - message.time.firstToken) / 1e3 : void 0;
  const seconds = elapsed !== void 0 && elapsed > 0 ? elapsed : void 0;
  const ordinals = { text: 0, reasoning: 0 };
  return {
    id: message.id,
    created: message.time.created,
    partIDs: message.content?.map((part) => part.type === "tool" ? part.id : `${message.id}:${part.type}:${ordinals[part.type]++}`) ?? [],
    toolFiles: Object.fromEntries((message.content ?? []).flatMap((part) => {
      if (part.type !== "tool") return [];
      const metadata = part.state?.metadata;
      const input2 = part.state?.input;
      const files = Array.isArray(metadata?.files) && metadata.files.length ? metadata.files.flatMap((file) => file && typeof file.file === "string" && typeof file.patch === "string" && typeof file.additions === "number" && typeof file.deletions === "number" && ["added", "modified", "deleted"].includes(file.status) && (file.additions > 0 || file.deletions > 0) ? [file.file] : []) : ["edit", "write"].includes(part.name ?? "") && typeof input2?.path === "string" ? [input2.path] : [];
      return files.length ? [[part.id, files]] : [];
    })),
    model: message.model?.id ?? "\u2014",
    provider: message.model?.providerID ?? "\u2014",
    channel: channelFrom(message.metadata) ?? channelFrom(message.native),
    responseID: typeof message.native?.responseId === "string" ? message.native.responseId : void 0,
    input,
    uncached: usage?.input,
    output: usage?.output,
    reasoning: usage?.reasoning,
    cacheRead: usage?.cache.read,
    cacheWrite: usage?.cache.write,
    hitRate: usage && input !== void 0 && input > 0 ? usage.cache.read / input : void 0,
    seconds,
    tps: usage && seconds !== void 0 ? usage.output / seconds : void 0,
    ttft: message.time.firstToken !== void 0 ? Math.max(0, message.time.firstToken - message.time.created) / 1e3 : void 0,
    duration: message.time.streamed !== void 0 ? Math.max(0, message.time.streamed - message.time.created) / 1e3 : void 0,
    state: message.error ? "error" : usage || message.time.completed !== void 0 ? "completed" : "running"
  };
}
var integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
var prices = { input: 2, output: 10, cacheRead: 0.1 };
var defaultMultiplier = 10;
function cost(value, hundredths) {
  if (value.uncached === void 0 || value.output === void 0 || value.cacheRead === void 0 || value.cacheWrite === void 0) return void 0;
  return ((value.uncached + value.cacheWrite) * prices.input + value.cacheRead * prices.cacheRead + value.output * prices.output) / 1e6 * (hundredths / 100);
}

// src/token-estimator.ts
var featureNames = [
  "han",
  "latinShort",
  "latinLong",
  "latinRuns",
  "digits",
  "digitRuns",
  "asciiPunctuation",
  "spaces",
  "newlines",
  "otherUtf8Bytes",
  "messages",
  "tools",
  "blocks",
  "fixed"
];
var dimensions = featureNames.length;
var sampleLimit = 128;
var errorLimit = 32;
var maxFeature = 1e9;
var maxUsage = 1e12;
var prior = [1.25, 0.3, 0.25, 0.2, 0.25, 0.15, 0.5, 0.1, 0.35, 0.4, 3, 8, 1, 3];
var spread = [1, 0.4, 0.35, 0.5, 0.4, 0.5, 0.8, 0.3, 1, 0.65, 8, 32, 6, 12];
var maximum = [4, 2, 2, 4, 2, 4, 2, 2, 4, 2, 64, 256, 32, 128];
var dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
var blank = () => ({ version: 1, samples: [], errors: [] });
var validFeatures = (value) => Array.isArray(value) && value.length === dimensions && Array.from(value).every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= maxFeature);
var validUsage = (value) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= maxUsage;
function requireFeatures(value) {
  if (!validFeatures(value)) throw new RangeError(`Expected ${dimensions} finite, nonnegative features no greater than ${maxFeature}`);
}
function calibration(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.samples) || !Array.isArray(value.errors)) return blank();
  const candidates = value.samples.slice(-sampleLimit);
  const samples = candidates.filter((sample) => sample && validFeatures(sample.features) && sample.features.some((feature) => feature > 0) && validUsage(sample.tokens)).map((sample) => ({ features: sample.features.slice(), tokens: sample.tokens }));
  const errors = samples.length === candidates.length && samples.length > 1 ? value.errors.slice(-Math.min(errorLimit, samples.length - 1)).filter((error) => typeof error === "number" && Number.isFinite(error) && error >= 0).map((error) => Math.min(error, 1e6)) : [];
  return { version: 1, samples, errors };
}
function emptyFeatures() {
  return Array(dimensions).fill(0);
}
function addFeatures(...values) {
  const result = emptyFeatures();
  for (const value of values) {
    requireFeatures(value);
    for (let i = 0; i < dimensions; i++) result[i] += value[i];
  }
  requireFeatures(result);
  return result;
}
function tokenFeatures(text) {
  if (typeof text !== "string") throw new TypeError("Expected text");
  const result = emptyFeatures();
  let latin = 0;
  let digits = false;
  let carriageReturn = false;
  const flushLatin = () => {
    if (latin) {
      result[latin <= 4 ? 1 : 2] += latin;
      result[3]++;
      latin = 0;
    }
  };
  for (const character of text) {
    const code = character.codePointAt(0);
    if (code >= 65 && code <= 90 || code >= 97 && code <= 122) {
      latin++;
      digits = false;
      carriageReturn = false;
      continue;
    }
    flushLatin();
    if (code >= 48 && code <= 57) {
      result[4]++;
      if (!digits) result[5]++;
    } else if (/\p{Script=Han}/u.test(character)) result[0]++;
    else if (character === "\r" || character === "\n") {
      if (character !== "\n" || !carriageReturn) result[8]++;
    } else if (character === " " || character === "	") result[7]++;
    else if (code >= 33 && code <= 47 || code >= 58 && code <= 64 || code >= 91 && code <= 96 || code >= 123 && code <= 126) result[6]++;
    else result[9] += code <= 127 ? 1 : code <= 2047 ? 2 : code <= 65535 ? 3 : 4;
    digits = code >= 48 && code <= 57;
    carriageReturn = character === "\r";
  }
  flushLatin();
  requireFeatures(result);
  return result;
}
function inverse(matrix) {
  const lower = matrix.map(() => emptyFeatures());
  for (let i = 0; i < dimensions; i++) {
    for (let j = 0; j <= i; j++) {
      let value = matrix[i][j];
      for (let k = 0; k < j; k++) value -= lower[i][k] * lower[j][k];
      lower[i][j] = i === j ? Math.sqrt(Math.max(value, 1e-9)) : value / lower[j][j];
    }
  }
  const result = matrix.map(() => emptyFeatures());
  for (let column = 0; column < dimensions; column++) {
    const forward = emptyFeatures();
    for (let i = 0; i < dimensions; i++) {
      let value = i === column ? 1 : 0;
      for (let j = 0; j < i; j++) value -= lower[i][j] * forward[j];
      forward[i] = value / lower[i][i];
    }
    for (let i = dimensions - 1; i >= 0; i--) {
      let value = forward[i];
      for (let j = i + 1; j < dimensions; j++) value -= lower[j][i] * result[j][column];
      result[i][column] = value / lower[i][i];
    }
  }
  return result;
}
function fit(samples) {
  const matrix = Array.from({ length: dimensions }, (_, i) => emptyFeatures().map((_2, j) => i === j ? 1 : 0));
  const right = emptyFeatures();
  samples.forEach((sample, index) => {
    const noise = Math.max(2, sample.tokens * 0.02, dot(sample.features, prior) * 0.02);
    const weight = 0.97 ** (samples.length - 1 - index);
    const row = sample.features.map((value, i) => value * spread[i] / noise);
    const residual = (sample.tokens - dot(sample.features, prior)) / noise;
    for (let i = 0; i < dimensions; i++) {
      right[i] += weight * row[i] * residual;
      for (let j = 0; j < dimensions; j++) matrix[i][j] += weight * row[i] * row[j];
    }
  });
  const covariance = inverse(matrix);
  const minimum = prior.map((value, i) => -value / spread[i]);
  const limit = prior.map((value, i) => (maximum[i] - value) / spread[i]);
  const clamp = (value, i) => Math.max(minimum[i], Math.min(limit[i], value));
  const coefficients = covariance.map((row, i) => clamp(dot(row, right), i));
  for (let iteration = 0; iteration < 120; iteration++) {
    let change = 0;
    for (let i = 0; i < dimensions; i++) {
      const next = clamp(coefficients[i] + (right[i] - dot(matrix[i], coefficients)) / matrix[i][i], i);
      change = Math.max(change, Math.abs(next - coefficients[i]));
      coefficients[i] = next;
    }
    if (change < 1e-7) break;
  }
  return {
    coefficients: coefficients.map((value, i) => Math.max(0, Math.min(maximum[i], prior[i] + value * spread[i]))),
    covariance,
    // A repeated single composition supplies one direction, regardless of sample count.
    diversity: covariance.reduce((sum, row, i) => sum + Math.max(0, 1 - row[i]), 0)
  };
}
function estimateTokens(features, state) {
  requireFeatures(features);
  const current = calibration(state);
  const model = fit(current.samples);
  const tokens = Math.max(0, Math.round(dot(features, model.coefficients)));
  const query = features.map((value, i) => value * spread[i]);
  const priorVariance = dot(query, query);
  const variance = Math.max(0, dot(query, model.covariance.map((row) => dot(row, query))));
  const ordered = current.errors.slice().sort((a, b) => a - b);
  const empirical = Math.max(
    0,
    ordered[Math.max(0, Math.ceil(ordered.length * 0.9) - 1)] ?? 0,
    ...current.errors.slice(-4)
  );
  const radius = priorVariance === 0 ? 0 : Math.max(tokens * 0.02, tokens * empirical * 1.25) + 2 * Math.sqrt(variance) + 1;
  const relativeError = radius / Math.max(tokens, 1);
  return {
    tokens,
    lower: Math.max(0, Math.floor(tokens - radius)),
    upper: Math.ceil(tokens + radius),
    samples: current.samples.length,
    validationSamples: current.errors.length,
    relativeError,
    calibrated: current.errors.length >= 8 && model.diversity >= 3 && priorVariance > 0 && variance <= priorVariance * 0.2 && relativeError <= 0.25
  };
}
function observeTokens(state, features, tokens) {
  const current = calibration(state);
  if (!validFeatures(features) || !features.some((feature) => feature > 0) || !validUsage(tokens)) return current;
  if (current.samples.length) {
    const prediction = estimateTokens(features, current).tokens;
    current.errors.push(Math.min(1e6, Math.abs(prediction - tokens) / Math.max(tokens, 1)));
  }
  current.samples.push({ features: features.slice(), tokens });
  return { version: 1, samples: current.samples.slice(-sampleLimit), errors: current.errors.slice(-errorLimit) };
}

// src/cache-reuse.ts
var valid = (value) => value !== void 0 && Number.isSafeInteger(value) && value >= 0;
function promptTokenFeatures(prompt, count = prompt.messages.length) {
  const features = prompt.features;
  if (!features || features.version !== 1 || features.globalOpaque || !Array.isArray(features.messages) || !Array.isArray(features.messageOpaque) || features.messages.length !== prompt.messages.length || features.messageOpaque.length !== prompt.messages.length || features.messageOpaque.slice(0, count).some(Boolean)) return void 0;
  const parts = [features.global, ...features.messages.slice(0, count)];
  if (parts.some((part) => !Array.isArray(part) || part.length !== featureNames.length || part.some((value) => !Number.isFinite(value) || value < 0))) return void 0;
  return addFeatures(...parts);
}
function compareCache(current, previous, calibration2) {
  if (!previous) return { status: "first" };
  const baseline = { previousMessageID: previous.messageID, ...valid(previous.input) ? { previousInput: previous.input } : {} };
  if (current.providerID !== previous.providerID || current.modelID !== previous.modelID) return { ...baseline, status: "model-changed" };
  if (!valid(current.input)) return { ...baseline, status: "unknown", unavailableReason: "current-input" };
  if (!valid(current.cacheRead)) return { ...baseline, status: "unknown", unavailableReason: "current-cache" };
  if (current.cacheRead > current.input) return { ...baseline, status: "unknown", unavailableReason: "cache-exceeds-input" };
  if (!valid(previous.input) || previous.input <= 0) return { ...baseline, status: "unknown", unavailableReason: "previous-input" };
  const retained = current.prompt && previous.prompt ? {
    globalInputsUnchanged: current.prompt.signature === previous.prompt.signature,
    retainedMessages: (() => {
      let count = 0;
      while (count < previous.prompt.messages.length && current.prompt.messages[count] === previous.prompt.messages[count]) count++;
      return count;
    })()
  } : {};
  if (!current.prompt || !previous.prompt) return {
    ...baseline,
    status: "unknown",
    unavailableReason: !current.prompt && !previous.prompt ? "both-prompts" : !current.prompt ? "current-prompt" : "previous-prompt"
  };
  if (current.prompt.profile !== previous.prompt.profile) return { ...baseline, ...retained, status: "context-changed", estimateReason: "format-changed" };
  const full = retained.globalInputsUnchanged && retained.retainedMessages === previous.prompt.messages.length;
  if (full) {
    if (current.input < previous.input) return { ...baseline, ...retained, status: "input-shrank" };
    return {
      ...baseline,
      status: "estimated",
      addedInput: current.input - previous.input,
      lostInput: Math.max(0, previous.input - current.cacheRead),
      reusedRate: Math.min(1, current.cacheRead / previous.input)
    };
  }
  const unresolved = { ...baseline, ...retained, status: current.input < previous.input ? "input-shrank" : "context-changed" };
  if (!retained.globalInputsUnchanged) return unresolved;
  const features = promptTokenFeatures(previous.prompt, retained.retainedMessages);
  if (!features) return { ...unresolved, estimateReason: previous.prompt.features ? "opaque" : "features-missing" };
  const visible = features.reduce((total, count, index) => total + (["fixed", "messages", "tools", "blocks"].includes(featureNames[index]) ? 0 : count), 0);
  if (!visible) return { ...unresolved, estimateReason: "no-prefix" };
  const estimate = estimateTokens(features, calibration2);
  const reuseLower = Math.min(1, current.cacheRead / Math.max(estimate.upper, 1));
  const reuseUpper = estimate.lower > 0 ? Math.min(1, current.cacheRead / estimate.lower) : 1;
  const result = {
    ...unresolved,
    basis: "retained-prefix",
    retainedInput: estimate.tokens,
    retainedLower: estimate.lower,
    retainedUpper: estimate.upper,
    reuseLower,
    reuseUpper,
    estimateSamples: estimate.samples,
    validationSamples: estimate.validationSamples,
    estimateError: estimate.relativeError
  };
  if (estimate.validationSamples < 8) return { ...result, estimateReason: "uncalibrated" };
  if (estimate.tokens <= 0 || estimate.tokens > Math.min(previous.input, current.input)) return { ...result, estimateReason: "inconsistent" };
  return {
    ...result,
    status: "estimated",
    lostInput: Math.max(0, estimate.tokens - current.cacheRead),
    reusedRate: Math.min(1, current.cacheRead / estimate.tokens)
  };
}

// src/prompt-snapshot.ts
import { createHash } from "node:crypto";
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== void 0).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  return value;
}
var hash = (value) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
var outgoing = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { metadata: _metadata, ...rest } = value;
  return rest;
};
var generationOptions = /* @__PURE__ */ new Set(["maxTokens", "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed", "stop"]);
var promptOptions = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !generationOptions.has(key)));
};
var structure = (name, count = 1) => {
  const features = emptyFeatures();
  features[featureNames.indexOf(name)] = count;
  return features;
};
var featureCache = /* @__PURE__ */ new Map();
function cachedFeatures(digest, compute) {
  const result = featureCache.get(digest) ?? compute();
  featureCache.delete(digest);
  featureCache.set(digest, result);
  if (featureCache.size > 512) featureCache.delete(featureCache.keys().next().value);
  return result;
}
function contentFeatures(value) {
  if (typeof value === "string") return { features: tokenFeatures(value), opaque: false };
  if (Array.isArray(value)) {
    const parts = value.map(contentFeatures);
    return { features: addFeatures(...parts.map((part2) => part2.features)), opaque: parts.some((part2) => part2.opaque) };
  }
  if (!value || typeof value !== "object") return { features: emptyFeatures(), opaque: false };
  const part = value;
  const block = structure("blocks");
  if (part.type === "media" || part.type === "image" || part.type === "audio" || part.type === "video" || part.encrypted !== void 0 || part.encrypted_content !== void 0 || part.providerMetadata !== void 0) return { features: block, opaque: true };
  if (part.type === "text" || part.type === "reasoning" || part.type === "compaction") return {
    features: addFeatures(block, tokenFeatures(typeof part.text === "string" ? part.text : "")),
    opaque: false
  };
  if (part.type === "tool-call") return {
    features: addFeatures(block, tokenFeatures(JSON.stringify(canonical({ id: part.id, name: part.name, namespace: part.namespace, input: part.input })))),
    opaque: false
  };
  if (part.type === "tool-result") {
    const result = part.result;
    const content = result?.type === "content" ? contentFeatures(result.value) : { features: tokenFeatures(typeof result?.value === "string" ? result.value : JSON.stringify(canonical(result?.value)) ?? ""), opaque: false };
    return { features: addFeatures(block, tokenFeatures(String(part.name ?? "")), content.features), opaque: content.opaque };
  }
  if (part.type === "effort") return { features: emptyFeatures(), opaque: false };
  return { features: addFeatures(block, tokenFeatures(JSON.stringify(canonical(part)))), opaque: part.type !== void 0 };
}
function snapshotPrompt(input) {
  const signature = hash({ model: input.model, system: input.system.map(outgoing), tools: input.tools, options: promptOptions(input.options) });
  const digests = input.messages.map((message) => hash(outgoing(message)));
  const options = promptOptions(input.options);
  const globals = cachedFeatures(signature, () => {
    const content = contentFeatures(input.system.map(outgoing));
    const tools = Object.entries(input.tools && typeof input.tools === "object" ? input.tools : {});
    const overlay = options && ["body", "extraBody", "bodyOverride", "input", "messages", "system", "instructions", "tools", "prompt"].some((key) => options[key] !== void 0);
    return {
      features: addFeatures(
        structure("fixed"),
        content.features,
        structure("tools", tools.length),
        ...tools.map(([name, value]) => tokenFeatures(JSON.stringify(canonical({ name, ...value }))))
      ),
      opaque: content.opaque || !!overlay
    };
  });
  const messages = input.messages.map((value, index) => cachedFeatures(digests[index], () => {
    const message = outgoing(value);
    const content = contentFeatures(message?.content);
    return {
      features: addFeatures(structure("messages"), content.features),
      opaque: content.opaque || message?.tools !== void 0 || message?.providerMetadata !== void 0
    };
  }));
  return {
    signature,
    messages: digests,
    profile: hash({ variant: input.model.variant, options }),
    features: {
      version: 1,
      global: globals.features,
      messages: messages.map((message) => message.features),
      globalOpaque: globals.opaque,
      messageOpaque: messages.map((message) => message.opaque)
    }
  };
}

// src/guard-policy.ts
var initialGuard = () => ({ strikes: 0, pendingMinutes: 0, reason: "ready" });
function guardResult(previous, input, hundredths) {
  if (previous.lastMessageID === input.id) return previous;
  const value = metric({ id: input.id, type: "assistant", time: { created: 0 }, tokens: input.tokens });
  const amount = cost(value, hundredths);
  const hitRate = input.cacheComparison ? input.cacheComparison.status === "estimated" ? input.cacheComparison.reusedRate : void 0 : value.hitRate;
  const next = { ...previous, pendingMinutes: 0, lastMessageID: input.id, hitRate, cost: amount };
  if (hitRate !== void 0 && hitRate >= 0.6) return { ...next, strikes: 0, reason: "healthy" };
  if (input.exemption) return { ...next, reason: input.exemption };
  if (hitRate === void 0 || !Number.isFinite(hitRate) || amount === void 0 || !input.tokens) return { ...next, reason: "unknown" };
  const usage = input.tokens;
  const priceUnits = (usage.input + usage.cache.write) * (prices.input * 10) + usage.cache.read * (prices.cacheRead * 10) + usage.output * (prices.output * 10);
  if (priceUnits * hundredths <= 1e7) return { ...next, reason: "cheap" };
  const strikes = Math.min(5, previous.strikes + 1);
  return { ...next, strikes, pendingMinutes: strikes, reason: "low-cache" };
}

// src/model-guard.ts
var minute = 6e4;
var dedupLimit = 2048;
var defaults = { enabled: false, minMinutes: 1, maxMinutes: 5, highDelayStep: false };
function validate(config) {
  if (typeof config.enabled !== "boolean") throw new TypeError("enabled must be a boolean");
  if (typeof config.highDelayStep !== "boolean") throw new TypeError("highDelayStep must be a boolean");
  if (!Number.isSafeInteger(config.minMinutes) || config.minMinutes <= 0 || !Number.isSafeInteger(config.maxMinutes) || config.maxMinutes <= 0 || config.minMinutes > config.maxMinutes) {
    throw new RangeError("minutes must be positive integers with minMinutes <= maxMinutes");
  }
  return config;
}
var ModelGuard = class {
  config;
  blocked = false;
  phase = "closed";
  trialSamples = 0;
  trialBad = 0;
  strikes = 0;
  until = 0;
  scheduledAt = 0;
  leader;
  leaderOwner;
  flight;
  epoch = 0;
  generation = 0;
  warmedSessionIDs = /* @__PURE__ */ new Set();
  candidates = /* @__PURE__ */ new Map();
  history = [];
  seen = /* @__PURE__ */ new Set();
  waiters = [];
  timer;
  notify;
  detail = { reason: "ready" };
  constructor(initialConfig = {}, notify) {
    this.notify = notify;
    this.config = validate({ ...defaults, ...initialConfig });
    if (!this.config.enabled) this.detail.reason = "disabled";
  }
  configure(patch) {
    const config = validate({ ...this.config, ...patch });
    const rangeChanged = config.minMinutes !== this.config.minMinutes || config.maxMinutes !== this.config.maxMinutes || config.highDelayStep !== this.config.highDelayStep;
    const changed = rangeChanged || config.enabled !== this.config.enabled;
    if (!changed) return this.snapshot();
    if (this.config.enabled && !config.enabled) {
      this.generation++;
      this.warmedSessionIDs.clear();
    }
    this.config = config;
    if (!config.enabled) {
      this.clear("disabled");
    } else if (this.blocked) {
      if (rangeChanged && this.phase === "cooldown") this.until = this.scheduledAt + this.delay() * minute;
      this.pump();
    } else {
      this.detail.reason = "ready";
    }
    return this.changed();
  }
  /** Settlements are synchronous. A stale token can neither recover nor retrip the guard. */
  result(input) {
    if (input.generation !== void 0 && input.generation !== this.generation) return this.snapshot();
    if (this.seen.has(input.messageID)) return this.snapshot();
    if (this.config.enabled && this.blocked) {
      if (!this.flight || this.flight.token !== input.probeToken || this.flight.sessionID !== input.sessionID) {
        return this.snapshot();
      }
    } else if (input.probeToken !== void 0) {
      return this.snapshot();
    }
    this.seen.add(input.messageID);
    if (this.seen.size > dedupLimit) this.seen.delete(this.seen.values().next().value);
    if (!this.config.enabled) return this.snapshot();
    const exempt = input.exempt || input.warmup || this.flight?.warmup;
    const value = guardResult(initialGuard(), {
      id: input.messageID,
      tokens: input.tokens,
      cacheComparison: input.cacheComparison,
      exemption: typeof exempt === "string" ? exempt : exempt ? "first" : void 0
    }, input.hundredths);
    const known = value.hitRate !== void 0 && Number.isFinite(value.hitRate) && value.cost !== void 0 && Number.isFinite(value.cost);
    if (!known && !exempt) value.reason = "unknown";
    this.detail = { reason: value.reason, lastMessageID: input.messageID, hitRate: value.hitRate, cost: value.cost };
    if (this.blocked) {
      this.flight = void 0;
      if (!exempt && known) {
        this.trialSamples++;
        if (value.reason === "low-cache") this.trialBad++;
        if (this.trialBad >= 2) {
          this.strikes++;
          this.schedule();
        } else if (this.trialSamples === 5) {
          this.clear("healthy");
        }
      }
    } else if (!exempt && known) {
      this.history.push(value.reason === "low-cache");
      if (this.history.length > 5) this.history.shift();
      if (this.history.filter(Boolean).length >= 2) {
        this.blocked = true;
        this.strikes = 1;
        this.schedule();
      }
    }
    this.pump();
    return this.changed();
  }
  enter(sessionID, ownerSymbol, candidate) {
    if (candidate?.unrestricted) this.updateCandidate(sessionID, candidate);
    else if (candidate) this.candidates.set(sessionID, { ...candidate });
    if (!this.config.enabled) return Promise.resolve({ generation: -1 });
    if (this.candidates.get(sessionID)?.unrestricted) {
      const permit = this.admitUnrestricted(sessionID, ownerSymbol);
      this.changed();
      return Promise.resolve(permit);
    }
    if (!this.blocked) {
      const permit = this.admit(sessionID);
      this.changed();
      return Promise.resolve(permit);
    }
    const promise = new Promise((resolve) => {
      this.waiters.push({ sessionID, owner: ownerSymbol, resolve });
    });
    this.pump();
    this.changed();
    return promise;
  }
  /** Whether a retry can reuse an admission without entering the guard again. */
  validPermit(sessionID, permit) {
    if (!this.config.enabled) return permit.generation === -1 && permit.probeToken === void 0;
    if (permit.generation !== this.generation) return false;
    if (!this.blocked) return permit.probeToken === void 0;
    return this.flight !== void 0 && this.flight.sessionID === sessionID && this.flight.token === permit.probeToken;
  }
  /** Runtime metadata changes also release calls already waiting when a thread is unrestricted. */
  updateCandidate(sessionID, candidate) {
    this.candidates.set(sessionID, { ...candidate });
    if (candidate.unrestricted) {
      const released = this.waiters.filter((waiter) => waiter.sessionID === sessionID);
      this.waiters = this.waiters.filter((waiter) => waiter.sessionID !== sessionID);
      for (const waiter of released) {
        waiter.resolve(this.config.enabled ? this.admitUnrestricted(sessionID, waiter.owner) : { generation: -1 });
      }
    }
    this.pump();
    this.changed();
  }
  endSession(sessionID, completed = false) {
    const recover = completed && this.leader === sessionID && this.phase === "trial" && (this.trialSamples === 4 && this.trialBad <= 1 || this.trialSamples === 3 && this.trialBad === 0);
    this.release(
      (waiter) => waiter.sessionID === sessionID,
      this.flight?.sessionID === sessionID,
      this.leader === sessionID,
      recover
    );
  }
  /** Unloading one plugin location must not release another location's waiters. */
  releaseOwner(ownerSymbol) {
    this.release(
      (waiter) => waiter.owner === ownerSymbol,
      this.flight?.owner === ownerSymbol,
      this.leader !== void 0 && this.leaderOwner === ownerSymbol
    );
  }
  snapshot() {
    return {
      ...this.config,
      blocked: this.blocked,
      phase: this.phase,
      trialSamples: this.trialSamples,
      trialBad: this.trialBad,
      probing: this.flight !== void 0,
      strikes: this.strikes,
      until: this.until,
      ...this.leader === void 0 ? {} : { leader: this.leader },
      waiting: this.waiters.length,
      recent: this.history.length,
      bad: this.history.filter(Boolean).length,
      pendingMinutes: this.phase === "cooldown" ? this.delay() : 0,
      probeInFlight: this.flight !== void 0,
      epoch: this.epoch,
      generation: this.generation,
      ...this.detail
    };
  }
  /** Restore drops ownership and trial counts together, so different sessions never share a trial. */
  serialize() {
    const { leader: _leader, ...status } = this.snapshot();
    return {
      ...status,
      waiting: 0,
      probing: false,
      probeInFlight: false,
      history: [...this.history],
      warmedSessionIDs: [...this.warmedSessionIDs]
    };
  }
  restore(snapshot) {
    const config = validate({
      enabled: snapshot.enabled ?? this.config.enabled,
      minMinutes: snapshot.minMinutes ?? this.config.minMinutes,
      maxMinutes: snapshot.maxMinutes ?? this.config.maxMinutes,
      highDelayStep: snapshot.highDelayStep ?? this.config.highDelayStep
    });
    this.clear(config.enabled ? "ready" : "disabled");
    this.config = config;
    this.epoch = Math.max(this.epoch, Number.isSafeInteger(snapshot.epoch) && snapshot.epoch >= 0 ? snapshot.epoch : 0) + 1;
    this.generation = Number.isSafeInteger(snapshot.generation) && snapshot.generation >= 0 ? snapshot.generation : snapshot.blocked ? 1 : 0;
    this.warmedSessionIDs = new Set((snapshot.warmedSessionIDs ?? []).filter((id) => typeof id === "string"));
    if (config.enabled) {
      this.history = (snapshot.history ?? []).filter((entry) => typeof entry === "boolean").slice(-5);
      if (snapshot.blocked) {
        this.blocked = true;
        this.phase = snapshot.phase === "trial" ? "trial" : "cooldown";
        this.strikes = Number.isSafeInteger(snapshot.strikes) && snapshot.strikes > 0 ? snapshot.strikes : 1;
        this.until = typeof snapshot.until === "number" && Number.isFinite(snapshot.until) && snapshot.until >= 0 ? snapshot.until : Date.now() + this.delay() * minute;
        this.scheduledAt = this.until - this.delay() * minute;
        this.detail.reason = "low-cache";
      }
    }
    return this.changed();
  }
  delay() {
    return Math.min(this.config.maxMinutes, this.config.minMinutes + this.strikes - 1) * (this.config.highDelayStep ? 2 : 1);
  }
  schedule() {
    this.phase = "cooldown";
    this.trialSamples = 0;
    this.trialBad = 0;
    this.scheduledAt = Date.now();
    this.until = this.scheduledAt + this.delay() * minute;
    this.leader = void 0;
    this.leaderOwner = void 0;
    this.generation++;
    this.warmedSessionIDs.clear();
  }
  clear(reason) {
    this.cancelTimer();
    this.blocked = false;
    this.phase = "closed";
    this.trialSamples = 0;
    this.trialBad = 0;
    this.strikes = 0;
    this.until = 0;
    this.scheduledAt = 0;
    this.leader = void 0;
    this.leaderOwner = void 0;
    this.flight = void 0;
    this.history = [];
    this.detail = reason === "healthy" ? { ...this.detail, reason } : { reason };
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter.resolve(reason === "healthy" ? this.admit(waiter.sessionID) : { generation: -1 });
  }
  release(matches, cancelFlight, cancelLeader, recover = false) {
    const removed = this.waiters.filter(matches);
    if (!removed.length && !cancelFlight && !cancelLeader) return;
    this.waiters = this.waiters.filter((waiter) => !matches(waiter));
    for (const waiter of removed) waiter.resolve({});
    if (cancelFlight) this.flight = void 0;
    if (cancelFlight || cancelLeader) {
      this.leader = void 0;
      this.leaderOwner = void 0;
      this.trialSamples = 0;
      this.trialBad = 0;
    }
    if (recover) this.clear("healthy");
    this.pump();
    this.changed();
  }
  cancelTimer() {
    if (this.timer !== void 0) clearTimeout(this.timer);
    this.timer = void 0;
  }
  wake(at) {
    this.timer = setTimeout(() => {
      this.timer = void 0;
      this.pump();
      this.changed();
    }, Math.min(2147483647, Math.max(0, at - Date.now())));
    this.timer.unref?.();
  }
  pump() {
    this.cancelTimer();
    if (!this.blocked || this.flight || !this.waiters.length) return;
    if (Date.now() < this.until) {
      this.wake(this.until);
      return;
    }
    if (this.leader === void 0) {
      const candidates = /* @__PURE__ */ new Map();
      for (const waiter3 of this.waiters) {
        const candidate = this.candidates.get(waiter3.sessionID);
        const priority2 = candidate?.unrestricted ? 0 : candidate?.isSubagent ? 3 : candidate?.hasGoal ? 1 : 2;
        const previous = candidates.get(waiter3.sessionID);
        if (!previous || priority2 < previous.priority) candidates.set(waiter3.sessionID, { waiter: waiter3, priority: priority2 });
      }
      const priority = Math.min(...[...candidates.values()].map((candidate) => candidate.priority));
      const tied = [...candidates.values()].filter((candidate) => candidate.priority === priority);
      const { waiter: waiter2 } = tied[Math.floor(Math.random() * tied.length)];
      this.leader = waiter2.sessionID;
      this.leaderOwner = waiter2.owner;
    }
    this.phase = "trial";
    const index = this.waiters.findIndex((waiter2) => waiter2.sessionID === this.leader);
    if (index < 0) return;
    const [waiter] = this.waiters.splice(index, 1);
    this.leaderOwner = waiter.owner;
    const token = ++this.epoch;
    const permit = this.admit(waiter.sessionID);
    this.flight = { sessionID: waiter.sessionID, owner: waiter.owner, token, warmup: permit.warmup };
    waiter.resolve({ ...permit, probeToken: token });
  }
  admit(sessionID) {
    const warmup = this.generation > 0 && !this.warmedSessionIDs.has(sessionID);
    if (warmup) this.warmedSessionIDs.add(sessionID);
    return { generation: this.generation, ...warmup ? { warmup: true } : {} };
  }
  admitUnrestricted(sessionID, owner) {
    if (!this.blocked) return this.admit(sessionID);
    if (this.leader === void 0 || this.leader !== sessionID && !this.candidates.get(this.leader)?.unrestricted) {
      this.flight = void 0;
      this.trialSamples = 0;
      this.trialBad = 0;
      this.leader = sessionID;
      this.leaderOwner = owner;
    }
    const permit = this.admit(sessionID);
    if (this.leader === sessionID && !this.flight) {
      this.leaderOwner = owner;
      this.cancelTimer();
      this.phase = "trial";
      const token = ++this.epoch;
      this.flight = { sessionID, owner, token, warmup: permit.warmup };
      return { ...permit, probeToken: token };
    }
    return permit;
  }
  changed() {
    const status = this.snapshot();
    this.notify?.(status);
    return status;
  }
};

// src/guard.ts
var symbol = /* @__PURE__ */ Symbol.for("request-metrics.model-guard.v4");
var root = globalThis;
var shared = root[symbol] ??= { models: /* @__PURE__ */ new Map(), sessions: /* @__PURE__ */ new Map(), queues: /* @__PURE__ */ new Map(), listeners: /* @__PURE__ */ new Map(), epochs: /* @__PURE__ */ new Map() };
shared.epochs ??= /* @__PURE__ */ new Map();
shared.calibrations ??= /* @__PURE__ */ new Map();
shared.calibrationLoaded ??= /* @__PURE__ */ new Set();
var keyOf = (ref) => JSON.stringify([ref.providerID, ref.modelID]);
var modelStorage = (ref) => `model-guard/v2/${encodeURIComponent(keyOf(ref))}`;
var comparisonStorage = (sessionID, messageID) => `cache-reuse/v1/${encodeURIComponent(sessionID)}/${encodeURIComponent(messageID)}`;
function serial(id, work) {
  const task = (shared.queues.get(id) ?? Promise.resolve()).catch(() => {
  }).then(work);
  shared.queues.set(id, task);
  void task.then(() => {
    if (shared.queues.get(id) === task) shared.queues.delete(id);
  }, () => {
    if (shared.queues.get(id) === task) shared.queues.delete(id);
  });
  return task;
}
async function installGuard(ctx) {
  const owner = /* @__PURE__ */ Symbol("request-metrics location");
  const controller = new AbortController();
  let disposed = false;
  const publicStatus = (guard) => {
    const { enabled, minMinutes, maxMinutes, highDelayStep, blocked, strikes, until, phase, probing, waiting, recent, bad, trialSamples, trialBad, leader } = guard.snapshot();
    return {
      enabled,
      minMinutes,
      maxMinutes,
      highDelayStep,
      blocked,
      strikes,
      until,
      phase,
      probing,
      waiting,
      recent,
      bad,
      trialSamples,
      trialBad,
      ...leader === void 0 ? {} : { leader }
    };
  };
  const view = (entry) => ({ ...publicStatus(entry.guard), providerID: entry.providerID, modelID: entry.modelID, available: true });
  const notify = (entry) => {
    const saved = { ...entry.guard.serialize(), cachePolicy: 1 };
    const listener = shared.listeners.values().next().value;
    if (listener) entry.saving = entry.saving.catch(() => {
    }).then(() => listener.save(modelStorage(entry), saved));
    for (const listener2 of shared.listeners.values()) listener2.notify(entry);
  };
  const model = (ref) => {
    const key = keyOf(ref);
    if (!shared.models.has(key)) {
      const pending = (async () => {
        const saved = await ctx.storage.get(modelStorage(ref));
        const entry = { ...ref, guard: new ModelGuard(void 0, () => notify(entry)), saving: Promise.resolve() };
        if (saved) {
          const snapshot = saved;
          entry.guard.restore(snapshot.cachePolicy === 1 ? snapshot : {
            enabled: snapshot.enabled,
            minMinutes: snapshot.minMinutes,
            maxMinutes: snapshot.maxMinutes,
            highDelayStep: snapshot.highDelayStep
          });
        }
        return entry;
      })();
      shared.models.set(key, pending);
      void pending.catch(() => {
        if (shared.models.get(key) === pending) shared.models.delete(key);
      });
    }
    return shared.models.get(key);
  };
  const state = async (id) => {
    if (!shared.sessions.has(id)) {
      const saved = await ctx.storage.get(`model-guard-session/v2/${id}`);
      shared.sessions.set(id, {
        initialized: saved?.initialized ?? false,
        rootFirstConsumed: saved?.rootFirstConsumed ?? false,
        cursor: saved?.cursor,
        cursorTime: saved?.cursorTime,
        baseline: saved?.baseline,
        epoch: 0,
        models: /* @__PURE__ */ new Set()
      });
    }
    return shared.sessions.get(id);
  };
  const saveSession = async (id, value) => {
    const baseline = value.baseline;
    const saved = {
      initialized: true,
      rootFirstConsumed: value.rootFirstConsumed,
      ...value.cursor ? { cursor: value.cursor } : {},
      ...value.cursorTime === void 0 ? {} : { cursorTime: value.cursorTime },
      ...baseline ? { baseline: {
        messageID: baseline.messageID,
        providerID: baseline.providerID,
        modelID: baseline.modelID,
        ...baseline.input === void 0 ? {} : { input: baseline.input },
        ...baseline.cacheRead === void 0 ? {} : { cacheRead: baseline.cacheRead },
        ...baseline.prompt ? { prompt: baseline.prompt } : {}
      } } : {}
    };
    await ctx.storage.set(`model-guard-session/v2/${id}`, JSON.parse(JSON.stringify(saved)));
  };
  const selected = async (input) => {
    if (input.providerID && input.modelID) return { providerID: input.providerID, modelID: input.modelID };
    const info = await ctx.session.get({ sessionID: input.sessionID });
    const chosen = info.model ?? (await ctx.model.default()).data;
    return chosen ? { providerID: chosen.providerID, modelID: chosen.id } : void 0;
  };
  const thread = async (id) => {
    const info = await ctx.session.get({ sessionID: id });
    const localFlag = (session) => {
      const settings = storedSettings(session.metadata);
      return settings.cacheGuardUnrestricted && (!settings.cacheGuardUnrestrictedOwner || settings.cacheGuardUnrestrictedOwner === session.id);
    };
    let current = info;
    const visited = /* @__PURE__ */ new Set();
    let unrestricted = !!localFlag(info);
    let inherited = false;
    while (current.parentID && !visited.has(current.parentID)) {
      visited.add(current.parentID);
      current = await ctx.session.get({ sessionID: current.parentID });
      if (localFlag(current)) {
        unrestricted = true;
        inherited = true;
        break;
      }
    }
    return { sessionID: id, unrestricted, inherited };
  };
  const rpc = await ctx.rpc.register(CacheGuard, {
    get: async (input) => {
      const ref = await selected(input);
      return ref ? view(await model(ref)) : { ...publicStatus(new ModelGuard()), providerID: "", modelID: "", available: false };
    },
    update: async (input) => {
      const { providerID, modelID, ...patch } = input;
      const entry = await model({ providerID, modelID });
      entry.guard.configure(patch);
      await entry.saving;
      return view(entry);
    },
    thread: async (input) => {
      const { sessionID, unrestricted } = input;
      if (unrestricted !== void 0) {
        await serial(sessionID, async () => {
          const session = await ctx.session.get({ sessionID });
          await ctx.session.update({ sessionID, metadata: settingsMetadata(session.metadata, { cacheGuardUnrestricted: unrestricted, cacheGuardUnrestrictedOwner: sessionID }) });
        });
        await Promise.all([...shared.sessions.entries()].map(async ([id, value]) => {
          const preference = await thread(id);
          const candidate = { hasGoal: value.candidate?.hasGoal ?? false, isSubagent: value.candidate?.isSubagent ?? false, unrestricted: preference.unrestricted };
          value.candidate = candidate;
          for (const key of value.models) (await shared.models.get(key))?.guard.updateCandidate(id, candidate);
        }));
      }
      return thread(sessionID);
    }
  });
  const comparisons = await ctx.rpc.register(CacheReuse, {
    get: async (input) => {
      const { sessionID, messageIDs } = input;
      const result = {};
      await Promise.all([...new Set(messageIDs)].map(async (id) => {
        const saved = await ctx.storage.get(comparisonStorage(sessionID, id));
        if (saved && typeof saved === "object" && !Array.isArray(saved)) result[id] = saved;
      }));
      return result;
    }
  });
  shared.listeners.set(owner, {
    save: (key, value) => ctx.storage.set(key, JSON.parse(JSON.stringify(value))),
    notify: (entry) => {
      void rpc.events.emit("updated", view(entry)).catch(() => {
      });
    },
    comparison: (sessionID, messageID, comparison) => {
      void comparisons.events.emit("updated", { sessionID, messageID, comparison }).catch(() => {
      });
    }
  });
  async function reconcile(id, settlement) {
    const value = await state(id);
    const epoch = value.epoch;
    const info = await ctx.session.get({ sessionID: id });
    const history = await ctx.session.context({ sessionID: id }, { signal: controller.signal });
    if (disposed || value.epoch !== epoch) return void 0;
    value.runStart = info.time.busy;
    const assistants = history.filter((message) => message.type === "assistant");
    const settled = assistants.filter((message) => message.tokens && !message.error && !message.retry && message.finish);
    if (settlement && settlement.finish !== "error" && !settled.some((message) => message.id === settlement.id) && value.claim?.boundary === value.cursor && value.claim?.step?.id === settlement.id) {
      settled.push({ id: settlement.id, model: value.claim.model, time: { created: value.claim.step.created }, tokens: settlement.tokens, content: [] });
      settled.sort((a, b) => a.time.created - b.time.created);
    }
    if (!value.initialized) {
      const boundary = settlement ? settled.findIndex((message) => message.id === settlement.id) : settled.length;
      const previous = settled[(boundary < 0 ? settled.length : boundary) - 1];
      value.cursor = previous?.id;
      value.cursorTime = previous?.time.created;
      if (!info.parentID && (previous || !assistants.length && (info.tokens?.input ?? 0) + (info.tokens?.output ?? 0) + (info.tokens?.cache.read ?? 0) > 0)) value.rootFirstConsumed = true;
      value.initialized = true;
    }
    const cursorIndex = value.cursor ? settled.findIndex((message) => message.id === value.cursor) : -1;
    const unseen = cursorIndex >= 0 ? settled.slice(cursorIndex + 1) : settled.filter((message) => value.cursorTime === void 0 || message.time.created > value.cursorTime);
    for (const message of unseen) {
      const entry = await model({ providerID: message.model.providerID, modelID: message.model.id });
      if (disposed || value.epoch !== epoch) return void 0;
      const key = keyOf(entry);
      value.models.add(key);
      const claim = value.claim?.key === key ? value.claim : void 0;
      const firstRoot = !info.parentID && !value.rootFirstConsumed && !history.some((message2) => message2.type === "compaction") && assistants[0]?.id === message.id;
      const firstChild = !!info.parentID && assistants.find((item) => item.time.created >= (info.time.busy ?? Infinity))?.id === message.id;
      const launch = claim?.launch || message.content.some((part) => part.type === "tool" && part.name && ["subagent", "task"].includes(part.name));
      const previous = settled[settled.findIndex((item) => item.id === message.id) - 1];
      const usage = message.tokens;
      if (claim?.boundary === value.cursor && value.context?.key === key && claim && !claim.prompt && !claim.capture) {
        claim.capture = value.context.capture;
        value.context = void 0;
      }
      if (claim?.capture) {
        claim.prompt = claim.capture();
        claim.capture = void 0;
      }
      const sample = {
        messageID: message.id,
        providerID: message.model.providerID,
        modelID: message.model.id,
        input: usage.input + usage.cache.read + usage.cache.write,
        cacheRead: usage.cache.read,
        ...claim?.boundary === value.cursor && (!previous || claim?.boundary === previous.id) && claim?.prompt ? { prompt: claim.prompt } : {}
      };
      const baseline = value.baseline?.messageID === (previous?.id ?? value.cursor) ? value.baseline : previous ? {
        messageID: previous.id,
        providerID: previous.model.providerID,
        modelID: previous.model.id,
        input: previous.tokens.input + previous.tokens.cache.read + previous.tokens.cache.write
      } : void 0;
      const calibrationKey = `token-calibration/v1/${encodeURIComponent(JSON.stringify([sample.providerID, sample.modelID, sample.prompt?.profile ?? "logical"]))}`;
      const cacheComparison2 = await serial(calibrationKey, async () => {
        if (!shared.calibrationLoaded.has(calibrationKey)) {
          shared.calibrations.set(calibrationKey, await ctx.storage.get(calibrationKey));
          shared.calibrationLoaded.add(calibrationKey);
        }
        const calibration2 = shared.calibrations.get(calibrationKey);
        const comparison = compareCache(sample, baseline, calibration2);
        const features = sample.prompt && promptTokenFeatures(sample.prompt);
        if (features) {
          const updated = observeTokens(calibration2, features, sample.input);
          await ctx.storage.set(calibrationKey, JSON.parse(JSON.stringify(updated)));
          shared.calibrations.set(calibrationKey, updated);
        }
        return comparison;
      });
      await ctx.storage.set(comparisonStorage(id, message.id), { ...cacheComparison2 });
      if (disposed || value.epoch !== epoch) return void 0;
      for (const listener of shared.listeners.values()) listener.comparison(id, message.id, cacheComparison2);
      entry.guard.result({
        sessionID: id,
        messageID: `${id}/${message.id}`,
        tokens: message.tokens,
        cacheComparison: cacheComparison2,
        hundredths: storedSettings(info.metadata).hundredths ?? defaultMultiplier,
        exempt: claim?.exempt || firstRoot || firstChild || launch,
        probeToken: claim?.probeToken,
        warmup: claim?.warmup,
        generation: claim?.generation
      });
      if (claim) value.claim = void 0;
      value.baseline = sample;
      if (!info.parentID) value.rootFirstConsumed = true;
      value.cursor = message.id;
      value.cursorTime = message.time.created;
    }
    await saveSession(id, value);
    return { value, epoch, info, assistants, history };
  }
  const contextHook = await ctx.session.hook("context", async (event) => {
    if (disposed) return;
    await serial(event.sessionID, async () => {
      const value = await state(event.sessionID);
      value.context = { key: keyOf({ providerID: event.model.providerID, modelID: event.model.id }), owner, capture: () => snapshotPrompt(event) };
    });
  });
  const dispatched = async (event) => {
    if (event.kind !== "primary" || disposed) return;
    await serial(event.sessionID, async () => {
      const value = await state(event.sessionID);
      const key = keyOf({ providerID: event.model.providerID, modelID: event.model.id });
      if (value.claim?.key === key && value.claim.boundary === value.cursor) {
        const capture = value.context?.key === key ? value.context.capture : value.claim.capture;
        if (capture) value.claim.prompt = capture();
        if (value.claim.prompt && capture) {
          const route = event.request ? (() => {
            const url = new URL(event.request.url);
            return [url.origin, url.pathname];
          })() : event.frame !== void 0 ? ["websocket"] : ["transport"];
          value.claim.prompt.profile += `:${createHash2("sha256").update(JSON.stringify(route)).digest("hex")}`;
        }
        value.claim.capture = void 0;
        if (value.context?.key === key) value.context = void 0;
      }
    });
  };
  const httpHook = await ctx.session.hook("http.request", dispatched);
  const wsHook = await ctx.session.hook("experimental.ws.send", dispatched);
  const hook = await ctx.session.hook("model.request", async (event) => {
    if (event.kind !== "primary" || disposed) return;
    const executionEpoch = shared.epochs.get(event.sessionID) ?? 0;
    const prepared = await serial(event.sessionID, async () => {
      const current = await reconcile(event.sessionID);
      if (!current || disposed || executionEpoch !== (shared.epochs.get(event.sessionID) ?? 0)) return void 0;
      const { value, epoch, info, assistants, history } = current;
      const entry = await model({ providerID: event.model.providerID, modelID: event.model.id });
      if (disposed || value.epoch !== epoch || executionEpoch !== (shared.epochs.get(event.sessionID) ?? 0)) return void 0;
      const key = keyOf(entry), run = info.time.busy ?? 0;
      let capture = value.context?.key === key ? value.context.capture : void 0;
      let prompt;
      value.context = void 0;
      if (value.claim?.key === key && value.claim.boundary === value.cursor && value.claim.run === run) {
        if (capture) value.claim.capture = capture;
        if (value.claim.admission) return { permit: value.claim.admission, entry, value, epoch, claim: value.claim };
        if (entry.guard.validPermit(event.sessionID, value.claim)) return void 0;
        prompt = value.claim.prompt;
        capture ??= value.claim.capture;
      }
      if (value.claim && value.claim.key !== key) (await shared.models.get(value.claim.key))?.guard.endSession(event.sessionID);
      const exempt = info.parentID ? !assistants.some((message) => message.time.created >= run) : !value.rootFirstConsumed && !assistants.length && !history.some((message) => message.type === "compaction");
      value.models.add(key);
      const claim = { key, model: event.model, owner, boundary: value.cursor, run, exempt, prompt, capture };
      value.claim = claim;
      const preference = await thread(event.sessionID);
      const goal = info.parentID ? null : await ctx.rpc(GoalStatus).get({ sessionID: event.sessionID }, { signal: controller.signal }).catch(() => null);
      if (disposed || value.epoch !== epoch || executionEpoch !== (shared.epochs.get(event.sessionID) ?? 0)) return void 0;
      value.candidate = { hasGoal: goal?.status === "active", isSubagent: !!info.parentID, unrestricted: preference.unrestricted };
      const permit2 = entry.guard.enter(event.sessionID, owner, value.candidate);
      claim.admission = permit2;
      return { permit: permit2, entry, value, epoch, claim };
    });
    if (!prepared) return;
    const permit = await prepared.permit;
    if (disposed || prepared.value.epoch !== prepared.epoch || prepared.value.claim !== prepared.claim) {
      prepared.entry.guard.endSession(event.sessionID);
      return;
    }
    Object.assign(prepared.claim, permit);
    prepared.claim.admission = void 0;
    if (prepared.claim.exempt) {
      prepared.value.rootFirstConsumed = true;
      await saveSession(event.sessionID, prepared.value);
    }
  });
  const end = (id, endedAt, completed = false) => {
    const value = shared.sessions.get(id);
    if (value?.runStart !== void 0 && endedAt < value.runStart) return;
    shared.epochs.set(id, (shared.epochs.get(id) ?? 0) + 1);
    if (!value) return;
    value.epoch++;
    value.claim = void 0;
    value.context = void 0;
    for (const key of value.models) void shared.models.get(key)?.then((entry) => entry.guard.endSession(id, completed));
  };
  const events = ctx.event.subscribe({ types: ["session.step.started", "session.step.ended", "session.tool.input.started", "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted"], signal: controller.signal });
  void (async () => {
    for await (const event of events) {
      const id = event.data.sessionID;
      if (event.type === "session.step.started") {
        const data = event.data;
        void serial(id, async () => {
          const value = await state(id);
          if (value.claim?.key === keyOf({ providerID: data.model.providerID, modelID: data.model.id }) && value.claim.boundary === value.cursor) {
            value.claim.step = { id: data.assistantMessageID, created: data.started };
          }
        }).catch(() => {
        });
      } else if (event.type === "session.step.ended") {
        const data = event.data;
        void serial(id, () => reconcile(id, { id: data.assistantMessageID, tokens: data.tokens, finish: data.finish })).catch(() => {
        });
      } else if (event.type === "session.tool.input.started") {
        const data = event.data;
        if (["subagent", "task"].includes(data.name)) void serial(id, async () => {
          const value = await state(id);
          if (value.claim?.step?.id === data.assistantMessageID) value.claim.launch = true;
        }).catch(() => {
        });
      } else {
        if (event.type !== "session.execution.succeeded") end(id, event.created);
        void serial(id, async () => {
          end(id, event.created, event.type === "session.execution.succeeded");
          if (event.type === "session.deleted") shared.sessions.delete(id);
        }).catch(() => {
        });
      }
    }
  })().catch(() => {
  });
  return {
    async dispose() {
      disposed = true;
      controller.abort();
      shared.listeners.delete(owner);
      for (const value of shared.sessions.values()) {
        if (value.context?.owner === owner) value.context = void 0;
        if (value.claim?.owner === owner) {
          value.epoch++;
          value.claim = void 0;
        }
      }
      for (const pending of shared.models.values()) void pending.then((entry) => entry.guard.releaseOwner(owner));
      await hook.dispose();
      await contextHook.dispose();
      await httpHook.dispose();
      await wsHook.dispose();
    }
  };
}

// src/index.ts
var index_default = Plugin.define({
  id: "request-metrics",
  async setup(ctx) {
    const guard = await installGuard(ctx);
    const writes = /* @__PURE__ */ new Map();
    await ctx.rpc.register(Preferences, {
      update: async (input) => {
        const { sessionID, initialize, ...patch } = input;
        const task = (writes.get(sessionID) ?? Promise.resolve()).catch(() => {
        }).then(async () => {
          const session = await ctx.session.get({ sessionID });
          const saved = storedSettings(session.metadata);
          const update = initialize ? Object.fromEntries(Object.entries(patch).filter(([key2]) => saved[key2] === void 0)) : patch;
          const settings = { hundredths: 10, toolsExpanded: true, cacheHitCurve: false, ...saved, ...update };
          const metadata = settingsMetadata(session.metadata, settings);
          await ctx.session.update({ sessionID, metadata });
          return { hundredths: settings.hundredths, toolsExpanded: settings.toolsExpanded, cacheHitCurve: settings.cacheHitCurve };
        });
        writes.set(sessionID, task);
        void task.then(() => {
          if (writes.get(sessionID) === task) writes.delete(sessionID);
        }, () => {
          if (writes.get(sessionID) === task) writes.delete(sessionID);
        });
        return task;
      }
    });
    const key = (session, response) => `channel/${encodeURIComponent(session)}/${encodeURIComponent(response)}`;
    const readLogs = tokenLogReader();
    const rpc = await ctx.rpc.register(Channels, {
      get: async (input) => {
        const { sessionID, responseIDs, requests = [] } = input;
        const result = {};
        await Promise.all(responseIDs.map(async (id) => {
          const stored = await ctx.storage.get(key(sessionID, id));
          if (typeof stored === "string") result[id] = stored;
        }));
        const wanted = new Set(responseIDs);
        const submitted = [...new Map(requests.filter((entry) => wanted.has(entry.responseID)).map((entry) => [entry.responseID, entry])).values()];
        for (const providerID of new Set(submitted.filter((entry) => !result[entry.responseID]).map((entry) => entry.provider))) {
          try {
            const provider = await ctx.provider.get({ providerID });
            const logs = await readLogs(provider.data.settings);
            const matched = matchTokenLogs(submitted.filter((entry) => entry.provider === providerID), logs);
            for (const [responseID2, channel] of Object.entries(matched)) {
              if (result[responseID2]) continue;
              await ctx.storage.set(key(sessionID, responseID2), channel);
              result[responseID2] = channel;
              await rpc.events.emit("updated", { sessionID, responseID: responseID2, channel });
            }
          } catch {
          }
        }
        return result;
      }
    });
    const report = (sessionID) => (responseID2, channel) => {
      void ctx.storage.set(key(sessionID, responseID2), channel).then(() => rpc.events.emit("updated", { sessionID, responseID: responseID2, channel })).catch(() => console.warn("[request-metrics] Could not save response channel"));
    };
    await ctx.session.hook("http.response", (event) => {
      if (event.kind !== "primary" || !event.response.ok || !event.response.body) return;
      const response = event.response;
      const type = response.headers.get("content-type") ?? "";
      if (!type.includes("text/event-stream") && !type.includes("application/json")) return;
      const observer = channelObserver(report(event.sessionID), channelFrom(Object.fromEntries(response.headers)), type.includes("application/json"));
      const body = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          observer.push(chunk);
          controller.enqueue(chunk);
        },
        flush() {
          observer.finish();
        }
      }));
      event.response = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    });
    await ctx.session.hook("experimental.ws.receive", (event) => {
      if (event.kind !== "primary") return;
      const observer = channelObserver(report(event.sessionID), void 0, true);
      observer.push(new TextEncoder().encode(event.frame));
      observer.finish();
    });
    return () => guard.dispose();
  }
});
export {
  index_default as default
};
