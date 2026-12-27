import { DASHBOARD_DESTINATIONS, DASHBOARD_SLOTS, nativeSlotAllowed, type DashboardActionName, type DashboardDestination } from "./dashboard-actions"
import { compareApiVersion, type ManifestIssue } from "./manifest"

export const EMBED_SLOTS = ["home", "chat", "dock"] as const
export type EmbedSlot = (typeof EMBED_SLOTS)[number]
export const PLUGIN_MODAL_SIZES = ["compact", "medium", "large"] as const
export type PluginModalSize = (typeof PLUGIN_MODAL_SIZES)[number]
export const MODAL_SIZES = [...PLUGIN_MODAL_SIZES, "fullscreen"] as const
export type ModalSize = (typeof MODAL_SIZES)[number]

export const SHELL_SLOTS = [
  "thread.contextMenu",
  "chat.toolbar",
  "message.actions",
  "selection.actions",
  "home.widget",
  "status.tray",
  "workspace.dock",
  "floating.action",
  ...DASHBOARD_SLOTS,
] as const
export function pluginPathOk(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 &&
    /^\/(?!\/)(?![^?]*\.\.)[^%\\\s\x00-\x1f\x7f]*$/.test(value)
}

const corners = ["top-left", "top-right", "bottom-left", "bottom-right"] as const
type Size = { width: number; height: number }
type Surface = Partial<Size> & { id: string; title: string }
export type PluginModal =
  | (Surface & { path: string; tab?: never; dismissible?: boolean })
  | (Surface & { tab: string; path?: never; dismissible?: boolean })
