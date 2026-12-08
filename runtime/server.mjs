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
      input: { type: "object", properties: { sessionID: { type: "string" }, hundredths: { type: "integer", minimum: 0 }, toolsExpanded: { type: "boolean" }, initialize: { type: "boolean" } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { hundredths: { type: "integer", minimum: 0 }, toolsExpanded: { type: "boolean" } }, required: ["hundredths", "toolsExpanded"], additionalProperties: false }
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

// src/settings.ts
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function storedSettings(metadata) {
  const value = record(record(metadata)["request-metrics"]);
  return {
    ...typeof value.hundredths === "number" && Number.isSafeInteger(value.hundredths) && value.hundredths >= 0 ? { hundredths: value.hundredths } : {},
    ...typeof value.toolsExpanded === "boolean" ? { toolsExpanded: value.toolsExpanded } : {},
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

// src/guard-policy.ts
var initialGuard = () => ({ strikes: 0, pendingMinutes: 0, reason: "ready" });
function guardResult(previous, input, hundredths) {
  if (previous.lastMessageID === input.id) return previous;
  const value = metric({ id: input.id, type: "assistant", time: { created: 0 }, tokens: input.tokens });
  const amount = cost(value, hundredths);
  const next = { ...previous, pendingMinutes: 0, lastMessageID: input.id, hitRate: value.hitRate, cost: amount };
  if (value.hitRate !== void 0 && value.hitRate >= 0.6) return { ...next, strikes: 0, reason: "healthy" };
  if (input.exemption) return { ...next, reason: input.exemption };
  if (value.hitRate === void 0 || amount === void 0 || !input.tokens) return { ...next, reason: "unknown" };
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
var symbol = /* @__PURE__ */ Symbol.for("request-metrics.model-guard.v3");
var root = globalThis;
var shared = root[symbol] ??= { models: /* @__PURE__ */ new Map(), sessions: /* @__PURE__ */ new Map(), queues: /* @__PURE__ */ new Map(), listeners: /* @__PURE__ */ new Map(), epochs: /* @__PURE__ */ new Map() };
shared.epochs ??= /* @__PURE__ */ new Map();
var keyOf = (ref) => JSON.stringify([ref.providerID, ref.modelID]);
var modelStorage = (ref) => `model-guard/v2/${encodeURIComponent(keyOf(ref))}`;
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
    const saved = entry.guard.serialize();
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
        if (saved) entry.guard.restore(saved);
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
        epoch: 0,
        models: /* @__PURE__ */ new Set()
      });
    }
    return shared.sessions.get(id);
  };
  const saveSession = async (id, value) => {
    await ctx.storage.set(`model-guard-session/v2/${id}`, {
      initialized: true,
      rootFirstConsumed: value.rootFirstConsumed,
      ...value.cursor ? { cursor: value.cursor } : {},
      ...value.cursorTime === void 0 ? {} : { cursorTime: value.cursorTime }
    });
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
  shared.listeners.set(owner, { save: (key, value) => ctx.storage.set(key, JSON.parse(JSON.stringify(value))), notify: (entry) => {
    void rpc.events.emit("updated", view(entry)).catch(() => {
    });
  } });
  async function reconcile(id, liveMessageID) {
    const value = await state(id);
    const epoch = value.epoch;
    const info = await ctx.session.get({ sessionID: id });
    const history = await ctx.session.context({ sessionID: id }, { signal: controller.signal });
    if (disposed || value.epoch !== epoch) return void 0;
    value.runStart = info.time.busy;
    const assistants = history.filter((message) => message.type === "assistant");
    const settled = assistants.filter((message) => message.tokens && !message.error && !message.retry && message.finish);
    if (!value.initialized) {
      const boundary = liveMessageID ? settled.findIndex((message) => message.id === liveMessageID) : settled.length;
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
      const launch = message.content.some((part) => part.type === "tool" && ["subagent", "task"].includes(part.name));
      entry.guard.result({
        sessionID: id,
        messageID: `${id}/${message.id}`,
        tokens: message.tokens,
        hundredths: storedSettings(info.metadata).hundredths ?? defaultMultiplier,
        exempt: claim?.exempt || firstRoot || firstChild || launch,
        probeToken: claim?.probeToken,
        warmup: claim?.warmup,
        generation: claim?.generation
      });
      if (claim) value.claim = void 0;
      if (!info.parentID) value.rootFirstConsumed = true;
      value.cursor = message.id;
      value.cursorTime = message.time.created;
    }
    await saveSession(id, value);
    return { value, epoch, info, assistants, history };
  }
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
      if (value.claim?.key === key && value.claim.boundary === value.cursor && value.claim.run === run) {
        if (value.claim.admission) return { permit: value.claim.admission, entry, value, epoch, claim: value.claim };
        if (entry.guard.validPermit(event.sessionID, value.claim)) return void 0;
      }
      if (value.claim && value.claim.key !== key) (await shared.models.get(value.claim.key))?.guard.endSession(event.sessionID);
      const exempt = info.parentID ? !assistants.some((message) => message.time.created >= run) : !value.rootFirstConsumed && !assistants.length && !history.some((message) => message.type === "compaction");
      value.models.add(key);
      const claim = { key, owner, boundary: value.cursor, run, exempt };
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
    for (const key of value.models) void shared.models.get(key)?.then((entry) => entry.guard.endSession(id, completed));
  };
  const events = ctx.event.subscribe({ types: ["session.step.ended", "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted"], signal: controller.signal });
  void (async () => {
    for await (const event of events) {
      const id = event.data.sessionID;
      if (event.type === "session.step.ended") {
        void serial(id, () => reconcile(id, event.data.assistantMessageID)).catch(() => {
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
      for (const value of shared.sessions.values()) if (value.claim?.owner === owner) {
        value.epoch++;
        value.claim = void 0;
      }
      for (const pending of shared.models.values()) void pending.then((entry) => entry.guard.releaseOwner(owner));
      await hook.dispose();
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
          const settings = { hundredths: 10, toolsExpanded: true, ...saved, ...update };
          const metadata = settingsMetadata(session.metadata, settings);
          await ctx.session.update({ sessionID, metadata });
          return { hundredths: settings.hundredths, toolsExpanded: settings.toolsExpanded };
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
