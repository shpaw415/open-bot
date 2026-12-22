import { expect, test } from "bun:test"
import { dialogData, isAgentUI, validSubmission } from "./index"

const field = {
  type: "select",
  label: "Size",
  id: "size",
  options: ["S", "L"],
  required: true,
}
const form = {
  engine: "json",
  size: "medium",
  displayOnly: false,
  components: [field],
}
test("only known fields, constraints and unique safe IDs can be rendered", () => {
  expect(isAgentUI(form)).toBe(true)
  for (const override of [
    { type: "password" },
    { id: "constructor" },
    { id: "__proto__" },
    { options: ["S", "S"] },
    { options: ["New York", "New  York"] },
    { default: "XL" },
    { required: 1 },
    { onChange: "fetch()" },
  ])
    expect(
      isAgentUI({ ...form, components: [{ ...field, ...override }] }),
    ).toBe(false)
  for (const components of [
    [field, field],
    [],
    Array(49).fill({ type: "heading", text: "Hi" }),
  ])
    expect(isAgentUI({ ...form, components })).toBe(false)
  expect(isAgentUI({ ...form, html: "<div>" })).toBe(false)
  expect(
    isAgentUI({ ...form, engine: "html", components: undefined, html: "x" }),
  ).toBe(false)
})
test("reject defaults that browser controls would silently change or hide", () => {
  for (const [type, value] of [
    ["text", "a\nb"],
    ["date", "0000-01-01"],
  ]) {
    expect(
      isAgentUI({
        ...form,
        components: [{ id: "item", label: "Item", type, default: value }],
      }),
    ).toBe(false)
  }
})
test("validate typed fields beyond browser constraints", () => {
  const ui = {
    ...form,
    components: [
      field,
      { type: "date", id: "day", label: "Day" },
      { type: "number", id: "n", label: "Count", min: 0, max: 5 },
      { type: "switch", id: "toggle", label: "Enable" },
      { type: "color", id: "brand", label: "Brand" },
    ],
  }
  if (!isAgentUI(ui)) throw Error("invalid form")
  expect(
    validSubmission(ui, {
      size: "L",
      day: "2024-02-29",
      n: 5,
      toggle: true,
      brand: "#00AAff",
    }),
  ).toBe(true)
  for (const data of [
    { size: "" },
    { size: "M" },
    { other: true },
    { day: "2023-02-29" },
    { n: "5" },
    { n: 6 },
    { toggle: 1 },
    { brand: "red" },
  ])
    expect(validSubmission(ui, { size: "S", ...data })).toBe(false)
  expect(validSubmission(ui, {})).toBe(false)
})
test("the sandbox can propose bounded JSON only", () => {
  expect(dialogData({ sizes: [25, 32], details: { name: "a" } })).toBe(true)
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  for (const v of [
    null,
    [],
    cycle,
    { x: "a".repeat(8192) },
    { bad: NaN },
    { date: new Date() },
    JSON.parse('{"__proto__":{}}'),
    { items: new Array(600) },
  ])
    expect(dialogData(v)).toBe(false)
})
