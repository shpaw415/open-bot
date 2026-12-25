import type { Db } from "@open-bot/db"
import { HarnessSteps } from "./harness-steps"
import { trimDashboardEvent } from "./messages-trim"
import { type SessionBusyTracker, sessionBusyTracker } from "./session-busy"
import { revokeUiControlUser } from "./ui-control-hub"

export type EventsSocketData = {
  kind: "events"
  userId: string
  tabId?: string
  sessionTokenHash?: string
  sessionExpiresAt?: number
}

export function dashboardSessionCurrent(db: Db, data: EventsSocketData) {
  const now = Date.now()
  return (
    !!data.sessionTokenHash &&
    !!data.sessionExpiresAt &&
    data.sessionExpiresAt > now &&
    db.dashboardSessionActive(data.userId, data.sessionTokenHash, now)
  )
}

export type HubSocket = {
  readonly data?: unknown
  send(data: string): unknown
  close?(code?: number, reason?: string): void
}

export type HubEvent = { type: string; properties?: unknown }

export type ClientPresence = {
  visible: boolean
  focused: boolean
  tab: string
  sessionId: string
}

export type Upstream = { base: string; auth: string }

export type RoutedEvents = {
  generation: string
  current: () => boolean
  connect: (signal: AbortSignal) => Promise<{
    body: AsyncIterable<Uint8Array>
    close: () => void
  }>
}

const FORWARDED = new Set([
  "session.created",
  "session.updated",
  "session.deleted",
  "session.idle",
  "session.status",
  "session.error",
  "message.updated",
  "message.removed",
  "message.part.updated",
  "message.part.removed",
  "file.edited",
  "file.watcher.updated",
  // Not a dashboard event: the permission-asks observer rejects it (headless
  // sessions can never answer an ask); forwarding feeds that observer.
  "permission.asked",
])

const PING_MS = 30_000
const RETRY_MAX_MS = 15_000
// Background pumps (no dashboard attached) poll slowly — they only need to
// notice a started desktop within a minute and feed event observers.
const BACKGROUND_POLL_MS = 60_000

export function forwardable(type: unknown): boolean {
  return typeof type === "string" && FORWARDED.has(type)
}

/** Split an SSE byte stream into forwarded JSON events carried in `data:` lines. */
export function createSseParser(
  onEvent: (event: HubEvent) => void,
  delta?: (event: HubEvent) => void,
  maxFrame = Infinity,
) {
  let partial = ""
  let suffix = ""
  const handle = (raw: string) => {
    const data = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) =>
        line.startsWith("data: ") ? line.slice(6) : line.slice(5),
      )
      .join("\n")
    if (!data) return
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
    const event = parsed as HubEvent
    if (forwardable(event.type)) onEvent(event)
    else if (event.type === "message.part.delta") delta?.(event)
  }
  return {
    push(chunk: string) {
      // Only an unfinished separator can span chunks. Never rescan the
      // accumulated frame, or search the rest of a batch twice per event.
      const input = suffix + chunk
      const separator = /\r\n\r\n|\n\n/g
      let start = 0
      for (
        let match = separator.exec(input);
        match;
        match = separator.exec(input)
      ) {
        if (partial.length + match.index - start > maxFrame)
          throw Error("Event frame too large")
        const raw = partial + input.slice(start, match.index)
        partial = ""
        start = separator.lastIndex
        handle(raw)
      }
      const rest = input.slice(start)
      suffix = rest.endsWith("\r\n\r")
        ? "\r\n\r"
        : rest.endsWith("\r\n")
          ? "\r\n"
          : rest.endsWith("\n")
            ? "\n"
            : rest.endsWith("\r")
              ? "\r"
              : ""
      // A partial separator does not count towards the record size.
      const size = rest.length - suffix.length
      if (partial.length + size > maxFrame) throw Error("Event frame too large")
      partial += rest.slice(0, size)
    },
  }
}

