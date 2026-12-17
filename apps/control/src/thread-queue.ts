import type { Db, ThreadQueueItem, User } from "@open-bot/db"
import { waitingForAnswer } from "./agent-questions"
import {
  councilClosed,
  councilMembersHash,
  eventSessionId,
  lastTurnEnd,
  type TurnEnd,
  wakeableSessionRow,
} from "./delegations"
import { wakeDesktop } from "./desktop-wake"
import { desktopPhase, endpoint } from "./docker"
import { basicOpencodeAuth } from "./effort"
import type { EventHub } from "./events"
import { instantOf } from "./internal-prompt"
import { interceptMessage, observeMessage, middlewareEnabled } from "./message-middleware"
import { sendDashboardPrompt } from "./prompt-send"
import { withSessionSendLock } from "./session-send-lock"
import { parseSessionStatusMap } from "./session-state"
import { TAIL_MESSAGES } from "./stale-wake"
import { parseQueueMeta } from "./thread-queue-enqueue"

// The persisted waiting list behind a running turn (T3-style queued
// runs). The dashboard used to hold this queue in browser state and
// flush it itself on idle; it now lives in the control-plane DB
// (thread_queue) so it survives reloads and closed browsers, and the
// flush rides the same session.idle pump as delegation wakes. A flush
// sends through sendDashboardPrompt, so a queued message is stamped
// (persona, screen, references, thread model) exactly like a direct
// send — with the model pick current at flush time, as the old
// client-side flush behaved.

export const MAX_QUEUED_MESSAGES = 10
export const QUEUE_TEXT_LIMIT = 200_000
// A wake sent more than this long after it was emitted is bannered as
// late (`[late wake]`): what it names may have changed or closed since
// (#341).
export const LATE_WAKE_MS = 30 * 60_000
const QUEUE_FILES_LIMIT = 5
const QUEUE_FILE_URL_LIMIT = 6_000_000

export type QueuedFile = {
  id: string
  name: string
  mime: string
  url: string
}

export type QueueSubmission = { text: string; files: QueuedFile[] }

export type ThreadQueueView = {
  id: string
  sessionId: string
  text: string
  files: QueuedFile[]
  createdAt: number
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

export function isThreadQueuePath(pathname: string): boolean {
  return (
    pathname === "/api/thread-queue" ||
    pathname.startsWith("/api/thread-queue/")
  )
}

function parseQueuedFile(raw: unknown, index: number): QueuedFile | null {
  if (!raw || typeof raw !== "object") return null
  const row = raw as Record<string, unknown>
  const name = typeof row.name === "string" ? row.name.trim() : ""
  const mime = typeof row.mime === "string" ? row.mime.trim() : ""
  const url = typeof row.url === "string" ? row.url : ""
  if (
    !name ||
    !mime ||
    !url.startsWith("data:") ||
    url.length > QUEUE_FILE_URL_LIMIT
  )
    return null
  const id =
    typeof row.id === "string" && row.id.trim() && row.id.length <= 64
      ? row.id
      : `qfile-${index}`
  return { id, name: name.slice(0, 255), mime: mime.slice(0, 128), url }
}

export function parseQueueSubmission(
  body: unknown,
): QueueSubmission | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { error: "body must be an object" }
  const row = body as Record<string, unknown>
  if (row.text !== undefined && typeof row.text !== "string")
    return { error: "text must be a string" }
  const text = typeof row.text === "string" ? row.text : ""
  if (text.length > QUEUE_TEXT_LIMIT)
    return { error: `text is limited to ${QUEUE_TEXT_LIMIT} characters` }
  if (row.files !== undefined && !Array.isArray(row.files))
    return { error: "files must be an array" }
  const rawFiles = Array.isArray(row.files) ? row.files : []
  if (rawFiles.length > QUEUE_FILES_LIMIT)
    return { error: `at most ${QUEUE_FILES_LIMIT} files can be queued` }
  const files: QueuedFile[] = []
  for (let i = 0; i < rawFiles.length; i++) {
    const file = parseQueuedFile(rawFiles[i], i)
    if (!file) return { error: "a queued file is malformed or too large" }
    files.push(file)
  }
  if (!text.trim() && files.length === 0)
    return { error: "a queued message needs text or a file" }
  return { text, files }
}

