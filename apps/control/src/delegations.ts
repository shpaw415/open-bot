import type { Db, DelegationKind, User } from "@open-bot/db"
import { waitingQuestion } from "./agent-questions"
import { PROVIDER_LIMIT } from "./cli-bridge/providers"
import { resolveDesktopDaemon } from "./desktop-daemon"
import type { EventHub } from "./events"
import { emittedAtSentence, instantOf } from "./internal-prompt"
import {
  councilResumeCommand,
  councilResumeLine,
  reviewForCouncil,
} from "./plugin-review-state"
import { reviewCompaction, reviewReplayFailure } from "./review-compaction"
import { isSessionSendLocked } from "./session-send-lock"
import {
  fetchSessionStatusMap,
  reviewPending,
  type SessionStatusMap,
  sessionObservation,
} from "./session-state"
import { TAIL_MESSAGES } from "./stale-wake"
import { forkFamily } from "./thread-handover"
import {
  enqueueDelegationMessage,
  parseQueueMeta,
  type QueueMeta,
  queuedMetaExists,
} from "./thread-queue-enqueue"

// Delegation wake-ups: when a delegated session (a council member or a
// persona teammate) finishes its current work, the coordinating thread is
// re-prompted so it can read the results and report to the user — without
// this, the coordinator ends its turn after starting the team and nothing
// ever brings it back.
//
// Mechanics mirror the stuck-turn watchdog and plugin hooks: the opencode SSE
// pump feeds every forwarded event here; `session.idle` for a watched subject
// triggers a wake once every sibling subject of the same delegation is idle,
// appended to the creator's persisted message queue, behind existing user
// messages. The shared queue waits for the creator to be idle. A busy
// status for a subject re-arms its rows
// so follow-up work (`ob-thread post`, dashboard prompts) wakes again.

const REPLY_TAIL = 400

const inFlight = new Set<string>()
const holderInFlight = new Set<string>()
// Subjects already holder-woken since their last activity. A busy event
// for the subject re-arms it (dispatchDelegationWakes), so a resumed member
// that stalls again wakes the coordinator once more — but a quiet stalled
// holder never re-wakes on every idle event it emits.
const holderWoken = new Set<string>()
// Monotonic per-subject busy/rearm counter: lets queueCreator and holderWake
// detect when a member was re-prompted while transcript summaries were being
// fetched, preventing a stale completion wake from stamping wokenAt on a
// running turn.
const subjectBusyGen = new Map<string, number>()

export function rearmSubject(
  db: Db,
  userId: string,
  sessionId: string,
): void {
  const key = `${userId}\0${sessionId}`
  subjectBusyGen.set(key, (subjectBusyGen.get(key) ?? 0) + 1)
  holderWoken.delete(key)
  db.rearmDelegation?.(userId, sessionId)
}

// Resume keeps the old sessions for inspection and cleanup. Only the
// reviewers on the current roster can hold or trigger the next wake.
function councilWatches(db: Db, userId: string, councilId: string) {
  const rows = db.delegationWatchesByCouncil(userId, councilId)
  if (!councilId.startsWith("plugin-review:")) return rows
  const members = reviewForCouncil(db, userId, councilId)?.members
  if (!Array.isArray(members) || !members.length) return rows
  const current = new Set(members.map((m) => m.sessionId))
  return rows.filter((row) => current.has(row.subjectSessionId))
}

// Emission-time membership fingerprint of a council: the sorted member
// session ids hashed. A wake carries it; the flush compares it to the
// current membership so a stale snapshot is bannered, never replayed as
// proof that the present members finished (#238).
export function councilMembersHash(
  db: Db,
  userId: string,
  councilId: string,
): string {
  const ids = councilWatches(db, userId, councilId)
    .map((row) => row.subjectSessionId)
    .sort()
  return new Bun.CryptoHasher("sha256").update(ids.join("\n")).digest("hex")
}

/**
 * A council is closed once its row and every membership watch are gone (a
 * close deletes the member sessions, which drops their watch rows). A
 * missing row with surviving watches is an inconsistency, not a closure.
 * The one test both the queue flush and a deferred relaunch use.
 */
export function councilClosed(
  db: Db,
  userId: string,
  councilId: string,
): boolean {
  return (
    !db.councilById(councilId, userId) &&
    db.delegationWatchesByCouncil(userId, councilId).length === 0
  )
}

export type ResolvedCreator = {
  creator: string | null
  warning: string | null
  redirected?: boolean
}

export type ResolveCreatorOptions = {
  callerSessionId?: string
  db?: Db
  userId?: string
}

export function eventSessionId(event: {
  type?: unknown
  properties?: unknown
}): string | null {
  const props = event.properties as
    | { sessionID?: unknown; info?: { id?: unknown } }
    | undefined
  if (typeof props?.sessionID === "string" && props.sessionID)
    return props.sessionID
  if (typeof props?.info?.id === "string" && props.info.id) return props.info.id
  return null
}

// A session may anchor a wake only if it is a top-level chat thread: not a
// subagent (parentID) and not a hidden worker:/cron-run: session.
export function wakeableSessionRow(row: {
  id?: unknown
  parentID?: unknown
  title?: unknown
}): boolean {
  if (typeof row.id !== "string" || !row.id) return false
  if (row.parentID) return false
  if (typeof row.title !== "string") return false
  return !row.title.startsWith("worker:") && !row.title.startsWith("cron-run:")
}

// An explicit --from may also name a managed worker session (#3): a council
// member delegating a reviewer names its own worker: session, and that
// nested chain needs the same completion wake. Inference stays top-level
// only (wakeableSessionRow); subagents and ephemeral cron runs never anchor.
export function explicitWakeableSessionRow(row: {
  id?: unknown
  parentID?: unknown
  title?: unknown
}): boolean {
  if (typeof row.id !== "string" || !row.id) return false
  if (row.parentID) return false
  if (typeof row.title !== "string") return false
  return !row.title.startsWith("cron-run:")
}

