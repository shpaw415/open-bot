import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import Stack from "@shpaw415/mui-lite/Stack"
import { act, StrictMode, useEffect } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import {
  chatColumnWidth,
  isNarrowPane,
  PANE_ROW_GAP,
  subscribeEventSocket,
  useElementWidth,
  useEventStream,
} from "./hooks"
import { ThreadDraftSyncClient } from "./thread-draft-sync"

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

/** A pane whose styled width is known before it is ever measured. */
function SeededProbe({ initial }: { initial: number }) {
  const [ref, width] = useElementWidth<HTMLDivElement>(initial)
  return (
    <div ref={ref}>
      <span data-testid="w">{width}</span>
      <span data-testid="narrow">{String(isNarrowPane(width))}</span>
    </div>
  )
}

/** The workspace pane row: the chat, then one box holding side panes. */
function PaneRowProbe() {
  const [rowRef, rowWidth] = useElementWidth<HTMLDivElement>()
  const [sideRef, sideWidth] = useElementWidth<HTMLDivElement>()
  const chatWidth = chatColumnWidth(rowWidth, sideWidth)
  return (
    <div ref={rowRef} data-role="row">
      <div data-role="chat">chat</div>
      <div ref={sideRef} data-role="side">
        council
      </div>
      <span data-testid="chat-width">{chatWidth}</span>
      <span data-testid="chat-narrow">{String(isNarrowPane(chatWidth))}</span>
    </div>
  )
}

class FakeSocket {
  static sockets: FakeSocket[] = []
  static OPEN = 1
  readyState = 0
  sent: { type: string; properties: Record<string, unknown> }[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  get closed() {
    return this.readyState === 3
  }
  constructor(_url: string) {
    FakeSocket.sockets.push(this)
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
  open() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
    this.sendEvent("opencode.up")
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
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

describe("shared event stream", () => {
  let originalSocket: typeof WebSocket
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    jest.useFakeTimers()
    originalSocket = globalThis.WebSocket
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    FakeSocket.sockets = []
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    globalThis.WebSocket = originalSocket
    jest.useRealTimers()
  })
  const render = (node: React.ReactNode) => act(async () => root.render(node))
  const advance = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms)
    })
  const text = (id: string) =>
    container.querySelector(`[data-testid="${id}"]`)?.textContent

  test("wake retires a silent socket, notifies subscribers and replays an unacknowledged draft", async () => {
    await render(
      <StrictMode>
        <StreamProbe />
        <StreamProbe />
      </StrictMode>,
    )
    const drafts = new ThreadDraftSyncClient("user", { storage: null })
    const events: string[] = []
    const unsubscribe = subscribeEventSocket({
      onClose: () => events.push("close"),
      onOpen: () => events.push("open"),
    })
    drafts.start()
    try {
      const first = lastSocket()
      await act(async () => first.open())
      expect(text("live")).toBe("true")
      drafts.upsertLocal("d_pending", { text: "first" }, { immediate: true })
      expect(first.sent.at(-1)?.type).toBe("drafts.upsert")
      drafts.upsertLocal("d_pending", { text: "latest" }, { immediate: true })
      const lateClose = first.onclose
      const lateMessage = first.onmessage
      await advance(91_000)
      await act(async () => {
        window.dispatchEvent(new Event("online"))
      })
      expect(first.closed).toBe(true)
      expect(text("live")).toBe("false")
      const recovered = lastSocket()
      expect(recovered).not.toBe(first)
      await act(async () => recovered.open())
      expect(recovered.sent).toMatchObject([
        {
          type: "drafts.sync",
          properties: {
            mutations: [{ draft: { id: "d_pending", text: "latest" } }],
          },
        },
      ])
      await act(async () => {
        lateClose?.()
        lateMessage?.({ data: JSON.stringify({ type: "drafts.reset" }) })
      })
      expect(drafts.get("d_pending")?.text).toBe("latest")
      expect(text("live")).toBe("true")
      await render(
        <StrictMode>
          <StreamProbe />
        </StrictMode>,
      )
      expect(recovered.closed).toBe(false)
      expect(events).toEqual(["open", "close", "open"])
      await render(null)
      expect(recovered.closed).toBe(true)
      expect(events).toEqual(["open", "close", "open", "close"])
      await advance(120_000)
      expect(lastSocket()).toBe(recovered)
    } finally {
      unsubscribe()
      drafts.stop()
    }
  })

  test("a synchronous socket failure retries only while mounted", async () => {
    let attempts = 0
    globalThis.WebSocket = class {
      constructor() {
        attempts++
        throw new Error("WebSocket unavailable")
      }
    } as unknown as typeof WebSocket
    await render(<StreamProbe />)
    expect(text("live")).toBe("false")
    await advance(3000)
    expect(attempts).toBe(3)
    await render(null)
    await advance(120_000)
    expect(attempts).toBe(3)
  })

  test("watchdog respects backoff through ten minutes of failed connections, online retries immediately", async () => {
    await render(<StreamProbe />)
    await advance(2000)
    // Fail each attempt, starting two seconds off the watchdog tick.
    for (let second = 0; second < 600; second++) {
      const socket = lastSocket()
      if (!socket.closed) socket.close()
      jest.advanceTimersByTime(1000)
    }
    // Initial connection, 1/2/4/8/16-second retries, then every 30 seconds.
    expect(FakeSocket.sockets).toHaveLength(24)
    window.dispatchEvent(new Event("online"))
    expect(FakeSocket.sockets).toHaveLength(25)
    await advance(30_000)
    expect(FakeSocket.sockets).toHaveLength(25)
    lastSocket().close()
    await render(null)
    await advance(120_000)
    expect(FakeSocket.sockets).toHaveLength(25)
  })

  test("reconnects counts re-connections only: the first connect of a mount is not one", async () => {
    await render(<ReconnectProbe enabled />)
    const first = lastSocket()
    expect(text("live")).toBe("false")
    await act(async () => first.open())
    expect(text("live")).toBe("true")
    expect(text("reconnects")).toBe("0")

    // A drop and a recovery is one re-connection.
    await act(async () => first.close())
    expect(text("live")).toBe("false")
    expect(text("reconnects")).toBe("0")
    await advance(1000)
    expect(FakeSocket.sockets).toHaveLength(2)
    const second = lastSocket()
    expect(second).not.toBe(first)
    await act(async () => second.open())
    expect(text("reconnects")).toBe("1")

    // Disabled (desktop asleep) and enabled again: the stream was live
    // before, but this is that consumer's first connection since.
    await render(<ReconnectProbe enabled={false} />)
    expect(text("live")).toBe("false")
    await render(<ReconnectProbe enabled />)
    const third = lastSocket()
    expect(third).not.toBe(second)
    await act(async () => third.open())
    expect(text("live")).toBe("true")
    expect(text("reconnects")).toBe("1")

    await act(async () => third.close())
    await advance(1000)
    const fourth = lastSocket()
    await act(async () => fourth.open())
    expect(text("reconnects")).toBe("2")
  })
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

  test("an initial width stands in for the first, unmeasured render", () => {
    // Static markup runs no effect: this is the render before any
    // measurement, the one a styled width has to carry.
    const html = renderToStaticMarkup(<SeededProbe initial={420} />)
    expect(html).toContain('data-testid="w">420<')
    expect(html).toContain('data-testid="narrow">true<')
  })

  test("the element's real width replaces the initial one once measured", async () => {
    // Fullscreen drops the styled width; the measurement is what counts.
    const restore = stubWidths(() => 1600)
    const probe = await mountProbe(<SeededProbe initial={420} />)
    try {
      expect(probe.text("w")).toBe("1600")
      expect(probe.text("narrow")).toBe("false")
    } finally {
      await probe.unmount()
      restore()
    }
  })

  test("the measurement lands before the first paint", () => {
    // flushSync returns once the commit and whatever it flushed
    // synchronously are in the DOM — before any passive effect, which
    // React runs after the paint. So the measurement must not be one:
    // a page loaded with a narrow pane would flash the wide layout.
    const restore = stubWidths(() => 500)
    const actEnvironment = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      flushSync(() => root.render(<Probe />))
      expect(container.querySelector('[data-testid="w"]')?.textContent).toBe(
        "500",
      )
    } finally {
      flushSync(() => root.unmount())
      container.remove()
      ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = actEnvironment
      restore()
    }
  })
})

