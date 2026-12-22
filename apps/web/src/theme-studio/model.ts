import {
  type AppearanceSelection,
  type AppearanceSlot,
  type AppearanceStyles,
  appearanceLists,
  appearanceSlots,
  type PluginAppearance,
  styleSlots,
} from "../../../../packages/plugin-kit/src/appearance"
import {
  contrastRatio,
  type ShellTheme,
} from "../../../../packages/plugin-kit/src/shell"
import { resolveTheme } from "../../../../packages/plugin-kit/src/theme"

// One validated provider per simulator. Only local preset IDs cross /control.
export type Catalog = {
  name: string
  pluginId: string
  revision: string
  themes: ShellTheme[]
  appearance: PluginAppearance
}
export const views = ["chat", "desktop", "controls", "tools", "colors"] as const
export const widths = ["fit", "mobile", "split"] as const
export type State = {
  theme: "light" | "dark"
  view: (typeof views)[number]
  viewport: (typeof widths)[number]
  pack: string
  selection: AppearanceSelection
}
export type Change = Partial<State> & { reset?: boolean }

export function choices(c: Catalog, slot: AppearanceSlot) {
  return slot === "theme"
    ? c.themes
    : (c.appearance[appearanceLists[slot]] ?? [])
}

export function update(c: Catalog, previous: State, patch: Change): State {
  if (
    !patch ||
    typeof patch !== "object" ||
    Array.isArray(patch) ||
    Object.keys(patch).some(
      (k) =>
        !["theme", "view", "viewport", "pack", "selection", "reset"].includes(
          k,
        ),
    ) ||
    (patch.reset !== undefined && typeof patch.reset !== "boolean")
  )
    throw Error("Expected a theme studio change")
  const next = { ...previous, selection: { ...previous.selection } }
  if (patch.theme !== undefined) {
    if (patch.theme !== "light" && patch.theme !== "dark")
      throw Error("Unknown mode")
    next.theme = patch.theme
  }
  if (patch.view !== undefined) {
    if (!views.includes(patch.view)) throw Error("Unknown view")
    next.view = patch.view
  }
  if (patch.viewport !== undefined) {
    if (!widths.includes(patch.viewport)) throw Error("Unknown viewport")
    next.viewport = patch.viewport
  }
  if (patch.reset) {
    next.selection = {}
    next.pack = ""
  }
  if (patch.pack !== undefined) {
    const pack = c.appearance.packs?.find((p) => p.id === patch.pack)
    if (!pack && patch.pack !== "") throw Error("Unknown pack")
    next.pack = patch.pack
    for (const slot of appearanceSlots) {
      if (pack?.[slot]) next.selection[slot] = pack[slot]
    }
  }
  if (patch.selection !== undefined) {
    const values = patch.selection
    if (
      !values ||
      typeof values !== "object" ||
      Array.isArray(values) ||
      Object.keys(values).some((k) => !appearanceSlots.some((s) => s === k))
    )
      throw Error("Invalid selection")
    for (const slot of appearanceSlots) {
      const id = values[slot]
      if (id === undefined) continue
      if (id === "") delete next.selection[slot]
      else if (choices(c, slot).some((p) => p.id === id))
        next.selection[slot] = id
      else throw Error(`Unknown ${slot} preset`)
    }
    next.pack = ""
  }
  return next
}

export function initialState(c: Catalog) {
  const pack = c.appearance.packs?.[0]
  const state: State = {
    theme: "light",
    view: "chat",
    viewport: "fit",
    pack: "",
    selection: {},
  }
  if (pack) return update(c, state, { pack: pack.id })
  for (const slot of appearanceSlots) {
    const first = choices(c, slot)[0]
    if (first) state.selection[slot] = first.id
  }
  return state
}

export function resolveStudio(c: Catalog, state: State) {
  const styles: AppearanceStyles = {}
  for (const slot of styleSlots) {
    const style = choices(c, slot).find((p) => p.id === state.selection[slot])
    if (style) Object.assign(styles, { [slot]: style })
  }
  const palette = c.themes.find((t) => t.id === state.selection.theme)
  function check(mode: State["theme"]) {
    const { tokens: t, rejected } = resolveTheme(
      mode,
      palette?.[mode],
      styles.tokens?.colors?.[mode],
    )
    const surfaces = [t.surface, t.background, t.elevated, t.message, t.nav]
    const ink = [
      t.text,
      t.secondary,
      t.muted,
      t.accent,
      t.success,
      t.warning,
      t.danger,
    ]
    const text = Math.min(
      contrastRatio(t["on-primary"], t.primary),
      ...surfaces.flatMap((bg) => ink.map((fg) => contrastRatio(fg, bg))),
    )
    const focus = Math.min(...surfaces.map((bg) => contrastRatio(t.focus, bg)))
    return {
      tokens: t,
      rejected,
      text,
      focus,
      ok: text >= 4.5 && focus >= 3 && !rejected.length,
    }
  }
  const light = check("light")
  const dark = check("dark")
  return { styles, light, dark, ok: light.ok && dark.ok }
}
