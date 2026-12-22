/** Untrusted wire data shared by control and the dashboard. */
export type Field = {
  type:
    | "text"
    | "textarea"
    | "color"
    | "date"
    | "number"
    | "slider"
    | "select"
    | "radio"
    | "switch"
    | "checkbox"
  id: string
  label: string
  required?: boolean
  options?: string[]
  min?: number
  max?: number
  default?: string | number | boolean
}
export type Component = Field | { type: "heading" | "paragraph"; text: string }
export type AgentUI = {
  size: "small" | "medium" | "large" | "fullscreen"
  displayOnly: boolean
} & (
  | { engine: "html" | "react"; html: string }
  | { engine: "json"; components: Component[]; submitLabel?: string }
)

export const sizes = ["small", "medium", "large", "fullscreen"] as const
const reserved = new Set(["__proto__", "prototype", "constructor"])
export function record(x: unknown): x is Record<string, unknown> {
  return (
    !!x &&
    typeof x === "object" &&
    !Array.isArray(x) &&
    Object.getPrototypeOf(x) === Object.prototype
  )
}
function only(x: Record<string, unknown>, keys: string[]) {
  return Object.keys(x).every((k) => keys.includes(k))
}
function label(x: unknown, max = 120): x is string {
  return typeof x === "string" && !!x.trim() && x.length <= max
}
const numeric = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e12

function valueOK(f: Field, v: unknown, initial = false): boolean {
  if (v === "" || v === undefined)
    return (
      (initial || !f.required) &&
      (v === undefined ||
        ["text", "textarea", "number", "date", "select", "radio"].includes(
          f.type,
        ))
    )
  switch (f.type) {
    case "checkbox":
    case "switch":
      return typeof v === "boolean" && (initial || !f.required || v)
    case "color":
      return typeof v === "string" && /^#[\da-f]{6}$/i.test(v)
    case "date":
      return (
        typeof v === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(v) &&
        !v.startsWith("0000-") &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v
      )
    case "slider":
    case "number":
      return (
        numeric(v) &&
        v >= (f.min ?? (f.type === "slider" ? 0 : -Infinity)) &&
        v <= (f.max ?? (f.type === "slider" ? 100 : Infinity))
      )
    case "select":
    case "radio":
      return typeof v === "string" && !!f.options?.includes(v)
    default:
      return (
        typeof v === "string" &&
        v.length <= 2000 &&
        // A single-line input strips line breaks, so the user would see a
        // different value from the one submitted from React state.
        (f.type !== "text" || !/[\r\n]/.test(v)) &&
        (!f.required || !!v.trim())
      )
  }
}
function component(x: unknown, ids: Set<string>): x is Component {
  if (!record(x)) return false
  if (x.type === "heading" || x.type === "paragraph")
    return only(x, ["type", "text"]) && label(x.text, 2000)
  if (
    typeof x.id !== "string" ||
    !/^[a-zA-Z][\w-]{0,47}$/.test(x.id) ||
    reserved.has(x.id) ||
    ids.has(x.id) ||
    !label(x.label)
  )
    return false
  ids.add(x.id)
  const keys = ["type", "id", "label", "default", "required"]
  if (x.required !== undefined && typeof x.required !== "boolean") return false
  switch (x.type) {
    case "select":
    case "radio":
      keys.push("options")
      if (
        !Array.isArray(x.options) ||
        !x.options.length ||
        x.options.length > 50 ||
        !x.options.every((o) => label(o, 200)) ||
        new Set(x.options.map((o) => o.trim().replace(/\s+/g, " "))).size !==
          x.options.length
      )
        return false
      break
    case "number":
    case "slider":
      keys.push("min", "max")
      if (
        (x.min !== undefined && !numeric(x.min)) ||
        (x.max !== undefined && !numeric(x.max))
      )
        return false
      if (
        (x.min ?? (x.type === "slider" ? 0 : -Infinity)) >=
        (x.max ?? (x.type === "slider" ? 100 : Infinity))
      )
        return false
      break
    case "text":
    case "textarea":
    case "date":
    case "checkbox":
    case "switch":
    case "color":
      break
    default:
      return false
  }
  return only(x, keys) && valueOK(x as Field, x.default, true)
}
export function isAgentUI(x: unknown): x is AgentUI {
  if (
    !record(x) ||
    !sizes.some((s) => s === x.size) ||
    typeof x.displayOnly !== "boolean"
  )
    return false
  const keys = ["engine", "size", "displayOnly"]
  // Both documents are untrusted. React bundles include the pinned runtime.
  if (x.engine === "html" || x.engine === "react")
    return (
      only(x, [...keys, "html"]) &&
      label(x.html, x.engine === "react" ? 320000 : 65536)
    )
  const ids = new Set<string>()
  return (
    x.engine === "json" &&
    only(x, [...keys, "components", "submitLabel"]) &&
    (x.submitLabel === undefined || label(x.submitLabel, 48)) &&
    Array.isArray(x.components) &&
    x.components.length > 0 &&
    x.components.length <= 48 &&
    x.components.every((c) => component(c, ids)) &&
    (x.displayOnly || ids.size > 0)
  )
}

// Only small JSON objects can cross the return channel. Check depth before
// stringifying, including browser messages from the sandbox.
export function dialogData(value: unknown): value is Record<string, unknown> {
  let left = 512
  function safe(x: unknown, depth: number): boolean {
    if (--left < 0 || depth > 8) return false
    if (x === null || typeof x === "boolean" || Number.isFinite(x)) return true
    if (typeof x === "string") return x.length <= 8192
    if (Array.isArray(x))
      return x.length <= 512 && x.every((i) => safe(i, depth + 1))
    return (
      record(x) &&
      Object.keys(x).every(
        (k) => k.length <= 100 && !reserved.has(k) && safe(x[k], depth + 1),
      )
    )
  }
  return record(value) && safe(value, 0) && JSON.stringify(value).length <= 8192
}
export function validSubmission(ui: AgentUI, data: unknown): boolean {
  if (ui.displayOnly || !dialogData(data)) return false
  if (ui.engine !== "json") return true
  const fields = ui.components.filter((c): c is Field => "id" in c)
  return (
    Object.keys(data).every((k) => fields.some((f) => f.id === k)) &&
    fields.every((f) =>
      valueOK(f, Object.hasOwn(data, f.id) ? data[f.id] : undefined),
    )
  )
}
