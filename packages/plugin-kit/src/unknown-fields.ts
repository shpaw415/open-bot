import schemaDocument from "../schema/open-bot.plugin.schema.json"

// The part of JSON Schema this schema uses: objects with named properties —
// closed wherever `additionalProperties` is false — arrays with an item
// schema, maps whose values share one schema, and internal `#/$defs/…`
// references. A node with none of these (a `oneOf`/`if` on `required`, a
// bare string) constrains no keys and is walked no further.
type SchemaNode = {
  $ref?: string
  properties?: Record<string, SchemaNode>
  additionalProperties?: boolean | SchemaNode
  items?: SchemaNode
  $defs?: Record<string, SchemaNode>
}

const schema = schemaDocument as unknown as SchemaNode

export type UnknownField = {
  // The key as the author wrote it.
  key: string
  // The key as an issue may print it: the bare name, or a JSON-quoted string
  // when the name itself would not read as one (a dot, brackets, a newline).
  label: string
  // Where it sits, in the validator's path notation: `tools`,
  // `cron[1].everySecond`, `dashboard.pages["a key with a dot"]`.
  path: string
  // The keys that are valid there.
  known: string[]
}

function resolve(node: SchemaNode): SchemaNode {
  let current = node
  for (let hop = 0; current.$ref && hop < 8; hop++) {
    current = schema.$defs?.[current.$ref.replace("#/$defs/", "")] ?? {}
  }
  return current
}

// A plain segment is a bare name; anything else is quoted like a JSON string.
const PLAIN_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/
export const fieldLabel = (key: string) =>
  PLAIN_KEY.test(key) ? key : JSON.stringify(key)

function walk(
  node: SchemaNode,
  value: unknown,
  path: string,
  out: UnknownField[],
) {
  const current = resolve(node)
  if (Array.isArray(value)) {
    if (current.items) {
      value.forEach((item, index) => {
        walk(current.items as SchemaNode, item, `${path}[${index}]`, out)
      })
    }
    return
  }
  if (!value || typeof value !== "object") return
  const properties = current.properties ?? {}
  for (const [key, child] of Object.entries(value)) {
    // hasOwn: a key named like an Object.prototype member (`constructor`,
    // `toString`) is not a property of the schema.
    const property = Object.hasOwn(properties, key)
      ? properties[key]
      : undefined
    const childPath = path ? `${path}.${fieldLabel(key)}` : fieldLabel(key)
    if (property) {
      walk(property, child, childPath, out)
    } else if (current.additionalProperties === false) {
      out.push({
        key,
        label: fieldLabel(key),
        path: childPath,
        known: Object.keys(properties),
      })
    } else if (typeof current.additionalProperties === "object") {
      walk(current.additionalProperties, child, childPath, out)
    }
  }
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        (previous[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    previous = row
  }
  return previous[b.length] as number
}

// The key the author most likely meant: the same name in another case, then
// a near miss. A short name has to match almost exactly — "id" is not a
// near miss for every three-letter field.
export function nearestKey(key: string, known: string[]): string | null {
  let best: string | null = null
  let bestDistance = key.length >= 5 ? 2 : 1
  for (const candidate of known) {
    // One edit changes the length by one: a name further than that from the
    // key cannot come close, whatever its letters (this also keeps a very
    // long stray key from paying a quadratic compare against every field).
    if (Math.abs(candidate.length - key.length) > bestDistance) continue
    const distance = editDistance(key.toLowerCase(), candidate.toLowerCase())
    if (
      distance < bestDistance ||
      (best === null && distance === bestDistance)
    ) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

// Every key the manifest schema does not define, wherever the schema closes
// its object. The skills and the JSON schema both promise that unknown fields
// are rejected; without this a misspelled section validated cleanly and
// shipped without that feature.
export function unknownManifestFields(input: unknown): UnknownField[] {
  const out: UnknownField[] = []
  walk(schema, input, "", out)
  return out
}
