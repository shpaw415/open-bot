import type { editor } from "monaco-editor"
import { contrastRatio } from "../../../packages/plugin-kit/src/shell"
import type { ResolvedTheme } from "../../../packages/plugin-kit/src/theme"

// Preserve hue where possible. A valid dark theme can have a light surface.
function readableInk(color: string, surface: string, minimum = 4.5) {
  if (contrastRatio(color, surface) >= minimum) return color
  const target = contrastRatio("#ffffff", surface) >= minimum ? 255 : 0
  for (let i = 1; i < 20; i++) {
    const adjusted = color.replace(/[0-9a-f]{2}/gi, (hex) =>
      Math.round((parseInt(hex, 16) * (20 - i) + target * i) / 20)
        .toString(16)
        .padStart(2, "0"),
    )
    if (contrastRatio(adjusted, surface) >= minimum) return adjusted
  }
  return target ? "#ffffff" : "#000000"
}

export function syntaxColors(t: ResolvedTheme): editor.IStandaloneThemeData {
  const syntax = {
    "": t.text,
    keyword: t.accent,
    operator: t.secondary,
    comment: t.muted,
    string: t.success,
    number: t.warning,
    regexp: t.warning,
    type: t.accent,
    tag: t.accent,
    "attribute.name": t.warning,
    "attribute.value": t.success,
    invalid: t.danger,
  }
  return {
    base: contrastRatio("#ffffff", t.surface) >= 4.5 ? "vs-dark" : "vs",
    inherit: false,
    rules: Object.entries(syntax).map(([token, color]) => ({
      token,
      foreground: color.slice(1),
      ...(token === "comment" && { fontStyle: "italic" }),
      ...(token === "keyword" && { fontStyle: "bold" }),
    })),
    colors: {
      "editor.background": t.surface,
      "editor.foreground": t.text,
      "editorLineNumber.foreground": t.muted,
      "editorLineNumber.activeForeground": t.accent,
      "editorCursor.foreground": t.focus,
      "editor.lineHighlightBackground": t.elevated,
      "editor.selectionBackground": t.primary,
      "editor.selectionForeground": t["on-primary"],
      "editorWidget.background": t.elevated,
      "editorWidget.foreground": t.text,
      "editorWidget.border": t.border,
      "editorError.foreground": t.danger,
      "editorWarning.foreground": t.warning,
      "editorInfo.foreground": t.accent,
      focusBorder: t.focus,
    },
  }
}

export function terminalColors(t: ResolvedTheme) {
  const ink = (hex: string) => readableInk(hex, t.surface)
  return {
    background: t.surface,
    foreground: t.text,
    cursor: t.focus,
    cursorAccent: t.surface,
    selectionBackground: t.primary,
    selectionForeground: t["on-primary"],
    black: ink("#191919"),
    red: t.danger,
    green: t.success,
    yellow: t.warning,
    blue: t.accent,
    magenta: ink("#a244bd"),
    cyan: ink("#028ca7"),
    white: t.secondary,
    brightBlack: t.muted,
    brightRed: ink("#ff5353"),
    brightGreen: ink("#59cd76"),
    brightYellow: ink("#facb49"),
    brightBlue: ink("#679bff"),
    brightMagenta: ink("#f580f7"),
    brightCyan: ink("#59d5ec"),
    brightWhite: t.text,
  }
}

export function chartColors(t: ResolvedTheme) {
  // Explicit chart ground makes the contrast independent of the parent panel.
  const series = [
    t.accent,
    "#128664",
    "#c05b17",
    "#a04aab",
    "#0c899d",
    "#ba3758",
    "#97801b",
    "#6058be",
    "#91808a", // spare when the selected accent duplicates a series color
  ]
  const inks = series.map((color) =>
    readableInk(color, t.surface, 3).toLowerCase(),
  )
  return {
    background: t.surface,
    text: t.text,
    split: t.border,
    palette: [...new Set(inks)].slice(0, 8),
  }
}

export type ChartColors = { text: string } & Partial<
  ReturnType<typeof chartColors>
>
