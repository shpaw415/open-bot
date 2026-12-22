import { createHash } from "node:crypto"
import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  type AppearancePack,
  type AppearanceSelection,
  type AppearanceState,
  appearanceLists,
  appearanceSlots,
  applyAppearancePack,
  type PluginManifest,
  readablePalette,
  styleSlots,
  validateAppearance,
} from "@open-bot/plugin-kit"
import { packHold } from "./pack-state"
import {
  type ComposerName,
  changePluginName,
  composerNames,
} from "./plugin-names"

type Binding = {
  selection: AppearanceSelection
  audioEnabled: boolean
  pins: AppearanceSelection
}
type History = {
  id: string
  before: Binding
  afterVersion: string
  themeUndo?: string
}
type Stored = Binding & { serial: string; undo?: History }
const key = (id: string) => `plugin_appearance:${id}`
function read(db: Db, id: string): Stored {
  const raw = db.getSetting(key(id))
  if (raw) {
    try {
      const s = JSON.parse(raw)
      if (s?.selection && s.pins && typeof s.serial === "string") return s
    } catch {
      /* Corrupt settings fall back to the built-in UI. */
    }
  }
  return { selection: {}, pins: {}, audioEnabled: false, serial: "" }
}
function catalog(db: Db, user: string, rows: InstalledPlugin[]) {
  const choices = new Map<string, string>()
  const packs = new Map<string, { provider: string; pack: AppearancePack }>()
  for (const row of rows) {
    const dashboard = (row.manifest as PluginManifest).dashboard
    if (
      !row.enabled ||
      !dashboard ||
      !row.frameRevision ||
      (!dashboard.appearance && !dashboard.themes?.length) ||
      packHold(db, user, row.pluginId) === "released"
    )
      continue
    const prefix = `${row.pluginId}:`
    if (Array.isArray(dashboard.themes))
      for (const t of dashboard.themes)
        if (readablePalette(t?.light) && readablePalette(t?.dark))
          choices.set(`theme:${prefix}${t.id}`, row.frameRevision)
    const a = dashboard.appearance
    if (!a || validateAppearance(a, dashboard.themes).length) continue
    for (const slot of styleSlots)
      for (const preset of a[appearanceLists[slot]] ?? [])
        choices.set(`${slot}:${prefix}${preset.id}`, row.frameRevision)
    for (const pack of a.packs ?? [])
      packs.set(prefix + pack.id, { provider: row.pluginId, pack })
  }
  return { choices, packs }
}
function bind(
  selection: AppearanceSelection,
  audio: boolean,
  choices: Map<string, string>,
  pins?: AppearanceSelection,
): Binding {
  const result: Binding = { selection: {}, pins: {}, audioEnabled: false }
  for (const slot of appearanceSlots) {
    const name = selection[slot]
    if (typeof name !== "string" || !name || name === "default") continue
    const revision = choices.get(`${slot}:${name}`)
    if (!revision || (pins && revision !== pins[slot])) continue
    result.selection[slot] = name
    result.pins[slot] = revision
  }
  result.audioEnabled = !!result.selection.sounds && audio === true
  return result
}
function snapshot(
  stored: Stored,
  theme: ComposerName | undefined,
  choices: Map<string, string>,
) {
  const active = bind(
    stored.selection,
    stored.audioEnabled,
    choices,
    stored.pins,
  )
  // The pre-existing theme picker and agent API remain authoritative for palettes.
  delete active.selection.theme
  delete active.pins.theme
  // A released Team Pack can still have an enabled installation until sync.
  // Never copy an unavailable legacy palette into an editable selection.
  const pin = theme && choices.get(`theme:${theme.name}`)
  if (theme && pin) {
    active.selection.theme = theme.name
    active.pins.theme = pin
  }
  const fingerprint = (data: unknown) =>
    createHash("sha256").update(JSON.stringify(data)).digest("hex")
  const revision = fingerprint([
    stored.serial,
    active,
    theme?.name,
    theme?.source,
    theme?.undoId,
  ])
  const version = fingerprint([revision, [...choices].sort()])
  const undo = stored.undo
  const canUndo =
    undo?.afterVersion === revision &&
    undo.before?.selection &&
    undo.before?.pins &&
    appearanceSlots.every(
      (slot) =>
        !undo.before.selection[slot] ||
        (undo.before.pins[slot] &&
          choices.get(`${slot}:${undo.before.selection[slot]}`) ===
            undo.before.pins[slot]),
    )
  const state: AppearanceState = {
    selection: active.selection,
    audioEnabled: active.audioEnabled,
    version,
    ...(canUndo && { undoId: undo.id }),
  }
  return { state, active, revision }
}
export function installedAppearance(
  db: Db,
  user: string,
  rows: InstalledPlugin[],
  theme?: ComposerName,
) {
  return snapshot(read(db, user), theme, catalog(db, user, rows).choices).state
}
export function editAppearance(
  db: Db,
  user: string,
  body: Record<string, unknown>,
) {
  const bad = (error: string, status = 400) =>
    Response.json({ error }, { status })
  try {
    return db.atomic(() => {
      const rows = db.installedPlugins(user)
      const { choices, packs } = catalog(db, user, rows)
      const getTheme = () =>
        composerNames(db, user, rows).find((n) => n.kind === "theme")
      const theme = getTheme()
      const stored = read(db, user)
      const { active, state } = snapshot(stored, theme, choices)
      if (body.expected !== state.version)
        return bad("Appearance changed. Refresh before applying.", 409)
      let selection: AppearanceSelection
      let audioEnabled = false
      let undoTheme: string | undefined
      switch (body.action) {
        case "apply": {
          const item = typeof body.pack === "string" && packs.get(body.pack)
          if (!item) return bad("Pack unavailable", 409)
          selection = applyAppearancePack(
            active.selection,
            item.provider,
            item.pack,
          )
          audioEnabled =
            selection.sounds === active.selection.sounds && active.audioEnabled
          break
        }
        case "set": {
          if (
            !body.selection ||
            typeof body.selection !== "object" ||
            Array.isArray(body.selection) ||
            Object.keys(body.selection).some(
              (k) => !appearanceSlots.some((s) => s === k),
            ) ||
            Object.values(body.selection).some((v) => typeof v !== "string") ||
            typeof body.audioEnabled !== "boolean"
          )
            return bad("Invalid appearance selection")
          selection = body.selection as AppearanceSelection
          audioEnabled = body.audioEnabled
          break
        }
        case "reset":
          selection = {}
          break
        case "undo": {
          if (!state.undoId || state.undoId !== body.undoId || !stored.undo)
            return bad("Undo unavailable", 409)
          selection = stored.undo.before.selection
          audioEnabled = stored.undo.before.audioEnabled
          undoTheme = stored.undo.themeUndo
          break
        }
        default:
          return bad("Unknown appearance action")
      }
      const next = bind(selection, audioEnabled, choices)
      for (const slot of appearanceSlots) {
        if (selection[slot] !== next.selection[slot])
          return bad(`Unavailable appearance choice: ${slot}`, 409)
      }
      if (audioEnabled && !selection.sounds)
        return bad("Select a sound preset first")
      // Leave an unavailable legacy choice alone during unrelated style
      // edits. An explicit reset clears it, and undo must never revive it.
      const staleTheme =
        !!theme && theme.name !== "default" && !active.selection.theme
      const changedTheme =
        active.selection.theme !== next.selection.theme ||
        (body.action === "reset" && staleTheme)
      if (changedTheme) {
        const result = changePluginName(
          db,
          user,
          false,
          undoTheme
            ? { action: "undo", undoId: undoTheme }
            : {
                action: "set",
                key: "theme",
                expected: theme?.name,
                alias: selection.theme ?? "default",
              },
          () => {},
        )
        if (!result.ok) throw result
      }
      const current = getTheme()
      const saved: Stored = { ...next, serial: crypto.randomUUID() }
      if (body.action !== "undo")
        saved.undo = {
          id: crypto.randomUUID(),
          before: active,
          afterVersion: snapshot(saved, current, choices).revision,
          themeUndo: changedTheme && !staleTheme ? current?.undoId : undefined,
        }
      db.setSetting(key(user), JSON.stringify(saved))
      return Response.json(snapshot(saved, current, choices).state)
    })
  } catch (error) {
    if (error instanceof Response) return error
    throw error
  }
}