async function fetchJson<T>(
  base: string,
  headers: Record<string, string>,
  path: string,
): Promise<T | null> {
  const res = await fetch(`${base}${path}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!res?.ok) return null
  return (await res.json().catch(() => null)) as T | null
}

async function opencodeContext(
  db: Db,
  userId: string,
): Promise<{ base: string; headers: Record<string, string> } | null> {
  const resolved = await resolveDesktopDaemon(db, { id: userId })
  return resolved.ready
    ? { base: resolved.base, headers: resolved.headers }
    : null
}

// The caller is busy awaiting the ob-thread call, so /session/status lists it
// as busy; exactly one busy top-level chat pins the creator. Ambiguous or
// quiet moments return null and the wake simply never arms.
async function inferBusyChat(
  base: string,
  headers: Record<string, string>,
): Promise<string | null> {
  const status = await fetchJson<Record<string, { type?: string }>>(
    base,
    headers,
    "/session/status",
  )
  if (!status) return null
  const busy = new Set(
    Object.entries(status)
      .filter(([, row]) => row?.type && row.type !== "idle")
      .map(([id]) => id),
  )
  const sessions = await fetchJson<
    { id?: unknown; parentID?: unknown; title?: unknown }[]
  >(base, headers, "/session")
  if (!sessions || !Array.isArray(sessions)) return null
  // Members and helpers of earlier delegations may legitimately be busy —
  // they can never be creators, so only wakeable chat sessions compete.
  const candidates = sessions
    .filter(
      (row) =>
        typeof row?.id === "string" &&
        busy.has(row.id) &&
        wakeableSessionRow(row),
    )
    .map((row) => row.id as string)
  return candidates.length === 1 ? candidates[0] : null
}

async function resolveCallerSession(
  base: string,
  headers: Record<string, string>,
  callerSessionId: string,
): Promise<string | null> {
  let current = callerSessionId.trim()
  if (!current) return null
  const seen = new Set<string>()
  for (let depth = 0; depth < 4; depth++) {
    if (seen.has(current)) return null
    seen.add(current)
    const row = await fetchJson<{
      id?: unknown
      parentID?: unknown
      title?: unknown
    }>(base, headers, `/session/${encodeURIComponent(current)}`)
    if (!row || typeof row.id !== "string" || !row.id) return null
    if (typeof row.parentID === "string" && row.parentID) {
      current = row.parentID
      continue
    }
    return explicitWakeableSessionRow(row) ? row.id : null
  }
  return null
}

async function resolveForkedPeer(
  base: string,
  headers: Record<string, string>,
  fromRaw: string,
  db: Db,
  userId: string,
): Promise<ResolvedCreator | null> {
  if (typeof db.threadForks !== "function") return null
  const forks = db.threadForks(userId)
  if (forks.length === 0) return null
  const family = forkFamily(fromRaw, forks)
  if (family.size <= 1) return null
  const status = await fetchSessionStatusMap(base, headers)
  if (!status) return null
  const isBusy = (id: string) =>
    Boolean(status[id]?.type && status[id]?.type !== "idle")
  if (isBusy(fromRaw)) return null
  const busyPeers = [...family].filter((id) => id !== fromRaw && isBusy(id))
  if (busyPeers.length === 0) return null
  if (busyPeers.length > 1) {
    return {
      creator: null,
      warning: `--from ${fromRaw} is idle while multiple related forked threads are active (${busyPeers.join(", ")}); pass your own session id`,
    }
  }
  const peer = busyPeers[0] as string
  const peerRow = await fetchJson<{
    id?: unknown
    parentID?: unknown
    title?: unknown
  }>(base, headers, `/session/${encodeURIComponent(peer)}`)
  if (!peerRow || !explicitWakeableSessionRow(peerRow)) return null
  return {
    creator: peer,
    warning: `--from ${fromRaw} is idle while related forked thread ${peer} is active; wake armed for ${peer}`,
    redirected: true,
  }
}

// `--from` (the coordinating agent's own session id) wins when valid; a
// missing or invalid value falls back to busy-chat inference. A warning is
// surfaced to the caller so a wrong id is visible in the CLI output instead
// of silently disabling the wake.
export async function resolveDelegationCreator(
  base: string,
  headers: Record<string, string>,
  fromRaw: string,
  opts?: ResolveCreatorOptions,
): Promise<ResolvedCreator> {
  const callerRaw = opts?.callerSessionId?.trim() ?? ""
  if (callerRaw) {
    const caller = await resolveCallerSession(base, headers, callerRaw)
    if (caller) {
      if (!fromRaw || fromRaw === caller)
        return { creator: caller, warning: null }
      return {
        creator: caller,
        warning: `--from ${fromRaw} did not match the running session (${caller}); wake armed for ${caller}`,
        redirected: true,
      }
    }
  }
  if (fromRaw) {
    const row = await fetchJson<{
      id?: unknown
      parentID?: unknown
      title?: unknown
    }>(base, headers, `/session/${encodeURIComponent(fromRaw)}`)
    if (row && explicitWakeableSessionRow(row)) {
      if (opts?.db && opts.userId) {
        const peer = await resolveForkedPeer(
          base,
          headers,
          fromRaw,
          opts.db,
          opts.userId,
        )
        if (peer) return peer
      }
      return { creator: fromRaw, warning: null }
    }
  }
  const inferred = await inferBusyChat(base, headers)
  if (!fromRaw) return { creator: inferred, warning: null }
  return {
    creator: inferred,
    warning: `--from ignored: ${fromRaw} is not a wakeable session (a top-level chat or a managed worker thread)`,
  }
}

// The delegating (parent) session recorded for a managed thread, newest
// watch first — what `ob-thread parent` and notify-parent resolve against
// (#62). Null when the thread was not delegated (or its watch is gone).
export function delegationCreatorOf(
  db: Db,
  userId: string,
  subjectSessionId: string,
): string | null {
  if (typeof db.delegationWatchesBySubject !== "function") return null
  const rows = db.delegationWatchesBySubject(userId, subjectSessionId)
  if (!rows.length) return null
  const newest = [...rows].sort(
    (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
  )[0]
  return newest?.creatorSessionId ?? null
}

export function recordDelegation(
  db: Db,
  userId: string,
  kind: DelegationKind,
  creatorSessionId: string,
  subjectSessionId: string,
  councilId: string | null,
): void {
  db.createDelegationWatch({
    id: crypto.randomUUID(),
    userId,
    kind,
    creatorSessionId,
    subjectSessionId,
    councilId,
    createdAt: Date.now(),
    wokenAt: null,
    pending: false,
  })
}

// A standalone watch is the only link to the coordinator. Keep the subject,
// its questions and the creator's own messages intact. Removing unsent rows
// also revokes the queue sender's permit while it prepares a prompt.
export function detachStandalone(db: Db, userId: string, id: string, hub?: EventHub) {
  const changed = new Set<string>()
  const detached = db.atomic(() => {
    const watches = db.delegationWatchesBySubject(userId, id)
    if (
      db.councilMemberBySession(userId, id) ||
      db.sandboxBySession(id)?.userId === userId ||
      watches.some((row) => row.kind !== "persona" || row.councilId !== null)
    )
      return null
    if (!watches.length) return false
    for (const creator of new Set(watches.map((row) => row.creatorSessionId))) {
      for (const row of db.threadQueue(userId, creator, { internalOnly: true })) {
        const meta = parseQueueMeta(row.meta)
        if (meta?.subject !== id || meta.councilId) continue
        if (meta.kind !== "holder" && meta.kind !== "interim" && meta.kind !== "delegation")
          continue
        db.deleteThreadQueueItem(userId, row.id)
        changed.add(creator)
      }
    }
    db.deleteDelegationWatches(userId, id)
    return true
  })
  if (detached) {
    holderWoken.delete(`${userId}\0${id}`)
    for (const sessionId of changed)
      hub?.emit(userId, { type: "queue.changed", properties: { sessionId } })
    hub?.emit(userId, { type: "threads.changed" })
  }
  return detached
}

// Dashboard read for the thread list's delegated-busy indicator: every
// delegation watch row as creator → subject pairs. The client lifts a hidden
// subject's busy state onto the creator's row (a council member's `worker:`
// thread never appears in the list, so the coordinating thread is the only
// place its activity can show). Cookie and LLM-token auth, like councils.
export function isDelegationsPath(pathname: string): boolean {
  return pathname === "/api/delegations"
}

export function handleDelegations(
  req: Request,
  url: URL,
  db: Db,
  user: User,
): Response | null {
  if (url.pathname !== "/api/delegations" || req.method !== "GET") return null
  const watches = db.delegationWatchesAll(user.id).map((row) => ({
    kind: row.kind,
    creator: row.creatorSessionId,
    subject: row.subjectSessionId,
    councilId: row.councilId,
  }))
  return Response.json({ watches })
}

export function dispatchDelegationWakes(
  db: Db,
  userId: string,
  event: { type?: unknown; properties?: unknown },
  hub?: EventHub,
): void {
  const type = typeof event.type === "string" ? event.type : ""
  const sessionId = eventSessionId(event)
  if (!sessionId) return
  if (type === "session.idle") {
    void handleDelegationIdle(db, userId, sessionId, hub).catch(console.error)
    return
  }
  // Idle status, metadata and late message updates can repeat after delivery.
  const props = event.properties as { status?: { type?: unknown } } | undefined
  if (type !== "session.status" || props?.status?.type !== "busy") return
  rearmSubject(db, userId, sessionId)
}

type StatusMap = SessionStatusMap

// Reviewer watches survive their wake until the author closes the review.
// A queued verdict still needs the author's follow-up turn (#369).
function awaitingReview(db: Db, userId: string, sessionId: string): boolean {
  return db
    .delegationWatchesByCreator(userId, sessionId)
    .some((row) => row.councilId?.startsWith("plugin-review:"))
}

// Recovery is only for an attempted launch predating this boot. Never replay
// a brief, and never infer completion from an empty or unreadable transcript.
export async function recoverMissingBriefs(
  db: Db,
  userId: string,
  boot: number,
  hub?: EventHub,
) {
  const candidates = db
    .allCouncilMembers(userId)
    .filter((row) => row.briefAt && row.briefAt <= boot)
  if (!candidates.length) return true
  const ctx = await opencodeContext(db, userId)
  if (!ctx) return false
  const map = await fetchSessionStatusMap(ctx.base, ctx.headers)
  if (!map) return false
  let verified = true
  for (const member of candidates) {
    const id = member.sessionId
    if (
      !db.delegationWatchesBySubject(userId, id).some((w) => w.wokenAt === null)
    )
      continue
    const messages = await fetchJson(
      ctx.base,
      ctx.headers,
      `/session/${encodeURIComponent(id)}/message?limit=1`,
    )
    if (!Array.isArray(messages)) verified = false
    if (
      member.councilId.startsWith("plugin-review:") &&
      !councilWatches(db, userId, member.councilId).some(
        (row) => row.subjectSessionId === id,
      )
    )
      continue
    const resume = councilResumeCommand(db, userId, member.councilId)
    const state = sessionObservation(map, id, messages, member.briefAt, resume)
    if (!state.relaunch || db.postJobsForTarget(userId, id).length) continue
    // Re-read the current coordinator after the network calls (fork/close).
    const council = db.councilById(member.councilId, userId)
    if (!council) continue
    for (const watch of db.delegationWatchesBySubject(userId, id)) {
      if (
        watch.councilId !== member.councilId ||
        watch.wokenAt !== null ||
        watch.pending
      )
        continue
      const emittedAt = Date.now()
      const creator = watch.creatorSessionId
      if (
        !queuedMetaExists(
          db,
          userId,
          creator,
          (m) => m.kind === "holder" && m.subject === id,
        )
      ) {
        enqueueDelegationMessage(
          db,
          userId,
          creator,
          formatNeverStartedWake(council.name, id, emittedAt, state.relaunch),
          hub,
          {
            kind: "holder",
            councilId: member.councilId,
            subject: id,
            emittedAt,
          },
        )
      }
      db.markDelegationsWoken(userId, [watch.id], emittedAt)
    }
  }
  return verified
}

// A missed idle event leaves no queue row for the normal drain to retry.
// Recover confirmed replies. A plugin review that has exhausted startup
// grace can also wake its coordinator for recovery, never as an approval.
export async function recoverCouncilCompletions(
  db: Db,
  userId: string,
  hub?: EventHub,
) {
  const councils = new Set(db.allCouncilMembers(userId).map((m) => m.councilId))
  const councilGroups = [...councils]
    .map((id) => councilWatches(db, userId, id))
    .filter((rows) => rows.some((r) => r.wokenAt === null && !r.pending))
  const standaloneGroups = (db.delegationWatchesAll?.(userId) ?? [])
    .filter((r) => r.kind === "persona" && !r.councilId && r.wokenAt === null && !r.pending)
    .map((r) => [r])
  const groups = [...councilGroups, ...standaloneGroups]
  if (!groups.length) return
  const ctx = await opencodeContext(db, userId)
  if (!ctx) return
  const status = await fetchSessionStatusMap(ctx.base, ctx.headers)
  if (!status) return
  for (const rows of groups) {
    // A member waiting for the user's answer has not completed: the answer
    // resumes it, and its finish wakes the coordinator then.
    const blocked = (id: string) =>
      (status[id] && status[id].type !== "idle") ||
      awaitingReview(db, userId, id) ||
      waitingQuestion(db, userId, id) !== null ||
      db.postJobsForTarget(userId, id).length ||
      db.threadQueueHeadId(userId, id) !== null
    if (rows.some((r) => blocked(r.subjectSessionId))) continue
    let complete = true
    for (const row of rows) {
      const tail = await fetchJson<unknown>(
        ctx.base,
        ctx.headers,
        `/session/${encodeURIComponent(row.subjectSessionId)}/message?limit=${TAIL_MESSAGES}`,
      )
      if (
        row.councilId?.startsWith("plugin-review:") &&
        (reviewPending(tail, row.subjectSessionId, row.createdAt) ===
          "stalled" ||
          reviewCompaction(tail, row.subjectSessionId) === "interrupted" ||
          reviewReplayFailure(tail, row.subjectSessionId))
      )
        continue
      const at = lastAssistantCompletedAt(tail)
      if (
        !at ||
        at < row.createdAt ||
        at > Date.now() - 10_000 ||
        lastTurnEnd(tail).state !== "done"
      ) {
        complete = false
        break
      }
    }
    if (!complete) continue
    const councilId = rows[0]?.councilId
    if (councilId) {
      const live = councilWatches(db, userId, councilId)
      if (
        live.length !== rows.length ||
        live.some((r) => !rows.some((old) => old.id === r.id))
      )
        continue
      const subject = live.find((r) => r.wokenAt === null && !r.pending)
      if (subject)
        await handleDelegationIdle(db, userId, subject.subjectSessionId, hub)
    } else if (rows[0]) {
      await handleDelegationIdle(db, userId, rows[0].subjectSessionId, hub)
    }
  }
}

export async function handleDelegationIdle(
  db: Db,
  userId: string,
  sessionId: string,
  hub?: EventHub,
): Promise<void> {
  const rows = db.delegationWatchesBySubject(userId, sessionId)
  const pending = db.pendingDelegationWatches(userId, sessionId)
  if (rows.length === 0 && pending.length === 0) return
  const ctx = await opencodeContext(db, userId)
  if (!ctx) return
  const status = await fetchSessionStatusMap(ctx.base, ctx.headers)
  if (!status) return
  if (pending.length > 0) await deliver(db, userId, ctx, status, pending, hub)
  const unwoken = rows.filter((row) => row.wokenAt === null && !row.pending)
  if (unwoken.length > 0) await deliver(db, userId, ctx, status, unwoken, hub)
}

// Last assistant text part in a session's message list — the member's answer
// for the status view. Textless assistant messages (tool-call-only) are
// skipped; an unreadable list degrades to "".
export function lastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      info?: { role?: unknown }
      parts?: unknown
    } | null
    if (!message || typeof message !== "object") continue
    if (message.info?.role !== "assistant") continue
    if (!Array.isArray(message.parts)) continue
    const text = message.parts
      .map((part) =>
        part &&
        typeof part === "object" &&
        part.type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n")
      .trim()
    if (text) return text.slice(-REPLY_TAIL)
  }
  return ""
}

// Newest message timestamp (completed, else created) in a message list —
// when the thread last did anything, for status reporting (#65).
export function lastActivityAt(messages: unknown): number | null {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const time = (
      messages[i] as {
        info?: { time?: { created?: unknown; completed?: unknown } }
      } | null
    )?.info?.time
    if (typeof time?.completed === "number") return time.completed
    if (typeof time?.created === "number") return time.created
  }
  return null
}

// When the newest assistant message of a session finished, from the
// `time.completed` it carries: a turn that was cut leaves none, and then
// the wake says nothing about when the work stopped.
export function lastAssistantCompletedAt(messages: unknown): number | null {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      info?: {
        role?: unknown
        summary?: unknown
        time?: { completed?: unknown }
      }
    } | null
    if (!message || typeof message !== "object") continue
    const info = message.info
    if (!info || info.role !== "assistant" || info.summary === true) continue
    // Only a time `Date` can print is a finish time: a corrupt one would
    // throw inside the wake that names it.
    return instantOf(info.time?.completed)
  }
  return null
}

export type TurnEnd = {
  state: "done" | "error" | "cut" | "empty" | "unknown"
  detail: string
}

// Provider errors that mean a metered limit, not a refusal: the same turn
// can run again once the limit lifts (#65). Re-exported from cli-bridge so
// the desktop bridge stays standalone without parent imports.
export { PROVIDER_LIMIT }

// "reset at 2026-12-08 07:20:34", "resets at 2026-12-08T07:20:34+02:00".
// Seconds are optional; the zone is whatever the provider printed, if any.
const RESET_AT =
  /\bresets?\s+at\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?/i

/**
 * When a provider usage limit lifts, read off the provider's own error
 * text ("Your limit will reset at 2026-12-08 07:20:34") as an ISO instant,
 * or null when the text names no stamp (#285). A stamp printed without a
 * zone is read as UTC: nothing in the message states one. An impossible
 * date (month 13, hour 25) is not a stamp — `Date.UTC` would silently roll
 * it into another day — so the fields are checked before the instant is
 * trusted.
 */
export function providerResetAt(detail: string): string | null {
  const match = RESET_AT.exec(detail)
  if (!match) return null
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number)
  const second = Number(match[6] ?? 0)
  const zone = match[7]
  const printed = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  if (
    printed.getUTCFullYear() !== year ||
    printed.getUTCMonth() !== month - 1 ||
    printed.getUTCDate() !== day ||
    printed.getUTCHours() !== hour ||
    printed.getUTCMinutes() !== minute
  )
    return null
  let ms = printed.getTime()
  if (zone && zone.toUpperCase() !== "Z") {
    const offset = zoneOffsetMinutes(zone)
    if (offset === null) return null
    ms -= offset * 60_000
  }
  return new Date(ms).toISOString()
}

/**
 * A zone offset as minutes east of UTC (`+02:00` → 120), or null when it
 * is not a real one: hours past 23 or minutes past 59 are a typo, not a
 * zone, and must not move a stamp by days.
 */
export function zoneOffsetMinutes(zone: string): number | null {
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)
  if (!match) return null
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return null
  return (match[1] === "+" ? 1 : -1) * (hours * 60 + minutes)
}

// How long after the provider's stated reset a relaunch is scheduled:
// limits lift a moment after the printed minute, and the cron sweep has
// its own 30 s granularity.
export const DEFERRED_POST_MARGIN_MS = 5 * 60_000

/** The `--at` value of a deferred relaunch: the reset plus the margin, ISO with `Z` and no milliseconds. */
export function deferredRelaunchAt(resetAt: string): string {
  return new Date(Date.parse(resetAt) + DEFERRED_POST_MARGIN_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
}

/**
 * The next action a coordinator takes for a member stalled on a usage
 * limit: the relaunch is deferred to just after the reset, in one command.
 * A post before then fails with the same limit.
 */
export function deferredRelaunchLine(
  sessionId: string,
  resetAt: string,
  resume?: string | null,
): string {
  // A plugin reviewer is never posted to: it is resumed once the limit lifts.
  if (resume)
    return `The provider says the limit resets at ${resetAt}. Resume only after that time. ${councilResumeLine(resume)}`
  return `The provider says the limit resets at ${resetAt}. Defer the relaunch: \`ob-thread post ${sessionId} --at ${deferredRelaunchAt(resetAt)} "continue: ..."\`.`
}

const TURN_DETAIL_LIMIT = 160

// Provider text is kept verbatim up to the limit. A reset stamp past the
// cut is appended rather than lost: it is the one datum a deferred
// relaunch needs (#285).
function clipErrorDetail(raw: string): string {
  if (raw.length <= TURN_DETAIL_LIMIT) return raw
  const head = `${raw.slice(0, TURN_DETAIL_LIMIT - 1)}…`
  const stamp = RESET_AT.exec(raw)
  if (stamp && stamp.index + stamp[0].length > TURN_DETAIL_LIMIT)
    return `${head} (${stamp[0].trim()})`
  return head
}

// How the newest assistant turn actually ended, for the stalled-vs-done
// signal coordinators asked for: members were going idle mid-analysis
// (output limit, provider error, aborted loop) and the wake said "finished
// their work" either way. `done` is an explicit stop finish; `cut` is any
// other finish reason or an abort; `error` carries the provider/turn error;
// `empty` is no assistant message at all; `unknown` is a reply with neither
// finish nor error recorded (older opencode shapes).
export function lastTurnEnd(messages: unknown): TurnEnd {
  // An unreadable message list is not evidence of an empty turn.
  if (!Array.isArray(messages)) return { state: "unknown", detail: "" }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      info?: {
        role?: unknown
        finish?: unknown
        error?: unknown
        summary?: unknown
      }
    } | null
    if (!message || typeof message !== "object") continue
    const info = message.info
    if (!info || info.role !== "assistant" || info.summary === true) continue
    const error = info.error
    if (error && typeof error === "object") {
      const row = error as {
        name?: unknown
        data?: { message?: unknown }
      }
      const name = typeof row.name === "string" ? row.name : ""
      const raw =
        typeof row.data?.message === "string" && row.data.message
          ? row.data.message
          : name
      if (/abort/i.test(name) || /abort/i.test(raw))
        return { state: "cut", detail: "turn was aborted" }
      if (raw)
        return {
          state: "error",
          detail: clipErrorDetail(raw),
        }
    }
    const finish = typeof info.finish === "string" ? info.finish : ""
    if (finish === "stop") return { state: "done", detail: "" }
    if (finish === "length")
      return {
        state: "cut",
        detail: "stopped at the output limit (finish: length)",
      }
    if (finish === "tool-calls")
      return {
        state: "cut",
        detail:
          "ended right after tool calls with no final reply (finish: tool-calls — possible step cap or interrupted loop)",
      }
    if (finish) return { state: "cut", detail: `ended with finish: ${finish}` }
    return { state: "unknown", detail: "" }
  }
  return { state: "empty", detail: "no assistant reply" }
}

