import type { Db, ThreadDeletion, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { cleanupDeletedThread } from "./threads"

type Desktop = (
  db: Db,
  user: User,
) => Promise<{
  base: string
  headers: Record<string, string>
}>

const MAX_THREADS = 4096
const RESULT_TTL = 30 * 60_000
const sessionId = /^ses_[\w-]{1,128}$/

function status(row?: ThreadDeletion, code = 200) {
  const job =
    row && (row.expiresAt === null || row.expiresAt > Date.now())
      ? { id: row.id, ids: row.ids, done: row.done, failed: row.failed }
      : null
  return Response.json(
    { job },
    {
      status: code,
      headers: { "cache-control": "no-store" },
    },
  )
}

export function threadDeletionStatus(db: Db, userId: string) {
  return status(db.threadDeletion(userId))
}

export function enqueueThreadDeletions(db: Db, userId: string, ids: unknown) {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > MAX_THREADS ||
    ids.some((id) => typeof id !== "string" || !sessionId.test(id))
  )
    return Response.json({ error: "invalid thread selection" }, { status: 400 })

  // Commit the complete selection before acknowledging it. An append
  // preserves both the processed prefix and the in-flight item's phase.
  const job = db.atomic(() => {
    const active = db.threadDeletion(userId)
    const row: ThreadDeletion =
      active?.expiresAt === null
        ? active
        : {
            userId,
            id: crypto.randomUUID(),
            ids: [],
            done: 0,
            failed: [],
            phase: "queued",
            expiresAt: null,
          }
    row.ids = [...new Set([...row.ids, ...ids])]
    if (row.ids.length > MAX_THREADS) return null
    db.saveThreadDeletion(row)
    return row
  })
  if (!job)
    return Response.json({ error: "deletion queue full" }, { status: 409 })

  runners.get(db)?.wake(userId)
  return status(job, 202)
}

// All HTTP listeners in this control process share one runner per account.
// Only execution is in memory. Closing the last listener leaves the current
// cursor in SQLite, even when a daemon request is still outstanding.
const runners = new WeakMap<
  Db,
  {
    listeners: number
    wake: (userId: string) => void
    stop: () => void
  }
>()

export function startThreadDeletions(db: Db, hub: EventHub, desktop: Desktop) {
  let runner = runners.get(db)
  if (!runner) {
    const controller = new AbortController()
    const active = new Set<string>()
    const wake = (userId: string) => {
      if (active.has(userId)) return
      active.add(userId)
      void run(db, userId, hub, desktop, controller.signal)
        .catch(() => {
          if (!controller.signal.aborted)
            console.warn("Thread deletion interrupted, will resume from SQLite")
        })
        .finally(() => active.delete(userId))
    }
    const recover = () => {
      try {
        db.expireThreadDeletions(Date.now())
        for (const { userId } of db.pendingThreadDeletions()) wake(userId)
      } catch {
        console.warn("Could not read thread deletion jobs, will retry")
      }
    }
    const timer = setInterval(recover, 60_000)
    timer.unref()
    runner = {
      listeners: 0,
      wake,
      stop() {
        clearInterval(timer)
        controller.abort()
      },
    }
    runners.set(db, runner)
    recover()
  }
  runner.listeners++
  let closed = false
  return () => {
    if (closed) return
    closed = true
    if (--runner.listeners === 0) {
      runners.delete(db)
      runner.stop()
    }
  }
}

function current(db: Db, job: ThreadDeletion) {
  const row = db.threadDeletion(job.userId)
  return row?.id === job.id && row.done === job.done && row.phase === job.phase
    ? row
    : null
}

function advance(db: Db, job: ThreadDeletion, failed: boolean) {
  return db.atomic(() => {
    // A reset may have cancelled the batch or a second request extended it.
    const row = current(db, job)
    if (!row) return "cancelled"
    const done = row.done + 1
    const complete = done === row.ids.length
    const updated = db.updateThreadDeletion(row, {
      done,
      phase: "queued",
      ...(failed && { failed: [...row.failed, row.ids[row.done]] }),
      expiresAt: complete ? Date.now() + RESULT_TTL : null,
    })
    if (!updated) return "cancelled"
    return complete ? "complete" : "pending"
  })
}

async function run(
  db: Db,
  userId: string,
  hub: EventHub,
  desktop: Desktop,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    const job = db.threadDeletion(userId)
    if (!job || job.expiresAt !== null) return
    const id = job.ids[job.done]
    const user = db.userById(userId)
    if (!user || user.disabled) {
      db.updateThreadDeletion(job, {
        done: job.ids.length,
        failed: [...job.failed, ...job.ids.slice(job.done)],
        expiresAt: Date.now() + RESULT_TTL,
      })
      break
    }
    const sandbox = db.sandboxBySession(id)
    let failed =
      !sessionId.test(id) || Boolean(sandbox && sandbox.userId !== userId)
    if (!failed && !sandbox && job.phase !== "cleanup") {
      const recovering = job.phase === "deleting"
      if (!recovering) {
        if (!db.updateThreadDeletion(job, { phase: "deleting" })) return
        job.phase = "deleting"
      }
      try {
        const { base, headers } = await desktop(db, user)
        if (signal.aborted || (recovering && !current(db, job))) return
        const request = (method: string) =>
          fetch(`${base}/session/${id}`, {
            method,
            headers,
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          })
        // A crash can lose the daemon's reply. Read back that one session
        // before issuing another DELETE. An absent session still needs cleanup.
        let absent = false
        if (recovering) {
          const probe = await request("GET")
          absent = probe.status === 404
          if (
            !absent &&
            (!probe.ok || ((await probe.json()) as { id?: string }).id !== id)
          )
            throw new Error("session lookup failed")
        }
        if (!absent) {
          if (signal.aborted || !current(db, job)) return
          const response = await request("DELETE")
          await response.body?.cancel()
          // The original request may have finished between probe and replay.
          failed = !response.ok && !(recovering && response.status === 404)
        }
      } catch {
        failed = true
      }
    }
    if (signal.aborted) return
    if (!failed) {
      // Sandbox teardown and per-session cleanup are idempotent. Once
      // this checkpoint commits, recovery never calls the desktop again.
      if (!db.updateThreadDeletion(job, { phase: "cleanup" })) return
      job.phase = "cleanup"
      try {
        await cleanupDeletedThread(db, userId, id)
      } catch {
        failed = true
      }
    }
    if (signal.aborted) return
    const outcome = advance(db, job, failed)
    if (outcome === "cancelled") return
    if (outcome === "complete") break
  }
  if (!signal.aborted) hub.emit(userId, { type: "threads.changed" })
}
