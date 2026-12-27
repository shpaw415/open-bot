import Button from "@shpaw415/mui-lite/Button"
import {
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import {
  APP_EXTENSION_PATTERN,
  extractFilepathRefs,
  FILE_NOT_FOUND_MESSAGE,
  FILEPATH_PREFIX,
  isFilepathRef,
  stripFilepathPrefix,
} from "../../../packages/plugin-kit/src/manifest"
import {
  EXTENSION_PATTERN,
  type PluginModalSize,
} from "../../../packages/plugin-kit/src/shell"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { usePaneNav } from "./back-nav"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { type DesktopPeer, sameDocument, soleReview } from "./desktop/peer"
import { overlayDepth } from "./dialog-a11y"
import { autoPopupAllowed } from "./PluginFloating"
import { usePluginEmbedsOptional } from "./plugin-embed-context"
import { French } from "./plugin-handoff"
import {
  pluginPanelUrl,
  pluginPathShape,
  stripReservedEmbedPathParams,
  validateLaunchParams,
} from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"
import {
  type InstalledPluginInfo,
  type InstalledResponse,
  usePluginsOptional,
} from "./plugin-ui"
import { WindowContext } from "./plugin-window"

export type AppCatalogEntry = {
  pluginId: string
  pluginName: string
  tabId: string
  app: string
  title: string
  icon?: string
  description?: string
  path: string
  extensions: string[]
  preferred?: boolean
}

export const EMBED_SANDBOX = "allow-scripts allow-forms allow-popups"

// Common file-extension <-> exact MIME / format equivalences so an app
// declaring e.g. "image/*" or "application/pdf" matches ".png" or ".pdf"
// without making sibling extensions (like ".jpg" and ".png") match each other.
const EXT_ALIASES: Record<string, readonly string[]> = {
  ".pdf": ["application/pdf", "pdf"],
  ".json": ["application/json", "json"],
  ".md": ["text/markdown", "markdown"],
  ".txt": ["text/plain", "text"],
  ".csv": ["text/csv", "csv"],
  ".tsv": ["text/tab-separated-values", "tsv"],
  ".html": ["text/html", "html"],
  ".htm": ["text/html", "html"],
  ".xml": ["application/xml", "text/xml", "xml"],
  ".yaml": ["application/yaml", "text/yaml", "yaml"],
  ".yml": ["application/yaml", "text/yaml", "yaml"],
  ".svg": ["image/svg+xml", "svg"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
  ".gif": ["image/gif"],
  ".bmp": ["image/bmp"],
  ".ico": ["image/x-icon"],
  ".avif": ["image/avif"],
  ".mp3": ["audio/mpeg"],
  ".wav": ["audio/wav"],
  ".ogg": ["audio/ogg"],
  ".flac": ["audio/flac"],
  ".m4a": ["audio/mp4"],
  ".mp4": ["video/mp4"],
  ".webm": ["video/webm"],
  ".mov": ["video/quicktime"],
  ".sql": ["application/sql", "sql"],
  ".diff": ["text/x-diff", "diff"],
  ".patch": ["text/x-diff", "diff", "patch"],
}

function extensionMimeMajors(ext: string): string[] {
  const majors: string[] = []
  for (const alias of EXT_ALIASES[ext] ?? []) {
    const slash = alias.indexOf("/")
    if (slash > 0) {
      const major = alias.slice(0, slash)
      if (!majors.includes(major)) majors.push(major)
    }
  }
  return majors
}

function addExtensionTokens(ext: string, tokens: Set<string>) {
  tokens.add(ext)
  for (const alias of EXT_ALIASES[ext] ?? []) tokens.add(alias)
  for (const major of extensionMimeMajors(ext)) tokens.add(`${major}/*`)
}

// Map non-MIME format aliases (e.g. "markdown", "csv", "json", "svg") back to
// their MIME major type(s) so wildcard MIME queries like "text/*" or "image/*"
// match apps declaring bare format tokens.
const FORMAT_MIME_MAJORS = new Map<string, string[]>()
for (const [ext, aliases] of Object.entries(EXT_ALIASES)) {
  const majors = extensionMimeMajors(ext)
  if (!majors.length) continue
  for (const alias of aliases) {
    if (alias.includes("/")) continue
    const list = FORMAT_MIME_MAJORS.get(alias) ?? []
    for (const major of majors) {
      if (!list.includes(major)) list.push(major)
    }
    FORMAT_MIME_MAJORS.set(alias, list)
  }
}

const FORMAT_TOKEN_RE = /^[a-z][a-z0-9-]{0,31}(?::([a-z][a-z0-9+.-]{0,31}))?$/
const FORMAT_PREFIXES = new Set(["url", "base64"])
const OPAQUE_URI_SCHEMES = new Set([
  "mailto",
  "tel",
  "magnet",
  "about",
  "urn",
  "sms",
  "geo",
  "sip",
])
const MIME_RE = /^([a-z][a-z0-9.+-]{0,31})\/(\*|[a-z0-9][a-z0-9.+-]{0,63})$/
const DATA_URI_RE =
  /^data:([a-z][a-z0-9.+-]*\/[a-z0-9.+-]+)?((?:;[^,]*)?),/i
const HIER_URI_RE = /^([a-z][a-z0-9+.-]{1,31}):\/\//i
const OPAQUE_URI_RE = /^([a-z][a-z0-9+.-]{1,31}):([^\s])/i

export type ExtensionQuery = {
  /** Primary normalized label for display (e.g. ".pdf", "url:https", "base64", "image/*"). */
  label: string
  /** Exact tokens that satisfy this query. */
  tokens: Set<string>
  /** MIME major types when matching a wildcard query like "image/*". */
  mimePrefixes: Set<string>
  /** Format prefixes when matching a broad format query like "url" or "base64". */
  schemePrefixes: Set<string>
  /** Dot extension for looking up user `file:.ext` defaults, when applicable. */
  fileDefaultExt: string | null
}

function addMimeAliases(
  mime: string,
  tokens: Set<string>,
  mimePrefixes: Set<string>,
) {
  const match = mime.match(MIME_RE)
  if (!match) return
  const type = match[1]!
  const subtype = match[2]!
  if (subtype === "*") {
    tokens.add(`${type}/*`)
    mimePrefixes.add(type)
    return
  }
  tokens.add(`${type}/${subtype}`)
  tokens.add(`${type}/*`)
  for (const [ext, aliases] of Object.entries(EXT_ALIASES)) {
    if (aliases.includes(`${type}/${subtype}`)) addExtensionTokens(ext, tokens)
  }
}

export async function verifyFilepathRefs(
  refs: readonly string[],
  signal?: AbortSignal,
  desktop?: { handle: string; pluginId: string },
): Promise<
  | { ok: true }
  | { ok: false; code: "file_not_found" | "unavailable"; message: string }
> {
  try {
    const res = await api<{ ok?: boolean; exists?: boolean }>(
      "/api/workspace/files/exists",
      {
        method: "POST",
        signal,
        headers: desktop ? {
          "x-open-bot-desktop-handle": desktop.handle,
          "x-open-bot-plugin-id": desktop.pluginId,
        } : undefined,
        body: JSON.stringify({ paths: refs }),
      },
    )
    if (res?.exists === true) return { ok: true }
    return {
      ok: false,
      code: "file_not_found",
      message: FILE_NOT_FOUND_MESSAGE,
    }
  } catch (err) {
    if (
      err instanceof ApiHttpError &&
      (err.status === 404 || err.body?.code === "file_not_found")
    ) {
      return {
        ok: false,
        code: "file_not_found",
        message: FILE_NOT_FOUND_MESSAGE,
      }
    }
    return {
      ok: false,
      code: "unavailable",
      message: "Could not verify file",
    }
  }
}

/**
 * Parse a file extension, file path (optionally `filepath:<abs-path>`), URL/URI,
 * data URI, MIME type, or format token (e.g. ".pdf", "filepath:/a/doc.PDF",
 * "https://example.com", "url:mailto", "base64", "data:image/png;base64,...",
 * "image/*", "jwt") into a match query.
 */
export function parseExtensionQuery(raw: string): ExtensionQuery | null {
  let trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) return null
  const tokens = new Set<string>()
  const mimePrefixes = new Set<string>()
  const schemePrefixes = new Set<string>()

  // 0. Explicit filepath:<absolute-filepath> intent prefix -> parse as file path
  let explicitFilepath = false
  if (trimmed.startsWith(FILEPATH_PREFIX)) {
    const target = trimmed.slice(FILEPATH_PREFIX.length)
    if (!target.startsWith("/")) return null
    trimmed = target
    explicitFilepath = true
  }

  // 1. data: URI (e.g. "data:image/png;base64,iVBOR...")
  const dataMatch = !explicitFilepath ? trimmed.match(DATA_URI_RE) : null
  if (dataMatch) {
    tokens.add("data-url")
    const mime = dataMatch[1]?.toLowerCase() ?? ""
    const meta = (dataMatch[2] ?? "").toLowerCase()
    const isBase64 = meta.split(";").some((part) => part.trim() === "base64")
    if (isBase64) tokens.add("base64")
    if (mime) {
      addMimeAliases(mime, tokens, mimePrefixes)
      const major = mime.split("/")[0]
      if (isBase64 && major) tokens.add(`base64:${major}`)
    }
    return {
      label: isBase64 ? "base64" : "data-url",
      tokens,
      mimePrefixes,
      schemePrefixes,
      fileDefaultExt: null,
    }
  }

  const lower = trimmed.toLowerCase()

  // 2. Hierarchical URL (e.g. "https://example.com/page", "ws://...", "file:///...")
  const hierMatch = !explicitFilepath ? trimmed.match(HIER_URI_RE) : null
  if (hierMatch) {
    const scheme = hierMatch[1]!.toLowerCase()
    tokens.add("url")
    tokens.add(`url:${scheme}`)
    return {
      label: `url:${scheme}`,
      tokens,
      mimePrefixes,
      schemePrefixes,
      fileDefaultExt: null,
    }
  }

  // 3. Known opaque URI schemes (e.g. "mailto:root", "about:blank", "magnet:?xt=...")
  const opaqueMatch = !explicitFilepath ? trimmed.match(OPAQUE_URI_RE) : null
  if (opaqueMatch) {
    const scheme = opaqueMatch[1]!.toLowerCase()
    if (OPAQUE_URI_SCHEMES.has(scheme)) {
      tokens.add("url")
      tokens.add(`url:${scheme}`)
      return {
        label: `url:${scheme}`,
        tokens,
        mimePrefixes,
        schemePrefixes,
        fileDefaultExt: null,
      }
    }
  }

  // 4. Explicit prefixed format token like "url:https" or "base64:image".
  //    Colon-containing filenames like "report:final.pdf" or "C:foo.csv" fall
  //    through to file-extension parsing unless the prefix is a format prefix.
  if (!explicitFilepath && lower.includes(":") && FORMAT_TOKEN_RE.test(lower)) {
    const colon = lower.indexOf(":")
    const prefix = lower.slice(0, colon)
    const sub = lower.slice(colon + 1)
    if (FORMAT_PREFIXES.has(prefix) || !sub.includes(".")) {
      tokens.add(lower)
      if (prefix) tokens.add(prefix)
      return {
        label: lower,
        tokens,
        mimePrefixes,
        schemePrefixes,
        fileDefaultExt: null,
      }
    }
  }

  // 5. MIME type ("image/png", "image/*", "application/pdf")
  if (!explicitFilepath && MIME_RE.test(lower)) {
    addMimeAliases(lower, tokens, mimePrefixes)
    return {
      label: lower,
      tokens,
      mimePrefixes,
      schemePrefixes,
      fileDefaultExt: null,
    }
  }

  // 6. Bare format token without dots, colons, or path separators
  //    ("url", "base64", "json", "pdf", "jwt")
  if (
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    !trimmed.includes(".") &&
    !trimmed.includes(":") &&
    FORMAT_TOKEN_RE.test(lower)
  ) {
    tokens.add(lower)
    if (lower === "url" || lower === "base64") {
      schemePrefixes.add(lower)
    }
    const dotExt = `.${lower}`
    let fileDefaultExt: string | null = null
    if (EXTENSION_PATTERN.test(dotExt)) {
      fileDefaultExt = dotExt
      addExtensionTokens(dotExt, tokens)
    }
    for (const [ext, aliases] of Object.entries(EXT_ALIASES)) {
      if (aliases.includes(lower)) {
        addExtensionTokens(ext, tokens)
      }
    }
    return {
      label: lower,
      tokens,
      mimePrefixes,
      schemePrefixes,
      fileDefaultExt,
    }
  }

  // 7. Dot extension (".pdf") or file path ("/home/agent/doc.pdf", "C:\docs\a.csv")
  let ext: string | null = null
  if (!trimmed.includes("/") && !trimmed.includes("\\")) {
    if (trimmed.startsWith(".")) {
      const tail =
        trimmed.indexOf(".", 1) !== -1
          ? trimmed.slice(trimmed.lastIndexOf(".")).toLowerCase()
          : lower
      if (EXTENSION_PATTERN.test(tail)) ext = tail
    } else {
      const dot = trimmed.lastIndexOf(".")
      if (dot > 0) {
        const candidate = trimmed.slice(dot).toLowerCase()
        if (EXTENSION_PATTERN.test(candidate)) ext = candidate
      }
    }
  } else {
    const parts = trimmed.split(/[\\/]/)
    const base = parts[parts.length - 1] ?? ""
    const dot = base.lastIndexOf(".")
    if (dot > 0) {
      const candidate = base.slice(dot).toLowerCase()
      if (EXTENSION_PATTERN.test(candidate)) ext = candidate
    }
  }
  if (!ext) return null
  addExtensionTokens(ext, tokens)
  return {
    label: ext,
    tokens,
    mimePrefixes,
    schemePrefixes,
    fileDefaultExt: ext,
  }
}

export function matchesExtensionQuery(
  declared: readonly string[],
  query: ExtensionQuery,
): boolean {
  for (const item of declared) {
    if (query.tokens.has(item)) return true
    if (query.mimePrefixes.size > 0) {
      if (item.includes("/")) {
        const major = item.split("/")[0]
        if (major && query.mimePrefixes.has(major)) return true
      } else if (item.startsWith(".")) {
        for (const major of extensionMimeMajors(item)) {
          if (query.mimePrefixes.has(major)) return true
        }
      } else {
        for (const major of FORMAT_MIME_MAJORS.get(item) ?? []) {
          if (query.mimePrefixes.has(major)) return true
        }
      }
    }
    if (query.schemePrefixes.size > 0 && item.includes(":")) {
      const prefix = item.split(":")[0]
      if (prefix && query.schemePrefixes.has(prefix)) return true
    }
    if (item.startsWith(".")) {
      for (const alias of EXT_ALIASES[item] ?? []) {
        if (query.tokens.has(alias)) return true
      }
    }
  }
  return false
}

/**
 * Normalize an extension, file path, URL, MIME type, or format token into its
 * primary canonical label (e.g. ".pdf", "url:https", "base64", "image/*").
 */
export function normalizeExtension(raw: string): string | null {
  return parseExtensionQuery(raw)?.label ?? null
}

/** Resolve which app tab id a manifest command targets, if any. */
function commandTabId(
  plugin: InstalledPluginInfo,
  commandId: string,
): string | null {
  const dashboard = plugin.manifest.dashboard
  const cmd = dashboard?.commands?.find((item) => item.id === commandId)
  if (!cmd) return null
  if ("tab" in cmd && typeof cmd.tab === "string" && cmd.tab) return cmd.tab
  if ("action" in cmd && typeof cmd.action === "string" && cmd.action) {
    const action = dashboard?.actions?.find((item) => item.id === cmd.action)
    if (action?.tab) return action.tab
  }
  return null
}

/**
 * Combined lowercase extensions an app tab declares it can manage:
 * explicit `dashboard.tabs[].extensions` plus any `dashboard.fileHandlers`
 * whose command opens this tab.
 */
export function tabExtensions(
  plugin: InstalledPluginInfo,
  tabId: string,
): string[] {
  const dashboard = plugin.manifest.dashboard
  const tab = dashboard?.tabs?.find(
    (item) => item.id === tabId && item.kind === "app",
  )
  if (!tab) return []
  const seen = new Set<string>()
  const out: string[] = []
  const add = (ext: unknown, allowFormats: boolean) => {
    if (typeof ext !== "string") return
    const norm = ext.trim().toLowerCase()
    const ok = allowFormats
      ? APP_EXTENSION_PATTERN.test(norm)
      : EXTENSION_PATTERN.test(norm)
    if (!ok || seen.has(norm)) return
    seen.add(norm)
    out.push(norm)
  }
  for (const ext of tab.extensions ?? []) add(ext, true)
  for (const handler of dashboard?.fileHandlers ?? []) {
    if (commandTabId(plugin, handler.command) !== tabId) continue
    for (const ext of handler.extensions ?? []) add(ext, false)
  }
  return out
}

function preferredAppForExtension(
  plugins: InstalledPluginInfo[],
  fileDefaults: InstalledResponse["fileDefaults"],
  ext: string,
): string | null {
  const pref = fileDefaults?.find((item) => item.key === `file:${ext}`)?.name
  if (!pref || pref === "default") return null
  const colon = pref.indexOf(":")
  if (colon <= 0) return null
  const pluginId = pref.slice(0, colon)
  const targetId = pref.slice(colon + 1)
  const plugin = plugins.find((p) => p.enabled && p.pluginId === pluginId)
  if (!plugin) return null
  if (
    plugin.manifest.dashboard?.tabs?.some(
      (t) => t.kind === "app" && t.id === targetId,
    )
  ) {
    return `${pluginId}:${targetId}`
  }
  const tabId = commandTabId(plugin, targetId)
  return tabId ? `${pluginId}:${tabId}` : null
}

export function buildAppCatalog(
  plugins: InstalledPluginInfo[],
  fileDefaults?: InstalledResponse["fileDefaults"],
  filter?: { extension?: string; format?: string; pluginId?: string },
): AppCatalogEntry[] {
  const rawExt =
    filter?.extension !== undefined ? filter.extension : filter?.format
  const query = rawExt !== undefined ? parseExtensionQuery(rawExt) : null
  if (rawExt !== undefined && !query) return []
  const pluginFilter = filter?.pluginId?.trim() || ""
  const preferredApp = query?.fileDefaultExt
    ? preferredAppForExtension(plugins, fileDefaults, query.fileDefaultExt)
    : null
  const items: AppCatalogEntry[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    if (pluginFilter && plugin.pluginId !== pluginFilter) continue
    for (const tab of plugin.manifest.dashboard?.tabs ?? []) {
      if (tab.kind !== "app") continue
      const extensions = tabExtensions(plugin, tab.id)
      if (query && !matchesExtensionQuery(extensions, query)) continue
      const app = `${plugin.pluginId}:${tab.id}`
      items.push({
        pluginId: plugin.pluginId,
        pluginName: plugin.name || plugin.pluginId,
        tabId: tab.id,
        app,
        title: tab.title,
        ...(tab.icon ? { icon: tab.icon } : {}),
        ...(plugin.description ? { description: plugin.description } : {}),
        path: tab.path || "/",
        extensions,
        ...(preferredApp && preferredApp === app ? { preferred: true } : {}),
      })
    }
  }
  if (preferredApp) {
    items.sort((a, b) => Number(Boolean(b.preferred)) - Number(Boolean(a.preferred)))
  }
  return items
}

export function resolveAppTarget(
  catalog: AppCatalogEntry[],
  callerPluginId: string,
  options: {
    app?: string
    pluginId?: string
    tab?: string
    extension?: string
    format?: string
  },
): AppCatalogEntry | null {
  const rawExt = options.extension ?? options.format
  if (options.app) {
    return catalog.find((item) => item.app === options.app) ?? null
  }
  if (options.pluginId) {
    if (options.tab) {
      return (
        catalog.find(
          (item) =>
            item.pluginId === options.pluginId && item.tabId === options.tab,
        ) ?? null
      )
    }
    const matchingPlugin = catalog.filter(
      (item) => item.pluginId === options.pluginId,
    )
    if (!matchingPlugin.length) return null
    if (rawExt) {
      const query = parseExtensionQuery(rawExt)
      const byExt = query
        ? matchingPlugin.find((item) =>
            matchesExtensionQuery(item.extensions, query),
          )
        : null
      if (byExt) return byExt
    }
    return matchingPlugin[0] ?? null
  }
  if (options.tab) {
    return (
      catalog.find(
        (item) =>
          item.pluginId === callerPluginId && item.tabId === options.tab,
      ) ?? null
    )
  }
  if (rawExt) {
    const query = parseExtensionQuery(rawExt)
    if (!query) return null
    return (
      catalog.find((item) => matchesExtensionQuery(item.extensions, query)) ??
      null
    )
  }
  return null
}

type LiveAppFrame = {
  desktop?: () => DesktopPeer | undefined
  installId: string
  revision?: string
  account: string
  app: string
  pluginId: string
  tabId: string
  path: string
  split: boolean
  live: () => boolean
  deliver: (event: {
    from: string | null
    tabId: string
    path: string
    params: Record<string, unknown> | null
  }) => boolean
}

const liveAppFrames = new Set<LiveAppFrame>()
let activeChooserOwner: symbol | null = null

function findOpenSplitFrame(
  selfFrame: LiveAppFrame | null,
  account: string,
  app: string,
  requestedPath: string,
): LiveAppFrame | null {
  for (const candidate of liveAppFrames) {
    if (
      candidate !== selfFrame &&
      candidate.account === account &&
      candidate.app === app &&
      !candidate.desktop && candidate.split &&
      candidate.live() &&
      requestedPath === candidate.path
    ) {
      return candidate
    }
  }
  return null
}

// Snapshot concrete recipients at review time. If one vanishes or changes
// documents, the matching app name must not silently pick another instance.
type Candidate = AppCatalogEntry & {
  instance?: { frame: LiveAppFrame; handle: string; label: string }
  installId?: string
  revision?: string
}
function desktopCandidates(
  apps: AppCatalogEntry[], plugins: InstalledPluginInfo[], source: DesktopPeer,
  account: string, path: string | null, split: boolean,
): Candidate[] {
  const choices: Candidate[] = []
  for (const app of apps) {
    const install = plugins.find(p => p.enabled && p.pluginId === app.pluginId)
    if (!install?.frameRevision) continue
    const base = { ...app, installId: install.id, revision: install.frameRevision }
    if (split) for (const frame of liveAppFrames) {
      const owner = frame.desktop?.()
      const handle = owner?.handle()
      if (!owner || !handle || owner.windowId === source.windowId ||
        owner.bound || owner.dirty || frame.account !== account ||
        frame.installId !== install.id || frame.revision !== install.frameRevision ||
        frame.app !== app.app || frame.path !== (path ?? app.path) || !frame.live()) continue
      choices.push({ ...base, instance: { frame, handle, label: owner.label } })
    }
    choices.push(base)
  }
  return choices
}

const MODAL_OPEN_RATE_MAX = 5
const MODAL_OPEN_RATE_WINDOW_MS = 60_000
const MODAL_DISMISS_COOLDOWN_MS = 30_000
const modalOpenWindows = new Map<string, number[]>()

export function resetPluginModalRateLimitsForTest() {
  modalOpenWindows.clear()
}

function allowPluginModalOpen(installKey: string): boolean {
  const now = Date.now()
  const times = (modalOpenWindows.get(installKey) ?? []).filter(
    (t) => now - t < MODAL_OPEN_RATE_WINDOW_MS,
  )
  if (times.length >= MODAL_OPEN_RATE_MAX) {
    modalOpenWindows.set(installKey, times)
    return false
  }
  times.push(now)
  modalOpenWindows.set(installKey, times)
  return true
}

type OpenChooser = {
  handle?: string
  embed?: () => void
  id: string
  extension: string
  candidates: Candidate[]
  path: string | null
  params: Record<string, unknown> | null
  target: "split" | "current" | "modal"
  width: number | null
  modalSize?: PluginModalSize
  confirmModal?: boolean
  from: string
  fromPluginId: string
  expires: number
  source: Window
}

export function usePluginAppBridge(
  tab: PluginTab,
  identity: string,
  frameRef: RefObject<HTMLIFrameElement | null>,
  src: string,
  passive: boolean,
  visible: boolean,
  themeMode: "light" | "dark" | null,
  split = false,
  isSurface = false,
  readyFrameRef?: RefObject<Window | null>,
  desktop?: DesktopPeer,
  listOnly = false,
) {
  const owner = useRef(desktop)
  owner.current = desktop
  const isDesktop = !!desktop
  const store = usePluginsOptional()
  const host = useContext(WindowContext)
  const embeds = usePluginEmbedsOptional()
  const { active } = usePaneNav()
  const fr = useContext(French)
  const [chooser, setChooser] = useState<OpenChooser | null>(null)
  const currentChooser = useRef<OpenChooser | null>(null)
  const chooserOwner = useRef<symbol>(Symbol("chooser"))
  const selfFrameRef = useRef<LiveAppFrame | null>(null)

  const latest = useRef({
    tab,
    identity,
    store,
    host,
    embeds,
    active,
    passive,
    visible,
    themeMode,
    readyFrameRef,
    split,
    isSurface,
    listOnly,
  })
  latest.current = {
    tab,
    identity,
    store,
    host,
    embeds,
    active,
    passive,
    visible,
    themeMode,
    readyFrameRef,
    split,
    isSurface,
    listOnly,
  }

  useEffect(() => {
    if (!src || passive || isSurface || !identity || !tab.installId || !tab.pluginId) {
      return
    }
    const effectivePath = tab.path || "/"
    const entry: LiveAppFrame = {
      desktop: isDesktop ? () => owner.current : undefined,
      installId: tab.installId,
      revision: tab.frameRevision,
      account: identity,
      app: tab.key,
      pluginId: tab.pluginId,
      tabId: tab.tabId,
      path: effectivePath,
      split,
      live: () => {
        const el = frameRef.current
        return Boolean(
          el &&
            el.contentWindow &&
            (!latest.current.readyFrameRef || latest.current.readyFrameRef.current === el.contentWindow) &&
            !document.hidden &&
            !el.closest("[hidden]") &&
            (!owner.current || owner.current.shown()) && latest.current.visible,
        )
      },
      deliver(event) {
        const target = frameRef.current?.contentWindow
        if (!target || !entry.live()) return false
        // Live delivery bypasses the launch URL. Mark only the recipient,
        // before its app can checkpoint these launch arguments.
        if (owner.current && event.params)
          latest.current.host?.desktop?.markContextual?.()
        sendToFrame(target, {
          source: "open-bot-shell",
          type: "ob-app-open",
          event: { ...event, live: true },
        })
        return true
      },
    }
    selfFrameRef.current = entry
    liveAppFrames.add(entry)
    return () => {
      liveAppFrames.delete(entry)
      if (selfFrameRef.current === entry) selfFrameRef.current = null
    }
  }, [src, passive, isSurface, identity, isDesktop, tab.frameRevision, tab.installId, tab.pluginId, tab.tabId, tab.key, tab.path, split, frameRef])

  const postReply = useCallback(
    (
      target: Window | null | undefined,
      id: string,
      payload: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } },
    ) => {
      if (!target || target !== frameRef.current?.contentWindow) return
      sendToFrame(target, { source: "open-bot-shell", id, ...payload })
    },
    [frameRef],
  )

  const finishChooser = useCallback(
    (
      item: OpenChooser,
      result:
        | { ok: true; value: Record<string, unknown> }
        | { ok: false; code: string; message: string },
    ) => {
      if (currentChooser.current !== item) return
      currentChooser.current = null
      if (activeChooserOwner === chooserOwner.current) activeChooserOwner = null
      setChooser(null)
      if (!sameDocument(owner.current, item.handle)) return
      if (result.ok) {
        postReply(item.source, item.id, { ok: true, value: result.value })
      } else {
        postReply(item.source, item.id, {
          ok: false,
          error: { code: result.code, message: result.message },
        })
      }
    },
    [postReply],
  )

  useEffect(() => {
    if (!chooser) return
    if (
      !visible ||
      !active ||
      (desktop && (!desktop.active() || !sameDocument(desktop, chooser.handle)))
    ) {
      finishChooser(chooser, { ok: false, code: "cancelled", message: "Window changed" })
      return
    }
    const remaining = Math.max(0, chooser.expires - Date.now())
    const timer = setTimeout(
      () =>
        finishChooser(chooser, {
          ok: false,
          code: "cancelled",
          message: "App selection cancelled or expired",
        }),
      remaining,
    )
    const onVisibility = () => {
      if (document.hidden) {
        finishChooser(chooser, { ok: false, code: "cancelled", message: "Window hidden" })
      }
    }
    const onPageHide = () => {
      finishChooser(chooser, { ok: false, code: "cancelled", message: "Page hidden" })
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", onPageHide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", onPageHide)
    }
  }, [chooser, finishChooser, desktop, visible, active])

  const openEntry = useCallback(
    (
      entry: AppCatalogEntry,
      opts: {
        path: string | null
        params: Record<string, unknown> | null
        target: "split" | "current" | "modal"
        width: number | null
        modalSize?: PluginModalSize
      },
    ): boolean => {
      if (opts.target === "modal") {
        const { embeds: liveEmbeds, tab: callerTab } = latest.current
        if (!liveEmbeds?.openModal) return false
        const cleanPath = stripReservedEmbedPathParams(opts.path) ?? null
        return liveEmbeds.openModal({
          tabKey: entry.app,
          path: cleanPath,
          params: opts.params,
          size: opts.modalSize ?? "large",
          openedByPluginId: callerTab.pluginId,
        })
      }
      const { host } = latest.current
      if (!host) return false
      const url = pluginPanelUrl(entry.app, {
        path: opts.path,
        params: opts.params,
      })
      if (owner.current && currentChooser.current)
        return host.openReviewed?.(url, opts.width, opts.target) ?? false
      if (opts.target === "current") {
        if (host.openCurrent) return host.openCurrent(url)
        return host.open(entry.app, {
          path: opts.path,
          params: opts.params,
        })
      }
      if (host.openSplit) return host.openSplit(url, opts.width)
      return host.open(entry.app, {
        path: opts.path,
        params: opts.params,
      })
    },
    [],
  )

  useEffect(() => {
    if (!src) return
    const controller = new AbortController()
    const cancelPending = () => {
      if (currentChooser.current) {
        finishChooser(currentChooser.current, {
          ok: false,
          code: "cancelled",
          message: "Frame closed",
        })
      }
    }
    const receive = (event: MessageEvent) => {
      const data = event.data
      const source = frameRef.current?.contentWindow
      if (
        !source ||
        event.source !== source ||
        !data ||
        typeof data !== "object" ||
        data.source !== "open-bot-frame"
      ) {
        return
      }
      if (data.type === "ob-ready") {
        cancelPending()
        return
      }
      if (
        data.type !== "apps-list" &&
        data.type !== "apps-open" &&
        data.type !== "apps-embed" &&
        data.type !== "apps-verify-files"
      ) {
        return
      }
      const id = typeof data.id === "string" && data.id.length <= 128 ? data.id : ""
      if (!id) return
      const parent = owner.current
      const handle = parent?.handle()
      const valid = () => !controller.signal.aborted && sameDocument(owner.current, handle)
      if (!valid()) return
      const deny = (code: string, message = code) =>
        postReply(source, id, { ok: false, error: { code, message } })

      const {
        tab: liveTab,
        identity: liveIdentity,
        store: liveStore,
        host: liveHost,
        active: isActive,
        passive: isPassive,
        visible: isVisible,
      } = latest.current

      if (isPassive || !liveIdentity || !liveTab.installId || !liveTab.pluginId) {
        return deny("unavailable", "App bridge unavailable")
      }
      const plugins =
        liveStore && liveStore.identityKey === liveIdentity
          ? liveStore.plugins
          : []
      const fileDefaults =
        liveStore && liveStore.identityKey === liveIdentity
          ? liveStore.fileDefaults
          : undefined

      if (parent) {
        const fields = data.type === "apps-list" ? ["filter"] :
          data.type === "apps-verify-files" ? ["params"] :
          ["app","pluginId","tab","path","params","extension","format",
            ...(data.type === "apps-open" ? ["target","placement","width","modalSize"] : ["forceEmbed"])]
        if (Object.keys(data).some(key => !["id","type","source", ...fields].includes(key)) ||
            ["app","pluginId","tab","path","extension","format"].some(key => data[key] !== undefined &&
              (typeof data[key] !== "string" || !data[key].trim() ||
               data[key].length > (key === "extension" || key === "format" ? 2048 : 512))) ||
            (data.width !== undefined && typeof data.width !== "number") ||
            (data.modalSize !== undefined && typeof data.modalSize !== "string"))
          return deny("invalid_request")
      }
      if (data.type === "apps-list") {
        const rawFilter =
          data.filter && typeof data.filter === "object" && !Array.isArray(data.filter)
            ? (data.filter as Record<string, unknown>)
            : {}
        const rawExt =
          rawFilter.extension !== undefined
            ? rawFilter.extension
            : rawFilter.format
        const extension = typeof rawExt === "string" ? rawExt : undefined
        const pluginId =
          typeof rawFilter.pluginId === "string"
            ? rawFilter.pluginId
            : undefined
        if (
          (rawFilter.extension !== undefined && typeof rawFilter.extension !== "string") ||
          (rawFilter.format !== undefined && typeof rawFilter.format !== "string") ||
          (rawFilter.pluginId !== undefined && pluginId === undefined)
        ) {
          return deny("invalid_request", "Invalid filter")
        }
        const items = buildAppCatalog(plugins, fileDefaults, {
          extension,
          pluginId,
        })
        return postReply(source, id, { ok: true, value: items })
      }

      if (latest.current.listOnly || latest.current.isSurface) {
        return deny("unavailable", "App bridge unavailable")
      }
      if (parent && !parent.active()) return deny("unavailable", "Window inactive")
      const desktopBinding = handle ? { handle, pluginId: liveTab.pluginId } : undefined
      if (data.type === "apps-verify-files") {
        const checkedParams =
          data.params !== undefined && data.params !== null
            ? validateLaunchParams(data.params)
            : null
        if (data.params !== undefined && data.params !== null && !checkedParams) {
          return deny("invalid_request", "Invalid params")
        }
        const checkedRefs = extractFilepathRefs(checkedParams)
        if (checkedRefs.invalid) {
          return deny("file_not_found", FILE_NOT_FOUND_MESSAGE)
        }
        if (!checkedRefs.refs.length) {
          return postReply(source, id, { ok: true, value: true })
        }
        void verifyFilepathRefs(checkedRefs.refs, controller.signal, desktopBinding).then((res) => {
          if (!valid()) return
          if (parent && !parent.active()) return deny("unavailable")
          if (!res.ok) return deny(res.code, res.message)
          postReply(source, id, { ok: true, value: true })
        })
        return
      }

      const app = typeof data.app === "string" ? data.app.trim() : undefined
      const pluginId =
        typeof data.pluginId === "string" ? data.pluginId.trim() : undefined
      const targetTab =
        typeof data.tab === "string" ? data.tab.trim() : undefined
      const rawExtension =
        data.extension !== undefined ? data.extension : data.format
      const extension =
        typeof rawExtension === "string" ? rawExtension.trim() : undefined
      let path: string | null = null
      if (data.path !== undefined && data.path !== null) {
        if (typeof data.path !== "string") {
          return deny("invalid_request", "Invalid path")
        }
        path = pluginPathShape(data.path)
        if (!path) return deny("invalid_request", "Invalid path")
      }
      let params: Record<string, unknown> | null = null
      if (data.params !== undefined && data.params !== null) {
        params = validateLaunchParams(data.params)
        if (!params) {
          return deny(
            "invalid_request",
            "Expected plain JSON params up to 4096 bytes",
          )
        }
      }

      // Any `filepath:<absolute-filepath>` reference in extension/format or
      // params must exist as a readable file on the user's desktop before
      // forwarding the launch or embed to the destination plugin.
      const fileRefs = extractFilepathRefs([
        isFilepathRef(extension) ? extension : null,
        params,
      ])
      if (fileRefs.invalid) {
        return deny("file_not_found", FILE_NOT_FOUND_MESSAGE)
      }

      const originalCatalog = liveStore?.plugins
      const continueAfterFileCheck = (run: () => void) => {
        if (!fileRefs.refs.length) {
          run()
          return
        }
        void verifyFilepathRefs(fileRefs.refs, controller.signal, desktopBinding).then((res) => {
          if (!valid()) return
          if (parent && !parent.active()) return deny("unavailable")
          if (!res.ok) return deny(res.code, res.message)
          if (parent && latest.current.store?.plugins !== originalCatalog) return deny("apps_unavailable")
          run()
        })
      }

      const offer = (
        candidates: Candidate[],
        label: string,
        target: "split" | "current" | "modal",
        width: number | null,
        embed?: () => void,
        modalSize?: PluginModalSize,
        confirmModal?: boolean,
      ) => {
        if (currentChooser.current || activeChooserOwner !== null) return deny("apps_busy")
        if (!candidates.length) return deny("apps_unavailable")
        const item: OpenChooser = {
          id, handle, extension: label, candidates, path, params, target, width, embed, modalSize, confirmModal,
          from: liveTab.pluginName || liveTab.pluginId,
          fromPluginId: liveTab.pluginId, expires: Date.now() + 120_000, source,
        }
        activeChooserOwner = chooserOwner.current
        currentChooser.current = item
        setChooser(item)
      }
      if (data.type === "apps-open") {
        const executeOpen = () => {
          const {
            tab: curTab,
            identity: curIdentity,
            store: curStore,
            host: curHost,
            embeds: curEmbeds,
            active: curActive,
            passive: curPassive,
            visible: curVisible,
            isSurface: curIsSurface,
          } = latest.current
          if (curPassive || curIsSurface || !curIdentity || !curTab.installId || !curTab.pluginId) {
            return deny("unavailable", "App bridge unavailable")
          }
          if (
            !curActive ||
            !curVisible ||
            document.hidden ||
            frameRef.current?.closest("[hidden]")
          ) {
            return deny("unavailable", "Window inactive")
          }
          if (
            !app &&
            !pluginId &&
            !targetTab &&
            extension &&
            (currentChooser.current || activeChooserOwner !== null)
          ) {
            return deny("apps_busy", "Another app selection is already open")
          }
          if (overlayDepth()) {
            return deny("unavailable", "Window inactive")
          }
          if (!curHost) {
            return deny("unavailable", "Window host unavailable")
          }
          if (targetMode === "modal") {
            if (!curEmbeds?.openModal) {
              return deny("unavailable", "Modal host unavailable")
            }
            if (!autoPopupAllowed(curIdentity, curTab.pluginId)) {
              return deny("denied", "Modal popups are disabled for this plugin")
            }
            if (
              Date.now() - curEmbeds.lastDismissedAt(curTab.pluginId) <
              MODAL_DISMISS_COOLDOWN_MS
            ) {
              return deny("rate_limited", "Modal recently dismissed")
            }
            if (!allowPluginModalOpen(`${curIdentity}:${curTab.installId}`)) {
              return deny("rate_limited", "Too many modal requests")
            }
          }
          const curPlugins =
            curStore && curStore.identityKey === curIdentity ? curStore.plugins : []
          const curFileDefaults =
            curStore && curStore.identityKey === curIdentity
              ? curStore.fileDefaults
              : undefined

          // OS-style "Open with..." chooser when only an extension/file/format is provided.
          if (!app && !pluginId && !targetTab && extension) {
            if (currentChooser.current || activeChooserOwner !== null) {
              return deny("apps_busy", "Another app selection is already open")
            }
            const parsedExt = parseExtensionQuery(extension)
            const candidates = parsedExt
              ? buildAppCatalog(curPlugins, curFileDefaults, { extension })
              : []
            if (!parsedExt || !candidates.length) {
              return deny(
                "apps_unavailable",
                `No compatible app for ${parsedExt?.label ?? extension}`,
              )
            }
            const prepared: Candidate[] = parent
              ? desktopCandidates(
                  candidates,
                  curPlugins,
                  parent,
                  curIdentity,
                  path,
                  targetMode === "split",
                )
              : candidates.map((cand) => {
                  const install = curPlugins.find(
                    (p) => p.enabled && p.pluginId === cand.pluginId,
                  )
                  return install
                    ? { ...cand, installId: install.id, revision: install.frameRevision }
                    : cand
                })
            return offer(
              prepared,
              parsedExt.label,
              targetMode,
              width,
              undefined,
              modalSize,
            )
          }

          const catalog = buildAppCatalog(curPlugins, curFileDefaults, {
            ...(!app && !pluginId && !targetTab && extension ? { extension } : {}),
          })
          const resolved = resolveAppTarget(catalog, curTab.pluginId, {
            app,
            pluginId,
            tab: targetTab,
            extension,
          })
          if (!resolved) {
            return deny("apps_unavailable", "Target app is not installed or enabled")
          }
          const effectivePath = path ?? resolved.path
          if (targetMode === "modal") {
            if (resolved.pluginId !== curTab.pluginId) {
              const targetInstall = curPlugins.find(
                (p) => p.enabled && p.pluginId === resolved.pluginId,
              )
              const candidate: Candidate = {
                ...resolved,
                installId: targetInstall?.id,
                revision: targetInstall?.frameRevision,
              }
              return offer(
                [candidate],
                `${resolved.pluginName} · ${resolved.title}`,
                "modal",
                null,
                undefined,
                modalSize,
                true,
              )
            }
            const ok = openEntry(resolved, {
              path,
              params,
              target: "modal",
              width: null,
              modalSize,
            })
            if (!ok) return deny("pane_refused", "Could not open target modal")
            return postReply(source, id, {
              ok: true,
              value: {
                status: "opened",
                app: resolved.app,
                pluginId: resolved.pluginId,
                tabId: resolved.tabId,
                title: resolved.title,
                path: effectivePath,
                params,
              },
            })
          }
          // If the target app is already open in split screen, deliver live
          // via apps.onOpen without reloading or refreshing its iframe.
          if (parent && targetMode === "split") {
            const candidates = desktopCandidates([resolved], curPlugins, parent, curIdentity, path, true)
            if (!candidates.length) return deny("apps_unavailable")
            if (candidates.length > 1) return offer(candidates, resolved.title, targetMode, width)
          }
          if (!parent && targetMode === "split") {
            const existing = findOpenSplitFrame(
              selfFrameRef.current,
              curIdentity,
              resolved.app,
              effectivePath,
            )
            if (
              existing?.deliver({
                from: curTab.pluginId,
                tabId: resolved.tabId,
                path: effectivePath,
                params,
              })
            ) {
              return postReply(source, id, {
                ok: true,
                value: {
                  status: "already_open",
                  app: resolved.app,
                  pluginId: resolved.pluginId,
                  tabId: resolved.tabId,
                  title: resolved.title,
                  path: effectivePath,
                  params,
                },
              })
            }
          }
          const ok = openEntry(resolved, {
            path,
            params,
            target: targetMode,
            width,
          })
          if (!ok) return deny("pane_refused", "Could not open target app")
          return postReply(source, id, {
            ok: true,
            value: {
              status: "opened",
              app: resolved.app,
              pluginId: resolved.pluginId,
              tabId: resolved.tabId,
              title: resolved.title,
              path: effectivePath,
              params,
            },
          })
        }

        if (
          !isActive ||
          !isVisible ||
          document.hidden ||
          frameRef.current?.closest("[hidden]")
        ) {
          return deny("unavailable", "Window inactive")
        }
        if (
          !app &&
          !pluginId &&
          !targetTab &&
          extension &&
          (currentChooser.current || activeChooserOwner !== null)
        ) {
          return deny("apps_busy", "Another app selection is already open")
        }
        if (overlayDepth()) {
          return deny("unavailable", "Window inactive")
        }
        const rawPlacement = data.placement ?? data.target
        if (
          rawPlacement !== undefined &&
          rawPlacement !== "split" &&
          rawPlacement !== "current" &&
          rawPlacement !== "modal"
        ) {
          return deny("invalid_request", "Invalid target")
        }
        const targetMode: "split" | "current" | "modal" =
          rawPlacement === "current"
            ? "current"
            : rawPlacement === "modal"
              ? "modal"
              : "split"
        if (!liveHost || latest.current.isSurface) {
          return deny("unavailable", "Window host unavailable")
        }
        if (targetMode === "modal" && !latest.current.embeds?.openModal) {
          return deny("unavailable", "Modal host unavailable")
        }
        let modalSize: PluginModalSize | undefined
        if (data.modalSize !== undefined && data.modalSize !== null) {
          if (targetMode !== "modal") {
            return deny("invalid_request", "modalSize requires target: modal")
          }
          if (
            data.modalSize !== "compact" &&
            data.modalSize !== "medium" &&
            data.modalSize !== "large"
          ) {
            return deny("invalid_request", "Invalid modalSize")
          }
          modalSize = data.modalSize
        }
        let width: number | null = null
        if (data.width !== undefined && data.width !== null) {
          if (targetMode === "modal") {
            return deny("invalid_request", "width is not valid for target: modal")
          }
          const parsedWidth = Number(data.width)
          if (!(parsedWidth >= 0.25 && parsedWidth <= 0.75)) {
            return deny("invalid_request", "Width must be between 0.25 and 0.75")
          }
          width = parsedWidth
        }
        continueAfterFileCheck(executeOpen)
        return
      }

      // apps-embed
      if (
        !isVisible ||
        document.hidden ||
        frameRef.current?.closest("[hidden]") ||
        overlayDepth()
      ) {
        return deny("unavailable", "Window inactive")
      }
      if (data.forceEmbed !== undefined && typeof data.forceEmbed !== "boolean") {
        return deny("invalid_request", "Invalid forceEmbed flag")
      }
      const forceEmbed = data.forceEmbed === true
      const executeEmbed = () => {
        const {
          tab: curTab,
          identity: curIdentity,
          store: curStore,
          passive: curPassive,
          visible: curVisible,
          themeMode: curTheme,
        } = latest.current
        if (
          curPassive ||
          !curIdentity ||
          !curTab.installId ||
          !curTab.pluginId ||
          !curVisible ||
          document.hidden ||
          frameRef.current?.closest("[hidden]") ||
          overlayDepth()
        ) {
          return deny("unavailable", "Window inactive")
        }
        const curPlugins =
          curStore && curStore.identityKey === curIdentity ? curStore.plugins : []
        const curFileDefaults =
          curStore && curStore.identityKey === curIdentity
            ? curStore.fileDefaults
            : undefined
        const catalog = buildAppCatalog(curPlugins, curFileDefaults, {
          ...(!app && !pluginId && !targetTab && extension ? { extension } : {}),
        })
        const resolved = resolveAppTarget(catalog, curTab.pluginId, {
          app,
          pluginId,
          tab: targetTab,
          extension,
        })
        if (!resolved) {
          return deny("apps_unavailable", "Target app is not installed or enabled")
        }
        const effectivePath = path ?? resolved.path
        // Unless forceEmbed is set, if the app is already open in the split
        // screen deliver the params live without minting or rendering a duplicate iframe.
        if (!parent && !forceEmbed) {
          const existing = findOpenSplitFrame(
            selfFrameRef.current,
            curIdentity,
            resolved.app,
            effectivePath,
          )
          if (
            existing?.deliver({
              from: curTab.pluginId,
              tabId: resolved.tabId,
              path: effectivePath,
              params,
            })
          ) {
            return postReply(source, id, {
              ok: true,
              value: {
                status: "already_open",
                url: null,
                sandbox: EMBED_SANDBOX,
                referrerPolicy: "no-referrer" as const,
                app: resolved.app,
                pluginId: resolved.pluginId,
                tabId: resolved.tabId,
                title: resolved.title,
                path: effectivePath,
                params,
                expiresAt: null,
              },
            })
          }
        }
        const install = curPlugins.find(p => p.enabled && p.pluginId === resolved.pluginId)
        if (parent && !install?.frameRevision) return deny("apps_unavailable")
        const mint = () => {
          if (!valid()) return
          if (parent && !parent.active()) return deny("unavailable")
          void api<{ embedUrl: string; expiresAt: number; isolated?: boolean }>(
            parent ? "/api/desk-frames/embed" : "/api/pages/frame",
            {
              method: "POST",
              signal: controller.signal,
              body: JSON.stringify({
                pluginId: resolved.pluginId,
                path: effectivePath,
                ...(parent
                  ? { handle, installId: install?.id, frameRevision: install?.frameRevision }
                  : { embed: true, fromPluginId: curTab.pluginId }),
                tabId: resolved.tabId,
                ...(params ? { params } : {}),
                ...(curTheme ? { theme: curTheme } : {}),
              }),
            },
          )
            .then((body) => {
              if (!valid()) return
              if (parent && !parent.active()) return deny("unavailable")
              if (!body?.embedUrl || typeof body.embedUrl !== "string") {
                return deny("unavailable", "Could not mint embedded frame")
              }
              const absoluteUrl = new URL(
                body.embedUrl,
                window.location.origin,
              ).toString()
              postReply(source, id, {
                ok: true,
                value: {
                  status: "embedded",
                  url: absoluteUrl,
                  sandbox: EMBED_SANDBOX,
                  referrerPolicy: "no-referrer" as const,
                  app: resolved.app,
                  pluginId: resolved.pluginId,
                  tabId: resolved.tabId,
                  title: resolved.title,
                  path: effectivePath,
                  params,
                  expiresAt: body.expiresAt,
                },
              })
            })
            .catch((err) => {
              if (!valid()) return
              if (
                err instanceof ApiHttpError &&
                (err.status === 429 || err.body?.code === "rate_limited")
              ) {
                return deny("rate_limited", err.message)
              }
              deny("unavailable", "Could not prepare embedded app")
            })
        }
        if (parent && !forceEmbed) {
          const candidates = desktopCandidates([resolved], curPlugins, parent, curIdentity, path, true)
          if (!candidates.length) return deny("apps_unavailable")
          if (candidates.length > 1) return offer(candidates, resolved.title, "split", null, mint)
        }
        mint()
      }
      continueAfterFileCheck(executeEmbed)
    }

    const off = listenFrame(frameRef, receive)
    const frameEl = frameRef.current
    frameEl?.addEventListener("load", cancelPending)
    return () => {
      controller.abort()
      off()
      frameEl?.removeEventListener("load", cancelPending)
      cancelPending()
      if (activeChooserOwner === chooserOwner.current) activeChooserOwner = null
    }
  }, [src, frameRef, postReply, finishChooser, openEntry])

  if (!chooser) return null

  const title = chooser.confirmModal
    ? fr
      ? `Ouvrir en modale : ${chooser.extension}`
      : `Open in modal: ${chooser.extension}`
    : chooser.target === "modal"
      ? fr
        ? `Ouvrir en modale avec… (${chooser.extension})`
        : `Open in modal with… (${chooser.extension})`
      : fr
        ? `Ouvrir avec… (${chooser.extension})`
        : `Open with… (${chooser.extension})`
  const rawFileLabelRaw =
    typeof chooser.params?.file === "string"
      ? chooser.params.file
      : typeof chooser.params?.path === "string"
        ? chooser.params.path
        : typeof chooser.params?.url === "string"
          ? chooser.params.url
          : null
  const rawFileLabel = rawFileLabelRaw
    ? (stripFilepathPrefix(rawFileLabelRaw) ?? rawFileLabelRaw)
    : null
  const fileLabel =
    rawFileLabel && rawFileLabel.length > 200
      ? `${rawFileLabel.slice(0, 197)}…`
      : rawFileLabel

  return (
    <AccessibleDialog
      open
      uiProtected
      aria-label={title}
      onClose={() =>
        finishChooser(chooser, {
          ok: false,
          code: "cancelled",
          message: "App selection cancelled",
        })
      }
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <p>
          {fr ? "Demandé par" : "Requested by"} <strong>{chooser.from}</strong>
          {fileLabel ? (
            <>
              {" · "}
              <code style={{ overflowWrap: "anywhere" }}>{fileLabel}</code>
            </>
          ) : null}
        </p>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            marginTop: 8,
          }}
        >
          {chooser.candidates.map((candidate) => (
            <Button
              key={candidate.app + ":" + (candidate.instance?.label ?? "")}
              variant={candidate.preferred ? "contained" : "outlined"}
              onClick={(e) => {
                if (!e.isTrusted || currentChooser.current !== chooser || !soleReview(e.currentTarget)) return
                const caller = owner.current
                if (!sameDocument(caller, chooser.handle) || (caller && !caller.active()) ||
                    document.hidden || Date.now() >= chooser.expires) {
                  finishChooser(chooser, { ok: false, code: "cancelled", message: "Window changed" })
                  return
                }
                const { store: liveStore, identity: liveIdentity } = latest.current
                const livePlugins =
                  liveStore && liveStore.identityKey === liveIdentity
                    ? liveStore.plugins
                    : []
                const stillEnabled = livePlugins.some(
                  (p) =>
                    p.enabled &&
                    p.pluginId === candidate.pluginId &&
                    (candidate.installId === undefined ||
                      (candidate.installId === p.id && candidate.revision === p.frameRevision)) &&
                    p.manifest.dashboard?.tabs?.some(
                      (t) => t.kind === "app" && t.id === candidate.tabId,
                    ),
                )
                if (!stillEnabled) {
                  finishChooser(chooser, {
                    ok: false,
                    code: "apps_unavailable",
                    message: "Target app is no longer installed or enabled",
                  })
                  return
                }
                const effectivePath = chooser.path ?? candidate.path
                if (candidate.instance) {
                  const { frame, handle } = candidate.instance
                  const peer = frame.desktop?.()
                  if (!peer || !liveAppFrames.has(frame) || peer.handle() !== handle ||
                    peer.bound || peer.dirty || !frame.deliver({
                      from: chooser.fromPluginId, tabId: candidate.tabId,
                      path: effectivePath, params: chooser.params,
                    })) {
                    finishChooser(chooser, { ok: false, code: "apps_unavailable", message: "Window changed" })
                    return
                  }
                  finishChooser(chooser, { ok: true, value: {
                    status: "already_open", app: candidate.app, pluginId: candidate.pluginId,
                    tabId: candidate.tabId, title: candidate.title, path: effectivePath, params: chooser.params,
                    ...(chooser.embed ? { url: null, sandbox: EMBED_SANDBOX, referrerPolicy: "no-referrer", expiresAt: null } : {}),
                  } })
                  return
                }
                if (chooser.embed) {
                  currentChooser.current = null
                  activeChooserOwner = null
                  setChooser(null)
                  chooser.embed()
                  return
                }
                if (!caller && chooser.target === "split") {
                  const existing = findOpenSplitFrame(
                    selfFrameRef.current,
                    latest.current.identity,
                    candidate.app,
                    effectivePath,
                  )
                  if (
                    existing?.deliver({
                      from: chooser.fromPluginId,
                      tabId: candidate.tabId,
                      path: effectivePath,
                      params: chooser.params,
                    })
                  ) {
                    finishChooser(chooser, {
                      ok: true,
                      value: {
                        status: "already_open",
                        app: candidate.app,
                        pluginId: candidate.pluginId,
                        tabId: candidate.tabId,
                        title: candidate.title,
                        path: effectivePath,
                        params: chooser.params,
                      },
                    })
                    return
                  }
                }
                const ok = openEntry(candidate, {
                  path: chooser.path,
                  params: chooser.params,
                  target: chooser.target,
                  width: chooser.width,
                  modalSize: chooser.modalSize,
                })
                if (ok)
                  finishChooser(chooser, {
                    ok: true,
                    value: {
                      status: "opened",
                      app: candidate.app,
                      pluginId: candidate.pluginId,
                      tabId: candidate.tabId,
                      title: candidate.title,
                      path: effectivePath,
                      params: chooser.params,
                    },
                  })
                else
                  finishChooser(chooser, {
                    ok: false,
                    code: "pane_refused",
                    message: "Could not open target app",
                  })
              }}
            >
              {candidate.pluginName} · {candidate.title}
              {candidate.instance ? " · " + candidate.instance.label :
                desktop && chooser.target === "split"
                  ? chooser.embed ? (fr ? " · Intégrer" : " · Embed")
                    : (fr ? " · Nouvelle fenêtre" : " · New window") : ""}
              {candidate.preferred
                ? fr
                  ? " (par défaut)"
                  : " (default)"
                : ""}
            </Button>
          ))}
        </div>
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() =>
            finishChooser(chooser, {
              ok: false,
              code: "cancelled",
              message: "App selection cancelled",
            })
          }
        >
          {fr ? "Annuler" : "Cancel"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}
