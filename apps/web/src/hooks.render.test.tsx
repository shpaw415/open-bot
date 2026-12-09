import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import Stack from "@shpaw415/mui-lite/Stack"
import { act, StrictMode, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import { isNarrowPane, useElementWidth, useEventStream } from "./hooks"

/**
 * Pane-width contract behind the split-screen small view: a view hosted
 * in a narrow split pane must learn about *its own* width, never the
 * window's, so shrinking a pane (window untouched) still flips it to
 * the small-screen layout. The probe drives the real hook through a
 * stubbed ResizeObserver and a scripted clientWidth.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 20) {
  await act(async () => {
    await sleep(ms)
  })
}

type RoCallback = (entries: unknown[], observer: unknown) => void

class FakeResizeObserver {
  static callbacks = new Set<RoCallback>()
  #cb: RoCallback
  constructor(cb: RoCallback) {
    this.#cb = cb
    FakeResizeObserver.callbacks.add(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {
    FakeResizeObserver.callbacks.delete(this.#cb)
  }
  static fire() {
    for (const cb of [...FakeResizeObserver.callbacks]) cb([], {})
  }
}

function Probe() {
  const [ref, width] = useElementWidth<HTMLDivElement>()
  return (
    <div ref={ref}>
      <span data-testid="w">{width}</span>
      <span data-testid="narrow">{String(isNarrowPane(width))}</span>
    </div>
  )
}

/** The workspace root is a mui-lite Stack; its ref must reach the DOM. */
function StackProbe() {
  const [ref, width] = useElementWidth<HTMLDivElement>()
  return (
    <Stack ref={ref}>
      <span data-testid="w">{width}</span>
      <span data-testid="narrow">{String(isNarrowPane(width))}</span>
    </Stack>
  )
}

class FakeSocket {
  static sockets: FakeSocket[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  closed = false
  constructor(_url: string) {
    FakeSocket.sockets.push(this)
  }
  close() {
    this.closed = true
    this.onclose?.()
  }
  open() {
    this.onopen?.()
    this.sendEvent("opencode.up")
  }
  sendEvent(type: string) {
    this.onmessage?.({ data: JSON.stringify({ type }) })
  }
}

function StreamProbe() {
  const { live, subscribe } = useEventStream(true)
  useEffect(() => subscribe(() => {}), [subscribe])
  return <span data-testid="live">{String(live)}</span>
}

test("shared event stream reconnects after close and retires a silent half-open socket after wake", async () => {
  const originalSocket = globalThis.WebSocket
  const originalNow = Date.now
  let clock = originalNow()
  Date.now = () => clock
  ;(globalThis as any).WebSocket = FakeSocket
  FakeSocket.sockets = []
  const probe = await mountProbe(<StreamProbe />)
  try {
    const socket = lastSocket()
    await act(async () => socket.open())
    expect(probe.text("live")).toBe("true")
    await act(async () => socket.close())
    expect(probe.text("live")).toBe("false")
    const before = FakeSocket.sockets.length
    await flush(1100)
    expect(FakeSocket.sockets.length).toBe(before + 1)
    const reconnected = lastSocket()
    await act(async () => reconnected.open())
    expect(probe.text("live")).toBe("true")
    clock += 91_000
    await act(async () => {
      window.dispatchEvent(new Event("online"))
    })
    expect(reconnected.closed).toBe(true)
    expect(probe.text("live")).toBe("false")
    const recovered = lastSocket()
    expect(recovered).not.toBe(reconnected)
    await act(async () => recovered.open())
    expect(probe.text("live")).toBe("true")
  } finally {
    await probe.unmount()
    Date.now = originalNow
    globalThis.WebSocket = originalSocket
  }
})

function lastSocket(): FakeSocket {
  const socket = FakeSocket.sockets.at(-1)
  if (!socket) throw new Error("the stream opened no socket")
  return socket
}

function ReconnectProbe({ enabled }: { enabled: boolean }) {
  const { live, reconnects } = useEventStream(enabled)
  return (
    <>
      <span data-testid="live">{String(live)}</span>
      <span data-testid="reconnects">{reconnects}</span>
    </>
  )
}

test("reconnects counts re-connections only: the first connect of a mount is not one", async () => {
  const originalSocket = globalThis.WebSocket
  ;(globalThis as any).WebSocket = FakeSocket
  FakeSocket.sockets = []
  const container = document.createElement("div")
  document.body.appendChild(container)
  let root: Root | null = null
  await act(async () => {
    root = createRoot(container)
    root.render(<ReconnectProbe enabled />)
  })
  const text = (id: string) =>
    container.querySelector(`[data-testid="${id}"]`)?.textContent
  try {
    const first = lastSocket()
    expect(text("live")).toBe("false")
    await act(async () => first.open())
    expect(text("live")).toBe("true")
    expect(text("reconnects")).toBe("0")

    // A drop and a recovery is one re-connection.
    await act(async () => first.close())
    expect(text("reconnects")).toBe("0")
    await flush(1100)
    const second = lastSocket()
    expect(second).not.toBe(first)
    await act(async () => second.open())
    expect(text("reconnects")).toBe("1")

    // Disabled (desktop asleep) and enabled again: the stream was live
    // before, but this is that consumer's first connection since.
    await act(async () => root?.render(<ReconnectProbe enabled={false} />))
    expect(text("live")).toBe("false")
    await act(async () => root?.render(<ReconnectProbe enabled />))
    const third = lastSocket()
    expect(third).not.toBe(second)
    await act(async () => third.open())
    expect(text("live")).toBe("true")
    expect(text("reconnects")).toBe("1")

    await act(async () => third.close())
    await flush(1100)
    const fourth = lastSocket()
    await act(async () => fourth.open())
    expect(text("reconnects")).toBe("2")
  } finally {
    await act(async () => root?.unmount())
    container.remove()
    globalThis.WebSocket = originalSocket
  }
})

/** Script every element's clientWidth and the ResizeObserver. Restores. */
function stubWidths(getWidth: () => number): () => void {
  const proto = window.HTMLElement.prototype
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    proto,
    "clientWidth",
  )
  const originalRo = (globalThis as any).ResizeObserver
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get: getWidth,
  })
  ;(globalThis as any).ResizeObserver = FakeResizeObserver
  return () => {
    if (originalDescriptor)
      Object.defineProperty(proto, "clientWidth", originalDescriptor)
    else delete (proto as any).clientWidth
    ;(globalThis as any).ResizeObserver = originalRo
  }
}

