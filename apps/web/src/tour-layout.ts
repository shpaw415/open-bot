import type { Box } from "./tour-targets"

export type TourPlacement =
  | "right"
  | "left"
  | "below"
  | "above"
  | "floating"
  | "showcase"
  | "explore"
  | "sheet"

export type TourLayoutInput = {
  viewportWidth: number
  viewportHeight: number
  viewportOffsetTop: number
  target?: Box
  cardWidth: number
  cardHeight: number
  expanded: boolean
  showcase: boolean
  exploring: boolean
}

export type TourLayout = {
  x: number
  y: number
  maxHeight: number
  placement: TourPlacement
}

export const TOUR_WIDE_BREAKPOINT = 900
export const TOUR_DESKTOP_CARD_WIDTH = 364
export const TOUR_DEFAULT_CARD_HEIGHT = 320

const DESKTOP_MARGIN = 16
const FLOATING_INSET = 24
const TARGET_GAP = 20
const DESKTOP_MAX_HEIGHT = 520
const MIN_VERTICAL_SLOT = 300
const SHORT_VIEWPORT_HEIGHT = 720
const SHORT_MIN_VERTICAL_SLOT = 250

function sampleCurve(t: number, p1: number, p2: number) {
  const u = 1 - t
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t
}

function sampleCurveDerivative(t: number, p1: number, p2: number) {
  const u = 1 - t
  return 3 * u * u * p1 + 6 * u * t * (p2 - p1) + 3 * t * t * (1 - p2)
}

/** Matches CSS cubic-bezier(0.22, 1, 0.36, 1) for synchronized JS/CSS motion. */
export function easeTourSlide(progress: number) {
  if (progress <= 0) return 0
  if (progress >= 1) return 1
  const x1 = 0.22,
    y1 = 1,
    x2 = 0.36,
    y2 = 1
  let t = progress
  for (let i = 0; i < 6; i++) {
    const dx = sampleCurve(t, x1, x2) - progress
    if (Math.abs(dx) < 1e-5) break
    const slope = sampleCurveDerivative(t, x1, x2)
    if (Math.abs(slope) < 1e-6) break
    t = Math.max(0, Math.min(1, t - dx / slope))
  }
  return sampleCurve(t, y1, y2)
}

export function lerpBox(from: Box, to: Box, t: number): Box {
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    width: from.width + (to.width - from.width) * t,
    height: from.height + (to.height - from.height) * t,
  }
}

