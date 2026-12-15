import { guardResult, initialGuard, type GuardReason } from "./guard-policy.ts"
import type { Usage } from "./metrics.ts"
import type { CacheComparison } from "./cache-reuse.ts"

export interface Config {
  enabled: boolean
  minMinutes: number
  maxMinutes: number
  highDelayStep: boolean
}

export type GuardConfig = Config

export interface Permit {
  probeToken?: number
  warmup?: boolean
  generation?: number
}

export interface Candidate {
  hasGoal: boolean
  isSubagent: boolean
  unrestricted?: boolean
}

export interface Status extends Config {
  blocked: boolean
  phase: "closed" | "cooldown" | "trial"
  trialSamples: number
  trialBad: number
  probing: boolean
  strikes: number
  /** Global eligibility time; followers still wait while a probe is in flight. */
  until: number
  leader?: string
  waiting: number
  recent: number
  bad: number
  pendingMinutes: number
  probeInFlight: boolean
  epoch: number
  generation: number
  reason: GuardReason
  lastMessageID?: string
  hitRate?: number
  cost?: number
}

const minute = 60_000
const dedupLimit = 2_048
const defaults: Config = { enabled: false, minMinutes: 1, maxMinutes: 5, highDelayStep: false }

function validate(config: Config): Config {
  if (typeof config.enabled !== "boolean") throw new TypeError("enabled must be a boolean")
  if (typeof config.highDelayStep !== "boolean") throw new TypeError("highDelayStep must be a boolean")
  if (!Number.isSafeInteger(config.minMinutes) || config.minMinutes <= 0
    || !Number.isSafeInteger(config.maxMinutes) || config.maxMinutes <= 0
    || config.minMinutes > config.maxMinutes) {
    throw new RangeError("minutes must be positive integers with minMinutes <= maxMinutes")
  }
  return config
}

interface Waiter {
  sessionID: string
  owner?: symbol
  resolve: (value: Permit) => void
}

/** One instance belongs to one providerID + modelID, shared by every session. */
export class ModelGuard {
  private config: Config
  private blocked = false
  private phase: Status["phase"] = "closed"
  private trialSamples = 0
  private trialBad = 0
  private strikes = 0
  private until = 0
  private scheduledAt = 0
  private leader?: string
  private leaderOwner?: symbol
  private flight?: { sessionID: string; owner?: symbol; token: number; warmup?: boolean }
  private epoch = 0
  private generation = 0
  private warmedSessionIDs = new Set<string>()
  private candidates = new Map<string, Candidate>()
  private history: boolean[] = []
  private seen = new Set<string>()
  private waiters: Waiter[] = []
  private timer?: ReturnType<typeof setTimeout>
  private readonly notify?: (status: Status) => void
  private detail: Pick<Status, "reason" | "lastMessageID" | "hitRate" | "cost"> = { reason: "ready" }

  constructor(initialConfig: Partial<Config> = {}, notify?: (status: Status) => void) {
    this.notify = notify
    this.config = validate({ ...defaults, ...initialConfig })
    if (!this.config.enabled) this.detail.reason = "disabled"
  }

  configure(patch: Partial<Config>): Status {
    const config = validate({ ...this.config, ...patch })
    const rangeChanged = config.minMinutes !== this.config.minMinutes || config.maxMinutes !== this.config.maxMinutes
      || config.highDelayStep !== this.config.highDelayStep
    const changed = rangeChanged || config.enabled !== this.config.enabled
    if (!changed) return this.snapshot()
    if (this.config.enabled && !config.enabled) {
      // Enabled admissions from before a disable/enable cycle must also become stale.
      this.generation++
      this.warmedSessionIDs.clear()
    }
    this.config = config
    if (!config.enabled) {
      this.clear("disabled")
    } else if (this.blocked) {
      if (rangeChanged && this.phase === "cooldown") this.until = this.scheduledAt + this.delay() * minute
      this.pump()
    } else {
      this.detail.reason = "ready"
    }
    return this.changed()
  }

