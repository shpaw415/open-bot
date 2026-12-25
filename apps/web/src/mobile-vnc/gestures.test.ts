import { expect, test } from "bun:test"
import { Gestures } from "./gestures"

const area = { x: 0, y: 100, width: 360, height: 225 }
const p = { x: 25, y: 200 }
const q = { x: 125, y: 200 }

test("jitter is inert during double tap and long presses do nothing", () => {
  const g = new Gestures()
  for (let n = 0; n < 2; n++) {
    g.down(n, p, 0, area)
    expect(g.move(n, { ...p, x: 32 }, 35, area)).toBeUndefined()
    expect(g.up(n, p, 100, area)).toEqual({ kind: "tap", at: p })
    expect(g.lost(n)).toBeUndefined()
  }
  g.down(1, p, 0, area)
  expect(g.up(1, p, 301, area)?.kind).toBe("end")
})

test("slop is subtracted once and crossing it cancels a tap even after returning", () => {
  const g = new Gestures()
  g.down(1, p, 0, area)
  expect(g.move(1, q, 100, area)).toMatchObject({ kind: "move", dx: 92, dy: 0 })
  expect(g.move(1, { ...p, x: 445 }, 101, area)).toMatchObject({ dx: 235 })
  expect(g.move(1, { ...p, x: 350 }, 102, area)).toMatchObject({ dx: -10 })
  expect(g.up(1, p, 180, area)?.kind).toBe("end")
})

test("gutter starts, excursions and cancellation never click", () => {
  const g = new Gestures()
  const gutter = { x: 100, y: 99 }
  const edge = { x: 100, y: 100 }
  g.down(1, gutter, 0, area)
  expect(g.move(1, p, 10, area)).toBeUndefined()
  expect(g.up(1, edge, 20, area)?.kind).toBe("end")
  g.down(2, edge, 30, area)
  g.move(2, gutter, 40, area)
  expect(g.up(2, edge, 50, area)?.kind).toBe("end")
  g.down(3, p, 60, area)
  expect(g.lost(3)).toEqual({ kind: "cancel" })
  expect(g.up(3, p, 70, area)).toBeUndefined()
})

test("pinch cancels drag, consumes trailing fingers and aborts on a third contact", () => {
  const g = new Gestures()
  g.down(1, p, 0, area)
  expect(g.down(2, q, 1, area)?.kind).toBe("cancel")
  expect(g.move(2, { ...q, x: 225 }, 2, area)).toEqual({
    kind: "pinch",
    factor: 2,
    from: { x: 75, y: 200 },
    to: { x: 125, y: 200 },
  })
  g.up(2, q, 3, area)
  expect(g.move(1, q, 4, area)).toBeUndefined()
  expect(g.up(1, p, 5, area)?.kind).toBe("end")
  g.down(1, p, 10, area)
  g.down(2, q, 11, area)
  expect(g.down(3, p, 12, area)?.kind).toBe("cancel")
  g.up(3, p, 13, area)
  expect(g.move(2, p, 14, area)).toBeUndefined()
})
