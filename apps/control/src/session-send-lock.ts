const locks = new Map<string, Promise<unknown>>()
const active = new Map<string, number>()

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
  const tail = prev ? prev.then(() => next, () => next) : next
  locks.set(key, tail)
  if (prev) await prev.catch(() => {})
  active.set(key, (active.get(key) ?? 0) + 1)
  try {
    return await fn()
  } finally {
    const count = (active.get(key) ?? 1) - 1
    if (count <= 0) active.delete(key)
    else active.set(key, count)
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}

export function isSessionSendLocked(userId: string, sessionId: string): boolean {
  return (active.get(lockKey(userId, sessionId)) ?? 0) > 0
}
