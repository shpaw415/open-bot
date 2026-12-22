import { expect, test } from "bun:test"
import example from "../../../examples/appearance/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import {
  appearanceLists,
  appearanceOptions,
  applyAppearancePack,
  styleSlots,
} from "./appearance"
import { pluginPermissionSummary, validatePluginManifest } from "./manifest"
import { resolveTheme } from "./theme"

test("Night Garden is a serverless, permission-free plugin with an optional tools style", () => {
  const result = validatePluginManifest(example)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  const m = result.manifest
  expect<unknown>(m.dashboard?.appearance).toEqual(example.dashboard.appearance)
  expect(m.dashboard?.pages).toBeUndefined()
  expect(pluginPermissionSummary(m).join(" ")).toContain("appearance")
  const pack = m.dashboard?.appearance?.packs?.[0]
  if (!pack) throw Error("Pack missing")
  const selection = applyAppearancePack({ tools: "other:tools" }, m.id, pack)
  expect(selection.theme).toBe("night-garden:fern")
  expect(selection.tools).toBe("other:tools")
  for (const mode of ["light", "dark"] as const) {
    const colors = m.dashboard?.appearance?.tokens?.[0]?.colors?.[mode]
    expect(
      resolveTheme(mode, m.dashboard?.themes?.[0]?.[mode], colors).rejected,
    ).toEqual([])
  }
})
test("schema and runtime agree on every preset choice", () => {
  const lists = schema.properties.dashboard.properties.appearance.properties
  for (const slot of styleSlots) {
    const node = lists[appearanceLists[slot]].items
    expect(node.additionalProperties).toBe(false)
    for (const [field, choices] of Object.entries(appearanceOptions[slot]))
      expect(Reflect.get(node.properties, field).enum).toEqual(choices)
  }
})
test("an old host, a dangling reference, duplicate presets and unbounded or executable styles are refused", () => {
  const { dashboard } = example
  expect(
    validatePluginManifest({
      ...example,
      compatibility: { minApiVersion: "1.5.0" },
    }).ok,
  ).toBe(false)
  const base = { id: "a", name: "A" }
  for (const appearance of [
    {},
    { chat: [] },
    { packs: [{ ...base, theme: "elsewhere" }] },
    { packs: [{ ...base, chat: "cat" }] },
    { chats: Array(2).fill({ ...base, thinking: "dots" }) },
    { cursors: [{ ...base, shape: "url(https://bad.test)" }] },
    { brands: [{ ...base, art: "a".repeat(65) }] },
    { brands: [{ ...base, badge: "<script>" }] },
    { sounds: [{ ...base, volume: 1 }] },
    { tokens: [{ ...base, colors: { light: { message: "red" } } }] },
    { tokens: [{ ...base, font: "data:text/css,bad" }] },
    { tokens: [{ ...base, radius: "pill", css: "body{}" }] },
    { tools: [{ ...base, charts: "__proto__" }] },
    { desktops: [{ ...base, wallpaper: "url(x)" }] },
    {
      chromes: Array.from({ length: 5 }, (_, i) => ({
        ...base,
        id: String(i),
        surface: "solid",
      })),
    },
  ])
    expect(
      validatePluginManifest({
        ...example,
        dashboard: { ...dashboard, appearance },
      }).ok,
    ).toBe(false)
})
