import { continueDelivery, deliveryWakeValid } from "./plugin-delivery"
import { compactionState } from "../../../packages/message-sync/compaction"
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
import {
  instantOf,
  lateWakeBanner,
  staleSnapshotBanner,
} from "./internal-prompt"
import { interceptMessage, observeMessage, middlewareEnabled } from "./message-middleware"
import { sendDashboardPrompt } from "./prompt-send"
import { recordReviewRequest } from "./plugin-review-progress"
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

// The composer may still have a stale inbox. Refuse new submissions on
// both paths, leaving existing queue entries and internal wakes alone.
export function pendingQuestionResponse(db: Db, userId: string, sessionId: string) {
  return waitingForAnswer(db.threadQuestion(userId, sessionId)?.state)
    ? json({
        error: "Cette conversation attend votre réponse à la demande de l’agent. Répondez à la demande pour la reprendre.",
        code: "question_pending",
      }, 409)
    : null
}

// Check both before and after asynchronous middleware. Only the last
// user message can be a double Enter, and neither side may have files.
function admissionResponse(
  db: Db,
  userId: string,
  sessionId: string,
  next: QueueSubmission,
): Response | null {
  const pending = pendingQuestionResponse(db, userId, sessionId)
  if (pending) return pending
  const { size, tail } = db.threadQueueAdmission(userId, sessionId)
  if (
    tail?.emptyFiles &&
    !next.files.length &&
    tail.text.trim() === next.text.trim()
  ) {
    const { id, text, createdAt } = tail
    return json({
      item: { id, text, sessionId, files: [], createdAt },
      duplicate: true,
    })
  }
  return size >= MAX_QUEUED_MESSAGES
    ? json(
        {
          error: `the queue is full (${MAX_QUEUED_MESSAGES} messages)`,
          code: "queue_full",
        },
        409,
      )
    : null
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
const pendingReflush = new Set<string>()
const pendingForceIds = new Map<string, string>()
type UncertainSend = { sentAt: number; digest: string; previousId?: string }
const uncertainSends = new Map<string, UncertainSend>()

// Never retain prompt text or upload names in the retry cache.
function messageDigest(text: string) {
  return Bun.CryptoHasher.hash("sha256", text.trim(), "hex")
}

// An edit keeps the database id, but neither an ambiguous response nor
// an interrupt for the old contents is authority to retire the edit.
function forgetDispatch(key: string, itemId: string) {
  uncertainSends.delete(itemId)
  if (pendingForceIds.get(key) === itemId) pendingForceIds.delete(key)
}

function sameSubmission(row: ThreadQueueItem, other: ThreadQueueItem | null) {
  return (
    other?.sessionId === row.sessionId &&
    other.id === row.id &&
    other.text === row.text &&
    other.files === row.files
  )
}

function historyId(value: unknown) {
  return typeof value === "string" && value.length <= 256 && /^\S+$/.test(value)
    ? value
    : undefined
}

function previousUserId(tail: unknown) {
  if (!Array.isArray(tail)) return
  for (let i = tail.length - 1; i >= 0; i--) {
    const info = tail[i]?.info
    if (info?.role === "user") return historyId(info.id)
  }
}

// null means that the recent history cannot rule out delivery. Wait
// for a readable tail instead of retrying a potentially accepted turn.
function tailContainsDelivered(
  tail: unknown,
  entry: UncertainSend,
): boolean | null {
  if (!Array.isArray(tail)) return null
  for (let i = tail.length - 1; i >= 0; i--) {
    const item = tail[i]
    const role = item?.info?.role
    if (role === "assistant") continue
    if (role !== "user") return null
    // A repeated caption from a previous turn can fall inside clock skew.
    const id = historyId(item.info.id)
    if (entry.previousId && id === entry.previousId) break
    const created = item.info.time?.created
    if (typeof created !== "number" || !Number.isFinite(created)) return null
    if (created < entry.sentAt - 5_000) break
    if (!id || !Array.isArray(item.parts) || !item.parts.length) return null
    const lines: string[] = []
    for (const part of item.parts) {
      if (typeof part?.type !== "string") return null
      if (part.type !== "text" || part.synthetic || part.ignored) continue
      if (typeof part.text !== "string") return null
      lines.push(part.text)
    }
    if (messageDigest(lines.join("\n")) === entry.digest) return true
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
  // A selection belongs to the text and attachments the user chose.
  const selected = opts.sendNowId
    ? db.threadQueueItem(userId, opts.sendNowId)
    : null
  if (opts.sendNowId && selected?.sessionId !== sessionId) return false
  const active = flushing.get(key)
  if (active) {
    if (selected) {
      await active.catch(() => false)
      if (!sameSubmission(selected, db.threadQueueItem(userId, selected.id)))
        return false
      return flushThreadQueue(db, hub, userId, sessionId, opts)
    }
    if (opts.force) pendingReflush.add(key)
    return false
  }
  const initialHead = db.threadQueueHeadId(userId, sessionId)
  if (!initialHead || (opts.sendNowId && initialHead !== opts.sendNowId))
    return false
  // A thread waiting on its user's answer takes no other prompt, not even
  // a send-now: the answer is its next turn, and the queue goes behind it.
  const held = () =>
    db.userById(userId)?.disabled !== false ||
    db.sandboxBySession?.(sessionId) ||
    waitingForAnswer(db.threadQuestion(userId, sessionId)?.state)
  if (held()) return false
  const pending: { abort?: () => Promise<void> } = {}
  let retry = false
  let run!: Promise<boolean>
  run = (async (): Promise<boolean> => {
    try {
      return await withSessionSendLock(userId, sessionId, async () => {
        // Reserve the session across startup: the ready hook drains this same
        // queue. A turn first observed after waking isn't ours to interrupt.
        if (held()) return false
        let ctx = await opencodeContext(db, userId)
        const alreadyRunning = Boolean(ctx)
        if (
          !ctx &&
          opts.sendNowId &&
          !held() &&
          db.threadQueueHeadId(userId, sessionId) === opts.sendNowId
        ) {
          if (!(await wakeDesktop(db, userId).catch(() => false))) return false
          ctx = await opencodeContext(db, userId)
        }
        if (!ctx) return false
        const desktopCurrent = () =>
          db.desktop(userId)?.opencodePassword === ctx.password
        if (!desktopCurrent() || held()) return false
        const busy = await sessionBusy(ctx, sessionId)
        const interrupt = busy === true && opts.sendNowId && alreadyRunning
        if (busy !== false && !interrupt) return false
        if (busy === false && (!desktopCurrent() || held())) return false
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
        // lastTurnEnd skips summary messages. Never let a failed or interrupted
        // compaction inherit the preceding successful step's permission to drain.
        const compact = Array.isArray(tail) ? compactionState(tail) : "unknown"
        const hold = compact !== undefined && compact !== "pending"
        // Only a synchronous deletion advances this loop. Never load file
        // payloads for a sleeping desktop, a busy turn or an errored hold.
        while (true) {
          const head = db.threadQueueHeadId(userId, sessionId)
          if (!head || (opts.sendNowId && head !== opts.sendNowId)) return false
          const force = opts.force || pendingForceIds.get(key) === head
          if (!interrupt && ((hold && !force) || !queueFlushAllowed({ busy, end, force })))
            return false
          if (!desktopCurrent() || held()) return false
          const current = db.threadQueueItem(userId, head)
          if (!current || current.sessionId !== sessionId) return false
          if (selected && !sameSubmission(current, selected)) return false
          const reconciled = reconcileQueuedMeta(db, userId, current)
          if (reconciled === "drop") {
            db.deleteThreadQueueItem(userId, current.id)
            forgetDispatch(key, current.id)
            emitQueueChanged(hub, userId, sessionId)
            if (opts.sendNowId) return false
            continue
          }
          const uncertain = uncertainSends.get(current.id)
          const delivered =
            uncertain && busy === false
              ? tailContainsDelivered(tail, uncertain)
              : false
          if (delivered === null) return false
          if (delivered) {
            if (current.meta == null && current.text.trim())
              recordReviewRequest(db, userId, sessionId, uncertain!.sentAt)
            forgetDispatch(key, current.id)
            db.deleteThreadQueueItem(userId, current.id)
            emitQueueChanged(hub, userId, sessionId)
            return true
          }
          const sameMessage = () =>
            sameSubmission(current, db.threadQueueItem(userId, current.id))
          const permit = () =>
            desktopCurrent() &&
            !held() &&
            db.threadQueueHeadId(userId, sessionId) === current.id &&
            (parseQueueMeta(current.meta)?.kind !== "plugin" || reconcileQueuedMeta(db, userId, current) !== "drop") &&
            sameMessage()
          if (interrupt) {
            const { base, headers } = ctx
            pending.abort = async () => {
              if (!permit()) return
              pendingForceIds.set(key, current.id)
              await fetch(
                `${base}/session/${encodeURIComponent(sessionId)}/abort`,
                {
                  method: "POST",
                  headers,
                  signal: AbortSignal.timeout(10_000),
                },
              ).catch(() => null)
            }
            return false
          }
          let ordinary = false
          if (current.meta == null && middlewareEnabled(db, userId)) {
            ordinary = await ordinaryMessageThread(db, userId, sessionId, ctx)
            if (!permit()) return false
          }
          const user = db.userById(userId)
          if (!user || user.disabled) return false
          const text = reconciled === "keep" ? current.text : reconciled
          const files = queueFilesOf(current)
          const sentAt = Date.now()
          let httpStatus: number | null | undefined
          let sentText = text
          let sent = false
          try {
            sent = await sendDashboardPrompt(
              db,
              user,
              ctx.password,
              ctx.base,
              sessionId,
              { parts: queuedPromptParts(text, files) },
              permit,
              {
                privateReport: false,
                onStatus: (status, preparedText) => {
                  httpStatus = status
                  sentText = preparedText ?? text
                },
              },
            )
          } finally {
            // A revoked attempt must not forward the old prompt to plugins.
            if (
              ordinary &&
              text.trim() &&
              desktopCurrent() &&
              db.userById(userId)?.disabled === false &&
              (httpStatus !== undefined || permit())
            )
              void observeMessage(
                db,
                userId,
                sessionId,
                sent ? "message.afterSend" : "message.error",
                text.trim(),
              )
          }
          if (sent || httpStatus === 404) {
            if (sent && current.meta == null && text.trim())
              recordReviewRequest(db, userId, sessionId, sentAt)
            forgetDispatch(key, current.id)
            db.acknowledgeThreadQueueItem(current)
            emitQueueChanged(hub, userId, sessionId)
            return sent
          }
          if (httpStatus === null && sameMessage()) {
            if (uncertainSends.size >= 512) {
              const oldest = uncertainSends.keys().next().value
              if (oldest) uncertainSends.delete(oldest)
            }
            uncertainSends.set(current.id, {
              sentAt,
              digest: messageDigest(sentText),
              previousId: previousUserId(tail),
            })
          }
          return false
        }
      })
    } finally {
      if (flushing.get(key) === run) {
        flushing.delete(key)
        retry = pendingReflush.delete(key)
      }
    }
  })()
  flushing.set(key, run)
  const result = await run
  // Fire /abort strictly after releasing flushing + session send lock so an
  // idle event arriving before the abort response completes can flush at once.
  if (pending.abort) await pending.abort()
  else if (retry && !result)
    void flushThreadQueue(db, hub, userId, sessionId, { force: true }).catch(
      () => {},
    )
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
  if(meta.kind==="plugin") return deliveryWakeValid(db,userId,row.sessionId,meta.subject??"",meta.step??-1)?"keep":"drop"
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
    text = `${staleSnapshotBanner(emittedAt, name, watches.length)}${text}`
  }
  // Last, so it stays the first line: the late banner reads over the wake
  // and everything already stacked above it.
  if (now - emittedAt > LATE_WAKE_MS) {
    text = `${lateWakeBanner(emittedAt, waitedFor(now - emittedAt))}${text}`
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
  for (const { userId, sessionId } of db.threadQueuePairs()) {
    void flush(db, hub, userId, sessionId).catch(() => {})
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
  try { continueDelivery(db,userId,sessionId) }
  catch { console.warn("Plugin setup continuation unavailable") }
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
    if (db.sandboxBySession?.(sessionId)?.userId === user.id)
      return json({ code: "sandbox_queue", error: "Sandbox conversations do not support queued messages." }, 409)
    const parsed = parseQueueSubmission(await req.json().catch(() => null))
    if ("error" in parsed) return json({ error: parsed.error }, 400)
    const before = admissionResponse(db, user.id, sessionId, parsed)
    if (before) return before
    const submission = await reviewSubmission(req, db, user.id, sessionId, parsed)
    if (submission instanceof Response) return submission
    const after = admissionResponse(db, user.id, sessionId, submission)
    if (after) return after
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
    const item = db.threadQueueItemInfo(user.id, itemId)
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
    const previous = db.threadQueueItem(user.id, itemId)
    if (previous?.sessionId !== sessionId) return queueItemGone()
    const updated = db.updateThreadQueueItem(user.id, itemId, {
      text: submission.text,
      files: JSON.stringify(submission.files),
    })
    if (!updated) return queueItemGone()
    if (previous.text !== updated.text || previous.files !== updated.files)
      forgetDispatch(`${user.id}:${sessionId}`, itemId)
    emitQueueChanged(hub, user.id, sessionId)
    return json({ item: queueView(updated) })
  }

  if (itemMatch && req.method === "DELETE") {
    const sessionId = decodeURIComponent(itemMatch[1] ?? "")
    const itemId = decodeURIComponent(itemMatch[2] ?? "")
    const item = db.threadQueueItemInfo(user.id, itemId)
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
    forgetDispatch(`${user.id}:${sessionId}`, itemId)
    emitQueueChanged(hub, user.id, sessionId)
    return json({ ok: true })
  }

  if (sendNowMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(sendNowMatch[1] ?? "")
    const itemId = decodeURIComponent(sendNowMatch[2] ?? "")
    const item = db.threadQueueItemInfo(user.id, itemId)
    if (!item || item.sessionId !== sessionId) return queueItemGone()
    db.promoteThreadQueueItem(user.id, itemId)
    emitQueueChanged(hub, user.id, sessionId)
    const sent = await flushThreadQueue(db, hub, user.id, sessionId, {
      force: true,
      sendNowId: itemId,
    })
    const deferred =
      !sent && db.threadQueueItemInfo(user.id, itemId)?.sessionId === sessionId
    return json({ ok: true, sent, deferred })
  }

  return null
}
