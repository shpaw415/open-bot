import { createContext } from "react"
import {
  readablePalette,
  type ShellPalette,
  type ShellTheme,
} from "../../../packages/plugin-kit/src/shell"
import type { InstalledPluginInfo } from "./plugin-ui"

export function pluginThemes(plugins: InstalledPluginInfo[]) {
  return plugins.flatMap((plugin) => {
    const themes = plugin.manifest.dashboard?.themes
    if (!plugin.enabled || !Array.isArray(themes)) return []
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
export const FrameTheme = createContext<{
  mode: "light" | "dark"
  tokens: ShellPalette
} | null>(null)

export function applyShellColors(
  style: CSSStyleDeclaration,
  palette: ShellPalette,
) {
  const colors = {
    "app-bg": palette.background,
    "nav-bg": palette.background,
    surface: palette.surface,
    elevated: palette.surface,
    message: palette.surface,
    border: palette.border,
    text: palette.text,
    "text-2": palette.muted,
    muted: palette.muted,
    accent: palette.accent,
    "accent-btn": palette.primary,
  }
  for (const [key, color] of Object.entries(colors))
    style.setProperty(`--ob-${key}`, color)
  return () => {
    for (const key of Object.keys(colors)) style.removeProperty(`--ob-${key}`)
  }
}
