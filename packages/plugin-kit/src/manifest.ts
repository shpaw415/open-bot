import { type DashboardLanguage, validateDashboardLanguages } from "./dashboard-languages"
import { validateAppearance, type PluginAppearance } from "./appearance"
import { DASHBOARD_ACTIONS, DASHBOARD_SLOTS, type DashboardActionName, type NativeCommand } from "./dashboard-actions"
import {
  PLUGIN_ACTION_CONTEXTS,
  PLUGIN_DB_TABLES_MAX,
  type PluginDatabase,
  type PluginDbContext,
  validatePluginDatabase,
} from "./database"
import {
  type FileHandler,
  type PluginFloating,
  type PluginModal,
  pluginPathOk,
  type ShellCommand,
  type ShellContribution,
  type ShellTheme,
  validateShell,
} from "./shell"
import { type PluginTourTarget, validTourTargets } from "./plugin-tour-targets"
export { type PluginTourTarget, validTourTargets } from "./plugin-tour-targets"
import {tourRefs,type TourRef} from './tours'
import { serviceIssue, type PluginServices } from "./plugin-services"
import { type PluginWorker, workerPermissionSummary, WORKER_API_VERSION } from "./worker"
import { validateWorker } from "./worker-validation"
import { nearestKey, unknownManifestFields } from "./unknown-fields"
import { isMessageEventName, type MessageEventName } from "./sdk"
export type { MessageEventName } from "./sdk"
import {
  duplicateFileSourceError,
  type VendoredNpmFile,
  vendoredDeclarationError,
  vendoredEntryError,
} from "./vendored-npm"

export const MANIFEST_FILE = "open-bot.plugin.json"

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/
// Ids owned by control-plane routes (e.g. POST /api/pages/frame mints
// app-tab frame tokens); plugins must not shadow them.
export const RESERVED_PLUGIN_IDS = new Set(["frame"])
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
// MCP server names (matches the control plane's mcp.ts NAME_RE): letters,
// digits, dots, dashes, underscores. Every char is glob-safe — a name can
// never smuggle a minimatch wildcard into a permission rule pattern.
export const MCP_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
export const PLUGIN_API_VERSION = "1.13.0"
export const PLUGIN_API_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
export function compareApiVersion(a: string, b: string): number {
  const aValid = PLUGIN_API_VERSION_PATTERN.test(a)
  const bValid = PLUGIN_API_VERSION_PATTERN.test(b)
  if (!aValid && !bValid) return 0
  if (!aValid) return -1
  if (!bValid) return 1
  const left = a.split(".")
  const right = b.split(".")
  for (let i = 0; i < 3; i++) {
    const diff = BigInt(left[i] ?? "0") - BigInt(right[i] ?? "0")
    if (diff !== 0n) return diff < 0n ? -1 : 1
  }
  return 0
}
// Stable releases only. Dev tags can be republished in place.
export function validPluginRange(range: unknown): range is string {
  if (typeof range !== "string" || range.length > 96) return false
  const bounds = /^>=(\S+) <(\S+)$/.exec(range)
  if (bounds)
    return (
      compareApiVersion(bounds[1]!, bounds[2]!) < 0 &&
      PLUGIN_API_VERSION_PATTERN.test(bounds[1]!) &&
      PLUGIN_API_VERSION_PATTERN.test(bounds[2]!)
    )
  return PLUGIN_API_VERSION_PATTERN.test(range.replace(/^\^/, ""))
}

export function matchesPluginRange(version: string, range: string) {
  if (!PLUGIN_API_VERSION_PATTERN.test(version) || !validPluginRange(range))
    return false
  if (range.startsWith(">=")) {
    const [min, max] = range.slice(2).split(" <")
    return (
      compareApiVersion(version, min!) >= 0 &&
      compareApiVersion(version, max!) < 0
    )
  }
  if (!range.startsWith("^")) return version === range
  const min = range.slice(1)
  const [major, minor] = min.split(".")
  if (major === "0" && minor === "0") return version === min
  return (
    version.startsWith(major === "0" ? `0.${minor}.` : `${major}.`) &&
    compareApiVersion(version, min) >= 0
  )
}

export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\dA-Za-z.-]+)?$/
// Development tags (beta-1, staging.2, rc) for stress-testing before a stable
// release; force-movable git tag v<version>, hidden from marketplace search.
export const DEV_VERSION_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/
// Keep .source identical to the schema JSON version.pattern (schema.test.ts).
export const PLUGIN_VERSION_PATTERN = new RegExp(
  `${SEMVER_PATTERN.source}|${DEV_VERSION_PATTERN.source}`,
)
export function isDevVersion(version: string): boolean {
  if (SEMVER_PATTERN.test(version)) return version.includes("-")
  return DEV_VERSION_PATTERN.test(version)
}
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/
export const COMMAND_PATTERN = /^\/?[a-z0-9][a-z0-9-]{0,31}$/
export const FILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
export const TOOL_GLOB_PATTERN = /^[\w*_-]{1,64}$/
// Agent definitions shipped by the platform itself; plugins add new agents
// and must not shadow these (use agentTools to adjust their tools).
export const RESERVED_AGENT_NAMES = new Set([
  "build",
  "plan",
  "general",
  "title",
  "namer",
])

// Repo-relative path inside the release tarball: no leading slash, no "..",
// no backslashes, each segment a safe name.
export function isValidFileSource(source: string): boolean {
  if (!source || source.length > 200 || source.includes("\\")) return false
  if (source.startsWith("/")) return false
  const segments = source.split("/")
  return (
    segments.length > 0 &&
    segments.length <= 8 &&
    segments.every(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        segment !== ".." &&
        /^[\w.-]{1,64}$/.test(segment),
    )
  )
}
export const CARD_KINDS = [
  "markdown",
  "stat",
  "table",
  "list",
  "link",
  "iframe",
] as const

// Declarative-card layout controls: stat cards compose into responsive
// columns and a card may claim several of them; emptyText replaces the
// bare nothing a data-less card used to render.
export const CARD_SPAN_MAX = 4
export const CARD_EMPTY_TEXT_MAX = 200

export type PluginCard = {
  kind: (typeof CARD_KINDS)[number]
  text?: string
  label?: string
  value?: string
  hint?: string
  columns?: string[]
  rows?: string[][] | string
  items?: string[] | string
  url?: string
  height?: number
  span?: number
  emptyText?: string
}

export type PluginSkill = {
  name: string
  description: string
  body: string
  // Optional group label: the skills/MCP directory UI shows the skill under
  // this labeled section beside the automatic "From <plugin>" one. Display
  // only — it never changes which skills load.
  group?: string
}

export type PluginPersona = {
  name: string
  instruction: string
  // Optional skill allowlist for the persona: only these skills load in
  // threads running it. Entries are skill-name slugs — never globs.
  skills?: string[]
  // Optional MCP server allowlist: threads running this persona see only
  // these servers' tools. Entries are MCP server names — never globs.
  mcp?: string[]
}

export type PluginCron = {
  name: string
  message?: string
  everySeconds?: number
  cronExpr?: string
  run?: "prompt" | "script" | "both" | "auto"
  script?: string
}

export type PluginTool = {
  name: string
  content: string
  exec?: boolean
}

// A payload file shipped in the plugin's release tarball (not inline in the
// manifest). Installed next to tools as /usr/local/bin/ob-plugin-<id>-<name>.
// `vendored` declares that its bytes are an unmodified file of a published npm
// package version (#292); `verifyVendoredNpmFile` is what proves it.
export type PluginFile = {
  name: string
  source: string
  exec?: boolean
  vendored?: VendoredNpmFile
}

export type PluginSetup = {
  commands?: string[]
  uninstall?: string[]
}

// "thread.created" maps to opencode's session.created.
export const PLUGIN_HOOK_EVENTS = [
  "session.idle", "thread.created", "user.login", "user.logout", "user.online", "user.offline",
  "desktop.start", "desktop.stop", "plugin.enable", "plugin.disable", "plugin.configChanged",
] as const

// dashboard.tabs[].icon: a single emoji or a material icon name for the
// dashboard home-screen app tile. No URLs — never fetched remotely.
export const TAB_ICON_MAX_LENGTH = 32
export const TAB_EXTENSIONS_MAX = 32
export const APP_PARAMS_MAX_BYTES = 4096
export const FILEPATH_PREFIX = "filepath:"
export const FILE_NOT_FOUND_MESSAGE = "the file does not exists"
export const FILEPATH_REFS_MAX = 16
export const FILEPATH_MAX_LENGTH = 1024

export function isFilepathRef(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(FILEPATH_PREFIX)
}

/**
 * Strip the `filepath:` prefix from a string, returning the raw path if it had
 * the prefix or `null` for plain non-filepath strings.
 */
export function stripFilepathPrefix(value: string): string | null {
  return value.startsWith(FILEPATH_PREFIX)
    ? value.slice(FILEPATH_PREFIX.length)
    : null
}

/**
 * Recursively collect every `filepath:<absolute-filepath>` reference from a
 * JSON-shaped value (string, array, or plain object). Plain strings without the
 * `filepath:` prefix are ignored. Any `filepath:` value that is not an absolute
 * POSIX path (`/…`), exceeds `FILEPATH_MAX_LENGTH`, or pushes distinct refs
 * past `maxRefs` sets `invalid: true`.
 */
export function extractFilepathRefs(
  value: unknown,
  maxRefs = FILEPATH_REFS_MAX,
): { refs: string[]; invalid: boolean } {
  const seen = new Set<string>()
  const refs: string[] = []
  let invalid = false
  const ancestors = new Set<object>()

  function walk(node: unknown, depth: number) {
    if (invalid || depth > 32) {
      if (depth > 32) invalid = true
      return
    }
    if (typeof node === "string") {
      if (!node.startsWith(FILEPATH_PREFIX)) return
      const path = node.slice(FILEPATH_PREFIX.length)
      if (
        !path.startsWith("/") ||
        path.length > FILEPATH_MAX_LENGTH ||
        path.includes("\0") ||
        path.includes("\n") ||
        path.includes("\r")
      ) {
        invalid = true
        return
      }
      if (!seen.has(path)) {
        if (refs.length >= maxRefs) {
          invalid = true
          return
        }
        seen.add(path)
        refs.push(path)
      }
      return
    }
    if (!node || typeof node !== "object") return
    if (ancestors.has(node)) {
      invalid = true
      return
    }
    ancestors.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1)
        if (invalid) break
      }
    } else {
      for (const key of Object.keys(node)) {
        walk((node as Record<string, unknown>)[key], depth + 1)
        if (invalid) break
      }
    }
    ancestors.delete(node)
  }

  walk(value, 0)
  return { refs, invalid }
}
// App tab compatibility tokens: file extensions (".pdf", ".csv"), named formats
// or URI schemes ("url", "url:https", "base64", "data-url", "json", "jwt"), or
// MIME types ("application/pdf", "image/*"). Never bare "*" or "*/*".
export const APP_EXTENSION_PATTERN =
  /^(?:\.[a-z0-9]{1,16}|[a-z][a-z0-9-]{0,31}(?::[a-z][a-z0-9+.-]{0,31})?|[a-z][a-z0-9.+-]{0,31}\/(?:\*|[a-z0-9][a-z0-9.+-]{0,63}))$/

/**
 * Validate and serialize a bounded plain JSON object for app launch arguments
 * (`obparams`). Rejects arrays, non-plain prototypes, cycles, sparse arrays,
 * non-finite numbers, depth > 16, and UTF-8 payloads > APP_PARAMS_MAX_BYTES.
 */
export function serializeAppParams(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rootProto = Object.getPrototypeOf(raw)
  if (rootProto !== Object.prototype && rootProto !== null) return null
  let budget = APP_PARAMS_MAX_BYTES
  const ancestors = new Set<object>()
  function valid(node: unknown, depth: number): boolean {
    if (--budget < 0 || depth > 16) return false
    if (node === null || typeof node === "boolean") return true
    if (typeof node === "number") return Number.isFinite(node)
    if (typeof node === "string") {
      budget -= node.length
      return budget >= 0
    }
    if (typeof node !== "object" || ancestors.has(node)) return false
    ancestors.add(node)
    if (Array.isArray(node)) {
      if (node.length > budget || Object.keys(node).length !== node.length) {
        ancestors.delete(node)
        return false
      }
      for (const item of node) {
        if (!valid(item, depth + 1)) {
          ancestors.delete(node)
          return false
        }
      }
    } else {
      const proto = Object.getPrototypeOf(node)
      if (proto !== Object.prototype && proto !== null) {
        ancestors.delete(node)
        return false
      }
      for (const key of Object.keys(node)) {
        budget -= key.length
        if (!valid((node as Record<string, unknown>)[key], depth + 1)) {
          ancestors.delete(node)
          return false
        }
      }
    }
    ancestors.delete(node)
    return true
  }
  if (!valid(raw, 0)) return null
  try {
    const json = JSON.stringify(raw)
    return new TextEncoder().encode(json).length <= APP_PARAMS_MAX_BYTES
      ? json
      : null
  } catch {
    return null
  }
}

export function parseAppParamsObject(
  raw: unknown,
): Record<string, unknown> | null {
  const json = serializeAppParams(raw)
  return json === null ? null : (JSON.parse(json) as Record<string, unknown>)
}

// Paid plugins: a manifest `pricing` block makes the plugin a premium listing.
// One-time purchase (Stripe Checkout on the marketplace), lifetime license
// incl. future updates. amount is integer USD cents, $0.99–$500.
export const PLUGIN_PRICING_MODELS = ["one-time"] as const
export type PluginPricingModel = (typeof PLUGIN_PRICING_MODELS)[number]
export const PRICE_MIN_CENTS = 99
export const PRICE_MAX_CENTS = 50_000

export type PluginPricing = {
  model: PluginPricingModel
  amount: number
  organization?: OrganizationPricing
}

export type OrganizationPricing =
  | { model: "unlimited" | "per-seat"; amount: number }
  | { model: "tiered"; tiers: { seats: number; amount: number }[] }

export function isOrganizationPricing(value: unknown): value is OrganizationPricing {
  const price = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= PRICE_MIN_CENTS && n <= PRICE_MAX_CENTS
  if (!isRecord(value) || Object.keys(value).length !== 2) return false
  if (value.model !== "tiered") return (value.model === "unlimited" || value.model === "per-seat") && price(value.amount)
  const tiers = value.tiers
  let previous = 0
  if (!Array.isArray(tiers) || !tiers.length || tiers.length > 32) return false
  for (const tier of tiers) {
    if (!isRecord(tier) || Object.keys(tier).length !== 2 || !price(tier.amount) ||
      typeof tier.seats !== "number" || !Number.isInteger(tier.seats) || tier.seats <= previous || tier.seats > 1_000_000) return false
    previous = tier.seats
  }
  return true
}

export function isPaidManifest(
  manifest: Pick<PluginManifest, "pricing">,
): boolean {
  return (
    manifest.pricing?.model === "one-time" &&
    typeof manifest.pricing.amount === "number" &&
    manifest.pricing.amount > 0
  )
}

// Mention section slugs the platform itself owns; plugin mention sections
// must not shadow them (singular + plural, matching the reference resolver).
export const RESERVED_MENTION_SECTIONS = new Set([
  "persona",
  "personas",
  "automatisation",
  "automatisations",
  "skill",
  "skills",
  "project",
  "desktopShare",
  "projects",
  "report",
  "reports",
  "plugin",
  "plugins",
  "pack",
  "packs",
  "doc",
  "docs",
  "document",
  "documents",
  "mcp",
  "tour",
  "tours",
])

