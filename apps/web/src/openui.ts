import { createParser, isElementNode } from "@openuidev/lang-core"
import { z } from "zod/v4"

const label = z.string().max(160).regex(/\S/)
const cell = z.union([z.string().max(320), z.number()])
const widget = z.discriminatedUnion("typeName", [
  z.object({
    typeName: z.literal("Card"),
    props: z.object({ title: label, text: z.string().max(2000).regex(/\S/) }),
  }),
  z.object({
    typeName: z.literal("Checklist"),
    props: z.object({ title: label, items: z.array(label).min(1).max(40) }),
  }),
  z.object({
    typeName: z.literal("Table"),
    props: z
      .object({
        title: label,
        columns: z.array(label).min(1).max(8),
        rows: z.array(z.array(cell).max(8)).min(1).max(40),
      })
      .refine(({ rows, columns }) =>
        rows.every((r) => r.length === columns.length),
      ),
  }),
  z.object({
    typeName: z.literal("BarChart"),
    props: z
      .object({
        title: label,
        labels: z.array(label).min(1).max(24),
        values: z.array(z.number().nonnegative()).min(1).max(24),
      })
      .refine(({ labels, values }) => labels.length === values.length),
  }),
])

export type OpenUIWidget = z.infer<typeof widget>

// OpenUI maps positional arguments to properties in schema order. The same
// schemas validate the resolved data before any component sees it.
const components = Object.fromEntries(
  widget.options.map(({ shape }) => [
    shape.typeName.value,
    z.toJSONSchema(shape.props),
  ]),
)
const parser = createParser({
  $defs: {
    ...components,
    Stack: {
      properties: { children: { type: "array" } },
      required: ["children"],
    },
  },
})

function literal(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return true
  if (typeof value === "number")
    return (
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    )
  return (
    depth < 2 &&
    Array.isArray(value) &&
    value.length <= 40 &&
    value.every((item) => literal(item, depth + 1))
  )
}

// JSON.parse and OpenUI can both round the same token. Compare the original
// digits with what React will display, allowing decimal and exponent notation.
function decimal(raw: string) {
  const [mantissa, exponent = "0"] = raw.split(/[eE]/)
  const [whole, fraction = ""] = mantissa.split(".")
  const digits = (whole + fraction).replace(/^0+/, "")
  if (!digits) return "0"
  const scale = digits.length - fraction.length + Number(exponent)
  let end = digits.length
  while (digits[end - 1] === "0") end--
  return `${digits.slice(0, end)}e${scale}`
}

function numbersRoundTrip(body: string) {
  // Already valid JSON containing only arrays, strings and finite numbers.
  // Skip quoted text (including escaped quotes) and compare magnitudes.
  for (const [, raw] of body.matchAll(
    /"(?:[^"\\]|\\.)*"|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
  )) {
    if (raw && decimal(raw) !== decimal(String(Number(raw)))) return false
  }
  return true
}

// The streaming parser repairs incomplete syntax and can skip bad lines.
// Admit only a flat set of literal calls, optionally grouped by one Stack.
// This also bounds reference expansion *before* OpenUI resolves the tree.
export function parseOpenUI(source: string) {
  if (!source || source.length > 16_384) return null
  try {
    const lines = source
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (!lines.length || lines.length > 7) return null
    const stack = /^root\s*=\s*Stack\s*\(\s*\[([^\]]+)\]\s*\)$/.exec(lines[0])
    const refs = stack ? stack[1].split(",").map((s) => s.trim()) : ["root"]
    const leaves = stack ? lines.slice(1) : lines
    if (
      refs.length !== leaves.length ||
      new Set(refs).size !== refs.length ||
      (stack && refs.includes("root"))
    )
      return null

    const calls = new Map<string, { name: string; args: unknown[] }>()
    for (const line of leaves) {
      const call = /^([a-z]\w{0,31})\s*=\s*([A-Z][a-zA-Z]*)\s*\((.*)\)$/.exec(
        line,
      )
      if (!call) return null
      const [, id, name, body] = call
      if (
        !refs.includes(id) ||
        calls.has(id) ||
        !Object.hasOwn(components, name)
      )
        return null
      const args: unknown[] = JSON.parse(`[${body}]`)
      if (
        args.length > 3 ||
        !args.every((v) => literal(v)) ||
        !numbersRoundTrip(body)
      )
        return null
      calls.set(id, { name, args })
    }

    const { root, meta } = parser.parse(lines.join("\n"))
    if (
      !root ||
      root.statementId !== "root" ||
      root.partial ||
      meta.incomplete ||
      meta.errors.length ||
      meta.unresolved.length ||
      meta.orphaned.length ||
      meta.statementCount !== lines.length
    )
      return null
    const nodes = root.typeName === "Stack" ? root.props.children : [root]
    if (!Array.isArray(nodes) || nodes.length !== refs.length) return null
    const result: { id: string; widget: OpenUIWidget }[] = []
    for (const [index, node] of nodes.entries()) {
      const id = refs[index]
      const call = calls.get(id)
      if (
        !call ||
        !isElementNode(node) ||
        node.partial ||
        node.hasDynamicProps ||
        node.statementId !== id ||
        node.typeName !== call.name
      )
        return null
      const parsed = widget.parse(node)
      // Reject lossy parser recovery, including dropped or coerced arguments.
      if (
        JSON.stringify(Object.values(parsed.props)) !==
        JSON.stringify(call.args)
      )
        return null
      result.push({ id, widget: parsed })
    }
    return result
  } catch {
    return null
  }
}