/** Same double-Enter guard the client queue had: identical tail text, no files either side. */
export function isTailDuplicate(
  items: readonly { text: string; files: readonly unknown[] }[],
  next: { text: string; files: readonly unknown[] },
): boolean {
  const last = items[items.length - 1]
  return Boolean(
    last &&
      last.text.trim() === next.text.trim() &&
      last.files.length === 0 &&
      next.files.length === 0,
  )
}

export function queueFilesOf(row: ThreadQueueItem): QueuedFile[] {
  try {
    const parsed: unknown = JSON.parse(row.files)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((file, index) => {
      const valid = parseQueuedFile(file, index)
      return valid ? [valid] : []
    })
  } catch {
    return []
  }
}

export function queueView(row: ThreadQueueItem): ThreadQueueView {
  return {
    id: row.id,
    sessionId: row.sessionId,
    text: row.text,
    files: queueFilesOf(row),
    createdAt: row.createdAt,
  }
}

/** Mirrors the web composer's promptParts: file parts first, then the text. */
export function queuedPromptParts(text: string, files: QueuedFile[]) {
  const parts: {
    type: string
    text?: string
    mime?: string
    filename?: string
    url?: string
  }[] = []
  for (const file of files) {
    parts.push({
      type: "file",
      mime: file.mime,
      filename: file.name,
      url: file.url,
    })
  }
  const trimmed = text.trim()
  if (trimmed) parts.push({ type: "text", text: trimmed })
  return parts
}

/**
 * When the head of a queue may become the next turn. Busy (or an
 * unreadable status — fail closed, like the screen evictor) never
 * flushes. An errored last turn holds the queue: the dashboard's
 * dead-turn banner/resume flow owns that window, exactly as the old
 * client flush behaved; an explicit send-now (force) steps over it.
 */
export function queueFlushAllowed(input: {
  busy: boolean | null
  end: TurnEnd | null
  force?: boolean
}): boolean {
  if (input.busy !== false) return false
  if (!input.force && input.end?.state === "error") return false
  return true
}

const flushing = new Map<string, Promise<boolean>>()
const pendingReflush = new Map<string, { force?: boolean; sendNowId?: string }>()
const pendingForceIds = new Map<string, string>()
const uncertainSends = new Map<
  string,
  { sentAt: number; text: string; filesCount: number }
>()

function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return ""
  const parts = (message as { parts?: unknown }).parts
  if (!Array.isArray(parts)) return ""
  return parts
    .filter(
      (p): p is { type: string; text: string; synthetic?: boolean; ignored?: boolean } =>
        Boolean(p && typeof p === "object") &&
        (p as { type?: unknown }).type === "text" &&
        typeof (p as { text?: unknown }).text === "string" &&
        !(p as { synthetic?: unknown }).synthetic &&
        !(p as { ignored?: unknown }).ignored,
    )
    .map((p) => p.text)
    .join("\n")
    .trim()
}

function tailContainsDelivered(
  tail: unknown,
  entry: { sentAt: number; text: string; filesCount: number },
): boolean {
  if (!Array.isArray(tail)) return false
  const want = entry.text.trim()
  for (let i = tail.length - 1; i >= 0; i--) {
    const item = tail[i] as {
      info?: { role?: unknown; time?: { created?: unknown } }
    } | null
    if (item?.info?.role !== "user") continue
    const created = item.info?.time?.created
    if (typeof created === "number" && created < entry.sentAt - 5_000) break
    const got = extractMessageText(item)
    if (entry.filesCount === 0) {
      if (got === want) return true
    } else if (!want ? got.includes("Joined file:") : got.startsWith(want)) {
      return true
    }
  }
  return false
}

