import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import {
  needsMessageConsent,
  pluginPermissionSummary,
  validatePluginManifest,
} from "./manifest"

test("managed sharing requires API 1.12, app, page server and fresh install consent", () => {
  const plugin = {
    ...stock,
    compatibility: { minApiVersion: "1.12.0" },
    permissions: { desktopShare: true },
  }
  const base = validatePluginManifest(stock)
  const next = validatePluginManifest(plugin)
  if (!base.ok || !next.ok)
    throw Error(
      JSON.stringify([base.ok || base.issues, next.ok || next.issues]),
    )
  expect(schema.properties.permissions.properties.desktopShare.const).toBe(true)
  expect(base.manifest.permissions).not.toHaveProperty("desktopShare")
  expect(next.manifest.permissions?.desktopShare).toBe(true)
  expect(needsMessageConsent(base.manifest, next.manifest)).toBe(true)
  expect(needsMessageConsent(next.manifest, next.manifest)).toBe(false)
  expect(pluginPermissionSummary(next.manifest).join(" ")).toContain(
    "Chrome tab",
  )
  for (const bad of [
    { permissions: { desktopShare: "yes" } },
    { permissions: { desktopShare: false } },
    { compatibility: undefined },
    { compatibility: { minApiVersion: "1.11.0" } },
    { dashboard: { ...stock.dashboard, tabs: [] } },
    { dashboard: { ...stock.dashboard, pages: undefined } },
  ])
    expect(validatePluginManifest({ ...plugin, ...bad }).ok).toBe(false)
})
