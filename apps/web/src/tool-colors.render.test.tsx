import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { contrastRatio } from "../../../packages/plugin-kit/src/shell"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { type ActiveAppearance, AppearanceContext } from "./appearance-context"
import { vscodeDark, vscodeTheme } from "./ide/theme"
import { FrameTheme } from "./plugin-theme"
import { chartColors, syntaxColors, terminalColors } from "./tool-colors"
import { fleetOption, seriesPalette } from "./usage-charts"
import { useChartColors, useToolPalette } from "./use-tool-palette"
import { queueChartOption } from "./viking-health-data"

const light = resolveTheme("light").tokens
const dark = resolveTheme("dark").tokens
const inverted = resolveTheme("dark", {
  background: "#f0857d",
  surface: "#f0857d",
  text: "#000000",
  accent: "#001111",
  muted: "#222222",
  border: "#dd7777",
  primary: "#112233",
}).tokens

test("readable IDE syntax, terminal ANSI and chart series follow actual surfaces", () => {
  expect(inverted.surface).toBe("#f0857d")
  const duplicate = chartColors({ ...light, accent: "#128664" })
  expect(new Set(duplicate.palette).size).toBe(8)
  for (const tokens of [dark, light, inverted]) {
    const chrome = vscodeTheme("dark", tokens)
    expect(chrome.editorBg).toBe(tokens.surface)
    expect(chrome.sidebarBg).toBe(tokens.nav)
    expect(
      contrastRatio(chrome.statusFg, chrome.statusBg),
    ).toBeGreaterThanOrEqual(4.5)
    const syntax = syntaxColors(tokens)
    for (const rule of syntax.rules) {
      expect(
        contrastRatio(`#${rule.foreground}`, tokens.surface),
      ).toBeGreaterThanOrEqual(4.5)
    }
    const {
      background,
      foreground,
      cursor,
      cursorAccent,
      selectionBackground,
      selectionForeground,
      ...ansi
    } = terminalColors(tokens)
    expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(cursor, cursorAccent)).toBeGreaterThanOrEqual(3)
    expect(
      contrastRatio(selectionForeground, selectionBackground),
    ).toBeGreaterThanOrEqual(4.5)
    expect(Object.keys(ansi)).toHaveLength(16)
    for (const ink of Object.values(ansi))
      expect(contrastRatio(ink, background)).toBeGreaterThanOrEqual(4.5)
    const chart = chartColors(tokens)
    expect(chart.palette[0]).toBe(tokens.accent.toLowerCase())
    expect(new Set(chart.palette).size).toBe(8)
    for (const ink of chart.palette)
      expect(contrastRatio(ink, chart.background)).toBeGreaterThanOrEqual(3)
    expect(fleetOption([], chart)).toMatchObject({
      color: chart.palette,
      backgroundColor: tokens.surface,
    })
    expect(
      queueChartOption(
        {
          name: "queue",
          healthy: true,
          hasErrors: false,
          status: "",
          columns: ["Queue", "Pending"],
          rows: [["A", "1"]],
        },
        chart,
      ),
    ).toMatchObject({ color: chart.palette, backgroundColor: tokens.surface })
  }
})

test("tools are independent and fall back when disabled or missing", () => {
  function Probe() {
    const editor = useToolPalette("editor")
    const terminal = useToolPalette("terminal")
    const chart = useChartColors({ text: "default", split: "default" })
    return [
      vscodeTheme("dark", editor).editorBg,
      terminal?.surface ?? "default",
      fleetOption([], chart).color[0],
    ].join("|")
  }
  function render(options?: Partial<ActiveAppearance["tools"]>) {
    const tools = options && { id: "custom", name: "Custom", ...options }
    return renderToStaticMarkup(
      <FrameTheme.Provider value={{ mode: "dark", tokens: dark }}>
        <AppearanceContext.Provider value={{ tools, audioEnabled: false }}>
          <Probe />
        </AppearanceContext.Provider>
      </FrameTheme.Provider>,
    )
  }
  const defaults = [vscodeDark.editorBg, "default", seriesPalette[0]].join("|")
  expect(render()).toBe(defaults)
  expect(render({ editor: "palette" })).toBe(
    [dark.surface, "default", seriesPalette[0]].join("|"),
  )
  expect(render({ terminal: "palette", charts: "palette" })).toBe(
    [vscodeDark.editorBg, dark.surface, dark.accent].join("|"),
  )
  expect(
    render({ editor: "default", terminal: "default", charts: "default" }),
  ).toBe(defaults)
})
