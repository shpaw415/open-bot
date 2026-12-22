import { useContext, useMemo } from "react"
import { useAppearance } from "./appearance-context"
import { FrameTheme } from "./plugin-theme"
import { type ChartColors, chartColors } from "./tool-colors"

export function useToolPalette(tool: "editor" | "terminal" | "charts") {
  const theme = useContext(FrameTheme)
  const { tools } = useAppearance()
  return tools?.[tool] === "palette" ? theme?.tokens : undefined
}

export function useChartColors<T extends ChartColors>(fallback: T) {
  const tokens = useToolPalette("charts")
  return useMemo(
    () => (tokens ? chartColors(tokens) : fallback),
    [tokens, fallback],
  )
}