const hasControlChar = (value: string) => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return true
  }
  return false
}
export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENTS)[number]

// Legacy message-only hooks default to a hidden worker prompt.
export type PluginHook = {
  event: PluginHookEvent
  run?: PluginCron["run"] | "endpoint"
  message?: string
  script?: string
  endpoint?: string
}

export function pluginHookSummary(hook: PluginHook) {
  const mode = hook.endpoint ? "endpoint" : hook.run ?? "prompt"
  const description = {
    prompt: "hidden agent prompt",
    script: "desktop script",
    both: "desktop script and hidden agent prompt",
    auto: "desktop script and conditional agent prompt",
    endpoint: "plugin server endpoint",
  }[mode]
  return `${hook.event}: ${description}`
}

// Settings types: absent type means "string" (legacy manifests keep working).
// "secret" renders hidden on the Plugins page; `secret: true` is a legacy alias.
export const PLUGIN_CONFIG_TYPES = [
  "string",
  "bool",
  "number",
  "enum",
  "secret",
] as const
export type PluginConfigType = (typeof PLUGIN_CONFIG_TYPES)[number]

export type PluginConfig = {
  key: string
  label: string
  def: string
  type?: PluginConfigType
  // Allowed values for type "enum" (required for enum, ignored otherwise).
  options?: string[]
  // Bounds for type "number" (optional; enforced by validateConfigValue).
  min?: number
  max?: number
  // Legacy alias for type: "secret".
  secret?: boolean
}

export function configType(config: PluginConfig): PluginConfigType {
  if (config.type) return config.type
  return config.secret === true ? "secret" : "string"
}

export function configIsSecret(config: PluginConfig): boolean {
  return configType(config) === "secret"
}

// Validates + coerces one user-entered setting against its manifest config.
// Stored values are always strings (plugin_settings is a string table).
export type ConfigValueResult =
  | { ok: true; value: string }
  | { ok: false; error: string }

export function validateConfigValue(
  config: PluginConfig,
  value: unknown,
): ConfigValueResult {
  const type = configType(config)
  const text = typeof value === "string" ? value : String(value ?? "")
  if (text.length > 2000) return { ok: false, error: "too long (max 2000)" }
  switch (type) {
    case "bool": {
      const norm = text.trim().toLowerCase()
      if (value === true || norm === "true" || norm === "1")
        return { ok: true, value: "true" }
      if (value === false || norm === "false" || norm === "0")
        return { ok: true, value: "false" }
      return { ok: false, error: "must be true or false" }
    }
    case "number": {
      const norm = text.trim()
      if (norm !== "" && !Number.isFinite(Number(norm)))
        return { ok: false, error: "must be a number" }
      if (norm !== "") {
        const value = Number(norm)
        if (
          (config.min !== undefined && value < config.min) ||
          (config.max !== undefined && value > config.max)
        ) {
          const bounds =
            config.min !== undefined && config.max !== undefined
              ? `between ${config.min} and ${config.max}`
              : config.min !== undefined
                ? `at least ${config.min}`
                : `at most ${config.max}`
          return { ok: false, error: `must be ${bounds}` }
        }
      }
      return { ok: true, value: norm }
    }
    case "enum": {
      const options = config.options ?? []
      if (!options.includes(text))
        return {
          ok: false,
          error: `must be one of: ${options.join(", ") || "(no options declared)"}`,
        }
      return { ok: true, value: text }
    }
    default:
      return { ok: true, value: text }
  }
}

// The plugin's page server: one payload file (a files[] entry) run as a Bun
// HTTP server on the desktop. The control plane proxies it to the dashboard
// under /api/pages/<pluginId>/… with SSE + WebSocket pass-through.
export type PluginDashboardPages = {
  entry: string
  public?: boolean
  // Optional /hooks allowlist (requires public: true): only these paths
  // reach the page server from the public endpoint — an entry is an exact
  // path ("/api/info", "/") or a trailing-/* prefix ("/share/*" also
  // covers "/share"). Absent keeps the legacy meaning of public: true
  // (every route public); dashboard access is never narrowed by this list.
  publicRoutes?: string[]
  // Optional frontend entry (a files[] source path ending in .html, e.g.
  // "server/index.html"): the control plane bundles it with `bun build
  // --compile --target=browser` into one self-contained HTML at install and
  // serves it to the page server through OPEN_BOT_PAGE_UI. Local installs
  // skip the build — the checkout server imports the HTML live (Bun HTML
  // imports) under bun --hot.
  ui?: string
  uiRuntime?: "react-v1"
  // Always-on lifecycle. Default (absent/false) is lazy: the server starts on
  // the first request and stops after five idle minutes, so every visit after
  // a quiet spell pays its cold start. alwaysOn keeps it running for as long
  // as the desktop is up — started at desktop start, install and enable,
  // restarted when it dies, never stopped for idleness. For a server with a
  // slow cold start or a public endpoint that must answer at once. It never
  // wakes a sleeping desktop and never keeps one awake.
  alwaysOn?: boolean
  // How many seconds the control plane waits for a cold start — the first
  // /healthz answer that is not a 503 — before it reports the start as
  // failed. Default 30, 1-600. A server still starting is answered "starting"
  // (retryable), never failed, inside this budget.
  startTimeoutSeconds?: number
}

// Cold-start budget of a page server, in seconds.
export const PAGE_START_TIMEOUT_DEFAULT_SECONDS = 30
export const PAGE_START_TIMEOUT_MIN_SECONDS = 1
export const PAGE_START_TIMEOUT_MAX_SECONDS = 600

export type PageLifecycle = {
  alwaysOn: boolean
  startTimeoutMs: number
}

// The lifecycle a declared page server runs under. Anything absent or out of
// range falls back to the default, so a stored manifest is never a hazard.
export function pageLifecycle(
  pages:
    | Pick<PluginDashboardPages, "alwaysOn" | "startTimeoutSeconds">
    | undefined,
): PageLifecycle {
  const seconds = pages?.startTimeoutSeconds
  const bounded =
    typeof seconds === "number" && Number.isFinite(seconds)
      ? Math.min(
          PAGE_START_TIMEOUT_MAX_SECONDS,
          Math.max(PAGE_START_TIMEOUT_MIN_SECONDS, seconds),
        )
      : PAGE_START_TIMEOUT_DEFAULT_SECONDS
  return {
    alwaysOn: pages?.alwaysOn === true,
    startTimeoutMs: Math.round(bounded * 1000),
  }
}

export const PUBLIC_ROUTES_MAX = 16

// One publicRoutes entry: root-relative path, exact ("/api/info") or a
// single trailing-/* prefix ("/share/*"). No traversal, query, fragment,
// backslash, or mid-path wildcards — the proxy matches on the sanitized,
// decoded rest path, so these stay plain string comparisons.
export function isPublicRoutePattern(value: unknown): value is string {
  if (typeof value !== "string") return false
  if (value.length === 0 || value.length > 200) return false
  if (!value.startsWith("/") || value.startsWith("//")) return false
  if (
    value.includes("\0") ||
    value.includes("\\") ||
    value.includes("..") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("%")
  ) {
    return false
  }
  const star = value.indexOf("*")
  if (star !== -1 && !(value.endsWith("/*") && star === value.length - 1))
    return false
  return true
}

// Whether `path` (already sanitized: decoded, root-relative, no traversal)
// may reach the page server through the public /hooks endpoint. No list
// keeps the legacy public:true meaning (everything public); a list is an
// allowlist — exact match, or a trailing-/* prefix that also covers its
// bare root ("/share/*" matches "/share").
export function publicRouteAllowed(
  routes: string[] | undefined,
  path: string,
): boolean {
  if (routes === undefined) return true
  for (const route of routes) {
    if (!isPublicRoutePattern(route)) continue
    if (route.endsWith("/*")) {
      const prefix = route.slice(0, -1)
      if (path === prefix.slice(0, -1) || path.startsWith(prefix)) return true
    } else if (path === route) {
      return true
    }
  }
  return false
}

export type PluginTab = {
  id: string
  title: string
  // App-tile icon for the dashboard home screen: a single emoji or a
  // material icon name. Falls back to a letter avatar.
  icon?: string
  kind: "page" | "iframe" | "app"
  url?: string
  // "app" tabs: plugin-server-relative path to load (default "/").
  path?: string
  // "page" tabs: plugin-server-relative JSON path polled for live card data.
  dataUrl?: string
  // "page" tabs: poll interval for dataUrl (seconds).
  pollSeconds?: number
  cards?: PluginCard[]
  // "app" tabs: lowercase file extensions (".pdf"), format/protocol tokens
  // ("url", "url:https", "base64", "data-url", "json"), or MIME types
  // ("image/*", "application/pdf") this app can manage for other plugins.
  extensions?: string[]
}

// A dynamic @mention section the plugin contributes to the chat composer.
// Users type "@<section>/<name>"; the plugin's page server (dashboard.pages)
// serves the live entry list as JSON at `path` (default "/mentions"):
// { "items": [{ "name": "...", "description": "...", "aliases": ["..."],
// "hint": "..." }] }. The host assigns a distinct name to overlapping claims.
export type PluginMentionSection = {
  // The section slug typed after @ (e.g. "stocks" → "@stocks/…").
  section: string
  // Menu label in the composer popup and the agent's reference line
  // (default: the section slug).
  label?: string
  // Plugin-server-relative JSON path serving the entry list. Default
  // "/mentions".
  path?: string
}

// An action button a plugin adds to the chat: it opens one of its app
// pages in the dashboard's split screen, beside the conversation, and the
// page learns what it was opened for. The pane's URL carries the launch
// (path, bound conversation), so reload and Back/Forward restore the same
// panel; while it stays open the panel follows the conversation open in
// the other pane.
export type PluginAction = {
  id: string
  // Button text (plain, no markup).
  label: string
  // Button icon: a single emoji or a material icon name.
  icon?: string
  // The id of this plugin's `app` tab whose page the pane renders.
  tab: string
  // Plugin-server-relative path to render instead of the tab's own path —
  // several actions can open different pages of one tab.
  path?: string
  // What the page is told about: "thread" = the conversation open when the
  // button is used (its id, title, persona — see the frame bridge). Such a
  // button needs a conversation open; without one it waits, disabled.
  context?: PluginDbContext[]
  // Share of the window the pane asks for when it opens (0.25-0.75). The
  // person can still drag the divider.
  width?: number
  /** Ask GET /api/action-badge?action=<id> for {count} before opening. */
  badge?: boolean
  threadImages?: boolean
  agentRequests?: boolean
}

export const PLUGIN_ACTION_WIDTH_MIN = 0.25
export const PLUGIN_ACTION_WIDTH_MAX = 0.75

export type PluginTextbox = {
  renderers?: {
    type: string
    title: string
    spec: PluginCard[]
    commands?: string[]
  }[]
  commands?: {
    command: string
    title: string
    template: string
  }[]
  buttons?: {
    id: string
    label: string
    template: string
  }[]
  validators?: {
    pattern: string
    message: string
  }[]
  attachments?: {
    accept: string[]
    maxFiles?: number
  }
}

export type MessagePermissions = {
  read: true
  modify?: boolean
  cancel?: boolean
  stream?: boolean
  events: MessageEventName[]
}

const messageFlags = ["modify", "cancel", "stream"] as const

const uiControlRank = (v: unknown) => (v === "act" ? 2 : v === "read" ? 1 : 0)

export function needsMessageConsent(previous: PluginManifest | undefined, next: PluginManifest) {
  // Shared install/auto-update gate: a new live transcript, dashboard action,
  // project, provider account, or UI control grant requires explicit review.
  if (next.permissions?.desktopShare && !previous?.permissions?.desktopShare) return true
  if (next.permissions?.projects?.some(scope => !previous?.permissions?.projects?.includes(scope))) return true
  if (next.permissions?.dashboardActions?.some(action => !previous?.permissions?.dashboardActions?.includes(action))) return true
  if (next.permissions?.providerAccounts?.some(scope => !previous?.permissions?.providerAccounts?.includes(scope))) return true
  if (next.permissions?.voice === true && previous?.permissions?.voice !== true) return true
  if (uiControlRank(next.permissions?.uiControl) > uiControlRank(previous?.permissions?.uiControl)) return true
  const before = previous?.permissions?.messages
  const after = next.permissions?.messages
  if (!after) return false
  return before?.read !== true || !Array.isArray(before.events) ||
    after.events.some(event => !before.events.includes(event)) ||
    messageFlags.some(flag => after[flag] === true && before[flag] !== true)
}

export function messagePermissionSummary(messages: MessagePermissions) {
  const access = ["Reads chat messages and thread activity automatically"]
  if (messages.modify) access.push("can modify messages")
  if (messages.cancel) access.push("can cancel messages")
  if (messages.stream) access.push("can read streaming replies")
  return `${access.join("; ")}. Events: ${messages.events.join(", ")}`
}

export type PluginUiControlPermission = false | "read" | "act"

export type AiPermission = "models" | "chat" | "embeddings" | "media" | "sandbox" | "desktop" | "usage"
export type ProviderAccountPermission = "read" | "switch"
export const PROVIDER_ACCOUNT_PERMISSIONS = ["read", "switch"] as const
export const PROJECT_PERMISSIONS = ["read", "create", "edit"] as const
export type ProjectPermission = (typeof PROJECT_PERMISSIONS)[number]

export function isProjectPermissionList(value: unknown): value is ProjectPermission[] {
  return Array.isArray(value) && value.length > 0 &&
    value.length <= PROJECT_PERMISSIONS.length && new Set(value).size === value.length &&
    value.every(scope => PROJECT_PERMISSIONS.includes(scope))
}

export type PluginPermissions = {
  desktopShare?: true
  projects?: ProjectPermission[]
  ai?: AiPermission[]
  providerAccounts?: ProviderAccountPermission[]
  voice?: boolean
  dashboardActions?: DashboardActionName[]
  uiControl?: PluginUiControlPermission
  messages?: MessagePermissions
  vaultRead?: string[]
  vaultCreate?: string[]
  desktopTools?: boolean
  opencode?: boolean
  // Lets the plugin's tools/skills post dashboard notifications
  // (POST /api/plugins/notice → toast + native notification).
  notifications?: boolean
  presence?: boolean
  modals?: boolean
}

export type PluginProviderModel = {
  id: string
  name?: string
  dimension?: number
  context?: number
  output?: number
  capabilities?: { tools?: boolean; vision?: boolean; reasoning?: boolean; structuredOutput?: boolean }
}

const sdkProtocols = ["openai-compatible", "anthropic-messages", "openai-responses"] as const
const chatProtocols = [...sdkProtocols, "adapter", "acp", "cli"] as const
export const services = {
  image: { path: "/images/generations", input: "image prompts" },
  video: { path: "/videos/generations", input: "video prompts" },
  model3d: { path: "/models3d/generations", input: "3D model prompts" },
  tts: { path: "/audio/speech", input: "text to read aloud" },
  stt: { path: "/audio/transcriptions", input: "audio recordings" },
  embedding: { path: "/embeddings", input: "text to embed, including memory content and queries" },
}

/** Default export of one self-contained TypeScript file. The broker owns HTTP and auth. */
export type ChatAdapter = {
  request(chat: Record<string, unknown>): Record<string, unknown>
  response(value: unknown, chat: Record<string, unknown>): Record<string, unknown>
  /** Raw UTF-8 lines (including blanks, without CR/LF) to chat.completion.chunk objects.
   * The runner adds SSE framing and [DONE], or synthesizes a stream from response
   * after passing stream:false to request when this method is absent. */
  stream?(lines: AsyncIterable<string>, chat: Record<string, unknown>): AsyncIterable<Record<string, unknown>>
}

