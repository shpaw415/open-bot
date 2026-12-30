import { expect, test } from "bun:test"
import example from "../../../examples/dashboard-language/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import {
  dashboardMessages,
  validateDashboardLanguages,
} from "./dashboard-languages"
import { pluginPermissionSummary, validatePluginManifest } from "./manifest"

const pack = example.dashboard.languages[0]!
test("a language-only plugin round trips, discloses its offer and covers the public keys", () => {
  const result = validatePluginManifest(example)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  expect(result.manifest.dashboard?.languages).toEqual([pack])
  expect(pluginPermissionSummary(result.manifest).join(" ")).toContain(
    "dashboard languages · es",
  )
  const props =
    schema.properties.dashboard.properties.languages.items.properties
  expect(props.messages.propertyNames.enum).toEqual(
    Object.keys(dashboardMessages),
  )
  expect(Object.keys(pack.messages)).toEqual(Object.keys(dashboardMessages))
  for (const compatibility of [undefined, { minApiVersion: "1.9.0" }])
    expect(validatePluginManifest({ ...example, compatibility }).ok).toBe(false)
})

test("rejects ambiguous or unsafe translations and preserves partial packs", () => {
  const sample = {
    code: "zh-Hant-TW",
    name: "繁體中文",
    messages: { "nav.home": "首頁" },
  }
  expect(validateDashboardLanguages([sample, pack])).toEqual([])
  for (const code of [
    "fr",
    "en",
    "fr-CA",
    "en-US",
    "eng",
    "iw",
    "ES",
    "es_mx",
    "xx-XX-extra",
    "中文",
  ])
    expect(validateDashboardLanguages([{ ...pack, code }])).not.toEqual([])
  for (const bad of [
    null,
    {},
    [],
    [null],
    [sample, sample],
    Array(5).fill(sample),
    [{ ...sample, js: "a" }],
    [{ ...sample, name: "a".repeat(49) }],
    [{ ...sample, name: "a\u202db" }],
  ])
    expect(validateDashboardLanguages(bad)).not.toEqual([])
  for (const messages of [
    {},
    [],
    null,
    { approve: "Allow" },
    { constructor: "a" },
    JSON.parse('{"__proto__":"a"}'),
    Object.create(sample.messages),
    ...[
      "",
      " ",
      " padded",
      "no\nline",
      "yes\u2069",
      "<b>Hi</b>",
      "{username}",
      "a".repeat(161),
      4,
    ].map((text) => ({ "nav.home": text })),
  ]) {
    expect(
      validatePluginManifest({
        ...example,
        dashboard: { languages: [{ ...sample, messages }] },
      }).ok,
    ).toBe(false)
  }
})
