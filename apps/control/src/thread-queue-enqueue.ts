import type { Db, ThreadQueueItem } from "@open-bot/db"
import type { EventHub } from "./events"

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
): ThreadQueueItem {
  const row = db.enqueueThreadMessage({
    id: crypto.randomUUID(),
    userId,
    sessionId,
    text,
    files: "[]",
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
