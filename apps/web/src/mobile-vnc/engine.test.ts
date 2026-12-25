import { expect, jest, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { Rfb } from "./bridge"
import { createEngine } from "./engine"
import type { EngineState } from "./types"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })

const tick = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

async function fixture(zero = false) {
  const surface = document.createElement("div")
  const wrapper = document.createElement("div")
  const cursor = document.createElement("div")
  const frame = document.createElement("iframe")
  surface.append(wrapper, cursor)
  Object.defineProperty(frame, "isConnected", {
    get: () => wrapper.isConnected,
  })
  document.body.append(surface)
  const doc = document.implementation.createHTMLDocument("viewer")
  const canvas = doc.createElement("canvas")
  canvas.width = 1920
  canvas.height = 1200
  const holder = doc.createElement("div")
  holder.id = "noVNC_container"
  holder.append(canvas)
  doc.body.append(holder)
  const src = "http://localhost/desktop/view/vnc.html?view_only=1"
  Object.defineProperty(doc, "URL", { value: src })
  const moves: number[][] = []
  const keys: number[] = []
  const rfb: Rfb = {
    _rfbConnectionState: "connected",
    scaleViewport: true,
    resizeSession: false,
    _canvas: canvas,
    viewOnly: true,
    focusOnClick: true,
    _sendMouse: (...args) => {
      moves.push(args)
    },
    sendKey: (key) => {
      keys.push(key)
    },
  }
  const UI = { rfb }
  Object.defineProperties(frame, {
    src: { value: src },
    contentDocument: { value: doc },
    contentWindow: { value: { UI } },
  })
  const screen = new DOMRect(10, 20, 360, 640)
  surface.getBoundingClientRect = () => screen
  surface.setPointerCapture = () => {}
  canvas.getBoundingClientRect = () =>
    zero ? new DOMRect() : new DOMRect(0, 0, 1920, 1200)
  const events = {
    interrupt: false,
    canDrive: false,
    commits: 0,
    disconnected: 0,
  }
  let state: EngineState
  const engine = createEngine({
    surface,
    wrapper,
    cursor,
    frame,
    canDrive: () => events.canDrive,
    onManual: () => {
      const stop = events.interrupt
      events.interrupt = false
      return stop
    },
    onCommit: () => events.commits++,
    onDisconnect: () => events.disconnected++,
    onChange: (value) => {
      state = value
    },
  })
  function touch(type: string, pointerId: number, x = 100, y = 320) {
    surface.dispatchEvent(
      new PointerEvent(type, { clientX: x, clientY: y, pointerId, button: 0 }),
    )
  }
  function drive() {
    events.canDrive = true
    engine.sync()
    expect(state.writable).toBe(true)
  }
  function cleanup() {
    engine.dispose()
    surface.remove()
  }
  // The zero-size test controls the clock. Bun 1.5 also freezes animation
  // frames under fake timers, so that test advances them with the deadline.
  if (!zero) {
    await tick()
    await tick()
    await tick()
  }
  return {
    UI,
    moves,
    keys,
    events,
    rfb,
    screen,
    engine,
    cursor,
    touch,
    drive,
    cleanup,
    state: () => state,
  }
}

test("view-only inspection, precise double tap, wheel and drag use one verified RFB", async () => {
  const h = await fixture()
  try {
    expect(h.state().status).toBe("ready")
    h.touch("pointerdown", 1)
    h.touch("pointerup", 1)
    expect(h.state().zoom).toBeGreaterThan(1)
    expect(h.engine.type("test")).toBe("interrupted")
    h.engine.click("left")
    expect(h.moves).toEqual([])
    h.drive()
    expect(h.cursor.hidden).toBe(false)
    for (let n = 0; n < 2; n++) {
      h.touch("pointerdown", 1)
      h.touch("pointermove", 1, 105)
      h.touch("pointerup", 1, 104)
    }
    expect(h.moves[0]).toEqual(h.moves[2])
    expect(h.moves.map((p) => p[2])).toEqual([1, 0, 1, 0])
    h.engine.mode("scroll")
    h.touch("pointerdown", 1)
    h.touch("pointermove", 1, 100, 268)
    h.touch("pointerup", 1, 100, 268)
    expect(h.moves.slice(-2).map((p) => p[2])).toEqual([16, 0])
    h.engine.mode("pointer")
    h.engine.click("drag")
    h.touch("pointerdown", 1)
    h.touch("pointermove", 1, 118)
    h.touch("pointerup", 1, 118)
    h.touch("lostpointercapture", 1)
    expect(h.state().dragging).toBe(true)
    h.engine.click("drop")
    expect(h.events.commits).toBe(3)
    expect(h.moves.slice(-3).map((p) => p[2])).toEqual([1, 1, 0])
    expect(h.engine.type("A")).toBe("sent")
    expect(h.keys).toEqual([65, 65])
  } finally {
    h.cleanup()
  }
})

