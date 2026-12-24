import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { StreamEvent } from "./chat-view"
import { persistConversationEvent } from "./conversation-store"
import { readUnread, subscribeUnread } from "./notify"

export function useMobile(breakpoint = 899): boolean {
  const [mobile, setMobile] = useState(
    () => typeof window !== "undefined" && window.innerWidth <= breakpoint,
  )
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${breakpoint}px)`)
    const update = () => setMobile(query.matches)
    update()
    query.addEventListener("change", update)
    return () => query.removeEventListener("change", update)
  }, [breakpoint])
  return mobile
}

/** True while the viewport is at most `max` px wide (inclusive). */
export function useViewportBelow(max: number): boolean {
  return useMobile(max)
}

/** The small-screen breakpoint, reused for panes (see below). */
export const NARROW_PANE_MAX = 899

/**
 * True when a measured pane width fits only the small-screen layout.
 * 0 means "not measured yet" and is never narrow — until the first
 * measurement lands, the viewport flags keep deciding.
 */
export function isNarrowPane(width: number, max = NARROW_PANE_MAX): boolean {
  return width > 0 && width <= max
}

/**
 * The element's own width, tracked live. In the global split screen a
 * view's pane can be phone-narrow while the window stays wide, so
 * space-driven layout must key on the pane, not `window.innerWidth`
 * (which `useMobile` reads). Returns the ref to attach and the width
 * in px (0 until measured). `clientWidth` includes padding, so an
 * inner padding change at the breakpoint cannot feed back into the
 * measured width and oscillate. The first measurement lands before the
 * browser paints, so a pane that starts narrow never flashes the wide
 * layout; `initial` stands in for that unmeasured first render — pass a
 * width already known from props (a pane's styled width) and the layout
 * is right even there.
 */
export function useElementWidth<T extends HTMLElement>(
  initial = 0,
): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null)
  const [width, setWidth] = useState(initial)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () =>
      setWidth((current) =>
        current === el.clientWidth ? current : el.clientWidth,
      )
    update()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update)
      return () => window.removeEventListener("resize", update)
    }
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

/** Gap between the chat and the side panes sharing its row (`gap: 1` on
 * the pane row in Workspace.tsx). It belongs to neither side. */
export const PANE_ROW_GAP = 8

/**
 * Width the chat column keeps when side panes (council, preview, file,
 * screen) share its row: the row minus what the panes occupy. The
 * workspace's own width says nothing about it — a wide window with the
 * council pane dragged large leaves the chat phone-narrow — so the
 * chat's format keys on this number (`isNarrowPane`), exactly like a
 * narrow split pane does. 0 means "not measured yet".
 */
export function chatColumnWidth(
  rowWidth: number,
  sidePanesWidth: number,
): number {
  if (rowWidth <= 0) return 0
  if (sidePanesWidth <= 0) return rowWidth
  return Math.max(0, rowWidth - sidePanesWidth - PANE_ROW_GAP)
}

export function useUnreadThreads(): ReadonlySet<string> {
  const [ids, setIds] = useState(
    () =>
      new Set(
        typeof localStorage === "undefined" ? [] : readUnread(localStorage),
      ),
  )
  useEffect(() => {
    const sync = () => setIds(new Set(readUnread(localStorage)))
    sync()
    return subscribeUnread(sync)
  }, [])
  return ids
}

export function usePath(path: string, setPath: (next: string) => void) {
  useEffect(() => {
    const onPop = () => setPath(location.pathname)
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [setPath])
  void path
}

export type EventStream = {
  /** True only while the socket is open and the desktop's event stream is up. */
  live: boolean
  /**
   * Times the stream came back after being live (0 until the first
   * reconnect). Effects that catch up on a reconnect key on this, not on
   * `live`: the first connection of a mount must not re-run the load the
   * mount effects just started.
   */
  reconnects: number
  subscribe: (listener: (event: StreamEvent) => void) => () => void
}

type StreamListener = (event: StreamEvent) => void

type StreamInstance = {
  listeners: Set<StreamListener>
  /** This consumer's stream was live since it was last enabled. */
  liveBefore: boolean
  notify: (live: boolean) => void
}

// The first enabled consumer opens /api/events and the last one closes it.
const streamInstances = new Set<StreamInstance>()
const stream = {
  socket: null as WebSocket | null,
  timer: null as ReturnType<typeof setTimeout> | null,
  attempt: 0,
  connected: false,
  upstream: false,
  live: false,
  lastFrame: 0,
  watchdog: null as ReturnType<typeof setInterval> | null,
}

// The hub pings every 30 seconds. A mobile suspend/network change can
// leave a socket OPEN forever without firing close; retire that socket.
function streamRecover() {
  if (!streamInstances.size || document.hidden) return
  if (stream.socket && Date.now() - stream.lastFrame > 90_000) {
    streamRetire()?.close()
  }
  if (!stream.socket) {
    if (stream.timer) clearTimeout(stream.timer)
    stream.timer = null
    streamConnect()
  }
}

function streamSetLive(live: boolean) {
  if (stream.live === live) return
  stream.live = live
  for (const instance of streamInstances) {
    instance.notify(live)
  }
}

type SocketEvent = { type: string; properties: Record<string, unknown> }
type SocketLifecycle = {
  onOpen?: () => void
  onClose?: () => void
  onUiEvent?: (event: SocketEvent) => void
  onDraftEvent?: (event: SocketEvent) => void
}

const socketSubscribers = new Set<SocketLifecycle>()

// Drafts must release in-flight requests and renderers must revoke sharing
// before any replacement opens, even when the browser never reports close.
function streamRetire() {
  const socket = stream.socket
  if (!socket) return
  stream.socket = null
  socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
  stream.connected = false
  stream.upstream = false
  streamSetLive(false)
  for (const sub of [...socketSubscribers]) {
    try {
      sub.onClose?.()
    } catch {}
  }
  return socket
}

export function subscribeEventSocket(handlers: SocketLifecycle): () => void {
  socketSubscribers.add(handlers)
  if (isEventSocketOpen()) {
    try {
      handlers.onOpen?.()
    } catch {}
  }
  return () => {
    socketSubscribers.delete(handlers)
  }
}

export function sendEventSocket(frame: {
  type: string
  properties: Record<string, unknown>
}): boolean {
  const socket = stream.socket
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  try {
    socket.send(JSON.stringify(frame))
    return true
  } catch {
    return false
  }
}

export function getEventSocketBufferedAmount(): number {
  return stream.socket?.bufferedAmount ?? 0
}

export function isEventSocketOpen(): boolean {
  return stream.connected && stream.socket?.readyState === WebSocket.OPEN
}

function streamDispatch(raw: string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
  const event = parsed as { type?: unknown; properties?: unknown }
  if (typeof event.type !== "string") return
  const type = event.type
  if (type === "ping") return
  if (type.startsWith("ui.")) {
    const props =
      event.properties &&
      typeof event.properties === "object" &&
      !Array.isArray(event.properties)
        ? (event.properties as Record<string, unknown>)
        : {}
    for (const sub of [...socketSubscribers]) {
      try {
        sub.onUiEvent?.({ type, properties: props })
      } catch {}
    }
    return
  }
  if (type.startsWith("drafts.")) {
    const props =
      event.properties &&
      typeof event.properties === "object" &&
      !Array.isArray(event.properties)
        ? (event.properties as Record<string, unknown>)
        : {}
    for (const sub of [...socketSubscribers]) {
      try {
        sub.onDraftEvent?.({ type, properties: props })
      } catch {}
    }
    return
  }
  if (type === "opencode.up" && !stream.upstream) {
    stream.upstream = true
    streamSetLive(stream.connected && stream.upstream)
  }
  if (type === "opencode.down" && stream.upstream) {
    stream.upstream = false
    streamSetLive(stream.connected && stream.upstream)
  }
  if (
    stream.upstream === false &&
    (type.startsWith("message.") || type.startsWith("session."))
  ) {
    stream.upstream = true
    streamSetLive(stream.connected && stream.upstream)
  }
  persistConversationEvent({ type, properties: event.properties })
  for (const instance of streamInstances) {
    for (const listener of [...instance.listeners]) {
      try {
        listener({ type, properties: event.properties })
      } catch {
        // a broken listener must not break the stream
      }
    }
  }
}

function streamRetry() {
  if (!streamInstances.size || stream.socket || stream.timer) return
  stream.timer = setTimeout(
    streamConnect,
    Math.min(1000 * 2 ** stream.attempt, 30_000),
  )
  stream.attempt += 1
}

function streamConnect() {
  stream.timer = null
  if (!streamInstances.size || stream.socket) return
  const protocol = location.protocol === "https:" ? "wss" : "ws"
  let socket: WebSocket
  try {
    socket = new WebSocket(`${protocol}://${location.host}/api/events`)
  } catch {
    // A synchronous failure must still let the hook register its cleanup.
    streamRetry()
    return
  }
  stream.socket = socket
  stream.lastFrame = Date.now()
  socket.onopen = () => {
    if (stream.socket !== socket) return
    stream.attempt = 0
    stream.connected = true
    streamSetLive(stream.connected && stream.upstream)
    for (const sub of [...socketSubscribers]) {
      try {
        sub.onOpen?.()
      } catch {}
    }
  }
  socket.onmessage = (message) => {
    if (stream.socket !== socket) return
    stream.lastFrame = Date.now()
    if (typeof message.data === "string") streamDispatch(message.data)
  }
  socket.onerror = () => {
    if (stream.socket === socket) socket.close()
  }
  socket.onclose = () => {
    if (stream.socket !== socket) return
    streamRetire()
    streamRetry()
  }
}

