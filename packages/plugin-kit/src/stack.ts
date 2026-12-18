import {
  configIsSecret,
  type ManifestIssue,
  PLUGIN_ID_PATTERN,
  type PluginManifest,
  RESERVED_PLUGIN_IDS,
  SEMVER_PATTERN,
  TAB_ICON_MAX_LENGTH,
  validateConfigValue,
} from "./manifest"
import { validTourTargets } from "./plugin-tour-targets"
import { dashboardMap } from "./tour-map"
import {
  pages,
  parseTour,
  pluginTourPage,
  slug,
  type Tour,
} from "./tours"

export const STACK_SCHEMA_VERSION = 1 as const
export const STACK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/
export const RESERVED_STACK_IDS = new Set([
  ...RESERVED_PLUGIN_IDS,
  "market",
  "tour-targets",
  "validate",
  "import",
  "preview",
  "install",
  "install-status",
])
export const STACK_MAX_PLUGINS = 20
export const STACK_MAX_TOURS = 6
export const STACK_MAX_TAGS = 10
export const STACK_MAX_BYTES = 128 * 1024
export const STACK_WORKFLOW_GUIDE_MAX = 16_000

const STACK_STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const STACK_APP_PAGE_RE =
  /^\/([a-z0-9][a-z0-9-]{1,62}):([a-z0-9][a-z0-9_-]{0,63})(?:\?obpath=([^&]+))?$/
const STACK_TARGET_NAME_RE =
  /^(?:page|[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*)$/
const STACK_OBPATH_RE = /^\/(?:[-a-zA-Z0-9_]+(?:\/[-a-zA-Z0-9_]+)*)?$/
const LAYOUT_FOLDER_MAX = 48

export type StackPluginRef = {
  pluginId: string
  version?: string
  optional?: boolean
  role?: string
  defaultSettings?: Record<string, string>
}

export type StackTourInput = Omit<Tour, "group" | "plugin" | "stack" | "missingPlugins">

export type PluginStackManifest = {
  schemaVersion: 1
  id: string
  name: string
  version: string
  description: string
  author: string
  category: string
  tags: string[]
  icon?: string
  workflowGuide?: string
  layoutFolder?: string
  plugins: StackPluginRef[]
  tours?: StackTourInput[]
}

export type StackValidationResult =
  | { ok: true; stack: PluginStackManifest; issues: [] }
  | { ok: false; issues: ManifestIssue[] }

const ALLOWED_ROOT_KEYS = new Set([
  "schemaVersion",
  "id",
  "name",
  "version",
  "description",
  "author",
  "category",
  "tags",
  "icon",
  "workflowGuide",
  "layoutFolder",
  "plugins",
  "tours",
])

const ALLOWED_PLUGIN_REF_KEYS = new Set([
  "pluginId",
  "version",
  "optional",
  "role",
  "defaultSettings",
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  )
}

function hasControlChar(value: string, allowNewline = false): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (allowNewline && (code === 10 || code === 13 || code === 9)) continue
    if (code < 32 || code === 127) return true
  }
  return false
}

function cleanStr(value: unknown, allowNewline = false): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || hasControlChar(trimmed, allowNewline)) return null
  return trimmed
}

export function canonicalStackAppPage(app: {
  pluginId: string
  tabId: string
  obpath?: string
}): string {
  return app.obpath
    ? `/${app.pluginId}:${app.tabId}?obpath=${encodeURIComponent(app.obpath)}`
    : `/${app.pluginId}:${app.tabId}`
}

export function parseStackAppPage(
  page: string,
): { pluginId: string; tabId: string; obpath?: string } | null {
  const m = STACK_APP_PAGE_RE.exec(page)
  if (!m) return null
  const pluginId = m[1]
  const tabId = m[2]
  const rawObpath = m[3]
  if (!pluginId || !tabId || RESERVED_PLUGIN_IDS.has(pluginId)) return null
  if (rawObpath !== undefined) {
    let decoded: string
    try {
      decoded = decodeURIComponent(rawObpath)
    } catch {
      return null
    }
    if (!STACK_OBPATH_RE.test(decoded)) return null
    return decoded === "/" ? { pluginId, tabId } : { pluginId, tabId, obpath: decoded }
  }
  return { pluginId, tabId }
}

function isHostTargetAllowed(page: string, target: string): boolean {
  if (!pages.includes(page) || page === "/admin") return false
  if (target === "page") return true
  const meta = dashboardMap.get(target)
  if (!meta || meta.permission === "admin") return false
  return meta.page === page || meta.global === true
}