test("local pinch cancels pending motion, neutralizes drag once and consumes the remaining finger", async () => {
  const h = await fixture()
  try {
    h.drive()
    h.engine.click("drag")
    h.touch("pointerdown", 1)
    h.touch("pointermove", 1, 118)
    h.touch("pointerdown", 2, 200)
    h.touch("pointermove", 2, 230)
    h.touch("pointerup", 2, 230)
    h.touch("pointerup", 1)
    await tick()
    expect(h.moves).toEqual([
      [960.5, 600.5, 1],
      [960.5, 600.5, 0],
    ])
    expect(h.events.commits).toBe(0)
    expect(h.state().dragging).toBe(false)
    expect(h.state().zoom).toBeGreaterThan(1920 / 360)
  } finally {
    h.cleanup()
  }
})

test("lost authorization discards queued moves and leaves no active keys or buttons", async () => {
  const h = await fixture()
  try {
    h.drive()
    h.engine.click("drag")
    h.engine.nudge(1, 1)
    h.events.canDrive = false
    h.engine.sync()
    await tick()
    expect(h.rfb.viewOnly).toBe(true)
    expect(h.moves.map((p) => p[2])).toEqual([1, 0])
    expect(h.state().mode).toBe("inspect")
    expect(h.engine.key("Enter")).toBe(false)
    expect(h.keys).toEqual([])
  } finally {
    h.cleanup()
  }
})

test("RFB replacement fails closed during a gesture, releases the old target and never unlocks its successor", async () => {
  const h = await fixture()
  try {
    h.drive()
    h.engine.click("drag")
    h.UI.rfb = { ...h.rfb, viewOnly: true }
    h.engine.click("drop")
    h.engine.sync()
    expect(h.state().status).toBe("error")
    expect(h.events.disconnected).toBe(1)
    expect(h.events.commits).toBe(0)
    expect(h.moves.map((p) => p[2])).toEqual([1, 0])
    expect(h.rfb.viewOnly).toBe(true)
    expect(h.UI.rfb.viewOnly).toBe(true)
  } finally {
    h.cleanup()
  }
})

test("a connected RFB with a permanently zero-size canvas times out without enabling input", async () => {
  jest.useFakeTimers()
  try {
    const h = await fixture(true)
    try {
      h.events.canDrive = true
      h.engine.sync()
      expect(h.rfb.viewOnly).toBe(true)
      jest.advanceTimersByTime(19_999)
      expect(h.state().status).toBe("connecting")
      expect(h.events.disconnected).toBe(0)
      jest.advanceTimersByTime(2)
      expect(h.state().status).toBe("error")
      expect(h.events.disconnected).toBe(1)
      h.engine.click("left")
      expect(h.moves).toEqual([])
    } finally {
      h.cleanup()
    }
  } finally {
    jest.useRealTimers()
  }
})

test("zero-size suspension neutralizes and an identical 360 by 640 layout recovers only if authorized", async () => {
  const h = await fixture()
  try {
    h.drive()
    h.engine.click("drag")
    for (const authorize of [true, false]) {
      h.screen.width = h.screen.height = 0
      h.engine.sync()
      await tick()
      expect(h.rfb.viewOnly).toBe(true)
      expect(h.state().writable).toBe(false)
      h.events.canDrive = authorize
      h.screen.width = 360
      h.screen.height = 640
      h.engine.sync()
      await tick()
      expect(h.state().status).toBe("ready")
      expect(h.state().writable).toBe(authorize)
      expect(h.rfb.viewOnly).toBe(!authorize)
    }
    expect(h.moves.map((p) => p[2])).toEqual([1, 0])
  } finally {
    h.cleanup()
  }
})

test("a preview pans reversibly, only Apply changes aim, and the gesture stopping Assist is consumed", async () => {
  const h = await fixture()
  try {
    h.drive()
    const region = h.state().region
    h.engine.previewPoint(995, 995)
    expect(h.state().region).not.toEqual(region)
    expect(h.cursor.hidden).toBe(true)
    h.engine.previewPoint()
    expect(h.state().region).toEqual(region)
    expect(h.cursor.hidden).toBe(false)
    h.engine.previewPoint(0, 0)
    h.events.interrupt = true
    h.touch("pointerdown", 1)
    h.touch("pointerdown", 2)
    h.touch("pointermove", 2, 150)
    h.touch("pointerup", 1)
    h.touch("pointerup", 2)
    expect(h.state().region).toEqual(region)
    expect(h.moves).toEqual([])
    h.events.interrupt = true
    h.touch("pointerdown", 1)
    h.touch("pointerup", 1)
    expect(h.moves).toEqual([])
    h.touch("pointerdown", 1)
    h.touch("pointerup", 1)
    expect(h.moves[0]).toEqual([960.5, 600.5, 1])
    h.engine.previewPoint(1000, 1000)
    h.engine.assistPoint(1000, 1000)
    h.engine.click("left")
    expect(h.moves[2]).toEqual([1919.5, 1199.5, 1])
  } finally {
    h.cleanup()
  }
})

test("unmount locks the RFB and invalidates old commands, scheduled moves and sync callbacks", async () => {
  const h = await fixture()
  h.drive()
  h.engine.click("drag")
  h.engine.nudge(1, 1)
  h.cleanup()
  h.engine.sync()
  h.engine.click("left")
  expect(h.engine.key("Enter")).toBe(false)
  await tick()
  expect(h.rfb.viewOnly).toBe(true)
  expect(h.moves.map((p) => p[2])).toEqual([1, 0])
  expect(h.keys).toEqual([])
})
