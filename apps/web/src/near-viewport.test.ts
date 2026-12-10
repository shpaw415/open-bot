import { describe, expect, test } from "bun:test"
import { isNear, NEAR_MARGIN_PX } from "./near-viewport"

// A 900px viewport holding a 617px chat log under a 152px header, with
// the shell's layout boxes (overflow hidden) around the log.
const viewport = { top: 0, bottom: 900, left: 0, right: 1440 }
const log = { top: 152, bottom: 769, left: 280, right: 1140 }
const shell = { top: 64, bottom: 900, left: 0, right: 1440 }
const outer = { box: shell, scroll: false, outer: true }
const scroll = { box: log, scroll: true, outer: false }
const image = (top: number, height = 513) => ({
  top,
  bottom: top + height,
  left: 300,
  right: 1120,
})

describe("isNear", () => {
  test("a visible image is near, and so is one a scroll away inside the log", () => {
    expect(isNear(image(200), [scroll, outer], viewport, NEAR_MARGIN_PX)).toBe(
      true,
    )
    expect(isNear(image(-318), [scroll, outer], viewport, NEAR_MARGIN_PX)).toBe(
      true,
    )
    // Its bottom (-323) is still inside the log's box grown by the margin.
    expect(isNear(image(-836), [scroll, outer], viewport, NEAR_MARGIN_PX)).toBe(
      true,
    )
  })

  test("an image further than the margin is left alone", () => {
    expect(
      isNear(image(-1354), [scroll, outer], viewport, NEAR_MARGIN_PX),
    ).toBe(false)
    expect(isNear(image(1500), [scroll, outer], viewport, NEAR_MARGIN_PX)).toBe(
      false,
    )
    expect(isNear(image(200), [scroll, outer], viewport, 0)).toBe(true)
    // A partly visible image counts at margin zero; a hidden one does not.
    expect(isNear(image(-318), [scroll, outer], viewport, 0)).toBe(true)
    expect(isNear(image(-600), [scroll, outer], viewport, 0)).toBe(false)
  })

  test("the margin follows what the user can see, not the raw viewport", () => {
    // The log runs past the shell's bottom edge: 869 + 600 is inside the
    // scroll container's reach, but outside the seen box grown by the
    // margin (800 + 600).
    const tallLog = { ...log, bottom: 869 }
    const lowShell = { ...shell, bottom: 800 }
    const clippers = [
      { box: tallLog, scroll: true, outer: false },
      { box: lowShell, scroll: false, outer: true },
    ]
    expect(isNear(image(1380, 10), clippers, viewport, NEAR_MARGIN_PX)).toBe(
      true,
    )
    expect(isNear(image(1450, 10), clippers, viewport, NEAR_MARGIN_PX)).toBe(
      false,
    )
    // With the viewport as the only limit it is inside the margin.
    expect(
      isNear(image(1450, 10), [clippers[0]], viewport, NEAR_MARGIN_PX),
    ).toBe(true)
  })

  test("an overflow-hidden box between the image and its scroll container clips with no margin", () => {
    const bubble = {
      box: { top: 152, bottom: 400, left: 300, right: 800 },
      scroll: false,
      outer: false,
    }
    expect(
      isNear(image(380), [bubble, scroll, outer], viewport, NEAR_MARGIN_PX),
    ).toBe(true)
    expect(
      isNear(image(420), [bubble, scroll, outer], viewport, NEAR_MARGIN_PX),
    ).toBe(false)
  })

  test("a hidden element is never near", () => {
    expect(
      isNear(
        { top: 200, bottom: 200, left: 300, right: 300 },
        [scroll, outer],
        viewport,
        NEAR_MARGIN_PX,
      ),
    ).toBe(false)
  })

  test("the margin applies sideways too, and stops at its edge", () => {
    const beside = { top: 200, bottom: 400, left: 1200, right: 1400 }
    expect(isNear(beside, [scroll, outer], viewport, NEAR_MARGIN_PX)).toBe(true)
    const far = { top: 200, bottom: 400, left: 1750, right: 1900 }
    expect(isNear(far, [scroll, outer], viewport, NEAR_MARGIN_PX)).toBe(false)
  })
})