  /** Settlements are synchronous. A stale token can neither recover nor retrip the guard. */
  result(input: {
    sessionID: string
    messageID: string
    tokens?: Usage
    cacheComparison?: CacheComparison
    hundredths: number
    exempt?: boolean | "first" | "subagent"
    probeToken?: number
    warmup?: boolean
    generation?: number
  }): Status {
    if (input.generation !== undefined && input.generation !== this.generation) return this.snapshot()
    if (this.seen.has(input.messageID)) return this.snapshot()
    if (this.config.enabled && this.blocked) {
      if (!this.flight || this.flight.token !== input.probeToken || this.flight.sessionID !== input.sessionID) {
        return this.snapshot()
      }
    } else if (input.probeToken !== undefined) {
      return this.snapshot()
    }
    // An ignored observation from another plugin location must not consume the
    // ID before the probe owner supplies the same settlement with its token.
    this.seen.add(input.messageID)
    if (this.seen.size > dedupLimit) this.seen.delete(this.seen.values().next().value!)
    if (!this.config.enabled) return this.snapshot()

    const exempt = input.exempt || input.warmup || this.flight?.warmup
    const value = guardResult(initialGuard(), {
      id: input.messageID,
      tokens: input.tokens,
      cacheComparison: input.cacheComparison,
      exemption: typeof exempt === "string" ? exempt : exempt ? "first" : undefined,
    }, input.hundredths)
    const known = value.hitRate !== undefined && Number.isFinite(value.hitRate)
      && value.cost !== undefined && Number.isFinite(value.cost)
    if (!known && !exempt) value.reason = "unknown"
    this.detail = { reason: value.reason, lastMessageID: input.messageID, hitRate: value.hitRate, cost: value.cost }

    if (this.blocked) {
      this.flight = undefined
      // The elected session keeps the trial across tool calls and plugin locations.
      if (!exempt && known) {
        this.trialSamples++
        if (value.reason === "low-cache") this.trialBad++
        if (this.trialBad >= 2) {
          this.strikes++
          this.schedule()
        } else if (this.trialSamples === 5) {
          this.clear("healthy")
        }
      }
    } else if (!exempt && known) {
      // Healthy and cheap calls occupy the window, but never erase it.
      this.history.push(value.reason === "low-cache")
      if (this.history.length > 5) this.history.shift()
      if (this.history.filter(Boolean).length >= 2) {
        this.blocked = true
        this.strikes = 1
        this.schedule()
      }
    }
    this.pump()
    return this.changed()
  }

  enter(sessionID: string, ownerSymbol?: symbol, candidate?: Candidate): Promise<Permit> {
    if (candidate?.unrestricted) this.updateCandidate(sessionID, candidate)
    else if (candidate) this.candidates.set(sessionID, { ...candidate })
    if (!this.config.enabled) return Promise.resolve({ generation: -1 })
    if (this.candidates.get(sessionID)?.unrestricted) {
      const permit = this.admitUnrestricted(sessionID, ownerSymbol)
      this.changed()
      return Promise.resolve(permit)
    }
    if (!this.blocked) {
      const permit = this.admit(sessionID)
      this.changed()
      return Promise.resolve(permit)
    }
    const promise = new Promise<Permit>((resolve) => {
      this.waiters.push({ sessionID, owner: ownerSymbol, resolve })
    })
    this.pump()
    this.changed()
    return promise
  }

  /** Whether a retry can reuse an admission without entering the guard again. */
  validPermit(sessionID: string, permit: Permit): boolean {
    if (!this.config.enabled) return permit.generation === -1 && permit.probeToken === undefined
    if (permit.generation !== this.generation) return false
    if (!this.blocked) return permit.probeToken === undefined
    return this.flight !== undefined && this.flight.sessionID === sessionID
      && this.flight.token === permit.probeToken
  }

  /** Runtime metadata changes also release calls already waiting when a thread is unrestricted. */
  updateCandidate(sessionID: string, candidate: Candidate): void {
    this.candidates.set(sessionID, { ...candidate })
    if (candidate.unrestricted) {
      const released = this.waiters.filter((waiter) => waiter.sessionID === sessionID)
      this.waiters = this.waiters.filter((waiter) => waiter.sessionID !== sessionID)
      for (const waiter of released) {
        waiter.resolve(this.config.enabled ? this.admitUnrestricted(sessionID, waiter.owner) : { generation: -1 })
      }
    }
    this.pump()
    this.changed()
  }

