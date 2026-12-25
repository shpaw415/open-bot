export type Point = { x: number; y: number }
export type Size = { width: number; height: number }
export type Rect = Point & Size

// The model uses framebuffer pixels. Transform only the outer wrapper. noVNC
// expects coordinates relative to its own CSS canvas, even at fractional DPR.
export type Viewport = {
  screen: Size
  desktop: Size
  scale: number
  fit: number
  origin: Point
}

export function center({ width, height }: Size): Point {
  return { x: width / 2, y: height / 2 }
}

export function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n))
}

export function project(view: Viewport, p: Point): Point {
  return {
    x: view.origin.x + p.x * view.scale,
    y: view.origin.y + p.y * view.scale,
  }
}

export function unproject(view: Viewport, p: Point): Point {
  return {
    x: (p.x - view.origin.x) / view.scale,
    y: (p.y - view.origin.y) / view.scale,
  }
}

export function viewport(
  screen: Size,
  desktop: Size,
  zoom = 0,
  anchor = center(desktop),
  at = center(screen),
): Viewport {
  const fit = Math.min(
    screen.width / desktop.width,
    screen.height / desktop.height,
  )
  const scale = clamp(zoom, fit, Math.max(fit, 2))
  function axis(length: number, size: number, target: number, focus: number) {
    const spare = length - size * scale
    return spare >= 0 ? spare / 2 : clamp(target - focus * scale, spare, 0)
  }
  return {
    screen,
    desktop,
    scale,
    fit,
    origin: {
      x: axis(screen.width, desktop.width, at.x, anchor.x),
      y: axis(screen.height, desktop.height, at.y, anchor.y),
    },
  }
}

export function resize(old: Viewport, screen: Size, desktop: Size) {
  const anchor = unproject(old, center(old.screen))
  return viewport(screen, desktop, old.scale === old.fit ? 0 : old.scale, {
    x: (anchor.x / old.desktop.width) * desktop.width,
    y: (anchor.y / old.desktop.height) * desktop.height,
  })
}

export function visible(view: Viewport): Rect {
  const x = Math.max(0, view.origin.x)
  const y = Math.max(0, view.origin.y)
  return {
    x,
    y,
    width:
      Math.min(
        view.screen.width,
        view.origin.x + view.desktop.width * view.scale,
      ) - x,
    height:
      Math.min(
        view.screen.height,
        view.origin.y + view.desktop.height * view.scale,
      ) - y,
  }
}

export function region(view: Viewport): Rect {
  const area = visible(view)
  const top = unproject(view, area)
  return {
    x: top.x / view.desktop.width,
    y: top.y / view.desktop.height,
    width: area.width / (view.scale * view.desktop.width),
    height: area.height / (view.scale * view.desktop.height),
  }
}

export function pixel(view: Viewport, point: Point): Point {
  return {
    x: clamp(Math.floor(point.x), 0, view.desktop.width - 1),
    y: clamp(Math.floor(point.y), 0, view.desktop.height - 1),
  }
}

// Mouse packets target pixel centers so noVNC's integer truncation cannot
// round one pixel left or up at a fractional display scale.
export function displayPoint(point: Point, desktop: Size, canvas: Size): Point {
  return {
    x: ((Math.floor(point.x) + 0.5) * canvas.width) / desktop.width,
    y: ((Math.floor(point.y) + 0.5) * canvas.height) / desktop.height,
  }
}

export function wrapperTransform(view: Viewport, canvas: Rect) {
  const scale = (view.scale * view.desktop.width) / canvas.width
  return `translate(${view.origin.x - canvas.x * scale}px, ${view.origin.y - canvas.y * scale}px) scale(${scale})`
}

// Keep a small margin to see the target. The viewport clamps it at the
// desktop edges. This never moves the pointer or sends remote events.
export function reveal(view: Viewport, aim: Point) {
  const pos = project(view, aim)
  const constrain = (value: number, size: number) => {
    const margin = Math.min(32, size / 4)
    return clamp(value, margin, size - margin)
  }
  return viewport(view.screen, view.desktop, view.scale, aim, {
    x: constrain(pos.x, view.screen.width),
    y: constrain(pos.y, view.screen.height),
  })
}
