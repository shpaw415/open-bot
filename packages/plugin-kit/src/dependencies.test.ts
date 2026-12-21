import { expect, test } from "bun:test"
import { matchesPluginRange, validatePluginManifest } from "./manifest"

const base = {
  id: "invoice",
  name: "Invoice",
  description: "Create invoices",
  repo: "example/invoice",
  version: "1.0.0",
  author: "Example",
  category: "utilities",
  compatibility: { minApiVersion: "1.3.0" },
}
test("stable dependency ranges compare numeric components and respect major zero", () => {
  for (const [range, yes, no] of [
    ["1.0.0", "1.0.0", "1.0.1"],
    ["^0.0.3", "0.0.3", "0.0.4"],
    ["^0.3.1", "0.3.5", "0.4.0"],
    ["^1.2.3", "1.10.0", "2.0.0"],
    [">=1.0.0 <2.0.0", "1.0.0", "2.0.0"],
  ] as const) {
    expect(matchesPluginRange(yes, range)).toBe(true)
    for (const v of [no, "beta", "1.2.4-rc"])
      expect(matchesPluginRange(v, range)).toBe(false)
  }
})
test("dependency validation and round trip", () => {
  const valid = {
    ...base,
    dependencies: { ledger: "^1.0.0" },
    optionalDependencies: { mail: "1.0.0" },
  }
  const result = validatePluginManifest(valid)
  expect(result).toMatchObject({
    ok: true,
    manifest: {
      dependencies: valid.dependencies,
      optionalDependencies: valid.optionalDependencies,
    },
  })
  for (const dependencies of [
    null,
    [],
    { ledger: "1.x" },
    { ledger: "beta" },
    { ledger: "01.1.0" },
    { ledger: ">=2.0.0 <1.0.0" },
    { invoice: "1.0.0" },
    { mail: "1.0.0" },
    { frame: "1.0.0" },
    { "../x": "1.0.0" },
    Object.fromEntries(
      Array.from({ length: 33 }, (_, n) => [`p${n}`, "1.0.0"]),
    ),
  ])
    expect(validatePluginManifest({ ...valid, dependencies }).ok).toBe(false)
  expect(
    validatePluginManifest({ ...valid, compatibility: undefined }).ok,
  ).toBe(false)
})