  endSession(sessionID: string, completed = false): void {
    const recover = completed && this.leader === sessionID && this.phase === "trial"
      && ((this.trialSamples === 4 && this.trialBad <= 1)
        || (this.trialSamples === 3 && this.trialBad === 0))
    this.release((waiter) => waiter.sessionID === sessionID,
      this.flight?.sessionID === sessionID, this.leader === sessionID, recover)
  }

  /** Unloading one plugin location must not release another location's waiters. */
  releaseOwner(ownerSymbol: symbol): void {
    this.release((waiter) => waiter.owner === ownerSymbol, this.flight?.owner === ownerSymbol,
      this.leader !== undefined && this.leaderOwner === ownerSymbol)
  }

  snapshot(): Status {
    return {
      ...this.config,
      blocked: this.blocked,
      phase: this.phase,
      trialSamples: this.trialSamples,
      trialBad: this.trialBad,
      probing: this.flight !== undefined,
      strikes: this.strikes,
      until: this.until,
      ...(this.leader === undefined ? {} : { leader: this.leader }),
      waiting: this.waiters.length,
      recent: this.history.length,
      bad: this.history.filter(Boolean).length,
      pendingMinutes: this.phase === "cooldown" ? this.delay() : 0,
      probeInFlight: this.flight !== undefined,
      epoch: this.epoch,
      generation: this.generation,
      ...this.detail,
    }
  }

  /** Restore drops ownership and trial counts together, so different sessions never share a trial. */
  serialize(): Status & { history: boolean[]; warmedSessionIDs: string[] } {
    const { leader: _leader, ...status } = this.snapshot()
    return { ...status, waiting: 0, probing: false, probeInFlight: false,
      history: [...this.history], warmedSessionIDs: [...this.warmedSessionIDs] }
  }

  restore(snapshot: Partial<Status> & { history?: readonly boolean[]; warmedSessionIDs?: readonly string[] }): Status {
    const config = validate({
      enabled: snapshot.enabled ?? this.config.enabled,
      minMinutes: snapshot.minMinutes ?? this.config.minMinutes,
      maxMinutes: snapshot.maxMinutes ?? this.config.maxMinutes,
      highDelayStep: snapshot.highDelayStep ?? this.config.highDelayStep,
    })
    this.clear(config.enabled ? "ready" : "disabled")
    this.config = config
    this.epoch = Math.max(this.epoch, Number.isSafeInteger(snapshot.epoch) && snapshot.epoch! >= 0 ? snapshot.epoch! : 0) + 1
    this.generation = Number.isSafeInteger(snapshot.generation) && snapshot.generation! >= 0
      ? snapshot.generation! : snapshot.blocked ? 1 : 0
    this.warmedSessionIDs = new Set((snapshot.warmedSessionIDs ?? []).filter((id) => typeof id === "string"))
    if (config.enabled) {
      this.history = (snapshot.history ?? []).filter((entry) => typeof entry === "boolean").slice(-5)
      if (snapshot.blocked) {
        this.blocked = true
        this.phase = snapshot.phase === "trial" ? "trial" : "cooldown"
        this.strikes = Number.isSafeInteger(snapshot.strikes) && snapshot.strikes! > 0
          ? snapshot.strikes! : 1
        this.until = typeof snapshot.until === "number" && Number.isFinite(snapshot.until) && snapshot.until >= 0
          ? snapshot.until : Date.now() + this.delay() * minute
        this.scheduledAt = this.until - this.delay() * minute
        this.detail.reason = "low-cache"
      }
    }
    return this.changed()
  }

  private delay(): number {
    return Math.min(this.config.maxMinutes, this.config.minMinutes + this.strikes - 1)
      * (this.config.highDelayStep ? 2 : 1)
  }

  private schedule(): void {
    this.phase = "cooldown"
    this.trialSamples = 0
    this.trialBad = 0
    this.scheduledAt = Date.now()
    this.until = this.scheduledAt + this.delay() * minute
    this.leader = undefined
    this.leaderOwner = undefined
    this.generation++
    this.warmedSessionIDs.clear()
  }

