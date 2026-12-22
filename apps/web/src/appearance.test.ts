import { expect, test } from "bun:test"
import night from "../../../examples/appearance/open-bot.plugin.json"
import { validatePluginManifest } from "../../../packages/plugin-kit/src/manifest"
import { appearanceCatalog, appearanceSuspended } from "./appearance"
import type { InstalledPluginInfo } from "./plugin-ui"

function example(pluginId: string): InstalledPluginInfo {
  const result = validatePluginManifest({ ...night, id: pluginId })
  if (!result.ok) throw Error("invalid fixture")
  return {
    pluginId,
    id: pluginId,
    version: "1.0.0",
    name: pluginId,
    enabled: true,
    description: night.description,
    author: night.author,
    repo: night.repo,
    permissions: [],
    readme: null,
    createdAt: 1,
    updatedAt: 1,
    manifest: {
      dashboard: {
        themes: result.manifest.dashboard?.themes,
        appearance: result.manifest.dashboard?.appearance,
      },
    },
  }
}
test("cross-plugin overrides are independent even with the same local names", () => {
  const a = example("aa")
  const b = example("bb")
  const catalog = appearanceCatalog([
    a,
    b,
    { ...example("cc"), enabled: false },
    { ...example("dd"), packReleased: true },
  ])
  expect(catalog.packs.map((p) => p.key)).toEqual(["aa:garden", "bb:garden"])
  const selected = catalog.resolve({
    theme: "aa:fern",
    chat: "bb:paper",
    sounds: "dd:chime",
    cursor: "cc:drops",
  })
  expect(selected.theme).toBe(a.manifest.dashboard?.themes?.[0])
  expect(selected.styles.chat).toBe(
    b.manifest.dashboard?.appearance?.chats?.[1],
  )
  expect(selected.styles.cursor).toBeUndefined()
  expect(selected.styles.sounds).toBeUndefined()
  const broken = example("bad")
  const preset = broken.manifest.dashboard?.appearance?.tokens?.[0]
  if (!preset) throw Error("Style missing")
  Object.assign(preset, {
    font: "url(evil)",
  })
  expect(appearanceCatalog([broken]).packs).toHaveLength(0)
})
test("a protected pane always takes priority, including settings and recovery", () => {
  for (const path of [
    "/config/appearance",
    "/config?tab=appearance",
    "/admin",
    "/setup",
    "/config/keys",
    "/config/providers",
  ]) {
    expect(appearanceSuspended(path, "/chat")).toBe(true)
    expect(appearanceSuspended("/desk", path)).toBe(true)
  }
  expect(appearanceSuspended("/chat", "/projects")).toBe(false)
  expect(appearanceSuspended("/desk", null)).toBe(false)
})