type Pump = {
  source?: RoutedEvents
  keepAlive?: boolean
  harness: HarnessSteps
  sockets: Set<HubSocket>
  presence: Map<HubSocket, ClientPresence>
  abort: AbortController
  attempts: number
  up: boolean
  /** True once every dashboard socket left: the pump keeps running so
   * observers (plugin hooks, media capture) still see desktop events. */
  background: boolean
  retry: ReturnType<typeof setTimeout> | null
  wakeRetry: (() => void) | null
  ping: ReturnType<typeof setInterval> | null
}

/**
 * Fans a single upstream opencode `/event` SSE stream per user out to every
 * connected dashboard socket, and delivers in-process events (cron, notices).
 */
export class EventHub {
  private users = new Map<string, Pump>()
  private clients = new WeakMap<
    HubSocket,
    { userId: string; current?: () => boolean }
  >()

  constructor(
    private readonly resolve: (
      userId: string,
    ) => Promise<Upstream | RoutedEvents | null>,
    private readonly observe?: (userId: string, event: HubEvent) => void,
    private readonly observeDelta?: (userId: string, event: HubEvent) => void,
    private readonly busyTracker: SessionBusyTracker = sessionBusyTracker,
    private readonly onEmit?: (userId: string, event: HubEvent) => void,
    private readonly socketPolicy?: {
      authorize: (userId: string, socket: HubSocket) => boolean
      foregroundOnly: boolean
    },
  ) {}

  private nudge(pump: Pump) {
    if (pump.retry) {
      clearTimeout(pump.retry)
      pump.retry = null
    }
    const wake = pump.wakeRetry
    pump.wakeRetry = null
    wake?.()
  }

  private current(pump: Pump) {
    try {
      return !pump.source || pump.source.current() === true
    } catch {
      return false
    }
  }

  private allowed(userId: string, ws: HubSocket) {
    const client = this.clients.get(ws)
    if (client?.userId !== userId) return false
    try {
      if (
        (!client.current || client.current()) &&
        (!this.socketPolicy || this.socketPolicy.authorize(userId, ws))
      )
        return true
    } catch {}
    this.detach(ws)
    try {
      ws.close?.(1008, "session_revoked")
    } catch {}
    return false
  }

  private createPump(userId: string, background: boolean): Pump {
    const pump: Pump = {
      harness: new HarnessSteps(),
      sockets: new Set(),
      presence: new Map(),
      abort: new AbortController(),
      attempts: 0,
      up: false,
      background,
      keepAlive: background,
      retry: null,
      wakeRetry: null,
      ping: null,
    }
    this.users.set(userId, pump)
    return pump
  }

  attach(ws: HubSocket, userId: string, current?: () => boolean) {
    if (this.clients.has(ws)) this.detach(ws)
    this.clients.set(ws, { userId, current })
    if (!this.allowed(userId, ws)) return false
    const existing = this.users.get(userId)
    const pump = existing ?? this.createPump(userId, false)
    if (existing) {
      pump.background = false
      pump.attempts = 0
      this.nudge(pump)
    }
    pump.ping ??= setInterval(
      () => this.deliver(userId, { type: "ping" }),
      PING_MS,
    )
    pump.sockets.add(ws)
    try {
      ws.send(
        JSON.stringify({
          type: pump.up && this.current(pump) ? "opencode.up" : "opencode.down",
        }),
      )
    } catch {
      // socket already closed; its close handler detaches it
    }
    if (!existing) void this.stream(userId, pump)
    return true
  }

  detach(ws: HubSocket) {
    const client = this.clients.get(ws)
    if (!client) return
    this.clients.delete(ws)
    const { userId } = client
    const pump = this.users.get(userId)
    if (!pump?.sockets.delete(ws)) return
    pump.presence.delete(ws)
    if (pump.sockets.size) return
    if (pump.ping) clearInterval(pump.ping)
    pump.ping = null
    if (this.socketPolicy?.foregroundOnly && !pump.keepAlive) {
      this.stopPump(userId, pump)
      this.busyTracker.clearUser(userId)
      return
    }
    // Desktop observers still need events after the last tab disconnects.
    pump.background = true
    pump.attempts = 0
  }

