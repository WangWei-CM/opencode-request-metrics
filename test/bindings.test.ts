import assert from "node:assert/strict"
import test from "node:test"
import { bindRequests } from "../src/bindings.ts"
import { metric, requests, type Message } from "../src/metrics.ts"

const reply: Message = {
  id: "reply", type: "assistant", time: { created: 1 },
  content: [{ type: "text" }],
  tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
}
const patch: Message = {
  ...reply, id: "patch-step", time: { created: 2 },
  content: [{ type: "reasoning" }, { type: "tool", id: "call_apply_patch" }],
  tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 90, write: 0 } },
}

test("tool-only apply_patch binds to its own request, not the preceding zero-cache reply", () => {
  const values = requests([reply, patch])
  const result = bindRequests(values, [{ partID: "reply:text:0", text: true }, { partID: "call_apply_patch" }])
  assert.deepEqual([...result], [["reply", 0], ["patch-step", 1]])
  assert.equal(values.find((value) => value.id === "patch-step")?.hitRate, 0.9)
})

test("parallel tools and reasoning in one model response still yield just one statistic", () => {
  const value = metric({ ...patch, content: [...patch.content!, { type: "tool", id: "call_read" }] })
  assert.deepEqual([...bindRequests([value], [
    { partID: "patch-step:reasoning:0" }, { partID: "call_apply_patch" }, { partID: "call_read" },
  ])], [["patch-step", 1]])
})

test("a collapsed group retains distinct model calls and ignores unknown tool ids", () => {
  const other = metric({ ...patch, id: "another-step", content: [{ type: "tool", id: "call_other" }] })
  assert.deepEqual([...bindRequests([metric(patch), other], [
    { partIDs: "call_apply_patch,call_other,unknown_call" },
  ])], [["patch-step", 0], ["another-step", 0]])
  assert.equal(bindRequests([metric(patch)], [{ partID: "unknown_call" }]).size, 0)
})

test("prefer individual tool anchors over their group and commentary from the same call", () => {
  const value = metric({ ...patch, content: [...patch.content!, { type: "text" }] })
  assert.equal(bindRequests([value], [{ partIDs: "call_apply_patch" }, { partID: "call_apply_patch" }]).get(value.id), 1)
  assert.deepEqual([...bindRequests([value], [
    { partIDs: "call_apply_patch" }, { partID: "call_apply_patch" }, { partID: "patch-step:text:0", text: true },
  ])], [["patch-step", 1]])
  assert.equal(bindRequests([value], [
    { partID: "patch-step:reasoning:0" }, { partIDs: "call_apply_patch" },
  ]).get(value.id), 1)
})

test("separate text/reasoning ordinals match the host; undo removes tool-only requests", () => {
  const value = metric({ ...patch, content: [{ type: "reasoning" }, { type: "text" }, { type: "reasoning" }, { type: "tool", id: "call_apply_patch" }] })
  assert.deepEqual(value.partIDs, ["patch-step:reasoning:0", "patch-step:text:0", "patch-step:reasoning:1", "call_apply_patch"])
  const values = requests([reply, { ...reply, id: "undo-boundary", type: "user" }, patch], "undo-boundary")
  assert.equal(bindRequests(values, [{ partID: "call_apply_patch" }]).size, 0)
})

test("a merged patch wrapper is preferred over its outer aggregate tool group", () => {
  assert.equal(bindRequests([metric(patch)], [
    { partIDs: "call_apply_patch", group: true }, { partIDs: "call_apply_patch" },
  ]).get("patch-step"), 1)
})
