import type { Db, DelegationWatch, ThreadFork } from "@open-bot/db"
import { resolveDesktopDaemon } from "./desktop-daemon"
import { parseQueueMeta } from "./thread-queue-enqueue"

// A split ("New thread up to this message") forks a thread: the branch holds
// the same conversation up to one message, so its history names the same
// councils and teammates as the source. The wake that brings a coordinator
// back when a member finishes is bound to the thread that started the team
// (`delegation_watches.creator_session_id`), and a fork left it there: the
// branch's agent resumed a member it had read about in its own history and
// the completion woke the abandoned source instead. The delegations now
// follow the conversation's newest branch — over at the split, back when
// the branch is deleted — and each thread is told where the wakes go.

export type Handover = { watches: number; queued: number }

const UPSTREAM_TIMEOUT_MS = 5_000

/**
 * When the first message the branch does NOT hold was created, or null when
 * the branch holds the whole thread (or the stamp is unreadable): the line
 * between what the copied history knows and what only the source lived.
 */
export function splitBoundaryTime(
  messages: unknown[],
  copied: number,
): number | null {
  const next = messages[copied] as {
    info?: { time?: { created?: unknown } }
  } | null
  const created = next?.info?.time?.created
  return typeof created === "number" && Number.isFinite(created)
    ? created
    : null
}

/** The source and every branch below it, through any number of splits. */
export function forkLineage(
  source: string,
  forks: readonly ThreadFork[],
): ReadonlySet<string> {
  const lineage = new Set([source])
  let grew = true
  while (grew) {
    grew = false
    for (const row of forks) {
      if (!lineage.has(row.sourceSessionId)) continue
      if (lineage.has(row.sessionId)) continue
      lineage.add(row.sessionId)
      grew = true
    }
  }
  return lineage
}

export function forkAncestors(
  sessionId: string,
  forks: readonly ThreadFork[],
): string[] {
  const bySession = new Map(forks.map((row) => [row.sessionId, row]))
  const seen = new Set([sessionId])
  const ancestors: string[] = []
  let cur = bySession.get(sessionId)
  while (cur && !seen.has(cur.sourceSessionId)) {
    seen.add(cur.sourceSessionId)
    ancestors.push(cur.sourceSessionId)
    cur = bySession.get(cur.sourceSessionId)
  }
  return ancestors
}

export function forkFamily(
  sessionId: string,
  forks: readonly ThreadFork[],
): ReadonlySet<string> {
  const ancestors = forkAncestors(sessionId, forks)
  const root = ancestors[ancestors.length - 1] ?? sessionId
  return forkLineage(root, forks)
}

/**
 * The newest a delegation can be and still have reached each branch from
 * the source's shared history: no later than every split on the path down
 * to it. A council created after one of those splits was started below it
 * and belongs to the branch that started it, even once that branch's own
 * branch holds it. Undefined for a thread that is not below the source.
 */
export function reachedFrom(
  source: string,
  forks: readonly ThreadFork[],
): ReadonlyMap<string, number> {
  const reached = new Map<string, number>()
  let grew = true
  while (grew) {
    grew = false
    for (const row of forks) {
      const above =
        row.sourceSessionId === source
          ? Number.POSITIVE_INFINITY
          : reached.get(row.sourceSessionId)
      if (above === undefined) continue
      const limit = Math.min(above, row.createdAt)
      if (reached.get(row.sessionId) === limit) continue
      reached.set(row.sessionId, limit)
      grew = true
    }
  }
  return reached
}

/**
 * The watches a split hands to the new branch: the delegations its copied
 * history shows, wherever the conversation last left them.
 *
 * - The source's own: those created up to the fork boundary. A council the
 *   source started after that message is not in the branch's history and
 *   stays with the source.
 * - An earlier branch's: only what reached it from this conversation
 *   (`reachedFrom`). The councils that branch started afterwards are its
 *   own and never travel on.
 */
