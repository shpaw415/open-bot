import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  COMMAND_PATTERN,
  KEYBINDING_PATTERN,
  type PluginManifest,
  RESERVED_MENTION_SECTIONS,
  readablePalette,
  SLUG_PATTERN,
} from "@open-bot/plugin-kit"

type Kind =
  | "mention"
  | "command"
  | "keyboard"
  | "theme"
  | "dock"
  | "layout"
  | "file"
const layouts = [
  "right-40",
  "right-30",
  "right-50",
  "left-40",
  "left-30",
  "left-50",
]
type Source = "automatic" | "agent" | "user"
type Assignment = { name: string; source: Source }
type Change = {
  id: string
  key: string
  at: number
  by: "user" | "agent"
  before: Assignment
  after: Assignment
}
type State = { names: Record<string, Assignment>; history: Change[] }
type Claim = {
  key: string
  pluginId: string
  kind: Kind
  index: number
  declared: string
  enabled: boolean
  commandId?: string
  choices?: string[]
}

const storageKey = (userId: string) => `plugin_names:${userId}`

function valid(kind: Kind, name: unknown): name is string {
  if (typeof name !== "string") return false
  if (kind === "keyboard") return KEYBINDING_PATTERN.test(name)
  if (kind === "layout") return layouts.includes(name)
  if (kind === "theme" || kind === "dock" || kind === "file")
    return name === "default" || /^[a-z0-9-]+:[a-z0-9_-]+$/.test(name)
  if (kind === "command")
    return !name.startsWith("/") && COMMAND_PATTERN.test(name)
  return (
    SLUG_PATTERN.test(name) &&
    !RESERVED_MENTION_SECTIONS.has(name) &&
    name !== "constructor"
  )
}

