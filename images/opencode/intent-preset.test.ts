import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  negotiateIntentCandidate,
  validateIntentHandlerSpec,
  validateIntentReceipt,
  validateIntentRequest,
} from "../../packages/plugin-kit/src/intents"
import type { IntentOpenOrImportRequest, IntentReceipt } from "../../packages/plugin-kit/src/sdk"
import { lowStockRequest, lowStockSpec, previewLowStock } from "./seed/skills/intent/low-stock"

test("the documented preset shares just the selected threshold and negotiates a temporary preview", async () => {
  const settings = Object.freeze({ threshold: 10, privateNote: "local only" })
  const request: IntentOpenOrImportRequest = lowStockRequest(settings.threshold)
  const docs = readFileSync(join(import.meta.dir, "../../apps/doc/src/pages/docs/plugins.mdx"), "utf8")
  const example = docs.split("#### Share a preset between plugins")[1]?.match(/```json\n([\s\S]*?)\n```/)
  if (!example?.[1]) throw new Error("Missing preset example in the plugin guide")
  expect(JSON.parse(example[1])).toEqual(request)
  expect(request).toEqual({
    intent: "data.open",
    payload: { format: "data/json", data: { value: { schema: "inventory.low-stock", version: 1, maxUnits: 10 } } },
  })

  const handler = validateIntentHandlerSpec("data.open", lowStockSpec)
  const sent = validateIntentRequest(request)
  if (!handler.ok || !sent.ok) throw new Error("Invalid preset contract")
  const input = negotiateIntentCandidate(handler.value, sent.value)?.input
  if (!input || !("format" in input) || input.format !== "data/json") throw new Error("No JSON match")

  const rows = Object.freeze([9, 10, 11])
  let visible: number[] = []
  const receipt: IntentReceipt = await previewLowStock(input.data.value, limit => {
    visible = rows.filter(units => units <= limit)
  })
  expect(visible).toEqual([9, 10])
  expect(validateIntentReceipt(receipt).ok).toBe(true)
  expect(receipt).toEqual({ ok: true, summary: "Opened low-stock preview" })
})

test("the receiver checks semantics even when the host accepts the JSON", async () => {
  const request = lowStockRequest(10)
  const preset = request.payload.data.value
  let previews = 0
  for (const value of [
    null, 10, [], {}, { schema: preset.schema, version: 1 },
    { ...preset, schema: "other" }, { ...preset, version: 2 }, { ...preset, version: "1" },
    { ...preset, extra: "ignored?" }, { ...preset, ["__proto__"]: {} },
    ...[-1, 1.5, 10_001, "10", true, null].map(maxUnits => ({ ...preset, maxUnits })),
  ]) {
    const payload = { format: "data/json", data: { value } }
    expect(validateIntentRequest({ intent: request.intent, payload }).ok).toBe(true)
    await expect(previewLowStock(value, () => { previews++ })).rejects.toThrow()
  }
  expect(previews).toBe(0)
  expect(validateIntentRequest({ ...request, intent: "config.apply" }).ok).toBe(false)
})

test("only in-range integers round trip and failed previews never acknowledge", async () => {
  for (const limit of [0, 10_000]) {
    const preset = lowStockRequest(limit).payload.data.value
    await previewLowStock(preset, actual => { expect(actual).toBe(limit) })
  }
  for (const invalid of [-1, 1.5, 10_001, NaN, Infinity]) {
    expect(() => lowStockRequest(invalid)).toThrow()
  }
  const preset = lowStockRequest(10).payload.data.value
  await expect(previewLowStock(preset, async () => { throw new Error("offline") })).rejects.toThrow("offline")
})