export async function fetchJson(
  base: string,
  headers: Record<string, string>,
  path: string,
): Promise<unknown> {
  const res = await fetch(`${base}${path}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!res?.ok) return null
  return res.json().catch(() => null)
}

export async function opencodeContext(
  db: Db,
  userId: string,
): Promise<{
  base: string
  headers: Record<string, string>
  password: string
} | null> {
  if ((await desktopPhase(userId)) !== "running") return null
  const desktop = db.desktop(userId)
  if (!desktop) return null
  try {
    return {
      base: await endpoint(userId, "opencode", 4096),
      headers: basicOpencodeAuth(desktop.opencodePassword),
      password: desktop.opencodePassword,
    }
  } catch {
    return null
  }
}

export async function ordinaryMessageThread(
  db: Db,
  userId: string,
  sessionId: string,
  desktop?: { base: string; headers: Record<string, string> },
) {
  if (db.sandboxBySession?.(sessionId) || db.councilMemberBySession?.(userId, sessionId))
    return false
  // Queue edits must still work while asleep. Never wake for classification.
  const ctx = desktop ?? await opencodeContext(db, userId).catch(() => null)
  const row = ctx && await fetchJson(ctx.base, ctx.headers, `/session/${encodeURIComponent(sessionId)}`) as
    { id?: unknown; title?: unknown; parentID?: unknown } | null
  if (row) return row.id === sessionId && wakeableSessionRow(row)
  const cached = db.threadTitle?.(userId, sessionId)
  return !!cached && wakeableSessionRow({ id: sessionId, title: cached.title })
}

async function reviewSubmission(
  req: Request, db: Db, userId: string, sessionId: string, parsed: QueueSubmission,
) {
  const approval = req.headers.get("x-open-bot-message-approval")
  if (!approval && !middlewareEnabled(db, userId)) return parsed
  if (!parsed.text.trim() || !(await ordinaryMessageThread(db, userId, sessionId)))
    return approval ? json({error:"Review expired. Submit again."},409) : parsed
  // Dispatch review belongs here: the idle pump has no user to ask.
  const result = await interceptMessage(
    db, userId, sessionId, parsed.text,
    ["message.beforeSend", "message.beforeQueue", "message.beforeDispatch"],
    req.headers.get("x-open-bot-message-approval") ?? undefined,
    { trustedInternal: false },
  )
  if (result.response) return result.response
  const submission = parseQueueSubmission({ ...parsed, text: result.text })
  return "error" in submission ? json(submission, 400) : submission
}

/** True = busy, false = idle, null = unreadable (treated as busy). */
export async function sessionBusy(
  ctx: { base: string; headers: Record<string, string> },
  sessionId: string,
): Promise<boolean | null> {
  const status = parseSessionStatusMap(
    await fetchJson(ctx.base, ctx.headers, "/session/status"),
  )
  if (!status) return null
  const row = Object.hasOwn(status, sessionId) ? status[sessionId] : undefined
  if (!row) return false
  return row.type !== "idle"
}

/**
 * Sends the head of a session's queue as the next turn when the gate
 * allows it. One message per call — its own turn ending fires the next
 * session.idle, which flushes the next head. The row is deleted only
 * after opencode accepts the prompt; a failed send leaves the queue
 * intact for the next idle (or an explicit send-now). Returns true
 * when a message was sent.
 */
export async function flushThreadQueue(
  db: Db,
  hub: EventHub,
  userId: string,
  sessionId: string,
  opts: { force?: boolean; sendNowId?: string } = {},
): Promise<boolean> {
  const key = `${userId}:${sessionId}`
  const active = flushing.get(key)
  if (active) {
    if (opts.sendNowId) {
      await active.catch(() => false)
      return flushThreadQueue(db, hub, userId, sessionId, opts)
    }
    if (opts.force) {
      const prev = pendingReflush.get(key)
      pendingReflush.set(key, {
        force: true,
        sendNowId: prev?.sendNowId,
      })
    }
    return false
  }
  const initialHead = db.threadQueue(userId, sessionId)[0]
  if (!initialHead || (opts.sendNowId && initialHead.id !== opts.sendNowId))
    return false
  // A thread waiting on its user's answer takes no other prompt, not even
  // a send-now: the answer is its next turn, and the queue goes behind it.
  const held = () =>
    db.sandboxBySession?.(sessionId) ||
    waitingForAnswer(db.threadQuestion(userId, sessionId)?.state)
  if (held()) return false
  const user = db.userById(userId)
  if (!user || user.disabled) return false
  let abortTarget: { base: string; headers: Record<string, string> } | null = null
  let run!: Promise<boolean>
  run = (async (): Promise<boolean> => {
    try {
      return await withSessionSendLock(userId, sessionId, async () => {
        // Reserve the session across startup: the ready hook drains this same
        // queue. A turn first observed after waking isn't ours to interrupt.
        let ctx = await opencodeContext(db, userId)
        const alreadyRunning = Boolean(ctx)
        if (!ctx && opts.sendNowId && !held()) {
          if (!(await wakeDesktop(db, userId).catch(() => false))) return false
          ctx = await opencodeContext(db, userId)
        }
        if (!ctx) return false
        const busy = await sessionBusy(ctx, sessionId)
        // Only the newest assistant message says how the last turn ended, so
        // only a tail is read: the whole transcript was 74 MB for one real
        // thread, on every drain tick while the gate held (#341).
        const tail =
          busy === false
            ? await fetchJson(
                ctx.base,
                ctx.headers,
                `/session/${encodeURIComponent(sessionId)}/message?limit=${TAIL_MESSAGES}`,
              )
            : null
        const end = busy === false ? lastTurnEnd(tail) : null
        const interrupt = busy === true && opts.sendNowId && alreadyRunning
        const maxSteps = Math.max(1, db.threadQueue(userId, sessionId).length)
        for (let step = 0; step < maxSteps; step++) {
          const current = db.threadQueue(userId, sessionId)[0]
          if (!current || held()) return false
          if (opts.sendNowId && current.id !== opts.sendNowId) return false
          const forcedByInterrupt = pendingForceIds.get(key) === current.id
          const effectiveForce = Boolean(opts.force || forcedByInterrupt)
          if (
            !interrupt &&
            !queueFlushAllowed({ busy, end, force: effectiveForce })
          )
            return false
          const reconciled = reconcileQueuedMeta(db, userId, current)
          if (reconciled === "drop") {
            db.deleteThreadQueueItem(userId, current.id)
            uncertainSends.delete(current.id)
            if (pendingForceIds.get(key) === current.id)
              pendingForceIds.delete(key)
            hub.emit(userId, { type: "queue.changed", properties: { sessionId } })
            if (opts.sendNowId) return false
            continue
          }
          const uncertain = uncertainSends.get(current.id)
          if (
            uncertain &&
            busy === false &&
            tailContainsDelivered(tail, uncertain)
          ) {
            uncertainSends.delete(current.id)
            if (pendingForceIds.get(key) === current.id)
              pendingForceIds.delete(key)
            db.deleteThreadQueueItem(userId, current.id)
            hub.emit(userId, { type: "queue.changed", properties: { sessionId } })
            return true
          }
          if (interrupt) {
            pendingForceIds.set(key, current.id)
            abortTarget = { base: ctx.base, headers: ctx.headers }
            return false
          }
          const ordinary =
            current.meta == null &&
            middlewareEnabled(db, userId) &&
            (await ordinaryMessageThread(db, userId, sessionId, ctx))
          // An edit, removal, promotion or question can land during any read.
          const fresh = db.threadQueue(userId, sessionId)[0]
          if (
            !fresh ||
            fresh.id !== current.id ||
            fresh.text !== current.text ||
            fresh.files !== current.files ||
            held()
          )
            return false
          const text = reconciled === "keep" ? fresh.text : reconciled
          const files = queueFilesOf(fresh)
          const sentAt = Date.now()
          let httpStatus: number | null | undefined = undefined
          let sent = false
          try {
            sent = await sendDashboardPrompt(
              db,
              user,
              ctx.password,
              ctx.base,
              sessionId,
              { parts: queuedPromptParts(text, files) },
              () => {
                const latest = db.threadQueue(userId, sessionId)[0]
                return Boolean(
                  latest &&
                    latest.id === fresh.id &&
                    latest.text === fresh.text &&
                    latest.files === fresh.files &&
                    !held(),
                )
              },
              {
                privateReport: false,
                onStatus: (status) => {
                  httpStatus = status
                },
              },
            )
          } finally {
            if (ordinary && fresh.meta == null && text.trim())
              void observeMessage(
                db,
                userId,
                sessionId,
                sent ? "message.afterSend" : "message.error",
                text.trim(),
              )
          }
          if (!sent) {
            if (httpStatus === 404) {
              db.deleteThreadQueueItem(userId, fresh.id)
              uncertainSends.delete(fresh.id)
              if (pendingForceIds.get(key) === fresh.id)
                pendingForceIds.delete(key)
              hub.emit(userId, {
                type: "queue.changed",
                properties: { sessionId },
              })
              return false
            }
            if (httpStatus === null) {
              if (uncertainSends.size >= 512) {
                const oldest = uncertainSends.keys().next().value
                if (oldest) uncertainSends.delete(oldest)
              }
              uncertainSends.set(fresh.id, {
                sentAt,
                text,
                filesCount: files.length,
              })
            }
            return false
          }
          uncertainSends.delete(fresh.id)
          if (pendingForceIds.get(key) === fresh.id) pendingForceIds.delete(key)
          db.deleteThreadQueueItem(userId, fresh.id)
          hub.emit(userId, {
            type: "queue.changed",
            properties: { sessionId },
          })
          return true
        }
        return false
      })
    } finally {
      if (flushing.get(key) === run) flushing.delete(key)
    }
  })()
  flushing.set(key, run)
  const result = await run
  // Fire /abort strictly after releasing flushing + session send lock so an
  // idle event arriving before the abort response completes can flush at once.
  if (abortTarget) {
    const { base, headers } = abortTarget
    await fetch(`${base}/session/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    return false
  }
  const queued = pendingReflush.get(key)
  if (queued) {
    pendingReflush.delete(key)
    if (!result) {
      void flushThreadQueue(db, hub, userId, sessionId, queued).catch(() => {})
    }
  }
  return result
}