function checkStackStepRestrictions(tour: Tour): string | null {
  for (const step of tour.steps) {
    if (
      step.open ||
      step.split ||
      step.sample ||
      step.callback ||
      step.thread ||
      step.image ||
      step.video
    ) {
      return `step "${step.id}" in a stack tour cannot use open/split/sample/callback/thread/image/video`
    }
  }
  return null
}

/**
 * Parse and validate one guided tour owned by a stack against a concrete map of
 * member plugin manifests. Returns a namespaced `Tour` (`id: stack.<stackId>.<tourId>`,
 * `group: "stack"`, `stack: stackId`).
 */
export function parseStackTour(
  raw: unknown,
  stackId: string,
  memberManifests: ReadonlyMap<string, Pick<PluginManifest, "id" | "dashboard">>,
): Tour {
  if (!STACK_ID_PATTERN.test(stackId) || RESERVED_STACK_IDS.has(stackId)) {
    throw new Error("Invalid stack ID")
  }
  // Precompute valid app tabs and valid declared tourTargets per member plugin.
  const memberTabs = new Map<string, Set<string>>()
  const memberTargets = new Map<
    string,
    Map<
      string,
      Map<
        string,
        { action: string; risk: string; requires?: string[] }
      >
    >
  >()
  for (const [pluginId, manifest] of memberManifests) {
    const tabs = new Set(
      (manifest.dashboard?.tabs ?? [])
        .filter((t) => t?.kind === "app" && typeof t.id === "string")
        .map((t) => t.id),
    )
    memberTabs.set(pluginId, tabs)
    const targetMap = new Map<
      string,
      Map<string, { action: string; risk: string; requires?: string[] }>
    >()
    const rawTargets = manifest.dashboard?.tourTargets
    if (tabs.size > 0 && validTourTargets(rawTargets, [...tabs])) {
      for (const t of rawTargets) {
        const canonicalPage = pluginTourPage(pluginId, t.page)
        let byName = targetMap.get(canonicalPage)
        if (!byName) {
          byName = new Map()
          targetMap.set(canonicalPage, byName)
        }
        byName.set(t.target, {
          action: t.action,
          risk: t.risk,
          requires: t.requires,
        })
      }
    }
    memberTargets.set(pluginId, targetMap)
  }

  const registered = (page: string, name: string): boolean => {
    const app = parseStackAppPage(page)
    if (!app) return isHostTargetAllowed(page, name)
    const tabs = memberTabs.get(app.pluginId)
    if (!tabs || !tabs.has(app.tabId)) return false
    if (name === "page") return true
    const canonical = canonicalStackAppPage(app)
    return Boolean(memberTargets.get(app.pluginId)?.get(canonical)?.has(name))
  }

  const parsed = parseTour(raw, "stack", undefined, [], registered)
  const restrictionErr = checkStackStepRestrictions(parsed)
  if (restrictionErr) throw new Error(restrictionErr)

  // Canonicalize app obpath encoding on steps and enforce advance/risk/input/event safety rules.
  const normalizedSteps = parsed.steps.map((step) => {
    const app = parseStackAppPage(step.page)
    return app ? { ...step, page: canonicalStackAppPage(app) } : step
  })

  for (const step of normalizedSteps) {
    const app = parseStackAppPage(step.page)
    const stepTargets = [step.target ?? "page", ...(step.targets ?? [])]
    const metas = stepTargets.map((name) => {
      if (name === "page") return null
      if (app) {
        const m = memberTargets.get(app.pluginId)?.get(step.page)?.get(name)
        return m ? { id: `plugin.${app.pluginId}.${name}`, ...m, success: undefined } : null
      }
      const m = dashboardMap.get(name)
      return m ? { id: name, action: m.action, risk: m.risk, success: m.success } : null
    })
    const first = metas[0]
    if (step.advance === "event" && !(first?.success || first?.id === "chat.write")) {
      throw new Error(`No confirmation event for step "${step.id}"`)
    }
    if (step.advance === "input" && metas.some((m) => m?.action !== "input")) {
      throw new Error(`Expected editable input targets for step "${step.id}"`)
    }
    if (step.advance === "click" && metas.some((m) => m && m.risk !== "none")) {
      throw new Error(
        `Use confirmed event or manual Next instead of click advance on risky target in step "${step.id}"`,
      )
    }
  }

  const rawId = (raw as { id?: string }).id ?? ""
  if (!slug(rawId)) throw new Error("Invalid tour id")
  return {
    ...parsed,
    steps: normalizedSteps,
    id: `stack.${stackId}.${rawId}`,
    group: "stack",
    stack: stackId,
  }
}