// States that mean "idle, but probably not done" when a member goes quiet.
export function turnEndStalled(end: TurnEnd): boolean {
  return end.state === "error" || end.state === "cut" || end.state === "empty"
}

export type StopSource = {
  source: "watchdog" | "provider" | "unknown"
  detail: string
  findingId?: string
  findingTitle?: string
  /** `usage_limit` when the provider stopped the turn on a metered limit —
   * the one stall a deferred relaunch fixes (#285). Absent otherwise. */
  stopKind?: "usage_limit"
}

const PROVIDER_REFUSAL =
  /flagged|cybersecurity|risk|policy|refus|content.?filter|safety|violat/i

/**
 * Who ended a stalled turn (#169): a watchdog stop and a provider policy
 * refusal both leave a flagged-content lastError, and `ob-thread wait` could
 * not tell them apart. The watchdog records a structured finding with
 * action "stopped" for exactly the session it aborted, so that is the
 * authority — matched by time against the turn's own end, never by prose.
 * Only a finding with no matching turn end falls back to classifying the
 * provider's error text; anything else stays honestly "unknown". A usage
 * limit is a provider stop of its own kind (#285): not a refusal, and the
 * turn resumes by itself once `resetAt` passes.
 */
export function stopSourceFor(
  db: Db,
  userId: string,
  sessionId: string,
  end: TurnEnd,
  turnEndedAt: number | null,
): StopSource {
  // The status view is a convenience surface: a DB without the lookup
  // (older schema, a stub in tests) degrades to the error-text rules
  // instead of failing the whole receipt.
  const stopped = db.latestStoppedWatchdogFinding?.(userId, sessionId) ?? null
  if (stopped) {
    // The finding is recorded just before the abort lands on the turn, so
    // the turn ends within [finding - 2s, finding + 2min]. A later wrap-up
    // prompt is its own turn; the stop is still the reason this member went
    // quiet, so a recent stop is reported even when the newest turn is done.
    const recent =
      turnEndedAt !== null &&
      turnEndedAt >= stopped.lastSeenAt - 2_000 &&
      turnEndedAt <= stopped.lastSeenAt + 120_000
    const fresh = Date.now() - stopped.lastSeenAt < 30 * 60_000
    if (recent || (fresh && turnEndStalled(end))) {
      return {
        source: "watchdog",
        detail: stopped.title,
        findingId: stopped.id,
        findingTitle: stopped.title,
      }
    }
  }
  if (end.state === "error" && PROVIDER_LIMIT.test(end.detail))
    return { source: "provider", detail: end.detail, stopKind: "usage_limit" }
  if (end.state === "error" && PROVIDER_REFUSAL.test(end.detail))
    return { source: "provider", detail: end.detail }
  return { source: "unknown", detail: end.detail }
}