type HttpDestination = {
  runtime?: never
  baseUrl: string
  auth: { type: "none" } | { type: "api-key"; vault: string; header?: string; oauth?: string }
}

type HttpProvider = HttpDestination & (
  | { protocol: "adapter"; entry: string; models: PluginProviderModel[]; discovery?: never }
  | { protocol: typeof sdkProtocols[number]; entry?: never; models?: PluginProviderModel[]; discovery?: { path: string; list?: string; id?: string } }
)

type RuntimeProvider = {
  protocol: "acp" | "cli"
  runtime: string
  execution?: "sandbox" | "desktop"
  auth: { type: "none"; vault?: never }
  models: Array<Omit<PluginProviderModel, "capabilities"> & {
    capabilities?: { tools?: false; vision?: false; reasoning?: false; structuredOutput?: false }
  }>
  baseUrl?: never
  entry?: never
  discovery?: never
}

type ServiceModel = PluginProviderModel & { context?: never; output?: never; capabilities?: never }
type ServiceProvider = HttpDestination & {
  protocol: "openai-compatible"
  entry?: never
  discovery?: never
} & (
  | { kind: "embedding"; models: Array<ServiceModel & { dimension: number }> }
  | { kind: Exclude<keyof typeof services, "embedding">; models: Array<ServiceModel & { dimension?: never }> }
)

export type PluginProvider = {
  id: string
  name: string
} & (({ kind: "chat" } & (HttpProvider | RuntimeProvider)) | ServiceProvider)

export type ChatRenderer = {
  id: string
  languages: string[]
  /** Non-executable files[].source paths. Scripts run before the HTML entry. */
  entry: string
  scripts?: string[]
  interactive?: boolean
  autoHeight?: boolean
}

import { configurationError, type PluginConfiguration } from "./configuration"

export type PluginManifest = {
  configuration?: PluginConfiguration
  services?: PluginServices
  worker?: PluginWorker
  chat?: { renderers: ChatRenderer[] }
  providers?: PluginProvider[]
  id: string
  name: string
  version: string
  description: string
  author: string
  repo: string
  category: string
  tags: string[]
  // Declares a paid plugin (one-time purchase, lifetime license). Absent = free.
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  compatibility?: { minApiVersion: string; maxApiVersion?: string }
  pricing?: PluginPricing
  permissions?: PluginPermissions
  skills?: PluginSkill[]
  personas?: PluginPersona[]
  cron?: PluginCron[]
  tools?: PluginTool[]
  files?: PluginFile[]
  configs?: PluginConfig[]
  setup?: PluginSetup
  hooks?: PluginHook[]
  dashboard?: {
    pages?: PluginDashboardPages
    tabs?: PluginTab[]
    mentions?: PluginMentionSection[]
    tours?: TourRef[]
    /** Discoverable app controls, independent of any bundled tours. */
    tourTargets?: PluginTourTarget[]
    actions?: PluginAction[]
    nativeCommands?: NativeCommand[]
    commands?: ShellCommand[]
    modals?: PluginModal[]
    floating?: PluginFloating[]
    fileHandlers?: FileHandler[]
    resources?: ("pickFile" | "pickFolder" | "share")[]
    contributions?: ShellContribution[]
    languages?: DashboardLanguage[]
    themes?: ShellTheme[]
    appearance?: PluginAppearance
    database?: PluginDatabase
  }
  textbox?: PluginTextbox
  opencode?: {
    plugin?: string[]
    mcp?: Record<string, unknown>
    // New agent definitions, deep-merged into opencode.json's agent map.
    // Built-in agent names are rejected — patch an existing agent's tools
    // with agentTools instead.
    agents?: Record<string, Record<string, unknown>>
    // Tool enable/disable globs patched into existing agents,
    // e.g. { "build": { "blender_*": false } }.
    agentTools?: Record<string, Record<string, boolean>>
    // Standing instructions injected into the agent's context (loaded next to
    // AGENTS.md via opencode.json's instructions array). Behavioral rules the
    // agent must always follow while the plugin is installed — never secrets.
    agentsMd?: string
  }
}

export type ManifestIssue = { path: string; message: string }

// Marketplace installs can receive a manifest without running the full validator.
export function pluginCompatibilityIssue(value: unknown): ManifestIssue | null {
  return checkCompatibility(value, PLUGIN_API_VERSION)
}

function checkCompatibility(value: unknown, apiVersion: string): ManifestIssue | null {
  if (value === undefined) return null
  if (!isRecord(value))
    return { path: "compatibility", message: "compatibility must be an object" }
  const minPath = "compatibility.minApiVersion"
  const min = value.minApiVersion
  if (typeof min !== "string" || !PLUGIN_API_VERSION_PATTERN.test(min))
    return { path: minPath, message: `${minPath} must be a numeric X.Y.Z version` }
  const max = value.maxApiVersion
  if (max !== undefined) {
    const maxPath = "compatibility.maxApiVersion"
    if (typeof max !== "string" || !PLUGIN_API_VERSION_PATTERN.test(max))
      return { path: maxPath, message: `${maxPath} must be a numeric X.Y.Z version` }
    if (compareApiVersion(max, min) < 0)
      return {
        path: maxPath,
        message: `${maxPath} (${max}) cannot be lower than ${minPath} (${min})`,
      }
  }
  if (compareApiVersion(min, apiVersion) > 0) {
    return {
      path: minPath,
      message: `Plugin requires plugin API ${min} or newer; this host supports ${apiVersion}`,
    }
  }
  if (typeof max === "string" && compareApiVersion(apiVersion, max) > 0) {
    return {
      path: "compatibility.maxApiVersion",
      message: `Plugin supports plugin API up to ${max}; this host runs ${apiVersion}`,
    }
  }
  return null
}

export type ManifestValidation =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; issues: ManifestIssue[] }

const MAX_TEXT = 64 * 1024
const MAX_AGENTS_MD = 4000
export const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_MANIFEST = MAX_MANIFEST_BYTES
export const MAX_PLUGIN_FILES = 128

// Security-review coverage windows (single source for the marketplace review,
// doctor/validate warnings, and doc-drift tests). Payloads inside these windows
// receive full automated AI security & privacy review (`pass`). Payloads past
// these windows still undergo static pre-scanning and AI review of manifest,
// setup, cron, agentsMd, and CONFIG.md, then publish as `unreviewed` (users are
// warned and must explicitly opt in to install at their own risk).
export const REVIEW_PAYLOAD_FILE_CHARS = 250_000
export const REVIEW_PAYLOAD_TOTAL_CHARS = 500_000
export const REVIEW_MANIFEST_CHARS = 250_000
// Paths longer than this cannot be matched by the review tar parser's 100-char
// name field (no long-name extension support).
export const REVIEW_TAR_PATH_MAX = 99
// The control plane bundles `dashboard.pages.ui` into one self-contained HTML
// file at install (MAX_UI_BUNDLE_BYTES in apps/control/src/plugin-artifact.ts)
// and refuses a bundle past this size. It is a separate budget from the review
// windows above: the bundle is built from the sources, the windows apply to
// the sources themselves.
export const UI_BUNDLE_MAX_BYTES = 32 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function strArray(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value)) return null
  if (value.length > max) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return null
    out.push(item)
  }
  return out
}

export function pluginPermissionSummary(manifest: PluginManifest): string[] {
  const summary: string[] = []
  if (serviceIssue(manifest)) {
    summary.push("Invalid service declaration. Service access is disabled.")
  } else {
    for (const service of manifest.services?.imports ?? [])
      summary.push(`Requests ${service.interface} (${service.methods.map((m) => m.name).join(", ")}). Select and authorize a provider separately in Plugins.`)
    for (const service of manifest.services?.exports ?? [])
      summary.push(`Provides ${service.interface} (${service.methods.map((m) => m.name).join(", ")}) in an isolated service worker.`)
  }
  // Some marketplace previews pass raw manifests. Never let an invalid Worker
  // hide existing desktop permission disclosures or enter the descriptor builder.
  if (Object.hasOwn(manifest, "worker")) {
    const result = validateManifest(manifest, "author")
    if (result.ok && result.manifest.worker)
      return workerPermissionSummary(result.manifest.worker)
    summary.push("Invalid Worker declaration. Deployment is disabled.")
  }
  if (manifest.permissions?.ai?.length)
    summary.push("AI connector access requested (" + manifest.permissions.ai.join(", ") + "). Each model needs a separate grant in Config → Providers. Desktop agents may read or change your files.")
  for (const p of manifest.providers ?? []) {
    if (p.kind !== "chat") {
      const { path, input } = services[p.kind]
      const auth = p.auth.type === "api-key" ? `isolated key: ${p.auth.vault}` : "no key"
      summary.push(`${p.kind} provider ${p.id}: sends ${input} to ${p.baseUrl.replace(/\/$/, "")}${path} (${auth}). Authorize separately in Config → Providers, then select a model to use it instead of the built-in provider on your personal account.`)
      continue
    }
    if (p.protocol === "acp" || p.protocol === "cli") {
      if (p.execution === "sandbox") {
        summary.push(`Chat provider ${p.id}: sends conversation text to the operator's offline runtime ${p.runtime} in a disposable sandbox. Authorize separately in Config → Providers.`)
        continue
      }
      summary.push(`Chat provider ${p.id}: sends conversation text to the operator-configured ${p.protocol} runtime ${p.runtime}. A fresh process runs each turn as agent inside your desktop, with your existing login, access to desktop files and network access. Authorize separately in Config → Providers and reauthorize if the runtime or protocol changes.`)
      continue
    }
    if (p.protocol === "adapter") {
      const auth = p.auth.type === "api-key" ? `adds the isolated ${p.auth.header ?? "Bearer"} key (${p.auth.oauth ?? p.auth.vault})` : "uses no key"
      summary.push(`Chat provider ${p.id}: adapter ${p.entry} can read and change conversations, tool results and replies in an isolated Docker container without network access. The broker ${auth} and sends requests to POST ${p.baseUrl}. Authorize separately in Config → Providers and reauthorize if the protocol changes.`)
      continue
    }
    summary.push(`Chat provider ${p.id}: sends conversations and tool results to ${p.baseUrl} via ${p.protocol} (${p.auth.type === "api-key" ? `isolated key: ${p.auth.vault}${p.auth.oauth ? " · OAuth "+p.auth.oauth : p.auth.header ? " · "+p.auth.header : ""}` : "no key"}${p.discovery ? ", model discovery" : ""}). Authorize separately in Config → Providers and reauthorize if the protocol changes.`)
  }
  const perms: PluginPermissions & { skills?: boolean; personas?: boolean } =
    manifest.permissions ?? {}
  if (perms.skills || (manifest.skills?.length ?? 0) > 0)
    summary.push("Installs agent skills")
  if (perms.personas || manifest.personas?.length)
    summary.push("Creates personalities")
  for (const persona of manifest.personas ?? []) {
    if (persona.skills?.length)
      summary.push(
        `Limits persona "${persona.name}" to skills: ${persona.skills.join(", ")}`,
      )
    if (persona.mcp?.length)
      summary.push(
        `Limits persona "${persona.name}" to MCP servers: ${persona.mcp.join(", ")}`,
      )
  }
  if (manifest.cron?.length) summary.push("Creates scheduled jobs")
  if (manifest.configs?.length) summary.push("Adds settings")
  if (perms.vaultRead?.length)
    summary.push(`Reads vault keys: ${perms.vaultRead.join(", ")}`)
  if (perms.vaultCreate?.length)
    summary.push(`Adds vault keys: ${perms.vaultCreate.join(", ")}`)
  if (perms.desktopTools || manifest.tools?.length)
    summary.push("Installs tools in the desktop container")
  if ((manifest.files?.length ?? 0) > 0)
    summary.push(
      `Installs ${manifest.files?.length} payload file${
        (manifest.files?.length ?? 0) === 1 ? "" : "s"
      } from the reviewed release into the desktop`,
    )
  const setupCommands = manifest.setup?.commands?.length ?? 0
  if (setupCommands > 0)
    summary.push(
      `Runs ${setupCommands} shell command${setupCommands === 1 ? "" : "s"} as root in the desktop at install and on every desktop start`,
    )
  if ((manifest.setup?.uninstall?.length ?? 0) > 0)
    summary.push("Runs shell commands on uninstall")
  if (manifest.hooks?.length) {
    const legacy = manifest.hooks.every(h => !h.endpoint && !h.run && (h.event === "thread.created" || h.event === "session.idle"))
    summary.push(legacy
      ? `Runs agent sessions on thread events (${manifest.hooks.map(h => h.event).join(", ")}) in hidden worker threads`
      : `Runs automatically (${manifest.hooks.map(pluginHookSummary).join("; ")})`)
  }
  if (perms.presence) summary.push("Reads your dashboard presence (online or offline)")
  if (perms.voice === true) summary.push("Can request live microphone sessions and receive their transcripts. Each session needs your approval and may use credits.")
  if (perms.dashboardActions?.length) {
    summary.push("Requests reviewed dashboard actions: " + perms.dashboardActions.join(", "))
    if (perms.dashboardActions.some(action => ["chat.dictate", "chat.readMessage", "chat.autoRead"].includes(action)))
      summary.push("Microphone recordings or reply text may go to your selected speech provider and incur charges. The requesting app receives status only.")
    if (perms.dashboardActions.includes("chat.insertDraft"))
      summary.push("Can propose text to append to a draft after your review. Cannot send it.")
  }
  if (perms.desktopShare) summary.push("Receives video and optional audio from an agent-authorized Chrome tab")
  if (perms.projects?.includes("read")) summary.push("Lists personal project names and IDs")
  if (perms.projects?.includes("create")) summary.push("Creates personal projects and workspace folders")
  if (perms.projects?.includes("edit")) summary.push("Renames personal projects")
  if (perms.providerAccounts?.includes("read")) {
    summary.push("Views safe quota percentages and reset times for your connected AI accounts (never receives tokens or email addresses).")
  }
  if (perms.providerAccounts?.includes("switch")) {
    summary.push("Can request switching your active AI chat account after your explicit confirmation.")
  }
  if (manifest.dashboard?.nativeCommands?.some(command => command.shortcut))
    summary.push("Adds navigation keyboard shortcuts")
  if (perms.uiControl === "read") summary.push("Can inspect visible pages and controls on your Open-bot dashboard.")
  if (perms.uiControl === "act") summary.push("Can navigate your Open-bot dashboard and request clicks or form actions (every external action requires your confirmation).")
  if (perms.modals) summary.push(manifest.dashboard?.modals?.some(m => m.dismissible === false)
    ? "Opens dashboard modals, including dialogs you cannot dismiss"
    : "Opens dashboard modals")
  if (manifest.dashboard?.floating?.length || manifest.dashboard?.contributions?.some(c => c.slot === "floating.action"))
    summary.push("Displays floating controls over the dashboard")
  if (manifest.dashboard?.commands?.some(c => c.endpoint))
    summary.push("Calls plugin server endpoints when you run commands")
  if (manifest.dashboard?.tabs?.length) summary.push("Adds dashboard tabs")
  if (manifest.dashboard?.tabs?.some((tab) => (tab.extensions?.length ?? 0) > 0))
    summary.push("Advertises file extension and format handlers for other apps")
  if (manifest.dashboard?.fileHandlers?.length) summary.push("Can receive files you open or send to this app")
  if (manifest.dashboard?.resources?.includes("pickFile")) summary.push("Reads files you choose in the workspace picker")
  if (manifest.dashboard?.resources?.includes("pickFolder")) summary.push("Receives the path of a folder you choose")
  if (manifest.dashboard?.resources?.includes("share")) summary.push("Offers documents to other apps when you share them")
  if (manifest.dashboard?.contributions?.some(c => c.slot === "home.widget" || c.slot === "status.tray" || c.slot === "workspace.dock"))
    summary.push("Offers dashboard widgets, status updates or dockable panels")
  if (manifest.dashboard?.actions?.some(a => a.agentRequests))
    summary.push("Can propose a message to the open conversation for you to review and send")
  if (manifest.dashboard?.contributions?.some(c => c.slot === "message.actions" || c.slot === "selection.actions"))
    summary.push("Receives a message or selected text when you share it")
  if (manifest.textbox?.renderers?.some(r => r.commands?.length))
    summary.push("Receives card data when you approve sharing a result")
  if (manifest.dashboard?.commands?.length) {
    summary.push("Adds app commands to dashboard search and declared menus")
    if (manifest.dashboard.commands.some((cmd) => cmd.shortcut))
      summary.push("Adds keyboard shortcuts for opening app panels")
  }
  if (manifest.dashboard?.appearance)
    summary.push("Offers optional appearance styles · " + Object.keys(manifest.dashboard.appearance).join(", "))
  if (manifest.dashboard?.languages?.length)
    summary.push("Offers optional dashboard languages · " + manifest.dashboard.languages.map(l => l.code).join(", "))
  if (manifest.dashboard?.themes?.length)
    summary.push("Offers optional dashboard color themes")
  if (manifest.dashboard?.pages?.uiRuntime)
    summary.push("Uses the bundled React UI runtime in the sandboxed app frame")
  if (manifest.dashboard?.pages)
    summary.push(
      "Serves a live dashboard page (API + UI) from the desktop to the dashboard",
    )
  if (pageLifecycle(manifest.dashboard?.pages).alwaysOn)
    summary.push(
      "Keeps its page server running whenever the desktop is up (started at desktop start, restarted if it dies, never stopped for idleness)",
    )
  if (manifest.dashboard?.pages?.public) {
    const routes = manifest.dashboard.pages.publicRoutes
    summary.push(
      routes
        ? `Exposes a public internet endpoint (/hooks/…) limited to these routes: ${routes.join(", ") || "(none)"} — anyone can call them unless you set a secret`
        : "Exposes a public internet endpoint (/hooks/…) with every page-server route public — anyone can call them unless you set a secret",
    )
  }
  const mcpServers = Object.keys(manifest.opencode?.mcp ?? {})
  if (mcpServers.length > 0)
    summary.push(`Adds MCP servers: ${mcpServers.join(", ")}`)
  const ocPlugins = manifest.opencode?.plugin ?? []
  if (ocPlugins.length > 0)
    summary.push(`Installs OpenCode plugin packages: ${ocPlugins.join(", ")}`)
  if (manifest.dashboard?.mentions?.length)
    summary.push("Adds dynamic @mention entries to the chat composer")
  if (manifest.dashboard?.actions?.length) {
    summary.push(
      `Adds ${manifest.dashboard.actions.length} action button${
        manifest.dashboard.actions.length === 1 ? "" : "s"
      } to the chat that open its pages in the split screen`,
    )
    if (manifest.dashboard.actions.some((action) => action.threadImages))
      summary.push("Reads images from the current conversation's Media album while its action is open")
    if (manifest.dashboard.actions.some((action) => action.context?.length))
      summary.push(
        "Reads the open conversation's id, title and persona when a panel is opened from it",
      )
    if (
      manifest.dashboard.actions.some(
        (a) => a.badge && a.context?.includes("thread"),
      )
    )
      summary.push(
        "Receives the conversation id to count items before you open the panel",
      )
  }
  if (manifest.dashboard?.database)
    summary.push(
      "Keeps a synced SQLite database for its own data (a server copy in the control plane, a copy in the browser)",
    )
  for (const renderer of manifest.chat?.renderers ?? [])
    summary.push(`Can render ${renderer.languages.join(", ")} code blocks from assistant replies after you allow it${renderer.interactive ? " (interactive)" : ""}`)
  if (manifest.textbox) summary.push("Extends the chat composer")
  const agents = Object.keys(manifest.opencode?.agents ?? {})
  if (agents.length > 0)
    summary.push(`Adds agent workers: ${agents.join(", ")}`)
  const agentTools = Object.keys(manifest.opencode?.agentTools ?? {})
  if (agentTools.length > 0)
    summary.push(`Adjusts agent tools for: ${agentTools.join(", ")}`)
  if (manifest.opencode?.agentsMd)
    summary.push("Adds standing instructions to the agent (AGENTS.md)")
  if (perms.opencode || manifest.opencode)
    summary.push("Extends the agent (OpenCode plugins / MCP)")
  if (perms.notifications) summary.push("Sends dashboard notifications")
  if (perms.messages) summary.push(messagePermissionSummary(perms.messages))
  return summary
}

