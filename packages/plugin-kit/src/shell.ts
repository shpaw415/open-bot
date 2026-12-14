import type { ManifestIssue } from "./manifest"

export const SHELL_SLOTS = [
  "thread.contextMenu",
  "chat.toolbar",
  "message.actions",
  "selection.actions",
  "home.widget",
  "status.tray",
  "workspace.dock",
] as const
export const KEYBINDING_PATTERN = /^Alt\+Shift\+[A-Z0-9]$/
export type ShellCommand = {
  id: string
  title: string
  shortcut?: string
  keywords?: string[]
} & ({ action: string; tab?: never } | { tab: string; action?: never })
export type ShellContribution = {
  slot: (typeof SHELL_SLOTS)[number]
  command: string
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

export function readablePalette(value: unknown): value is ShellPalette {
  if (!record(value)) return false
  for (const key of PALETTE_KEYS) {
    const color = value[key]
    if (typeof color !== "string" || !/^#[a-fA-F0-9]{6}$/.test(color))
      return false
  }
  const palette = value as ShellPalette
  function readable(a: string, b: string) {
    const x = luminance(a) + 0.05
    const y = luminance(b) + 0.05
    return Math.max(x, y) / Math.min(x, y) >= 4.5
  }
  return (
    readable(palette.primary, "#ffffff") &&
    [palette.background, palette.surface].every((bg) =>
      [palette.text, palette.muted, palette.accent].every((fg) =>
        readable(fg, bg),
      ),
    )
  )
}

export function validateShell(
  dashboard: Record<string, unknown>,
  issues: ManifestIssue[],
  textbox?: unknown,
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
  const tabs = new Set(
    (Array.isArray(dashboard.tabs) ? dashboard.tabs : [])
      .filter((t) => t?.kind === "app")
      .map((t) => t.id),
  )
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
    const validTarget =
      cmd.action !== undefined
        ? cmd.tab === undefined &&
          typeof cmd.action === "string" &&
          actions.has(cmd.action)
        : typeof cmd.tab === "string" && tabs.has(cmd.tab)
    if (!validTarget) error(path, "Reference exactly one own action or app tab")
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
    const key = `${item.slot}:${item.command}`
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