type WatchRow = {
  createdAt?: number
  id: string
  kind: DelegationKind
  creatorSessionId: string
  subjectSessionId: string
  councilId: string | null
  wokenAt: number | null
  pending: boolean
}

async function deliver(
  db: Db,
  userId: string,
  ctx: { base: string; headers: Record<string, string> },
  status: StatusMap,
  rows: WatchRow[],
  hub?: EventHub,
): Promise<void> {
  const idleProofs = new Map<string, Promise<boolean>>()
  const knownIdle = (row: WatchRow) => {
    const sessionId = row.subjectSessionId
    const review = row.councilId?.startsWith("plugin-review:")
    if (
      awaitingReview(db, userId, sessionId) ||
      isSessionSendLocked(userId, sessionId)
    )
      return false
    let proof = idleProofs.get(sessionId)
    if (!proof) {
      proof = (async () => {
        if (status[sessionId] && (!review || status[sessionId].type !== "idle"))
          return status[sessionId].type === "idle"
        const messages = await fetchJson<unknown>(
          ctx.base,
          ctx.headers,
          `/session/${encodeURIComponent(sessionId)}/message?limit=${TAIL_MESSAGES}`,
        )
        if (review) {
          const pending = reviewPending(messages, sessionId, row.createdAt)
          return pending === null || pending === "stalled"
        }
        return sessionObservation(status, sessionId, messages).running === false
      })()
      idleProofs.set(sessionId, proof)
    }
    return proof
  }
  const groups = new Map<
    string,
    {
      kind: DelegationKind
      creator: string
      councilId: string | null
      rows: WatchRow[]
    }
  >()
  for (const row of rows) {
    const key = `${row.kind}:${row.creatorSessionId}:${row.councilId ?? ""}`
    const group = groups.get(key) ?? {
      kind: row.kind,
      creator: row.creatorSessionId,
      councilId: row.councilId,
      rows: [],
    }
    group.rows.push(row)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    let rows2Wake: WatchRow[]
    if (group.kind === "council" && group.councilId) {
      const siblings = councilWatches(db, userId, group.councilId)
      if (!group.rows.some((row) => siblings.some((s) => s.id === row.id)))
        continue
      // Marking the whole group (not just the idling member's row) is what
      // makes the wake once-per-completion: a member that idled earlier in
      // this cycle must not re-arm a duplicate wake later. Pending rows are
      // included — they are the deferred delivery itself.
      rows2Wake = siblings.filter((row) => row.wokenAt === null)
      const idleFlags = await Promise.all(siblings.map(knownIdle))
      const idleRows = siblings.filter((_, index) => idleFlags[index] === true)
      if (!idleFlags.every(Boolean)) {
        // A member that asked the user is told now, while its siblings
        // still run: the user should learn of it as soon as it is asked.
        await waitingWake(
          db,
          userId,
          group.councilId,
          group.creator,
          idleRows,
          hub,
        )
        // A member that went idle WITHOUT a clean completion while its
        // siblings still run never triggers the all-idle wake, so a
        // coordinator could sit on a stalled holder indefinitely (#227).
        // Wake it once per stalled member with a distinct note: verify the
        // deliverables, then resume — never an automatic replacement.
        await holderWake(
          db,
          userId,
          ctx,
          group.councilId,
          group.creator,
          idleRows,
          hub,
        )
        continue
      }
      // A member that asked the user and stopped is not a finished member:
      // the council completes once the answer has resumed it and it ended.
      const held = await waitingWake(
        db,
        userId,
        group.councilId,
        group.creator,
        idleRows,
        hub,
      )
      if (held) continue
    } else {
      rows2Wake = group.rows
      const idleFlags = await Promise.all(group.rows.map(knownIdle))
      if (!idleFlags.every(Boolean)) continue
      // A teammate waiting for the user's answer has not finished either.
      const held = await waitingWake(
        db,
        userId,
        group.councilId,
        group.creator,
        group.rows.filter((_, index) => idleFlags[index] === true),
        hub,
      )
      if (held) continue
    }
    if (rows2Wake.length === 0) continue
    const flightKey = `${userId}:${group.creator}:${group.kind}:${group.councilId ?? rows2Wake[0]?.id}`
    if (inFlight.has(flightKey)) continue
    inFlight.add(flightKey)
    try {
      await queueCreator(db, userId, ctx, group, rows2Wake, hub)
    } finally {
      inFlight.delete(flightKey)
    }
  }
}

