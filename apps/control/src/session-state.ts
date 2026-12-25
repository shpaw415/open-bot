import { councilResumeLine } from "./plugin-review-state"
import { reviewCompaction } from "./review-compaction"

export const STARTING_GRACE_MS = 120_000
export type SessionStatusMap = Record<string, { type: string }>

export function parseSessionStatusMap(value: unknown): SessionStatusMap | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  for (const row of Object.values(value)) {
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      typeof row.type !== "string" ||
      !row.type
    )
      return null
  }
  return value as SessionStatusMap
}

export async function fetchSessionStatusMap(
  base: string,
  headers: HeadersInit,
): Promise<SessionStatusMap | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await Bun.sleep(250)
    try {
      const response = await fetch(`${base}/session/status`, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(4_000),
      })
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        continue
      }
      const map = parseSessionStatusMap(await response.json())
      if (map) return map
    } catch {
      /* Preserve unknown instead of interpreting a failed read as {}. */
    }
  }
  return null
}

export function turnStateFromMessages(
  messages: unknown,
  now = Date.now(),
): "idle" | "stalled" | "starting" {
  if (!Array.isArray(messages)) return "starting"
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info
    if (!info || (info.role !== "user" && info.role !== "assistant")) continue
    if (info.role === "assistant" && info.summary === true) continue
    const created =
      typeof info.time?.created === "number" ? info.time.created : null
    if (info.role === "assistant") {
      const done =
        (typeof info.finish === "string" && info.finish !== "") ||
        (typeof info.error === "object" && info.error !== null) ||
        typeof info.time?.completed === "number"
      if (done) return "idle"
    }
    return created !== null && now - created > STARTING_GRACE_MS
      ? "stalled"
      : "starting"
  }
  return "starting"
}

// A quiet reviewer can still be between the streamed text and the final
// message update. A partial stop is not a completed review, even on daemons
// that leave explicit idle entries. Errors and cuts keep their own diagnostics.
export function reviewPending(
  messages: unknown,
  sessionId: string,
  briefAt?: number | null,
) {
  if (!Array.isArray(messages)) return "unknown"
  if (reviewCompaction(messages, sessionId)) return null
  const info = messages.at(-1)?.info
  if (!info) return "starting"
  if (
    info.role === "assistant" &&
    !info.summary &&
    (info.error ||
      (info.finish && info.finish !== "stop" && info.finish !== "tool-calls") ||
      (info.finish === "stop" && typeof info.time?.completed === "number"))
  )
    return null
  const created = info.time?.created ?? briefAt
  return typeof created === "number" &&
    created > 0 &&
    Date.now() - created > STARTING_GRACE_MS
    ? "stalled"
    : "starting"
}

export function sessionObservation(
  map: SessionStatusMap | null,
  id: string,
  messages: unknown,
  briefAt?: number | null,
  // A plugin reviewer is resumed, never posted to (see councilResumeCommand).
  resume?: string | null,
) {
  const live = map?.[id]?.type
  if (
    map &&
    (!live || live === "idle") &&
    Array.isArray(messages) &&
    messages.length === 0 &&
    briefAt &&
    Date.now() - briefAt >= 600_000
  ) {
    return {
      state: "never_started",
      running: false,
      source: "messages" as const,
      relaunch: resume
        ? councilResumeLine(resume)
        : `ob-thread post ${id} "<the brief>"`,
    }
  }
  if (resume && (!live || live === "idle")) {
    const pending = reviewPending(messages, id, briefAt)
    if (pending) {
      const state = map ? pending : "unknown"
      return {
        state,
        running: state === "unknown" ? null : state === "starting",
        source: state === "unknown" ? ("none" as const) : ("messages" as const),
      }
    }
    // The generic turn walk stops at the compaction user message. A
    // verified quiet reviewer with a terminal report or failure is already settled.
    if (map && !live)
      return { state: "idle", running: false, source: "messages" as const }
  }
  if (live)
    return { state: live, running: live !== "idle", source: "live" as const }
  const derived = turnStateFromMessages(messages)
  if (Array.isArray(messages) && derived === "idle")
    return { state: "idle", running: false, source: "messages" as const }
  // Missing from a verified map is different from an unavailable map: only
  // the former can corroborate a pending/never-started turn. Messages alone
  // never prove busy or stalled while the live status endpoint is down.
  if (map && Array.isArray(messages))
    return {
      state: derived,
      running: derived === "starting",
      source: "messages" as const,
    }
  return { state: "unknown", running: null, source: "none" as const }
}
