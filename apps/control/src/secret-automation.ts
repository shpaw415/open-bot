import type { Binding } from "./protected-vault"

type Grant = NonNullable<Binding["automation"]>

function names(value: unknown, depth: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 32 &&
    new Set(value).size === value.length &&
    value.every((name) => {
      if (typeof name !== "string") return false
      const parts = name.split(".")
      return (
        parts.length <= depth &&
        parts.every(
          (part) =>
            /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(part) &&
            !["prototype", "constructor"].includes(part),
        )
      )
    })
  )
}

export function validGrant(value: unknown): value is Grant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { parameters, fields, maxUses, untilRevoked } = value as Grant
  return (
    Object.keys(value).every((k) =>
      ["parameters", "fields", "maxUses", "untilRevoked"].includes(k),
    ) &&
    names(parameters, 1) &&
    names(fields, 6) &&
    !fields.some((parent) =>
      fields.some((path) => path.startsWith(`${parent}.`)),
    ) &&
    (maxUses === undefined ||
      (Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 1_000_000)) &&
    (untilRevoked === undefined || typeof untilRevoked === "boolean")
  )
}

function scalar(value: unknown) {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    Number.isFinite(value)
  )
}

export function permittedInputs(grant: Grant, url: string, body?: string) {
  const keys = Array.from(new URL(url).searchParams.keys())
  if (body) {
    const object = JSON.parse(body)
    if (Array.isArray(object) || !Object.values(object).every(scalar))
      return false
    keys.push(...Object.keys(object))
  }
  return (
    new Set(keys).size === keys.length &&
    keys.every((k) => grant.parameters.includes(k))
  )
}

// Only trusted providers: projections and reflection checks cannot prevent a
// malicious endpoint from encoding a credential into apparently valid data.
export function projectResponse(text: string, fields: string[], token: string) {
  const data: Record<string, unknown> = Object.create(null)
  if (!fields.length) return data
  const source = JSON.parse(text)
  if (!source || typeof source !== "object" || Array.isArray(source))
    return null
  const forms = [
    token,
    encodeURIComponent(token),
    Buffer.from(token).toString("base64"),
    Buffer.from(token).toString("base64url"),
  ]
  for (const field of fields) {
    const parts = field.split(".")
    let value = source
    for (const name of parts) {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !Object.hasOwn(value, name)
      )
        return null
      value = value[name]
    }
    if (!scalar(value) || forms.some((form) => String(value).includes(form)))
      return null
    let out = data
    const leaf = parts.pop()
    if (!leaf) return null
    for (const name of parts) {
      out[name] ??= Object.create(null)
      out = out[name] as Record<string, unknown>
    }
    out[leaf] = value
  }
  return data
}
