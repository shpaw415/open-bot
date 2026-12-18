import type { HubEvent } from "./events"
import type { SessionStatusMap } from "./session-state"

export type EnrichedSessionStatus = {
  type: string
  since?: number
  serverNow?: number
  [key: string]: unknown
}

export type EnrichedSessionStatusMap = Record<string, EnrichedSessionStatus>

type BusyEntry = {
  since: number
  /** Monotonic SSE event sequence (0 if populated only by HTTP polling/seeding). */
  eventSeq: number
  /** Timestamp of the last SSE busy observation (0 if not SSE-observed). */
  observedAt: number
}

const MAX_COLD_SEED_CONCURRENCY = 8

export function isBusyStatusType(type: unknown): boolean {
  return typeof type === "string" && type.length > 0 && type !== "idle"
}

function validTimestamp(value: unknown, now: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return null
  return Math.min(value, now)
}

function isTerminalAssistant(info: {
  finish?: unknown
  error?: unknown
}): boolean {
  if (typeof info.error === "object" && info.error !== null) return true
  const finish = typeof info.finish === "string" ? info.finish.trim() : ""
  return finish !== "" && finish !== "tool-calls" && finish !== "unknown"
}

/**
 * Derive when the currently active turn began from a session's message list.
 * Matches timeline.ts: a multi-step turn starts at its earliest non-summary
 * assistant message after the last user message (or at that user message if
 * the first assistant step has not landed yet). If the latest assistant reply
 * after the last user message already ended terminally (e.g. `finish: "stop"`
 * or an error), return null so a fresh turn whose user message has not landed
 * yet never inherits an old finished turn's timestamp.
 */
export function activeTurnStart(
  messages: unknown,
  now = Date.now(),
): number | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  let lastUserIndex = -1
  let lastUserCreated: number | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = (messages[i] as { info?: unknown } | null)?.info as
      | { role?: unknown; time?: { created?: unknown } }
      | undefined
    if (info?.role === "user") {
      lastUserIndex = i
      lastUserCreated = validTimestamp(info.time?.created, now)
      break
    }
  }
  let earliestAssistant: number | null = null
  let lastAssistant: { finish?: unknown; error?: unknown } | null = null
  for (let i = lastUserIndex + 1; i < messages.length; i++) {
    const info = (messages[i] as { info?: unknown } | null)?.info as
      | {
          role?: unknown
          summary?: unknown
          finish?: unknown
          error?: unknown
          time?: { created?: unknown }
        }
      | undefined
    if (info?.role !== "assistant" || info.summary === true) continue
    lastAssistant = info
    const created = validTimestamp(info.time?.created, now)
    if (created !== null) {
      earliestAssistant =
        earliestAssistant === null
          ? created
          : Math.min(earliestAssistant, created)
    }
  }
  if (lastAssistant && isTerminalAssistant(lastAssistant)) return null
  return earliestAssistant ?? lastUserCreated
}

function eventSessionId(event: HubEvent): string {
  const props = event.properties as
    | { sessionID?: unknown; info?: { id?: unknown } }
    | undefined
  if (typeof props?.sessionID === "string" && props.sessionID)
    return props.sessionID
  if (typeof props?.info?.id === "string" && props.info.id) return props.info.id
  return ""
}

async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0
  const count = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const index = cursor++
        await worker(items[index]!)
      }
    }),
  )
}

/**
 * Tracks when each currently-busy session started working, per user.
 * Fed continuously by EventHub SSE events and reconciled on /session/status
 * snapshots so page reloads, new tabs, and even control-plane restarts show
 * accurate elapsed working times.
 */
export class SessionBusyTracker {
  private readonly busy = new Map<string, Map<string, BusyEntry>>()
  private readonly inFlightSeeds = new Map<string, Promise<number>>()
  private eventSeq = 0

  /** Capture a monotonic token before starting an HTTP `/session/status` read. */
  snapshotToken(): number {
    return this.eventSeq
  }

  private isNewerThanSnapshot(
    entry: BusyEntry,
    snapshotSeq: number | undefined,
    snapshotStartedAt: number | undefined,
  ): boolean {
    if (entry.eventSeq === 0) return false
    if (snapshotSeq !== undefined) return entry.eventSeq > snapshotSeq
    if (snapshotStartedAt !== undefined)
      return entry.observedAt >= snapshotStartedAt
    return false
  }

