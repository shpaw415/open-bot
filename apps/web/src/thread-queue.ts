import { api, ApiHttpError } from "./api"

export type MessageReview = {
  original: string
  text: string
  reasons: string[]
}

// Only this explicit pre-send response permits replay. Keep the token out
// of the dialog and reuse the serialized body (including model and files).
export async function reviewedMessage<T>(
  path: string,
  {
    method,
    body,
    headers,
  }: { method: "POST" | "PATCH"; body: string; headers?: Record<string, string> },
  text: string,
  guard: {
    current: () => boolean
    validate: (value: string) => string | null
    review: (proposal: MessageReview) => Promise<boolean>
  },
) {
  if (!guard.current()) return null
  const issue = guard.validate(text)
  if (issue !== null) throw new Error(issue)
  try {
    return {
      data: await api<T>(path, { method, body, ...(headers ? { headers } : {}) }),
      text,
    }
  } catch (caught) {
    if (!(caught instanceof ApiHttpError) || caught.status !== 409) throw caught
    const { code, token, original, text: proposed, reasons } = caught.body
    if (
      code !== "middleware_review" || typeof token !== "string" ||
      !/^[!-~]+$/.test(token) || typeof original !== "string" ||
      typeof proposed !== "string" || !Array.isArray(reasons) ||
      !reasons.every((reason) => typeof reason === "string")
    ) throw caught
    if (!guard.current()) return null
    const approved = await guard.review({ original, text: proposed, reasons })
    if (!approved || !guard.current()) return null
    const blocked = guard.validate(text) ?? guard.validate(proposed)
    if (blocked !== null) throw new Error(blocked)
    const data = await api<T>(path, {
      method,
      body,
      headers: { ...(headers ?? {}), "x-open-bot-message-approval": token },
    })
    return { data, text: proposed }
  }
}

// The queue dock mirrors server state (GET /api/thread-queue/:sessionId)
// and refreshes on queue.changed — but a phone with its screen off
// misses those events while the control plane flushes (sends) the
// queued messages, so the dock can keep showing ghost rows for items
// that already left the queue. A remove/send/edit on such a row comes
// back 404 (code queue_item_gone on current servers, a bare message on
// older ones the dashboard may deploy ahead of). That is not a user
// error: the item is gone, which for remove is exactly the goal — the
// dock just needs to resync, silently.
export function isQueueItemGone(caught: unknown): boolean {
  return caught instanceof ApiHttpError && caught.status === 404
}

/** The dock without one item, order preserved; unknown ids change nothing. */
export function dropQueueItem<T extends { id: string }>(
  items: readonly T[],
  id: string,
): T[] {
  return items.filter((item) => item.id !== id)
}