function streamAttach(instance: StreamInstance) {
  streamInstances.add(instance)
  if (streamInstances.size > 1) return
  stream.attempt = 0
  streamConnect()
  // Only an actual wake or network change should bypass reconnect backoff.
  stream.watchdog = setInterval(() => {
    if (!stream.timer) streamRecover()
  }, 15_000)
  window.addEventListener("online", streamRecover)
  document.addEventListener("visibilitychange", streamRecover)
}

function streamDetach(instance: StreamInstance) {
  streamInstances.delete(instance)
  if (streamInstances.size) return
  if (stream.timer) clearTimeout(stream.timer)
  if (stream.watchdog) clearInterval(stream.watchdog)
  stream.watchdog = null
  window.removeEventListener("online", streamRecover)
  document.removeEventListener("visibilitychange", streamRecover)
  stream.timer = null
  streamRetire()?.close()
}

export function useEventStream(enabled: boolean): EventStream {
  const [live, setLive] = useState(false)
  const [reconnects, setReconnects] = useState(0)
  const listeners = useRef(new Set<StreamListener>())
  const instance = useRef<StreamInstance | null>(null)
  instance.current ??= {
    listeners: listeners.current,
    liveBefore: false,
    notify: (value) => {
      setLive(value)
      if (!value) return
      if (instance.current?.liveBefore) setReconnects((count) => count + 1)
      else if (instance.current) instance.current.liveBefore = true
    },
  }
  const self = instance.current

  useEffect(() => {
    if (!enabled) {
      self.liveBefore = false
      self.notify(false)
      return
    }
    streamAttach(self)
    self.notify(stream.live)
    return () => {
      self.liveBefore = false
      streamDetach(self)
    }
  }, [enabled, self])

  const subscribe = useCallback((listener: StreamListener) => {
    listeners.current.add(listener)
    return () => {
      listeners.current.delete(listener)
    }
  }, [])

  return { live, reconnects, subscribe }
}

/**
 * Runs `task` once, a moment after `enabled` turns true: for loads the
 * first screen does not show (a picker's catalog, a reference list), so
 * they never share the first load's connections with what the reader is
 * waiting for. The latest `task` runs; re-renders never re-arm the timer.
 */
export function useSettledTask(
  task: () => void,
  enabled: boolean,
  delayMs = 1500,
) {
  const saved = useRef(task)
  saved.current = task
  useEffect(() => {
    if (!enabled) return
    const timer = setTimeout(() => saved.current(), delayMs)
    return () => clearTimeout(timer)
  }, [enabled, delayMs])
}

/** Collapse bursts of stream events into a single trailing callback. */
export function useDebounced<A extends unknown[]>(
  callback: (...args: A) => void,
  delay: number,
): (...args: A) => void {
  const latest = useRef(callback)
  latest.current = callback
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  return useCallback(
    (...args: A) => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = null
        latest.current(...args)
      }, delay)
    },
    [delay],
  )
}
