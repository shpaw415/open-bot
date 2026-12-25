import type { ThemeToken } from "./sdk"
import {
  contrastRatio,
  PALETTE_KEYS,
  readablePalette,
  type ShellPalette,
} from "./shell"

export const THEME_KEYS = [
  ...PALETTE_KEYS,
  "nav",
  "elevated",
  "message",
  "secondary",
  "on-primary",
  "focus",
  "success",
  "warning",
  "danger",
] as const satisfies readonly ThemeToken[]

export type ResolvedTheme = ShellPalette &
  Record<(typeof THEME_KEYS)[number], string>
export type ThemeOverrides = Partial<
  Record<"elevated" | "message" | "nav", string>
>

// Keep the pre-hydration CSS in app.css in sync with these defaults.
const builtin = {
  light: {
    background: "#eef0f4",
    surface: "#ffffff",
    text: "#171a20",
    muted: "#5c6675",
    border: "#d4d9e2",
    accent: "#2b55b8",
    primary: "#2f5fd0",
    nav: "#e4e7ed",
    elevated: "#f2f4f8",
    message: "#e7ebf2",
    secondary: "#454e5e",
    success: "#287332",
    warning: "#915504",
    danger: "#c62828",
  },
  dark: {
    background: "#0e1014",
    surface: "#181b22",
    text: "#f3f4f6",
    muted: "#8d96a5",
    border: "#2b303b",
    accent: "#5d8cff",
    primary: "#3565d4",
    nav: "#111318",
    elevated: "#20242d",
    message: "#232833",
    secondary: "#b6bdc9",
    success: "#7fd39a",
    warning: "#e5b56f",
    danger: "#f0857d",
  },
} as const

/** Only resolved colors cross a frame boundary, never declarations or IDs. */
export function resolveTheme(
  mode: "light" | "dark",
  palette?: ShellPalette | null,
  overrides?: ThemeOverrides,
): { tokens: ResolvedTheme; rejected: string[] } {
  const defaults = builtin[mode]
  const custom = readablePalette(palette)
  const { background, surface, text, muted, border, accent, primary } = custom
    ? palette
    : defaults
  const secondary = custom ? muted : defaults.secondary
  const rejected: string[] = []
  function tint(key: keyof ThemeOverrides) {
    const fallback = custom
      ? key === "nav"
        ? background
        : surface
      : defaults[key]
    const color = overrides?.[key]
    if (color === undefined) return fallback
    if (
      typeof color === "string" &&
      /^#[0-9a-f]{6}$/i.test(color) &&
      [text, muted, secondary, accent].every(
        (fg) => contrastRatio(fg, color) >= 4.5,
      )
    )
      return color
    rejected.push(key)
    return fallback
  }
  const nav = tint("nav")
  const elevated = tint("elevated")
  const message = tint("message")
  const surfaces = [background, surface, nav, elevated, message]
  function status(key: "success" | "warning" | "danger") {
    // A dark mode palette may itself use light surfaces. Try both sets,
    // then the validated text color. Status always needs a label or icon.
    const other = mode === "light" ? builtin.dark : builtin.light
    return (
      [defaults[key], other[key]].find((fg) =>
        surfaces.every((bg) => contrastRatio(fg, bg) >= 4.5),
      ) ?? text
    )
  }
  return {
    tokens: {
      background,
      surface,
      text,
      muted,
      border,
      accent,
      primary,
      nav,
      elevated,
      message,
      secondary,
      "on-primary": "#ffffff",
      // Accent passes 4.5:1 on every surface. Offset outlines outside fills.
      focus: accent,
      success: status("success"),
      warning: status("warning"),
      danger: status("danger"),
    },
    rejected,
  }
}
