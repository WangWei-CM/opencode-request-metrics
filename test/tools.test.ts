import assert from "node:assert/strict"
import test from "node:test"
import { syncToolExpansion } from "../src/tools.ts"

function disclosure(group: boolean, expanded: boolean) {
  return {
    isConnected: true,
    expanded,
    matches(selector: string) { return selector !== ":disabled" && group },
    getAttribute(name: string) { return name === "aria-expanded" ? String(this.expanded) : null },
    click() { this.expanded = !this.expanded },
  }
}

test("default expansion opens the aggregate group and closes existing file and execution details", () => {
  const group = disclosure(true, false)
  const file = disclosure(false, true)
  const execution = disclosure(false, true)
  const root = { querySelectorAll: () => [group, file, execution] } as unknown as HTMLElement
  assert.equal(syncToolExpansion(root, true, new WeakMap()), true)
  assert.deepEqual([group.expanded, file.expanded, execution.expanded], [true, false, false])
})

test("toolbar toggles preserve manually opened details and initialize newly mounted details closed", () => {
  const group = disclosure(true, false)
  const file = disclosure(false, false)
  const controls = [group, file]
  const root = { querySelectorAll: () => controls } as unknown as HTMLElement
  const applied = new WeakMap<HTMLElement, boolean>()
  syncToolExpansion(root, true, applied)
  file.click()
  syncToolExpansion(root, false, applied)
  assert.deepEqual([group.expanded, file.expanded], [false, true])
  syncToolExpansion(root, true, applied)
  assert.deepEqual([group.expanded, file.expanded], [true, true])
  const execution = disclosure(false, true)
  controls.push(execution)
  syncToolExpansion(root, true, applied)
  assert.deepEqual([group.expanded, file.expanded, execution.expanded], [true, true, false])
})
