import assert from "node:assert/strict"
import test from "node:test"
import { settingsMetadata, storedSettings } from "../src/settings.ts"

test("billing and tool preferences live in the owning session metadata and preserve other entries", () => {
  const initial = { owner: "existing", "request-metrics": { unrelated: "kept" } }
  const sessionA = settingsMetadata(initial, { hundredths: 8, toolsExpanded: true })
  const sessionB = settingsMetadata({}, { hundredths: 20, toolsExpanded: false })
  assert.deepEqual(storedSettings(JSON.parse(JSON.stringify(sessionA))), { hundredths: 8, toolsExpanded: true })
  assert.deepEqual(storedSettings(sessionB), { hundredths: 20, toolsExpanded: false })
  assert.equal(sessionA.owner, "existing")
  assert.equal((sessionA["request-metrics"] as Record<string, unknown>).unrelated, "kept")
  assert.deepEqual(initial, { owner: "existing", "request-metrics": { unrelated: "kept" } })
})

test("partial updates preserve multiplier zero and the existing expansion preference", () => {
  const initial = settingsMetadata({}, { hundredths: 0, toolsExpanded: false })
  assert.deepEqual(storedSettings(settingsMetadata(initial, { toolsExpanded: true })), { hundredths: 0, toolsExpanded: true })
  assert.deepEqual(storedSettings({ "request-metrics": { hundredths: -1, toolsExpanded: "true" } }), {})
})

test("legacy per-session chart styles are ignored while billing and tool preferences remain", () => {
  for (const cacheHitCurve of [false, true]) {
    const initial = { "request-metrics": { hundredths: 8, toolsExpanded: false, cacheHitCurve } }
    assert.deepEqual(storedSettings(initial), { hundredths: 8, toolsExpanded: false })
    assert.deepEqual(storedSettings(settingsMetadata(initial, { toolsExpanded: true })), { hundredths: 8, toolsExpanded: true })
  }
})

test("thread exemption settings preserve billing and identify inherited copies", () => {
  const metadata = settingsMetadata({ unrelated: "kept" }, { hundredths: 8, cacheGuardUnrestricted: true, cacheGuardUnrestrictedOwner: "root" })
  const value = storedSettings(JSON.parse(JSON.stringify(metadata)))
  assert.equal(value.cacheGuardUnrestricted, true)
  assert.equal(value.cacheGuardUnrestrictedOwner, "root")
  assert.equal(value.hundredths, 8)
  assert.equal(metadata.unrelated, "kept")
  assert.equal(storedSettings({ "request-metrics": { cacheGuardUnrestricted: "true", cacheGuardUnrestrictedOwner: 1 } }).cacheGuardUnrestricted, undefined)
})