  private clear(reason: GuardReason): void {
    this.cancelTimer()
    this.blocked = false
    this.phase = "closed"
    this.trialSamples = 0
    this.trialBad = 0
    this.strikes = 0
    this.until = 0
    this.scheduledAt = 0
    this.leader = undefined
    this.leaderOwner = undefined
    this.flight = undefined
    this.history = []
    this.detail = reason === "healthy" ? { ...this.detail, reason } : { reason }
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) waiter.resolve(reason === "healthy" ? this.admit(waiter.sessionID) : { generation: -1 })
  }

  private release(matches: (waiter: Waiter) => boolean, cancelFlight: boolean, cancelLeader: boolean,
    recover = false): void {
    const removed = this.waiters.filter(matches)
    if (!removed.length && !cancelFlight && !cancelLeader) return
    this.waiters = this.waiters.filter((waiter) => !matches(waiter))
    for (const waiter of removed) waiter.resolve({})
    if (cancelFlight) this.flight = undefined
    if (cancelFlight || cancelLeader) {
      this.leader = undefined
      this.leaderOwner = undefined
      this.trialSamples = 0
      this.trialBad = 0
    }
    if (recover) this.clear("healthy")
    this.pump()
    this.changed()
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private wake(at: number): void {
    // Node clamps oversized delays to 1ms; chunk long, valid minute ranges instead.
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.pump()
      this.changed()
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now())))
    this.timer.unref?.()
  }

  private pump(): void {
    this.cancelTimer()
    if (!this.blocked || this.flight || !this.waiters.length) return
    if (Date.now() < this.until) {
      this.wake(this.until)
      return
    }
    if (this.leader === undefined) {
      // Pick among sessions, not queue entries: duplicate plugin waiters get no extra votes.
      const candidates = new Map<string, { waiter: Waiter; priority: number }>()
      for (const waiter of this.waiters) {
        const candidate = this.candidates.get(waiter.sessionID)
        const priority = candidate?.unrestricted ? 0 : candidate?.isSubagent ? 3 : candidate?.hasGoal ? 1 : 2
        const previous = candidates.get(waiter.sessionID)
        if (!previous || priority < previous.priority) candidates.set(waiter.sessionID, { waiter, priority })
      }
      const priority = Math.min(...[...candidates.values()].map((candidate) => candidate.priority))
      const tied = [...candidates.values()].filter((candidate) => candidate.priority === priority)
      const { waiter } = tied[Math.floor(Math.random() * tied.length)]
      this.leader = waiter.sessionID
      this.leaderOwner = waiter.owner
    }
    this.phase = "trial"
    const index = this.waiters.findIndex((waiter) => waiter.sessionID === this.leader)
    if (index < 0) return
    const [waiter] = this.waiters.splice(index, 1)
    // Ownership belongs to the current call; migration never resets the session's samples.
    this.leaderOwner = waiter.owner
    const token = ++this.epoch
    const permit = this.admit(waiter.sessionID)
    this.flight = { sessionID: waiter.sessionID, owner: waiter.owner, token, warmup: permit.warmup }
    waiter.resolve({ ...permit, probeToken: token })
  }

  private admit(sessionID: string): Permit {
    const warmup = this.generation > 0 && !this.warmedSessionIDs.has(sessionID)
    if (warmup) this.warmedSessionIDs.add(sessionID)
    return { generation: this.generation, ...(warmup ? { warmup: true } : {}) }
  }

  private admitUnrestricted(sessionID: string, owner?: symbol): Permit {
    if (!this.blocked) return this.admit(sessionID)
    if (this.leader === undefined || (this.leader !== sessionID && !this.candidates.get(this.leader)?.unrestricted)) {
      // A limited probe may still execute, but its abandoned token can never settle this new trial.
      this.flight = undefined
      this.trialSamples = 0
      this.trialBad = 0
      this.leader = sessionID
      this.leaderOwner = owner
    }
    const permit = this.admit(sessionID)
    if (this.leader === sessionID && !this.flight) {
      this.leaderOwner = owner
      this.cancelTimer()
      this.phase = "trial"
      const token = ++this.epoch
      this.flight = { sessionID, owner, token, warmup: permit.warmup }
      return { ...permit, probeToken: token }
    }
    return permit
  }

  private changed(): Status {
    const status = this.snapshot()
    this.notify?.(status)
    return status
  }
}