/**
 * Wake-time flush: a queue left behind while the desktop slept has no
 * session.idle coming (no turn is running), so every queued session
 * gets one flush attempt when its desktop becomes ready.
 */
export function flushThreadQueuesForUser(
  db: Db,
  hub: EventHub,
  userId: string,
): void {
  for (const sessionId of db.threadQueueSessions(userId)) {
    void flushThreadQueue(db, hub, userId, sessionId).catch(() => {})
  }
}

/** "keep" sends the row as-is, "drop" deletes it unsent, anything else is
 * the rewritten text to send in its place. */
export type ReconciledQueueRow = "keep" | "drop" | string

// How long a late wake waited, in the unit that fits it.
function waitedFor(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} minutes`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`
  const days = Math.floor(hours / 24)
  const rest = hours % 24
  return `${days} day${days === 1 ? "" : "s"}${rest ? ` ${rest} hour${rest === 1 ? "" : "s"}` : ""}`
}

/**
 * A queued internal return is a snapshot of the moment it was emitted. By
 * the time the creator is idle enough to receive it, the council may be
 * closed (#239) or its membership may have moved (#238). A wake for a
 * council that no longer exists is dropped unsent — there is nothing left
 * to close or resume, and replaying it only asks for a second closure. A
 * wake whose membership snapshot is stale is still delivered, but behind an
 * explicit stale banner naming the current member count, so the coordinator
 * reads it as history instead of proof that the present members finished.
 * A deferred-relaunch outcome (`notice`) is never dropped: it reports a job
 * that already ran, and a council closed since does not un-send it.
 *
 * A wake that waited more than LATE_WAKE_MS to be sent — its coordinator
 * was busy, asleep or cut — is still delivered, behind a `[late wake]`
 * first line naming when it was emitted and how long it waited, so what it
 * names is checked before anything acts on it (#341). The drop still wins
 * over it, the stale banner still applies under it, and a `notice` is
 * never bannered.
 */
