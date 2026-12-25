import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { contrastRatio, readablePalette } from "./shell"
import { type ResolvedTheme, resolveTheme, THEME_KEYS } from "./theme"

const forest = stock.dashboard.themes[0]
if (!forest) throw Error("Missing Forest theme")

function checkColors(colors: ResolvedTheme) {
  expect(THEME_KEYS).toHaveLength(16)
  expect(Object.keys(colors).sort()).toEqual([...THEME_KEYS].sort())
  expect(readablePalette(colors)).toBe(true)
  for (const surface of [
    colors.background,
    colors.surface,
    colors.nav,
    colors.elevated,
    colors.message,
  ]) {
    for (const text of [
      colors.text,
      colors.muted,
      colors.secondary,
      colors.accent,
      colors.success,
      colors.warning,
      colors.danger,
    ]) {
      expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrastRatio(colors.focus, surface)).toBeGreaterThanOrEqual(3)
  }
  expect(
    contrastRatio(colors["on-primary"], colors.primary),
  ).toBeGreaterThanOrEqual(4.5)
}

test("the built-in and Forest palettes provide all public roles in both modes", () => {
  for (const mode of ["light", "dark"] as const) {
    const builtin = resolveTheme(mode).tokens
    checkColors(builtin)
    expect(builtin.nav).not.toBe(builtin.background)
    expect(builtin.secondary).not.toBe(builtin.muted)
    const custom = resolveTheme(mode, forest[mode]).tokens
    checkColors(custom)
    expect(custom).toMatchObject(forest[mode])
    expect(custom.nav).toBe(custom.background)
  }
  const { tokens } = resolveTheme("dark", forest.dark)
  expect(contrastRatio(tokens.primary, tokens.surface)).toBeLessThan(3)
  expect(tokens.focus).toBe(tokens.accent)
})

test("each incompatible surface is rejected independently, including an unsafe 6% tint", () => {
  const palette = {
    ...forest.light,
    background: "#ffffff",
    surface: "#ffffff",
    text: "#000000",
    accent: "#000000",
    muted: "#767676",
  }
  const { tokens, rejected } = resolveTheme("light", palette, {
    elevated: "#f0f0f0",
    message: "#fefefe",
    nav: "url(example)",
  })
  expect(rejected.sort()).toEqual(["elevated", "nav"])
  expect(tokens.elevated).toBe(palette.surface)
  expect(tokens.nav).toBe(palette.background)
  expect(tokens.message).toBe("#fefefe")
  checkColors(tokens)
})

test("mode alone cannot determine status colors or authorize extra CSS", () => {
  const palette = {
    ...forest.dark,
    background: "#f0857d",
    surface: "#f0857d",
    text: "#000000",
    accent: "#000000",
    muted: "#000000",
    extra: "url(example)",
  }
  const { tokens } = resolveTheme("dark", palette)
  expect(tokens.danger).not.toBe(palette.surface)
  expect(tokens.surface).toBe(palette.surface)
  checkColors(tokens)
  expect(resolveTheme("dark", { ...palette, primary: "invalid" })).toEqual(
    resolveTheme("dark"),
  )
})