function clamp(value: number, min: number, max: number) {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

function clampBoxToViewport(box: Box, w: number, h: number) {
  const x1 = clamp(box.x, 0, w)
  const y1 = clamp(box.y, 0, h)
  const x2 = clamp(box.x + box.width, x1, w)
  const y2 = clamp(box.y + box.height, y1, h)
  return { x1, y1, x2, y2, width: x2 - x1, height: y2 - y1 }
}

export function computeTourLayout(input: TourLayoutInput): TourLayout {
  const w = Math.max(320, input.viewportWidth)
  const h = Math.max(240, input.viewportHeight)
  const offsetTop = Math.max(0, input.viewportOffsetTop)
  const wide = w >= TOUR_WIDE_BREAKPOINT
  const cw = wide
    ? Math.min(
        input.cardWidth > 0 ? input.cardWidth : TOUR_DESKTOP_CARD_WIDTH,
        Math.max(260, w - DESKTOP_MARGIN * 2),
      )
    : Math.max(240, w - 16)
  const measuredH =
    input.cardHeight > 0 ? input.cardHeight : TOUR_DEFAULT_CARD_HEIGHT

  if (!wide) {
    const maxHeight = input.expanded
      ? Math.max(200, Math.min(h - 16, Math.round(h * 0.82)))
      : Math.max(200, Math.min(h - 16, Math.max(240, Math.round(h * 0.49))))
    const effectiveH = Math.min(measuredH, maxHeight)
    const y = Math.max(
      offsetTop + 8,
      Math.round(offsetTop + h - 10 - effectiveH),
    )
    return { x: 8, y, maxHeight, placement: "sheet" }
  }

  const maxYFor = (height: number) =>
    Math.max(DESKTOP_MARGIN, h - height - DESKTOP_MARGIN)
  const maxX = Math.max(DESKTOP_MARGIN, w - cw - DESKTOP_MARGIN)

  if (input.showcase) {
    const maxHeight = Math.max(240, h - 24)
    const effectiveH = Math.min(measuredH, maxHeight)
    return {
      x: clamp(Math.round(w / 2 + 65), DESKTOP_MARGIN, maxX),
      y: clamp(
        Math.round((h - effectiveH) / 2),
        DESKTOP_MARGIN,
        maxYFor(effectiveH),
      ),
      maxHeight,
      placement: "showcase",
    }
  }

  if (input.exploring && !input.expanded) {
    const maxHeight = Math.min(360, Math.max(240, h - 96))
    const effectiveH = Math.min(measuredH, maxHeight)
    const targetLower =
      !!input.target && input.target.y + input.target.height / 2 > h / 2
    return {
      x: Math.max(DESKTOP_MARGIN, Math.round(w - cw - 20)),
      y: targetLower
        ? 76
        : Math.max(DESKTOP_MARGIN, Math.round(h - effectiveH - 20)),
      maxHeight,
      placement: "explore",
    }
  }

  const maxViewportH = Math.max(240, h - DESKTOP_MARGIN * 2)
  const baseMaxH = input.expanded
    ? Math.min(maxViewportH, Math.max(360, Math.round(h * 0.82)))
    : Math.min(maxViewportH, DESKTOP_MAX_HEIGHT)
  const minSlotH = Math.min(
    h < SHORT_VIEWPORT_HEIGHT ? SHORT_MIN_VERTICAL_SLOT : MIN_VERTICAL_SLOT,
    maxViewportH,
  )

  const clipped = input.target ? clampBoxToViewport(input.target, w, h) : null
  const hasVisibleTarget = !!clipped && clipped.width > 0 && clipped.height > 0

  if (!hasVisibleTarget || !clipped) {
    const effectiveH = Math.min(measuredH, baseMaxH)
    return {
      x: clamp(Math.round(w - cw - FLOATING_INSET), DESKTOP_MARGIN, maxX),
      y: clamp(
        Math.round(h - effectiveH - FLOATING_INSET),
        DESKTOP_MARGIN,
        maxYFor(effectiveH),
      ),
      maxHeight: baseMaxH,
      placement: "floating",
    }
  }

  const roomRight = w - clipped.x2 - TARGET_GAP - DESKTOP_MARGIN
  const roomLeft = clipped.x1 - TARGET_GAP - DESKTOP_MARGIN
  const roomBelow = h - clipped.y2 - TARGET_GAP - DESKTOP_MARGIN
  const roomAbove = clipped.y1 - TARGET_GAP - DESKTOP_MARGIN
  const centerX = clipped.x1 + clipped.width / 2
  const centerY = clipped.y1 + clipped.height / 2

  if (input.expanded) {
    const effectiveH = Math.min(measuredH, baseMaxH)
    const x =
      roomRight >= cw
        ? clamp(Math.round(clipped.x2 + TARGET_GAP), DESKTOP_MARGIN, maxX)
        : roomLeft >= cw
          ? clamp(
              Math.round(clipped.x1 - TARGET_GAP - cw),
              DESKTOP_MARGIN,
              maxX,
            )
          : roomBelow < minSlotH && roomAbove < minSlotH
            ? clamp(
                Math.round(clipped.x2 - cw - FLOATING_INSET),
                DESKTOP_MARGIN,
                maxX,
              )
            : clamp(Math.round(centerX - cw / 2), DESKTOP_MARGIN, maxX)
    const y = clamp(
      Math.round(centerY - effectiveH / 2),
      DESKTOP_MARGIN,
      maxYFor(effectiveH),
    )
    return { x, y, maxHeight: baseMaxH, placement: "floating" }
  }

  if (roomRight >= cw) {
    const effectiveH = Math.min(measuredH, baseMaxH)
    return {
      x: clamp(Math.round(clipped.x2 + TARGET_GAP), DESKTOP_MARGIN, maxX),
      y: clamp(
        Math.round(centerY - effectiveH / 2),
        DESKTOP_MARGIN,
        maxYFor(effectiveH),
      ),
      maxHeight: baseMaxH,
      placement: "right",
    }
  }

  if (roomLeft >= cw) {
    const effectiveH = Math.min(measuredH, baseMaxH)
    return {
      x: clamp(Math.round(clipped.x1 - TARGET_GAP - cw), DESKTOP_MARGIN, maxX),
      y: clamp(
        Math.round(centerY - effectiveH / 2),
        DESKTOP_MARGIN,
        maxYFor(effectiveH),
      ),
      maxHeight: baseMaxH,
      placement: "left",
    }
  }

  const fitsBelow = roomBelow >= minSlotH
  const fitsAbove = roomAbove >= minSlotH
  if (fitsBelow && (!fitsAbove || centerY <= h / 2 || roomBelow >= roomAbove)) {
    const maxHeight = Math.min(
      baseMaxH,
      Math.max(minSlotH, Math.floor(roomBelow)),
    )
    const effectiveH = Math.min(measuredH, maxHeight)
    return {
      x: clamp(Math.round(centerX - cw / 2), DESKTOP_MARGIN, maxX),
      y: clamp(
        Math.round(clipped.y2 + TARGET_GAP),
        DESKTOP_MARGIN,
        maxYFor(effectiveH),
      ),
      maxHeight,
      placement: "below",
    }
  }

  if (fitsAbove) {
    const maxHeight = Math.min(
      baseMaxH,
      Math.max(minSlotH, Math.floor(roomAbove)),
    )
    const effectiveH = Math.min(measuredH, maxHeight)
    return {
      x: clamp(Math.round(centerX - cw / 2), DESKTOP_MARGIN, maxX),
      y: clamp(
        Math.round(clipped.y1 - TARGET_GAP - effectiveH),
        DESKTOP_MARGIN,
        maxYFor(effectiveH),
      ),
      maxHeight,
      placement: "above",
    }
  }

  // Full-page / large targets where no side has comfortable clearance:
  // float comfortably inside the lower-right of the target area with full height.
  const effectiveH = Math.min(measuredH, baseMaxH)
  return {
    x: clamp(
      Math.round(clipped.x2 - cw - FLOATING_INSET),
      DESKTOP_MARGIN,
      Math.max(DESKTOP_MARGIN, w - cw - FLOATING_INSET),
    ),
    y: clamp(
      Math.round(h - effectiveH - FLOATING_INSET),
      DESKTOP_MARGIN,
      maxYFor(effectiveH),
    ),
    maxHeight: baseMaxH,
    placement: "floating",
  }
}
