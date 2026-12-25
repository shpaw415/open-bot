import { expect, test } from "bun:test"
import { TOUCH_ROLLOUT, viewerChoice } from "./choice"

test("compact touch devices start in the mobile viewer unless the user chose Classic", () => {
  for (const saved of [null, "", "invalid"]) {
    expect(viewerChoice(TOUCH_ROLLOUT, true, true, true, saved)).toEqual({
      available: true,
      enabled: true,
      ask: false,
    })
  }
  expect(viewerChoice(TOUCH_ROLLOUT, true, true, true, "classic")).toEqual({
    available: true,
    enabled: false,
    ask: false,
  })
  expect(viewerChoice(TOUCH_ROLLOUT, true, true, false, null).enabled).toBe(
    false,
  )
  expect(viewerChoice(TOUCH_ROLLOUT, true, true, false, "touch").enabled).toBe(
    true,
  )
})

test("staging is opt-in, a saved choice survives rotation, and off disables every touch entry", () => {
  expect(viewerChoice("offer", true, true, true, null)).toEqual({
    available: true,
    enabled: false,
    ask: true,
  })
  expect(viewerChoice("offer", true, true, false, "touch").enabled).toBe(true)
  expect(viewerChoice("off", true, true, true, "touch")).toEqual({
    available: false,
    enabled: false,
    ask: false,
  })
  expect(viewerChoice("auto", true, true, true, null).enabled).toBe(true)
  expect(viewerChoice("auto", true, true, true, "classic").enabled).toBe(false)
})

test("narrow mouse panes stay classic and hybrids can opt in", () => {
  expect(viewerChoice("auto", false, false, true, "touch").available).toBe(
    false,
  )
  expect(viewerChoice("auto", false, true, true, null).enabled).toBe(false)
  expect(viewerChoice("offer", false, true, false, "touch").enabled).toBe(true)
})
