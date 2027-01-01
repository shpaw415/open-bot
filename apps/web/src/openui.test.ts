import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseOpenUI } from "./openui"

const card = 'Card("Trip", "Leave at 8")'
const single = `root = ${card}`

test("the desktop and renderer guides contain working OpenUI examples", () => {
  const skills = "images/opencode/seed/skills"
  for (const [path, expected] of [
    [`${skills}/ui/SKILL.md`, ["Checklist", "Card", "BarChart", "Table"]],
    [`${skills}/plugin/chat-renderers.md`, ["Checklist"]],
    ["docs/chat-renderers.md", ["BarChart", "Checklist"]],
    ["examples/chat-renderers/README.md", ["Checklist"]],
  ] as const) {
    const text = readFileSync(join(import.meta.dir, "../../..", path), "utf8")
    const blocks = [...text.matchAll(/^```openui\n([\s\S]*?)\n```$/gm)]
    expect(
      blocks.flatMap(
        ([, source]) =>
          parseOpenUI(source)?.map(({ widget }) => widget.typeName) ?? [null],
      ),
    ).toEqual([...expected])
  }
})

test("OpenUI resolves named widgets in display order with literal data", () => {
  const source = [
    "root = Stack([summary, cost, steps])",
    'steps = Checklist("À faire", ["Café", "Café"])',
    'cost = Table("Balance", ["Type", "Amount"], [["Train", -42.5]])',
    'summary = Card("Note", "Use \\"a\\" (today) & <b>tomorrow</b>")',
  ].join("\r\n")
  const result = parseOpenUI(source)
  expect(result?.map((r) => r.id)).toEqual(["summary", "cost", "steps"])
  expect(result?.map((r) => r.widget.props)).toEqual([
    { title: "Note", text: 'Use "a" (today) & <b>tomorrow</b>' },
    { title: "Balance", columns: ["Type", "Amount"], rows: [["Train", -42.5]] },
    { title: "À faire", items: ["Café", "Café"] },
  ])
  expect(
    parseOpenUI('root = BarChart("Zero", ["A", "B"], [0, 0])'),
  ).toHaveLength(1)
})

test("preserves quoted identifiers and falls back before numbers lose precision", () => {
  const table = (value: string) =>
    parseOpenUI(`root = Table("Numbers", ["ID"], [[${value}]])`)
  for (const raw of [
    "9007199254740993",
    "-1234567890123456789",
    "1e-400",
    "0.1234567890123456789",
  ]) {
    expect(table(raw)).toBeNull()
    expect(table(JSON.stringify(raw))?.[0].widget.props).toEqual({
      title: "Numbers",
      columns: ["ID"],
      rows: [[raw]],
    })
  }
  expect(table("9007199254740991")).toHaveLength(1)
  expect(table("-1.2300e-3")).toHaveLength(1)
  expect(table("0.0001")).toHaveLength(1)
  expect(table(JSON.stringify('ID "9007199254740993"'))).toHaveLength(1)
  expect(
    parseOpenUI('root = BarChart("Items", ["A"], [9007199254740993])'),
  ).toBeNull()
})

test("rejects incomplete, repaired, dynamic and unsupported programs as a whole", () => {
  for (const source of [
    "",
    "only text",
    card,
    single.slice(0, -1),
    `${single} junk`,
    `${single}\nignored`,
    'root = Card("a" "b")',
    'root = Card("a", "b", "extra")',
    'root = Checklist("Bad", ["a",])',
    'root = Card("Title", {"text":"Hello"})',
    'root = Image("https://example.com")',
    'root = Card("Item", $name)',
    'root = Query("data")',
    'root = Card("Title", @Run("tool"))',
    "root = Stack([x])\nx = Stack([x])",
    `root = Stack([x, x])\nx = ${card}\ny = ${card}`,
    `root = Stack([x, y])\nx = ${card}\nx = ${card}`,
    `root = Stack([x, y])\nx = ${card}\nz = ${card}`,
    `root = Stack([root])\nroot = ${card}`,
    `root = Stack([x, y])\nx = ${card}\ny = Checklist("Bad", [])`,
    `${single}\nunused = ${card}`,
    `root = Card("a", ${"[".repeat(5000)}0${"]".repeat(5000)})`,
  ])
    expect(parseOpenUI(source)).toBeNull()
})

test("validates dimensions, finite values and size limits", () => {
  const tasks = (n: number) =>
    `root = Checklist("Pack", ${JSON.stringify(Array(n).fill("item"))})`
  const stack = (n: number) => {
    const ids = Array.from({ length: n }, (_, i) => `item${i}`)
    return [
      `root = Stack([${ids}])`,
      ...ids.map((id) => `${id} = ${card}`),
    ].join("\n")
  }
  expect(parseOpenUI(single.padEnd(16_384))).toHaveLength(1)
  expect(parseOpenUI(tasks(40))).toHaveLength(1)
  expect(parseOpenUI(stack(6))).toHaveLength(6)
  for (const source of [
    single.padEnd(16_385),
    tasks(41),
    stack(7),
    'root = Checklist(" ", ["a"])',
    'root = Checklist("Empty", [""])',
    'root = Checklist("Wrong", [7])',
    'root = Table("T", ["A", "B"], [["1"]])',
    'root = Table("T", ["A"], [[true]])',
    'root = Table("T", ["A"], [])',
    'root = BarChart("B", ["A"], [1, 2])',
    'root = BarChart("B", ["A"], [-1])',
    'root = BarChart("B", ["A"], [1e999])',
    'root = BarChart("B", ["A"], ["1"])',
    `root = Card("Title", "${"x".repeat(2001)}")`,
  ])
    expect(parseOpenUI(source)).toBeNull()
})
