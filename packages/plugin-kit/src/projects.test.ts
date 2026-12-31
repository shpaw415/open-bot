import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import {
  needsMessageConsent,
  pluginPermissionSummary,
  PROJECT_PERMISSIONS,
  validatePluginManifest,
} from "./manifest"

const base = { ...stock, compatibility: { minApiVersion: "1.11.0" } }

test("project scopes are optional, independent and reviewed on escalation", () => {
  const field = schema.properties.permissions.properties.projects
  expect(field.items.enum).toEqual([...PROJECT_PERMISSIONS])
  expect(field.uniqueItems).toBe(true)
  const original = validatePluginManifest(stock)
  if (!original.ok) throw Error(JSON.stringify(original.issues))
  expect(original.manifest.permissions).not.toHaveProperty("projects")
  const all = validatePluginManifest({
    ...base,
    permissions: { projects: [...PROJECT_PERMISSIONS] },
  })
  if (!all.ok) throw Error(JSON.stringify(all.issues))
  for (const [scope, label] of [
    ["read", "Lists personal"],
    ["create", "Creates personal"],
    ["edit", "Renames personal"],
  ] as const) {
    const result = validatePluginManifest({
      ...base,
      permissions: { projects: [scope] },
    })
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    const { manifest } = result
    expect(manifest.permissions?.projects).toEqual([scope])
    expect(pluginPermissionSummary(manifest).join(" ")).toContain(label)
    expect(needsMessageConsent(undefined, manifest)).toBe(true)
    expect(needsMessageConsent(original.manifest, manifest)).toBe(true)
    expect(needsMessageConsent(manifest, all.manifest)).toBe(true)
    expect(needsMessageConsent(all.manifest, manifest)).toBe(false)
    expect(needsMessageConsent(manifest, manifest)).toBe(false)
  }
})

test("invalid project scopes, missing page servers and older API declarations fail", () => {
  for (const change of [
    { compatibility: undefined },
    { compatibility: { minApiVersion: "1.10.0" } },
    { dashboard: undefined },
    ...[
      null,
      true,
      "edit",
      [],
      ["edit", "edit"],
      ["read", "delete"],
      ["create", 1],
    ].map((projects) => ({ permissions: { projects } })),
  ]) {
    const result = validatePluginManifest({
      ...base,
      permissions: { projects: ["edit"] },
      ...change,
    })
    if (result.ok) throw Error(JSON.stringify(change))
    expect(
      result.issues.some(
        (i) =>
          i.path === "permissions.projects" ||
          i.path === "compatibility.minApiVersion",
      ),
    ).toBe(true)
  }
})