  /** Record a dashboard tab's foreground/focus state so background push can skip active views. */
  updatePresence(
    userId: string,
    ws: HubSocket,
    input: {
      visible?: unknown
      focused?: unknown
      tab?: unknown
      sessionId?: unknown
    },
  ) {
    const pump = this.users.get(userId)
    if (!pump || !pump.sockets.has(ws) || !this.allowed(userId, ws)) return
    pump.presence.set(ws, {
      visible: input.visible === true,
      focused: input.focused === true,
      tab: typeof input.tab === "string" ? input.tab.slice(0, 32) : "",
      sessionId:
        typeof input.sessionId === "string"
          ? input.sessionId.slice(0, 160)
          : "",
    })
  }

  /** True if the user has at least one live focused & visible dashboard tab. */
  hasFocusedClient(userId: string): boolean {
    const pump = this.users.get(userId)
    if (!pump) return false
    for (const [ws, p] of pump.presence) {
      if (p.visible && p.focused && this.allowed(userId, ws)) return true
    }
    return false
  }

  /** True if the user is actively watching `sessionId` in a focused chat tab. */
  isWatchingSession(userId: string, sessionId: string): boolean {
    if (!sessionId) return false
    const pump = this.users.get(userId)
    if (!pump) return false
    for (const [ws, p] of pump.presence) {
      if (
        p.visible &&
        p.focused &&
        p.tab === "chat" &&
        p.sessionId === sessionId &&
        this.allowed(userId, ws)
      ) {
        return true
      }
    }
    return false
  }

  emit(userId: string, event: HubEvent) {
    try {
      this.onEmit?.(userId, event)
    } catch {
      // observers are best-effort; never block live fan-out
    }
    this.deliver(userId, event)
  }

  harnessSteps(userId: string) {
    const pump = this.users.get(userId)
    return pump && this.current(pump) ? pump.harness : undefined
  }

  private deliver(userId: string, event: HubEvent) {
    const pump = this.users.get(userId)
    if (!pump?.sockets.size) return
    // Socket payloads only — observers (plugin hooks, media capture) already
    // saw the raw event above and keep full content.
    this.broadcast(userId, pump, trimDashboardEvent(event))
  }

  private broadcast(userId: string, pump: Pump, event: HubEvent) {
    if (!pump.sockets.size) return
    const frame = JSON.stringify(event)
    for (const ws of [...pump.sockets]) {
      try {
        if (this.allowed(userId, ws)) ws.send(frame)
      } catch {
        // socket already closed; its close handler detaches it
      }
    }
  }

  /** Start (or keep) the upstream pump without a dashboard socket, so event
   * observers (plugin hooks, media capture) work even when nobody is
   * watching the dashboard. */
  ensurePump(userId: string) {
    const existing = this.users.get(userId)
    if (existing) {
      existing.keepAlive = true
      existing.attempts = 0
      this.nudge(existing)
      return
    }
    void this.stream(userId, this.createPump(userId, true))
  }

  /** Reconcile local observers at startup and after external desktop starts.
   * Never interrupt a connection, an in-flight lookup, or a dashboard. */
  reconcileBackground(userId: string, running: boolean): boolean {
    const pump = this.users.get(userId)
    if (!running) {
      if (pump?.retry && !pump.sockets.size) {
        this.stopPump(userId, pump)
        this.busyTracker.clearUser(userId)
      }
      return false
    }
    if (pump?.keepAlive) return false
    this.ensurePump(userId)
    return true
  }