export function reconcileQueuedMeta(
  db: Db,
  userId: string,
  row: ThreadQueueItem,
  now: number = Date.now(),
): ReconciledQueueRow {
  const meta = parseQueueMeta(row.meta)
  if (!meta || meta.kind === "notice") return "keep"
  if (meta.councilId && councilClosed(db, userId, meta.councilId)) return "drop"
  // A provenance record whose time cannot be read is not interpreted: the
  // row goes as it was written, with no banner either way. The record is
  // whoever wrote it: a blank, a null or an out-of-range number must not
  // throw here — this runs on every drain tick.
  const emittedAt = instantOf(meta.emittedAt)
  if (emittedAt === null) return "keep"
  let text = row.text
  if (
    meta.councilId &&
    meta.kind === "delegation" &&
    meta.membersHash &&
    councilMembersHash(db, userId, meta.councilId) !== meta.membersHash
  ) {
    const council = db.councilById(meta.councilId, userId)
    const watches = db.delegationWatchesByCouncil(userId, meta.councilId)
    const name = council?.name ?? meta.councilId
    const emitted = new Date(emittedAt).toISOString()
    text =
      `[stale snapshot] This wake was emitted at ${emitted} and the council's membership changed ` +
      `since (${watches.length} member${watches.length === 1 ? "" : "s"} now). Treat the list below as a historical ` +
      `snapshot, not proof that the present members finished: run \`ob-thread council status ${name}\` ` +
      `before closing the council or resuming anyone.\n\n${text}`
  }
  // Last, so it stays the first line: the late banner reads over the wake
  // and everything already stacked above it.
  if (now - emittedAt > LATE_WAKE_MS) {
    const emitted = new Date(emittedAt).toISOString()
    text =
      `[late wake] This wake was emitted at ${emitted} and waited ${waitedFor(now - emittedAt)} to reach you. ` +
      "The council or teammate it names may have changed or closed since: check what still exists " +
      "before acting on it (`ob-thread councils`).\n\n" +
      text
  }
  return text === row.text ? "keep" : text
}