function validateCard(card: unknown, path: string, issues: ManifestIssue[]) {
  if (!isRecord(card)) {
    issues.push({ path, message: "card must be an object" })
    return
  }
  const kind = card.kind
  if (typeof kind !== "string" || !CARD_KINDS.includes(kind as never)) {
    issues.push({
      path,
      message: `card.kind must be one of ${CARD_KINDS.join(", ")}`,
    })
    return
  }
  const text = card.text ?? card.label ?? card.value
  if (typeof text === "string" && text.length > MAX_TEXT) {
    issues.push({ path, message: "card text is too long" })
  }
  if (kind === "iframe" || kind === "link") {
    const url = str(card.url)
    if (!url || !/^https?:\/\//.test(url)) {
      issues.push({ path, message: `${kind} card needs an http(s) url` })
    }
  }
  if (kind === "table") {
    if (!strArray(card.columns, 32)) {
      issues.push({ path, message: "table card needs columns" })
    }
  }
  if (card.span !== undefined) {
    const span = card.span
    if (
      typeof span !== "number" ||
      !Number.isInteger(span) ||
      span < 1 ||
      span > CARD_SPAN_MAX
    ) {
      issues.push({
        path,
        message: `card span must be an integer between 1 and ${CARD_SPAN_MAX}`,
      })
    }
  }
  if (card.emptyText !== undefined) {
    if (
      typeof card.emptyText !== "string" ||
      card.emptyText.length > CARD_EMPTY_TEXT_MAX
    ) {
      issues.push({
        path,
        message: `card emptyText must be a string of at most ${CARD_EMPTY_TEXT_MAX} characters`,
      })
    }
  }
}

export const CHAT_LANGUAGE = /^[a-z0-9][a-z0-9_+.-]{0,31}$/

function validateChat(chat: unknown, files: unknown, issues: ManifestIssue[]) {
  const list = isRecord(chat) && chat.renderers
  if (!Array.isArray(list) || !list.length || list.length > 8) {
    issues.push({ path: "chat.renderers", message: "Declare 1–8 chat renderers" })
    return
  }
  const ids = new Set<string>()
  const languages = new Set<string>()
  const declared = (source: unknown, suffix: string) =>
    typeof source === "string" && source.endsWith(suffix) && Array.isArray(files) &&
    files.some(f => f?.source === source && f.exec === false && (suffix !== ".html" || !f.vendored))
  for (const [index, r] of list.entries()) {
    const path = `chat.renderers[${index}]`
    if (!isRecord(r)) {
      issues.push({ path, message: "Expected a renderer object" })
      continue
    }
    if (typeof r.id !== "string" || !SLUG_PATTERN.test(r.id) || ids.has(r.id))
      issues.push({ path: path + ".id", message: "Expected a unique renderer slug" })
    else ids.add(r.id)
    if (!Array.isArray(r.languages) || !r.languages.length || r.languages.length > 8)
      issues.push({ path: path + ".languages", message: "Declare 1–8 fence languages" })
    else for (const language of r.languages) {
      if (typeof language !== "string" || !CHAT_LANGUAGE.test(language) || language === "plugin-card" || languages.has(language))
        issues.push({ path: path + ".languages", message: "Use unique lowercase fence languages (plugin-card is reserved)" })
      else languages.add(language)
    }
    if (!declared(r.entry, ".html"))
      issues.push({ path: path + ".entry", message: "Expected a non-vendored .html files[].source with exec: false" })
    if (r.scripts !== undefined && (!Array.isArray(r.scripts) || r.scripts.length > 8 ||
      new Set(r.scripts).size !== r.scripts.length || r.scripts.some(s => !declared(s, ".js"))))
      issues.push({ path: path + ".scripts", message: "Use up to 8 unique .js files[].source paths with exec: false" })
    for (const field of ["interactive", "autoHeight"])
      if (r[field] !== undefined && typeof r[field] !== "boolean")
        issues.push({ path: path + "." + field, message: "Expected a boolean" })
  }
}

function validateTextbox(textbox: unknown, issues: ManifestIssue[]) {
  if (!isRecord(textbox)) {
    issues.push({ path: "textbox", message: "textbox must be an object" })
    return
  }
  const renderers = Array.isArray(textbox.renderers) ? textbox.renderers : []
  if (renderers.length > 32) {
    issues.push({ path: "textbox.renderers", message: "too many renderers" })
  }
  for (const [index, renderer] of renderers.entries()) {
    const path = `textbox.renderers[${index}]`
    if (!isRecord(renderer)) {
      issues.push({ path, message: "renderer must be an object" })
      continue
    }
    const type = str(renderer.type)
    if (!type || !SLUG_PATTERN.test(type)) {
      issues.push({ path, message: "renderer.type must be a slug" })
    }
    if (!str(renderer.title)) {
      issues.push({ path, message: "renderer.title is required" })
    }
    if (!Array.isArray(renderer.spec) || renderer.spec.length === 0) {
      issues.push({ path, message: "renderer.spec must be a card array" })
      continue
    }
    for (const [cardIndex, card] of renderer.spec.entries()) {
      validateCard(card, `${path}.spec[${cardIndex}]`, issues)
    }
  }
  const commands = Array.isArray(textbox.commands) ? textbox.commands : []
  if (commands.length > 32) {
    issues.push({ path: "textbox.commands", message: "too many commands" })
  }
  for (const [index, command] of commands.entries()) {
    const path = `textbox.commands[${index}]`
    const name = str(command?.command)
    if (!name || !COMMAND_PATTERN.test(name)) {
      issues.push({
        path,
        message:
          "command must match /name (lowercase letters, digits, hyphens)",
      })
    }
    if (!str(command?.title)) {
      issues.push({ path, message: "command.title is required" })
    }
    const template = str(command?.template)
    if (!template || template.length > 2000) {
      issues.push({ path, message: "command.template is required (max 2000)" })
    }
  }
  const buttons = Array.isArray(textbox.buttons) ? textbox.buttons : []
  if (buttons.length > 16) {
    issues.push({ path: "textbox.buttons", message: "too many buttons" })
  }
  for (const [index, button] of buttons.entries()) {
    const path = `textbox.buttons[${index}]`
    if (!str(button?.id) || !SLUG_PATTERN.test(str(button?.id) ?? "")) {
      issues.push({ path, message: "button.id must be a slug" })
    }
    if (!str(button?.label)) {
      issues.push({ path, message: "button.label is required" })
    }
    const template = str(button?.template)
    if (!template || template.length > 2000) {
      issues.push({ path, message: "button.template is required (max 2000)" })
    }
  }
  const validators = Array.isArray(textbox.validators) ? textbox.validators : []
  if (validators.length > 16) {
    issues.push({ path: "textbox.validators", message: "too many validators" })
  }
  for (const [index, validator] of validators.entries()) {
    const path = `textbox.validators[${index}]`
    const pattern = str(validator?.pattern)
    if (!pattern || pattern.length > 500) {
      issues.push({ path, message: "validator.pattern is required" })
      continue
    }
    try {
      new RegExp(pattern)
    } catch {
      issues.push({ path, message: "validator.pattern is not a valid regex" })
    }
    if (!str(validator?.message)) {
      issues.push({ path, message: "validator.message is required" })
    }
  }
  if (textbox.attachments !== undefined) {
    const attachments = textbox.attachments
    if (!isRecord(attachments)) {
      issues.push({ path: "textbox.attachments", message: "must be an object" })
    } else {
      const accept = strArray(attachments.accept, 16)
      if (!accept || accept.length === 0) {
        issues.push({
          path: "textbox.attachments.accept",
          message: "accept must be a list of mime types or extensions",
        })
      }
      const maxFiles = attachments.maxFiles
      if (
        maxFiles !== undefined &&
        (typeof maxFiles !== "number" || maxFiles < 1 || maxFiles > 10)
      ) {
        issues.push({
          path: "textbox.attachments.maxFiles",
          message: "maxFiles must be 1-10",
        })
      }
    }
  }
}

function validateSetupCommands(
  setup: unknown,
  key: "commands" | "uninstall",
  issues: ManifestIssue[],
): string[] {
  if (!isRecord(setup) || setup[key] === undefined) return []
  const list = strArray(setup[key], 16)
  if (!list || list.some((item) => !item.trim() || item.length > 500)) {
    issues.push({
      path: `setup.${key}`,
      message:
        "must be a list of shell commands (max 16, each 1-500 chars, non-empty)",
    })
    return []
  }
  return list
}

export function validProviderModelId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9@][a-zA-Z0-9@._:/+-]{0,127}$/.test(id) &&
    !Object.hasOwn(Object.prototype, id) && !id.split("/").some(s => !s || s === "." || s === "..")
}

