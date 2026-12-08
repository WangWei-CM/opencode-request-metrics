import assert from "node:assert/strict"
import test from "node:test"
import { channelFrom, channelObserver, responseID } from "../src/channel.ts"
import { metric } from "../src/metrics.ts"

test("read explicit channels from response metadata or headers, preserving leading zeroes", () => {
  assert.equal(channelFrom({ metadata: { channel_id: 123 } }), "123")
  assert.equal(channelFrom({ response: { metadata: { channelId: "007" } } }), "007")
  assert.equal(channelFrom({ headers: { "x-oneapi-channel-id": "456" } }), "456")
  assert.equal(channelFrom({ channel: { id: 789 } }), "789")
  assert.equal(metric({ id: "a", type: "assistant", time: { created: 0 }, metadata: { channel_id: 123 } }).channel, "123")
})

test("SSE bytes split across chunks bind channel to the response id and ignore tool item ids", () => {
  const found: string[][] = []
  const observer = channelObserver((id, channel) => found.push([id, channel]))
  const wire = 'data: {"type":"response.created","response":{"id":"resp_1","metadata":{"channel_id":"007"}}}\r\n\r\n'
    + 'data: {"type":"response.output_item.added","item":{"id":"tool_2","channel_id":999}}\n\n'
    + 'data: {"type":"response.completed","response":{"id":"resp_1"}}\n\ndata: [DONE]\n\n'
  const bytes = new TextEncoder().encode(wire)
  for (let offset = 0; offset < bytes.length; offset += 7) observer.push(bytes.slice(offset, offset + 7))
  observer.finish()
  assert.deepEqual(found, [["resp_1", "007"]])
  assert.equal(responseID({ item_id: "tool_2" }), undefined)
})

test("header and JSON channels require a matching response identifier; missing channels remain unknown", () => {
  const found: string[][] = []
  const observer = channelObserver((id, channel) => found.push([id, channel]), "123", true)
  observer.push(new TextEncoder().encode('{"object":"response","id":"resp_3"}'))
  observer.finish()
  assert.deepEqual(found, [["resp_3", "123"]])
  const absent = channelObserver(() => assert.fail("No explicit channel was returned"))
  absent.push(new TextEncoder().encode('data: {"type":"response.completed","response":{"id":"resp_4","status":200}}\n\n'))
  absent.finish()
})

test("never infer a channel from status, fingerprint, response id or generated content", () => {
  assert.equal(channelFrom({ status: 200, id: "resp_123", system_fingerprint: "123" }), undefined)
  assert.equal(channelFrom({ output: [{ channel_id: 123 }], arguments: { channel_id: 456 } }), undefined)
  for (const channel of [null, true, -1, 1.5, "default", "123\nInjected"]) {
    assert.equal(channelFrom({ channel }), undefined)
  }
})
