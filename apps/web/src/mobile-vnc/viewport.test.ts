import { expect, test } from "bun:test"
import {
  center,
  displayPoint,
  project,
  region,
  resize,
  reveal,
  unproject,
  viewport,
  visible,
  wrapperTransform,
} from "./viewport"

const phone = { width: 360, height: 650 }
const desktop = { width: 1920, height: 1200 }

test("Fit centers the visible pixels and excludes both gutters", () => {
  const view = viewport(phone, desktop)
  expect(view.scale).toBe(0.1875)
  expect(visible(view)).toEqual({ x: 0, y: 212.5, width: 360, height: 225 })
  expect(region(view)).toEqual({ x: 0, y: 0, width: 1, height: 1 })
  expect(wrapperTransform(view, { x: 16, y: 8, width: 960, height: 600 })).toBe(
    "translate(-6px, 209.5px) scale(0.375)",
  )
})

test("25 points at Fit, Read and 2x project to the same noVNC pixels at fractional scale", () => {
  const canvas = { width: 722.4, height: 451.5 }
  for (const scale of [0, 1, 2]) {
    for (const x of [0, 100, 951, 1324, 1919]) {
      for (const y of [0, 63, 648, 828, 1199]) {
        const aim = { x, y }
        const view = viewport(phone, desktop, scale, aim)
        const surface = project(view, { x: x + 0.5, y: y + 0.5 })
        const q = displayPoint(unproject(view, surface), desktop, canvas)
        expect(Math.floor((q.x * desktop.width) / canvas.width)).toBe(x)
        expect(Math.floor((q.y * desktop.height) / canvas.height)).toBe(y)
      }
    }
  }
})

test("pinch keeps the remote point under a moving midpoint and resize keeps its normalized center", () => {
  const old = viewport(phone, desktop, 1)
  const anchor = unproject(old, { x: 80, y: 152 })
  const at = { x: 110, y: 160 }
  const enlarged = viewport(phone, desktop, 4, anchor, at)
  expect(enlarged.scale).toBe(2)
  expect(project(enlarged, anchor)).toEqual(at)
  const rotated = resize(
    enlarged,
    { width: 680, height: 328 },
    { width: 960, height: 600 },
  )
  const previous = unproject(enlarged, center(phone))
  const next = unproject(rotated, center(rotated.screen))
  expect(next.x).toBeCloseTo(previous.x / 2)
  expect(next.y).toBeCloseTo(previous.y / 2)
  expect(region(reveal(rotated, { x: 10_000, y: 10_000 })).x).toBeCloseTo(
    1 - region(rotated).width,
  )
})
