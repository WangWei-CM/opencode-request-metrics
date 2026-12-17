import { createEffect, createMemo, createSignal, For, mapArray, onCleanup, onMount, Show, untrack } from "solid-js"
import { Portal } from "solid-js/web"
import { Schema } from "effect"
import { Command, MenuItem, Panel, Plugin, Slot, Store, Style, type MountedSession } from "@opencode/plugin/gui"
import { billingDetail, cost, count, decimal, defaultMultiplier, dollars, metric, percent, performanceColor, requests, stepMultiplier, type RequestMetric } from "./metrics"
import { Annotations } from "./annotations"
import { CacheGuard, CacheReuse, Channels, Preferences } from "./rpc"
import { createRequestFeed } from "./request-feed"
import { CacheRail } from "./cache-rail"
import { storedSettings, type SessionSettings } from "./settings"
import type { LogRequest } from "./provider-log"
import { cacheComparisonDetail, type CacheComparison } from "./cache-reuse"

const thresholds = "绿 → 黄 → 红：首字 10 / 20 秒；用时 30 / 50 秒；速度 30 / 15 t/s；缓存命中 90 / 80%。数值在阈值之间连续变色。"
type FeedEntry = { sessionID: string; sessionTitle: string; hundredths: number; metric: RequestMetric }