export function handoverWatches(input: {
  watches: readonly DelegationWatch[]
  forks: readonly ThreadFork[]
  source: string
  boundaryAt: number | null
}): DelegationWatch[] {
  const lineage = forkLineage(input.source, input.forks)
  const reached = reachedFrom(input.source, input.forks)
  return input.watches.filter((watch) => {
    if (!lineage.has(watch.creatorSessionId)) return false
    if (input.boundaryAt !== null && watch.createdAt > input.boundaryAt)
      return false
    if (watch.creatorSessionId === input.source) return true
    return watch.createdAt <= (reached.get(watch.creatorSessionId) ?? -1)
  })
}

// The wake rows queued for the coordinators that lost watches: a completion
// or deferred-relaunch report nobody read yet belongs to the delegations it
// names, so it follows them to the branch.
function moveQueuedWakes(
  db: Db,
  userId: string,
  donors: ReadonlySet<string>,
  to: string,
  moving: readonly DelegationWatch[],
): number {
  const subjects = new Set(moving.map((watch) => watch.subjectSessionId))
  const councils = new Set(
    moving
      .map((watch) => watch.councilId)
      .filter((id): id is string => Boolean(id)),
  )
  let moved = 0
  for (const donor of donors) {
    for (const row of db.threadQueue(userId, donor, { internalOnly: true })) {
      const meta = parseQueueMeta(row.meta)
      if (!meta) continue
      const follows =
        (meta.subject !== undefined && subjects.has(meta.subject)) ||
        (meta.councilId !== undefined && councils.has(meta.councilId))
      if (!follows) continue
      db.enqueueThreadMessage({
        id: crypto.randomUUID(),
        userId,
        sessionId: to,
        text: row.text,
        files: row.files,
        meta: row.meta,
        createdAt: row.createdAt,
      })
      db.deleteThreadQueueItem(userId, row.id)
      moved += 1
    }
  }
  return moved
}

/**
 * Records the split and hands the branch the conversation's delegations:
 * the lineage row, the watches, then the wake rows queued for them. Wake
 * state travels untouched — a member already woken this cycle stays woken.
 */
export function handOverDelegations(
  db: Db,
  input: {
    userId: string
    source: string
    branch: string
    messageId: string
    boundaryAt: number | null
    createdAt: number
  },
): Handover {
  const forks = db.threadForks(input.userId)
  const moving = handoverWatches({
    watches: db.delegationWatchesAll(input.userId),
    forks,
    source: input.source,
    boundaryAt: input.boundaryAt,
  })
  db.setThreadFork({
    userId: input.userId,
    sessionId: input.branch,
    sourceSessionId: input.source,
    messageId: input.messageId,
    createdAt: input.createdAt,
  })
  const watches = db.rehomeDelegationWatches(
    input.userId,
    moving.map((watch) => watch.id),
    input.branch,
  )
  const donors = new Set(moving.map((watch) => watch.creatorSessionId))
  const queued =
    moving.length > 0
      ? moveQueuedWakes(db, input.userId, donors, input.branch, moving)
      : 0
  return { watches, queued }
}

// The delegations a branch inherited at its split that it still holds: a
// watch created before the branch existed.
function inheritedWatches(
  watches: readonly DelegationWatch[],
  fork: ThreadFork,
): DelegationWatch[] {
  return watches.filter(
    (watch) =>
      watch.creatorSessionId === fork.sessionId &&
      watch.createdAt <= fork.createdAt,
  )
}

/**
 * A deleted branch gives back what it inherited, when the thread it was
 * forked from is still there to receive it. Deleting a coordinator drops
 * its watches (`cleanupDeletedThread`), which is right for a council the
 * branch started and wrong for one it only borrowed: the source would lose
 * the wake for a team it still runs. Nothing moves when the source is gone
 * or cannot be verified — those watches then go the way of every deleted
 * coordinator's.
 */