  private key(userId: string, sessionId: string): string {
    return `${userId}\0${sessionId}`
  }

  private userMap(
    userId: string,
    create = false,
  ): Map<string, BusyEntry> | null {
    let map = this.busy.get(userId)
    if (!map && create) {
      map = new Map()
      this.busy.set(userId, map)
    }
    return map ?? null
  }

  getSince(userId: string, sessionId: string): number | undefined {
    return this.busy.get(userId)?.get(sessionId)?.since
  }

  markBusy(userId: string, sessionId: string, since: number): number {
    const map = this.userMap(userId, true)!
    const existing = map.get(sessionId)
    if (existing !== undefined) return existing.since
    map.set(sessionId, { since, eventSeq: 0, observedAt: 0 })
    return since
  }

  clearSession(userId: string, sessionId: string): void {
    this.inFlightSeeds.delete(this.key(userId, sessionId))
    const map = this.busy.get(userId)
    if (!map) return
    map.delete(sessionId)
    if (map.size === 0) this.busy.delete(userId)
  }

  clearUser(userId: string): void {
    this.busy.delete(userId)
    const prefix = `${userId}\0`
    for (const k of [...this.inFlightSeeds.keys()]) {
      if (k.startsWith(prefix)) this.inFlightSeeds.delete(k)
    }
  }

  /**
   * Update state from an upstream opencode SSE event and return an event with
   * `properties.status.since` and `properties.status.serverNow` attached when
   * `session.status` is busy.
   */
  observeEvent(userId: string, event: HubEvent, now = Date.now()): HubEvent {
    const type = event.type
    if (type === "session.idle" || type === "session.deleted") {
      const id = eventSessionId(event)
      if (id) this.clearSession(userId, id)
      return event
    }
    if (type !== "session.status") return event
    const props = event.properties as
      | { sessionID?: unknown; status?: Record<string, unknown> }
      | undefined
    const id = typeof props?.sessionID === "string" ? props.sessionID : ""
    const status = props?.status
    if (!id || !status || typeof status !== "object" || Array.isArray(status))
      return event
    if (!isBusyStatusType(status.type)) {
      this.clearSession(userId, id)
      return event
    }
    const existing = this.busy.get(userId)?.get(id)
    const incomingSince = validTimestamp(status.since, now)
    const since =
      existing !== undefined
        ? incomingSince !== null
          ? Math.min(existing.since, incomingSince)
          : existing.since
        : (incomingSince ?? now)
    this.eventSeq += 1
    this.userMap(userId, true)!.set(id, {
      since,
      eventSeq: this.eventSeq,
      observedAt: Math.max(existing?.observedAt ?? 0, now),
    })
    return {
      ...event,
      properties: {
        ...props,
        status: {
          ...status,
          since,
          serverNow: now,
        },
      },
    }
  }

  private seedSession(
    userId: string,
    sessionId: string,
    fetchMessages: () => Promise<unknown>,
    now: number,
  ): Promise<number> {
    const k = this.key(userId, sessionId)
    const existing = this.inFlightSeeds.get(k)
    if (existing) return existing
    let promise!: Promise<number>
    promise = (async () => {
      try {
        const messages = await Promise.resolve().then(fetchMessages)
        const derived = activeTurnStart(messages, now) ?? now
        if (this.inFlightSeeds.get(k) === promise) {
          const map = this.userMap(userId, true)!
          const current = map.get(sessionId)
          const chosen =
            current !== undefined ? Math.min(current.since, derived) : derived
          map.set(sessionId, {
            since: chosen,
            eventSeq: current?.eventSeq ?? 0,
            observedAt: current?.observedAt ?? 0,
          })
          return chosen
        }
        return derived
      } catch {
        if (this.inFlightSeeds.get(k) === promise) {
          return this.markBusy(userId, sessionId, now)
        }
        return now
      } finally {
        if (this.inFlightSeeds.get(k) === promise) {
          this.inFlightSeeds.delete(k)
        }
      }
    })()
    this.inFlightSeeds.set(k, promise)
    return promise
  }

