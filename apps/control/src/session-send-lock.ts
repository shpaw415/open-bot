const locks = new Map<string, Promise<unknown>>()

function lockKey(userId: string, sessionId: string): string {
  return `${userId}\0${sessionId}`
}

/**
 * Serializes prompt dispatch and turn-boundary transitions for a single
 * (userId, sessionId) pair so concurrent council wakes, queue flushes,
 * direct user prompts, question resumes, thread relays, companion tasks,
 * thread splits, and watchdog/stuck wrap-ups never race into opencode.
 */
export async function withSessionSendLock<T>(
  userId: string,
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = lockKey(userId, sessionId)
  const prev = locks.get(key)
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev
    ? prev.then(
        () => next,
        () => next,
      )
    : next
  locks.set(key, tail)
  if (prev) await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}

export function isSessionSendLocked(
  userId: string,
  sessionId: string,
): boolean {
  // Include the handoff between two queued sends. The tail stays in the
  // map until the last holder releases it, even when a callback rejects.
  return locks.has(lockKey(userId, sessionId))
}
