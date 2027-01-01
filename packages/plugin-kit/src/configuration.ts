import {
  compareApiVersion,
  configIsSecret,
  type ManifestIssue,
  type PluginManifest,
  SLUG_PATTERN,
  validateConfigValue,
} from "./manifest"

// A host-managed credential has a fixed provider form and cannot be replaced
// with a plugin's structured binding.
export const SHARED_VAULT_SLUGS = [
  "cloudflare",
  "openai",
  "google",
  "xai",
  "anthropic",
  "openrouter",
  "stability",
  "replicate",
  "fal",
  "meshy",
  "tripo",
  "laya",
] as const
const sharedSlots: ReadonlySet<string> = new Set(SHARED_VAULT_SLUGS)
const bindingError = "Shared provider keys cannot be used as structured bindings"

export type Workflow = {
  id: string
  settings: string[]
  vault: string[]
  inputs?: string[]
  checks: string[]
}
export type Observation =
  | { id: string; kind: "tool"; field: string; equals: string | number | boolean }
  | { id: string; kind: "owner"; outcome: string }
  | { id: string; kind: "appearance"; pack: string }
  | { id: string; kind: "provider"; provider: string }
export type PluginConfiguration = {
  workflows: Workflow[]
  cases: Observation[]
  optionalSettings: string[]
  optionalVault: string[]
  // A reviewed config executable owns non-scalar preferences only.
  inputs?: string[]
  optionalInputs?: string[]
  bindings?: string[]
}

function slug(v: unknown): v is string {
  return (
    typeof v === "string" &&
    SLUG_PATTERN.test(v) &&
    !Object.hasOwn(Object.prototype, v) &&
    v !== "prototype"
  )
}
function list(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= 64 && v.every(slug) && new Set(v).size === v.length
}
function covers(all: string[], required: string[], optional: string[]) {
  const used = new Set(required)
  return (
    list(all) &&
    list(optional) &&
    optional.every((k) => !used.has(k)) &&
    [...required, ...optional].every((k) => all.includes(k)) &&
    all.every((k) => used.has(k) || optional.includes(k))
  )
}

