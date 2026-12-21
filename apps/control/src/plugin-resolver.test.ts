import { expect, test } from "bun:test"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { edges, type Graph } from "./plugin-dependencies"
import { resolveDependencies } from "./plugin-resolver"

const one = "1.0.0",
  two = "2.0.0"
function plugin(
  id: string,
  dependencies: Record<string, string> = {},
  version = one,
) {
  return { id, version, dependencies } as PluginManifest
}
function resolve(
  root: PluginManifest,
  releases: PluginManifest[],
  installed: PluginManifest[] = [],
  fixed: string[] = [],
) {
  const graph: Graph = new Map(
    installed.map((manifest) => [manifest.id, { manifest, enabled: true }]),
  )
  return resolveDependencies(graph, root, {
    fixed: (id) => fixed.includes(id),
    versions: async (id) =>
      releases.filter((m) => m.id === id).map((m) => m.version),
    release: async (id, v) =>
      releases.find((m) => m.id === id && m.version === v) ?? null,
  })
}
test("a diamond backtracks to the newest compatible release and reuses an installed pin", async () => {
  const root = plugin("root", { aa: one, bb: one })
  const releases = [
    plugin("aa", { dd: "^1.0.0" }),
    plugin("bb", { dd: ">=1.1.0 <1.5.0" }),
    ...["1.1.0", "1.4.0", "1.6.0"].map((v) => plugin("dd", {}, v)),
  ]
  const result = await resolve(root, releases)
  expect(result.changes).toEqual(["dd", "aa", "bb", "root"])
  expect(result.graph.get("dd")?.manifest.version).toBe("1.4.0")
  const reused = await resolve(root, releases, [plugin("dd", {}, "1.1.0")])
  expect(reused.changes).toEqual(["aa", "bb", "root"])
})
test("old constraints drop out regardless of declaration order", async () => {
  for (const deps of [
    { dd: two, aa: two },
    { aa: two, dd: two },
  ]) {
    const result = await resolve(
      plugin("root", deps),
      [plugin("aa", { dd: two }, two), plugin("dd", {}, two)],
      [plugin("aa", { dd: one }), plugin("dd")],
    )
    expect(result.issues).toEqual([])
    expect(result.changes).toEqual(["dd", "aa", "root"])
  }
})
test("cycles, missing and managed versions cannot be overridden", async () => {
  await expect(
    resolve(plugin("root", { aa: one }), [plugin("aa", { root: one })]),
  ).rejects.toThrow(/cycle/)
  await expect(resolve(plugin("root", { aa: one }), [])).rejects.toThrow(
    /missing/,
  )
  await expect(
    resolve(plugin("root", { aa: two }), [], [plugin("aa")], ["aa"]),
  ).rejects.toThrow(/incompatible/)
  const override = await resolve(
    plugin("aa", {}, two),
    [],
    [plugin("aa"), plugin("bb", { aa: one })],
  )
  expect(override.issues).toMatchObject([
    { provider: "aa", consumer: "bb", status: "incompatible" },
  ])
})
test("optional plugins do not pull code or block upgrades", async () => {
  const result = await resolve(
    { ...plugin("root"), optionalDependencies: { mail: one } },
    [],
    [plugin("mail", {}, two)],
  )
  expect(result.changes).toEqual(["root"])
  expect(edges(result.graph)).toMatchObject([
    { status: "incompatible", optional: true },
  ])
})