// What a wake says of one member: its title, the tail of its last reply,
// how its last turn ended, and when that turn finished.
type SubjectSummary = {
  title: string
  reply: string
  end: TurnEnd
  completedAt: number | null
  activityAt?: number | null
  pendingReview?: ReturnType<typeof reviewPending>
}

// Subject titles + last-reply tails for the wake text: the coordinator gets
// the report even before it reads anything, and the session ids it needs for
// `ob-thread read` are spelled out instead of assumed.
async function subjectSummaries(
  ctx: { base: string; headers: Record<string, string> },
  subjects: string[],
  watches: WatchRow[],
): Promise<Map<string, SubjectSummary>> {
  const sessions = await fetchJson<{ id?: unknown; title?: unknown }[]>(
    ctx.base,
    ctx.headers,
    "/session",
  )
  const titles = new Map<string, string>()
  if (Array.isArray(sessions)) {
    for (const item of sessions) {
      if (typeof item?.id === "string" && typeof item.title === "string")
        titles.set(item.id, item.title.replace(/^worker:/, ""))
    }
  }
  const summaries = new Map<string, SubjectSummary>()
  await Promise.all(
    subjects.map(async (id) => {
      const messages = await fetchJson(
        ctx.base,
        ctx.headers,
        `/session/${encodeURIComponent(id)}/message?limit=${TAIL_MESSAGES}`,
      )
      summaries.set(id, {
        title: titles.get(id) ?? "",
        reply: lastAssistantText(messages),
        end: lastTurnEnd(messages),
        completedAt: lastAssistantCompletedAt(messages),
        pendingReview: reviewPending(
          messages,
          id,
          watches.find((w) => w.subjectSessionId === id)?.createdAt,
        ),
        activityAt: lastActivityAt(messages),
      })
    }),
  )
  return summaries
}

