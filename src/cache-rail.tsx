import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import type { MountedSession } from "@opencode/plugin/gui"
import { cost, count, decimal, defaultMultiplier, dollars, metric, percent, performanceColor } from "./metrics"
import { createRequestFeed, type FeedEntry } from "./request-feed"
import { CacheGuard, Channels } from "./rpc"
import { storedSettings } from "./settings"

type Selection = { providerID: string; modelID: string }
type RailEntry = FeedEntry & { live?: boolean }
const key = (entry: FeedEntry) => `${entry.sessionID}:${entry.metric.id}`
const order = (a: FeedEntry, b: FeedEntry) => b.metric.created - a.metric.created
  || b.metric.id.localeCompare(a.metric.id) || a.sessionID.localeCompare(b.sessionID)

/** Keep the model history beside the chat viewport, outside its scrolling content. */
export function CacheRail(props: { session: MountedSession; anchor: HTMLElement; active: boolean; refresh?: number }) {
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
    if (host) host.hidden = !props.active
    if (!props.active) return
    let ancestor = props.anchor.parentElement
    while (ancestor && !ancestor.querySelector('[data-slot="session-timeline-scroll"]')) ancestor = ancestor.parentElement
    if (!ancestor) return
    if (root !== ancestor || !host?.isConnected) {
      host?.remove()
      resize?.disconnect()
      root = ancestor
      host = document.createElement("div")
      host.className = "rm-cache-rail-mount"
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
    host!.style.top = `${Math.max(0, top - bounds.top)}px`
    host!.style.height = `${Math.max(0, Math.min(bounds.bottom, view?.bottom ?? bounds.bottom) - top - 4)}px`
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(sync) }
  onMount(() => {
    observer = new MutationObserver((records) => {
      if (records.some((record) => !(record.target instanceof Element ? record.target : record.target.parentElement)
        ?.closest(".rm-cache-rail-mount, .rm-gutter-layer, .rm-chat-spacer"))) schedule()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    resize = new ResizeObserver(schedule)
    window.addEventListener("resize", schedule)
    schedule()
  })
  createEffect(() => { void props.active; void props.session; schedule() })
  onCleanup(() => {
    observer?.disconnect(); resize?.disconnect(); cancelAnimationFrame(frame)
    window.removeEventListener("resize", schedule)
    host?.remove()
  })
  return <Show when={props.active && mount()}>{(target) => <Portal mount={target()}>
    <CacheHistory session={props.session} refresh={props.refresh ?? 0} />
  </Portal>}</Show>
}

/** A separate, bounded history of the selected model, independent of the request table. */
function CacheHistory(props: { session: MountedSession; refresh: number }) {
  let rail!: HTMLDivElement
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
      top: Math.max(12, Math.min(window.innerHeight - 104, rect.top - 44)) }
    const cached = details.get(key(entry))
    const initial = { ...(cached ?? entry),
      hundredths: storedSettings(session.server.data.session.get(entry.sessionID)?.metadata).hundredths
        ?? (cached ?? entry).hundredths }
    setPreview({ ...position, entry: initial })
    void (async () => {
      const [info, message] = await Promise.allSettled([
        session.server.client.session.get({ sessionID: entry.sessionID }, { signal: controller.signal }),
        entry.live && !cached
          ? session.server.client.session.message.get({ sessionID: entry.sessionID, messageID: entry.metric.id }, { signal: controller.signal })
          : Promise.resolve(undefined),
      ])
      if (controller.signal.aborted) return
      let value: FeedEntry = { ...initial,
        ...(message.status === "fulfilled" && message.value?.type === "assistant" ? { metric: metric(message.value) } : {}),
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
      details.set(key(value), value)
      while (details.size > Math.max(1, capacity())) details.delete(details.keys().next().value!)
      setPreview({ ...position, entry: value })
    })()
  }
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
    let timer: ReturnType<typeof setTimeout> | undefined
    let loading = false
    let reload = false
    let connected = false
    const matches = (entry: FeedEntry) => entry.metric.provider === model.providerID && entry.metric.model === model.modelID
      && entry.metric.state === "completed" && entry.metric.hitRate !== undefined
      && Number.isFinite(entry.metric.hitRate) && entry.metric.hitRate >= 0 && entry.metric.hitRate <= 1
    const merge = (values: RailEntry[]) => {
      const unique = new Map(values.filter(matches).map((entry) => [key(entry), entry]))
      for (const [id, entry] of live) unique.set(id, entry)
      return [...unique.values()].sort(order).slice(0, limit)
    }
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
    onCleanup(() => { controller.abort(); clearTimeout(timer); reader.dispose(); started.clear(); live.clear() })
    void watch()
    void load()
  })
  const visible = createMemo(() => entries().slice(0, capacity()).reverse())
  const description = () => `当前所选提供商与模型的缓存命中率 · 所有会话及子会话 · 上旧下新 · 不受“只看本会话”筛选影响${selected() ? `\n${selected()!.providerID} / ${selected()!.modelID}` : "\n尚未选择模型"}${failed() ? "\n历史读取失败，点击刷新重试" : ""}`
  const tooltip = (entry: FeedEntry) => `${entry.metric.model}\n${new Date(entry.metric.created).toLocaleString()} · 完成\n${entry.sessionTitle || entry.sessionID}\n${entry.sessionID}\n输入 ${count(entry.metric.input)} · 输出 ${count(entry.metric.output)} · 缓存读取 ${count(entry.metric.cacheRead)}\n费用 ${dollars(cost(entry.metric, entry.hundredths))} · 渠道 ${entry.metric.channel ?? "—"}\n首字 ${decimal(entry.metric.ttft)} s · 用时 ${decimal(entry.metric.duration)} s · 速度 ${decimal(entry.metric.tps)} t/s · 缓存命中 ${percent(entry.metric.hitRate)}`
  return <>
    <div class="rm-cache-rail" ref={rail!} role="list" aria-label={description()}>
      <For each={visible()}>{(entry) => <span class="rm-cache-stroke" classList={{ "rm-cache-low": entry.metric.hitRate !== undefined && entry.metric.hitRate < 0.6 }} role="listitem" tabIndex={0}
        data-rm-session={entry.sessionID} data-rm-message={entry.metric.id} aria-label={tooltip(entry)}
        aria-describedby={preview() && key(preview()!.entry) === key(entry) ? tooltipID : undefined}
        onMouseEnter={(event) => openPreview(entry, event.currentTarget)} onMouseLeave={closePreview}
        onFocus={(event) => openPreview(entry, event.currentTarget)} onBlur={closePreview}
        onKeyDown={(event) => { if (event.key === "Escape") closePreview() }}
        style={{ "background-color": cacheStrokeColor(entry.metric.hitRate) }} />}</For>
    </div>
    <Show when={preview()}>{(value) => <Portal mount={document.body}>
      <div class="rm-cache-preview" id={tooltipID} role="tooltip"
        style={{ left: `${value().left}px`, top: `${value().top}px`, width: `${value().width}px` }}>
        <CachePreview entry={value().entry} />
      </div>
    </Portal>}</Show>
  </>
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
  return <div class="rm-request">
    <div class="rm-request-identity">
      <div class="rm-model">{value().model}</div>
      <div class="rm-meta"><time dateTime={new Date(value().created).toISOString()}>{new Date(value().created).toLocaleTimeString()}</time>
        <span classList={{ "rm-error": value().state === "error" }}>{value().state === "running" ? "生成中" : value().state === "error" ? "失败" : "完成"}</span>
        <span>{props.entry.sessionTitle || props.entry.sessionID}</span></div>
      <div class="rm-row-tokens">入 {count(value().input)} · 出 {count(value().output)} · 读 {count(value().cacheRead)}</div>
    </div>
    <div class="rm-cost"><div>{dollars(cost(value(), props.entry.hundredths))}</div><div class="rm-row-channel">{value().channel ?? "—"}</div></div>
    <div class="rm-row-performance"><div style={{ color: performanceColor("ttft", value().ttft) }}>{decimal(value().ttft)}<small> s</small></div>
      <div style={{ color: performanceColor("tps", value().tps) }}>{decimal(value().tps)}<small> t/s</small></div></div>
    <div class="rm-row-performance"><div style={{ color: performanceColor("duration", value().duration) }}>{decimal(value().duration)}<small> s</small></div>
      <div style={{ color: performanceColor("hitRate", value().hitRate) }}>{percent(value().hitRate)}</div></div>
  </div>
}