// Run after ordinary validation. Existing releases keep their original shape.
export function configurationError(m: PluginManifest): string | undefined {
  const c = m.configuration
  if (c === undefined) return
  if (!m.compatibility || compareApiVersion(m.compatibility.minApiVersion, "1.13.0") < 0)
    return "configuration requires plugin API 1.13.0 or later"
  if (
    !c ||
    !Array.isArray(c.workflows) ||
    !c.workflows.length ||
    c.workflows.length > 32 ||
    !list(c.workflows.map((w) => w?.id)) ||
    !Array.isArray(c.cases) ||
    !list(c.cases.map((t) => t?.id))
  )
    return "Declare 1–32 unique workflows and up to 64 unique cases"
  const configs = m.configs ?? []
  const created = m.permissions?.vaultCreate ?? []
  const keys = [...created, ...(m.permissions?.vaultRead ?? [])]
  if (
    configs.some(
      (k) =>
        k.options !== undefined &&
        (k.type !== "enum" ||
          !Array.isArray(k.options) ||
          new Set(k.options).size !== k.options.length),
    )
  )
    return "Use distinct options only on enum settings"
  if (
    configs.some((k) =>
      configIsSecret(k) ? k.def !== "" : k.def !== "" && !validateConfigValue(k, k.def).ok,
    )
  )
    return "Check defaults against bounds and leave secret defaults empty"
  if (configs.some((k) => k.secret === true && !configIsSecret(k))) return "Conflicting secret type"
  if (
    c.bindings !== undefined &&
    (!list(c.bindings) || c.bindings.some((k) => !created.includes(k)))
  )
    return "Structured bindings require a vaultCreate slot"
  if (c.bindings?.some((k) => sharedSlots.has(k))) return bindingError
  if (
    c.workflows.some(
      (w) =>
        !list(w.settings) ||
        !list(w.vault) ||
        (w.inputs !== undefined && !list(w.inputs)) ||
        !list(w.checks) ||
        !w.checks.length,
    )
  )
    return "Each workflow needs unique inputs and at least one check"
  if (
    !covers(
      configs.map((k) => k.key),
      c.workflows.flatMap((w) => w.settings),
      c.optionalSettings,
    ) ||
    !covers(
      keys,
      c.workflows.flatMap((w) => w.vault),
      c.optionalVault,
    ) ||
    !covers(
      c.inputs === undefined ? [] : c.inputs,
      c.workflows.flatMap((w) => w.inputs ?? []),
      c.optionalInputs === undefined ? [] : c.optionalInputs,
    )
  )
    return "Cover every declared setting, vault slot and tool input as required or optional, without conflicts"
  if (
    !covers(
      c.cases.map((t) => t.id),
      c.workflows.flatMap((w) => w.checks),
      [],
    )
  )
    return "Resolve all workflow checks to declared cases and remove unused cases"
  if (
    (c.inputs?.length || c.cases.some((t) => t.kind === "tool")) &&
    [...(m.tools ?? []), ...(m.files ?? [])].filter((t) => t.name === "config" && t.exec !== false)
      .length !== 1
  )
    return "Declare exactly one executable named config for typed setup or verification"
  for (const t of c.cases) {
    const fields = Object.keys(t).sort().join(",")
    if (
      t.kind === "owner" &&
      fields === "id,kind,outcome" &&
      typeof t.outcome === "string" &&
      t.outcome.trim().length >= 8 &&
      t.outcome.length <= 240 &&
      !/[\x00-\x1f\x7f]/.test(t.outcome)
    )
      continue
    if (
      t.kind === "tool" &&
      fields === "equals,field,id,kind" &&
      slug(t.field) &&
      !/^(ok|success|healthy|ready|pass|passed|status)$/.test(t.field) &&
      (typeof t.equals === "boolean" ||
        (typeof t.equals === "number" && Number.isFinite(t.equals)) ||
        (typeof t.equals === "string" && slug(t.equals)))
    )
      continue
    if (
      t.kind === "provider" &&
      fields === "id,kind,provider" &&
      m.providers?.some((p) => p.id === t.provider && p.kind === "chat")
    )
      continue
    if (
      t.kind === "appearance" &&
      fields === "id,kind,pack" &&
      m.dashboard?.appearance?.packs?.some((p) => p.id === t.pack)
    )
      continue
    return "Unsupported check or owner action. Use a declared tool observation, owner outcome, provider or appearance pack"
  }
  if (m.dashboard?.appearance?.packs?.length && !c.cases.some((t) => t.kind === "appearance"))
    return "Declare a host activation check for an appearance pack"
  if (m.providers?.some((p) => !c.cases.some((t) => t.kind === "provider" && t.provider === p.id)))
    return "Each provider needs a host activation check"
}

export function configurationIndex(c: PluginConfiguration) {
  const w = c.workflows
  const values = (keys: string[]) => [...new Set(keys)].sort().join(",") || "-"
  return [
    "workflows=" + values(w.map((i) => i.id)),
    "settings=" + values([...w.flatMap((i) => i.settings), ...c.optionalSettings]),
    "vault=" + values([...w.flatMap((i) => i.vault), ...c.optionalVault]),
    "inputs=" + values(c.inputs ?? []),
    "checks=" + values(c.cases.map((i) => i.id)),
  ].join(" ")
}

export function configurationIssues(
  m: PluginManifest,
  guide: unknown,
  directive?: unknown,
  publication = false,
): ManifestIssue[] {
  if (m.worker) return []
  if (!m.configuration)
    return [
      { path: "configuration", message: "Declare CLI workflows and installed checks (API 1.13.0)" },
    ]
  const issues: ManifestIssue[] = []
  if (m.configuration.bindings?.some((k) => sharedSlots.has(k)))
    issues.push({ path: "configuration.bindings", message: bindingError })
  const index = configurationIndex(m.configuration)
  if (
    typeof guide !== "string" ||
    guide.length > 32000 ||
    /open-bot config guide placeholder/i.test(guide) ||
    !guide.split(/\r?\n/).includes(index) ||
    !guide.includes("ob-plugin configure") ||
    !guide.includes("ob-plugin verify")
  )
    issues.push({
      path: "CONFIG.md",
      message:
        "Document configuration and verification commands. Include this exact index line: " + index,
    })
  if (
    !publication &&
    (typeof directive !== "string" ||
      directive.length > 64000 ||
      !m.configuration.workflows.every((w) =>
        directive
          .split(/\r?\n/)
          .some(
            (line) =>
              line.startsWith("Workflow " + w.id + " ") && line.trim().length > w.id.length + 16,
          ),
      ))
  )
    issues.push({
      path: "DIRECTIVE.md",
      message:
        "Record each agreed outcome on its own line: Workflow ID expected outcome and safe test",
    })
  return issues
}
