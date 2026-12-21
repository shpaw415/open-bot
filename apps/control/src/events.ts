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

export type HubSocket = {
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
export function createSseParser(onEvent: (event: HubEvent) => void, delta?: (event: HubEvent) => void) {
  let buffer = ""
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
      buffer += chunk
      for (;;) {
        const crlf = buffer.indexOf("\r\n\r\n")
        const lf = buffer.indexOf("\n\n")
        if (crlf === -1 && lf === -1) return
        const useCrlf = crlf !== -1 && (lf === -1 || crlf < lf)
        const raw = useCrlf ? buffer.slice(0, crlf) : buffer.slice(0, lf)
        buffer = useCrlf ? buffer.slice(crlf + 4) : buffer.slice(lf + 2)
        handle(raw)
      }
    },
  }
}

type Pump = {
  harness: HarnessSteps
  sockets: Set<HubSocket>
  presence: Map<HubSocket, ClientPresence>
  abort: AbortController
  attempts: number
  up: boolean
  started: boolean
  /** True once every dashboard socket left: the pump keeps running so
   * observers (plugin hooks, media capture) still see desktop events. */
  background: boolean
  retry: ReturnType<typeof setTimeout> | null
  wakeRetry: (() => void) | null
  ping: ReturnType<typeof setInterval>
}

/**
 * Fans a single upstream opencode `/event` SSE stream per user out to every
 * connected dashboard socket, and delivers in-process events (cron, notices).
 */
export class EventHub {
  private users = new Map<string, Pump>()

