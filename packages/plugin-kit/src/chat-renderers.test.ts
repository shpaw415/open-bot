import { expect, test } from "bun:test"
import example from "../../../examples/chat-renderers/open-bot.plugin.json"
import { pluginPermissionSummary, validatePluginManifest } from "./manifest"

test("the Chat Previews example round-trips and discloses languages and interaction", () => {
  const result = validatePluginManifest(example)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  expect(result.manifest.chat).toEqual(example.chat)
  expect(validatePluginManifest(result.manifest)).toEqual(result)
  const permissions = pluginPermissionSummary(result.manifest).join(" ")
  expect(permissions).toContain("mermaid")
  expect(permissions).toContain("openui")
  expect(permissions).toContain("interactive")
})

test("renderer declarations have closed keys and unique, bounded, non-executable sources", () => {
  const r = example.chat.renderers[0]!
  for (const renderers of [
    null,
    [],
    [null],
    Array(9).fill(r),
    [r, r],
    [r, { ...r, id: "other" }],
    ...[
      { id: "../bad" },
      { languages: [] },
      { languages: ["Java Script"] },
      { languages: ["plugin-card"] },
      { languages: ["x", "x"] },
      { entry: "missing.html" },
      { entry: "mermaid.min.js" },
      { scripts: ["diagram.html"] },
      { scripts: ["unknown.js"] },
      { scripts: ["mermaid.min.js", "mermaid.min.js"] },
      { interactive: 1 },
      { autoHeight: "yes" },
      { network: true },
    ].map((patch) => [{ ...r, ...patch }]),
  ]) {
    expect(validatePluginManifest({ ...example, chat: { renderers } }).ok).toBe(
      false,
    )
  }
  for (const patch of [
    { compatibility: { minApiVersion: "1.1.0" } },
    { compatibility: undefined },
    { files: example.files.map((f) => ({ ...f, exec: true })) },
    {
      files: example.files.map((f) => ({
        ...f,
        vendored: example.files[1]!.vendored,
      })),
    },
  ])
    expect(validatePluginManifest({ ...example, ...patch }).ok).toBe(false)
})
