import { createContext } from "react"
import {
  readablePalette,
  type ShellTheme,
} from "../../../packages/plugin-kit/src/shell"
import type {
  ResolvedTheme,
  ThemeOverrides,
} from "../../../packages/plugin-kit/src/theme"
import type { InstalledPluginInfo } from "./plugin-ui"

export function pluginThemes(plugins: InstalledPluginInfo[]) {
  return plugins.flatMap((plugin) => {
    const themes = plugin.manifest.dashboard?.themes
    if (!plugin.enabled || plugin.packReleased || !Array.isArray(themes))
      return []
    return themes
      .filter((t) => readablePalette(t?.light) && readablePalette(t?.dark))
      .map((theme) => ({
        key: `${plugin.pluginId}:${theme.id}`,
        label: `${theme.name} · ${plugin.name}`,
        theme,
      }))
  })
}

export const SetShellTheme = createContext<(theme: ShellTheme | null) => void>(
  () => {},
)
export type ShellThemeOverrides = Partial<
  Record<"light" | "dark", ThemeOverrides>
>
export const SetThemeOverrides = createContext<
  (overrides: ShellThemeOverrides | null) => void
>(() => {})
export const FrameTheme = createContext<{
  mode: "light" | "dark"
  tokens: ResolvedTheme
} | null>(null)

export function shellColors(palette: ResolvedTheme) {
  return {
    ...palette,
    "app-bg": palette.background,
    "nav-bg": palette.nav,
    "text-2": palette.secondary,
    "accent-btn": palette.primary,
    "accent-btn-text": palette["on-primary"],
  }
}
export function applyShellColors(
  style: CSSStyleDeclaration,
  palette: ResolvedTheme,
) {
  const colors = shellColors(palette)
  for (const [key, color] of Object.entries(colors))
    style.setProperty(`--ob-${key}`, color)
  return () => {
    for (const key of Object.keys(colors)) style.removeProperty(`--ob-${key}`)
  }
}