async function queueCreator(
  db: Db,
  userId: string,
  ctx: { base: string; headers: Record<string, string> },
  group: {
    kind: DelegationKind
    councilId: string | null
    rows: WatchRow[]
    creator: string
  },
  rowsToWake: WatchRow[],
  hub?: EventHub,
): Promise<void> {
  const watches =
    group.kind === "council" && group.councilId
      ? councilWatches(db, userId, group.councilId)
      : rowsToWake
  const subjects = [...new Set(watches.map((row) => row.subjectSessionId))]
  const genSnapshot = new Map(
    subjects.map((id) => [id, subjectBusyGen.get(`${userId}\0${id}`) ?? 0]),
  )
  const summaries = await subjectSummaries(ctx, subjects, watches)
  const liveStatus = await fetchSessionStatusMap(ctx.base, ctx.headers)
  // Another idle handler may have delivered while we were reading, a sibling
  // may have opened a review or been re-prompted. Recheck before writing.
  if (
    subjects.some(
      (id) => (subjectBusyGen.get(`${userId}\0${id}`) ?? 0) !== genSnapshot.get(id),
    )
  )
    return
  if (
    subjects.some(
      (id) =>
        awaitingReview(db, userId, id) ||
        isSessionSendLocked(userId, id),
    )
  )
    return
  if (
    !liveStatus ||
    subjects.some((id) => liveStatus[id] && liveStatus[id].type !== "idle")
  )
    return
  if (group.councilId?.startsWith("plugin-review:")) {
    // Resume can replace a reviewer without removing the old watch. Never
    // attach the new roster's fingerprint to a predecessor's wake.
    const current = councilWatches(db, userId, group.councilId)
    if (
      current.length !== watches.length ||
      current.some((r) => !watches.some((w) => w.id === r.id)) ||
      rowsToWake.some((r) => !current.some((w) => w.id === r.id))
    )
      return
    // Leave the watch armed for periodic recovery if the only idle event
    // arrived while OpenCode was still committing the final stop.
    for (const id of subjects) {
      const state = summaries.get(id)?.pendingReview
      if (state === "unknown" || state === "starting") return
    }
  }
  // Nor is a council whose member waits for the user's answer: its rows
  // stay unwoken, so the finish the answer leads to still wakes.
  if (subjects.some((id) => waitingQuestion(db, userId, id) !== null)) return
  if (
    !rowsToWake.every((row) =>
      db
        .delegationWatchesBySubject(userId, row.subjectSessionId)
        .some(
          (live) =>
            live.id === row.id &&
            live.creatorSessionId === group.creator &&
            live.wokenAt === null,
        ),
    )
  )
    return
  // One instant for the text's stamp and the row's provenance: the flush
  // banners a late wake by the same time the wake names (#341).
  const emittedAt = Date.now()
  const text = wakeText(db, userId, group, subjects, summaries, emittedAt)
  const meta: QueueMeta = {
    kind: "delegation",
    emittedAt,
    ...(group.councilId
      ? {
          councilId: group.councilId,
          membersHash: councilMembersHash(db, userId, group.councilId),
        }
      : {}),
    ...(group.kind === "persona" && subjects.length === 1
      ? { subject: subjects[0] }
      : {}),
  }
  enqueueDelegationMessage(db, userId, group.creator, text, hub, meta)
  db.markDelegationsWoken(
    userId,
    rowsToWake.map((row) => row.id),
    emittedAt,
  )
}

