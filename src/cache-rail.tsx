import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import type { MountedSession } from "@opencode/plugin/gui"
import { cost, count, decimal, defaultMultiplier, dollars, metric, percent, performanceColor } from "./metrics"
import { createRequestFeed, type FeedEntry } from "./request-feed"
import { CacheGuard, CacheReuse, Channels } from "./rpc"
import { storedSettings } from "./settings"
import { cacheComparisonUnavailableReason, type CacheComparison } from "./cache-reuse"

type Selection = { providerID: string; modelID: string }
type RailEntry = FeedEntry & { live?: boolean }
const key = (entry: FeedEntry) => `${entry.sessionID}:${entry.metric.id}`
const order = (a: FeedEntry, b: FeedEntry) => b.metric.created - a.metric.created
  || b.metric.id.localeCompare(a.metric.id) || a.sessionID.localeCompare(b.sessionID)
const reusedRate = (comparison: CacheComparison | undefined): number | undefined => {
  const rate = comparison?.reusedRate
  return comparison?.status === "estimated" && rate !== undefined && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : undefined
}

/** Connect request rows without letting smoothing invent hits beyond either neighbour. */
function serverHitCurve(rates: number[]) {
  const height = Math.max(0, rates.length * 12 - 9)
  const points = rates.map((rate, index) => ({ x: 44 - Math.max(3, Math.min(40, rate * 44)), y: index * 12 + 1.5 }))
  if (!points.length) return undefined
  const first = points[0]!, last = points[points.length - 1]!
  let line = `M ${first.x} 0 L ${first.x} ${first.y}`
  for (let index = 1; index < points.length; index++) {
    const before = points[index - 1]!, point = points[index]!
    const middle = (before.y + point.y) / 2
    line += ` C ${before.x} ${middle} ${point.x} ${middle} ${point.x} ${point.y}`
  }
  line += ` L ${last.x} ${height}`
  return { height, line, area: `${line} L 56 ${height} L 56 0 Z` }
}