  /** Full teardown (user deleted / desktop removed): stops the pump. */
  forget(userId: string) {
    revokeUiControlUser(userId)
    this.busyTracker.clearUser(userId)
    const pump = this.users.get(userId)
    if (!pump) return
    this.stopPump(userId, pump)
    for (const ws of [...pump.sockets]) {
      this.clients.delete(ws)
      try {
        ws.close?.(1008, "session_revoked")
      } catch {}
    }
    pump.sockets.clear()
    pump.presence.clear()
  }

  private stopPump(userId: string, pump: Pump) {
    this.users.delete(userId)
    if (pump.ping) clearInterval(pump.ping)
    pump.abort.abort()
    this.nudge(pump)
  }

  private async stream(userId: string, pump: Pump) {
    while (!pump.abort.signal.aborted) {
      let upstream: Upstream | RoutedEvents | null = null
      try {
        upstream = await this.resolve(userId)
      } catch {
        upstream = null
      }
      if (pump.abort.signal.aborted) return
      if (!upstream) {
        this.markDown(userId, pump)
        await this.wait(pump)
        continue
      }
      let connected = false
      const decoder = new TextDecoder()
      const route = "connect" in upstream ? upstream : null
      const check = () => {
        if (pump.abort.signal.aborted || (route && !route.current()))
          throw Error("Event source retired")
      }
      let close: (() => void) | undefined
      try {
        let body: AsyncIterable<Uint8Array> | null = null
        if ("connect" in upstream) {
          const stream = await upstream.connect(pump.abort.signal)
          close = stream.close
          check()
          if (pump.source?.generation !== upstream.generation) {
            pump.harness = new HarnessSteps()
            this.busyTracker.clearUser(userId)
          }
          pump.source = upstream
          body = stream.body
        } else {
          const response = await fetch(`${upstream.base}/event`, {
            headers: { authorization: upstream.auth },
            redirect: "error",
            signal: pump.abort.signal,
          })
          if (response.ok) body = response.body
          else void response.body?.cancel().catch(() => {})
        }
        if (body) {
          connected = true
          pump.attempts = 0
          this.markUp(userId, pump)
          const parser = createSseParser(
            (event) => {
              check()
              const enriched = this.busyTracker.observeEvent(userId, event)
              try {
                this.observe?.(userId, event)
              } catch {
                // observers are best-effort; forwarding never depends on them
              }
              this.deliver(userId, pump.harness.observe(enriched))
            },
            (event) => {
              check()
              try {
                this.observeDelta?.(userId, event)
              } catch {
                // delta observers are best-effort; never drop the stream
              }
              const activity = pump.harness.delta(event)
              if (activity) this.deliver(userId, activity)
            },
            route ? 1024 * 1024 : Infinity,
          )
          for await (const chunk of body) {
            check()
            parser.push(decoder.decode(chunk, { stream: true }))
          }
          const trailing = decoder.decode()
          if (trailing) parser.push(trailing)
        }
      } catch {
        if (pump.abort.signal.aborted) return
      } finally {
        close?.()
      }
      if (connected) pump.attempts = 0
      this.markDown(userId, pump)
      await this.wait(pump)
    }
  }

  private markUp(userId: string, pump: Pump) {
    if (pump.up) return
    pump.up = true
    this.broadcast(userId, pump, { type: "opencode.up" })
  }

  private markDown(userId: string, pump: Pump) {
    if (!pump.up) return
    pump.up = false
    this.broadcast(userId, pump, { type: "opencode.down" })
  }

  private async wait(pump: Pump) {
    if (pump.abort.signal.aborted) return
    const delay =
      pump.background && pump.sockets.size === 0
        ? BACKGROUND_POLL_MS
        : Math.min(1000 * 2 ** pump.attempts, RETRY_MAX_MS)
    pump.attempts += 1
    await new Promise<void>((resolve) => {
      pump.wakeRetry = resolve
      pump.retry = setTimeout(() => {
        pump.retry = null
        pump.wakeRetry = null
        resolve()
      }, delay)
    })
  }
}
