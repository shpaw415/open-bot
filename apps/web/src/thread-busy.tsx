import { useDashboardText } from "./dashboard-language"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import { memo, useState, useSyncExternalStore } from "react"
import { type DelegationWatch, delegatedBusySince } from "./delegations"
import type { SandboxThreadInfo } from "./sandbox"
import { formatWorkDuration } from "./timeline"

export type SessionStatus = {
  type?: string
  since?: number
  serverNow?: number
}

/** Tolerance for poll-to-poll RTT jitter so elapsed seconds never jump back. */
const CLOCK_JITTER_GUARD_MS = 1_500

export function isSessionBusy(status?: SessionStatus | null): boolean {
  return Boolean(status?.type && status.type !== "idle")
}

export function validSince(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined
}

/**
 * Translate a server-originated `since` timestamp onto the client's local
 * clock using `serverNow` so browser/server clock skew never shifts the
 * displayed duration. Preserves `existingSince` across small RTT fluctuations.
 */
export function normalizeServerSince(
  since: unknown,
  serverNow: unknown,
  existingSince: number | undefined,
  clientNow = Date.now(),
): number {
  const rawSince = validSince(since)
  if (rawSince === undefined) return existingSince ?? clientNow
  const rawServerNow = validSince(serverNow)
  const normalized =
    rawServerNow !== undefined
      ? clientNow - Math.max(0, rawServerNow - rawSince)
      : Math.min(rawSince, clientNow)
  if (
    existingSince !== undefined &&
    Math.abs(normalized - existingSince) < CLOCK_JITTER_GUARD_MS
  ) {
    return existingSince
  }
  return normalized
}

/**
 * Compact elapsed timer for the narrow thread list beside the spinner:
 * `0s`..`59s`, `1m 05s`..`59m 59s`, `1h 05m`+.
 * Zero-padded sub-units keep horizontal width stable with tabular-nums.
 */
