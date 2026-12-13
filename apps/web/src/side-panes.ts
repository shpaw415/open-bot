export type SidePane = "preview" | "council" | "file" | "screen"

// Each pane adds two 8px gaps and a 6px splitter with -2px margins.
const overhead = 18
export const minPaneWidth = 280

export function fitSidePanes(
  row: number,
  preferred: Record<SidePane, number>,
  selected: SidePane | "",
) {
  const widths = { ...preferred }
  const open = (Object.keys(widths) as SidePane[]).filter(
    (key) => widths[key] > 0,
  )
  const budget = row > 0 ? row - 520 : Infinity
  const stacked =
    open.length > 1 && budget < open.length * (minPaneWidth + overhead)
  const active =
    selected && open.includes(selected)
      ? selected
      : open.includes("council")
        ? "council"
        : open[0]
  const visible = open.filter((key) => !stacked || key === active)
  for (const key of open) if (!visible.includes(key)) widths[key] = 0
  let remaining = budget - overhead * visible.length
  const limits = { ...widths }
  // Satisfy small requests first, then share the remaining space equally.
  visible.sort((a, b) => widths[a] - widths[b])
  for (const [index, key] of visible.entries()) {
    const share = Math.floor(remaining / (visible.length - index))
    widths[key] = Math.min(
      widths[key],
      Math.max(minPaneWidth, share),
      row ? Math.max(minPaneWidth, Math.floor(row * 0.7)) : Infinity,
    )
    remaining -= widths[key]
  }
  for (const key of visible) {
    limits[key] = row
      ? Math.max(
          widths[key],
          Math.min(widths[key] + remaining, Math.floor(row * 0.7)),
        )
      : Infinity
  }
  return { widths, limits, stacked, active, open }
}