/** Keep the model history beside the chat viewport, outside its scrolling content. */
export function CacheRail(props: { session: MountedSession; anchor: HTMLElement; active: boolean; refresh?: number; curve: boolean }) {
  const [mount, setMount] = createSignal<HTMLDivElement>()
  let root: HTMLElement | undefined
  let timeline: HTMLElement | undefined
  let header: Element | undefined
  let host: HTMLDivElement | undefined
  let frame = 0
  let observer: MutationObserver | undefined
  let resize: ResizeObserver | undefined
  const sync = () => {
    frame = 0
    if (host) { host.hidden = !props.active; host.classList.toggle("rm-cache-curve-mode", props.curve) }
    if (!props.active) return
    let ancestor = root?.isConnected && root.contains(props.anchor) ? root : props.anchor.parentElement
    while (ancestor && !ancestor.querySelector('[data-slot="session-timeline-scroll"]')) ancestor = ancestor.parentElement
    if (!ancestor) return
    if (root !== ancestor || !host?.isConnected) {
      host?.remove()
      resize?.disconnect()
      root = ancestor
      host = document.createElement("div")
      host.className = "rm-cache-rail-mount"
      host.classList.toggle("rm-cache-curve-mode", props.curve)
      root.append(host)
      setMount(host)
      observer?.disconnect()
      observer?.observe(root, { childList: true, subtree: true })
      resize?.observe(root)
      timeline = undefined; header = undefined
    }
    const viewport = root.querySelector<HTMLElement>('[data-slot="session-timeline-visible"]')
      ?? root.querySelector<HTMLElement>('[data-slot="session-timeline-scroll"]')
    const heading = root.querySelector(".session-header-layout")
    if (timeline !== viewport) {
      if (timeline) resize?.unobserve(timeline)
      timeline = viewport ?? undefined
      if (timeline) resize?.observe(timeline)
    }
    if (header !== heading) {
      if (header) resize?.unobserve(header)
      header = heading ?? undefined
      if (header) resize?.observe(header)
    }
    const bounds = root.getBoundingClientRect()
    const view = timeline?.getBoundingClientRect()
    const top = Math.max(bounds.top, view?.top ?? bounds.top, header?.getBoundingClientRect().bottom ?? bounds.top) + 8
    const offset = `${Math.max(0, top - bounds.top)}px`
    const height = `${Math.max(0, Math.min(bounds.bottom, view?.bottom ?? bounds.bottom) - top - 4)}px`
    if (host!.style.top !== offset) host!.style.top = offset
    if (host!.style.height !== height) host!.style.height = height
  }
  const schedule = () => { if (props.active && !frame) frame = requestAnimationFrame(sync) }
  createEffect(() => {
    if (!props.active) return
    observer = new MutationObserver((records) => {
      // Streaming and virtual rows do not move this fixed rail. Rediscover only
      // when the structural anchors are missing; ResizeObserver handles geometry.
      if (host?.isConnected && timeline?.isConnected && header?.isConnected) return
      if (records.some((record) => !(record.target instanceof Element ? record.target : record.target.parentElement)
        ?.closest(".rm-cache-rail-mount, .rm-gutter-layer, .rm-chat-spacer"))) schedule()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    resize = new ResizeObserver(schedule)
    window.addEventListener("resize", schedule)
    schedule()
    onCleanup(() => {
      observer?.disconnect(); resize?.disconnect(); cancelAnimationFrame(frame)
      window.removeEventListener("resize", schedule)
      host?.remove()
      frame = 0
      root = undefined; timeline = undefined; header = undefined; host = undefined
      setMount(undefined)
    })
  })
  createEffect(() => { void props.active; void props.session; void props.curve; schedule() })
  return <Show when={props.active && mount()}>{(target) => <Portal mount={target()}>
    <CacheHistory session={props.session} refresh={props.refresh ?? 0} curve={props.curve} />
  </Portal>}</Show>
}

/** A separate, bounded history of the selected model, independent of the request table. */
function CacheHistory(props: { session: MountedSession; refresh: number; curve: boolean }) {
  let rail!: HTMLDivElement
  let previewElement: HTMLDivElement | undefined
  const tooltipID = `rm-cache-preview-${createUniqueId()}`
  const [capacity, setCapacity] = createSignal(0)
  const [fallback, setFallback] = createSignal<Selection>()
  const [entries, setEntries] = createSignal<RailEntry[]>([])
  const [failed, setFailed] = createSignal(false)
  const [preview, setPreview] = createSignal<{ entry: FeedEntry; left: number; top: number; width: number }>()
  const details = new Map<string, FeedEntry>()
  let hover: AbortController | undefined
  const closePreview = () => { hover?.abort(); hover = undefined; setPreview(undefined) }
  const openPreview = (entry: RailEntry, target: HTMLElement) => {
    closePreview()
    const controller = new AbortController()
    hover = controller
    const session = props.session
    const rect = target.getBoundingClientRect()
    const width = Math.min(440, Math.max(0, window.innerWidth - 24))
    const position = { width, left: Math.max(12, Math.min(window.innerWidth - width - 12, rect.left - width - 12)),
      top: Math.max(12, Math.min(window.innerHeight - 192, rect.top - 44)) }
    const cached = details.get(key(entry))
    const initial = { ...(cached ?? entry), metric: { ...(cached ?? entry).metric,
      cacheComparison: entry.metric.cacheComparison ?? cached?.metric.cacheComparison },
      hundredths: storedSettings(session.server.data.session.get(entry.sessionID)?.metadata).hundredths
        ?? (cached ?? entry).hundredths }
    setPreview({ ...position, entry: initial })
    void (async () => {
      const [info, message, comparison] = await Promise.allSettled([
        session.server.client.session.get({ sessionID: entry.sessionID }, { signal: controller.signal }),
        entry.live && !cached
          ? session.server.client.session.message.get({ sessionID: entry.sessionID, messageID: entry.metric.id }, { signal: controller.signal })
          : Promise.resolve(undefined),
        initial.metric.cacheComparison ? Promise.resolve(undefined)
          : session.server.client.rpc(CacheReuse).get({ sessionID: entry.sessionID, messageIDs: [entry.metric.id] },
            { location: session.location, signal: controller.signal }).then((value) => value as Record<string, CacheComparison>),
      ])
      if (controller.signal.aborted) return
      const fresh = message.status === "fulfilled" && message.value?.type === "assistant" ? metric(message.value) : initial.metric
      let value: FeedEntry = { ...initial,
        metric: { ...fresh, responseID: fresh.responseID ?? initial.metric.responseID, channel: fresh.channel ?? initial.metric.channel,
          cacheComparison: fresh.cacheComparison ?? (comparison.status === "fulfilled" ? comparison.value?.[entry.metric.id] : undefined) ?? initial.metric.cacheComparison },
        ...(info.status === "fulfilled" ? { sessionTitle: info.value.title ?? "",
          hundredths: storedSettings(info.value.metadata).hundredths ?? defaultMultiplier } : {}),
      }
      if (!cached && !value.metric.channel && value.metric.responseID) {
        const channels = await session.server.client.rpc(Channels).get({ sessionID: value.sessionID,
          responseIDs: [value.metric.responseID] }, { location: session.location, signal: controller.signal })
          .catch(() => ({})) as Record<string, string>
        const channel = channels[value.metric.responseID]
        if (channel) value = { ...value, metric: { ...value.metric, channel } }
      }
      if (controller.signal.aborted) return
      value = { ...value, metric: { ...value.metric, cacheComparison: details.get(key(value))?.metric.cacheComparison ?? value.metric.cacheComparison } }
      details.set(key(value), value)
      while (details.size > Math.max(1, capacity())) details.delete(details.keys().next().value!)
      setEntries((old) => old.map((item) => key(item) === key(value)
        ? { ...item, metric: { ...item.metric, cacheComparison: value.metric.cacheComparison } } : item))
      setPreview({ ...position, entry: value })
    })()
  }
  createEffect(() => {
    void preview()
    const frame = requestAnimationFrame(() => {
      const current = preview()
      if (!current || !previewElement?.isConnected) return
      const top = Math.max(12, Math.min(current.top, window.innerHeight - previewElement.getBoundingClientRect().height - 12))
      if (top !== current.top) setPreview({ ...current, top })
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  onCleanup(closePreview)
  const explicit = createMemo(() => {
    const model = props.session.server.data.session.get(props.session.id)?.model
    return model ? { providerID: model.providerID, modelID: model.id } : undefined
  }, undefined, { equals: (a, b) => a?.providerID === b?.providerID && a?.modelID === b?.modelID })
  createEffect(() => {
    const session = props.session
    const model = explicit()
    void props.refresh
    setFallback(undefined)
    if (model) return
    const controller = new AbortController()
    void session.server.client.rpc(CacheGuard).get({ sessionID: session.id }, { location: session.location, signal: controller.signal })
      .then((value) => {
        const status = value as Selection & { available: boolean }
        if (!controller.signal.aborted && status.available) setFallback({ providerID: status.providerID, modelID: status.modelID })
      })
      .catch(() => { /* Leave the rail empty while the default selection is unavailable. */ })
    onCleanup(() => controller.abort())
  })
  const selected = createMemo(() => explicit() ?? fallback())
  onMount(() => {
    const measure = () => setCapacity(Math.min(100, Math.max(0, Math.floor(rail.clientHeight / 12))))
    const observer = new ResizeObserver(measure)
    observer.observe(rail)
    measure()
    onCleanup(() => observer.disconnect())
  })
  createEffect(() => {
    const session = props.session
    const model = selected()
    const limit = capacity()
    void props.refresh
    closePreview(); details.clear(); setEntries([]); setFailed(false)
    if (!model || !limit) return
    const reader = createRequestFeed(session)
    const controller = new AbortController()
    const started = new Map<string, { model: Selection; created: number }>()
    const live = new Map<string, RailEntry>()
    const comparisons = new Map<string, CacheComparison>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let loading = false
    let reload = false
    let connected = false
    const matches = (entry: FeedEntry) => entry.metric.provider === model.providerID && entry.metric.model === model.modelID
      && entry.metric.state === "completed" && entry.metric.hitRate !== undefined
      && Number.isFinite(entry.metric.hitRate) && entry.metric.hitRate >= 0 && entry.metric.hitRate <= 1
    const decorate = (entry: RailEntry, previous?: RailEntry): RailEntry => {
      const cached = details.get(key(entry))
      return { ...entry, metric: { ...entry.metric,
        responseID: entry.metric.responseID ?? previous?.metric.responseID ?? cached?.metric.responseID,
        channel: entry.metric.channel ?? previous?.metric.channel ?? cached?.metric.channel,
        cacheComparison: comparisons.get(key(entry)) ?? entry.metric.cacheComparison ?? previous?.metric.cacheComparison ?? cached?.metric.cacheComparison } }
    }
    const merge = (values: RailEntry[]) => {
      const unique = new Map(values.filter(matches).map((entry) => [key(entry), decorate(entry)]))
      for (const [id, entry] of live) unique.set(id, decorate(entry, unique.get(id)))
      return [...unique.values()].sort(order).slice(0, limit)
    }
    const stopComparisons = session.server.client.rpc(CacheReuse).events.on("updated", (event) => {
      const data = event.data as { sessionID: string; messageID: string; comparison: CacheComparison }
      const id = `${data.sessionID}:${data.messageID}`
      if (controller.signal.aborted || !(live.has(id) || started.has(id) || details.has(id) || entries().some((entry) => key(entry) === id))) return
      comparisons.set(id, data.comparison)
      while (comparisons.size > limit) comparisons.delete(comparisons.keys().next().value!)
      if (live.has(id)) live.set(id, decorate(live.get(id)!))
      if (details.has(id)) details.set(id, decorate(details.get(id)!))
      setEntries((old) => old.map((entry) => key(entry) === id ? decorate(entry) : entry))
      const current = preview()
      if (current && key(current.entry) === id) {
        const entry = decorate(current.entry)
        details.set(id, entry)
        while (details.size > limit) details.delete(details.keys().next().value!)
        setPreview({ ...current, entry })
      }
    })
    const load = async () => {
      if (controller.signal.aborted) return
      if (loading) { reload = true; return }
      loading = true; reload = false
      try {
        const page = await reader.get({ sessionID: session.id, providerID: model.providerID, modelID: model.modelID,
          limit, refresh: true, cacheOnly: true, light: true, budget: 8 }, { signal: controller.signal })
        if (!controller.signal.aborted) { setEntries(merge(page.requests)); setFailed(false) }
      } catch { if (!controller.signal.aborted) setFailed(true) }
      finally {
        loading = false
        if (reload && !controller.signal.aborted) schedule(true)
      }
    }
    const schedule = (history = false) => {
      reload ||= history
      if (timer || controller.signal.aborted) return
      timer = setTimeout(() => {
        timer = undefined
        if (controller.signal.aborted) return
        setEntries((old) => merge(old))
        if (reload) void load()
      }, 200)
    }
    const watch = async () => {
      let backoff = 1000
      while (!controller.signal.aborted) {
        try {
          // The shared stream covers every session and workspace on this server.
          for await (const event of session.server.client.event.subscribe({
            types: ["session.step.started", "session.step.ended", "session.step.failed"], signal: controller.signal,
          })) {
          if (controller.signal.aborted) break
          if (event.type === "server.connected") {
            if (connected) { started.clear(); schedule(true) }
            connected = true; backoff = 1000
            continue
          }
          const data = event.data
          const id = `${data.sessionID}:${data.assistantMessageID}`
          if (event.type === "session.step.started") {
            started.set(id, { model: { providerID: event.data.model.providerID, modelID: event.data.model.id }, created: event.data.started })
            if (started.size > 256) started.delete(started.keys().next().value!)
            continue
          }
          const start = started.get(id)
          started.delete(id)
          if (event.type === "session.step.failed" || event.data.finish === "error") continue
          if (!start) { schedule(true); continue }
          if (start.model.providerID !== model.providerID || start.model.modelID !== model.modelID) continue
          const entry: RailEntry = {
            sessionID: data.sessionID,
            sessionTitle: session.server.data.session.get(data.sessionID)?.title ?? "",
            hundredths: storedSettings(session.server.data.session.get(data.sessionID)?.metadata).hundredths ?? defaultMultiplier,
            live: true,
            metric: metric({ id: data.assistantMessageID, type: "assistant", model: { providerID: model.providerID, id: model.modelID },
              time: { created: start.created, completed: event.created }, tokens: event.data.tokens }),
          }
          if (!matches(entry)) continue
          live.set(id, entry)
          if (live.size > limit) {
            const keep = new Set([...live.values()].sort(order).slice(0, limit).map(key))
            for (const id of live.keys()) if (!keep.has(id)) live.delete(id)
          }
          schedule()
          }
        } catch { /* Reconnect the shared stream after a transport failure. */ }
        if (controller.signal.aborted) return
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(retry); controller.signal.removeEventListener("abort", done); resolve() }
          const retry = setTimeout(done, backoff)
          controller.signal.addEventListener("abort", done, { once: true })
          if (controller.signal.aborted) done()
        })
        backoff = Math.min(10_000, backoff * 2)
      }
    }
    onCleanup(() => { controller.abort(); stopComparisons(); clearTimeout(timer); reader.dispose(); started.clear(); live.clear(); comparisons.clear() })
    void watch()
    void load()
  })
  const visible = createMemo(() => new Map(entries().slice(0, capacity()).reverse().map((entry) => [key(entry), entry])))
  const curve = createMemo(() => props.curve ? serverHitCurve([...visible().values()].map((entry) => entry.metric.hitRate!)) : undefined)
  const description = () => `当前所选提供商与模型的复用缓存率（原有上下文估算） · 底色 85% 黄、60% 红，低于 60% 闪烁；无法比较时灰色 · ${props.curve ? "蓝色平滑折线表示服务器命中率，折线向右以半透明蓝色填充，不透明蓝线勾边" : "蓝条表示服务器命中率，从右向左延伸，0% 为点，100% 仍露出左端底色"} · 所有会话及子会话 · 上旧下新 · 不受“只看本会话”筛选影响${selected() ? `\n${selected()!.providerID} / ${selected()!.modelID}` : "\n尚未选择模型"}${failed() ? "\n历史读取失败，点击刷新重试" : ""}`
  return <>
    <div class="rm-cache-rail" classList={{ "rm-cache-rail-curve": props.curve }} ref={rail!} role="list" aria-label={description()}>
      <For each={[...visible().keys()]}>{(id) => <Show when={visible().get(id)}>{(entry) =>
        <span class="rm-cache-stroke" classList={{ "rm-cache-low": reusedRate(entry().metric.cacheComparison) !== undefined && reusedRate(entry().metric.cacheComparison)! < 0.6 }} role="listitem" tabIndex={0}
          data-rm-session={entry().sessionID} data-rm-message={entry().metric.id}
          aria-label={`${entry().metric.model} · ${new Date(entry().metric.created).toLocaleString()} · 复用缓存率 ${percent(reusedRate(entry().metric.cacheComparison))} · 服务器命中率 ${percent(entry().metric.hitRate)}`}
          aria-describedby={preview() && key(preview()!.entry) === id ? tooltipID : undefined}
          onMouseEnter={(event) => openPreview(entry(), event.currentTarget)} onMouseLeave={closePreview}
          onFocus={(event) => openPreview(entry(), event.currentTarget)} onBlur={closePreview}
          onKeyDown={(event) => { if (event.key === "Escape") closePreview() }}
          style={{ "--rm-cache-color": cacheStrokeColor(reusedRate(entry().metric.cacheComparison)), "--rm-server-hit": `${entry().metric.hitRate! * 100}%` }}>
          <span class="rm-cache-base" aria-hidden="true" />
          <span class="rm-cache-server" aria-hidden="true" />
        </span>
      }</Show>}</For>
      <Show when={curve()}>{(path) => <svg class="rm-cache-curve" aria-hidden="true" viewBox={`0 0 56 ${path().height}`} style={{ height: `${path().height}px` }} preserveAspectRatio="none">
        <path class="rm-cache-curve-area" d={path().area} />
        <path class="rm-cache-curve-edge" d={path().line} vector-effect="non-scaling-stroke" />
      </svg>}</Show>
    </div>
    <Show when={preview()}>{(value) => <Portal mount={document.body}>
      <div class="rm-cache-preview" id={tooltipID} role="tooltip" ref={previewElement}
        style={{ left: `${value().left}px`, top: `${value().top}px`, width: `${value().width}px` }}>
        <CachePreview entry={value().entry} />
      </div>
    </Portal>}</Show>
  </>
}

function unknownReason(value: CacheComparison | undefined): string {
  if (!value) return "缺少该次比较记录"
  const unavailable = cacheComparisonUnavailableReason(value)
  if (unavailable) return unavailable
  if (value?.estimateReason) return ({
    "features-missing": "旧快照缺少特征",
    uncalibrated: (value.validationSamples ?? 0) < 8 ? "校准验证不足 8 次" : "旧记录受覆盖或范围限制",
    uncertain: "旧记录受估算范围限制",
    inconsistent: "前缀估算与总输入不一致",
    opaque: "前缀含不可计量内容",
    "no-prefix": "无可计量共同前缀",
    "format-changed": "接口或输入选项变化",
  } as const)[value.estimateReason]
  return ({
    first: "正在建立基线",
    "model-changed": "提供商或模型变化",
    "context-changed": "上下文变化",
    "input-shrank": "输入缩短",
    unknown: "旧记录未保存具体缺项",
    estimated: "结果不可比较",
  } as const)[value?.status ?? "unknown"]
}

function cacheStrokeColor(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return "var(--rm-muted)"
  if (rate >= 1) return "var(--rm-good)"
  if (rate <= 0.6) return "var(--rm-bad)"
  if (rate === 0.85) return "var(--rm-warning)"
  const upper = rate > 0.85
  const weight = Math.round((upper ? (1 - rate) / 0.15 : (0.85 - rate) / 0.25) * 10000) / 100
  return `color-mix(in oklab, var(--rm-${upper ? "good" : "warning"}), var(--rm-${upper ? "warning" : "bad"}) ${weight}%)`
}

function CachePreview(props: { entry: FeedEntry }) {
  const value = () => props.entry.metric
  const comparison = () => value().cacheComparison
  const reuse = () => reusedRate(comparison())
  const context = () => {
    const cached = comparison()
    if (!cached) return "缺少比较记录"
    if (cached.basis === "retained-prefix") return `连续前缀 ≈${count(cached.retainedInput)} tokens · 校准 ${count(cached.estimateSamples)} · 验证 ${count(cached.validationSamples)}`
    return `上次输入 ${count(cached.previousInput)} · 输入净增 ${count(cached.addedInput)}`
  }
  const range = () => {
    const cached = comparison()
    return cached?.basis === "retained-prefix" && cached.reuseLower !== undefined && cached.reuseUpper !== undefined
      ? `复用范围 ${percent(cached.reuseLower)}～${percent(cached.reuseUpper)}` : undefined
  }
  return <><div class="rm-request">
    <div class="rm-request-identity">
      <div class="rm-model">{value().model}</div>
      <div class="rm-meta"><time dateTime={new Date(value().created).toISOString()}>{new Date(value().created).toLocaleTimeString()}</time>
        <span>完成</span><span>{props.entry.sessionTitle || "未命名会话"}</span></div>
      <div class="rm-row-tokens">入 {count(value().input)} · 出 {count(value().output)} · 读 {count(value().cacheRead)}</div>
    </div>
    <div class="rm-cost"><div>{dollars(cost(value(), props.entry.hundredths))}</div><div class="rm-row-channel">{value().channel ?? "—"}</div></div>
    <div class="rm-row-performance"><div style={{ color: performanceColor("ttft", value().ttft) }}>{decimal(value().ttft)}<small> s</small></div>
      <div style={{ color: performanceColor("tps", value().tps) }}>{decimal(value().tps)}<small> t/s</small></div></div>
    <div class="rm-row-performance"><div style={{ color: performanceColor("duration", value().duration) }}>{decimal(value().duration)}<small> s</small></div>
       <div style={{ color: performanceColor("hitRate", value().hitRate) }}><small class="rm-server-hit-label">服务器命中</small>{percent(value().hitRate)}</div></div>
  </div><div class="rm-cache-comparison">
    <div class="rm-cache-summary"><span style={{ color: cacheStrokeColor(reuse()) }}>复用缓存率 {percent(reuse())}（估算）</span>
      <span>缓存丢失 {count(comparison()?.lostInput)} tokens</span></div>
    <p>{context()}{range() ? `\n${range()}` : ""}{reuse() === undefined ? `\n${unknownReason(comparison())} · 本次不参与延迟判定` : ""}</p>
  </div></>
}
