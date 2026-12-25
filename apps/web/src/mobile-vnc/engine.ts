import { observeFrame, RemoteInput, validText } from "./bridge"
import { type Gesture, Gestures, inside } from "./gestures"
import type { Engine, EngineOptions, EngineState, Mode } from "./types"
import {
  center,
  clamp,
  displayPoint,
  type Point,
  pixel,
  project,
  type Rect,
  region,
  resize,
  reveal,
  unproject,
  type Viewport,
  viewport,
  visible,
  wrapperTransform,
} from "./viewport"

export { validText }

export function createEngine(options: EngineOptions): Engine {
  const { frame, surface, wrapper, cursor, onManual, onCommit } = options
  const gestures = new Gestures()
  const consumed = new Set<number>()
  let view: Viewport | undefined
  let canvas: HTMLCanvasElement | undefined
  let bounds: Rect | undefined
  let aim: Point = { x: 0, y: 0 }
  let clicked: Point | undefined
  let beforeKeyboard: Viewport | undefined
  let proposal: Point | undefined
  let input: RemoteInput | undefined
  let current = () => false
  let status: EngineState["status"] = "connecting"
  let mode: Mode = "inspect"
  let writable = false
  let disposed = false
  let motion = 0
  let moving = false
  let wheel = 0
  let measuring = 0
  let dropAt = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let previous = ""
  // The connection alone is insufficient. Include the first measurable
  // framebuffer and host viewport in the deadline.
  let deadline = setTimeout(failed, 20_000)
  let detach = () => {}

  function draw() {
    if (disposed) return
    // Only pan the presentation during review. Declining or interrupting a
    // proposal restores the user's viewport without changing their target.
    const shown =
      view && proposal ? reveal(view, assistPixel(view, proposal)) : view
    const show =
      status === "ready" && mode !== "inspect" && writable && !proposal
    cursor.hidden = !show
    if (shown && bounds) {
      wrapper.style.transform = wrapperTransform(shown, bounds)
      if (show) {
        const p = project(shown, {
          x: Math.floor(aim.x) + 0.5,
          y: Math.floor(aim.y) + 0.5,
        })
        cursor.style.left = `${p.x}px`
        cursor.style.top = `${p.y}px`
      }
    }
    const state: EngineState = {
      status,
      mode,
      writable,
      dragging: !!dropAt,
      zoom: view ? view.scale / view.fit : 1,
      region: shown ? region(shown) : undefined,
      dragSeconds: dropAt
        ? Math.max(0, Math.ceil((dropAt - performance.now()) / 1000))
        : undefined,
    }
    const signature = JSON.stringify(state)
    if (signature !== previous) {
      previous = signature
      options.onChange(state)
    }
  }

  function discardMovement() {
    cancelAnimationFrame(motion)
    moving = false
    wheel = motion = 0
  }

  function stopMotion() {
    discardMovement()
    dropAt = 0
    clearInterval(timer)
    input?.neutral()
  }

  function cancel() {
    gestures.reset()
    stopMotion()
    draw()
  }

  function lock() {
    writable = false
    mode = "inspect"
    beforeKeyboard = undefined
    clicked = undefined
    proposal = undefined
    gestures.reset()
    stopMotion()
    input?.lock()
    draw()
  }

  function failed() {
    if (disposed || status === "error") return
    clearTimeout(deadline)
    status = "error"
    lock()
    detach()
    options.onDisconnect()
  }

  function measured() {
    if (!view || !bounds || !canvas) return false
    const rect = canvas.getBoundingClientRect()
    const screen = surface.getBoundingClientRect()
    return (
      canvas.width === view.desktop.width &&
      canvas.height === view.desktop.height &&
      screen.width === view.screen.width &&
      screen.height === view.screen.height &&
      rect.left === bounds.x &&
      rect.top === bounds.y &&
      rect.width === bounds.width &&
      rect.height === bounds.height
    )
  }

  function allowed() {
    return (
      !disposed &&
      status === "ready" &&
      !document.hidden &&
      current() &&
      options.canDrive() &&
      measured()
    )
  }

  function centerAim(v: Viewport) {
    return pixel(v, unproject(v, center(v.screen)))
  }

  function orient(v: Viewport) {
    view = v
    if (!inside(project(v, aim), visible(v))) aim = centerAim(v)
    draw()
  }

  function sync() {
    if (disposed) return
    if (canvas && !measured()) schedule()
    if (!view || !input || !allowed()) {
      if (writable || input?.writable) lock()
      else draw()
      return
    }
    if (!input.unlock()) return failed()
    if (!writable) {
      gestures.reset()
      writable = true
      mode = "pointer"
      if (view.scale === view.fit) view = viewport(view.screen, view.desktop, 1)
      aim = centerAim(view)
    }
    draw()
  }

  // Flush input to the old instance before detaching it. A disconnected
  // bridge is terminal until the host explicitly reloads the viewer.
  function interrupted() {
    if (disposed) return
    if (!current()) return failed()
    const notify = writable
    lock()
    if (notify) options.onDisconnect()
  }

  function canSend() {
    if (!writable || !input) return false
    // Resume after ResizeObserver reports stable dimensions. A changing
    // toolbar or soft keyboard is not a transport failure.
    if (current() && !measured()) {
      schedule()
      return false
    }
    if (input.writable && allowed()) return true
    interrupted()
    return false
  }

  function pointer(mask: number) {
    if (!view || !bounds || !canSend()) return false
    if (input?.pointer(displayPoint(aim, view.desktop, bounds), mask))
      return true
    interrupted()
    return false
  }

  function wheelStep(direction: number) {
    return pointer(direction < 0 ? 8 : 16) && pointer(0)
  }

  function flush() {
    cancelAnimationFrame(motion)
    motion = 0
    if (moving) {
      moving = false
      pointer(dropAt ? 1 : 0)
    }
    const steps = clamp(Math.trunc(wheel / 40), -3, 3)
    wheel %= 40
    for (let i = 0; i < Math.abs(steps); i++) {
      if (!wheelStep(steps)) break
    }
    draw()
  }

  function move(dx: number, dy: number) {
    if (!view || !canSend()) return
    aim = {
      x: clamp(aim.x + dx, 0, view.desktop.width - 1),
      y: clamp(aim.y + dy, 0, view.desktop.height - 1),
    }
    view = reveal(view, aim)
    if (dropAt) dropAt = performance.now() + 10_000
    moving = true
    if (!motion) motion = requestAnimationFrame(flush)
  }

  function tap(action: Parameters<Engine["click"]>[0]) {
    if (!view || mode === "inspect" || !canSend()) return
    flush()
    if (dropAt) {
      if (action === "drop") {
        const sent = pointer(0)
        stopMotion()
        if (sent) onCommit()
        draw()
      }
      return
    }
    if (action === "drop") return
    if (action === "drag") {
      if (!pointer(1)) return
      dropAt = performance.now() + 10_000
      timer = setInterval(() => {
        if (!canSend()) return
        if (performance.now() >= dropAt) cancel()
        else draw()
      }, 250)
      draw()
      return
    }
    for (let i = 0; i < (action === "double" ? 2 : 1); i++) {
      if (!pointer(action === "right" ? 4 : 1) || !pointer(0)) return
      clicked = aim
      onCommit()
    }
  }

  function apply(g?: Gesture) {
    if (!g || !view) return
    const { screen, desktop, scale } = view
    switch (g.kind) {
      case "cancel":
        stopMotion()
        draw()
        break
      case "pinch":
        orient(
          viewport(
            screen,
            desktop,
            scale * g.factor,
            unproject(view, g.from),
            g.to,
          ),
        )
        break
      case "move":
        if (mode === "inspect") {
          const focus = center(screen)
          orient(
            viewport(screen, desktop, scale, unproject(view, focus), {
              x: focus.x + g.dx,
              y: focus.y + g.dy,
            }),
          )
        } else if (mode === "scroll") {
          wheel -= g.dy
          if (!motion) motion = requestAnimationFrame(flush)
        } else {
          const gain = clamp(1 + (g.speed - 0.4) * 1.5, 1, 3) / scale
          move(g.dx * gain, g.dy * gain)
        }
        break
      case "tap":
        if (mode === "inspect" && scale === view.fit) {
          orient(viewport(screen, desktop, 1, unproject(view, g.at)))
        } else if (mode === "pointer" && !dropAt) tap("left")
        break
      case "end":
        flush()
        wheel = 0
        break
    }
  }

  function assistPixel(v: Viewport, p: Point) {
    return pixel(v, {
      x: (p.x * (v.desktop.width - 1)) / 1000,
      y: (p.y * (v.desktop.height - 1)) / 1000,
    })
  }

  function interruptedAssist() {
    if (disposed) return true
    const reviewing = !!proposal
    if (!onManual() && !reviewing) return false
    proposal = undefined
    cancel()
    return true
  }

  function touch(event: PointerEvent) {
    const id = event.pointerId
    if (consumed.has(id)) {
      if (event.type !== "pointermove" && event.type !== "pointerdown")
        consumed.delete(id)
      return
    }
    if (!view || status !== "ready") return
    const rect = surface.getBoundingClientRect()
    const pos = { x: event.clientX - rect.left, y: event.clientY - rect.top }
    const area = visible(view)
    if (event.type === "pointerdown") {
      if (event.button !== 0) return
      event.preventDefault()
      try {
        surface.setPointerCapture(id)
      } catch {
        cancel()
        return
      }
      if (consumed.size || interruptedAssist()) {
        consumed.add(id)
        return
      }
      apply(gestures.down(id, pos, event.timeStamp, area))
    } else if (event.type === "pointermove") {
      apply(gestures.move(id, pos, event.timeStamp, area))
    } else if (event.type === "pointerup") {
      apply(gestures.up(id, pos, event.timeStamp, area))
    } else apply(gestures.lost(id))
  }

  function measure() {
    measuring = 0
    if (disposed || !canvas || status === "error") return
    if (!current()) return failed()
    const desktop = { width: canvas.width, height: canvas.height }
    const area = surface.getBoundingClientRect()
    const screen = { width: area.width, height: area.height }
    const rect = canvas.getBoundingClientRect()
    if (
      !(
        desktop.width &&
        desktop.height &&
        screen.width &&
        screen.height &&
        rect.width &&
        rect.height
      )
    ) {
      if (status === "ready") {
        status = "connecting"
        deadline = setTimeout(failed, 20_000)
      }
      // Do not reuse the previous good measurements. An identical size
      // when the viewer returns must still run the authorization check.
      bounds = undefined
      lock()
      return
    }
    const width = `${desktop.width}px`,
      height = `${desktop.height}px`
    if (frame.style.width !== width || frame.style.height !== height) {
      frame.style.width = wrapper.style.width = width
      frame.style.height = wrapper.style.height = height
      schedule()
      return
    }
    if (
      Math.abs(rect.height - (rect.width * desktop.height) / desktop.width) > 1
    ) {
      return failed()
    }
    const old = view
    if (
      old &&
      old.screen.width === screen.width &&
      old.screen.height === screen.height &&
      old.desktop.width === desktop.width &&
      old.desktop.height === desktop.height &&
      bounds?.x === rect.left &&
      bounds.y === rect.top &&
      bounds.width === rect.width &&
      bounds.height === rect.height
    ) {
      if (!writable) sync()
      return
    }
    gestures.reset()
    // The compact Drop toolbar may expand the image as soon as a drag
    // starts. Keep the button down across this local-only layout change.
    if (
      old &&
      old.desktop.width === desktop.width &&
      old.desktop.height === desktop.height
    ) {
      discardMovement()
    } else {
      stopMotion()
    }
    bounds = {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    }
    view = old ? resize(old, screen, desktop) : viewport(screen, desktop)
    if (old) {
      aim = pixel(view, {
        x: (aim.x * desktop.width) / old.desktop.width,
        y: (aim.y * desktop.height) / old.desktop.height,
      })
    }
    if (beforeKeyboard || dropAt)
      view = reveal(view, dropAt ? aim : (clicked ?? aim))
    if (!old || !inside(project(view, aim), visible(view)))
      aim = centerAim(view)
    clearTimeout(deadline)
    status = "ready"
    sync()
  }

  function schedule() {
    if (!disposed && !measuring) measuring = requestAnimationFrame(measure)
  }

  const events = [
    "pointerdown",
    "pointermove",
    "pointerup",
    "pointercancel",
    "lostpointercapture",
  ] as const
  const prevent = (e: Event) => e.preventDefault()
  for (const name of events) surface.addEventListener(name, touch)
  surface.addEventListener("contextmenu", prevent)
  wrapper.style.transformOrigin = "0 0"
  cursor.hidden = true
  const observer = new ResizeObserver(schedule)
  observer.observe(surface)
  detach = observeFrame(
    frame,
    (element, rfb, valid) => {
      canvas = element
      current = valid
      input = new RemoteInput(rfb, allowed)
      observer.observe(element)
      schedule()
    },
    failed,
  )

  return {
    sync,
    cancel,
    dispose() {
      disposed = true
      clearTimeout(deadline)
      lock()
      detach()
      observer.disconnect()
      cancelAnimationFrame(measuring)
      for (const name of events) surface.removeEventListener(name, touch)
      surface.removeEventListener("contextmenu", prevent)
    },
    mode(next) {
      if (interruptedAssist()) return
      if (!view || (next !== "inspect" && !canSend())) return
      cancel()
      if (next === "pointer" && mode === "inspect") aim = centerAim(view)
      mode = next
      draw()
    },
    view(action) {
      if (interruptedAssist()) return
      if (!view) return
      cancel()
      const { screen, desktop, scale } = view
      const zoom =
        action === "fit"
          ? 0
          : action === "read"
            ? 1
            : scale * (action === "in" ? 1.5 : 1 / 1.5)
      orient(
        viewport(
          screen,
          desktop,
          zoom,
          mode === "inspect" ? unproject(view, center(screen)) : aim,
        ),
      )
    },
    nudge(dx, dy) {
      if (interruptedAssist()) return
      if (!view || !Number.isFinite(dx) || !Number.isFinite(dy)) return
      if (mode !== "inspect") move(dx, dy)
      else {
        const { screen, desktop, scale } = view
        const c = center(screen)
        orient(
          viewport(screen, desktop, scale, unproject(view, c), {
            x: c.x - (dx * screen.width) / 4,
            y: c.y - (dy * screen.height) / 4,
          }),
        )
      }
    },
    click(action) {
      if (interruptedAssist()) return
      tap(action)
    },
    scroll(direction) {
      if (interruptedAssist()) return
      if (mode !== "inspect" && !dropAt) {
        flush()
        wheelStep(direction)
      }
    },
    key(action) {
      if (interruptedAssist()) return false
      if (!canSend() || !input) return false
      cancel()
      if (input.key(action)) return true
      interrupted()
      return false
    },
    type(text) {
      if (!validText(text)) return "invalid"
      if (interruptedAssist()) return "interrupted"
      if (!canSend() || !input) return "interrupted"
      cancel()
      const result = input.text(text)
      if (result === "interrupted") interrupted()
      return result
    },
    keyboard(open) {
      if (!view) return
      cancel()
      if (open) {
        if (interruptedAssist()) return
        beforeKeyboard ??= view
        orient(reveal(view, clicked ?? aim))
      } else if (beforeKeyboard) {
        orient(resize(beforeKeyboard, view.screen, view.desktop))
        beforeKeyboard = undefined
      }
    },
    previewPoint(x, y) {
      if (disposed || !view) return
      if (x === undefined || y === undefined) proposal = undefined
      else if (canSend() && Number.isFinite(x) && Number.isFinite(y))
        proposal = { x, y }
      draw()
    },
    assistPoint(x, y) {
      proposal = undefined
      if (!view || !canSend() || !Number.isFinite(x) || !Number.isFinite(y))
        return
      cancel()
      aim = assistPixel(view, { x, y })
      orient(reveal(view, aim))
    },
  }
}