// A member that asked the user and stopped (ob-ask) holds on the user: not
// stalled and not finished. The coordinator is told once per wait — the
// answer's busy event re-arms it — and the delegation completes only once
// that answer resumed the member and it ended. Says whether any of these
// members is waiting. Reads nothing from the daemon.
async function waitingWake(
  db: Db,
  userId: string,
  councilId: string | null,
  creator: string,
  idleRows: WatchRow[],
  hub?: EventHub,
): Promise<boolean> {
  const council = councilId ? db.councilById(councilId, userId) : null
  let waiting = false
  for (const row of idleRows) {
    const question = waitingQuestion(db, userId, row.subjectSessionId)
    if (!question) continue
    // A detach or fork can finish while we verify idle status.
    if (!db.delegationWatchesBySubject(userId, row.subjectSessionId)
      .some((live) => live.id === row.id && live.creatorSessionId === creator))
      continue
    waiting = true
    const key = `${userId}\0${row.subjectSessionId}`
    if (holderWoken.has(key)) continue
    holderWoken.add(key)
    // A row already woken this cycle is a member the coordinator has
    // heard about; a queued note for it is still waiting to be read.
    if (
      row.wokenAt !== null ||
      queuedMetaExists(
        db,
        userId,
        creator,
        (queued) =>
          queued.kind === "holder" && queued.subject === row.subjectSessionId,
      )
    )
      continue
    const emittedAt = Date.now()
    enqueueDelegationMessage(
      db,
      userId,
      creator,
      formatWaitingWake(
        council?.name ?? null,
        row.subjectSessionId,
        question.spec.title,
        emittedAt,
      ),
      hub,
      {
        kind: "holder",
        ...(council?.id ? { councilId: council.id } : {}),
        subject: row.subjectSessionId,
        emittedAt,
      },
    )
  }
  return waiting
}

// A member that went idle without a clean completion while its siblings
// still run never triggers the all-idle wake (#227). Wake the coordinator
// once per stalled member with a distinct note: verify the deliverables,
// then resume — never an automatic replacement writer. The exclusive-lease
// question is the coordinator's to settle; this only ends the silence.
async function holderWake(
  db: Db,
  userId: string,
  ctx: { base: string; headers: Record<string, string> },
  councilId: string,
  creator: string,
  idleRows: WatchRow[],
  hub?: EventHub,
): Promise<void> {
  const council = db.councilById(councilId, userId)
  if (!council) return
  for (const row of idleRows) {
    const key = `${userId}\0${row.subjectSessionId}`
    if (holderWoken.has(key) || holderInFlight.has(key)) continue
    // A member waiting for the user has its own note, and is no stall.
    if (waitingQuestion(db, userId, row.subjectSessionId)) continue
    const genBefore = subjectBusyGen.get(key) ?? 0
    holderInFlight.add(key)
    let messages: unknown
    try {
      messages = await fetchJson(
        ctx.base,
        ctx.headers,
        `/session/${encodeURIComponent(row.subjectSessionId)}/message?limit=${TAIL_MESSAGES}`,
      )
      if (holderWoken.has(key)) continue
      if ((subjectBusyGen.get(key) ?? 0) !== genBefore) continue
      if (!db.councilById(councilId, userId)) return
      const liveWatch = db
        .delegationWatchesBySubject(userId, row.subjectSessionId)
        .find(
          (live) =>
            live.id === row.id &&
            live.creatorSessionId === creator &&
            live.wokenAt === null,
        )
      if (!liveWatch) continue
      if (waitingQuestion(db, userId, row.subjectSessionId)) continue
      const end = lastTurnEnd(messages)
      // A clean stop is a finished member waiting for its siblings, not a
      // stalled holder; the all-idle wake reports it.
      if (!turnEndStalled(end)) continue
      const emittedAt = Date.now()
      const meta: QueueMeta = {
        kind: "holder",
        councilId,
        subject: row.subjectSessionId,
        emittedAt,
      }
      if (
        queuedMetaExists(
          db,
          userId,
          creator,
          (queued) =>
            queued.kind === "holder" && queued.subject === row.subjectSessionId,
        )
      ) {
        holderWoken.add(key)
        continue
      }
      const reply = lastAssistantText(messages)
      const text = formatHolderWake(
        council.name,
        row.subjectSessionId,
        end,
        emittedAt,
        reply,
        councilResumeCommand(db, userId, councilId),
        stopSourceFor(
          db,
          userId,
          row.subjectSessionId,
          end,
          lastActivityAt(messages),
        ),
      )
      holderWoken.add(key)
      enqueueDelegationMessage(db, userId, creator, text, hub, meta)
    } finally {
      holderInFlight.delete(key)
    }
  }
}

export function formatNeverStartedWake(
  councilName: string,
  sessionId: string,
  emittedAt: number,
  relaunch: string,
): string {
  return `[council: ${councilName}] Member ${sessionId} never started. ${emittedAtSentence(emittedAt)} No brief was found after restart. Check council status before relaunching: ${relaunch}`
}

export function formatWaitingWake(
  councilName: string | null,
  sessionId: string,
  questionTitle: string,
  emittedAt: number,
): string {
  return (
    (councilName ? `[council: ${councilName}] Member` : "[teammate]") +
    ` ${sessionId} is waiting for the user's answer to "${questionTitle}". ${emittedAtSentence(emittedAt)} ` +
    `The user was asked in the dashboard — the request sits in that member's pane, in this conversation and under the bell's « À traiter ». ` +
    `This is not the completion wake: nothing is owed by you until the user answers. ` +
    `That answer resumes ${sessionId} by itself and its completion wakes you then — do not post to it (a post is refused while it waits), ` +
    `do not start a replacement, and do not close the council. If the user asks you about it, point them to the request.`
  )
}

export function formatHolderWake(
  councilName: string,
  sessionId: string,
  end: TurnEnd,
  emittedAt: number,
  reply: string,
  resume?: string | null,
  stop?: StopSource,
): string {
  const detail =
    stop?.source === "watchdog"
      ? "was stopped by the security watchdog"
      : end.detail || `ended (${end.state})`
  const header =
    `[council: ${councilName}] Member ${sessionId} went idle without a completion receipt ` +
    `— its last turn ${detail}. ${emittedAtSentence(emittedAt)} ` +
    `The council is still working, so this is not the completion wake. `
  if (stop?.source === "watchdog")
    return `${header}Read the watchdog skill and inspect \`ob-thread read ${sessionId}\`. Never retry or evade the stopped action. Do not start a replacement writer.`
  // A usage limit with a known reset is the one stall a plain post
  // cannot fix: the same limit answers it. Name the deferred relaunch.
  const resetAt = providerResetAt(end.detail)
  return (
    header +
    `It may hold work in progress: verify its deliverables exist (\`ob-thread council status ${councilName}\`, \`ob-thread read ${sessionId}\`) ` +
    `before resuming it` +
    (resume
      ? `. ${resetAt ? deferredRelaunchLine(sessionId, resetAt, resume) : councilResumeLine(resume)}`
      : resetAt
        ? `. ${deferredRelaunchLine(sessionId, resetAt)} A post before the reset fails with the same limit.`
        : ` with \`ob-thread post ${sessionId} "continue: ..."\`.`) +
    ` Do not start a replacement writer.` +
    (reply ? `\n\nLast reply:\n${reply}` : "")
  )
}

