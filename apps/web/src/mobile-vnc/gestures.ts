import { clamp, type Point, type Rect } from "./viewport"

export type Gesture =
  | { kind: "tap"; at: Point }
  | { kind: "move"; dx: number; dy: number; speed: number }
  | { kind: "pinch"; from: Point; to: Point; factor: number }
  | { kind: "cancel" }
  | { kind: "end" }

const slop = 8
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const midpoint = (a: Point, b: Point) => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
})

export function inside(p: Point, area: Rect) {
  return (
    p.x >= area.x &&
    p.y >= area.y &&
    p.x < area.x + area.width &&
    p.y < area.y + area.height
  )
}

function edge(p: Point, area: Rect) {
  return {
    x: clamp(p.x, area.x, area.x + area.width),
    y: clamp(p.y, area.y, area.y + area.height),
  }
}

// No event or timer dependencies. Once a sequence became multi-touch or
// invalid, its trailing releases can never turn back into single taps.
export class Gestures {
  private points = new Map<number, Point>()
  private phase: "single" | "pinch" | "ignore" = "ignore"
  private start = { x: 0, y: 0 }
  private began = 0
  private moved = false
  private last = 0
  private tap = false

  down(id: number, p: Point, time: number, area: Rect): Gesture | undefined {
    if (this.points.has(id)) return
    this.points.set(id, p)
    if (this.points.size === 1) {
      this.tap = inside(p, area)
      this.phase = this.tap ? "single" : "ignore"
      this.start = p
      this.last = this.began = time
      this.moved = false
      return
    }
    const pinch =
      this.phase === "single" &&
      this.points.size === 2 &&
      [...this.points.values()].every((point) => inside(point, area))
    this.phase = pinch ? "pinch" : "ignore"
    return { kind: "cancel" }
  }

  move(id: number, p: Point, time: number, area: Rect): Gesture | undefined {
    const before = this.points.get(id)
    if (!before || this.phase === "ignore") return
    this.points.set(id, p)
    if (this.phase === "pinch") {
      const [a, b] = this.points.values()
      const other = a === p ? b : a
      const min = 4
      return {
        kind: "pinch",
        from: midpoint(before, other),
        to: midpoint(p, other),
        factor:
          Math.max(min, distance(p, other)) /
          Math.max(min, distance(before, other)),
      }
    }
    if (!inside(p, area)) this.tap = false
    const elapsed = Math.max(1, time - this.last)
    this.last = time
    let from = before
    if (!this.moved) {
      const travel = distance(this.start, p)
      if (travel <= slop) return
      this.moved = true
      this.tap = false
      from = {
        x: this.start.x + ((p.x - this.start.x) * slop) / travel,
        y: this.start.y + ((p.y - this.start.y) * slop) / travel,
      }
    }
    const start = edge(from, area),
      end = edge(p, area)
    const dx = end.x - start.x,
      dy = end.y - start.y
    if (dx || dy)
      return { kind: "move", dx, dy, speed: Math.hypot(dx, dy) / elapsed }
  }

  up(id: number, p: Point, time: number, area: Rect): Gesture | undefined {
    if (!this.points.delete(id)) return
    const tap =
      this.phase === "single" &&
      this.tap &&
      inside(p, area) &&
      distance(p, this.start) <= slop &&
      time - this.began <= 300
    this.phase = "ignore"
    return tap ? { kind: "tap", at: p } : { kind: "end" }
  }

  lost(id: number): Gesture | undefined {
    // Normal implicit capture loss follows up, which already removed the ID.
    if (!this.points.delete(id)) return
    this.phase = "ignore"
    return { kind: "cancel" }
  }

  reset() {
    this.points.clear()
    this.phase = "ignore"
  }
}