describe("chatColumnWidth", () => {
  test("without a side pane the chat keeps the whole row", () => {
    expect(chatColumnWidth(1400, 0)).toBe(1400)
  })

  test("subtracts the side panes and the gap between them and the chat", () => {
    // One 420px council pane: its 6px handle (2px inside each neighbour)
    // and the pane gap ride inside the side-panes box.
    expect(chatColumnWidth(1400, 430)).toBe(1400 - 430 - PANE_ROW_GAP)
  })

  test("crosses the mobile breakpoint exactly like a pane does", () => {
    const side = 430
    expect(isNarrowPane(chatColumnWidth(899 + side + PANE_ROW_GAP, side))).toBe(
      true,
    )
    expect(isNarrowPane(chatColumnWidth(900 + side + PANE_ROW_GAP, side))).toBe(
      false,
    )
  })

  test("never goes negative, and an unmeasured row stays unmeasured", () => {
    expect(chatColumnWidth(300, 900)).toBe(0)
    expect(chatColumnWidth(0, 430)).toBe(0)
    expect(isNarrowPane(chatColumnWidth(0, 0))).toBe(false)
  })
})

/** Script clientWidth per data-role; other elements read 0. Restores. */
function stubRoleWidths(widthOf: (role: string | null) => number): () => void {
  const proto = window.HTMLElement.prototype
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    proto,
    "clientWidth",
  )
  const originalRo = (globalThis as any).ResizeObserver
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return widthOf(this.getAttribute("data-role"))
    },
  })
  ;(globalThis as any).ResizeObserver = FakeResizeObserver
  return () => {
    if (originalDescriptor)
      Object.defineProperty(proto, "clientWidth", originalDescriptor)
    else delete (proto as any).clientWidth
    ;(globalThis as any).ResizeObserver = originalRo
  }
}

describe("the chat column of the pane row", () => {
  test("follows what the side panes take while the window stays put", async () => {
    const row = 2200
    let side = 0
    const restore = stubRoleWidths((role) =>
      role === "row" ? row : role === "side" ? side : 0,
    )
    const probe = await mountProbe(<PaneRowProbe />)
    const dragSidePanesTo = async (width: number) => {
      side = width
      await act(async () => {
        FakeResizeObserver.fire()
      })
      await flush()
    }
    try {
      // No side pane: the chat has the row to itself.
      expect(probe.text("chat-width")).toBe(String(row))
      expect(probe.text("chat-narrow")).toBe("false")

      // The council pane opens at its default width: still a wide chat.
      await dragSidePanesTo(430)
      expect(probe.text("chat-width")).toBe(String(row - 430 - PANE_ROW_GAP))
      expect(probe.text("chat-narrow")).toBe("false")

      // Dragged large: the chat column is phone-narrow on a wide window.
      await dragSidePanesTo(1300)
      expect(probe.text("chat-narrow")).toBe("true")

      // Dragged back: the desktop format returns with the width.
      await dragSidePanesTo(430)
      expect(probe.text("chat-narrow")).toBe("false")
    } finally {
      await probe.unmount()
      restore()
    }
  })
})