// Also used at the broker boundary: marketplace installs can carry older snapshots.
export function validPluginProviders(value: unknown): value is PluginProvider[] {
  if (!Array.isArray(value) || value.length > 8) return false
  const name = (v: unknown) => typeof v === "string" && v.trim() && v.length <= 80 && !/[{}\\\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(v)
  const limit = (v: unknown) => v === undefined || (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 10000000)
  const seen = new Set<string>()
  for (const p of value) {
    if (!isRecord(p) || typeof p.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(p.id) || seen.has(p.id) || !name(p.name) ||
      typeof p.kind !== "string") return false
    if (p.kind === "chat") {
      if (!chatProtocols.some(protocol => protocol === p.protocol)) return false
    } else if (!Object.hasOwn(services, p.kind) || p.protocol !== "openai-compatible" ||
      p.discovery !== undefined || unknownManifestFields({ providers: [p] }).length) return false
    seen.add(p.id)
    if (!isRecord(p.auth) || !(p.auth.type === "none" && p.auth.vault === undefined ||
      p.auth.type === "api-key" && typeof p.auth.vault === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(p.auth.vault))) return false
    if (p.auth.header !== undefined && (p.kind !== "chat" || p.auth.type !== "api-key" || typeof p.auth.header !== "string" ||
        !/^x-[a-z0-9-]{1,40}-key$/.test(p.auth.header) || p.auth.oauth !== undefined)) return false
    if (p.auth.oauth !== undefined && (p.kind !== "chat" || p.auth.type !== "api-key" || typeof p.auth.oauth !== "string" ||
        !SLUG_PATTERN.test(p.auth.oauth) || p.protocol === "anthropic-messages")) return false
    const runtime = p.protocol === "acp" || p.protocol === "cli"
    if (p.execution !== undefined && (!runtime || typeof p.execution !== "string" || !["sandbox","desktop"].includes(p.execution))) return false
    if (runtime) {
      if (typeof p.runtime !== "string" || !SLUG_PATTERN.test(p.runtime) || Object.hasOwn(Object.prototype, p.runtime) ||
        p.auth.type !== "none" || p.baseUrl !== undefined || p.discovery !== undefined || unknownManifestFields({ providers: [p] }).length) return false
    } else {
      if (p.runtime !== undefined || typeof p.baseUrl !== "string" || p.baseUrl.length > 512 ||
        !/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:\/[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*)*\/?$/.test(p.baseUrl) || !URL.canParse(p.baseUrl)) return false
      const host = new URL(p.baseUrl).hostname
      if (/\.(localhost|local|internal|lan|home|arpa|onion)$/.test(host) || host.split(".").some(s => s.length > 63 || s.startsWith("-") || s.endsWith("-"))) return false
    }
    if (p.protocol === "adapter") {
      if (typeof p.entry !== "string" || !FILE_NAME_PATTERN.test(p.entry) || !p.entry.endsWith(".ts") || p.discovery !== undefined) return false
    } else if (p.entry !== undefined) return false
    if (p.discovery !== undefined && (!isRecord(p.discovery) || typeof p.discovery.path !== "string" ||
        !/^\/[a-zA-Z0-9_-]{1,64}$/.test(p.discovery.path) ||
        [p.discovery.id,p.discovery.list].some(k => k !== undefined && (typeof k !== "string" ||
          !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(k) || Object.hasOwn(Object.prototype, k))))) return false
    const models = p.models === undefined ? [] : p.models
    if (!Array.isArray(models) || models.length > 128 || (!models.length && !p.discovery)) return false
    const ids = new Set<string>()
    for (const m of models) {
      if (!isRecord(m) || !validProviderModelId(m.id) || ids.has(m.id) ||
        (m.name !== undefined && !name(m.name))) return false
      if (p.kind === "embedding") {
        if (typeof m.dimension !== "number" || !Number.isInteger(m.dimension) || m.dimension < 1 || m.dimension > 65536) return false
      } else if (m.dimension !== undefined) return false
      if (p.kind !== "chat") {
        if (m.context !== undefined || m.output !== undefined || m.capabilities !== undefined) return false
      } else if (!limit(m.context) || !limit(m.output) ||
        Number(m.output ?? 1) > Number(m.context ?? 128000) ||
        (m.capabilities !== undefined && (!isRecord(m.capabilities) || Object.values(m.capabilities).some(v => runtime ? v !== false : typeof v !== "boolean")))) return false
      ids.add(m.id)
    }
  }
  return true
}

export function validatePluginManifest(input: unknown): ManifestValidation {
  return validateManifest(input, "install")
}

export type ManifestPurpose = "install" | "author"

function validateManifest(input: unknown, purpose: ManifestPurpose): ManifestValidation {
  const issues: ManifestIssue[] = []
  if (!isRecord(input))
    return {
      ok: false,
      issues: [{ path: "", message: "manifest must be an object" }],
    }
  if (JSON.stringify(input).length > MAX_MANIFEST) {
    return {
      ok: false,
      issues: [{ path: "", message: "manifest is too large" }],
    }
  }
  // First, so a misspelled section is the first thing the author reads —
  // its own sections below would only report what the typo left empty.
  for (const unknown of unknownManifestFields(input)) {
    const meant = nearestKey(unknown.key, unknown.known)
    issues.push({
      path: unknown.path,
      message: `unknown field "${unknown.label}" — the manifest has no field with this name here; ${
        meant
          ? `did you mean "${meant}"?`
          : "check the spelling against the schema"
      }`,
    })
  }

  const id = str(input.id)
  if (!id || !PLUGIN_ID_PATTERN.test(id)) {
    issues.push({
      path: "id",
      message: "id must be 2-63 lowercase letters, digits, or hyphens",
    })
  } else if (RESERVED_PLUGIN_IDS.has(id)) {
    issues.push({
      path: "id",
      message: `id "${id}" is reserved by the platform`,
    })
  }
  const name = str(input.name)
  if (!name || name.length > 64) {
    issues.push({ path: "name", message: "name is required (max 64)" })
  }
  const version = str(input.version)
  if (!version || !PLUGIN_VERSION_PATTERN.test(version)) {
    issues.push({
      path: "version",
      message: "version must be semver (X.Y.Z) or a dev tag (e.g. beta-1)",
    })
  }
  const description = str(input.description)
  if (!description || description.length > 500) {
    issues.push({
      path: "description",
      message: "description is required (max 500)",
    })
  }
  const author = str(input.author)
  if (!author || author.length > 64) {
    issues.push({ path: "author", message: "author is required (max 64)" })
  }
  const repo = str(input.repo)
  if (!repo || !GITHUB_REPO_PATTERN.test(repo)) {
    issues.push({ path: "repo", message: "repo must be owner/name" })
  }
  const category = str(input.category)
  if (!category || category.length > 32) {
    issues.push({ path: "category", message: "category is required (max 32)" })
  }
  const tags = input.tags === undefined ? [] : strArray(input.tags, 8)
  if (!tags) {
    issues.push({
      path: "tags",
      message: "tags must be a list of strings (max 8)",
    })
  }

  for (const field of ["dependencies", "optionalDependencies"] as const) {
    const map = input[field]
    if (map === undefined) continue
    if (!isRecord(map) || Object.keys(map).length > 32) {
      issues.push({
        path: field,
        message: "Expected up to 32 plugin id to range entries",
      })
      continue
    }
    if (
      !isRecord(input.compatibility) ||
      typeof input.compatibility.minApiVersion !== "string" ||
      compareApiVersion(input.compatibility.minApiVersion, "1.3.0") < 0
    )
      issues.push({
        path: "compatibility.minApiVersion",
        message: "Plugin dependencies require plugin API 1.3.0 or later",
      })
    for (const [key, range] of Object.entries(map)) {
      const path = `${field}.${key}`
      if (
        !PLUGIN_ID_PATTERN.test(key) ||
        RESERVED_PLUGIN_IDS.has(key) ||
        key === id ||
        (field === "optionalDependencies" &&
          isRecord(input.dependencies) &&
          Object.hasOwn(input.dependencies, key))
      )
        issues.push({
          path,
          message: "Expected another plugin id, declared once",
        })
      if (!validPluginRange(range))
        issues.push({
          path,
          message: "Use X.Y.Z, ^X.Y.Z or >=X.Y.Z <X.Y.Z with ascending bounds",
        })
    }
  }
  if (input.services !== undefined) {
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.4.0") < 0)
      issues.push({
        path: "compatibility.minApiVersion",
        message: "Services require plugin API 1.4.0 or later",
      })
    const message = serviceIssue(input)
    if (message) issues.push({ path: "services", message })
  }
  // Only explicit Worker authoring uses the isolated pilot API.
  const authoringWorker = purpose === "author" && Object.hasOwn(input, "worker")
  if (Object.hasOwn(input, "worker") && !authoringWorker)
    issues.push({ path: "worker", message: "Worker installation and publishing are disabled" })
  const compatibilityIssue = checkCompatibility(input.compatibility, authoringWorker ? WORKER_API_VERSION : PLUGIN_API_VERSION)
  if (compatibilityIssue) issues.push(compatibilityIssue)

  // Paid listing declaration: absent/0 stays free, anything present must be a
  // supported model with an integer USD-cent amount inside the bounds.
  let pricing: PluginPricing | undefined
  if (input.pricing !== undefined) {
    const raw = input.pricing
    if (!isRecord(raw)) {
      issues.push({ path: "pricing", message: "pricing must be an object" })
    } else {
      const model = str(raw.model)
      if (!model || !PLUGIN_PRICING_MODELS.includes(model as never)) {
        issues.push({
          path: "pricing.model",
          message: `pricing.model must be one of ${PLUGIN_PRICING_MODELS.join(", ")}`,
        })
      }
      const amount = raw.amount
      if (
        typeof amount !== "number" ||
        !Number.isInteger(amount) ||
        amount < PRICE_MIN_CENTS ||
        amount > PRICE_MAX_CENTS
      ) {
        issues.push({
          path: "pricing.amount",
          message: `pricing.amount must be an integer USD-cent price (${PRICE_MIN_CENTS}-${PRICE_MAX_CENTS})`,
        })
      }
      if (
        PLUGIN_PRICING_MODELS.includes(model as never) &&
        typeof amount === "number" &&
        Number.isInteger(amount) &&
        amount >= PRICE_MIN_CENTS &&
        amount <= PRICE_MAX_CENTS
      ) {
        pricing = { model: model as PluginPricingModel, amount }
        if (raw.organization !== undefined) {
          if (isOrganizationPricing(raw.organization)) pricing.organization = raw.organization
          else issues.push({ path: "pricing.organization", message: "Expected unlimited or per-seat with amount, or 1–32 tiers with increasing seats (1–1000000) and amount (99–50000 USD cents)" })
        }
      }
    }
  }

  const permissions = input.permissions ?? {}
  const requestedActions = isRecord(permissions) ? permissions.dashboardActions : undefined
  let dashboardActions: DashboardActionName[] | undefined
  const dashboard = isRecord(input.dashboard) ? input.dashboard : {}
  if (requestedActions !== undefined || dashboard.nativeCommands !== undefined ||
    (Array.isArray(dashboard.contributions) && dashboard.contributions.some(c => DASHBOARD_SLOTS.includes(c?.slot)))) {
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.7.0") < 0)
      issues.push({path: "compatibility.minApiVersion", message: "Dashboard actions and new slots require plugin API 1.7.0 or later"})
  }
  if (requestedActions !== undefined) {
    if (!Array.isArray(requestedActions) || !requestedActions.length ||
        requestedActions.length > DASHBOARD_ACTIONS.length || new Set(requestedActions).size !== requestedActions.length ||
        !requestedActions.every(action => DASHBOARD_ACTIONS.includes(action)))
      issues.push({path: "permissions.dashboardActions", message: "Expected a non-empty list of unique dashboard actions"})
    else dashboardActions = requestedActions
    if (!isRecord(dashboard.pages) || !dashboard.pages.entry || !Array.isArray(dashboard.tabs) ||
        !dashboard.tabs.some(tab => tab?.kind === "app"))
      issues.push({path: "permissions.dashboardActions", message: "Dashboard actions require a page server and an app tab"})
  }
  const desktopShare = isRecord(permissions) ? permissions.desktopShare : undefined
  if (desktopShare !== undefined) {
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.12.0") < 0)
      issues.push({ path: "compatibility.minApiVersion", message: "permissions.desktopShare requires plugin API 1.12.0 or later" })
    if (desktopShare !== true || !isRecord(dashboard.pages) || !dashboard.pages.entry ||
        !Array.isArray(dashboard.tabs) || !dashboard.tabs.some(tab => tab?.kind === "app"))
      issues.push({ path: "permissions.desktopShare", message: "Expected true with a page server and an app tab" })
  }
  const projects = isRecord(permissions) ? permissions.projects : undefined
  if (projects !== undefined) {
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.11.0") < 0)
      issues.push({ path: "compatibility.minApiVersion", message: "permissions.projects requires plugin API 1.11.0 or later" })
    if (!isProjectPermissionList(projects))
      issues.push({ path: "permissions.projects", message: "Expected a non-empty list of unique project permissions: read, create, edit" })
    if (!isRecord(dashboard.pages) || !dashboard.pages.entry)
      issues.push({ path: "permissions.projects", message: "permissions.projects requires dashboard.pages.entry" })
  }
  const requestedProviderAccounts = isRecord(permissions)
    ? permissions.providerAccounts
    : undefined
  let providerAccounts: ProviderAccountPermission[] | undefined
  if (requestedProviderAccounts !== undefined) {
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.8.0") < 0) {
      issues.push({
        path: "compatibility.minApiVersion",
        message: "permissions.providerAccounts requires plugin API 1.8.0 or later",
      })
    }
    if (
      !Array.isArray(requestedProviderAccounts) ||
      !requestedProviderAccounts.length ||
      requestedProviderAccounts.length > PROVIDER_ACCOUNT_PERMISSIONS.length ||
      new Set(requestedProviderAccounts).size !==
        requestedProviderAccounts.length ||
      !requestedProviderAccounts.every((scope) =>
        (PROVIDER_ACCOUNT_PERMISSIONS as readonly string[]).includes(scope),
      )
    ) {
      issues.push({
        path: "permissions.providerAccounts",
        message: 'Expected a non-empty unique list of "read" and/or "switch"',
      })
    } else if (
      requestedProviderAccounts.includes("switch") &&
      !requestedProviderAccounts.includes("read")
    ) {
      issues.push({
        path: "permissions.providerAccounts",
        message: '"switch" requires "read" in permissions.providerAccounts',
      })
    } else {
      providerAccounts =
        requestedProviderAccounts as ProviderAccountPermission[]
    }
    if (
      !isRecord(dashboard.pages) ||
      !dashboard.pages.entry ||
      !Array.isArray(dashboard.tabs) ||
      !dashboard.tabs.some((tab) => tab?.kind === "app")
    ) {
      issues.push({
        path: "permissions.providerAccounts",
        message:
          "permissions.providerAccounts requires a page server and an app tab",
      })
    }
  }
  const ai = isRecord(permissions) ? permissions.ai : undefined
  if (ai !== undefined && (!Array.isArray(ai) || !ai.length || new Set(ai).size !== ai.length ||
      ai.some(v => !["models","chat","embeddings","media","sandbox","desktop","usage"].includes(v))))
    issues.push({ path: "permissions.ai", message: "Use unique AI scopes: models, chat, embeddings, media, sandbox, desktop, usage" })
  for (const key of ["presence", "modals", "voice"]) {
    if (isRecord(permissions) && permissions[key] !== undefined && typeof permissions[key] !== "boolean")
      issues.push({ path: `permissions.${key}`, message: "Expected a boolean" })
  }
  const modals = isRecord(permissions) && permissions.modals === true
  const voice = isRecord(permissions) && permissions.voice === true
  if (voice && (!isRecord(input.dashboard) || !isRecord(input.dashboard.pages) || !input.dashboard.pages.entry))
    issues.push({ path: "permissions.voice", message: "permissions.voice needs dashboard.pages.entry declared" })
  let uiControl: PluginUiControlPermission = false
  if (isRecord(permissions) && permissions.uiControl !== undefined) {
    const rawUi = permissions.uiControl
    if (rawUi === false) {
      uiControl = false
    } else if (rawUi === "act") {
      uiControl = "act"
    } else if (rawUi === "read") {
      uiControl = "read"
    } else {
      issues.push({ path: "permissions.uiControl", message: 'Expected false, "read", or "act"' })
    }
    if (uiControl && (!isRecord(input.dashboard) || !isRecord(input.dashboard.pages) || !input.dashboard.pages.entry)) {
      issues.push({ path: "permissions.uiControl", message: "permissions.uiControl needs dashboard.pages.entry declared" })
    }
  }
  let messages: MessagePermissions | undefined
  if (isRecord(permissions) && permissions.messages !== undefined) {
    const path = "permissions.messages"
    const m = permissions.messages
    if (!isRecord(input.dashboard) || !isRecord(input.dashboard.pages) || !input.dashboard.pages.entry)
      issues.push({ path, message: "permissions.messages needs dashboard.pages.entry declared" })
    if (!isRecord(m)) {
      issues.push({ path, message: "permissions.messages must be an object" })
    } else {
      if (m.read !== true) issues.push({ path: `${path}.read`, message: "read must be true" })
      for (const flag of messageFlags)
        if (m[flag] !== undefined && typeof m[flag] !== "boolean")
          issues.push({ path: `${path}.${flag}`, message: `${flag} must be boolean` })
      const events = m.events
      if (!Array.isArray(events) || !events.length || !events.every(isMessageEventName) || new Set(events).size !== events.length) {
        issues.push({ path: `${path}.events`, message: "expected a non-empty list of distinct supported message or thread events" })
      } else if (events.includes("message.stream") && m.stream !== true) {
        issues.push({ path: `${path}.stream`, message: "message.stream requires stream: true" })
      } else {
        messages = { read: true, events: [...events] }
        for (const flag of messageFlags)
          if (typeof m[flag] === "boolean") messages[flag] = m[flag]
      }
    }
  }
  if (!isRecord(permissions)) {
    issues.push({
      path: "permissions",
      message: "permissions must be an object",
    })
  }
  const vaultSlugOk = (slug: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)
  const vaultRead =
    isRecord(permissions) && permissions.vaultRead !== undefined
      ? strArray(permissions.vaultRead, 32)
      : []
  if (!vaultRead || vaultRead.some((slug) => !vaultSlugOk(slug))) {
    issues.push({
      path: "permissions.vaultRead",
      message: "must be a slug list",
    })
  }
  const vaultCreate =
    isRecord(permissions) && permissions.vaultCreate !== undefined
      ? strArray(permissions.vaultCreate, 32)
      : []
  if (!vaultCreate || vaultCreate.some((slug) => !vaultSlugOk(slug))) {
    issues.push({
      path: "permissions.vaultCreate",
      message: "must be a slug list",
    })
  }

  const skills = input.skills === undefined ? [] : input.skills
  if (!Array.isArray(skills) || skills.length > 32) {
    issues.push({ path: "skills", message: "skills must be a list (max 32)" })
  } else {
    for (const [index, skill] of skills.entries()) {
      const path = `skills[${index}]`
      const skillName = str(skill?.name)
      if (!skillName || !SLUG_PATTERN.test(skillName)) {
        issues.push({ path, message: "skill.name must be a slug" })
      }
      const skillDescription = str(skill?.description)
      if (!skillDescription || skillDescription.length > 1024) {
        issues.push({
          path,
          message: "skill.description is required (max 1024, one line)",
        })
      } else if (skillDescription.includes("\n")) {
        issues.push({ path, message: "skill.description must be one line" })
      }
      const body = str(skill?.body)
      if (!body || !body.trim() || body.length > MAX_TEXT) {
        issues.push({ path, message: "skill.body is required (max 64k)" })
      }
      // Optional group label for the skills/MCP directory UI. Display only.
      if (skill?.group !== undefined && skill.group !== null) {
        const group = str(skill.group)
        if (!group || group.length > 48) {
          issues.push({
            path,
            message: "skill.group must be a string (max 48)",
          })
        }
      }
    }
  }

  const personas = input.personas === undefined ? [] : input.personas
  const normalizedPersonas: PluginPersona[] = []
  if (!Array.isArray(personas) || personas.length > 32) {
    issues.push({
      path: "personas",
      message: "personas must be a list (max 32)",
    })
  } else {
    for (const [index, persona] of personas.entries()) {
      const personaName = str(persona?.name)
      if (!personaName || personaName.length > 48) {
        issues.push({
          path: `personas[${index}]`,
          message: "persona.name is required (max 48)",
        })
      }
      const instruction = str(persona?.instruction)
      if (!instruction || instruction.length > 2000) {
        issues.push({
          path: `personas[${index}]`,
          message: "persona.instruction is required (max 2000)",
        })
      }
      let personaSkills: string[] | undefined
      if (persona?.skills !== undefined && persona?.skills !== null) {
        const raw = persona.skills
        if (!Array.isArray(raw) || raw.length > 64) {
          issues.push({
            path: `personas[${index}].skills`,
            message: "persona.skills must be a list (max 64)",
          })
        } else {
          personaSkills = []
          for (const entry of raw) {
            const name = typeof entry === "string" ? entry.trim() : ""
            if (!name || !SLUG_PATTERN.test(name)) {
              issues.push({
                path: `personas[${index}].skills`,
                message:
                  "persona.skills entries must be skill-name slugs (lowercase letters, digits, hyphens, underscores — never glob characters)",
              })
              continue
            }
            if (!personaSkills.includes(name)) personaSkills.push(name)
          }
        }
      }
      let personaMcp: string[] | undefined
      if (persona?.mcp !== undefined && persona?.mcp !== null) {
        const raw = persona.mcp
        if (!Array.isArray(raw) || raw.length > 16) {
          issues.push({
            path: `personas[${index}].mcp`,
            message: "persona.mcp must be a list (max 16)",
          })
        } else {
          personaMcp = []
          for (const entry of raw) {
            const name = typeof entry === "string" ? entry.trim() : ""
            if (!name || !MCP_NAME_PATTERN.test(name)) {
              issues.push({
                path: `personas[${index}].mcp`,
                message:
                  "persona.mcp entries must be MCP server names (letters, digits, dots, hyphens, underscores — never glob characters)",
              })
              continue
            }
            if (!personaMcp.includes(name)) personaMcp.push(name)
          }
        }
      }
      normalizedPersonas.push({
        name: personaName ?? "",
        instruction: instruction ?? "",
        ...(personaSkills && personaSkills.length > 0
          ? { skills: personaSkills }
          : {}),
        // An empty mcp list is meaningful (block every server); skills use
        // the two-state model where empty means all and is dropped.
        ...(personaMcp ? { mcp: personaMcp } : {}),
      })
    }
  }

  const cron = input.cron === undefined ? [] : input.cron
  if (!Array.isArray(cron) || cron.length > 32) {
    issues.push({ path: "cron", message: "cron must be a list (max 32)" })
  } else {
    for (const [index, job] of cron.entries()) {
      const path = `cron[${index}]`
      const jobName = str(job?.name)
      if (!jobName || jobName.length > 64) {
        issues.push({ path, message: "cron.name is required (max 64)" })
      }
      const message = str(job?.message)
      const script = str(job?.script)
      const run = job?.run
      if (
        run !== undefined &&
        run !== "prompt" &&
        run !== "script" &&
        run !== "both" &&
        run !== "auto"
      ) {
        issues.push({
          path,
          message: "cron.run must be one of prompt, script, both, auto",
        })
      }
      // Same rules as the control plane's normalizeCronRun: every kind except
      // script needs a message, every kind except prompt needs a script.
      if (run !== "script" && (!message || message.length > 8000)) {
        issues.push({ path, message: "cron.message is required (max 8000)" })
      } else if (message && message.length > 8000) {
        issues.push({ path, message: "cron.message must be at most 8000" })
      }
      if (run && run !== "prompt" && (!script || script.length > 16000)) {
        issues.push({
          path,
          message:
            "cron.script is required for run script/both/auto (max 16000)",
        })
      } else if (script && script.length > 16000) {
        issues.push({ path, message: "cron.script must be at most 16000" })
      }
      const hasEvery = typeof job?.everySeconds === "number"
      const hasCron = typeof job?.cronExpr === "string"
      if (hasEvery === hasCron) {
        issues.push({
          path,
          message: "cron needs exactly one of everySeconds or cronExpr",
        })
      }
      if (
        hasEvery &&
        (job.everySeconds < 60 || job.everySeconds > 31_536_000)
      ) {
        issues.push({
          path,
          message: "cron.everySeconds must be 60-31536000",
        })
      }
    }
  }

  const tools = input.tools === undefined ? [] : input.tools
  if (!Array.isArray(tools) || tools.length > 32) {
    issues.push({ path: "tools", message: "tools must be a list (max 32)" })
  } else {
    for (const [index, tool] of tools.entries()) {
      const path = `tools[${index}]`
      const toolName = str(tool?.name)
      if (!toolName || !SLUG_PATTERN.test(toolName)) {
        issues.push({ path, message: "tool.name must be a slug" })
      }
      const content = str(tool?.content)
      if (!content || content.length > MAX_TEXT) {
        issues.push({ path, message: "tool.content is required (max 64k)" })
      }
    }
  }

  const files = input.files === undefined ? [] : input.files
  if (!Array.isArray(files) || files.length > MAX_PLUGIN_FILES) {
    issues.push({
      path: "files",
      message: `files must be a list (max ${MAX_PLUGIN_FILES})`,
    })
  } else {
    const seenFiles = new Set<string>()
    const seenSources = new Set<unknown>()
    for (const [index, file] of files.entries()) {
      const path = `files[${index}]`
      const fileName = str(file?.name)
      if (!fileName || !FILE_NAME_PATTERN.test(fileName)) {
        issues.push({
          path,
          message:
            "file.name must match a file name (lowercase letters, digits, dot, hyphen, underscore)",
        })
      } else if (seenFiles.has(fileName)) {
        issues.push({ path, message: "file.name must be unique" })
      } else {
        seenFiles.add(fileName)
      }
      const source = str(file?.source)
      if (!source || !isValidFileSource(source)) {
        issues.push({
          path,
          message:
            "file.source must be a repo-relative path inside the release tarball (no leading /, no ..)",
        })
      } else if (seenSources.has(source)) {
        // Two entries on one source install as one file.
        issues.push({
          path: `${path}.source`,
          message:
            duplicateFileSourceError([...seenSources, source]) ??
            "file.source is declared twice",
        })
      } else {
        seenSources.add(source)
      }
      if (file?.exec !== undefined && typeof file.exec !== "boolean") {
        issues.push({ path, message: "file.exec must be a boolean" })
      }
      if (file?.vendored !== undefined) {
        const shape = vendoredDeclarationError(file.vendored)
        const entry = vendoredEntryError(file, input)
        if (shape) issues.push({ path: `${path}.vendored`, message: shape })
        if (entry) issues.push({ path: `${path}.vendored`, message: entry })
      }
    }
  }

  if (input.chat !== undefined) {
    validateChat(input.chat, files, issues)
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.2.0") < 0)
      issues.push({ path: "compatibility.minApiVersion", message: "Chat renderers require plugin API 1.2.0 or later" })
  }

  const setupCommands = validateSetupCommands(input.setup, "commands", issues)
  const setupUninstall = validateSetupCommands(input.setup, "uninstall", issues)

  const hooks = input.hooks === undefined ? [] : input.hooks
  if (!Array.isArray(hooks) || hooks.length > 8) {
    issues.push({ path: "hooks", message: "hooks must be a list (max 8)" })
  } else {
    for (const [index, hook] of hooks.entries()) {
      const path = `hooks[${index}]`
      const hookEvent = hook?.event
      if (!hookEvent || !PLUGIN_HOOK_EVENTS.includes(hookEvent as never)) {
        issues.push({
          path,
          message: `hook.event must be one of ${PLUGIN_HOOK_EVENTS.join(", ")}`,
        })
      }
      const run = hook?.run === undefined ? (hook?.endpoint === undefined ? "prompt" : "endpoint") : hook.run
      if (!["prompt", "script", "both", "auto", "endpoint"].includes(run))
        issues.push({ path, message: "Expected prompt, script, both, auto or endpoint" })
      if (run === "endpoint" || hook?.endpoint !== undefined) {
        if (run !== "endpoint" || !pluginPathOk(hook?.endpoint) || !isRecord(input.dashboard) ||
          !isRecord(input.dashboard.pages) || !input.dashboard.pages.entry)
          issues.push({ path, message: "Use a local / endpoint with dashboard.pages.entry instead of a cron run mode" })
      }
      if ((hook?.message !== undefined || (run !== "script" && run !== "endpoint")) &&
        (!str(hook?.message)?.trim() || hook.message.length > 2000))
        issues.push({ path, message: "Expected a non-empty hook.message (max 2000)" })
      const needsScript = run === "script" || run === "both" || run === "auto"
      if (needsScript ? !str(hook?.script)?.trim() || hook.script.length > 16000 : hook?.script !== undefined)
        issues.push({ path, message: "Provide hook.script only for script/both/auto (required, max 16000)" })
    }
  }

  const configs = input.configs === undefined ? [] : input.configs
  if (!Array.isArray(configs) || configs.length > 64) {
    issues.push({ path: "configs", message: "configs must be a list (max 64)" })
  } else {
    for (const [index, config] of configs.entries()) {
      const path = `configs[${index}]`
      const key = str(config?.key)
      if (!key || !SLUG_PATTERN.test(key)) {
        issues.push({ path, message: "config.key must be a slug" })
      }
      const configLabel = str(config?.label)
      if (!configLabel || configLabel.length > 128) {
        issues.push({ path, message: "config.label is required (max 128)" })
      }
      if (typeof config?.def !== "string" || config.def.length > 2000) {
        issues.push({ path, message: "config.def must be a string (max 2000)" })
      }
      const configType = config?.type
      if (
        configType !== undefined &&
        (typeof configType !== "string" ||
          !PLUGIN_CONFIG_TYPES.includes(configType as never))
      ) {
        issues.push({
          path,
          message: `config.type must be one of ${PLUGIN_CONFIG_TYPES.join(", ")}`,
        })
      }
      if (config?.secret !== undefined && typeof config.secret !== "boolean") {
        issues.push({ path, message: "config.secret must be a boolean" })
      }
      const resolvedType =
        typeof configType === "string" &&
        PLUGIN_CONFIG_TYPES.includes(configType as never)
          ? configType
          : config?.secret === true
            ? "secret"
            : "string"
      if (resolvedType === "enum") {
        const options = strArray(config?.options, 16)
        if (
          !options ||
          options.length === 0 ||
          options.some((option) => !option.trim() || option.length > 100)
        ) {
          issues.push({
            path,
            message:
              "config.options is required for enum type (1-16 values, max 100 chars each)",
          })
        } else if (
          typeof config?.def === "string" &&
          config.def !== "" &&
          !options.includes(config.def)
        ) {
          issues.push({
            path,
            message: "config.def must be one of config.options for enum type",
          })
        }
      }
      if (
        resolvedType === "bool" &&
        typeof config?.def === "string" &&
        config.def !== "" &&
        config.def !== "true" &&
        config.def !== "false"
      ) {
        issues.push({
          path,
          message: 'config.def for bool type must be "true", "false", or empty',
        })
      }
      if (
        resolvedType === "number" &&
        typeof config?.def === "string" &&
        config.def !== "" &&
        !Number.isFinite(Number(config.def))
      ) {
        issues.push({
          path,
          message: "config.def for number type must be numeric",
        })
      }
      for (const bound of ["min", "max"] as const) {
        const value = config?.[bound]
        if (value !== undefined && typeof value !== "number") {
          issues.push({
            path,
            message: `config.${bound} must be a number (number type only)`,
          })
        }
      }
      if (
        resolvedType !== "number" &&
        (config?.min !== undefined || config?.max !== undefined)
      ) {
        issues.push({
          path,
          message: "config.min/max only apply to the number type",
        })
      }
      if (
        typeof config?.min === "number" &&
        typeof config?.max === "number" &&
        config.min > config.max
      ) {
        issues.push({ path, message: "config.min must be <= config.max" })
      }
      if (
        resolvedType === "number" &&
        typeof config?.def === "string" &&
        config.def !== "" &&
        typeof config?.min === "number" &&
        Number(config.def) < config.min
      ) {
        issues.push({ path, message: "config.def is below config.min" })
      }
      if (
        resolvedType === "number" &&
        typeof config?.def === "string" &&
        config.def !== "" &&
        typeof config?.max === "number" &&
        Number(config.def) > config.max
      ) {
        issues.push({ path, message: "config.def is above config.max" })
      }
    }
  }

  if (input.dashboard !== undefined) {
    const dashboard = input.dashboard
    if (!isRecord(dashboard)) {
      issues.push({ path: "dashboard", message: "dashboard must be an object" })
    } else {
      const pages = dashboard.pages
      if (pages !== undefined) {
        if (!isRecord(pages)) {
          issues.push({
            path: "dashboard.pages",
            message: "dashboard.pages must be an object",
          })
        } else {
          const entry = str(pages.entry)
          if (!entry || !FILE_NAME_PATTERN.test(entry)) {
            issues.push({
              path: "dashboard.pages.entry",
              message:
                "dashboard.pages.entry must be a files[] file name (lowercase letters, digits, dot, hyphen, underscore)",
            })
          } else {
            const fileNames = new Set(
              (Array.isArray(files) ? files : [])
                .map((file) => str(file?.name))
                .filter((name): name is string => Boolean(name)),
            )
            if (!fileNames.has(entry)) {
              issues.push({
                path: "dashboard.pages.entry",
                message:
                  "dashboard.pages.entry must be a declared files[] name",
              })
            }
          }
          const pub = pages.public
          if (pub !== undefined && typeof pub !== "boolean") {
            issues.push({
              path: "dashboard.pages.public",
              message: "dashboard.pages.public must be a boolean",
            })
          }
          if (
            pages.alwaysOn !== undefined &&
            typeof pages.alwaysOn !== "boolean"
          ) {
            issues.push({
              path: "dashboard.pages.alwaysOn",
              message: "dashboard.pages.alwaysOn must be a boolean",
            })
          }
          const startTimeout = pages.startTimeoutSeconds
          if (
            startTimeout !== undefined &&
            (typeof startTimeout !== "number" ||
              !Number.isInteger(startTimeout) ||
              startTimeout < PAGE_START_TIMEOUT_MIN_SECONDS ||
              startTimeout > PAGE_START_TIMEOUT_MAX_SECONDS)
          ) {
            issues.push({
              path: "dashboard.pages.startTimeoutSeconds",
              message: `dashboard.pages.startTimeoutSeconds must be an integer between ${PAGE_START_TIMEOUT_MIN_SECONDS} and ${PAGE_START_TIMEOUT_MAX_SECONDS}`,
            })
          }
          const publicRoutes = pages.publicRoutes
          if (publicRoutes !== undefined) {
            if (!Array.isArray(publicRoutes)) {
              issues.push({
                path: "dashboard.pages.publicRoutes",
                message: "dashboard.pages.publicRoutes must be a list of paths",
              })
            } else {
              if (publicRoutes.length > PUBLIC_ROUTES_MAX)
                issues.push({
                  path: "dashboard.pages.publicRoutes",
                  message: `dashboard.pages.publicRoutes is limited to ${PUBLIC_ROUTES_MAX} entries`,
                })
              if (pub !== true)
                issues.push({
                  path: "dashboard.pages.publicRoutes",
                  message:
                    "dashboard.pages.publicRoutes requires dashboard.pages.public: true",
                })
              const seenRoutes = new Set<string>()
              for (const [index, route] of publicRoutes.entries()) {
                if (!isPublicRoutePattern(route)) {
                  issues.push({
                    path: `dashboard.pages.publicRoutes[${index}]`,
                    message:
                      'each public route must be an exact path ("/api/info") or a trailing-/* prefix ("/share/*"), root-relative, no .. ? # or %',
                  })
                } else if (seenRoutes.has(route)) {
                  issues.push({
                    path: `dashboard.pages.publicRoutes[${index}]`,
                    message: `duplicate public route: ${route}`,
                  })
                } else {
                  seenRoutes.add(route)
                }
              }
            }
          }
          if (pages.uiRuntime !== undefined) {
            const min =
              isRecord(input.compatibility) && input.compatibility.minApiVersion
            if (
              [
                ...(Array.isArray(files) ? files : []),
                ...(Array.isArray(tools) ? tools : []),
              ].some(
                (item) =>
                  isRecord(item) &&
                  typeof item.name === "string" &&
                  (item.name === "ui.html" || item.name.startsWith("react-")),
              )
            )
              issues.push({
                path: "files",
                message:
                  "React reserves ui.html and names beginning with react-",
              })
            if (pages.uiRuntime !== "react-v1" || !pages.ui || !pages.entry)
              issues.push({
                path: "dashboard.pages.uiRuntime",
                message:
                  "Expected react-v1 with a declared server entry and HTML ui",
              })
            if (typeof min !== "string" || compareApiVersion(min, "1.5.0") < 0)
              issues.push({
                path: "compatibility.minApiVersion",
                message: "React UI requires plugin API 1.5.0 or later",
              })
          }
          if (pages.ui !== undefined) {
            const ui = str(pages.ui)
            if (!ui || !isValidFileSource(ui) || !ui.endsWith(".html")) {
              issues.push({
                path: "dashboard.pages.ui",
                message:
                  "dashboard.pages.ui must be a files[] source path ending in .html (repo-relative, no ..)",
              })
            } else {
              const fileSources = new Set(
                (Array.isArray(files) ? files : [])
                  .map((file) => str(file?.source))
                  .filter((source): source is string => Boolean(source)),
              )
              if (!fileSources.has(ui)) {
                issues.push({
                  path: "dashboard.pages.ui",
                  message:
                    "dashboard.pages.ui must be a declared files[] source",
                })
              }
            }
          }
        }
      }

      // A helper for plugin-server-relative paths (app tab path, page tab
      // dataUrl): root-relative, no traversal, capped length.
      const tabs = dashboard.tabs ?? []
      const appTabs = new Set<string>()
      if (!Array.isArray(tabs) || tabs.length > 8) {
        issues.push({
          path: "dashboard.tabs",
          message: "tabs must be a list (max 8)",
        })
      } else {
        const seen = new Set<string>()
        const pagesDeclared = isRecord(pages) && typeof pages.entry === "string"
        for (const [index, tab] of tabs.entries()) {
          const path = `dashboard.tabs[${index}]`
          const tabId = str(tab?.id)
          if (!tabId || !SLUG_PATTERN.test(tabId)) {
            issues.push({ path, message: "tab.id must be a slug" })
          } else if (seen.has(tabId)) {
            issues.push({ path, message: "tab.id must be unique" })
          } else {
            seen.add(tabId)
          }
          const tabTitle = str(tab?.title)
          if (!tabTitle || tabTitle.length > 48) {
            issues.push({ path, message: "tab.title is required (max 48)" })
          }
          const tabIcon = tab?.icon
          if (tabIcon !== undefined) {
            if (
              typeof tabIcon !== "string" ||
              !tabIcon.trim() ||
              tabIcon.length > TAB_ICON_MAX_LENGTH
            ) {
              issues.push({
                path: `${path}.icon`,
                message: `tab.icon must be a non-empty string (max ${TAB_ICON_MAX_LENGTH})`,
              })
            } else if (
              hasControlChar(tabIcon) ||
              tabIcon.includes("<") ||
              tabIcon.includes(">") ||
              tabIcon.includes("://")
            ) {
              issues.push({
                path: `${path}.icon`,
                message:
                  "tab.icon must be an emoji or an icon name (no URLs or markup)",
              })
            }
          }
          const kind = str(tab?.kind)
          if (kind !== "page" && kind !== "iframe" && kind !== "app") {
            issues.push({
              path,
              message: "tab.kind must be page, iframe, or app",
            })
          } else if (kind === "iframe") {
            if (!/^https?:\/\//.test(str(tab?.url) ?? "")) {
              issues.push({ path, message: "iframe tab needs an http(s) url" })
            }
            if (tab?.extensions !== undefined) {
              issues.push({
                path: `${path}.extensions`,
                message: "extensions is only valid on app tabs",
              })
            }
          } else if (kind === "app") {
            if (tabId) appTabs.add(tabId)
            if (!pagesDeclared) {
              issues.push({
                path,
                message: "app tab needs dashboard.pages.entry declared",
              })
            }
            const appPath = tab?.path
            if (
              appPath !== undefined &&
              (typeof appPath !== "string" || !pluginPathOk(appPath))
            ) {
              issues.push({
                path: `${path}.path`,
                message:
                  "app tab path must be a plugin-server-relative path starting with /",
              })
            }
            const tabExtensions = tab?.extensions
            if (tabExtensions !== undefined) {
              if (
                !Array.isArray(tabExtensions) ||
                tabExtensions.length === 0 ||
                tabExtensions.length > TAB_EXTENSIONS_MAX ||
                new Set(tabExtensions).size !== tabExtensions.length ||
                !tabExtensions.every(
                  (ext) =>
                    typeof ext === "string" && APP_EXTENSION_PATTERN.test(ext),
                )
              ) {
                issues.push({
                  path: `${path}.extensions`,
                  message: `Use 1-${TAB_EXTENSIONS_MAX} distinct lowercase extensions, formats, or MIME types (e.g. .pdf, url, url:https, base64, image/*)`,
                })
              }
            }
          } else {
            if (tab?.extensions !== undefined) {
              issues.push({
                path: `${path}.extensions`,
                message: "extensions is only valid on app tabs",
              })
            }
            const cards = tab.cards ?? []
            if (
              !Array.isArray(cards) ||
              cards.length === 0 ||
              cards.length > 64
            ) {
              issues.push({ path, message: "page tab needs 1-64 cards" })
            } else {
              for (const [cardIndex, card] of cards.entries()) {
                validateCard(card, `${path}.cards[${cardIndex}]`, issues)
              }
            }
            const dataUrl = tab?.dataUrl
            if (
              dataUrl !== undefined &&
              (typeof dataUrl !== "string" || !pluginPathOk(dataUrl))
            ) {
              issues.push({
                path: `${path}.dataUrl`,
                message:
                  "page tab dataUrl must be a plugin-server-relative path starting with /",
              })
            }
            // The dashboard polls the plugin's own page server for dataUrl:
            // without one the tab can only ever show an error.
            if (dataUrl !== undefined && !pagesDeclared) {
              issues.push({
                path: `${path}.dataUrl`,
                message:
                  "page tab dataUrl needs dashboard.pages.entry declared",
              })
            }
            const poll = tab?.pollSeconds
            if (poll !== undefined) {
              if (
                typeof poll !== "number" ||
                !Number.isInteger(poll) ||
                poll < 5 ||
                poll > 3600
              ) {
                issues.push({
                  path: `${path}.pollSeconds`,
                  message: "page tab pollSeconds must be an integer (5-3600)",
                })
              } else if (typeof dataUrl !== "string") {
                issues.push({
                  path: `${path}.pollSeconds`,
                  message: "pollSeconds needs a dataUrl",
                })
              }
            }
            if (tab?.url !== undefined || tab?.path !== undefined) {
              issues.push({
                path,
                message: "page tab takes cards, not url/path",
              })
            }
          }
        }
      }

      if (dashboard.tours !== undefined && !tourRefs(dashboard.tours, files)) issues.push({path:'dashboard.tours',message:'Expected up to 12 unique tours with id, title and a non-executable files[].source'})
      if (dashboard.tourTargets !== undefined && !validTourTargets(dashboard.tourTargets, [...appTabs])) {
        issues.push({
          path: "dashboard.tourTargets",
          message: "Expected up to 64 unique data-ob-tour names on declared app tabs, with purpose, behavior, action, risk and no missing or circular prerequisites",
        })
      }

      // Dynamic @mention sections: each one needs the page server (that is
      // where the entry list function runs) and a fresh non-reserved slug.
      const mentions = dashboard.mentions ?? []
      if (!Array.isArray(mentions) || mentions.length > 4) {
        issues.push({
          path: "dashboard.mentions",
          message: "mentions must be a list (max 4)",
        })
      } else if (
        mentions.length > 0 &&
        !(isRecord(pages) && typeof pages.entry === "string")
      ) {
        issues.push({
          path: "dashboard.mentions",
          message: "mentions need dashboard.pages.entry declared",
        })
      } else {
        const seenSections = new Set<string>()
        for (const [index, mention] of mentions.entries()) {
          const path = `dashboard.mentions[${index}]`
          const section = str(mention?.section)
          if (!section || !SLUG_PATTERN.test(section)) {
            issues.push({
              path: `${path}.section`,
              message: "mention.section must be a slug",
            })
          } else if (seenSections.has(section)) {
            issues.push({
              path: `${path}.section`,
              message: "mention.section must be unique",
            })
          } else if (RESERVED_MENTION_SECTIONS.has(section)) {
            issues.push({
              path: `${path}.section`,
              message: `mention.section "${section}" is reserved by the platform`,
            })
          } else {
            seenSections.add(section)
          }
          const label = mention?.label
          if (label !== undefined) {
            if (
              typeof label !== "string" ||
              !label.trim() ||
              label.length > 32
            ) {
              issues.push({
                path: `${path}.label`,
                message: "mention.label must be a non-empty string (max 32)",
              })
            } else if (
              hasControlChar(label) ||
              label.includes("<") ||
              label.includes(">")
            ) {
              issues.push({
                path: `${path}.label`,
                message: "mention.label must be plain text (no markup)",
              })
            }
          }
          const mentionPath = mention?.path
          if (
            mentionPath !== undefined &&
            (typeof mentionPath !== "string" || !pluginPathOk(mentionPath))
          ) {
            issues.push({
              path: `${path}.path`,
              message:
                "mention.path must be a plugin-server-relative path starting with /",
            })
          }
        }
      }

      // Action buttons: each opens one of the plugin's own app pages in a
      // split pane, so they need the page server and a tab that has one.
      const actions = dashboard.actions ?? []
      if (!Array.isArray(actions) || actions.length > 8) {
        issues.push({
          path: "dashboard.actions",
          message: "actions must be a list (max 8)",
        })
      } else if (
        actions.length > 0 &&
        !(isRecord(pages) && typeof pages.entry === "string")
      ) {
        issues.push({
          path: "dashboard.actions",
          message: "actions need dashboard.pages.entry declared",
        })
      } else {
        const seenActions = new Set<string>()
        for (const [index, action] of actions.entries()) {
          const path = `dashboard.actions[${index}]`
          const actionId = str(action?.id)
          if (!actionId || !SLUG_PATTERN.test(actionId)) {
            issues.push({ path, message: "action.id must be a slug" })
          } else if (seenActions.has(actionId)) {
            issues.push({ path, message: "action.id must be unique" })
          } else {
            seenActions.add(actionId)
          }
          const label = str(action?.label)
          if (!label || !label.trim() || label.length > 48) {
            issues.push({
              path: `${path}.label`,
              message: "action.label is required (max 48)",
            })
          } else if (
            hasControlChar(label) ||
            label.includes("<") ||
            label.includes(">")
          ) {
            issues.push({
              path: `${path}.label`,
              message: "action.label must be plain text (no markup)",
            })
          }
          const icon = action?.icon
          if (
            icon !== undefined &&
            (typeof icon !== "string" ||
              !icon.trim() ||
              icon.length > TAB_ICON_MAX_LENGTH ||
              hasControlChar(icon) ||
              icon.includes("<") ||
              icon.includes(">") ||
              icon.includes("://"))
          ) {
            issues.push({
              path: `${path}.icon`,
              message: `action.icon must be an emoji or an icon name (no URLs or markup, max ${TAB_ICON_MAX_LENGTH})`,
            })
          }
          const target = str(action?.tab)
          if (!target) {
            issues.push({
              path: `${path}.tab`,
              message: "action.tab is the id of this plugin's app tab",
            })
          } else if (Array.isArray(tabs) && !appTabs.has(target)) {
            issues.push({
              path: `${path}.tab`,
              message: `action.tab must name one of this plugin's app tabs: ${target}`,
            })
          }
          const actionPath = action?.path
          if (
            actionPath !== undefined &&
            (typeof actionPath !== "string" || !pluginPathOk(actionPath))
          ) {
            issues.push({
              path: `${path}.path`,
              message:
                "action.path must be a plugin-server-relative path starting with /",
            })
          }
          const context = action?.context
          if (context !== undefined && !Array.isArray(context)) {
            issues.push({
              path: `${path}.context`,
              message: "action.context must be a list",
            })
          } else if (Array.isArray(context)) {
            const seenContext = new Set<string>()
            for (const [which, item] of context.entries()) {
              if (
                typeof item !== "string" ||
                !(PLUGIN_ACTION_CONTEXTS as readonly string[]).includes(item)
              ) {
                issues.push({
                  path: `${path}.context[${which}]`,
                  message: `action.context entries are one of ${PLUGIN_ACTION_CONTEXTS.join(", ")}`,
                })
              } else if (seenContext.has(item)) {
                issues.push({
                  path: `${path}.context[${which}]`,
                  message: `duplicate context: ${item}`,
                })
              } else {
                seenContext.add(item)
              }
            }
          }
          if (action?.threadImages !== undefined && (typeof action.threadImages !== "boolean" ||
            (action.threadImages && !(Array.isArray(context) && context.includes("thread")))))
            issues.push({path: `${path}.threadImages`, message: "threadImages must be a boolean and requires thread context when enabled"})
          if (action?.badge !== undefined && typeof action.badge !== "boolean")
            issues.push({
              path: `${path}.badge`,
              message: "action.badge must be a boolean",
            })
          if (action?.agentRequests !== undefined && (typeof action.agentRequests !== "boolean" || (action.agentRequests && !(Array.isArray(context) && context.includes("thread")))))
            issues.push({path:`${path}.agentRequests`,message:"agentRequests must be boolean and requires thread context when enabled"})
          const width = action?.width
          if (
            width !== undefined &&
            (typeof width !== "number" ||
              !Number.isFinite(width) ||
              width < PLUGIN_ACTION_WIDTH_MIN ||
              width > PLUGIN_ACTION_WIDTH_MAX)
          ) {
            issues.push({
              path: `${path}.width`,
              message: `action.width is the pane's share of the window, between ${PLUGIN_ACTION_WIDTH_MIN} and ${PLUGIN_ACTION_WIDTH_MAX}`,
            })
          }
        }
      }

      // Only a validated Worker provider can own a database without pages.
      const database = dashboard.database
      if (database !== undefined) {
        validatePluginDatabase(database, "dashboard.database", issues)
        if (
          !authoringWorker &&
          !(isRecord(pages) && typeof pages.entry === "string") &&
          isRecord(database) &&
          Array.isArray(database.tables) &&
          database.tables.length > 0 &&
          database.tables.length <= PLUGIN_DB_TABLES_MAX
        ) {
          issues.push({
            path: "dashboard.database",
            message: "dashboard.database needs dashboard.pages.entry declared",
          })
        }
      }
    }
  }

  if (input.textbox !== undefined) validateTextbox(input.textbox, issues)
  if (isRecord(input.dashboard) && input.dashboard.languages !== undefined) {
    const min = isRecord(input.compatibility) ? input.compatibility.minApiVersion : undefined
    if (typeof min !== "string" || compareApiVersion(min, "1.10.0") < 0)
      issues.push({ path: "compatibility.minApiVersion", message: "Dashboard languages require plugin API 1.10.0 or later" })
    issues.push(...validateDashboardLanguages(input.dashboard.languages))
  }
  if (isRecord(input.dashboard) && input.dashboard.appearance !== undefined) {
    const min = isRecord(input.compatibility) && input.compatibility.minApiVersion
    if (typeof min !== "string" || compareApiVersion(min, "1.6.0") < 0)
      issues.push({ path: "compatibility.minApiVersion", message: "Appearance presets require plugin API 1.6.0 or later" })
    issues.push(...validateAppearance(input.dashboard.appearance, input.dashboard.themes))
  }
  const minApiVersion =
    isRecord(input.compatibility) &&
    typeof input.compatibility.minApiVersion === "string"
      ? input.compatibility.minApiVersion
      : undefined
  validateShell(
    isRecord(input.dashboard) ? input.dashboard : {},
    issues,
    input.textbox,
    modals,
    configs,
    dashboardActions,
    minApiVersion,
  )

  if (input.opencode !== undefined) {
    const opencode = input.opencode
    if (!isRecord(opencode)) {
      issues.push({ path: "opencode", message: "opencode must be an object" })
    } else {
      if (opencode.plugin !== undefined) {
        const plugins = strArray(opencode.plugin, 16)
        if (!plugins || plugins.some((item) => !/^[\w@/.-]+$/.test(item))) {
          issues.push({
            path: "opencode.plugin",
            message: "plugin must be a list of npm package specs",
          })
        }
      }
      if (opencode.mcp !== undefined && !isRecord(opencode.mcp)) {
        issues.push({ path: "opencode.mcp", message: "mcp must be an object" })
      } else if (
        isRecord(opencode.mcp) &&
        Object.keys(opencode.mcp).length > 16
      ) {
        issues.push({ path: "opencode.mcp", message: "too many mcp servers" })
      }
      if (opencode.agents !== undefined) {
        if (!isRecord(opencode.agents)) {
          issues.push({
            path: "opencode.agents",
            message: "agents must be an object",
          })
        } else {
          const names = Object.keys(opencode.agents)
          if (names.length > 8) {
            issues.push({
              path: "opencode.agents",
              message: "too many agents (max 8)",
            })
          }
          for (const agentName of names) {
            const path = `opencode.agents.${agentName}`
            if (!AGENT_NAME_PATTERN.test(agentName)) {
              issues.push({
                path,
                message:
                  "agent name must be 1-32 lowercase letters, digits, or hyphens",
              })
            } else if (RESERVED_AGENT_NAMES.has(agentName)) {
              issues.push({
                path,
                message: `agent name ${agentName} is reserved; use opencode.agentTools to adjust built-in agents`,
              })
            }
            const def = opencode.agents[agentName]
            if (!isRecord(def)) {
              issues.push({
                path,
                message: "agent definition must be an object",
              })
            } else if (JSON.stringify(def).length > 8 * 1024) {
              issues.push({ path, message: "agent definition is too large" })
            }
          }
        }
      }
      if (opencode.agentTools !== undefined) {
        if (!isRecord(opencode.agentTools)) {
          issues.push({
            path: "opencode.agentTools",
            message: "agentTools must be an object",
          })
        } else {
          const names = Object.keys(opencode.agentTools)
          if (names.length > 8) {
            issues.push({
              path: "opencode.agentTools",
              message: "too many agents (max 8)",
            })
          }
          for (const agentName of names) {
            const path = `opencode.agentTools.${agentName}`
            if (!AGENT_NAME_PATTERN.test(agentName)) {
              issues.push({
                path,
                message:
                  "agent name must be 1-32 lowercase letters, digits, or hyphens",
              })
            }
            const globs = opencode.agentTools[agentName]
            if (!isRecord(globs)) {
              issues.push({
                path,
                message:
                  "agentTools entry must be an object of glob -> boolean",
              })
              continue
            }
            const globKeys = Object.keys(globs)
            if (globKeys.length > 16) {
              issues.push({
                path,
                message: "too many tool globs (max 16 per agent)",
              })
            }
            for (const glob of globKeys) {
              if (!TOOL_GLOB_PATTERN.test(glob)) {
                issues.push({
                  path,
                  message:
                    "tool glob must be 1-64 letters, digits, underscore, hyphen, or *",
                })
              }
              if (typeof globs[glob] !== "boolean") {
                issues.push({
                  path,
                  message: "tool glob value must be a boolean",
                })
              }
            }
          }
        }
      }
      if (opencode.agentsMd !== undefined) {
        const text = opencode.agentsMd
        if (
          typeof text !== "string" ||
          !text.trim() ||
          text.length > MAX_AGENTS_MD
        ) {
          issues.push({
            path: "opencode.agentsMd",
            message: `agentsMd must be a non-empty string (max ${MAX_AGENTS_MD})`,
          })
        }
      }
    }
  }

  if (input.providers !== undefined && !validPluginProviders(input.providers))
    issues.push({ path: "providers", message: `Use unique provider IDs. HTTP requires public HTTPS baseUrl, api-key or none auth and no runtime. Services (${Object.keys(services).join(", ")}) require openai-compatible, no entry or discovery and 1–128 static models with id and optional name; only embedding requires dimension (integer 1–65536). Chat (${chatProtocols.join(", ")}) requires models or single-segment discovery. Adapters require a .ts entry and static models without discovery. ACP/CLI require a lowercase runtime slug, none auth and static text-only models without baseUrl, entry or discovery.` })
  else if (input.providers) {
    for (const [i, provider] of input.providers.entries()) {
      if (provider.protocol !== "adapter") continue
      const file = Array.isArray(files) && files.find(f => f?.name === provider.entry)
      if (!file || file.exec !== false || file.vendored !== undefined)
        issues.push({ path: `providers[${i}].entry`, message: "Adapter entry must match a non-vendored files[].name with exec: false" })
    }
  }
  if (issues.length > 0 || !id || !name || !version || !description) {
    return { ok: false, issues }
  }
  if (!author || !repo || !category) {
    return { ok: false, issues }
  }
  if (authoringWorker) {
    const worker = validateWorker(input, issues)
    if (!worker) return { ok: false, issues }
    // Preserve the closed Worker shape on a second validation. Page and
    // desktop defaults are not part of a Worker deployment.
    return { ok: true, manifest: {
      id, name, version, description, author, repo, category, tags: tags ?? [],
      compatibility: input.compatibility as PluginManifest["compatibility"],
      files: files as PluginFile[], worker,
      ...(input.dashboard ? { dashboard: input.dashboard as PluginManifest["dashboard"] } : {}),
    } }
  }
  const manifest: PluginManifest = {
    ...(input.services ? { services: input.services as PluginServices } : {}),
    ...(input.chat !== undefined && { chat: input.chat as PluginManifest["chat"] }),
    ...(input.providers ? { providers: input.providers as PluginProvider[] } : {}),
    id,
    name,
    version,
    description,
    author,
    repo,
    category,
    tags: tags ?? [],
    ...(input.dependencies !== undefined && {
      dependencies: input.dependencies as Record<string, string>,
    }),
    ...(input.optionalDependencies !== undefined && {
      optionalDependencies: input.optionalDependencies as Record<
        string,
        string
      >,
    }),
    ...(input.compatibility !== undefined && {
      compatibility: input.compatibility as PluginManifest["compatibility"],
    }),
    pricing,
    permissions: {
      ...(Array.isArray(ai) && { ai }),
      ...(desktopShare === true ? { desktopShare } : {}),
      ...(isProjectPermissionList(projects) ? { projects } : {}),
      ...(providerAccounts ? { providerAccounts } : {}),
      vaultRead: vaultRead ?? [],
      vaultCreate: vaultCreate ?? [],
      desktopTools: isRecord(permissions) && permissions.desktopTools === true,
      ...(messages && { messages }),
      opencode: isRecord(permissions) && permissions.opencode === true,
      notifications:
        isRecord(permissions) && permissions.notifications === true,
      presence: isRecord(permissions) && permissions.presence === true,
      voice,
      ...(dashboardActions ? { dashboardActions } : {}),
      ...(uiControl ? { uiControl } : {}),
      modals,
    },
    skills: skills as PluginSkill[],
    personas: normalizedPersonas,
    cron: cron as PluginCron[],
    tools: tools as PluginTool[],
    files: files as PluginFile[],
    configs: configs as PluginConfig[],
    ...(input.configuration !== undefined && { configuration: input.configuration as PluginConfiguration }),
    setup: isRecord(input.setup)
      ? {
          commands: setupCommands,
          uninstall: setupUninstall,
        }
      : undefined,
    hooks: hooks as PluginHook[],
    dashboard: isRecord(input.dashboard)
      ? {
          pages: isRecord(input.dashboard.pages)
            ? (input.dashboard.pages as PluginDashboardPages)
            : undefined,
          tabs: (input.dashboard.tabs ?? []) as PluginTab[],
          ...(input.dashboard.tours ? {tours: input.dashboard.tours as TourRef[]} : {}),
          ...(input.dashboard.tourTargets ? { tourTargets: input.dashboard.tourTargets as PluginTourTarget[] } : {}),
          mentions: (input.dashboard.mentions ?? []) as PluginMentionSection[],
          actions: (input.dashboard.actions ?? []) as PluginAction[],
          ...(dashboard.nativeCommands !== undefined ? { nativeCommands: dashboard.nativeCommands as NativeCommand[] } : {}),
          commands: input.dashboard.commands as ShellCommand[] | undefined,
          modals: input.dashboard.modals as PluginModal[] | undefined,
          floating: input.dashboard.floating as PluginFloating[] | undefined,
          fileHandlers: input.dashboard.fileHandlers as FileHandler[] | undefined,
          resources: input.dashboard.resources as ("pickFile" | "pickFolder" | "share")[] | undefined,
          contributions: input.dashboard.contributions as ShellContribution[] | undefined,
          ...(input.dashboard.appearance ? { appearance: input.dashboard.appearance as PluginAppearance } : {}),
          ...(input.dashboard.languages ? { languages: input.dashboard.languages as DashboardLanguage[] } : {}),
          themes: input.dashboard.themes as ShellTheme[] | undefined,
          database: isRecord(input.dashboard.database)
            ? (input.dashboard.database as PluginDatabase)
            : undefined,
        }
      : undefined,
    textbox: (input.textbox ?? undefined) as PluginTextbox | undefined,
    opencode: (input.opencode ?? undefined) as
      | PluginManifest["opencode"]
      | undefined,
  }
  const problem = configurationError(manifest)
  if (problem) return { ok: false, issues: [{path:"configuration", message:problem}] }
  return { ok: true, manifest }
}