export type FloatingVisibility = "global" | {
  include?: string[]
  exclude?: string[]
  requiresThread?: boolean
}
type FloatingOptions = {
  icon?: string
  color?: string
  position?: (typeof corners)[number]
  draggable?: boolean
  enabledByDefault?: boolean
  enabledWhen?: { setting: string; equals: boolean }
  visibility?: FloatingVisibility
}
export type PluginFloating = Surface & FloatingOptions & {
  path?: string
  command?: string
  menu?: { icon?: string; command: string }[]
  expanded?: Size
  transparent?: boolean
  loading?: "awake" | "lazy" | "on-demand"
}
export const KEYBINDING_PATTERN = /^Alt\+Shift\+[A-Z0-9]$/
export type ShellCommand = {
  id: string
  title: string
  shortcut?: string
  keywords?: string[]
} & (
  | { action: string; tab?: never; endpoint?: never; modal?: never }
  | { tab: string; action?: never; endpoint?: never; modal?: never }
  | { endpoint: string; action?: never; tab?: never; modal?: never }
  | { modal: string; action?: never; tab?: never; endpoint?: never }
)
export type ShellContribution = FloatingOptions & {
  slot: (typeof SHELL_SLOTS)[number]
  command: string
  page?: DashboardDestination
}
export type FileHandler = {
  command: string
  extensions: string[]
  mode: "open" | "send"
}
export type AppResource = {
  uri: string
  name: string
  source: string
} & (
  | { kind: "file"; bytes: ArrayBuffer; mime: string }
  | { kind: "folder"; path: string }
)
export const EXTENSION_PATTERN = /^\.[a-z0-9]{1,16}$/
export const RESOURCE_MAX_BYTES = 25 * 1024 * 1024
export const PALETTE_KEYS = [
  "background",
  "surface",
  "text",
  "muted",
  "border",
  "accent",
  "primary",
] as const
export type ShellPalette = Record<(typeof PALETTE_KEYS)[number], string>
export type ShellTheme = {
  id: string
  name: string
  light: ShellPalette
  dark: ShellPalette
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function luminance(hex: string) {
  const channel = (i: number) => {
    const s = Number.parseInt(hex.slice(i, i + 2), 16) / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

export function contrastRatio(a: string, b: string) {
  const x = luminance(a) + 0.05
  const y = luminance(b) + 0.05
  return Math.max(x, y) / Math.min(x, y)
}

export function readablePalette(value: unknown): value is ShellPalette {
  if (!record(value)) return false
  for (const key of PALETTE_KEYS) {
    const color = value[key]
    if (typeof color !== "string" || !/^#[a-fA-F0-9]{6}$/.test(color))
      return false
  }
  const palette = value as ShellPalette
  return (
    contrastRatio(palette.primary, "#ffffff") >= 4.5 &&
    [palette.background, palette.surface].every((bg) =>
      [palette.text, palette.muted, palette.accent].every((fg) =>
        contrastRatio(fg, bg) >= 4.5,
      ),
    )
  )
}

/** Both validation and the dashboard must resolve exactly one public switch. */
export function floatingSetting(configs: unknown, key: string) {
  if (!Array.isArray(configs)) return
  const fields = configs.filter(c => c?.key === key)
  const field: unknown = fields[0]
  if (
    fields.length === 1 && record(field) && field.type === "bool" && !field.secret &&
    typeof field.def === "string" && typeof field.label === "string"
  ) return { def: field.def, label: field.label }
}

export function validateShell(
  dashboard: Record<string, unknown>,
  issues: ManifestIssue[],
  textbox?: unknown,
  allowModals = false,
  configs: unknown = [],
  dashboardActions: readonly DashboardActionName[] = [],
  minApiVersion?: string,
) {
  const error = (path: string, message: string) => {
    issues.push({ path: `dashboard.${path}`, message })
  }
  function list(key: string, max: number): unknown[] {
    const items = dashboard[key]
    if (items === undefined) return []
    if (Array.isArray(items) && items.length <= max) return items
    error(key, `Expected a list of at most ${max} entries`)
    return []
  }
  const actions = new Set(
    (Array.isArray(dashboard.actions) ? dashboard.actions : []).map(
      (a) => a?.id,
    ),
  )
  const rawTabs = Array.isArray(dashboard.tabs) ? dashboard.tabs : []
  const tabs = new Set(
    rawTabs.filter((t) => t?.kind === "app").map((t) => t.id),
  )
  const allTabs = new Map<string, string>()
  for (const t of rawTabs) {
    if (typeof t?.id === "string" && typeof t?.kind === "string") {
      allTabs.set(t.id, t.kind)
    }
  }
  function text(value: unknown, max: number) {
    return typeof value === "string" && value.trim() && value.length <= max
  }
  const commands = new Set<string>()
  const threadCommands = new Set<string>()
  const threadActions = new Set(
    (Array.isArray(dashboard.actions) ? dashboard.actions : [])
      .filter((a) => Array.isArray(a?.context) && a.context.includes("thread"))
      .map((a) => a.id),
  )
  const themes = new Set<string>()
  function unique(id: unknown, seen: Set<string>, path: string) {
    if (
      typeof id !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
      seen.has(id)
    )
      error(`${path}.id`, "Expected a unique slug")
    else seen.add(id)
  }
  const hasServer = record(dashboard.pages) && !!dashboard.pages.entry
  function size(item: Record<string, unknown>, path: string, required = false) {
    for (const key of ["width", "height"]) {
      const n = item[key]
      if (n === undefined && !required) continue
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 4096)
        error(`${path}.${key}`, "Expected 1–4096 pixels")
    }
  }
  function surface(item: Record<string, unknown>, path: string, ids: Set<string>) {
    unique(item.id, ids, path)
    if (!text(item.title, 48)) error(path, "Expected a title (max 48)")
    size(item, path)
    if (item.path !== undefined && (!hasServer || !pluginPathOk(item.path)))
      error(`${path}.path`, "Expected a local / path and dashboard.pages.entry")
  }
  const modals = new Set<string>()
  let checkedModalTabApi = false
  for (const [i, item] of list("modals", 8).entries()) {
    const path = `modals[${i}]`
    if (!allowModals) error(path, "Requires permissions.modals")
    if (!record(item)) {
      error(path, "Expected a modal")
      continue
    }
    surface(item, path, modals)
    const hasPath = item.path !== undefined
    const hasTab = item.tab !== undefined
    if (hasPath === hasTab) {
      error(path, "Specify exactly one of path or tab")
    } else if (hasTab) {
      if (!checkedModalTabApi) {
        checkedModalTabApi = true
        if (typeof minApiVersion !== "string" || compareApiVersion(minApiVersion, "1.9.0") < 0) {
          issues.push({
            path: "compatibility.minApiVersion",
            message: "dashboard.modals[].tab requires plugin API 1.9.0 or later",
          })
        }
      }
      const tabKind = typeof item.tab === "string" ? allTabs.get(item.tab) : undefined
      if (!tabKind) {
        error(`${path}.tab`, "Reference an own declared dashboard tab")
      } else if (tabKind !== "app" && item.dismissible === false) {
        error(`${path}.dismissible`, "page and iframe tab modals must remain dismissible")
      }
    }
    if (item.dismissible !== undefined && typeof item.dismissible !== "boolean")
      error(`${path}.dismissible`, "Expected a boolean")
  }
  for (const [i, cmd] of list("commands", 16).entries()) {
    const path = `commands[${i}]`
    if (!record(cmd)) {
      error(path, "Expected a command")
      continue
    }
    unique(cmd.id, commands, path)
    if (
      typeof cmd.id === "string" &&
      typeof cmd.action === "string" &&
      threadActions.has(cmd.action)
    )
      threadCommands.add(cmd.id)
    if (!text(cmd.title, 48)) error(path, "Expected a title (max 48)")
    const targets = [cmd.action, cmd.tab, cmd.modal, cmd.endpoint].filter(v => v !== undefined)
    const validTarget = (typeof cmd.action === "string" && actions.has(cmd.action)) ||
      (typeof cmd.tab === "string" && tabs.has(cmd.tab)) ||
      (typeof cmd.modal === "string" && modals.has(cmd.modal)) ||
      (hasServer && pluginPathOk(cmd.endpoint))
    if (targets.length !== 1 || !validTarget)
      error(path, "Reference exactly one own action, app tab, modal or local page-server endpoint")
    if (
      cmd.shortcut !== undefined &&
      (typeof cmd.shortcut !== "string" ||
        !KEYBINDING_PATTERN.test(cmd.shortcut))
    )
      error(
        `${path}.shortcut`,
        "Use Alt+Shift and an uppercase letter or digit, e.g. Alt+Shift+N",
      )
    if (
      cmd.keywords !== undefined &&
      (!Array.isArray(cmd.keywords) ||
        cmd.keywords.length > 8 ||
        !cmd.keywords.every((k) => text(k, 32)))
    )
      error(`${path}.keywords`, "Expected up to 8 keywords (max 32 each)")
  }
  function floatingOptions(item: Record<string, unknown>, path: string) {
    if (item.icon !== undefined && !text(item.icon, 48)) error(`${path}.icon`, "Invalid icon")
    if (item.color !== undefined && (typeof item.color !== "string" || !/^#[0-9a-f]{6}$/i.test(item.color)))
      error(`${path}.color`, "Expected #RRGGBB")
    if (item.position !== undefined && !corners.some(c => c === item.position))
      error(`${path}.position`, "Expected a corner")
    if (item.draggable !== undefined && typeof item.draggable !== "boolean")
      error(`${path}.draggable`, "Expected a boolean")
    if (item.enabledByDefault !== undefined && typeof item.enabledByDefault !== "boolean")
      error(`${path}.enabledByDefault`, "Expected a boolean")
    const rule = item.enabledWhen
    if (rule !== undefined) {
      if (!record(rule) || typeof rule.setting !== "string" || typeof rule.equals !== "boolean") {
        error(`${path}.enabledWhen`, "Expected a setting key and a boolean equals value")
      } else if (!floatingSetting(configs, rule.setting)) {
        error(`${path}.enabledWhen.setting`, "Reference one declared, non-secret bool setting")
      }
    }
    const v = item.visibility
    if (v === undefined || v === "global") return
    if (!record(v)) return error(`${path}.visibility`, "Expected global or a visibility filter")
    if (v.requiresThread !== undefined && typeof v.requiresThread !== "boolean")
      error(`${path}.visibility.requiresThread`, "Expected a boolean")
    for (const key of ["include", "exclude"]) {
      const names = v[key]
      if (names !== undefined && (!Array.isArray(names) || !names.every(name => text(name, 200))))
        error(`${path}.visibility.${key}`, "Expected a list of view names")
    }
  }
  const floating = new Set<string>()
  for (const [i, item] of list("floating", 8).entries()) {
    const path = `floating[${i}]`
    if (!record(item)) {
      error(path, "Expected a floating control")
      continue
    }
    surface(item, path, floating)
    floatingOptions(item, path)
    if (item.path === undefined && item.command === undefined && item.menu === undefined)
      error(path, "Provide a path, command or menu")
    if (item.command !== undefined && (typeof item.command !== "string" || !commands.has(item.command)))
      error(`${path}.command`, "Expected a declared command")
    if (item.menu !== undefined && (!Array.isArray(item.menu) || !item.menu.length || item.menu.length > 16 ||
      !item.menu.every(m => record(m) && typeof m.command === "string" && commands.has(m.command) &&
        (m.icon === undefined || text(m.icon, 48)))))
      error(`${path}.menu`, "Expected 1–16 declared commands with optional icons")
    if (item.expanded !== undefined) {
      if (record(item.expanded)) size(item.expanded, `${path}.expanded`, true)
      else error(`${path}.expanded`, "Expected width and height")
    }
    if (item.transparent !== undefined && typeof item.transparent !== "boolean")
      error(`${path}.transparent`, "Expected a boolean")
    if (item.loading !== undefined && !["awake", "lazy", "on-demand"].some(l => l === item.loading))
      error(`${path}.loading`, "Expected awake, lazy or on-demand")
  }
  const handlers = new Set<string>()
  for (const [i, handler] of list("fileHandlers", 16).entries()) {
    const path = `fileHandlers[${i}]`
    if (
      !record(handler) ||
      typeof handler.command !== "string" ||
      !commands.has(handler.command) ||
      threadCommands.has(handler.command)
    ) {
      error(path, "Use an app command that works without a conversation")
      continue
    }
    const { mode, extensions, command } = handler
    if (mode !== "open" && mode !== "send") error(path, "Choose open or send")
    if (
      !Array.isArray(extensions) ||
      !extensions.length ||
      extensions.length > 16 ||
      !extensions.every(
        (ext) => typeof ext === "string" && EXTENSION_PATTERN.test(ext),
      )
    ) {
      error(path, "Use 1–16 lowercase extensions like .csv")
      continue
    }
    for (const ext of extensions) {
      const key = `${mode}:${command}:${ext}`
      if (handlers.has(key)) error(path, "Duplicate file handler")
      handlers.add(key)
    }
  }
  if (dashboard.resources !== undefined) {
    const features = dashboard.resources
    if (
      !Array.isArray(features) ||
      !features.length ||
      features.length > 3 ||
      new Set(features).size !== features.length ||
      features.some((f) => !["pickFile", "pickFolder", "share"].includes(f)) ||
      !tabs.size
    )
      error(
        "resources",
        "Declare an app tab and distinct capabilities: pickFile, pickFolder, share",
      )
  }
  // Keep native targets out of file handlers, floating menus and text handoffs.
  const native = new Map<string, DashboardActionName>()
  if (Array.isArray(dashboard.nativeCommands) && !dashboard.nativeCommands.length)
    error("nativeCommands", "Declare at least one native command")
  for (const [index, command] of list("nativeCommands", 16).entries()) {
    const path = `nativeCommands[${index}]`
    if (!record(command)) {
      error(path, "Expected a native command")
      continue
    }
    unique(command.id, commands, path)
    const action = dashboardActions.find(grant => grant === command.action)
    if (!action || action === "chat.insertDraft") {
      error(path, "Expected a declared dashboard action eligible for native controls")
      continue
    }
    if (typeof command.id === "string") native.set(command.id, action)
    if (command.shortcut !== undefined && (!action.startsWith("open.") ||
      typeof command.shortcut !== "string" || !KEYBINDING_PATTERN.test(command.shortcut)))
      error(path, "Only navigation may use an Alt+Shift+letter or digit shortcut")
  }
  const placements = new Set<string>()
  const counts = new Map<string, number>()
  for (const [i, item] of list("contributions", 32).entries()) {
    const path = `contributions[${i}]`
    if (
      !record(item) ||
      !SHELL_SLOTS.some((slot) => item.slot === slot) ||
      typeof item.command !== "string" ||
      !commands.has(item.command)
    ) {
      error(path, "Expected a known UI slot and a declared command")
      continue
    }
    const action = native.get(item.command)
    if (action ? !nativeSlotAllowed(action, String(item.slot)) :
        item.slot === "chat.message.controls" || item.slot === "chat.composer.actions" ||
        ((item.slot === "nav.item" || item.slot === "page.actions") && threadCommands.has(item.command)))
      error(path, "Command cannot run in this slot")
    if (item.slot === "page.actions" ?
        !DASHBOARD_DESTINATIONS.some(page => page === item.page && page !== "voice" && page !== "language") :
        item.page !== undefined)
      error(path, "Only page.actions requires a supported non-settings page")
    const key = `${item.slot}:${item.command}:${typeof item.page === "string" ? item.page : ""}`
    if (item.slot === "floating.action") floatingOptions(item, path)
    else if (["icon", "color", "position", "draggable", "visibility", "enabledByDefault", "enabledWhen"].some(k => item[k] !== undefined))
      error(path, "Floating options require floating.action")
    if (
      item.slot === "home.widget" ||
      item.slot === "status.tray" ||
      item.slot === "workspace.dock"
    ) {
      const count = (counts.get(item.slot) ?? 0) + 1
      counts.set(item.slot, count)
      if (count > 4) error(path, "At most four commands per workspace slot")
      if (item.slot !== "workspace.dock" && threadCommands.has(item.command))
        error(path, "Home and tray commands must work without a conversation")
    }
    if (
      (item.slot === "message.actions" || item.slot === "selection.actions") &&
      !threadCommands.has(item.command)
    )
      error(path, "Sharing text needs an action with thread context")
    if (placements.has(key)) error(path, "Duplicate placement")
    placements.add(key)
  }
  if (record(textbox) && Array.isArray(textbox.renderers)) {
    for (const [i, renderer] of textbox.renderers.entries()) {
      if (renderer?.commands === undefined) continue
      const refs = renderer.commands
      if (
        !Array.isArray(refs) ||
        refs.length > 4 ||
        new Set(refs).size !== refs.length ||
        !refs.every((id) => threadCommands.has(id))
      )
        issues.push({
          path: `textbox.renderers[${i}].commands`,
          message:
            "Expected up to four distinct commands targeting thread actions",
        })
    }
  }
  for (const [i, theme] of list("themes", 4).entries()) {
    const path = `themes[${i}]`
    if (!record(theme)) {
      error(path, "Expected a theme")
      continue
    }
    unique(theme.id, themes, path)
    if (!text(theme.name, 48)) error(path, "Expected a name (max 48)")
    for (const mode of ["light", "dark"] as const) {
      if (!readablePalette(theme[mode]))
        error(
          `${path}.${mode}`,
          "Provide seven #RRGGBB colors with 4.5:1 text, link and white button contrast",
        )
    }
  }
}
