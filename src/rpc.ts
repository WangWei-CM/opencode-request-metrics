import { Rpc } from "@opencode/plugin/rpc"

export const Preferences = Rpc.define({
  id: "request-metrics.preferences",
  methods: {
    update: {
      input: { type: "object", properties: { sessionID: { type: "string" }, hundredths: { type: "integer", minimum: 0 }, toolsExpanded: { type: "boolean" }, cacheHitCurve: { type: "boolean" }, initialize: { type: "boolean" } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { hundredths: { type: "integer", minimum: 0 }, toolsExpanded: { type: "boolean" }, cacheHitCurve: { type: "boolean" } }, required: ["hundredths", "toolsExpanded", "cacheHitCurve"], additionalProperties: false },
    },
  },
  events: {},
})

const guardStatus = {
  type: "object", properties: {
    providerID: { type: "string" }, modelID: { type: "string" }, available: { type: "boolean" }, enabled: { type: "boolean" },
    minMinutes: { type: "integer", minimum: 1 }, maxMinutes: { type: "integer", minimum: 1 }, highDelayStep: { type: "boolean" },
    blocked: { type: "boolean" }, strikes: { type: "integer", minimum: 0 }, until: { type: "number", minimum: 0 },
    phase: { type: "string", enum: ["closed", "cooldown", "trial"] }, probing: { type: "boolean" },
    leader: { type: "string" }, waiting: { type: "integer", minimum: 0 }, recent: { type: "integer", minimum: 0, maximum: 5 }, bad: { type: "integer", minimum: 0, maximum: 5 },
    trialSamples: { type: "integer", minimum: 0, maximum: 5 }, trialBad: { type: "integer", minimum: 0, maximum: 5 },
  }, required: ["providerID", "modelID", "available", "enabled", "minMinutes", "maxMinutes", "highDelayStep", "blocked", "strikes", "until", "phase", "probing", "waiting", "recent", "bad", "trialSamples", "trialBad"], additionalProperties: false,
} as const

export const CacheGuard = Rpc.define({
  id: "request-metrics.cache-guard",
  methods: { get: {
    input: { type: "object", properties: { sessionID: { type: "string" }, providerID: { type: "string" }, modelID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
    output: guardStatus,
  }, update: {
    input: { type: "object", properties: { providerID: { type: "string", minLength: 1 }, modelID: { type: "string", minLength: 1 }, enabled: { type: "boolean" }, minMinutes: { type: "integer", minimum: 1 }, maxMinutes: { type: "integer", minimum: 1 }, highDelayStep: { type: "boolean" } }, required: ["providerID", "modelID"], additionalProperties: false },
    output: guardStatus,
  }, thread: {
    input: { type: "object", properties: { sessionID: { type: "string" }, unrestricted: { type: "boolean" } }, required: ["sessionID"], additionalProperties: false },
    output: { type: "object", properties: { sessionID: { type: "string" }, unrestricted: { type: "boolean" }, inherited: { type: "boolean" } }, required: ["sessionID", "unrestricted", "inherited"], additionalProperties: false },
  } },
  events: { updated: { schema: guardStatus } },
})

// The installed /goal plugin publishes this RPC, rather than session metadata.
export const GoalStatus = Rpc.define({
  id: "opencode.goal",
  methods: { get: {
    input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
    output: { anyOf: [{ type: "null" }, { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: true }] },
  } }, events: {},
})

export const Channels = Rpc.define({
  id: "request-metrics.channels",
  methods: {
    get: {
      input: { type: "object", properties: {
        sessionID: { type: "string" }, responseIDs: { type: "array", items: { type: "string" }, maxItems: 500 },
        requests: { type: "array", maxItems: 500, items: { type: "object", properties: {
          responseID: { type: "string" }, provider: { type: "string" }, model: { type: "string" }, created: { type: "number", minimum: 0 },
          input: { type: "integer", minimum: 0 }, output: { type: "integer", minimum: 0 }, reasoning: { type: "integer", minimum: 0 }, cacheRead: { type: "integer", minimum: 0 },
        }, required: ["responseID", "provider", "model", "created", "input", "output", "reasoning", "cacheRead"], additionalProperties: false } },
      }, required: ["sessionID", "responseIDs"], additionalProperties: false },
      output: { type: "object", additionalProperties: { type: "string" } },
    },
  },
  events: {
    updated: { schema: { type: "object", properties: { sessionID: { type: "string" }, responseID: { type: "string" }, channel: { type: "string" } }, required: ["sessionID", "responseID", "channel"], additionalProperties: false } },
  },
})

const cacheComparison = {
  type: "object", properties: {
    status: { type: "string", enum: ["estimated", "first", "model-changed", "context-changed", "input-shrank", "unknown"] },
    previousMessageID: { type: "string" }, previousInput: { type: "number", minimum: 0 },
    addedInput: { type: "number" }, reusedRate: { type: "number", minimum: 0, maximum: 1 }, lostInput: { type: "number", minimum: 0 },
    globalInputsUnchanged: { type: "boolean" }, retainedMessages: { type: "integer", minimum: 0 },
    basis: { type: "string", enum: ["retained-prefix"] },
    retainedInput: { type: "number", minimum: 0 }, retainedLower: { type: "number", minimum: 0 }, retainedUpper: { type: "number", minimum: 0 },
    reuseLower: { type: "number", minimum: 0, maximum: 1 }, reuseUpper: { type: "number", minimum: 0, maximum: 1 },
    estimateSamples: { type: "integer", minimum: 0 }, validationSamples: { type: "integer", minimum: 0 }, estimateError: { type: "number", minimum: 0 },
    estimateReason: { type: "string", enum: ["features-missing", "uncalibrated", "uncertain", "inconsistent", "opaque", "no-prefix", "format-changed"] },
    unavailableReason: { type: "string", enum: ["current-input", "current-cache", "cache-exceeds-input", "previous-input", "current-prompt", "previous-prompt", "both-prompts"] },
  }, required: ["status"], additionalProperties: false,
} as const

export const CacheReuse = Rpc.define({
  id: "request-metrics.cache-reuse",
  methods: { get: {
    input: { type: "object", properties: {
      sessionID: { type: "string" }, messageIDs: { type: "array", items: { type: "string" }, maxItems: 500 },
    }, required: ["sessionID", "messageIDs"], additionalProperties: false },
    output: { type: "object", additionalProperties: cacheComparison },
  } },
  events: { updated: { schema: {
    type: "object", properties: { sessionID: { type: "string" }, messageID: { type: "string" }, comparison: cacheComparison },
    required: ["sessionID", "messageID", "comparison"], additionalProperties: false,
  } } },
})