  /**
   * Reconcile a fresh `/session/status` snapshot and attach `since` +
   * `serverNow` to every busy entry. Sessions absent or idle in the snapshot
   * are pruned unless a newer SSE `busy` event arrived after `snapshotStartedAt`.
   */
  async reconcileStatusMap(
    userId: string,
    snapshot: SessionStatusMap,
    opts?: {
      fetchMessages?: (sessionId: string) => Promise<unknown>
      snapshotSeq?: number
      snapshotStartedAt?: number
      now?: number
    },
  ): Promise<EnrichedSessionStatusMap> {
    const now = opts?.now ?? Date.now()
    const busyInSnapshot = new Set<string>()
    for (const [id, row] of Object.entries(snapshot)) {
      if (isBusyStatusType(row?.type)) busyInSnapshot.add(id)
    }
    const existingMap = this.busy.get(userId)
    const preservedNewer = new Map<string, BusyEntry>()
    if (existingMap) {
      for (const [id, entry] of [...existingMap.entries()]) {
        if (busyInSnapshot.has(id)) continue
        if (
          this.isNewerThanSnapshot(
            entry,
            opts?.snapshotSeq,
            opts?.snapshotStartedAt,
          )
        ) {
          preservedNewer.set(id, entry)
        } else {
          this.clearSession(userId, id)
        }
      }
    }

    const toSeed: string[] = []
    const out: EnrichedSessionStatusMap = {}
    for (const [id, row] of Object.entries(snapshot)) {
      const record = row as EnrichedSessionStatus
      if (!isBusyStatusType(record?.type)) {
        const newer = preservedNewer.get(id)
        if (newer) {
          out[id] = { type: "busy", since: newer.since, serverNow: now }
        } else {
          out[id] = { ...record }
        }
        continue
      }
      const tracked = this.busy.get(userId)?.get(id)
      const upstreamSince = validTimestamp(record.since, now)
      if (tracked !== undefined) {
        const since =
          upstreamSince !== null
            ? Math.min(tracked.since, upstreamSince)
            : tracked.since
        this.userMap(userId, true)!.set(id, {
          since,
          eventSeq: tracked.eventSeq,
          observedAt: tracked.observedAt,
        })
        out[id] = { ...record, since, serverNow: now }
      } else if (upstreamSince !== null) {
        const since = this.markBusy(userId, id, upstreamSince)
        out[id] = { ...record, since, serverNow: now }
      } else if (opts?.fetchMessages) {
        toSeed.push(id)
        out[id] = { ...record }
      } else {
        const since = this.markBusy(userId, id, now)
        out[id] = { ...record, since, serverNow: now }
      }
    }

    for (const [id, newer] of preservedNewer) {
      if (!(id in out)) {
        out[id] = { type: "busy", since: newer.since, serverNow: now }
      }
    }

    if (toSeed.length > 0 && opts?.fetchMessages) {
      const fetcher = opts.fetchMessages
      await runPool(toSeed, MAX_COLD_SEED_CONCURRENCY, async (id) => {
        const since = await this.seedSession(
          userId,
          id,
          () => fetcher(id),
          now,
        )
        const stamp = opts?.now ?? Date.now()
        out[id] = { ...out[id]!, since, serverNow: stamp }
      })
    }
    return out
  }

  /**
   * Track busy state for a single session polled out-of-band (sandbox daemon).
   */
  async trackPolledBusy(
    userId: string,
    sessionId: string,
    running: boolean,
    opts?: {
      fetchMessages?: () => Promise<unknown>
      snapshotSeq?: number
      snapshotStartedAt?: number
      now?: number
    },
  ): Promise<number | undefined> {
    const now = opts?.now ?? Date.now()
    if (!running) {
      const existing = this.busy.get(userId)?.get(sessionId)
      if (
        existing &&
        this.isNewerThanSnapshot(
          existing,
          opts?.snapshotSeq,
          opts?.snapshotStartedAt,
        )
      ) {
        return existing.since
      }
      this.clearSession(userId, sessionId)
      return undefined
    }
    const tracked = this.getSince(userId, sessionId)
    if (tracked !== undefined) return tracked
    if (opts?.fetchMessages) {
      return this.seedSession(userId, sessionId, opts.fetchMessages, now)
    }
    return this.markBusy(userId, sessionId, now)
  }
}

export const sessionBusyTracker = new SessionBusyTracker()
export const sandboxBusyTracker = new SessionBusyTracker()