export async function releaseBranchDelegations(
  db: Db,
  userId: string,
  sessionId: string,
): Promise<void> {
  if (typeof db.threadForks !== "function") return
  const fork = db.threadForks(userId).find((row) => row.sessionId === sessionId)
  if (!fork) return
  const inherited = db
    .delegationWatchesByCreator(userId, sessionId)
    .filter((watch) => watch.createdAt <= fork.createdAt)
  if (inherited.length === 0) return
  const resolved = await resolveDesktopDaemon(db, { id: userId })
  if (!resolved.ready) return
  const source = await fetch(
    `${resolved.base}/session/${encodeURIComponent(fork.sourceSessionId)}`,
    {
      headers: resolved.headers,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    },
  ).catch(() => null)
  if (!source?.ok) return
  // Re-read inherited watches after the async fetch so watches handed over to
  // a child fork meanwhile are never stolen back.
  const currentInherited = db
    .delegationWatchesByCreator(userId, sessionId)
    .filter((watch) => watch.createdAt <= fork.createdAt)
  if (currentInherited.length === 0) return
  db.rehomeDelegationWatches(
    userId,
    currentInherited.map((watch) => watch.id),
    fork.sourceSessionId,
  )
  moveQueuedWakes(
    db,
    userId,
    new Set([sessionId]),
    fork.sourceSessionId,
    currentInherited,
  )
}

const memberList = (rows: readonly DelegationWatch[]) =>
  [...new Set(rows.map((row) => row.subjectSessionId))].join(", ")

export function forkIdentityLine(
  db: Db,
  userId: string,
  sessionId: string,
): string {
  if (typeof db.threadForks !== "function") return ""
  const forks = db.threadForks(userId)
  if (forks.length === 0) return ""
  const ancestors = forkAncestors(sessionId, forks)
  if (ancestors.length === 0) return ""
  const stale = ancestors.join(", ")
  const plural = ancestors.length > 1
  return (
    `Forked thread: this conversation was split from ${ancestors[0]} and now has its own session id ${sessionId}. ` +
    `Earlier tool calls in the copied history still show ${stale}; never reuse ${plural ? "those old session ids" : stale} for --from or --session — ` +
    `always pass ${sessionId} so councils, previews, and browser commands stay bound to this thread.`
  )
}

/**
 * The system line that keeps a split conversation coherent, for whichever
 * side of it is being prompted:
 * - the branch, while it holds inherited delegations: they report here,
 *   whatever parent its copied history names;
 * - the source, while a branch of it holds them: their wakes go there.
 * Both name the members, since the source may still run councils of its
 * own. Empty for every other thread, and once nothing inherited remains.
 */
export function forkHandoverLine(
  db: Db,
  userId: string,
  sessionId: string,
): string {
  if (typeof db.threadForks !== "function") return ""
  const forks = db.threadForks(userId)
  if (forks.length === 0) return ""
  const watches = db.delegationWatchesAll(userId)
  const fork = forks.find((row) => row.sessionId === sessionId)
  if (fork) {
    const inherited = inheritedWatches(watches, fork)
    if (inherited.length > 0)
      return (
        "Thread handover: this conversation is a branch, forked from another thread up to one of its messages. " +
        `The delegations its copied history shows were handed over to THIS thread at the split (members ${memberList(inherited)}): ` +
        "their completion wakes, deferred-relaunch notices and notify-parent messages come here, whatever session the history names as their coordinator (ob-thread parent <member> names this one). " +
        `Your session id is ${sessionId}: name it as the parent when you brief, resume or relaunch one of those members, and report their results in this thread.`
      )
  }
  // For the source, only what reached a branch from this conversation
  // counts: a council an intermediate branch started is not its own.
  const reached = reachedFrom(sessionId, forks)
  const branches = forks.filter((row) => {
    if (row.sessionId === sessionId) return false
    const limit = reached.get(row.sessionId)
    return (
      limit !== undefined &&
      watches.some(
        (watch) =>
          watch.creatorSessionId === row.sessionId && watch.createdAt <= limit,
      )
    )
  })
  if (branches.length === 0) return ""
  const named = branches.map((row) => row.sessionId).join(", ")
  const members = memberList(
    branches.flatMap((row) =>
      watches.filter(
        (watch) =>
          watch.creatorSessionId === row.sessionId &&
          watch.createdAt <= (reached.get(row.sessionId) ?? -1),
      ),
    ),
  )
  const who =
    branches.length === 1
      ? `A branch of this conversation (${named}) now coordinates`
      : `Branches of this conversation (${named}) now coordinate`
  return (
    `Thread handover: ${who} the members this conversation handed over at the split — ${members}. ` +
    "Their completion wakes go to that branch, not here. A post to one of those members from this thread has its report land there: say so instead of promising a report in this thread."
  )
}
