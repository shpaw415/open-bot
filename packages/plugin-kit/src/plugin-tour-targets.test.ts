import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import { type PluginTourTarget, validatePluginManifest, validTourTargets } from "./index"

const field: PluginTourTarget = {
  page: "app:stock", target: "item-name", action: "input", risk: "none",
  purpose: "Name a product", behavior: "Edits the draft",
}
const { tours, tourTargets, ...dashboard } = stock.dashboard
const withoutTour = {
  ...stock, dashboard, files: stock.files.filter(file => file.source !== "tour.json"),
}

test("targets round-trip without a tour or tour file, and existing tours need no catalog", () => {
  if (!validTourTargets(tourTargets, ["stock"])) throw Error("Invalid Stock Dashboard targets")
  const result = validatePluginManifest({ ...withoutTour, dashboard: { ...dashboard, tourTargets } })
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  expect(result.manifest.dashboard?.tourTargets).toEqual(tourTargets)
  expect(result.manifest.dashboard?.tours).toBeUndefined()
  const legacy = validatePluginManifest({ ...stock, dashboard: { ...dashboard, tours } })
  if (!legacy.ok) throw Error(JSON.stringify(legacy.issues))
  expect(legacy.manifest.dashboard).not.toHaveProperty("tourTargets")
})

test("Stock Dashboard gives each registered control one stable anchor", async () => {
  expect(validatePluginManifest(stock).ok).toBe(true)
  const html = await Bun.file(new URL("../../../examples/stock-dashboard/server/index.html", import.meta.url)).text()
  const names = Array.from(html.matchAll(/data-ob-tour="([^"]+)"/g), match => match[1])
  expect(names.sort()).toEqual(tourTargets.map(t => t.target).sort())
  expect(tourTargets.find(t => t.target === "stock.add")?.risk).toBe("write")
})

test("manifest rejects page and iframe tabs, undeclared tabs and extra fields", () => {
  const tabs = [...dashboard.tabs, { id: "external", kind: "iframe", title: "Link", url: "https://example.org" }]
  for (const patch of [{ page: "app:summary" }, { page: "app:external" }, { page: "app:missing" }, { autoClick: true }]) {
    const result = validatePluginManifest({
      ...withoutTour, dashboard: { ...dashboard, tabs, tourTargets: [{ ...field, ...patch }] },
    })
    if (result.ok) throw Error(`Accepted ${JSON.stringify(patch)}`)
    expect(result.issues.some(issue => issue.path.startsWith("dashboard.tourTargets"))).toBe(true)
  }
})

test("schema and validator accept simple app routes and stable names only", () => {
  const pagePattern = new RegExp(schema.properties.dashboard.properties.tourTargets.items.properties.page.pattern)
  const namePattern = new RegExp(schema.$defs.tourTargetName.pattern)
  const page = "app:stock/Item_1/edit-draft"
  expect(pagePattern.test(page)).toBe(true)
  expect(namePattern.test("stock.edit-name")).toBe(true)
  expect(validTourTargets([{ ...field, page, target: "stock.edit-name" }], ["stock"])).toBe(true)
  for (const page of ["/chat", "app:stock/", "app:stock//a", "app:stock/..", "app:stock/%2f", "app:stock/a?b", "app:stock/a#b"]) {
    expect(pagePattern.test(page)).toBe(false)
    expect(validTourTargets([{ ...field, page }], ["stock"])).toBe(false)
  }
  for (const target of ["page", "#name", ".name", "stock..name", "stock.", "input[name]", "two words"]) {
    expect(namePattern.test(target)).toBe(false)
    expect(validTourTargets([{ ...field, target }], ["stock"])).toBe(false)
  }
})

test("prerequisites can be shared or forward references, but must resolve without cycles", () => {
  const a = { ...field, target: "a", requires: ["b", "c"] }
  const b = { ...field, target: "b", requires: ["c"] }
  const c = { ...field, target: "c", page: "app:second" }
  const tabs = ["stock", "second"]
  expect(validTourTargets([a, b, c], tabs)).toBe(true)
  expect(validTourTargets([a, b], tabs)).toBe(false)
  expect(validTourTargets([a, b, c, { ...c, page: field.page }], tabs)).toBe(false)
  for (const requires of [["a"], ["c"], ["missing"]]) {
    expect(validTourTargets([a, b, { ...c, requires }], tabs)).toBe(false)
  }
})

test("malformed and oversized catalogs fail validation", () => {
  const list = schema.properties.dashboard.properties.tourTargets
  const props = list.items.properties
  const entries = Array.from({ length: list.maxItems }, (_, i) => ({ ...field, target: `item-${i}` }))
  expect(validTourTargets(entries, ["stock"])).toBe(true)
  for (const value of [null, field, [null], [field, ...entries]]) expect(validTourTargets(value, ["stock"])).toBe(false)
  for (const patch of [
    { action: "execute" }, { risk: undefined }, { risk: "safe" }, { purpose: " " }, { behavior: null },
    { example: 1 }, { keywords: [""] }, { keywords: ["one", "one"] }, { requires: "item-name" },
    { target: "x".repeat(schema.$defs.tourTargetName.maxLength + 1) },
    { purpose: "x".repeat(props.purpose.maxLength + 1) }, { behavior: "x".repeat(props.behavior.maxLength + 1) },
    { example: "x".repeat(props.example.maxLength + 1) }, { keywords: ["x".repeat(props.keywords.items.maxLength + 1)] },
  ]) expect(validTourTargets([{ ...field, ...patch }], ["stock"])).toBe(false)
})
