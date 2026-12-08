import type { RequestMetric } from "./metrics"

/** Native disclosure controls inspected in OpenCode Desktop 2.4.2. */
export function syncToolExpansion(root: HTMLElement, expanded: boolean, applied: WeakMap<HTMLElement, boolean>): boolean {
  const groupSelector = '[data-component="collapsed-tool-group"] > [data-component="collapsible"] > button[data-slot="collapsible-trigger"]'
  const selector = [
    groupSelector,
    '[data-component="tool-part-wrapper"] [data-component="collapsible"] > button[data-slot="collapsible-trigger"]',
    '[data-component="tool-part-wrapper"] button[data-slot="accordion-trigger"]',
    '[data-component="read-tool-group"][role="button"]',
  ].join(",")
  let changed = false
  for (const trigger of root.querySelectorAll<HTMLElement>(selector)) {
    const group = trigger.matches(groupSelector)
    // Only the aggregate group follows the toolbar. Initialize details closed once,
    // then leave individual file/command disclosures under the user's control.
    const desired = group ? expanded : false
    if (!trigger.isConnected || trigger.matches(":disabled")
      || (group ? applied.get(trigger) === desired : applied.has(trigger))) continue
    const current = trigger.getAttribute("aria-expanded")
    if (current !== "true" && current !== "false") continue
    applied.set(trigger, desired)
    if ((current === "true") === desired) continue
    trigger.click()
    changed = true
  }
  return changed
}

export function requestBlock(part: HTMLElement, value: RequestMetric, all: readonly RequestMetric[]): HTMLElement {
  // Read groups put call IDs on inline file labels; reserve space in their block.
  if (part.dataset.slot === "read-tool-group-file") return part.closest<HTMLElement>('[data-component="read-tool-group"]') ?? part
  if (part.dataset.component === "tool-part-wrapper" && part.querySelector('[data-component="apply-patch-tool"]')) {
    const ids = new Set([part.dataset.timelinePartId, ...(part.dataset.timelinePartIds?.split(",") ?? [])])
    const owned = new Set(Object.entries(value.toolFiles).flatMap(([id, files]) => ids.has(id) ? files : []))
    const known = [...new Set(all.flatMap((entry) => Object.entries(entry.toolFiles).flatMap(([id, files]) => ids.has(id) ? files : [])))]
    const normalize = (path: string) => {
      const clean = path.replace(/[\u202A-\u202E\u2066-\u2069]/g, "").replaceAll("\\", "/").replace(/^\.\//, "")
      return /^[a-z]:\//i.test(clean) ? clean.toLowerCase() : clean
    }
    for (const item of part.querySelectorAll<HTMLElement>(':scope > [data-component="apply-patch-tool"] > [data-component="accordion"] > [data-slot="accordion-item"]')) {
      const directory = item.querySelector('[data-slot="apply-patch-directory"]')?.textContent ?? ""
      const name = item.querySelector('[data-slot="apply-patch-filename"]')?.textContent ?? ""
      const shown = normalize(directory + name)
      if (!shown) continue
      const candidates = known.filter((path) => { const full = normalize(path); return full === shown || full.endsWith("/" + shown) || full.toLowerCase().endsWith("/" + shown.toLowerCase()) })
      // Match only an unambiguous full path/suffix, never an arbitrary same-named file.
      if (candidates.length === 1 && owned.has(candidates[0])) return item
    }
  }
  return part
}