export function parsePluginManifest(raw: string, purpose: ManifestPurpose = "install"): ManifestValidation {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          path: "",
          message: `invalid JSON: ${error instanceof Error ? error.message : "parse failed"}`,
        },
      ],
    }
  }
  return validateManifest(parsed, purpose)
}

export function manifestIssuesText(issues: ManifestIssue[]): string {
  return issues
    .map((issue) => `${issue.path || "manifest"}: ${issue.message}`)
    .join("\n")
}

export function renderTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{([a-zA-Z]+)\}/g, (match, key: string) => {
    const value = values[key]
    return value === undefined ? match : value
  })
}

export function resolveCardData(
  card: PluginCard,
  data: Record<string, unknown>,
): PluginCard {
  const resolved: PluginCard = { ...card }
  for (const field of ["text", "label", "value", "hint", "url"] as const) {
    const value = resolved[field]
    if (typeof value === "string" && value.startsWith("$.")) {
      const picked = pickPath(data, value.slice(2))
      if (picked !== undefined) {
        ;(resolved as Record<string, unknown>)[field] = String(picked)
      }
    }
  }
  if (typeof resolved.rows === "string" && resolved.rows.startsWith("$.")) {
    const picked = pickPath(data, resolved.rows.slice(2))
    resolved.rows = Array.isArray(picked)
      ? picked.map((row) =>
          Array.isArray(row) ? row.map((cell) => String(cell)) : [String(row)],
        )
      : []
  }
  if (typeof resolved.items === "string" && resolved.items.startsWith("$.")) {
    const picked = pickPath(data, resolved.items.slice(2))
    resolved.items = Array.isArray(picked)
      ? picked.map((item) => String(item))
      : []
  }
  return resolved
}

function pickPath(data: Record<string, unknown>, path: string): unknown {
  let current: unknown = data
  for (const segment of path.split(".")) {
    if (!isRecord(current)) return undefined
    current = current[segment]
  }
  return current
}
