import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { pluginPermissionSummary, validatePluginManifest } from "./manifest"
import { implementsService, matchesServiceShape } from "./plugin-services"

function example(name: string) {
  return JSON.parse(
    readFileSync(
      new URL(
        "../../../examples/plugin-services/" + name + "/open-bot.plugin.json",
        import.meta.url,
      ),
      "utf8",
    ),
  )
}

test("both generations survive manifest normalization and are disclosed", () => {
  for (const name of ["accounting", "invoicing"]) {
    const parsed = validatePluginManifest(example(name))
    if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
    expect(validatePluginManifest(parsed.manifest)).toEqual(parsed)
    const summary = pluginPermissionSummary(parsed.manifest).join(" ")
    expect(summary).toContain("accounting.v1")
    expect(summary).toContain("accounting.v2")
  }
})

test("only private consumers and dedicated bounded worker exports can declare services", () => {
  const p = example("accounting"),
    c = example("invoicing")
  const contract = p.services.exports[0],
    method = contract.methods[0]
  const provider = (item: unknown) => ({
    ...p,
    files: [p.files[0]],
    services: { exports: [item] },
  })
  for (const bad of [
    { ...p, compatibility: { minApiVersion: "1.3.0" } },
    { ...p, services: {} },
    { ...p, services: { ...p.services, ...c.services } },
    { ...p, permissions: { notifications: true } },
    { ...p, dashboard: c.dashboard, files: [...p.files, ...c.files] },
    { ...p, files: p.files.map((f: object) => ({ ...f, exec: true })) },
    { ...p, files: p.files.map((f: object) => ({ ...f, vendored: true })) },
    { ...p, services: { exports: [contract, contract] } },
    {
      ...c,
      services: { imports: [c.services.imports[0], c.services.imports[0]] },
    },
    { ...c, dashboard: undefined },
    { ...c, dashboard: { pages: { entry: "server.ts", public: true } } },
    ...["accounting", "accounting.v0", "accounting.v1.0", "accounting.V2"].map(
      (v) => provider({ ...contract, interface: v }),
    ),
    provider({ ...contract, entry: "unknown.ts" }),
    provider({ ...contract, methods: [method, method] }),
    provider({ ...contract, methods: [{ ...method, unknown: true }] }),
    provider({
      ...contract,
      methods: [{ ...method, input: { value: "object" } }],
    }),
    provider({
      ...contract,
      methods: [{ ...method, output: Array(26).fill("string") }],
    }),
  ])
    expect(validatePluginManifest(bad).ok).toBe(false)
})

test("additional provider methods are safe, changed shapes or majors are incompatible", () => {
  const [legacy, current] = example("accounting").services.exports
  const request = example("invoicing").services.imports[0]
  expect(
    implementsService(
      { ...legacy, methods: [...legacy.methods, { name: "extra" }] },
      request,
    ),
  ).toBe(true)
  expect(implementsService(current, request)).toBe(false)
  expect(
    implementsService({ ...current, interface: legacy.interface }, request),
  ).toBe(false)
  expect(
    implementsService(
      {
        ...legacy,
        methods: [{ ...legacy.methods[0], output: { total: "string" } }],
      },
      request,
    ),
  ).toBe(false)
  expect(matchesServiceShape({ total: "number" }, { total: Infinity })).toBe(
    false,
  )
  expect(
    matchesServiceShape({ total: "number" }, { total: 42, extra: false }),
  ).toBe(false)
  expect(matchesServiceShape({ toString: "string" as const }, {})).toBe(false)
})