/**
 * Periodic backstop for queues the idle pump silently dropped. The
 * idle flush is single-shot: a missed session.idle (SSE reconnect
 * gap), a transient status-fetch timeout, or a failed prompt send
 * leaves the queue intact with no turn running — so no next idle ever
 * comes and the queue strands until the desktop happens to sleep and
 * wake (observed live: nine messages stuck 2h15m after a clean
 * finish=stop turn). Re-running the gate on a timer heals every
 * variant: the flush is idempotent and self-gating (busy check,
 * errored-turn hold, in-flight lock) and costs one sqlite distinct
 * when no queue exists.
 */
export function drainThreadQueues(
  db: Db,
  hub: EventHub,
  flush: typeof flushThreadQueue = flushThreadQueue,
): void {
  const users = new Set<string>()
  for (const pair of db.threadQueuePairs()) users.add(pair.userId)
  for (const userId of users) {
    for (const sessionId of db.threadQueueSessions(userId)) {
      void flush(db, hub, userId, sessionId).catch(() => {})
    }
  }
}

/** SSE-pump observer: a session going idle flushes its queue head. */
export function dispatchThreadQueueFlush(
  db: Db,
  hub: EventHub,
  userId: string,
  event: { type?: unknown; properties?: unknown },
): void {
  if (event.type !== "session.idle") return
  const sessionId = eventSessionId(event)
  if (!sessionId) return
  if (db.threadQueue(userId, sessionId).length === 0) return
  void flushThreadQueue(db, hub, userId, sessionId).catch(() => {})
}

function emitQueueChanged(hub: EventHub, userId: string, sessionId: string) {
  hub.emit(userId, { type: "queue.changed", properties: { sessionId } })
}

// A queued item can leave the queue without the open dashboard ever
// hearing about it — flushed (sent) while the phone screen was off and
// the event socket down, or removed from another tab. The dock then
// still offers remove/send/edit on a ghost row. Those calls answer
// with this code so the client resyncs silently instead of surfacing
// a raw "queued message not found" banner.
function queueItemGone() {
  return json(
    { error: "queued message not found", code: "queue_item_gone" },
    404,
  )
}