export function formatBusyElapsed(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return ""
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${String(minutes).padStart(2, "0")}m`
}

export function formatBusyElapsedFull(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return ""
  const flooredMs = Math.max(0, Math.floor(ms / 1000) * 1000)
  return formatWorkDuration(flooredMs)
}

export function applySessionStatusEvent(
  prev: Record<string, SessionStatus>,
  id: string,
  incoming: SessionStatus,
  now = Date.now(),
): Record<string, SessionStatus> {
  if (!isSessionBusy(incoming)) {
    const next: SessionStatus = { ...incoming }
    delete next.since
    delete next.serverNow
    return { ...prev, [id]: next }
  }
  const existingSince = isSessionBusy(prev[id])
    ? validSince(prev[id]?.since)
    : undefined
  const since = normalizeServerSince(
    incoming.since,
    incoming.serverNow,
    existingSince,
    now,
  )
  const next: SessionStatus = { ...incoming, since }
  delete next.serverNow
  return { ...prev, [id]: next }
}

export function removeSessionStatus(
  prev: Record<string, SessionStatus>,
  id: string,
): Record<string, SessionStatus> {
  if (!(id in prev)) return prev
  const next = { ...prev }
  delete next[id]
  return next
}

export function mergeSessionStatusSnapshot(
  current: Record<string, SessionStatus>,
  snapshot: Record<string, SessionStatus> | null,
  statusEventAt: ReadonlyMap<string, number>,
  startedAt: number,
  sandboxThreads?: readonly SandboxThreadInfo[] | null,
  sandboxIds?: { has(id: string): boolean },
  sandboxServerNow?: number,
  now = Date.now(),
): Record<string, SessionStatus> {
  const next: Record<string, SessionStatus> = {}
  if (snapshot) {
    for (const [id, row] of Object.entries(snapshot)) {
      if (isSessionBusy(row)) {
        const prevSince = isSessionBusy(current[id])
          ? validSince(current[id]?.since)
          : undefined
        const since = normalizeServerSince(
          row.since,
          row.serverNow,
          prevSince,
          now,
        )
        const clean: SessionStatus = { ...row, since }
        delete clean.serverNow
        next[id] = clean
      } else {
        const clean: SessionStatus = { ...row }
        delete clean.since
        delete clean.serverNow
        next[id] = clean
      }
    }
  } else {
    Object.assign(next, current)
  }

  // Preserve live SSE session.status updates that arrived after this HTTP
  // poll started, so a slower HTTP response never flips a freshly-busy
  // parent thread back to idle mid-council-wake.
  for (const [id, at] of statusEventAt) {
    if (at >= startedAt) {
      if (id in current) next[id] = current[id]!
      else delete next[id]
    }
  }

  if (sandboxThreads) {
    for (const row of sandboxThreads) {
      const at = statusEventAt.get(row.sessionId) ?? 0
      if (at < startedAt) {
        if (row.running) {
          const prevSince = isSessionBusy(current[row.sessionId])
            ? validSince(current[row.sessionId]?.since)
            : undefined
          const since = normalizeServerSince(
            row.runningSince,
            sandboxServerNow,
            prevSince,
            now,
          )
          next[row.sessionId] = { type: "busy", since }
        } else {
          next[row.sessionId] = { type: "idle" }
        }
      }
    }
  } else if (sandboxIds) {
    for (const [id, value] of Object.entries(current)) {
      if (sandboxIds.has(id) && !(id in next)) {
        next[id] = value
      }
    }
  }
  return next
}

/**
 * Compute the active-thread map (`sessionId -> earliest busy start timestamp`)
 * for all visible sessions, folding in hidden delegated workers/councils.
 */
export function computeThreadBusySince(
  sessions: readonly { id: string }[],
  sessionStatus: Record<string, SessionStatus>,
  delegations: readonly DelegationWatch[],
): ReadonlyMap<string, number | undefined> {
  const isBusy = (id: string) => isSessionBusy(sessionStatus[id])
  const sinceOf = (id: string) =>
    isBusy(id) ? validSince(sessionStatus[id]?.since) : undefined
  const visibleIds = new Set(sessions.map((item) => item.id))
  const out = new Map<string, number | undefined>()
  for (const item of sessions) {
    if (isBusy(item.id)) out.set(item.id, sinceOf(item.id))
  }
  for (const [id, delegatedSince] of delegatedBusySince(
    delegations,
    isBusy,
    sinceOf,
    visibleIds,
  )) {
    if (!out.has(id)) {
      out.set(id, delegatedSince)
      continue
    }
    const own = out.get(id)
    if (
      delegatedSince !== undefined &&
      (own === undefined || delegatedSince < own)
    ) {
      out.set(id, delegatedSince)
    }
  }
  return out
}

// Single shared 1-second clock: runs ONLY while at least one visible busy
// timer is mounted and the tab is visible, so idle workspaces run zero
// intervals and multiple busy rows tick in lockstep without re-rendering the
// thread list.
let clockNow = Date.now()
let clockTimer: ReturnType<typeof setInterval> | null = null
const clockListeners = new Set<() => void>()

function emitClockTick() {
  clockNow = Date.now()
  for (const listener of clockListeners) listener()
}

function startClockTimer() {
  if (clockTimer !== null) return
  if (typeof document !== "undefined" && document.hidden) return
  clockTimer = setInterval(emitClockTick, 1000)
}

function stopClockTimer() {
  if (clockTimer === null) return
  clearInterval(clockTimer)
  clockTimer = null
}

function handleVisibilityChange() {
  if (typeof document === "undefined") return
  if (document.hidden) {
    stopClockTimer()
  } else if (clockListeners.size > 0) {
    emitClockTick()
    startClockTimer()
  }
}

function subscribeClock(listener: () => void): () => void {
  const first = clockListeners.size === 0
  clockListeners.add(listener)
  if (first) {
    clockNow = Date.now()
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange)
    }
    startClockTimer()
  }
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0) {
      stopClockTimer()
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange)
      }
    }
  }
}

function noopSubscribe() {
  return () => {}
}

function getClockSnapshot() {
  return clockNow
}

function getServerClockSnapshot() {
  return clockNow
}

export const ThreadBusyIndicator = memo(function ThreadBusyIndicator({
  since,
  size = 1.2,
  showElapsed = true,
  busyCount,
  active = true,
  now,
}: {
  since?: number
  size?: number
  showElapsed?: boolean
  /** When set, formats the tooltip/sr-only label as a collapsed folder summary. */
  busyCount?: number
  /** Pause the 1-second clock subscription while the host panel is hidden. */
  active?: boolean
  /** Deterministic override for SSR and tests. */
  now?: number
}) {
  const { THREADS_UI } = useDashboardText()
  const valid = validSince(since)
  const live = active && valid !== undefined && now === undefined
  const [mountedAt] = useState(() => Date.now())
  const tickedNow = useSyncExternalStore(
    live ? subscribeClock : noopSubscribe,
    getClockSnapshot,
    getServerClockSnapshot,
  )
  const effectiveNow = now ?? Math.max(tickedNow, mountedAt)
  const elapsedMs =
    valid !== undefined ? Math.max(0, effectiveNow - valid) : null
  const compact = showElapsed ? formatBusyElapsed(elapsedMs) : ""
  const full = formatBusyElapsedFull(elapsedMs)
  const tooltip =
    busyCount !== undefined
      ? THREADS_UI.folderWorking(busyCount, full)
      : THREADS_UI.workingSince(full)

  return (
    <span
      className={
        showElapsed ? "ob-thread-busy" : "ob-thread-busy ob-thread-busy-compact"
      }
      title={tooltip}
    >
      {compact ? (
        <span className="ob-thread-elapsed" aria-hidden="true">
          {compact}
        </span>
      ) : null}
      <span className="ob-sr-only">{tooltip}</span>
      <span className="ob-thread-spinner" aria-hidden="true">
        <CircularProgress size={size} />
      </span>
    </span>
  )
})
