export type ServiceShape = Record<string, "string" | "number" | "boolean">
export type ServiceMethod = {
  name: string
  input: ServiceShape
  output: ServiceShape
}
export type ServiceContract = { interface: string; methods: ServiceMethod[] }
export type ServiceImport = ServiceContract & { binding: string }
export type ServiceExport = ServiceContract & { entry: string }
export type PluginServices = {
  imports?: ServiceImport[]
  exports?: ServiceExport[]
}
export const SERVICE_SOURCE_MAX = 128 * 1024
export const SERVICE_INTERFACE = /^[a-z][a-z0-9-]{0,47}\.v[1-9][0-9]{0,5}$/
export const SERVICE_NAME = /^[a-z][a-zA-Z0-9_]{0,47}$/
export const SERVICE_BINDING = /^[A-Z][A-Z0-9_]{0,31}$/
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
function shape(value: unknown) {
  return (
    record(value) &&
    Object.keys(value).length <= 24 &&
    Object.entries(value).every(
      ([key, kind]) =>
        SERVICE_NAME.test(key) &&
        (kind === "string" || kind === "number" || kind === "boolean"),
    )
  )
}

export function matchesServiceShape(spec: ServiceShape, value: unknown) {
  return (
    record(value) &&
    Object.keys(spec).length === Object.keys(value).length &&
    Object.entries(spec).every(
      ([k, kind]) =>
        Object.hasOwn(value, k) &&
        typeof value[k] === kind &&
        (kind !== "number" || Number.isFinite(value[k])),
    )
  )
}

function sameShape(a: ServiceShape, b: ServiceShape) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && b[k] === v)
  )
}

// A newer provider may add methods. Each requested method must still have
// exactly the expected input and output types in the requested major version.
export function implementsService(
  provider: ServiceExport,
  consumer: ServiceImport,
) {
  return (
    provider.interface === consumer.interface &&
    consumer.methods.every((m) =>
      provider.methods.some(
        (p) =>
          p.name === m.name &&
          sameShape(m.input, p.input) &&
          sameShape(m.output, p.output),
      ),
    )
  )
}

export function serviceIssue(
  manifest: Record<string, unknown>,
): string | undefined {
  const value = manifest.services
  if (value === undefined) return
  if (
    !record(value) ||
    (value.imports === undefined) === (value.exports === undefined)
  )
    return "Declare one of services.imports or services.exports"
  const imports = value.imports !== undefined
  const items = imports ? value.imports : value.exports
  if (!Array.isArray(items) || !items.length || items.length > 8)
    return "Expected 1–8 service interfaces"
  const seen = new Set<string>()
  const entries = new Set<string>()
  for (const item of items) {
    if (
      !record(item) ||
      typeof item.interface !== "string" ||
      !SERVICE_INTERFACE.test(item.interface)
    )
      return "Expected a versioned interface such as accounting.v1"
    const key = imports ? item.binding : item.interface
    if (
      typeof key !== "string" ||
      seen.has(key) ||
      (imports && !SERVICE_BINDING.test(key))
    )
      return "Use unique uppercase bindings and unique exported interfaces"
    seen.add(key)
    if (!imports) {
      const file =
        Array.isArray(manifest.files) &&
        manifest.files.find((f) => f?.name === item.entry)
      if (
        typeof item.entry !== "string" ||
        !item.entry.endsWith(".ts") ||
        !file ||
        file.exec !== false ||
        file.vendored
      )
        return "Service exports require a non-executable, non-vendored .ts file"
      entries.add(item.entry)
    }
    if (
      !Array.isArray(item.methods) ||
      !item.methods.length ||
      item.methods.length > 16
    )
      return "Expected 1–16 service methods"
    const names = new Set<string>()
    for (const method of item.methods) {
      if (
        !record(method) ||
        typeof method.name !== "string" ||
        !SERVICE_NAME.test(method.name) ||
        names.has(method.name) ||
        !shape(method.input) ||
        !shape(method.output)
      )
        return "Use unique method names and input/output maps with up to 24 string, number or boolean fields"
      names.add(method.name)
    }
  }
  if (imports) {
    if (
      !record(manifest.dashboard) ||
      !record(manifest.dashboard.pages) ||
      !manifest.dashboard.pages.entry ||
      manifest.dashboard.pages.public
    )
      return "Service imports need a private dashboard page server"
    return
  }
  // Preserve validator idempotence: validated manifests include empty arrays
  // and false permission defaults. No other execution surface on a provider.
  const active = (v: unknown) => (Array.isArray(v) ? v.length > 0 : !!v)
  const allowed = new Set([
    "$schema",
    "id",
    "name",
    "version",
    "description",
    "author",
    "repo",
    "category",
    "tags",
    "files",
    "compatibility",
    "services",
    "permissions",
  ])
  if (
    !Array.isArray(manifest.files) ||
    manifest.files.length !== entries.size ||
    Object.entries(manifest).some(
      ([key, v]) => !allowed.has(key) && active(v),
    ) ||
    (record(manifest.permissions) &&
      Object.values(manifest.permissions).some(active))
  )
    return "A service provider may only include metadata and its declared worker files"
}