  constructor(
    private readonly resolve: (userId: string) => Promise<Upstream | null>,
    private readonly observe?: (userId: string, event: HubEvent) => void,
    private readonly observeDelta?: (userId: string, event: HubEvent) => void,
    private readonly busyTracker: SessionBusyTracker = sessionBusyTracker,
    private readonly onEmit?: (userId: string, event: HubEvent) => void,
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

  attach(ws: HubSocket, userId: string) {
    let pump = this.users.get(userId)
    if (!pump) {
      const created: Pump = {
        harness: new HarnessSteps(),
        sockets: new Set(),
        presence: new Map(),
        abort: new AbortController(),
        attempts: 0,
        up: false,
        started: false,
        background: false,
        retry: null,
        wakeRetry: null,
        ping: setInterval(() => {
          if (created.sockets.size > 0) this.deliver(userId, { type: "ping" })
        }, PING_MS),
      }
      pump = created
      this.users.set(userId, pump)
    } else {
      pump.background = false
      pump.attempts = 0
      this.nudge(pump)
    }
    pump.sockets.add(ws)
    try {
      ws.send(
        JSON.stringify({ type: pump.up ? "opencode.up" : "opencode.down" }),
      )
    } catch {
      // socket already closed; its close handler detaches it
    }
    if (!pump.started) {
      pump.started = true
      void this.stream(userId, pump)
    }
  }

  detach(ws: HubSocket) {
    for (const [, pump] of this.users) {
      if (!pump.sockets.delete(ws)) continue
      pump.presence.delete(ws)
      if (pump.sockets.size === 0) {
        // Last dashboard socket left: keep the upstream pump alive in the
        // background so observers (plugin hooks, media capture) still see
        // desktop events while the desktop runs.
        pump.background = true
        pump.attempts = 0
      }
      return
    }
  }

  /** Record a dashboard tab's foreground/focus state so background push can skip active views. */
  updatePresence(
    userId: string,
    ws: HubSocket,
    input: { visible?: unknown; focused?: unknown; tab?: unknown; sessionId?: unknown },
  ) {
    const pump = this.users.get(userId)
    if (!pump || !pump.sockets.has(ws)) return
    pump.presence.set(ws, {
      visible: input.visible === true,
      focused: input.focused === true,
      tab: typeof input.tab === "string" ? input.tab.slice(0, 32) : "",
      sessionId:
        typeof input.sessionId === "string" ? input.sessionId.slice(0, 160) : "",
    })
  }

  /** True if the user has at least one live focused & visible dashboard tab. */
  hasFocusedClient(userId: string): boolean {
    const pump = this.users.get(userId)
    if (!pump) return false
    for (const p of pump.presence.values()) {
      if (p.visible && p.focused) return true
    }
    return false
  }

  /** True if the user is actively watching `sessionId` in a focused chat tab. */
  isWatchingSession(userId: string, sessionId: string): boolean {
    if (!sessionId) return false
    const pump = this.users.get(userId)
    if (!pump) return false
    for (const p of pump.presence.values()) {
      if (p.visible && p.focused && p.tab === "chat" && p.sessionId === sessionId) {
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
    return this.users.get(userId)?.harness
  }

  private deliver(userId: string, event: HubEvent) {
    const pump = this.users.get(userId)
    if (!pump) return
    // Socket payloads only — observers (plugin hooks, media capture) already
    // saw the raw event above and keep full content.
    this.broadcast(pump, trimDashboardEvent(event))
  }

  private broadcast(pump: Pump, event: HubEvent) {
    const frame = JSON.stringify(event)
    for (const ws of [...pump.sockets]) {
      try {
        ws.send(frame)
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
      existing.attempts = 0
      this.nudge(existing)
      return
    }
    const created: Pump = {
      harness: new HarnessSteps(),
      sockets: new Set(),
      presence: new Map(),
      abort: new AbortController(),
      attempts: 0,
      up: false,
      started: false,
      background: true,
      retry: null,
      wakeRetry: null,
      ping: setInterval(() => {
        if (created.sockets.size > 0) this.deliver(userId, { type: "ping" })
      }, PING_MS),
    }
    this.users.set(userId, created)
    created.started = true
    void this.stream(userId, created)
  }

  /** Full teardown (user deleted / desktop removed): stops the pump. */
  forget(userId: string) {
    revokeUiControlUser(userId)
    this.busyTracker.clearUser(userId)
    const pump = this.users.get(userId)
    if (!pump) return
    clearInterval(pump.ping)
    pump.abort.abort()
    this.nudge(pump)
    for (const ws of [...pump.sockets]) {
      try {
        ws.close?.(1008, "session_revoked")
      } catch {}
    }
    pump.sockets.clear()
    pump.presence.clear()
    this.users.delete(userId)
  }

  private async stream(userId: string, pump: Pump) {
    while (!pump.abort.signal.aborted) {
      let upstream: Upstream | null = null
      try {
        upstream = await this.resolve(userId)
      } catch {
        upstream = null
      }
      if (pump.abort.signal.aborted) return
      if (!upstream) {
        this.markDown(pump)
        await this.wait(pump)
        continue
      }
      let connected = false
      const decoder = new TextDecoder()
      try {
        const response = await fetch(`${upstream.base}/event`, {
          headers: { authorization: upstream.auth },
          signal: pump.abort.signal,
        })
        if (response.ok && response.body) {
          connected = true
          pump.attempts = 0
          this.markUp(pump)
          const parser = createSseParser(
            (event) => {
              const enriched = this.busyTracker.observeEvent(userId, event)
              try {
                this.observe?.(userId, event)
              } catch {
                // observers are best-effort; forwarding never depends on them
              }
              this.deliver(userId, pump.harness.observe(enriched))
            },
            (event) => {
              try {
                this.observeDelta?.(userId, event)
              } catch {
                // delta observers are best-effort; never drop the stream
              }
              const activity = pump.harness.delta(event)
              if (activity) this.deliver(userId, activity)
            },
          )
          for await (const chunk of response.body) {
            parser.push(decoder.decode(chunk, { stream: true }))
          }
          const trailing = decoder.decode()
          if (trailing) parser.push(trailing)
        }
      } catch {
        if (pump.abort.signal.aborted) return
      }
      if (connected) pump.attempts = 0
      this.markDown(pump)
      await this.wait(pump)
    }
  }

  private markUp(pump: Pump) {
    if (pump.up) return
    pump.up = true
    this.broadcast(pump, { type: "opencode.up" })
  }

  private markDown(pump: Pump) {
    if (!pump.up) return
    pump.up = false
    this.broadcast(pump, { type: "opencode.down" })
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