/**
 * Structural validation of a PluginStackManifest (no network/manifest lookups required).
 * Ensures schema conformance, unique valid plugin IDs, safe non-executable tours, and
 * enforces that every plugin page referenced in a tour belongs to `stack.plugins`.
 */
export function validatePluginStackManifest(
  input: unknown,
): StackValidationResult {
  const issues: ManifestIssue[] = []
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "", message: "stack manifest must be a JSON object" }],
    }
  }
  const rawSize = new TextEncoder().encode(JSON.stringify(input)).byteLength
  if (rawSize > STACK_MAX_BYTES) {
    return {
      ok: false,
      issues: [
        {
          path: "",
          message: `stack manifest exceeds ${STACK_MAX_BYTES} bytes (${rawSize})`,
        },
      ],
    }
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      issues.push({ path: key, message: `unknown field "${key}"` })
    }
  }

  const schemaVersion = input.schemaVersion ?? STACK_SCHEMA_VERSION
  if (schemaVersion !== STACK_SCHEMA_VERSION) {
    issues.push({
      path: "schemaVersion",
      message: `schemaVersion must be ${STACK_SCHEMA_VERSION}`,
    })
  }

  const id = cleanStr(input.id)
  if (!id || !STACK_ID_PATTERN.test(id)) {
    issues.push({
      path: "id",
      message: "id must be 2-63 lowercase letters, digits, or hyphens",
    })
  } else if (RESERVED_STACK_IDS.has(id)) {
    issues.push({
      path: "id",
      message: `id "${id}" is reserved`,
    })
  }

  const name = cleanStr(input.name)
  if (!name || name.length > 80) {
    issues.push({ path: "name", message: "name is required (1-80 chars)" })
  }

  const version = cleanStr(input.version)
  if (!version || !SEMVER_PATTERN.test(version)) {
    issues.push({
      path: "version",
      message: "version must be semver (X.Y.Z)",
    })
  }

  const description = cleanStr(input.description, true)
  if (!description || description.length > 1000) {
    issues.push({
      path: "description",
      message: "description is required (1-1000 chars)",
    })
  }

  const author = cleanStr(input.author)
  if (!author || author.length > 64) {
    issues.push({ path: "author", message: "author is required (1-64 chars)" })
  }

  const category = cleanStr(input.category)
  if (!category || category.length > 32) {
    issues.push({
      path: "category",
      message: "category is required (1-32 chars)",
    })
  }

  let tags: string[] = []
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > STACK_MAX_TAGS) {
      issues.push({
        path: "tags",
        message: `tags must be an array of at most ${STACK_MAX_TAGS} strings`,
      })
    } else {
      const seenTags = new Set<string>()
      for (let i = 0; i < input.tags.length; i++) {
        const tag = cleanStr(input.tags[i])
        if (!tag || tag.length > 32) {
          issues.push({
            path: `tags[${i}]`,
            message: "each tag must be a non-empty string (max 32 chars)",
          })
        } else if (!seenTags.has(tag.toLowerCase())) {
          seenTags.add(tag.toLowerCase())
          tags.push(tag)
        }
      }
    }
  }

  let icon: string | undefined
  if (input.icon !== undefined && input.icon !== "") {
    const cleaned = cleanStr(input.icon)
    if (
      !cleaned ||
      cleaned.length > TAB_ICON_MAX_LENGTH ||
      /[<>:/\\]/.test(cleaned)
    ) {
      issues.push({
        path: "icon",
        message: `icon must be an emoji or icon name (no URLs or markup, max ${TAB_ICON_MAX_LENGTH})`,
      })
    } else {
      icon = cleaned
    }
  }

  let workflowGuide: string | undefined
  if (input.workflowGuide !== undefined && input.workflowGuide !== "") {
    if (
      typeof input.workflowGuide !== "string" ||
      input.workflowGuide.includes("\0") ||
      input.workflowGuide.length > STACK_WORKFLOW_GUIDE_MAX
    ) {
      issues.push({
        path: "workflowGuide",
        message: `workflowGuide must be text up to ${STACK_WORKFLOW_GUIDE_MAX} characters`,
      })
    } else {
      workflowGuide = input.workflowGuide.trim() || undefined
    }
  }

  let layoutFolder: string | undefined
  if (input.layoutFolder !== undefined && input.layoutFolder !== "") {
    const folder = cleanStr(input.layoutFolder)
    if (
      !folder ||
      folder.length > LAYOUT_FOLDER_MAX ||
      folder.includes("<") ||
      folder.includes(">")
    ) {
      issues.push({
        path: "layoutFolder",
        message: `layoutFolder must be plain text (1-${LAYOUT_FOLDER_MAX} chars, no < or >)`,
      })
    } else {
      layoutFolder = folder
    }
  }

  const plugins: StackPluginRef[] = []
  const pluginIds = new Set<string>()
  if (
    !Array.isArray(input.plugins) ||
    input.plugins.length === 0 ||
    input.plugins.length > STACK_MAX_PLUGINS
  ) {
    issues.push({
      path: "plugins",
      message: `plugins must be a non-empty list of 1-${STACK_MAX_PLUGINS} marketplace plugins`,
    })
  } else {
    for (let i = 0; i < input.plugins.length; i++) {
      const raw = input.plugins[i]
      const base = `plugins[${i}]`
      if (!isPlainRecord(raw)) {
        issues.push({ path: base, message: "plugin entry must be an object" })
        continue
      }
      for (const key of Object.keys(raw)) {
        if (!ALLOWED_PLUGIN_REF_KEYS.has(key)) {
          issues.push({ path: `${base}.${key}`, message: `unknown field "${key}"` })
        }
      }
      const pluginId = cleanStr(raw.pluginId)
      if (
        !pluginId ||
        !PLUGIN_ID_PATTERN.test(pluginId) ||
        RESERVED_PLUGIN_IDS.has(pluginId)
      ) {
        issues.push({
          path: `${base}.pluginId`,
          message: "pluginId must be a valid marketplace plugin id",
        })
        continue
      }
      if (pluginIds.has(pluginId)) {
        issues.push({
          path: `${base}.pluginId`,
          message: `duplicate pluginId "${pluginId}"`,
        })
        continue
      }
      pluginIds.add(pluginId)

      let pinnedVersion: string | undefined
      if (raw.version !== undefined && raw.version !== "") {
        const v = cleanStr(raw.version)
        if (!v || !STACK_STABLE_SEMVER_RE.test(v)) {
          issues.push({
            path: `${base}.version`,
            message: "version pin must be a stable semver (X.Y.Z)",
          })
        } else {
          pinnedVersion = v
        }
      }

      if (raw.optional !== undefined && typeof raw.optional !== "boolean") {
        issues.push({
          path: `${base}.optional`,
          message: "optional must be a boolean",
        })
      }

      let role: string | undefined
      if (raw.role !== undefined && raw.role !== "") {
        const cleanedRole = cleanStr(raw.role)
        if (!cleanedRole || cleanedRole.length > 200) {
          issues.push({
            path: `${base}.role`,
            message: "role must be 1-200 characters",
          })
        } else {
          role = cleanedRole
        }
      }

      let defaultSettings: Record<string, string> | undefined
      if (raw.defaultSettings !== undefined) {
        if (!isPlainRecord(raw.defaultSettings)) {
          issues.push({
            path: `${base}.defaultSettings`,
            message: "defaultSettings must be a string key-value map",
          })
        } else {
          const entries = Object.entries(raw.defaultSettings)
          if (entries.length > 32) {
            issues.push({
              path: `${base}.defaultSettings`,
              message: "defaultSettings supports at most 32 keys per plugin",
            })
          } else if (entries.length > 0) {
            const cleanEntries: [string, string][] = []
            for (const [k, v] of entries) {
              if (
                !k.trim() ||
                k.length > 64 ||
                k === "__proto__" ||
                k === "constructor" ||
                k === "prototype" ||
                typeof v !== "string" ||
                v.length > 1000 ||
                v.includes("\0")
              ) {
                issues.push({
                  path: `${base}.defaultSettings.${k}`,
                  message:
                    "defaultSettings keys must be safe strings and values must be strings up to 1000 characters",
                })
              } else {
                cleanEntries.push([k, v])
              }
            }
            if (cleanEntries.length > 0) {
              defaultSettings = Object.fromEntries(cleanEntries)
            }
          }
        }
      }

      plugins.push({
        pluginId,
        ...(pinnedVersion ? { version: pinnedVersion } : {}),
        ...(raw.optional === true ? { optional: true } : {}),
        ...(role ? { role } : {}),
        ...(defaultSettings ? { defaultSettings } : {}),
      })
    }
  }

  let tours: StackTourInput[] | undefined
  if (input.tours !== undefined) {
    if (!Array.isArray(input.tours) || input.tours.length > STACK_MAX_TOURS) {
      issues.push({
        path: "tours",
        message: `tours must be an array of at most ${STACK_MAX_TOURS} guided tours`,
      })
    } else if (input.tours.length > 0) {
      const seenTourIds = new Set<string>()
      const validTours: StackTourInput[] = []
      const structuralRegistered = (page: string, target: string): boolean => {
        const app = parseStackAppPage(page)
        if (!app) return isHostTargetAllowed(page, target)
        return pluginIds.has(app.pluginId) && STACK_TARGET_NAME_RE.test(target)
      }
      for (let i = 0; i < input.tours.length; i++) {
        const rawTour = input.tours[i]
        const base = `tours[${i}]`
        try {
          const parsed = parseTour(rawTour, "stack", undefined, [], structuralRegistered)
          const restrictionErr = checkStackStepRestrictions(parsed)
          if (restrictionErr) throw new Error(restrictionErr)
          const rawId = (rawTour as { id: string }).id
          if (seenTourIds.has(rawId)) {
            issues.push({ path: `${base}.id`, message: `duplicate tour id "${rawId}"` })
            continue
          }
          seenTourIds.add(rawId)
          validTours.push({
            id: rawId,
            title: parsed.title,
            version: parsed.version,
            steps: parsed.steps,
            ...(parsed.trigger ? { trigger: parsed.trigger } : {}),
            ...(parsed.finish ? { finish: parsed.finish } : {}),
          })
        } catch (err) {
          issues.push({
            path: base,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
      if (validTours.length > 0) tours = validTours
    }
  }

  if (issues.length > 0) return { ok: false, issues }

  return {
    ok: true,
    issues: [],
    stack: {
      schemaVersion: STACK_SCHEMA_VERSION,
      id: id!,
      name: name!,
      version: version!,
      description: description!,
      author: author!,
      category: category!,
      tags,
      ...(icon ? { icon } : {}),
      ...(workflowGuide ? { workflowGuide } : {}),
      ...(layoutFolder ? { layoutFolder } : {}),
      plugins,
      ...(tours ? { tours } : {}),
    },
  }
}

/**
 * Semantic validation of a structurally valid PluginStackManifest against
 * resolved member plugin manifests (from Marketplace or installed plugins).
 * Checks:
 *  - Every pluginId in `stack.plugins` is present in `memberManifests`.
 *  - Every `defaultSettings` key is a declared non-secret config field and passes `validateConfigValue`.
 *  - Every bundled tour validates against the member plugins' real `dashboard.tabs` & `dashboard.tourTargets`.
 */
export function validatePluginStackAgainstManifests(
  stack: PluginStackManifest,
  memberManifests: ReadonlyMap<string, Pick<PluginManifest, "id" | "configs" | "dashboard">>,
): { ok: true; tours: Tour[]; issues: [] } | { ok: false; issues: ManifestIssue[] } {
  const issues: ManifestIssue[] = []

  for (const [i, entry] of stack.plugins.entries()) {
    const base = `plugins[${i}]`
    const manifest = memberManifests.get(entry.pluginId)
    if (!manifest) {
      issues.push({
        path: `${base}.pluginId`,
        message: `plugin "${entry.pluginId}" was not found among approved marketplace plugins`,
      })
      continue
    }
    if (entry.defaultSettings) {
      for (const [key, value] of Object.entries(entry.defaultSettings)) {
        const cfg = manifest.configs?.find((c) => c.key === key)
        if (!cfg) {
          issues.push({
            path: `${base}.defaultSettings.${key}`,
            message: `plugin "${entry.pluginId}" does not declare config key "${key}"`,
          })
          continue
        }
        if (configIsSecret(cfg)) {
          issues.push({
            path: `${base}.defaultSettings.${key}`,
            message: `config key "${key}" on "${entry.pluginId}" is secret and cannot be stored in a stack`,
          })
          continue
        }
        const check = validateConfigValue(cfg, value)
        if (!check.ok) {
          issues.push({
            path: `${base}.defaultSettings.${key}`,
            message: check.error,
          })
        }
      }
    }
  }

  const parsedTours: Tour[] = []
  for (let i = 0; i < (stack.tours ?? []).length; i++) {
    const rawTour = stack.tours![i]
    try {
      parsedTours.push(parseStackTour(rawTour, stack.id, memberManifests))
    } catch (err) {
      issues.push({
        path: `tours[${i}]`,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, tours: parsedTours, issues: [] }
}
