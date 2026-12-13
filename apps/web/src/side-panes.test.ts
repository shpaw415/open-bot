import { expect, test } from "bun:test"
import { fitSidePanes } from "./side-panes"

test("restored widths adapt to the row and recover as it grows", () => {
  const saved = { preview: 0, council: 950, file: 420, screen: 0 }
  const small = fitSidePanes(1440, saved, "council")
  expect(small.widths.file).toBe(420)
  expect(small.widths.council + small.widths.file + 36).toBeLessThanOrEqual(920)
  expect(fitSidePanes(2000, saved, "council").widths.council).toBe(950)
})

test("when four panes cannot fit, each stays reachable beside chat", () => {
  const saved = { preview: 520, council: 700, file: 420, screen: 800 }
  for (const key of fitSidePanes(1024, saved, "").open) {
    const { widths, stacked } = fitSidePanes(1024, saved, key)
    expect(stacked).toBe(true)
    expect(Object.values(widths).filter(Boolean)).toEqual([widths[key]])
    expect(widths[key]).toBeLessThanOrEqual(486)
  }
})
