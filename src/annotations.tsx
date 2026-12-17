import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { render } from "solid-js/web"
import type { RequestMetric } from "./metrics"
import { billingDetail, cost, count, decimal, dollars, percent, performanceColor } from "./metrics"
import { bindRequests } from "./bindings"
import { requestBlock, syncToolExpansion } from "./tools"
import { cacheComparisonDetail } from "./cache-reuse"

/** Full-height statistics in the gutter, with matching space in the measured chat rows. */
export function Annotations(props: {
  anchor: HTMLElement
  active: boolean
  values: readonly RequestMetric[]
  multiplier: number
  toolsExpanded: boolean
}) {
  const values = createMemo(() => new Map(props.values.map((value) => [value.id, value])))
  const ordinals = createMemo(() => new Map(props.values.map((value, index) => [value.id, props.values.length - index])))
  const groups = new Map<HTMLElement, {
    host: HTMLElement
    content: HTMLElement
    spacer: HTMLElement
    setIDs: (ids: string[]) => void
    dispose: () => void
  }>()
  const expansion = new WeakMap<HTMLElement, boolean>()
  let frame = 0
  let observer: MutationObserver | undefined
  let resize: ResizeObserver | undefined
  let root: HTMLElement | undefined
  let layer: HTMLElement | undefined
  let bindingsDirty = true
  let toolsDirty = true

  function remove(target: HTMLElement) {
    const item = groups.get(target)
    if (!item) return
    resize?.unobserve(target)
    resize?.unobserve(item.content)
    item.dispose()
    item.host.remove()
    item.spacer.remove()
    groups.delete(target)
  }
  const clear = () => { for (const target of [...groups.keys()]) remove(target) }

  function Badge(input: { id: string }) {
    return <Show when={values().get(input.id)}>{(value) => <div class="rm-gutter-badge" data-rm-message={input.id} aria-label={`第 ${ordinals().get(input.id)} 次模型调用统计`}>
      <div class="rm-gutter-cost" title={`模型调用 #${ordinals().get(input.id)}\n${input.id}\n${billingDetail(value(), props.multiplier)}`}>
        {dollars(cost(value(), props.multiplier))}<span>#{ordinals().get(input.id)} ⓘ</span>
        <span class="rm-channel" title="服务商渠道编号；TokenBits 从用量日志校验匹配。— 表示尚未取得或无法唯一匹配。">{value().channel ?? "—"}</span>
      </div>
      <div class="rm-gutter-columns"><dl title="颜色从绿到黄到红连续变化：首字 10/20 秒，用时 30/50 秒，速度 30/15 t/s，缓存命中 90/80%。">
        <dt>首字</dt><dd style={{ color: performanceColor("ttft", value().ttft) }}>{decimal(value().ttft)}{value().ttft === undefined ? "" : " s"}</dd>
        <dt>用时</dt><dd style={{ color: performanceColor("duration", value().duration) }}>{decimal(value().duration)}{value().duration === undefined ? "" : " s"}</dd>
        <dt>速度</dt><dd style={{ color: performanceColor("tps", value().tps) }}>{decimal(value().tps)}{value().tps === undefined ? "" : " t/s"}</dd>
        <dt>缓存</dt><dd style={{ color: performanceColor("hitRate", value().hitRate) }}>{percent(value().hitRate)}</dd>
      </dl>
      <dl class="rm-gutter-tokens" aria-label="Token 用量">
        <dt title="普通输入 token，已扣除缓存读取和缓存写入">读取</dt><dd>{count(value().uncached)}</dd>
        <dt title="输出 token">输出</dt><dd>{count(value().output)}</dd>
        <dt title="命中缓存的输入 token">缓存</dt><dd>{count(value().cacheRead)}</dd>
        <dt title={`缓存丢失为估算 token 数。\n${cacheComparisonDetail(value().cacheComparison)}`}>缓存丢失</dt><dd title={`缓存丢失为估算 token 数。\n${cacheComparisonDetail(value().cacheComparison)}`}>{count(value().cacheComparison?.lostInput)}</dd>
      </dl></div>
    </div>}</Show>
  }

  function sync() {
    frame = 0
    if (!props.active) { clear(); return }
    if (!root) {
      let ancestor = props.anchor.parentElement
      while (ancestor && !ancestor.querySelector('[data-slot="session-timeline-scroll"]')) ancestor = ancestor.parentElement
      if (!ancestor) return
      root = ancestor
      layer = document.createElement("div")
      layer.className = "rm-gutter-layer"
      root.append(layer)
      layer.addEventListener("wheel", (event) => {
        if (event.ctrlKey) return
        const viewport = root?.querySelector<HTMLElement>('[data-slot="session-timeline-scroll"] > .scroll-view__viewport')
        if (!viewport) return
        event.preventDefault()
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1
        viewport.scrollBy({ top: event.deltaY * unit, left: event.deltaX * unit })
      }, { passive: false })
      root.addEventListener("scroll", scroll, { capture: true, passive: true })
      observer?.disconnect()
      observer?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-timeline-part-id", "data-timeline-part-ids", "aria-expanded", "disabled"] })
      resize?.observe(root)
    }
    if (!layer) return
    const timeline = root.querySelector<HTMLElement>('[data-slot="session-timeline-scroll"]')
    if (toolsDirty) {
      toolsDirty = false
      if (timeline && syncToolExpansion(timeline, props.toolsExpanded, expansion)) { schedule(true); return }
    }
    const bounds = root.getBoundingClientRect()
    const viewport = root.querySelector<HTMLElement>('[data-slot="session-timeline-scroll"]')?.getBoundingClientRect()
    const header = root.querySelector(".session-header-layout")?.getBoundingClientRect()
    const clipTop = Math.max(0, (header?.bottom ?? viewport?.top ?? bounds.top) - bounds.top + 8)
    const clipBottom = Math.max(0, bounds.bottom - (viewport?.bottom ?? bounds.bottom))
    const clip = `inset(${clipTop}px 0 ${clipBottom}px 0)`
    if (bindingsDirty) {
      bindingsDirty = false
      const parts = [...root.querySelectorAll<HTMLElement>('[data-timeline-row="AssistantPart"] [data-timeline-part-id], [data-timeline-row="AssistantPart"] [data-timeline-part-ids]')].filter((part) => part.getClientRects().length > 0)
      const bindings = bindRequests(props.values, parts.map((part) => ({
        partID: part.dataset.timelinePartId,
        partIDs: part.dataset.timelinePartIds,
        text: part.dataset.component === "text-part",
        group: part.dataset.component === "collapsed-tool-group",
      })))
      const targets = new Map<HTMLElement, string[]>()
      for (const [id, index] of bindings) {
        // Bind to the actual request part, not the virtual row containing many requests.
        const value = values().get(id)
        if (!value) continue
        const target = requestBlock(parts[index], value, props.values)
        const ids = targets.get(target) ?? []
        ids.push(id)
        targets.set(target, ids)
      }
      for (const [target, item] of groups) {
        if (!targets.has(target) || !target.isConnected || !item.spacer.isConnected
          || !item.content.contains(target) || item.spacer.previousElementSibling !== target) remove(target)
      }
      for (const [target, ids] of targets) {
        ids.sort((a, b) => (ordinals().get(a) ?? 0) - (ordinals().get(b) ?? 0))
        let item = groups.get(target)
        if (!item) {
          const content = target.closest<HTMLElement>('[data-slot="session-turn-assistant-content"]')
          if (!content) continue
          const host = document.createElement("div")
          host.className = "rm-gutter-annotation"
          layer.append(host)
          const spacer = document.createElement("div")
          spacer.className = "rm-chat-spacer"
          spacer.setAttribute("aria-hidden", "true")
          target.after(spacer)
          const [entries, setIDs] = createSignal(ids)
          item = { host, content, spacer, setIDs, dispose: render(() => <For each={entries()}>{(id) => <Badge id={id} />}</For>, host) }
          groups.set(target, item)
          resize?.observe(target)
          resize?.observe(content)
        }
        if (item.host.dataset.rmRequests !== ids.join(",")) {
          item.setIDs(ids)
          item.host.dataset.rmRequests = ids.join(",")
        }
      }
    }
    // Finish all layout reads before changing any card or measured chat row.
    // Scrolling reuses the bindings and never scans tools or rebuilds request maps.
    const ordered = [...groups].map(([target, item]) => ({ item,
      anchor: target.getBoundingClientRect(), content: item.content.getBoundingClientRect(),
      height: item.host.getBoundingClientRect().height,
    })).sort((a, b) => a.anchor.top - b.anchor.top)
    if (layer.style.clipPath !== clip) layer.style.clipPath = clip
    let previousBottom = -Infinity
    for (const { item, content, anchor, height } of ordered) {
      const gutter = content.left - bounds.left
      const width = Math.min(228, gutter - 32)
      if (item.host.hidden !== (width < 112)) { item.host.hidden = width < 112; schedule() }
      if (item.host.hidden) {
        if (item.spacer.style.height !== "0px") item.spacer.style.height = "0px"
        continue
      }
      if (item.host.style.width !== `${width}px`) {
        item.host.style.width = `${width}px`
        // Wrapping may change the height; measure it on the next frame.
        schedule()
      }
      if (item.host.style.left !== `${gutter - width - 16}px`) item.host.style.left = `${gutter - width - 16}px`
      // Space belongs immediately after this request part, inside the measured row.
      const extra = Math.ceil(Math.max(0, height + 12 - anchor.height))
      if (item.spacer.style.height !== `${extra}px`) { item.spacer.style.height = `${extra}px`; schedule() }
      // Keep cards apart during the frame before the virtualizer accepts its new row sizes.
      const top = Math.max(anchor.top - bounds.top, previousBottom + 12)
      const transform = `translateY(${top}px)`
      if (item.host.style.transform !== transform) item.host.style.transform = transform
      previousBottom = top + height
    }
  }

  function schedule(rebind = false) {
    bindingsDirty ||= rebind
    if (props.active && !frame) frame = requestAnimationFrame(sync)
  }
  const scroll = () => schedule()
  const resized = () => schedule(true)
  createEffect(() => {
    if (!props.active) return
    bindingsDirty = true; toolsDirty = true
    observer = new MutationObserver((records) => {
      if (records.some((record) => !(record.target instanceof Element ? record.target : record.target.parentElement)?.closest(".rm-gutter-layer, .rm-chat-spacer, .rm-cache-rail-mount"))) {
        toolsDirty = true
        schedule(true)
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    resize = new ResizeObserver(resized)
    window.addEventListener("resize", resized)
    schedule()
    onCleanup(() => {
      observer?.disconnect()
      resize?.disconnect()
      root?.removeEventListener("scroll", scroll, true)
      window.removeEventListener("resize", resized)
      cancelAnimationFrame(frame)
      frame = 0
      clear()
      layer?.remove()
      root = undefined; layer = undefined
    })
  })
  createEffect(() => { void props.values; schedule(true) })
  createEffect(() => { void props.toolsExpanded; toolsDirty = true; schedule() })
  return null
}
