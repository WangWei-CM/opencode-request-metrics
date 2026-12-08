import assert from "node:assert/strict"
import test from "node:test"
import { matchTokenLogs, tokenLogReader, tokenLogs, type LogRequest } from "../src/provider-log.ts"

const request: LogRequest = {
  responseID: "resp-original", provider: "tokenbits", model: "gpt-6.1-sol", created: 1796349910843,
  input: 128916, output: 335, reasoning: 391, cacheRead: 128768,
}
const row = {
  request_id: "provider-request", type: 2, channel: 385, created_at: 1796349805,
  model_name: "gpt-6.1-sol", prompt_tokens: 128916, completion_tokens: 726,
  other: JSON.stringify({ cache_tokens: 128768 }), username: "discard", ip: "discard",
}

test("read TokenBits data[].channel and JSON other.cache_tokens; retain only correlation fields", () => {
  const logs = tokenLogs({ success: true, data: [row] })
  assert.deepEqual(logs, [{ requestID: row.request_id, channel: "385", created: row.created_at * 1000,
    model: row.model_name, input: row.prompt_tokens, output: row.completion_tokens, cacheRead: 128768 }])
  assert.deepEqual(matchTokenLogs([request], logs), { "resp-original": "385" })
})

test("include reasoning in provider completion tokens; never choose a channel from time alone", () => {
  const logs = tokenLogs({ data: [row] })
  for (const patch of [{ input: 128915 }, { output: 334 }, { reasoning: 0 }, { cacheRead: 0 }, { model: "other" }, { created: request.created + 600000 }]) {
    assert.deepEqual(matchTokenLogs([{ ...request, ...patch }], logs), {})
  }
})

test("ambiguous usage stays unknown and one provider log cannot be assigned to two local calls", () => {
  const logs = tokenLogs({ data: [row, { ...row, request_id: "another-request", channel: 390 }] })
  assert.deepEqual(matchTokenLogs([request], logs), {})
  assert.deepEqual(matchTokenLogs([request, { ...request, responseID: "resp-second" }], logs.slice(0, 1)), {})
  assert.deepEqual(matchTokenLogs([request], [logs[0], logs[0]]), { "resp-original": "385" })
  assert.deepEqual(matchTokenLogs([request], [logs[0], { ...logs[0], channel: "390" }]), {})
})

test("malformed, health-probe, missing-cache and failed API rows do not invent a channel", () => {
  assert.deepEqual(tokenLogs({ success: false, data: [row] }), [])
  assert.deepEqual(tokenLogs({ data: [{ ...row, other: "broken" }, { ...row, other: {} }, { ...row, is_health_probe: true }, { ...row, channel: null }] }), [])
})

test("query only the configured TokenBits origin, keep Key in request headers, and share cached reads", async () => {
  let reads = 0
  const reader = tokenLogReader(async (url, init) => {
    reads++
    assert.equal(String(url), "https://api.tokenbits.net/api/log/token")
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-key")
    assert.equal(init?.redirect, "error")
    return new Response(JSON.stringify({ success: true, data: [row] }), { status: 200 })
  })
  const settings = { baseURL: "https://api.tokenbits.net/v1", apiKey: "test-key" }
  const [first, second] = await Promise.all([reader(settings), reader(settings)])
  assert.deepEqual(first, second)
  assert.equal(reads, 1)
  assert.deepEqual(await reader({ ...settings, baseURL: "https://unrelated.example/v1" }), [])
  assert.equal(reads, 1)
})