export async function handleThreadQueue(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
): Promise<Response | null> {
  const sessionMatch = url.pathname.match(/^\/api\/thread-queue\/([^/]+)$/)
  const itemMatch = url.pathname.match(
    /^\/api\/thread-queue\/([^/]+)\/([^/]+)$/,
  )
  const sendNowMatch = url.pathname.match(
    /^\/api\/thread-queue\/([^/]+)\/([^/]+)\/send-now$/,
  )

  if (sessionMatch && req.method === "GET") {
    const sessionId = decodeURIComponent(sessionMatch[1] ?? "")
    return json({
      items: db.threadQueue(user.id, sessionId).map(queueView),
    })
  }

  if (sessionMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(sessionMatch[1] ?? "")
    const parsed = parseQueueSubmission(await req.json().catch(() => null))
    if ("error" in parsed) return json({ error: parsed.error }, 400)
    const before = db.threadQueue(user.id, sessionId).filter((row) => row.meta == null)
    const beforeTail = before[before.length - 1]
    if (
      beforeTail &&
      isTailDuplicate(
        before.map((row) => ({ text: row.text, files: queueFilesOf(row) })),
        parsed,
      )
    ) {
      return json({ item: queueView(beforeTail), duplicate: true })
    }
    if (before.length >= MAX_QUEUED_MESSAGES)
      return json(
        {
          error: `the queue is full (${MAX_QUEUED_MESSAGES} messages)`,
          code: "queue_full",
        },
        409,
      )
    const submission = await reviewSubmission(req, db, user.id, sessionId, parsed)
    if (submission instanceof Response) return submission
    const existing = db.threadQueue(user.id, sessionId).filter((row) => row.meta == null)
    const tail = existing[existing.length - 1]
    if (
      tail &&
      isTailDuplicate(
        existing.map((row) => ({ text: row.text, files: queueFilesOf(row) })),
        submission,
      )
    ) {
      return json({ item: queueView(tail), duplicate: true })
    }
    if (existing.length >= MAX_QUEUED_MESSAGES)
      return json(
        {
          error: `the queue is full (${MAX_QUEUED_MESSAGES} messages)`,
          code: "queue_full",
        },
        409,
      )
    const row = db.enqueueThreadMessage({
      id: crypto.randomUUID(),
      userId: user.id,
      sessionId,
      text: submission.text,
      files: JSON.stringify(submission.files),
      createdAt: Date.now(),
    })
    emitQueueChanged(hub, user.id, sessionId)
    // The turn may have ended between the composer's busy check and
    // this POST landing; an opportunistic flush keeps such a message
    // from waiting for an idle event that already fired.
    void flushThreadQueue(db, hub, user.id, sessionId).catch(() => {})
    return json({ item: queueView(row), duplicate: false }, 201)
  }

  if (itemMatch && req.method === "PATCH") {
    const sessionId = decodeURIComponent(itemMatch[1] ?? "")
    const itemId = decodeURIComponent(itemMatch[2] ?? "")
    const item = db.threadQueueItem(user.id, itemId)
    if (!item || item.sessionId !== sessionId) return queueItemGone()
    if (item.meta != null)
      return json(
        {
          error: "internal queued updates cannot be edited",
          code: "queue_item_internal",
        },
        409,
      )
    const parsed = parseQueueSubmission(await req.json().catch(() => null))
    if ("error" in parsed) return json({ error: parsed.error }, 400)
    const submission = await reviewSubmission(req, db, user.id, sessionId, parsed)
    if (submission instanceof Response) return submission
    if (db.threadQueueItem(user.id, itemId)?.sessionId !== sessionId) return queueItemGone()
    const updated = db.updateThreadQueueItem(user.id, itemId, {
      text: submission.text,
      files: JSON.stringify(submission.files),
    })
    if (!updated) return queueItemGone()
    emitQueueChanged(hub, user.id, sessionId)
    return json({ item: queueView(updated) })
  }

  if (itemMatch && req.method === "DELETE") {
    const sessionId = decodeURIComponent(itemMatch[1] ?? "")
    const itemId = decodeURIComponent(itemMatch[2] ?? "")
    const item = db.threadQueueItem(user.id, itemId)
    // Idempotent remove: an item that already left the queue (flushed
    // while the client was away, or removed elsewhere) is already in
    // the state the caller asked for — not an error. The emit lets
    // any other stale dock of this user heal too.
    if (!item) {
      emitQueueChanged(hub, user.id, sessionId)
      return json({ ok: true, alreadyGone: true })
    }
    if (item.sessionId !== sessionId) return queueItemGone()
    db.deleteThreadQueueItem(user.id, itemId)
    uncertainSends.delete(itemId)
    const key = `${user.id}:${sessionId}`
    if (pendingForceIds.get(key) === itemId) pendingForceIds.delete(key)
    emitQueueChanged(hub, user.id, sessionId)
    return json({ ok: true })
  }

  if (sendNowMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(sendNowMatch[1] ?? "")
    const itemId = decodeURIComponent(sendNowMatch[2] ?? "")
    const item = db.threadQueueItem(user.id, itemId)
    if (!item || item.sessionId !== sessionId) return queueItemGone()
    db.promoteThreadQueueItem(user.id, itemId)
    emitQueueChanged(hub, user.id, sessionId)
    const sent = await flushThreadQueue(db, hub, user.id, sessionId, {
      force: true,
      sendNowId: itemId,
    })
    const deferred =
      !sent && db.threadQueueItem(user.id, itemId)?.sessionId === sessionId
    return json({ ok: true, sent, deferred })
  }

  return null
}
