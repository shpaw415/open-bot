import { expect, test } from "bun:test"
import { computeTourLayout, easeTourSlide, lerpBox } from "./tour-layout"

const base = {
  viewportWidth: 1280,
  viewportHeight: 860,
  viewportOffsetTop: 0,
  cardWidth: 364,
  cardHeight: 300,
  expanded: false,
  showcase: false,
  exploring: false,
}

test("full-page first step never collapses into a tiny top sliver", () => {
  // Reproduces a plugin overview / page target filling the workspace below a top header.
  const layout = computeTourLayout({
    ...base,
    target: { x: 240, y: 48, width: 1040, height: 812 },
  })
  expect(layout.placement).toBe("floating")
  expect(layout.maxHeight).toBeGreaterThanOrEqual(480)
  expect(layout.x).toBeGreaterThanOrEqual(16)
  expect(layout.x + base.cardWidth).toBeLessThanOrEqual(base.viewportWidth - 16)
  expect(layout.y).toBeGreaterThanOrEqual(16)
  expect(layout.y + base.cardHeight).toBeLessThanOrEqual(
    base.viewportHeight - 16,
  )
})

test("mid-screen large target falls back to floating with full height instead of squeezing", () => {
  const layout = computeTourLayout({
    ...base,
    target: { x: 240, y: 200, width: 880, height: 460 },
  })
  expect(layout.placement).toBe("floating")
  expect(layout.maxHeight).toBeGreaterThanOrEqual(480)
})

test("anchors beside, below, or above smaller targets with clean clearance", () => {
  const right = computeTourLayout({
    ...base,
    target: { x: 260, y: 120, width: 140, height: 42 },
  })
  expect(right.placement).toBe("right")
  expect(right.x).toBe(420)
  expect(right.maxHeight).toBeGreaterThanOrEqual(480)

  const left = computeTourLayout({
    ...base,
    target: { x: 1080, y: 120, width: 140, height: 42 },
  })
  expect(left.placement).toBe("left")
  expect(left.x + base.cardWidth).toBe(1060)

  const below = computeTourLayout({
    ...base,
    target: { x: 240, y: 60, width: 980, height: 50 },
  })
  expect(below.placement).toBe("below")
  expect(below.y).toBe(130)
  expect(below.maxHeight).toBeGreaterThanOrEqual(480)

  const above = computeTourLayout({
    ...base,
    target: { x: 240, y: 740, width: 980, height: 90 },
  })
  expect(above.placement).toBe("above")
  expect(above.y + base.cardHeight).toBe(720)
  expect(above.maxHeight).toBeGreaterThanOrEqual(480)
})

test("expanded card keeps horizontal alignment and generous height inside viewport", () => {
  const normal = computeTourLayout({
    ...base,
    target: { x: 260, y: 120, width: 140, height: 42 },
  })
  const expanded = computeTourLayout({
    ...base,
    target: { x: 260, y: 120, width: 140, height: 42 },
    cardHeight: 620,
    expanded: true,
  })
  expect(expanded.x).toBe(normal.x)
  expect(expanded.maxHeight).toBeGreaterThanOrEqual(600)
  expect(expanded.y).toBeGreaterThanOrEqual(16)
  expect(expanded.y + 620).toBeLessThanOrEqual(base.viewportHeight - 16)
})

test("mobile bottom sheet tracks visualViewport height and offsetTop cleanly", () => {
  const sheet = computeTourLayout({
    ...base,
    viewportWidth: 390,
    viewportHeight: 460,
    viewportOffsetTop: 24,
    cardWidth: 374,
    cardHeight: 200,
  })
  expect(sheet.placement).toBe("sheet")
  expect(sheet.x).toBe(8)
  expect(sheet.y).toBe(274)
  expect(sheet.maxHeight).toBeGreaterThanOrEqual(220)
})

test("short desktop viewport uses 250px vertical threshold before falling back to floating", () => {
  const below = computeTourLayout({
    ...base,
    viewportHeight: 620,
    cardHeight: 240,
    target: { x: 180, y: 260, width: 920, height: 60 },
  })
  expect(below.placement).toBe("below")
  expect(below.y).toBe(340)
  expect(below.maxHeight).toBeGreaterThanOrEqual(250)
})

test("explore, showcase, and off-screen targets produce clamped, uncollapsed layouts", () => {
  const explore = computeTourLayout({
    ...base,
    exploring: true,
    target: { x: 260, y: 600, width: 400, height: 80 },
  })
  expect(explore.placement).toBe("explore")
  expect(explore.y).toBe(76)
  expect(explore.x + base.cardWidth).toBe(base.viewportWidth - 20)

  const showcase = computeTourLayout({
    ...base,
    showcase: true,
  })
  expect(showcase.placement).toBe("showcase")
  expect(showcase.x).toBe(base.viewportWidth / 2 + 65)
  expect(showcase.maxHeight).toBe(base.viewportHeight - 24)

  const offscreen = computeTourLayout({
    ...base,
    target: { x: -500, y: -300, width: 100, height: 50 },
  })
  expect(offscreen.placement).toBe("floating")
  expect(offscreen.maxHeight).toBeGreaterThanOrEqual(480)
})

test("easeTourSlide and lerpBox interpolate endpoints and smooth ease-out curve", () => {
  expect(easeTourSlide(0)).toBe(0)
  expect(easeTourSlide(1)).toBe(1)
  expect(easeTourSlide(0.5)).toBeGreaterThan(0.8)
  expect(
    lerpBox(
      { x: 10, y: 20, width: 100, height: 40 },
      { x: 110, y: 220, width: 200, height: 80 },
      0.5,
    ),
  ).toEqual({ x: 60, y: 120, width: 150, height: 60 })
})

test("leftInset prevents desktop/tablet cards from covering the visible sidebar", () => {
  // At 1024px with a 264px sidebar and a mid-right target (x=540..900),
  // roomRight is too narrow and roomLeft ignoring the sidebar would place the card over x=156 (covering the sidebar!).
  // With leftInset=264, roomLeft is insufficient, so the card must stay >= 264 + 16 = 280.
  const layout = computeTourLayout({
    ...base,
    viewportWidth: 1024,
    viewportHeight: 860,
    leftInset: 264,
    target: { x: 540, y: 140, width: 360, height: 48 },
  })
  expect(layout.placement).not.toBe("left")
  expect(layout.x).toBeGreaterThanOrEqual(280)
})