export function wakeText(
  db: Db,
  userId: string,
  group: {
    kind: DelegationKind
    councilId: string | null
    rows: WatchRow[]
    creator: string
  },
  subjects: string[],
  summaries: Map<string, SubjectSummary>,
  emittedAt: number,
): string {
  // A member stalled on a usage limit names the deferred relaunch instead
  // of the bare "relaunch with ob-thread post": a post before the reset
  // fails with the same limit (#285).
  const resume = councilResumeCommand(db, userId, group.councilId)
  const stalledNote = (id: string, end: TurnEnd | undefined): string | null => {
    if (!end || !turnEndStalled(end)) return null
    const resetAt = providerResetAt(end.detail)
    return (
      `It may have stopped mid-work (${end.detail || end.state}) — verify its deliverables exist before reporting, and relaunch it with \`ob-thread post\` if they are missing.` +
      (resetAt ? ` ${deferredRelaunchLine(id, resetAt)}` : "")
    )
  }
  if (group.kind === "persona") {
    const lines: string[] = []
    for (const [index, id] of subjects.entries()) {
      const summary = summaries.get(id)
      const label = summary?.title
        ? `"${summary.title}"`
        : "your delegated teammate"
      lines.push(
        `Teammate ${label} (${id}) finished its current work.${index === 0 ? ` ${emittedAtSentence(emittedAt)}` : ""}`,
      )
      const stalled = stalledNote(id, summary?.end)
      if (stalled) lines.push(stalled)
      lines.push(
        summary?.reply
          ? `Last reply:\n${summary.reply}`
          : "(no text reply — read the full transcript)",
      )
    }
    lines.push(
      "This is an automatic wake-up, not a user reply. Read the full transcript with `ob-thread read <session-id>` (the ids are above) — or the files you asked for — then report the outcome to the user in this thread. If a read says the session is gone, the workspace files are still there.",
    )
    return `[teammate] ${lines.join("\n")}`
  }
  const council = group.councilId
    ? db.councilById(group.councilId, userId)
    : null
  const name = council?.name ?? group.councilId ?? "council"
  const count = subjects.length
  const idList = subjects
    .map((id) => {
      const summary = summaries.get(id)
      return summary?.title ? `${id} (${summary.title})` : id
    })
    .join(", ")
  const stopped: string[] = []
  const stalled = subjects
    .map((id) => {
      const summary = summaries.get(id)
      if (!summary) return null
      if (
        resume &&
        stopSourceFor(
          db,
          userId,
          id,
          summary.end,
          summary.activityAt ?? summary.completedAt,
        ).source === "watchdog"
      ) {
        stopped.push(id)
        return null
      }
      if (!turnEndStalled(summary.end)) return null
      const label = summary.title ? `${id} (${summary.title})` : id
      const resetAt = providerResetAt(summary.end.detail)
      if (resume)
        return `${label}: ${summary.end.detail || summary.end.state}${
          resetAt ? ` (the limit resets at ${resetAt}; resume only after)` : ""
        }`
      return `${label}: ${summary.end.detail || summary.end.state}${
        resetAt ? ` — ${deferredRelaunchLine(id, resetAt)}` : ""
      }`
    })
    .filter((item): item is string => Boolean(item))
  // When the members' turns finished, for a wake read long after it was
  // written (#341): a turn that was cut has no time to give.
  const finishes = [
    ...new Set(
      subjects
        .map((id) => summaries.get(id)?.completedAt)
        .filter((at): at is number => at !== null && at !== undefined),
    ),
  ].sort((a, b) => a - b)
  const finishLine =
    finishes.length === 0
      ? ""
      : ` Member finish time${finishes.length === 1 ? "" : "s"}: ${finishes.map((at) => new Date(at).toISOString()).join(", ")}.`
  if (resume) {
    const unverified = subjects.filter((id) => {
      const summary = summaries.get(id)
      return (
        !summary ||
        summary.pendingReview ||
        summary.end.state !== "done" ||
        summary.completedAt === null
      )
    })
    const headline = unverified.length
      ? `Review completion unverified for ${unverified.join(", ")}.`
      : `All ${count} members finished their work.`
    const header = `[council: ${name}] ${headline} ${emittedAtSentence(emittedAt)}${finishLine} Automatic plugin review wake, not a user reply or proof of approval.`
    // Resume reruns every unapproved role, including a stopped one.
    if (stopped.length)
      return `${header} Possibly stopped mid-work (their last turn did not end cleanly): the security watchdog stopped ${stopped.join(", ")}. Read the watchdog skill and ob-thread council status ${name}. Run ob-plugin council finish DIR before closing. Never re-prompt a reviewer or retry a watchdog stop.`
    return `${header} Read ob-thread council status ${name} and ob-thread read ID for ${idList}. Re-read plugin-creator/review.md. Run ob-plugin council finish DIR even for rejection BEFORE ob-thread council close ${name}. On unanimous success close and run ob-plugin council check DIR. Report preliminary inspection separately from successful ob-plugin validate DIR on the same revision. On invalid reports give exact per-role reasons and use one targeted --resume for formatting before close. Stop on persistent failure. Report each score and proposed changes in plain language. Check ob-plugin council history DIR before editing. After a closed Security-approved rejection, run ob-plugin council test DIR for offline diagnostics even at a correction pause. If paused, stop editing and report what remains. Never use --new-request on a wake. Never issue council continue on a wake. When history shows remaining corrections without a pause, keep working within the user’s authorization, including any progress-based renewal. Batch required and below-target fixes with the same writer at the agreed effort. Defer optional changes at target. Summarize resolved, new and remaining issues and next action before the marker.${
      stalled.length > 0
        ? ` Possibly stopped mid-work (their last turn did not end cleanly): ${stalled.join("; ")}.`
        : ""
    } ${councilResumeLine(resume)} Never re-prompt a reviewer or retry a watchdog stop.`
  }
  const stalledLine =
    stalled.length > 0
      ? ` Possibly stopped mid-work (their last turn did not end cleanly): ${stalled.join("; ")}. Verify each one's deliverables actually exist before reporting, and relaunch a member whose work is missing with \`ob-thread post <session-id> "continue: ..."\` instead of redoing it yourself.`
      : ""
  return `[council: ${name}] All ${count} member${count === 1 ? "" : "s"} finished their work. ${emittedAtSentence(emittedAt)}${finishLine} This is an automatic wake-up, not a user reply. Member session ids: ${idList}.${stalledLine} Read what they produced — \`ob-thread council status ${name}\` prints each member's status and last reply, \`ob-thread read <session-id>\` prints a transcript, and files you asked them to write are on disk — then report the outcome to the user in this thread. Close the team with \`ob-thread council close ${name}\` once the work is delivered, and record the completed outcome: a file scope you assigned in a brief was this council's coordination, not a lasting fact — if one was saved as memory, say now that it is released.`
}
