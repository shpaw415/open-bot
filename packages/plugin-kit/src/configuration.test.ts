import { expect, test } from "bun:test"
import { configurationIndex, configurationIssues, type PluginConfiguration } from "./configuration"
import { validatePluginManifest, type PluginManifest } from "./manifest"

const c: PluginConfiguration = {
  workflows: [
    { id: "low-stock", settings: ["threshold"], vault: ["inventory"], checks: ["boundary"] },
  ],
  cases: [{ id: "boundary", kind: "tool", field: "flagged", equals: true }],
  optionalSettings: ["password"],
  optionalVault: ["optional"],
}
const m: PluginManifest = {
  id: "stock-tracker",
  name: "Stock",
  version: "1.0.0",
  author: "someone",
  repo: "someone/stock-tracker",
  tags: [],
  description: "Thresholds",
  category: "tools",
  compatibility: { minApiVersion: "1.13.0" },
  configuration: c,
  tools: [{ name: "config", content: "#!/usr/bin/env bun\n// source reviewed separately" }],
  permissions: { vaultRead: ["inventory"], vaultCreate: ["optional"] },
  configs: [
    { key: "threshold", type: "number", min: 0, label: "Threshold", def: "10" },
    { key: "password", type: "secret", label: "Key", def: "" },
  ],
}
test("declarations partition all inputs and resolve every case with a versioned executable", () => {
  expect(validatePluginManifest(m)).toMatchObject({ ok: true })
  const bad: unknown[] = [
    null,
    {},
    { ...c, optionalSettings: [] },
    { ...c, optionalSettings: ["threshold", "password"] },
    { ...c, optionalVault: [] },
    { ...c, inputs: ["stock"] },
    { ...c, bindings: ["inventory"] },
    { ...c, workflows: [...c.workflows, ...c.workflows] },
    { ...c, workflows: [null] },
    { ...c, cases: [] },
    { ...c, cases: [null] },
    { ...c, cases: [{ ...c.cases[0], field: "ok" }] },
    { ...c, cases: [{ ...c.cases[0], script: "true" }] },
    { ...c, cases: [{ id: "boundary", kind: "provider", provider: "unknown" }] },
    { ...c, cases: [{ id: "boundary", kind: "owner", outcome: "fine" }] },
  ]
  for (const configuration of bad)
    expect(validatePluginManifest({ ...m, configuration }).ok).toBe(false)
  for (const other of [
    { tools: [] },
    { compatibility: { minApiVersion: "1.12.0" } },
    { configs: [m.configs![0], { ...m.configs![1], def: "stored" }] },
    { permissions: { vaultRead: ["inventory"], vaultCreate: ["optional", "inventory"] } },
  ])
    expect(validatePluginManifest({ ...m, ...other }).ok).toBe(false)
})
test("host provider forms cannot be declared as plugin structured bindings", () => {
  const bad = {
    ...m,
    permissions: { vaultRead: ["inventory"], vaultCreate: ["cloudflare"] },
    configuration: { ...c, optionalVault: ["cloudflare"], bindings: ["cloudflare"] },
  }
  expect(validatePluginManifest(bad).ok).toBe(false)
  expect(configurationIssues(bad, "")).toContainEqual({
    path: "configuration.bindings",
    message: "Shared provider keys cannot be used as structured bindings",
  })
  expect(
    validatePluginManifest({ ...bad, configuration: { ...bad.configuration, bindings: [] } }).ok,
  ).toBe(true)
})
test("guides cover optional inputs and the reviewed directive maps every outcome", () => {
  const index = configurationIndex(c)
  expect(index).toBe(
    "workflows=low-stock settings=password,threshold vault=inventory,optional inputs=- checks=boundary",
  )
  const guide = index + "\nob-plugin configure stock-tracker --plan\nob-plugin verify stock-tracker"
  const directive = "Workflow low-stock Quantity 10 is flagged and 11 is clear."
  expect(configurationIssues(m, guide, directive)).toEqual([])
  expect(configurationIssues(m, guide)).toHaveLength(1)
  expect(
    configurationIssues(m, guide + "\nopen-bot config guide placeholder", directive),
  ).toHaveLength(1)
  expect(configurationIssues(m, guide.replace(",optional", ""), directive)).toHaveLength(1)
  expect(configurationIssues(m, guide, undefined, true)).toEqual([])
  const old = { ...m, configuration: undefined, compatibility: undefined }
  expect(validatePluginManifest(old).ok).toBe(true)
  expect(configurationIssues(old, guide, directive)).toHaveLength(1)
})
