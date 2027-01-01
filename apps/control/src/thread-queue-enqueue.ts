import type { Db, ThreadQueueItem } from "@open-bot/db"
import type { EventHub } from "./events"

/**
 * Wake provenance carried on an internal queue row. The flush reads it to
 * drop or banner stale wakes instead of replaying them as current:
 * - `delegation`: a completion wake for a council/teammate. `councilId` +
 *   `membersHash` are the emission-time snapshot (#238/#239).
 * - `interim`: a mid-work update from one subject; superseded (deleted,
 *   unflushed) once that subject's completion lands (#255).
 * - `holder`: a member went idle without a completion receipt (#227).
 * - `notice`: the outcome of a deferred relaunch (`ob-thread post --at`,
 *   #285) — delivered, skipped or failed. A fact about a job that already
 *   ran, so the flush never drops it, not even for a closed council.
 */
export type QueueMeta = {
  kind: "delegation" | "interim" | "holder" | "notice" | "plugin"
  step?: number
  councilId?: string
  membersHash?: string
  subject?: string
  emittedAt: number
}

export function parseQueueMeta(
  raw: string | null | undefined,
): QueueMeta | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<QueueMeta>
    if (
      value &&
      (value.kind === "delegation" ||
        value.kind === "interim" ||
        value.kind === "holder" ||
        value.kind === "notice" || value.kind === "plugin")
    )
      return value as QueueMeta
  } catch {
    // not a provenance record
  }
  return null
}

/**
 * Delegated results use the same durable FIFO as user messages. Internal
 * returns may exceed the composer's ten-item admission cap: dropping a
 * completed council's result when the user queue is full would lose its wake.
 * No prompt is sent here; the normal idle/error gate owns delivery.
 */
export function enqueueDelegationMessage(
  db: Db,
  userId: string,
  sessionId: string,
  text: string,
  hub?: EventHub,
  meta?: QueueMeta,
): ThreadQueueItem {
  // A completion for a subject retires that subject's unflushed interim
  // updates (#255) — and a final delegation wake also supersedes any stale
  // unflushed holder/waiting note for the same subject or council.
  if (meta?.kind === "delegation" || meta?.kind === "holder") {
    const subjects = subjectsOf(db, userId, meta)
    if (subjects.size > 0 || (meta.kind === "delegation" && meta.councilId)) {
      for (const row of db.threadQueue(userId, sessionId, {
        internalOnly: true,
      })) {
        const parsed = parseQueueMeta(row.meta)
        if (!parsed) continue
        const matchesInterim =
          parsed.kind === "interim" &&
          parsed.subject &&
          subjects.has(parsed.subject)
        const matchesWaitingHolder =
          meta.kind === "delegation" &&
          parsed.kind === "holder" &&
          row.text.includes("is waiting for the user's answer") &&
          ((parsed.subject && subjects.has(parsed.subject)) ||
            (meta.councilId && parsed.councilId === meta.councilId))
        if (matchesInterim || matchesWaitingHolder)
          db.deleteThreadQueueItem(userId, row.id)
      }
    }
  }
  const row = db.enqueueThreadMessage({
    id: crypto.randomUUID(),
    userId,
    sessionId,
    text,
    files: "[]",
    meta: meta ? JSON.stringify(meta) : null,
    createdAt: Date.now(),
  })
  if (hub) {
    hub.emit(userId, { type: "queue.changed", properties: { sessionId } })
    // Lazy-load the sender: its prompt preparation uses delegation helpers.
    // Also covers an already-idle parent and a missed session.idle event.
    void import("./thread-queue")
      .then(({ flushThreadQueue }) =>
        flushThreadQueue(db, hub, userId, sessionId),
      )
      .catch(() => {})
  }
  return row
}

function subjectsOf(db: Db, userId: string, meta: QueueMeta): Set<string> {
  const subjects = new Set<string>()
  if (meta.subject) subjects.add(meta.subject)
  if (meta.councilId) {
    for (const watch of db.delegationWatchesByCouncil(userId, meta.councilId))
      subjects.add(watch.subjectSessionId)
  }
  return subjects
}

/** Whether an unflushed row with this provenance already sits in the queue. */
export function queuedMetaExists(
  db: Db,
  userId: string,
  sessionId: string,
  match: (meta: QueueMeta) => boolean,
): boolean {
  return db
    .threadQueue(userId, sessionId, { internalOnly: true })
    .some((row) => {
      const parsed = parseQueueMeta(row.meta)
      return parsed !== null && match(parsed)
    })
}