export default Plugin.define({
  stores: {
    billing: Store.session(Schema.Struct({ hundredths: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }), { hundredths: defaultMultiplier }),
    appearance: Store.global(Schema.Struct({ cacheHitCurve: Schema.Boolean }), { cacheHitCurve: true }),
  },
  setup(ctx) {
    const panelKey = `${ctx.id}:requests`
    const open = (session: MountedSession) => ctx.layout.open(panelKey, session)
    const [pending, setPending] = createSignal<Record<string, Partial<SessionSettings>>>({})
    const [railRefresh, setRailRefresh] = createSignal(0)
    const [saveErrors, setSaveErrors] = createSignal<Record<string, boolean>>({})
    const migrated = new Set<string>()
    const settings = (session: MountedSession) => ({
      hundredths: ctx.stores.billing(session).value?.hundredths ?? defaultMultiplier,
      toolsExpanded: true,
      cacheGuardUnrestricted: false,
      ...storedSettings(session.server.data.session.get(session.id)?.metadata),
      ...pending()[session.key],
    })
    const multiplier = (session: MountedSession) => settings(session).hundredths
    function savePreferences(session: MountedSession, patch: Partial<SessionSettings>, initialize = false) {
      const key = session.key
      setPending((old) => ({ ...old, [key]: { ...old[key], ...patch } }))
      setSaveErrors((old) => ({ ...old, [key]: false }))
      return session.server.client.rpc(Preferences).update({ sessionID: session.id, ...patch, initialize }, { location: session.location })
        .then(async () => {
          const saved = await session.server.client.session.get({ sessionID: session.id })
          session.server.data.session.remember(saved)
          setPending((old) => {
            const next = { ...old }, local = { ...old[key] }
            for (const name of Object.keys(patch) as (keyof SessionSettings)[]) if (local[name] === patch[name]) delete local[name]
            if (Object.keys(local).length) next[key] = local
            else delete next[key]
            return next
          })
        })
        .catch(() => { setSaveErrors((old) => ({ ...old, [key]: true })); migrated.delete(key) })
    }

    function useComparisons(session: () => MountedSession, values: () => readonly RequestMetric[], active = () => true) {
      const signature = createMemo(() => JSON.stringify(values().map(({ id, state, input, cacheComparison }) => ({ id, state, input, cacheComparison }))))
      const [saved, setSaved] = createSignal<{ key: string; values: Record<string, CacheComparison> }>({ key: "", values: {} })
      createEffect(() => {
        if (!active()) return
        const current = session()
        const metrics = JSON.parse(signature()) as Pick<RequestMetric, "id" | "cacheComparison">[]
        const previous = untrack(saved)
        const comparisons = Object.fromEntries(metrics.flatMap((metric) => {
          const comparison = metric.cacheComparison ?? (previous.key === current.key ? previous.values[metric.id] : undefined)
          return comparison ? [[metric.id, comparison]] : []
        })) as Record<string, CacheComparison>
        setSaved({ key: current.key, values: comparisons })
        const missing = [...new Set(metrics.filter((metric) => !comparisons[metric.id]).map((metric) => metric.id))]
        if (!current.location || !missing.length) return
        const controller = new AbortController()
        const allowed = new Set(metrics.map((metric) => metric.id))
        void (async () => {
          for (let index = 0; index < missing.length; index += 500) {
            try {
              const found = await current.server.client.rpc(CacheReuse).get({ sessionID: current.id, messageIDs: missing.slice(index, index + 500) },
                { location: current.location, signal: controller.signal }) as Record<string, CacheComparison>
              if (controller.signal.aborted) return
              setSaved((old) => ({ key: current.key, values: { ...Object.fromEntries(Object.entries(found).filter(([id]) => allowed.has(id))), ...old.values } }))
            } catch { if (controller.signal.aborted) return }
          }
        })()
        onCleanup(() => controller.abort())
      })
      createEffect(() => {
        if (!active()) return
        const current = session()
        const stop = current.server.client.rpc(CacheReuse).events.on("updated", (event) => {
          const data = event.data as { sessionID: string; messageID: string; comparison: CacheComparison }
          if (data.sessionID !== current.id || session().key !== current.key || !values().some((value) => value.id === data.messageID)) return
          setSaved((old) => ({ key: current.key, values: { ...(old.key === current.key ? old.values : {}), [data.messageID]: data.comparison } }))
        })
        onCleanup(stop)
      })
      return createMemo(() => saved().key === session().key ? saved().values : {})
    }

    function useValues(session: () => MountedSession, active: () => boolean) {
      // Each message owns its reactive metric. Streaming one reply must not
      // re-read the content and tool metadata of every completed request.
      const metrics = mapArray(() => {
        if (!active()) return []
        const current = session()
        const messages = current.server.data.session.message.list(current.id)
        const revertID = current.server.data.session.get(current.id)?.revert?.messageID
        const boundary = revertID ? messages.findIndex((message) => message.id === revertID) : -1
        return (boundary >= 0 ? messages.slice(0, boundary) : messages).filter((message) => message.type === "assistant")
      }, (message) => createMemo(() => metric(message)))
      const raw = createMemo(() => metrics().map((value) => value())
        .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id)))
      const comparisons = useComparisons(session, raw, active)
      const ids = createMemo(() => JSON.stringify([...new Set(raw().flatMap((value) => value.responseID ? [value.responseID] : []))]))
      const lookups = createMemo(() => JSON.stringify(raw().flatMap((value) => value.responseID && value.input !== undefined
        && value.output !== undefined && value.reasoning !== undefined && value.cacheRead !== undefined
        ? [{ responseID: value.responseID, provider: value.provider, model: value.model, created: value.created,
          input: value.input, output: value.output, reasoning: value.reasoning, cacheRead: value.cacheRead }] : [])))
      const [live, setLive] = createSignal<Record<string, string>>({})
      const [stored, setStored] = createSignal<{ key: string; channels: Record<string, string> }>()
      createEffect(() => {
        if (!active()) return
        const current = session()
        const responseIDs = JSON.parse(ids()) as string[]
        const requests = JSON.parse(lookups()) as LogRequest[]
        const location = current.location
        const client = current.server.client
        if (!location || !responseIDs.length) return
        const controller = new AbortController()
        let retry: ReturnType<typeof setTimeout> | undefined
        onCleanup(() => { controller.abort(); clearTimeout(retry) })
        const load = async (retried = false) => {
          const channels: Record<string, string> = {}
          try {
            for (let index = 0; index < responseIDs.length; index += 500) {
              const batch = responseIDs.slice(index, index + 500)
              Object.assign(channels, await client.rpc(Channels).get({ sessionID: current.id, responseIDs: batch,
                requests: requests.filter((entry) => batch.includes(entry.responseID)) }, { location, signal: controller.signal }))
            }
            if (!controller.signal.aborted) setStored({ key: current.key, channels })
            // A finished response can arrive just before the provider commits its usage log.
            if (!retried && !controller.signal.aborted && requests.some((entry) => !channels[entry.responseID] && Date.now() - entry.created < 5 * 60_000)) {
              retry = setTimeout(() => { void load(true) }, 5000)
            }
          } catch { /* The GUI remains usable when the server extension is unavailable. */ }
        }
        void load()
      })
      createEffect(() => {
        if (!active()) return
        const current = session()
        const client = current.server.client
        const key = current.key
        setLive({})
        const stop = client.rpc(Channels).events.on("updated", (event) => {
          const data = event.data as { sessionID: string; responseID: string; channel: string }
          if (data.sessionID === current.id && key === session().key) {
            const allowed = new Set(raw().flatMap((value) => value.responseID ? [value.responseID] : []))
            if (allowed.has(data.responseID)) setLive((old) => ({ ...Object.fromEntries(Object.entries(old).filter(([id]) => allowed.has(id))), [data.responseID]: data.channel }))
          }
        })
        onCleanup(stop)
      })
      return createMemo(() => raw().map((value) => ({ ...value, cacheComparison: comparisons()[value.id] ?? value.cacheComparison, channel: value.channel ?? (value.responseID
        ? live()[value.responseID] ?? (stored()?.key === session().key ? stored()?.channels[value.responseID] : undefined)
        : undefined) })))
    }

    function Multiplier(props: { session: MountedSession }) {
      const store = () => ctx.stores.billing(props.session)
      const adjust = (direction: -1 | 1) => {
        const hundredths = stepMultiplier(multiplier(props.session), direction)
        store().update((draft) => { draft.hundredths = hundredths })
        void savePreferences(props.session, { hundredths })
      }
      return <div class="rm-multiplier" title={saveErrors()[props.session.key] ? "保存会话设置失败，请再次调整重试。" : "倍率保存在当前会话数据中，切换后仍保留；历史费用随倍率重算，每步 0.01。"}>
        <span>计费倍率</span><output aria-label="本会话计费倍率">{(multiplier(props.session) / 100).toFixed(2)}</output>
        <span class="rm-stepper">
          <button type="button" aria-label="增加倍率 0.01" disabled={!store().ready()} onClick={() => adjust(1)}>▴</button>
          <button type="button" aria-label="减少倍率 0.01" disabled={!store().ready() || multiplier(props.session) === 0} onClick={() => adjust(-1)}>▾</button>
        </span>
      </div>
    }

    function SessionMetrics(props: { session: MountedSession; active: boolean }) {
      let anchor!: HTMLSpanElement
      const [left, setLeft] = createSignal<HTMLElement>()
      const list = useValues(() => props.session, () => props.active)
      createEffect(() => {
        const session = props.session
        const info = session.server.data.session.get(session.id)
        const legacy = ctx.stores.billing(session)
        const saved = storedSettings(info?.metadata)
        const local = pending()[session.key]
        if (local && Object.entries(local).every(([key, value]) => saved[key as keyof SessionSettings] === value)) {
          setPending((old) => { const next = { ...old }; delete next[session.key]; return next })
        }
        if (!info || !legacy.ready() || migrated.has(session.key)) return
        migrated.add(session.key)
        const patch: Partial<SessionSettings> = {
          ...(saved.hundredths === undefined ? { hundredths: local?.hundredths ?? legacy.value?.hundredths ?? defaultMultiplier } : {}),
          ...(saved.toolsExpanded === undefined ? { toolsExpanded: local?.toolsExpanded ?? true } : {}),
        }
        if (Object.keys(patch).length) void savePreferences(session, patch, true)
      })
      onMount(() => {
        let target: HTMLElement | undefined
        let frame = 0
        const mount = () => {
          frame = 0
          const location = anchor.closest(".session-header-layout")?.querySelector(".session-header-location")
          if (!location) return
          if (target?.parentElement === location) return
          target?.remove()
          target = document.createElement("div")
          target.className = "rm-header-left-mount"
          location.prepend(target)
          setLeft(target)
        }
        const schedule = () => { if (!frame) frame = requestAnimationFrame(mount) }
        const header = anchor.closest(".session-header-layout")
        const observer = new MutationObserver(() => { if (!target?.isConnected) schedule() })
        if (header) observer.observe(header, { childList: true, subtree: true })
        createEffect(() => { void props.active; void props.session.key; schedule() })
        schedule()
        onCleanup(() => { observer.disconnect(); cancelAnimationFrame(frame); target?.remove() })
      })
      return <span class="rm-session-anchor" ref={anchor!}>
        <Show when={left()}>{(target) => <Portal mount={target()}><Multiplier session={props.session} /><button class="rm-tools-toggle" type="button" title="仅展开或折叠“使用 X 个工具”分组；文件修改与执行详情可单独展开。" aria-expanded={settings(props.session).toolsExpanded} onClick={() => void savePreferences(props.session, { toolsExpanded: !settings(props.session).toolsExpanded })}>{settings(props.session).toolsExpanded ? "折叠工具组" : "展开工具组"}</button></Portal>}</Show>
        <Annotations anchor={anchor!} active={props.active} values={list()} multiplier={multiplier(props.session)} toolsExpanded={settings(props.session).toolsExpanded} />
        <CacheRail session={props.session} anchor={anchor!} active={props.active} refresh={railRefresh()} curve={ctx.stores.appearance.value.cacheHitCurve} />
      </span>
    }

    function Row(props: { entry: FeedEntry; other: boolean }) {
      const value = () => props.entry.metric
      const color = (kind: "ttft" | "duration" | "tps" | "hitRate", amount: number | undefined) => props.other ? "var(--rm-muted)" : performanceColor(kind, amount)
      return <div role="row" class="rm-request" classList={{ "rm-other": props.other }}>
        <div role="cell" class="rm-request-identity" title={`${props.entry.sessionTitle || props.entry.sessionID}\n${value().provider}/${value().model}\n${value().id}`}>
          <div class="rm-model">{value().model}</div>
          <div class="rm-meta"><time dateTime={new Date(value().created).toISOString()}>{new Date(value().created).toLocaleTimeString()}</time><span classList={{ "rm-error": value().state === "error" }}>{value().state === "running" ? "生成中" : value().state === "error" ? "失败" : "完成"}</span><span>{props.other ? props.entry.sessionTitle || props.entry.sessionID : "本会话"}</span></div>
          <div class="rm-row-tokens" title={`总输入 ${count(value().input)}\n普通输入 ${count(value().uncached)}\n缓存读取 ${count(value().cacheRead)}\n缓存写入 ${count(value().cacheWrite)}\n输出 ${count(value().output)}\n思考 ${count(value().reasoning)}\n\n${cacheComparisonDetail(value().cacheComparison)}`}>缓存丢失 {count(value().cacheComparison?.lostInput)} · 入 {count(value().input)} · 出 {count(value().output)} · 读 {count(value().cacheRead)}</div>
        </div>
        <div role="cell" class="rm-cost" title={billingDetail(value(), props.entry.hundredths)}><div>{dollars(cost(value(), props.entry.hundredths))}</div><div class="rm-row-channel" title={value().channel ?? "渠道未知"}>{value().channel ?? "—"}</div></div>
        <div role="cell" class="rm-row-performance" title={thresholds}><div style={{ color: color("ttft", value().ttft) }}>{decimal(value().ttft)}<small> s</small></div><div style={{ color: color("tps", value().tps) }}>{decimal(value().tps)}<small> t/s</small></div></div>
        <div role="cell" class="rm-row-performance" title={thresholds}><div style={{ color: color("duration", value().duration) }}>{decimal(value().duration)}<small> s</small></div><div style={{ color: color("hitRate", value().hitRate) }}>{percent(value().hitRate)}</div></div>
      </div>
    }

    function GuardControl(props: { session: MountedSession; refresh: number }) {
      type Status = { providerID: string; modelID: string; available: boolean; enabled: boolean; minMinutes: number; maxMinutes: number; highDelayStep: boolean; blocked: boolean; strikes: number; until: number; phase: "closed" | "cooldown" | "trial"; probing: boolean; leader?: string; waiting: number; recent: number; bad: number; trialSamples: number; trialBad: number }
      type Thread = { sessionID: string; unrestricted: boolean; inherited: boolean }
      const [status, setStatus] = createSignal<Status>()
      const [thread, setThread] = createSignal<Thread>()
      const [threadSaving, setThreadSaving] = createSignal(false)
      const [threadError, setThreadError] = createSignal("")
      const [now, setNow] = createSignal(Date.now())
      const [unavailable, setUnavailable] = createSignal(false)
      const [saving, setSaving] = createSignal(false)
      const [error, setError] = createSignal("")
      const [minimum, setMinimum] = createSignal("1")
      const [maximum, setMaximum] = createSignal("5")
      const selectedModel = () => props.session.server.data.session.get(props.session.id)?.model
      createEffect(() => {
        const session = props.session
        void props.refresh
        const controller = new AbortController()
        setThread(undefined); setThreadError("")
        void session.server.client.rpc(CacheGuard).thread({ sessionID: session.id }, { location: session.location, signal: controller.signal })
          .then((value) => { if (!controller.signal.aborted) setThread(value as Thread) })
          .catch(() => { if (!controller.signal.aborted) setThreadError("线程设置读取失败") })
        onCleanup(() => controller.abort())
      })
      const saveThread = async (unrestricted: boolean) => {
        const session = props.session
        if (threadSaving()) return
        setThreadSaving(true); setThreadError("")
        try {
          const value = await session.server.client.rpc(CacheGuard).thread({ sessionID: session.id, unrestricted }, { location: session.location })
          if (session.key === props.session.key) setThread(value as Thread)
        } catch { if (session.key === props.session.key) setThreadError("线程设置保存失败") }
        finally { setThreadSaving(false) }
      }
      createEffect(() => {
        const session = props.session
        const model = selectedModel()
        void props.refresh
        const current = session.server.client.rpc(CacheGuard)
        const controller = new AbortController()
        setStatus(undefined)
        setUnavailable(false)
        setError("")
        const accept = (value: Status) => {
          setStatus(value)
          setMinimum(String(value.minMinutes)); setMaximum(String(value.maxMinutes))
        }
        const stop = current.events.on("updated", (event) => {
          const value = event.data as Status
          const currentModel = model ?? status()
          if (value.providerID === currentModel?.providerID && value.modelID === (model?.id ?? status()?.modelID)
            && session.key === props.session.key && !controller.signal.aborted) setStatus(value)
        })
        void current.get({ sessionID: session.id, ...(model ? { providerID: model.providerID, modelID: model.id } : {}) }, { location: session.location, signal: controller.signal })
          .then((value) => { if (!controller.signal.aborted) accept(value as Status) })
          .catch(() => { if (!controller.signal.aborted) setUnavailable(true) })
        onCleanup(() => { controller.abort(); stop() })
      })
      const savedRange = createMemo(() => status() ? `${status()!.minMinutes}:${status()!.maxMinutes}` : "")
      createEffect(() => {
        const value = savedRange()
        if (value) { const [min, max] = value.split(":"); setMinimum(min); setMaximum(max) }
      })
      createEffect(() => {
        if (!(status()?.until && status()!.until > Date.now())) return
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        onCleanup(() => clearInterval(timer))
      })
      const remaining = () => Math.max(0, Math.ceil(((status()?.until ?? 0) - now()) / 1000))
      const save = async (patch: { enabled?: boolean; minMinutes?: number; maxMinutes?: number; highDelayStep?: boolean }) => {
        const value = status(), session = props.session
        if (!value?.available || saving()) return
        setSaving(true); setError("")
        try {
          const saved = await session.server.client.rpc(CacheGuard).update({ providerID: value.providerID, modelID: value.modelID, ...patch }, { location: session.location }) as Status
          if (session.key === props.session.key && status()?.modelID === value.modelID && status()?.providerID === value.providerID) setStatus(saved)
        } catch { setError("保存失败，请重试。") }
        finally { setSaving(false) }
      }
      const saveRange = () => {
        const minMinutes = Number(minimum()), maxMinutes = Number(maximum())
        if (!Number.isSafeInteger(minMinutes) || !Number.isSafeInteger(maxMinutes) || minMinutes < 1 || maxMinutes < minMinutes) {
          setError("请输入整数分钟，上限不能小于起始延迟。")
          return
        }
        void save({ minMinutes, maxMinutes })
      }
      const leader = () => status()?.leader
      const message = () => !status()?.available ? "选择模型后可设置"
        : !status()?.enabled ? "已关闭"
        : status()?.phase === "cooldown" && remaining() > 0 ? `第 ${status()!.strikes} 轮 · 等待 ${Math.floor(remaining() / 60)}:${String(remaining() % 60).padStart(2, "0")} · 排队 ${status()!.waiting}`
        : status()?.blocked ? `单线程探测 ${status()!.trialSamples}/5 · 异常 ${status()!.trialBad} · ${leader() === props.session.id ? "本会话" : leader() ? leader()!.slice(-8) : "待选线程"}${status()!.probing ? "生成中" : ""} · 排队 ${status()!.waiting}`
        : `正常 · 最近 ${status()!.recent}/5 · 异常 ${status()!.bad}`
      return <section class="rm-guard" aria-label="缓存止损设置">
        <div class="rm-guard-options"><label title="同一提供商与模型共享；原有上下文复用缓存率低于 60% 且费用超过 $0.01 才算异常。5 次有效调用出现 2 次异常时延迟；无法比较时跳过采样。"><input type="checkbox" checked={status()?.enabled ?? false} disabled={unavailable() || saving() || !status()?.available} onChange={(event) => void save({ enabled: event.currentTarget.checked })} /><strong>低复用缓存延迟</strong></label>
          <label title="延迟步长由 1 分钟改为 2 分钟；默认范围变为 2、4、6、8、10 分钟。"><input type="checkbox" checked={status()?.highDelayStep ?? false} disabled={unavailable() || saving() || !status()?.available} onChange={(event) => void save({ highDelayStep: event.currentTarget.checked })} />高延迟步长 ×2</label>
          <label title="立即放行当前线程及所有后代子会话，跳过共享延迟。"><input type="checkbox" checked={thread()?.unrestricted ?? false} disabled={!thread() || threadSaving()} onChange={(event) => void saveThread(event.currentTarget.checked)} />本线程及子会话不受限<Show when={thread()?.inherited}><span class="rm-meta">（继承）</span></Show></label></div>
        <p class="rm-guard-model">{status()?.available ? `${status()!.providerID} / ${status()!.modelID}` : "尚未选择模型"}</p>
        <div class="rm-guard-range"><label>起始 <input type="number" min="1" step="1" aria-label="模型起始延迟分钟" value={minimum()} onInput={(event) => setMinimum(event.currentTarget.value)} /></label><label>上限 <input type="number" min="1" step="1" aria-label="模型最大延迟分钟" value={maximum()} onInput={(event) => setMaximum(event.currentTarget.value)} /></label><span>分钟</span><button type="button" disabled={saving() || unavailable() || !status()?.available} onClick={saveRange}>保存</button><span class="rm-meta">实际 {Number(minimum()) * (status()?.highDelayStep ? 2 : 1)}–{Number(maximum()) * (status()?.highDelayStep ? 2 : 1)} 分钟</span></div>
        <div class="rm-guard-status" role="status" title="固定一个线程完成 5 次探测，异常不超过 1 次即恢复；第 2 次异常重新等待。">{unavailable() ? "延迟控制连接失败，点击刷新重试" : message()}</div>
        <Show when={error()}><div role="alert">{error()}</div></Show>
        <Show when={threadError()}><div role="alert">{threadError()}</div></Show>
      </section>
    }

    function Detail(props: { session: MountedSession }) {
      type Page = { requests: FeedEntry[]; truncated: boolean; next?: string }
      const rowHeight = 68
      let scroller!: HTMLDivElement
      let frame = 0
      const [refresh, setRefresh] = createSignal(0)
      const [onlyCurrent, setOnlyCurrent] = createSignal(false)
      const [loading, setLoading] = createSignal(false)
      const [feed, setFeed] = createSignal<FeedEntry[]>([])
      const [next, setNext] = createSignal<string>()
      const [feedError, setFeedError] = createSignal(false)
      const [scrollTop, setScrollTop] = createSignal(0)
      const [viewport, setViewport] = createSignal(600)
      const [channels, setChannels] = createSignal<Record<string, string>>({})
      const readerSession = createMemo(() => ({ session: props.session, onlyCurrent: onlyCurrent() }), undefined,
        { equals: (a, b) => a.session.key === b.session.key && a.onlyCurrent === b.onlyCurrent })
      const reader = createMemo(() => createRequestFeed(readerSession().session))
      createEffect(() => {
        const active = reader()
        onCleanup(() => active.dispose())
      })
      let query: { session: MountedSession; reader: ReturnType<typeof createRequestFeed>; onlyCurrent: boolean; controller: AbortController } | undefined
      const loadPage = async (active: NonNullable<typeof query>, cursor?: string, force = false) => {
        if (active.controller.signal.aborted) return
        setLoading(true); setFeedError(false)
        try {
          const result = await active.reader.get({ sessionID: active.session.id, limit: 30,
            onlyCurrent: active.onlyCurrent, ...(cursor ? { cursor } : {}), refresh: force },
          { signal: active.controller.signal }) as Page
          if (active.controller.signal.aborted) return
          setFeed((old) => {
            const entries = new Map((cursor ? old : []).map((entry) => [`${entry.sessionID}:${entry.metric.id}`, entry]))
            for (const entry of result.requests) entries.set(`${entry.sessionID}:${entry.metric.id}`, entry)
            return [...entries.values()]
          })
          setNext(result.next && result.next !== cursor ? result.next : undefined)
        } catch { if (!active.controller.signal.aborted) setFeedError(true) }
        finally { if (!active.controller.signal.aborted) setLoading(false) }
      }
      createEffect(() => {
        const session = props.session
        const version = refresh()
        const controller = new AbortController()
        const active = { session, reader: reader(), onlyCurrent: onlyCurrent(), controller }
        query = active
        setFeed([]); setNext(undefined); setScrollTop(0)
        if (scroller) scroller.scrollTop = 0
        void loadPage(active, undefined, version > 0)
        onCleanup(() => controller.abort())
      })
      createEffect(() => {
        const session = props.session
        setChannels({})
        const stopChannels = session.server.client.rpc(Channels).events.on("updated", (event) => {
          const data = event.data as { sessionID: string; responseID: string; channel: string }
          if (data.sessionID !== session.id || session.key !== props.session.key) return
          const allowed = new Set(feed().filter((entry) => entry.sessionID === session.id).flatMap((entry) => entry.metric.responseID ? [entry.metric.responseID] : []))
          if (allowed.has(data.responseID)) setChannels((old) => ({ ...Object.fromEntries(Object.entries(old).filter(([id]) => allowed.has(id))), [data.responseID]: data.channel }))
        })
        const stopComparisons = session.server.client.rpc(CacheReuse).events.on("updated", (event) => {
          const data = event.data as { sessionID: string; messageID: string; comparison: CacheComparison }
          if (session.key !== props.session.key) return
          setFeed((old) => old.some((entry) => entry.sessionID === data.sessionID && entry.metric.id === data.messageID)
            ? old.map((entry) => entry.sessionID === data.sessionID && entry.metric.id === data.messageID
              ? { ...entry, metric: { ...entry.metric, cacheComparison: data.comparison } } : entry) : old)
        })
        onCleanup(() => { stopChannels(); stopComparisons() })
      })
      const loadedIDs = createMemo(() => new Set(feed().filter((entry) => entry.sessionID === props.session.id).map((entry) => entry.metric.id)))
      const current = createMemo(() => {
        const session = props.session
        const ids = loadedIDs()
        const saved = new Map(feed().filter((entry) => entry.sessionID === session.id).map((entry) => [entry.metric.id, entry.metric.cacheComparison]))
        return new Map(requests(session.server.data.session.message.list(session.id).filter((message) => ids.has(message.id)),
          session.server.data.session.get(session.id)?.revert?.messageID).map((metric) => [metric.id, { ...metric, cacheComparison: metric.cacheComparison ?? saved.get(metric.id) }]))
      })
      const comparisons = useComparisons(() => props.session, () => [...current().values()])
      const list = createMemo(() => {
        const session = props.session
        return feed().map((entry) => {
          const own = entry.sessionID === session.id
          const metric = own ? current().get(entry.metric.id) ?? entry.metric : entry.metric
          const responseID = metric.responseID ?? entry.metric.responseID
          return { ...entry, hundredths: own ? multiplier(session)
            : storedSettings(session.server.data.session.get(entry.sessionID)?.metadata).hundredths ?? entry.hundredths,
          metric: { ...metric, responseID, channel: metric.channel ?? (own && responseID ? channels()[responseID] : undefined) ?? entry.metric.channel,
            cacheComparison: (own ? comparisons()[metric.id] : undefined) ?? metric.cacheComparison ?? entry.metric.cacheComparison } }
        })
      })
      const windowStart = createMemo(() => Math.max(0, Math.floor(scrollTop() / rowHeight) - 4))
      const windowEnd = createMemo(() => Math.min(list().length, Math.ceil((scrollTop() + viewport()) / rowHeight) + 4))
      const visible = createMemo(() => list().slice(windowStart(), windowEnd()))
      const visibleByID = createMemo(() => new Map(visible().map((entry) => [`${entry.sessionID}:${entry.metric.id}`, entry])))
      const measure = () => {
        if (!scroller) return
        setScrollTop(scroller.scrollTop); setViewport(scroller.clientHeight)
      }
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure() })
      }
      onMount(() => {
        const observer = new ResizeObserver(schedule)
        observer.observe(scroller)
        measure()
        onCleanup(() => { observer.disconnect(); cancelAnimationFrame(frame) })
      })
      const loadMore = () => { if (query && next() && !loading()) void loadPage(query, next()) }
      return <section class="rm-panel" aria-label="每次模型请求统计">
        <header class="rm-heading"><div><strong>请求统计</strong><span>已加载 {list().length} 次</span></div><div class="rm-heading-actions"><Multiplier session={props.session} /><button class="rm-refresh" type="button" disabled={loading()} onClick={() => { setRefresh((value) => value + 1); setRailRefresh((value) => value + 1) }}>{loading() ? "加载中…" : "刷新"}</button></div></header>
        <div class="rm-scroll">
          <GuardControl session={props.session} refresh={refresh()} />
          <div class="rm-appearance" role="group" aria-label="全局外观选项"><span>外观（全局）</span><label title="所有会话与工作区共用，默认开启；取消勾选改为蓝条。折线向右以半透明蓝色填充。"><input type="checkbox" checked={ctx.stores.appearance.value.cacheHitCurve} onChange={(event) => { const checked = event.currentTarget.checked; ctx.stores.appearance.update((draft) => { draft.cacheHitCurve = checked }) }} />服务器命中率平滑折线</label></div>
          <div class="rm-list-controls"><label><input type="checkbox" checked={onlyCurrent()} onChange={(event) => setOnlyCurrent(event.currentTarget.checked)} />只看本会话</label></div>
          <Show when={feedError()}><p class="rm-feed-error" role="status">历史请求读取失败，点击刷新重试。</p></Show>
          <div class="rm-list-heading" aria-hidden="true"><span>模型 / 会话</span><span>费用 / 渠道</span><span>首字 / 速度</span><span>耗时 / 缓存</span></div>
          <div class="rm-requests" role="table" aria-label="模型调用列表" aria-rowcount={list().length} ref={scroller!} onScroll={schedule}>
            <div aria-hidden="true" style={{ height: `${windowStart() * rowHeight}px` }} />
            <For each={[...visibleByID().keys()]}>{(id) => <Show when={visibleByID().get(id)}>{(entry) => <Row entry={entry()} other={entry().sessionID !== props.session.id} />}</Show>}</For>
            <div aria-hidden="true" style={{ height: `${Math.max(0, list().length - windowEnd()) * rowHeight}px` }} />
            <Show when={!list().length}><p class="rm-empty">{loading() ? "加载中…" : "暂无请求"}</p></Show>
            <Show when={next()}><button class="rm-load-more" type="button" disabled={loading()} onClick={loadMore}>{loading() ? "加载中…" : "加载更多"}</button></Show>
          </div>
        </div>
      </section>
    }

    ctx.add(Style, `
      .rm-panel,.rm-gutter-layer,.rm-header-left-mount,.rm-cache-rail,.rm-cache-preview{--rm-good:light-dark(#08754d,#46dba0);--rm-warning:light-dark(#8a6300,#eab54d);--rm-bad:light-dark(#c12e3b,#ff7181);--rm-muted:var(--text-weak,#808894)}
      .rm-panel{display:flex;flex-direction:column;height:100%;min-width:0;color:inherit;font-size:12px;font-variant-numeric:tabular-nums}
      .rm-session-anchor{display:none}.rm-header-left-mount{display:flex;align-items:center;flex:0 0 auto;margin-inline-end:10px;-webkit-app-region:no-drag}
      .rm-gutter-layer{position:absolute;inset:0;z-index:5;pointer-events:none;overflow:hidden;contain:layout style}
      .rm-gutter-annotation{position:absolute;top:0;pointer-events:auto;font-variant-numeric:tabular-nums;overflow:visible}.rm-gutter-annotation[hidden]{display:none}
      .rm-chat-spacer{display:block;height:0;min-height:0;margin:0;padding:0;border:0;flex:none;pointer-events:none}
      .rm-gutter-badge{padding:1px 0 1px 9px;border-left:2px solid color-mix(in srgb,currentColor 15%,transparent);font-size:10px;line-height:1.5;color:inherit}
      .rm-gutter-badge+.rm-gutter-badge{margin-top:10px}
      .rm-gutter-cost{display:flex;align-items:center;flex-wrap:wrap;gap:2px 6px;color:var(--rm-good);font-size:11px;white-space:nowrap;cursor:help;margin-bottom:4px}.rm-gutter-cost>span{color:var(--rm-muted);font-size:10px}.rm-gutter-cost>.rm-channel{margin-left:auto;font-weight:400}
      .rm-gutter-columns{position:relative;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;align-items:start}.rm-gutter-columns::before{content:"";position:absolute;inset-block:0;left:50%;transform:translateX(-.5px);border-left:1px solid color-mix(in srgb,currentColor 12%,transparent);pointer-events:none}.rm-gutter-badge dl{display:grid;grid-template-columns:auto auto;column-gap:5px;margin:0}.rm-gutter-badge dt{color:var(--rm-muted);font-weight:400;white-space:nowrap}.rm-gutter-badge dd{margin:0;text-align:right;white-space:nowrap}
      .rm-heading{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:12px;border-bottom:1px solid color-mix(in srgb,currentColor 10%,transparent)}
      .rm-heading>div:first-child{display:flex;align-items:baseline;gap:8px}.rm-heading strong{font-size:14px;font-weight:600}.rm-heading>div>span,.rm-meta{color:var(--rm-muted)}.rm-heading-actions{display:flex;align-items:center;gap:12px}
      .rm-scroll{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;padding:0 12px 12px}.rm-scroll>.rm-guard,.rm-scroll>.rm-list-controls,.rm-scroll>.rm-list-heading{flex-shrink:0}
      .rm-cache-rail-mount{position:absolute;right:12px;width:44px;z-index:6;pointer-events:none;overflow:hidden}.rm-cache-rail-mount[hidden]{display:none}.rm-cache-rail-mount>div{height:100%}.rm-cache-rail{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:9px;height:100%;width:100%;min-height:0;overflow:hidden;box-sizing:border-box;contain:layout style}.rm-cache-stroke{position:relative;display:block;flex:0 0 3px;width:100%;border-radius:2px;cursor:help;pointer-events:auto}.rm-cache-base,.rm-cache-server{position:absolute;top:0;bottom:0;border-radius:inherit;pointer-events:none}.rm-cache-base{inset:0;background:var(--rm-cache-color)}.rm-cache-server{right:0;width:clamp(3px,var(--rm-server-hit),calc(100% - 4px));background:#168bff}.rm-cache-rail:empty::after{content:"";display:block;width:100%;height:3px;background:var(--rm-muted);opacity:.25;border-radius:2px}
      .rm-cache-stroke.rm-cache-low>.rm-cache-base{background-color:var(--rm-bad);animation:rm-cache-alert 1s linear infinite}@keyframes rm-cache-alert{from{opacity:1}to{opacity:0}}
      .rm-cache-stroke:focus-visible{outline:2px solid var(--rm-muted);outline-offset:3px}
      .rm-cache-rail-mount.rm-cache-curve-mode{right:0;width:56px}.rm-cache-rail-curve{position:relative;width:44px;overflow:visible}.rm-cache-rail-curve .rm-cache-server{display:none}.rm-cache-curve{position:absolute;bottom:0;right:-12px;width:56px;z-index:1;pointer-events:none;overflow:visible}.rm-cache-curve-area{fill:#168bff;fill-opacity:.18}.rm-cache-curve-edge{fill:none;stroke:#168bff;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
      .rm-appearance{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;padding:8px 0;border-bottom:1px solid color-mix(in srgb,currentColor 10%,transparent);font-size:11px;flex-shrink:0}.rm-appearance>span:first-child{color:var(--rm-muted)}.rm-appearance label{display:flex;align-items:center;gap:5px;cursor:pointer}.rm-appearance input{accent-color:#168bff;margin:0}
      .rm-cache-preview .rm-server-hit-label{display:block;font-size:9px;line-height:1.2}
      .rm-cache-preview{position:fixed;z-index:10000;pointer-events:none;padding:12px;box-sizing:border-box;max-height:calc(100vh - 24px);overflow:hidden;border-radius:6px;background:light-dark(#fff,#171717);color:var(--text-strong,light-dark(#222,#eee));box-shadow:0 4px 20px #0003;font-family:inherit;font-size:12px;font-variant-numeric:tabular-nums}.rm-cache-preview .rm-request{height:68px;padding:0;border:0;grid-template-columns:minmax(0,1fr) minmax(0,88px) minmax(0,64px) minmax(0,64px)}.rm-cache-preview .rm-request:hover{background:transparent}.rm-cache-comparison{margin-top:4px;padding-top:8px;border-top:1px solid color-mix(in srgb,currentColor 12%,transparent);line-height:1.5;overflow-wrap:anywhere}.rm-cache-summary{display:flex;flex-wrap:wrap;gap:4px 12px}.rm-cache-comparison p{margin:4px 0 0;font-size:10px;color:var(--rm-muted);white-space:pre-line}
      .rm-guard{padding:10px 0;border-bottom:1px solid color-mix(in srgb,currentColor 10%,transparent);line-height:1.65}.rm-guard label,.rm-list-controls label{display:flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}.rm-guard input,.rm-list-controls input{accent-color:var(--rm-good);margin:0}.rm-guard p{margin:5px 0;color:var(--rm-muted);font-size:11px}.rm-guard-status{margin-top:6px;font-size:11px;color:var(--rm-good)}.rm-guard [role=alert],.rm-feed-error{color:var(--rm-bad);font-size:11px}.rm-guard-options{display:flex;align-items:center;flex-wrap:wrap;gap:6px 14px;font-size:11px}
      .rm-guard-model{overflow-wrap:anywhere}.rm-guard-range{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:11px}.rm-guard-range label{gap:4px}.rm-guard-range input{width:44px;padding:3px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:4px;background:transparent;color:inherit;font:inherit}.rm-guard-range button,.rm-refresh{padding:4px 7px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer}.rm-guard-range button:disabled,.rm-refresh:disabled{opacity:.5;cursor:default}.rm-refresh:hover:enabled{background:color-mix(in srgb,currentColor 6%,transparent)}
      .rm-list-controls{display:flex;align-items:center;gap:8px;padding:8px 0;font-size:11px}.rm-requests{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-gutter:stable;overflow-anchor:none}.rm-request,.rm-list-heading{display:grid;grid-template-columns:minmax(0,1fr) 88px 64px 64px;column-gap:8px;align-items:center;width:100%;box-sizing:border-box;text-align:right;font-size:11px;line-height:1.5}.rm-list-heading{padding:4px 0;color:var(--rm-muted);font-size:10px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent);padding-inline-end:16px}.rm-list-heading>span:first-child{text-align:left}.rm-request{height:68px;padding:7px 0;border-bottom:1px solid color-mix(in srgb,currentColor 8%,transparent);contain:layout style}.rm-request>div{min-width:0;overflow:hidden}.rm-request-identity{text-align:left}.rm-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}.rm-cost{white-space:nowrap;font-weight:500;cursor:help}.rm-meta{font-size:10px}.rm-request .rm-meta{display:flex;gap:5px;overflow:hidden;white-space:nowrap}.rm-request .rm-meta>span:last-child{overflow:hidden;text-overflow:ellipsis}.rm-row-tokens,.rm-row-channel{font-size:10px;font-weight:400;color:var(--rm-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.rm-row-channel{margin-top:4px}.rm-row-performance{display:flex;flex-direction:column;gap:4px;white-space:nowrap}.rm-row-performance small{display:inline;font-size:10px;font-weight:400;color:inherit}.rm-error{color:var(--rm-bad)}.rm-request.rm-other,.rm-request.rm-other *{color:var(--rm-muted)!important}.rm-request:hover{background:color-mix(in srgb,currentColor 3%,transparent)}.rm-empty{padding:16px 0;color:var(--rm-muted);line-height:1.7}.rm-load-more{display:block;width:100%;padding:12px 0;border:0;background:transparent;color:var(--rm-muted);font:inherit;font-size:11px;cursor:pointer}.rm-load-more:disabled{opacity:.5;cursor:default}
      .rm-multiplier{display:inline-flex;align-items:center;gap:6px;font-size:11px;white-space:nowrap}.rm-multiplier>span:first-child{color:var(--rm-muted)}.rm-multiplier output{min-width:3ch}.rm-stepper{display:flex;flex-direction:column;gap:1px}.rm-stepper button{display:grid;place-content:center;width:20px;height:14px;padding:0;border:0;border-radius:3px;background:color-mix(in srgb,currentColor 8%,transparent);color:inherit;font:10px/1 sans-serif;cursor:pointer}.rm-stepper button:hover{background:color-mix(in srgb,currentColor 16%,transparent)}.rm-stepper button:disabled{opacity:.35;cursor:default}.rm-stepper button:focus-visible,.rm-open:focus-visible{outline:2px solid currentColor;outline-offset:2px}
      .rm-open{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;color:inherit;background:transparent;border:0;border-radius:5px;font-size:11px;line-height:1.5;cursor:pointer}.rm-open:hover{background:color-mix(in srgb,currentColor 6%,transparent)}
      .rm-tools-toggle{margin-left:10px;padding:4px 7px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:4px;background:transparent;color:var(--rm-muted);font:inherit;font-size:11px;line-height:1.4;white-space:nowrap;cursor:pointer}.rm-tools-toggle:hover{color:inherit;background:color-mix(in srgb,currentColor 6%,transparent)}
    `)
    ctx.add(Slot, {
      at: "session.header", order: -100,
      render: (props) => <SessionMetrics session={props.session} active={props.active} />,
    })
    ctx.add(Slot, {
      at: "session.panel.end",
      render: (props) => <button class="rm-open" title="在侧栏查看每次模型调用的费用和性能" onClick={() => open(props.session)}>请求统计</button>,
    })
    const tab = { id: "requests", title: "请求统计", closable: "compact" as const, fallback: true }
    ctx.add(Panel, {
      id: "requests", region: "side", width: 436,
      list: (input) => input.open.includes("requests") ? [tab] : [],
      render: (props) => <Detail session={props.session} />,
    })
    ctx.add(Command, {
      id: "open", title: "查看请求统计（Token / 缓存 / TPS）", keywords: "tokens cache tps usage 请求统计 缓存",
      slash: { name: "metrics" },
      run: () => { const session = ctx.sessions.current(); if (session) open(session) },
    })
    ctx.add(MenuItem, {
      menu: "session.panel", id: "requests", title: "请求统计", icon: "status",
      run: () => { const session = ctx.sessions.current(); if (session) open(session) },
    })
    console.info("[request-metrics] left gutter GUI ready")
  },
})