function declarations(rows: InstalledPlugin[]) {
  const claims: Claim[] = []
  const themes: string[] = []
  const dock: string[] = []
  const handlers = new Map<string, Set<string>>()
  for (const row of rows) {
    const { dashboard, textbox } = row.manifest as PluginManifest
    // Names survive a manifest reorder. Old manifests may repeat a command.
    const occurrences = new Map<string, number>()
    function add(kind: Kind, index: number, declared: string) {
      if (!valid(kind, declared)) return
      const base = `${row.id}:${kind}:${declared}`
      const ordinal = occurrences.get(base) ?? 0
      occurrences.set(base, ordinal + 1)
      claims.push({
        key: `${base}:${ordinal}`,
        pluginId: row.pluginId,
        enabled: row.enabled,
        kind,
        index,
        declared,
      })
    }
    if (dashboard?.pages?.entry && Array.isArray(dashboard.mentions)) {
      dashboard.mentions.forEach((item, index) => {
        add("mention", index, item?.section)
      })
    }
    if (Array.isArray(textbox?.commands)) {
      textbox.commands.forEach((item, index) => {
        if (typeof item?.command === "string")
          add("command", index, item.command.replace(/^\//, ""))
      })
    }
    if (dashboard) {
      const shortcuts = [...(Array.isArray(dashboard.commands) ? dashboard.commands : []),
        ...(Array.isArray(dashboard.nativeCommands) ? dashboard.nativeCommands : [])]
      shortcuts.forEach((cmd, index) => {
        if (!valid("keyboard", cmd?.shortcut)) return
        claims.push({
          key: `${row.id}:keyboard:${cmd.id}`,
          pluginId: row.pluginId,
          enabled: row.enabled,
          kind: "keyboard",
          index,
          declared: cmd.shortcut,
          commandId: cmd.id,
        })
      })
    }
    if (row.enabled && Array.isArray(dashboard?.fileHandlers)) {
      for (const handler of dashboard.fileHandlers) {
        if (handler.mode !== "open") continue
        for (const ext of handler.extensions) {
          const choices = handlers.get(ext) ?? new Set<string>(["default"])
          choices.add(`${row.pluginId}:${handler.command}`)
          handlers.set(ext, choices)
        }
      }
    }
    if (row.enabled && Array.isArray(dashboard?.themes)) {
      for (const theme of dashboard.themes) {
        if (readablePalette(theme?.light) && readablePalette(theme?.dark))
          themes.push(`${row.pluginId}:${theme.id}`)
      }
    }
    if (row.enabled && Array.isArray(dashboard?.contributions)) {
      for (const entry of dashboard.contributions) {
        if (
          entry.slot === "workspace.dock" &&
          (dashboard.commands?.some((cmd) => cmd.id === entry.command) ||
            dashboard.nativeCommands?.some((cmd) => cmd.id === entry.command))
        )
          dock.push(`${row.pluginId}:${entry.command}`)
      }
    }
  }
  // One global choice, never a first-installed theme automatically taking over.
  if (themes.length)
    claims.push({
      key: "theme",
      pluginId: "",
      enabled: true,
      kind: "theme",
      index: 0,
      declared: "default",
      choices: ["default", ...themes],
    })
  if (dock.length) {
    const shared = { pluginId: "", enabled: true, index: 0 }
    claims.push(
      {
        ...shared,
        key: "dock",
        kind: "dock",
        declared: "default",
        choices: ["default", ...dock],
      },
      {
        ...shared,
        key: "layout",
        kind: "layout",
        declared: "right-40",
        choices: layouts,
      },
    )
  }
  for (const [ext, choices] of handlers) {
    claims.push({
      key: `file:${ext}`,
      kind: "file",
      pluginId: "",
      enabled: true,
      index: 0,
      declared: "default",
      choices: [...choices],
    })
  }
  return claims
}

function readState(db: Db, userId: string, claims: Claim[]): State {
  const raw = db.getSetting(storageKey(userId))
  const state: State = { names: {}, history: [] }
  if (!raw) return state
  let saved: State
  try {
    saved = JSON.parse(raw)
  } catch {
    return state
  }
  if (!saved?.names || !Array.isArray(saved.history)) return state
  const keys = new Set(claims.map((claim) => claim.key))
  for (const { key, kind, choices } of claims) {
    const entry = saved.names[key]
    if (
      entry &&
      valid(kind, entry.name) &&
      (!choices || choices.includes(entry.name)) &&
      ["automatic", "agent", "user"].includes(entry.source)
    )
      state.names[key] = entry
  }
  state.history = saved.history.filter(
    (change) => keys.has(change?.key) && change.before && change.after,
  )
  return state
}

function alternative(claim: Claim, taken: (name: string) => boolean) {
  if (claim.kind === "keyboard") {
    for (const char of `${claim.commandId ?? ""}${claim.pluginId}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`.toUpperCase()) {
      const candidate = `Alt+Shift+${char}`
      if (valid("keyboard", candidate) && !taken(candidate)) return candidate
    }
    return ""
  }
  const { kind, declared, pluginId } = claim
  const limit = kind === "command" ? 32 : 64
  const slug =
    pluginId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "app"
  const stem = slug.split("-").includes(declared) ? slug : `${declared}-${slug}`
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "" : `-${i}`
    const name =
      stem.slice(0, limit - suffix.length).replace(/-+$/, "") + suffix
    if (valid(kind, name) && !taken(name)) return name
  }
}

// Reserve all existing names before allocating new ones, and all natural
// names before generating alternatives. No page server or model calls.
function allocate(claims: Claim[], state: State) {
  const used = {
    file: new Map<string, Claim>(),
    dock: new Map<string, Claim>(),
    layout: new Map<string, Claim>(),
    keyboard: new Map<string, Claim>(),
    theme: new Map<string, Claim>(),
    mention: new Map<string, Claim>(),
    command: new Map<string, Claim>(),
  }
  const assigned = new Map<string, Assignment>()
  const active = claims.filter((claim) => claim.enabled)
  function reserve(claim: Claim, assignment: Assignment) {
    // Choice settings are independent: several extensions may use the same app.
    if (claim.choices) {
      if (!assigned.has(claim.key)) assigned.set(claim.key, assignment)
      return
    }
    if (assigned.has(claim.key) || used[claim.kind].has(assignment.name)) return
    if (assignment.name) used[claim.kind].set(assignment.name, claim)
    assigned.set(claim.key, assignment)
  }
  for (const source of ["user", "agent", "automatic"] as const) {
    for (const claim of claims) {
      const saved = state.names[claim.key]
      if (saved?.source === source && (claim.enabled || source !== "automatic"))
        reserve(claim, saved)
    }
  }
  for (const claim of active)
    reserve(claim, { name: claim.declared, source: "automatic" })
  for (const claim of active) {
    if (assigned.has(claim.key)) continue
    const name = alternative(claim, (candidate) =>
      used[claim.kind].has(candidate),
    )
    reserve(claim, { name, source: "automatic" })
  }
  return active.map((claim) => {
    const assignment = assigned.get(claim.key)
    if (!assignment) throw new Error("Missing composer name")
    const owner = used[claim.kind].get(claim.declared)
    const last = state.history.find((change) => change.key === claim.key)
    const priorOwner = last && used[claim.kind].get(last.before.name)
    return {
      ...claim,
      ...assignment,
      owner: owner && owner !== claim ? owner.pluginId : undefined,
      undoId:
        last?.after.name === assignment.name &&
        last.after.source === assignment.source &&
        (!priorOwner || priorOwner === claim) &&
        (!claim.choices || claim.choices.includes(last.before.name))
          ? last.id
          : undefined,
    }
  })
}

export type ComposerName = ReturnType<typeof allocate>[number]

export function composerNames(
  db: Db,
  userId: string,
  rows = db.installedPlugins(userId),
) {
  const claims = declarations(rows)
  return allocate(claims, readState(db, userId, claims))
}

function rememberNames(state: State, names: ComposerName[]) {
  for (const { key, name, source } of names) state.names[key] = { name, source }
}

/** Reconcile at install, update, pause, resume and removal, including pruning
 * retired declarations. Explicit aliases stay reserved while an app is paused. */
export function reconcilePluginNames(db: Db, userId: string) {
  const claims = declarations(db.installedPlugins(userId))
  const state = readState(db, userId, claims)
  const names = allocate(claims, state)
  for (const item of names) {
    if (item.choices && !state.names[item.key])
      state.history = state.history.filter((entry) => entry.key !== item.key)
  }
  rememberNames(state, names)
  db.setSetting(storageKey(userId), JSON.stringify(state))
}

export function inspectPluginNames(db: Db, userId: string) {
  const claims = declarations(db.installedPlugins(userId))
  const state = readState(db, userId, claims)
  const names = allocate(claims, state)
  return {
    names,
    conflicts: names.filter(
      (item) =>
        item.owner || (item.kind === "file" && (item.choices?.length ?? 0) > 2),
    ),
    history: state.history,
  }
}

// A proposal and a write use the same synchronous planning path. The caller
// supplies the observed binding, never a replacement manifest or a page path.
export function changePluginName(
  db: Db,
  userId: string,
  agent: boolean,
  body: Record<string, unknown>,
  changed: () => void,
) {
  const { action, key, expected, alias, undoId } = body
  const undo = action === "undo"
  const preview = action === "preview"
  const error = (message: string, status = 400) =>
    Response.json({ error: message }, { status })
  if (!undo && !preview && action !== "set" && action !== "reset")
    return error("Unknown name action")
  const claims = declarations(db.installedPlugins(userId))
  const state = readState(db, userId, claims)
  const names = allocate(claims, state)
  const previous = undo
    ? state.history.find((entry) => entry.id === undoId)
    : undefined
  const target = names.find((item) => item.key === (undo ? previous?.key : key))
  if (!target)
    return error(
      "This shortcut is no longer available. Refresh the plugin list.",
      409,
    )
  if (!undo && expected !== target.name)
    return error(
      "This shortcut has changed. Check its current name first.",
      409,
    )
  if (
    previous &&
    (state.history.find((entry) => entry.key === target.key) !== previous ||
      previous.after.name !== target.name ||
      previous.after.source !== target.source)
  )
    return error(
      "A newer change has replaced this shortcut. Check its current name first.",
      409,
    )
  if (agent && (target.source === "user" || previous?.by === "user"))
    return error("This name was chosen by the user.", 403)
  const before: Assignment = { name: target.name, source: target.source }
  const by = agent ? "agent" : "user"
  rememberNames(state, names)
  if (previous) {
    state.names[target.key] = previous.before
  } else if (action === "reset" || (preview && alias === null)) {
    delete state.names[target.key]
  } else {
    if (!valid(target.kind, alias))
      return error("Invalid or reserved shortcut name")
    state.names[target.key] = { name: alias, source: by }
  }
  const requested = state.names[target.key]
  if (requested) {
    if (target.choices && !target.choices.includes(requested.name))
      return error("This option is unavailable. Refresh the plugin list.", 409)
  }
  if (requested && !target.choices) {
    const taken = new Set<string>([target.name])
    for (const claim of claims) {
      const saved = state.names[claim.key]
      if (
        claim.kind === target.kind &&
        claim.key !== target.key &&
        saved &&
        (claim.enabled || saved.source !== "automatic")
      )
        taken.add(saved.name)
    }
    if (requested.name !== target.name && taken.has(requested.name)) {
      const suggestion = alternative(
        { ...target, declared: requested.name },
        (name) => taken.has(name),
      )
      const prefix =
        target.kind === "mention" ? "@" : target.kind === "command" ? "/" : ""
      return Response.json(
        {
          error: `Another app uses ${prefix}${requested.name}. Your shortcut is still ${prefix}${target.name}.`,
          suggestion,
          next: suggestion
            ? [
                `Available alternative: ${suggestion}. Preview it before applying.`,
              ]
            : ["All keys are in use. This command is available in search."],
        },
        { status: 409 },
      )
    }
  }
  const next = allocate(claims, state)
  const proposal = next.find((item) => item.key === target.key)
  if (
    !proposal ||
    (requested && proposal.name !== requested.name) ||
    names.some((item, i) => item !== target && next[i]?.name !== item.name)
  ) {
    return error(
      "That name is already in use. Choose a free name instead.",
      409,
    )
  }
  const after: Assignment = { name: proposal.name, source: proposal.source }
  const result = {
    key: target.key,
    pluginId: target.pluginId,
    kind: target.kind,
    before,
    after,
  }
  if (preview) return Response.json({ ...result, preview: true })
  if (before.name === after.name && before.source === after.source)
    return Response.json({ ...result, changed: false })
  rememberNames(state, next)
  if (previous)
    state.history = state.history.filter((entry) => entry.id !== previous.id)
  else {
    state.history.unshift({
      id: crypto.randomUUID(),
      key: target.key,
      at: Date.now(),
      by,
      before,
      after,
    })
    state.history.length = Math.min(state.history.length, 64)
  }
  db.setSetting(storageKey(userId), JSON.stringify(state))
  changed()
  const saved = composerNames(db, userId).find(
    (entry) => entry.key === target.key,
  )
  if (saved?.name !== after.name || saved.source !== after.source)
    return error(
      "Could not verify the saved name. Refresh before retrying.",
      409,
    )
  return Response.json({
    ...result,
    changed: true,
    verified: true,
    undoId: saved.undoId,
  })
}