async function mountProbe(node: React.ReactNode = <Probe />) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  let root: Root | null = null
  await act(async () => {
    root = createRoot(container)
    root.render(<StrictMode>{node}</StrictMode>)
  })
  await flush(10)
  return {
    text: (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent,
    async unmount() {
      await act(async () => root?.unmount())
      container.remove()
    },
  }
}

describe("isNarrowPane", () => {
  test("matches the mobile breakpoint, inclusive", () => {
    expect(isNarrowPane(899)).toBe(true)
    expect(isNarrowPane(900)).toBe(false)
    expect(isNarrowPane(320)).toBe(true)
    expect(isNarrowPane(1600)).toBe(false)
  })

  test("unmeasured (0) is not narrow — the viewport decides until measured", () => {
    expect(isNarrowPane(0)).toBe(false)
  })
})

describe("useElementWidth", () => {
  test("reports the element's width and tracks pane resizes", async () => {
    let fakeWidth = 1200
    const restore = stubWidths(() => fakeWidth)
    const probe = await mountProbe()
    try {
      // Wide pane on a wide window: desktop layout.
      expect(probe.text("w")).toBe("1200")
      expect(probe.text("narrow")).toBe("false")

      // The split divider shrinks the pane; the window never moves.
      fakeWidth = 540
      await act(async () => {
        FakeResizeObserver.fire()
      })
      await flush()
      expect(probe.text("w")).toBe("540")
      expect(probe.text("narrow")).toBe("true")

      // Widening back across the breakpoint restores the desktop layout.
      fakeWidth = 900
      await act(async () => {
        FakeResizeObserver.fire()
      })
      await flush()
      expect(probe.text("w")).toBe("900")
      expect(probe.text("narrow")).toBe("false")
    } finally {
      await probe.unmount()
      restore()
    }
  })

  test("measures through the mui-lite Stack the workspace root uses", async () => {
    const restore = stubWidths(() => 500)
    const probe = await mountProbe(<StackProbe />)
    try {
      expect(probe.text("w")).toBe("500")
      expect(probe.text("narrow")).toBe("true")
    } finally {
      await probe.unmount()
      restore()
    }
  })
})
