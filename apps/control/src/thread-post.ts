import type { CronJob, Db } from "@open-bot/db"
import { askLine, waitingQuestion } from "./agent-questions"
import {
  councilClosed,
  delegationCreatorOf,
  rearmSubject,
  zoneOffsetMinutes,
} from "./delegations"
import {
  applyModelChoice,
  type ThreadModelChoice,
  threadModelChoice,
} from "./effort"
import type { EventHub } from "./events"
import { emittedAtSentence } from "./internal-prompt"
import {
  type PersonaView,
  personaSystemLine,
  resolvePersona,
  teamSystemLine,
} from "./personas"
import { provisionScreenPrompt } from "./screens"
import { fetchSessionStatusMap, sessionObservation } from "./session-state"
import { enqueueDelegationMessage } from "./thread-queue-enqueue"
import {
  sharedVikingSystemLine,
  threadProjectSystemLine,
} from "./viking-projects"

// Follow-up prompts into a managed thread. An immediate `ob-thread post`
// sends here and now; `--at TIME` schedules the same prompt as a durable
// one-shot cron row that the scheduler delivers later (#285). The use case
// is a council member stalled on a provider usage limit: the wake names
// the reset time, the coordinator defers the relaunch past it in one
// command, and the job posts the member exactly as a direct post would —
// or steps aside once the relaunch is no longer wanted.

// Nearer than the cron sweep's own granularity the caller should post now.
export const DEFERRED_POST_MIN_AHEAD_MS = 30_000
export const DEFERRED_POST_MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000
// A deferred post carries the post route's message limit, wider than a
// cron prompt's; the cron edit path must not clip it shorter.
export const DEFERRED_POST_MESSAGE_LIMIT = 8000
// A fire that fails on something transient — a desktop still booting, a
// lost connection — is tried again this far apart, this many times in all,
// before the relaunch is reported as failed.
export const DEFERRED_POST_RETRY_MS = 2 * 60_000
export const DEFERRED_POST_MAX_ATTEMPTS = 3

const RELATIVE_AT = /^\+(\d+)\s*([mh])$/i
const ABSOLUTE_AT =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(Z|z|[+-]\d{2}:?\d{2})?$/
const AT_USAGE =
  'at must be a time: ISO 8601 with Z or an offset (2026-12-08T07:25:00Z), "YYYY-MM-DD HH:MM:SS" for UTC, or +30m / +2h from now'

export type DeferredAtParse =
  | { atMs: number }
  | { error: string; code: "at_invalid" | "at_in_past" | "at_too_far" }

// An absolute stamp as written, or null when its fields do not form a real
// date-time: `Date.UTC` rolls month 13 or hour 25 into another day without
// a word, which would schedule the post at a time nobody typed.
function absoluteAtMs(text: string): number | null {
  const match = ABSOLUTE_AT.exec(text)
  if (!match) return null
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number)
  const printed = new Date(
    Date.UTC(
      year,
      month - 1,
      day,
      hour,
      minute,
      Number(match[6] ?? 0),
      Number((match[7] ?? "").padEnd(3, "0") || 0),
    ),
  )
  if (
    printed.getUTCFullYear() !== year ||
    printed.getUTCMonth() !== month - 1 ||
    printed.getUTCDate() !== day ||
    printed.getUTCHours() !== hour ||
    printed.getUTCMinutes() !== minute
  )
    return null
  let ms = printed.getTime()
  const zone = match[8]
  if (zone && zone.toUpperCase() !== "Z") {
    const offset = zoneOffsetMinutes(zone)
    if (offset === null) return null
    ms -= offset * 60_000
  }
  return ms
}

/**
 * `ob-thread post ID --at TIME` as the control plane reads it: ISO 8601
 * with `Z` or an offset, a bare `YYYY-MM-DDTHH:MM:SS` / `YYYY-MM-DD
 * HH:MM:SS` (UTC — the reset stamp a provider prints carries no zone, and
 * the wake hands it back with one added), or `+30m` / `+2h` from now.
 * Nothing falls through to `Date.parse`: it reads a zone-less ISO string
 * as the server's local time, which is not a contract anyone can rely on.
 */
export function parseDeferredAt(
  raw: unknown,
  now = Date.now(),
): DeferredAtParse {
  const text = typeof raw === "string" ? raw.trim() : ""
  if (!text) return { error: AT_USAGE, code: "at_invalid" }
  const relative = RELATIVE_AT.exec(text)
  let atMs: number | null
  if (relative) {
    const unit = relative[2].toLowerCase() === "m" ? 60_000 : 3_600_000
    atMs = now + Number(relative[1]) * unit
  } else atMs = absoluteAtMs(text)
  if (atMs === null || !Number.isFinite(atMs))
    return {
      error: `${AT_USAGE} (received "${text.slice(0, 40)}")`,
      code: "at_invalid",
    }
  if (atMs < now + DEFERRED_POST_MIN_AHEAD_MS)
    return {
      error: `at must be at least ${DEFERRED_POST_MIN_AHEAD_MS / 1000} seconds ahead: "${text}" is ${new Date(atMs).toISOString()} and it is ${new Date(now).toISOString()} — post now without --at, or pass a later time`,
      code: "at_in_past",
    }
  if (atMs > now + DEFERRED_POST_MAX_AHEAD_MS)
    return {
      error: `at must be at most ${DEFERRED_POST_MAX_AHEAD_MS / 86_400_000} days ahead: "${text}" is ${new Date(atMs).toISOString()}`,
      code: "at_too_far",
    }
  return { atMs }
}

// The system line every agent-thread prompt carries: persona line (when
// bound) + the screen id line, with the raced screen ensure the dashboard
// prompt path runs. Shared by the first prompt (startThread) and every
// ob-thread post follow-up — immediate or deferred — so a council member
// briefed through a post (or created without --message) always learns its
// own screen/session id and can drive ob-chrome/ob-vnc.
export async function threadPromptSystem(
  db: Db,
  userId: string,
  sessionId: string,
  persona: PersonaView | null,
): Promise<string> {
  const screenLine = await provisionScreenPrompt(db, userId, sessionId)
  const user = db.userById(userId)
  return [
    await personaSystemLine(db, userId, persona),
    teamSystemLine(db, userId, sessionId),
    user ? threadProjectSystemLine(db, user, sessionId) : null,
    user ? sharedVikingSystemLine(db, user, sessionId) : null,
    screenLine,
    // How this thread's agent asks the user and stops for the answer.
    askLine(sessionId),
  ]
    .filter((item): item is string => Boolean(item))
    .join("\n\n")
}

/**
 * The prompt body a follow-up into a managed thread carries: the message,
 * the persona + screen system line, and the model/effort pick. `choice` is
 * the thread's stored pick — or the switch this very post carries. One
 * builder for the immediate and the deferred path, so a relaunch hours
 * later lands exactly as a post typed now would.
 */
export async function threadPostBody(
  db: Db,
  userId: string,
  sessionId: string,
  message: string,
  choice: ThreadModelChoice | null,
): Promise<Record<string, unknown>> {
  const promptBody: Record<string, unknown> = {
    parts: [{ type: "text", text: message }],
  }
  const binding = db.threadPersona(userId, sessionId)
  let boundPersona: PersonaView | null = null
  try {
    boundPersona = binding
      ? resolvePersona(db, userId, binding.personaId)
      : null
  } catch {
    // The persona line is best effort — a resolution failure must not lose
    // the follow-up prompt itself.
    boundPersona = null
  }
  const line = await threadPromptSystem(db, userId, sessionId, boundPersona)
  if (line) promptBody.system = line
  await applyModelChoice(db, userId, promptBody, choice)
  return promptBody
}

/**
 * Sends one follow-up into a managed thread exactly as a post would land:
 * the message, the persona + screen system line and the stored model pick.
 * What delivers a request's answer to a council member. True when opencode
 * accepted the prompt; the turn it starts must wake the coordinator again
 * when it goes idle.
 */
export async function postThreadPrompt(
  db: Db,
  userId: string,
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  message: string,
): Promise<boolean> {
  const promptBody = await threadPostBody(
    db,
    userId,
    sessionId,
    message,
    threadModelChoice(db.threadModel(userId, sessionId)),
  )
  const posted = await fetch(
    `${base}/session/${encodeURIComponent(sessionId)}/prompt_async`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(promptBody),
      signal: AbortSignal.timeout(30_000),
    },
  ).catch(() => null)
  if (!posted?.ok) return false
  rearmSubject(db, userId, sessionId)
  return true
}

export const DEFERRED_POST_JOB_PREFIX = "deferred-post "

export function deferredPostJobName(sessionId: string): string {
  return `${DEFERRED_POST_JOB_PREFIX}${sessionId}`.slice(0, 80)
}

const PREVIEW_LIMIT = 160

function preview(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > PREVIEW_LIMIT
    ? `${trimmed.slice(0, PREVIEW_LIMIT - 1)}…`
    : trimmed
}

/**
 * Schedules a deferred post as a durable one-shot cron row. At most one
 * post job exists per (user, target session): a second `--at` for the same
 * member replaces the pending one, so a corrected time or text never
 * stacks a second relaunch behind the first. The caller has already
 * checked manageability and validated the message and the time.
 */
export function scheduleDeferredPost(
  db: Db,
  userId: string,
  sessionId: string,
  message: string,
  atMs: number,
): { job: CronJob; replaced: boolean } {
  // No await between the read and the insert: two concurrent requests
  // cannot both find the slot empty.
  const previous = db.postJobsForTarget(userId, sessionId)
  for (const job of previous) db.deleteCronJob(job.id, userId)
  const job: CronJob = {
    id: crypto.randomUUID(),
    userId,
    name: deferredPostJobName(sessionId),
    message,
    kind: "at",
    cronExpr: null,
    everySeconds: null,
    atMs,
    enabled: true,
    deleteAfterRun: true,
    sessionId: null,
    createdAt: Date.now(),
    lastRunAt: null,
    nextRunAt: atMs,
    runCount: 0,
    lastError: null,
    providerId: null,
    modelId: null,
    personaId: null,
    runKind: "post",
    script: null,
    targetSessionId: sessionId,
  }
  db.createCronJob(job)
  return { job, replaced: previous.length > 0 }
}

export type DeferredPostView = {
  jobId: string
  /** The scheduled instant, ISO with `Z`. */
  at: string
  atMs: number
  /** The message, clipped to a preview. */
  text: string
}

/** The pending deferred post of one session, or null when none is scheduled. */
export function pendingDeferredPost(
  db: Db,
  userId: string,
  sessionId: string,
): DeferredPostView | null {
  const job = db
    .postJobsForTarget(userId, sessionId)
    .find((row) => row.nextRunAt !== null && row.atMs !== null)
  if (!job?.atMs) return null
  return {
    jobId: job.id,
    at: new Date(job.atMs).toISOString(),
    atMs: job.atMs,
    text: preview(job.message),
  }
}

/** Drops every deferred post targeting a session — the member is gone. */
export function clearDeferredPosts(
  db: Db,
  userId: string,
  sessionId: string,
): number {
  if (typeof db.deleteCronJobsForTarget !== "function") return 0
  return db.deleteCronJobsForTarget(userId, sessionId)
}

export type DeferredPostSkip =
  | "no_target"
  | "session_gone"
  | "council_closed"
  | "busy"
  | "newer_turn"
  | "waiting_for_user"

export type DeferredPostOutcome =
  | { kind: "delivered" }
  | { kind: "skipped"; reason: DeferredPostSkip }

/**
 * What a fired deferred post does, from what it observed of the target.
 * Every skip sends nothing — the job is spent either way. `"unverified"`
 * means the transcript carries no timestamps, so the newer-turn rule cannot
 * be applied: the caller treats it as a failure to retry, never as
 * permission to post.
 */
export function deferredPostDecision(input: {
  sessionExists: boolean
  councilClosed: boolean
  /** `null` when the status map was unavailable; never read as busy. */
  busy: boolean | null
  /** When the target's newest user/assistant turn started. */
  newestTurnAt: number | null
  /** When the deferred post was scheduled. */
  scheduledAt: number
}): DeferredPostOutcome | "unverified" {
  if (!input.sessionExists) return { kind: "skipped", reason: "session_gone" }
  if (input.councilClosed) return { kind: "skipped", reason: "council_closed" }
  if (input.busy === true) return { kind: "skipped", reason: "busy" }
  if (input.newestTurnAt === null) return "unverified"
  if (input.newestTurnAt > input.scheduledAt)
    return { kind: "skipped", reason: "newer_turn" }
  return { kind: "delivered" }
}

/**
 * When the newest user/assistant turn of a transcript started, or null
 * when no such message carries a timestamp.
 */
export function newestTurnAt(messages: unknown): number | null {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = (
      messages[i] as {
        info?: {
          role?: unknown
          summary?: unknown
          time?: { created?: unknown }
        }
      } | null
    )?.info
    if (!info) continue
    if (info.role !== "user" && info.role !== "assistant") continue
    if (info.summary === true) continue
    return typeof info.time?.created === "number" &&
      Number.isFinite(info.time.created)
      ? info.time.created
      : null
  }
  return null
}

/**
 * Whether the target's newest turn is a user message carrying exactly this
 * text: the deferred post itself, found by a retry that lost its receipt.
 * It landed, so that attempt is the delivery — never a second post.
 */
export function newestTurnIsPost(messages: unknown, text: string): boolean {
  if (!Array.isArray(messages)) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      info?: { role?: unknown; summary?: unknown }
      parts?: unknown
    } | null
    const info = message?.info
    if (!info) continue
    if (info.role !== "user" && info.role !== "assistant") continue
    if (info.summary === true) continue
    if (info.role !== "user" || !Array.isArray(message.parts)) return false
    return (
      message.parts
        .map((part) => {
          const row = part as { type?: unknown; text?: unknown } | null
          return row?.type === "text" && typeof row.text === "string"
            ? row.text
            : ""
        })
        .join("") === text
    )
  }
  return false
}

const SKIP_REASON: Record<DeferredPostSkip, string> = {
  no_target: "the job names no target session",
  session_gone:
    "the member's session no longer exists — deleted, or its council was closed",
  council_closed: "the member's council was closed",
  busy: "the member is already running — it was resumed by someone else",
  newer_turn:
    "the member started a newer turn after the relaunch was scheduled",
  waiting_for_user:
    "the member is waiting for the user's answer to its request — the user answers in the dashboard and that answer resumes it by itself; nothing to post",
}

export type DeferredPostResult =
  | DeferredPostOutcome
  | { kind: "failed"; error: string }

/** The `cron_notice` summary of a spent deferred post. */
export function deferredPostNotice(
  outcome: DeferredPostResult,
  sessionId: string | null,
  message: string,
): string {
  const member = sessionId ?? "(no target)"
  if (outcome.kind === "delivered")
    return `deferred relaunch delivered — member ${member} was posted "${preview(message)}"`
  if (outcome.kind === "failed")
    return `deferred relaunch failed (${outcome.error}) — member ${member}; post it directly or schedule it again with ob-thread post ${member} --at`
  return `deferred relaunch skipped (${SKIP_REASON[outcome.reason]}) — member ${member}`
}

/** The one line the member's coordinator receives once the job is spent.
 * It says when the outcome was written, right after its first sentence. */
export function deferredPostLine(
  prefix: string,
  outcome: DeferredPostResult,
  sessionId: string | null,
  message: string,
  emittedAt: number,
): string {
  const member = sessionId ?? "(no target)"
  const stamp = ` ${emittedAtSentence(emittedAt)}`
  const tail = " This is an automatic notice, not a user reply."
  if (outcome.kind === "delivered")
    return `${prefix} Deferred relaunch delivered: member ${member} was posted "${preview(message)}" and is working again.${stamp} Its completion wake follows when it goes idle — nothing to do until then.${tail}`
  if (outcome.kind === "failed")
    return `${prefix} Deferred relaunch FAILED: member ${member} could not be posted (${outcome.error}).${stamp} Post it directly, or schedule it again with \`ob-thread post ${member} --at <time> "continue: ..."\` once the desktop answers.${tail}`
  return `${prefix} Deferred relaunch skipped: ${SKIP_REASON[outcome.reason]} (member ${member}) — no prompt was sent.${stamp}${tail}`
}

// The councils a member belongs to right now, by membership row and by
// delegation watch: either can outlive the other.
function memberCouncilIds(
  db: Db,
  userId: string,
  sessionId: string,
): Set<string> {
  const ids = new Set<string>()
  const member = db.councilMemberBySession(userId, sessionId)
  if (member?.councilId) ids.add(member.councilId)
  for (const watch of db.delegationWatchesBySubject(userId, sessionId))
    if (watch.councilId) ids.add(watch.councilId)
  return ids
}

// Records a spent job: the owner's notice, and one line to the member's
// coordinator. The queue row carries `kind: "notice"`, which the flush
// never drops — the relaunch already happened, and a council closed since
// does not un-send it.
function recordOutcome(
  db: Db,
  job: CronJob,
  target: string | null,
  outcome: DeferredPostResult,
  hub: EventHub | undefined,
  now: number,
): void {
  const councilIds = target
    ? memberCouncilIds(db, job.userId, target)
    : new Set<string>()
  let named: { councilId: string; name: string } | null = null
  for (const councilId of councilIds) {
    const council = db.councilById(councilId, job.userId)
    if (council) {
      named = { councilId, name: council.name }
      break
    }
  }
  const prefix = named ? `[council: ${named.name}]` : "[teammate]"
  db.createCronNotice({
    id: crypto.randomUUID(),
    userId: job.userId,
    jobId: job.id,
    jobName: job.name,
    runSessionId: null,
    summary: deferredPostNotice(outcome, target, job.message),
    createdAt: now,
    viewedAt: null,
  })
  hub?.emit(job.userId, { type: "cron.notices" })
  const creator = target ? delegationCreatorOf(db, job.userId, target) : null
  if (!creator) return
  enqueueDelegationMessage(
    db,
    job.userId,
    creator,
    deferredPostLine(prefix, outcome, target, job.message, now),
    hub,
    {
      kind: "notice",
      ...(target ? { subject: target } : {}),
      ...(named ? { councilId: named.councilId } : {}),
      emittedAt: now,
    },
  )
}

// Delivers into the target under the skip rules, or throws whatever stopped
// the attempt from reaching a verdict (the caller decides on a retry).
async function runDeferredPost(
  db: Db,
  job: CronJob,
  base: string,
  headers: Record<string, string>,
  target: string,
): Promise<DeferredPostOutcome> {
  const session = await fetch(`${base}/session/${encodeURIComponent(target)}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  // Only a definite 404 means the session is gone; anything else retries.
  if (session.status === 404) return { kind: "skipped", reason: "session_gone" }
  if (!session.ok) throw new Error(`session read failed (${session.status})`)
  const [statusMap, messageRes] = await Promise.all([
    fetchSessionStatusMap(base, headers),
    fetch(`${base}/session/${encodeURIComponent(target)}/message`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    }),
  ])
  if (!messageRes.ok)
    throw new Error(`message list failed (${messageRes.status})`)
  const messages: unknown = await messageRes.json().catch(() => null)
  if (!Array.isArray(messages)) throw new Error("message list unreadable")
  if (newestTurnIsPost(messages, job.message)) {
    rearmSubject(db, job.userId, target)
    return { kind: "delivered" }
  }
  // A member that asked the user and stopped is not stalled: the answer
  // resumes it, and a relaunch here would talk over that answer.
  if (waitingQuestion(db, job.userId, target))
    return { kind: "skipped", reason: "waiting_for_user" }
  const councilIds = memberCouncilIds(db, job.userId, target)
  const observed = sessionObservation(statusMap, target, messages)
  const decision = deferredPostDecision({
    sessionExists: true,
    councilClosed: [...councilIds].some((id) =>
      councilClosed(db, job.userId, id),
    ),
    busy: observed.running,
    newestTurnAt: newestTurnAt(messages),
    scheduledAt: job.createdAt,
  })
  if (decision === "unverified")
    throw new Error("member transcript carries no timestamps")
  if (decision.kind === "skipped") return decision
  const promptBody = await threadPostBody(
    db,
    job.userId,
    target,
    job.message,
    threadModelChoice(db.threadModel(job.userId, target)),
  )
  const posted = await fetch(
    `${base}/session/${encodeURIComponent(target)}/prompt_async`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(promptBody),
      signal: AbortSignal.timeout(30_000),
    },
  )
  if (!posted.ok) throw new Error(`prompt failed (${posted.status})`)
  // The relaunched turn must wake the coordinator again when it goes idle.
  rearmSubject(db, job.userId, target)
  return { kind: "delivered" }
}

/**
 * Fires a deferred post: delivers its message into the target session or
 * steps aside, and records the outcome. Returns an error string only when
 * the job stays armed for another attempt or has given up — the caller
 * records it on the row and deletes the row on a null return.
 */
/**
 * The prelude (desktop start, endpoint) failed before the delivery could
 * run, with `nextRunAt` already nulled: without this the deferred relaunch
 * would sit on a row that is never due again, with no notice. Same bounded
 * retry as a delivery failure; the last attempt retires the job with a
 * failed outcome the coordinator can read. Returns the error to record.
 */
export function deferredPostPreludeFailure(
  db: Db,
  job: CronJob,
  error: string,
  hub?: EventHub,
  now = Date.now(),
): string {
  const attempt = job.runCount + 1
  if (attempt < DEFERRED_POST_MAX_ATTEMPTS) {
    db.setCronNextRun(job.id, now + DEFERRED_POST_RETRY_MS)
    return `attempt ${attempt} of ${DEFERRED_POST_MAX_ATTEMPTS} failed (${error}); retrying in ${Math.round(DEFERRED_POST_RETRY_MS / 60_000)} min`
  }
  try {
    recordOutcome(
      db,
      job,
      job.targetSessionId ?? null,
      {
        kind: "failed",
        error: `${attempt} attempts, last error: ${error}`,
      },
      hub,
      now,
    )
  } catch (caught) {
    console.error("deferred post outcome not recorded", caught)
  }
  db.deleteCronJob(job.id, job.userId, { keepNotices: true })
  return error
}

export async function fireDeferredPost(
  db: Db,
  job: CronJob,
  base: string,
  headers: Record<string, string>,
  hub?: EventHub,
  now = Date.now(),
): Promise<string | null> {
  const target = job.targetSessionId ?? null
  // The job is spent whatever the bookkeeping does: an outcome that fails
  // to record must never re-arm a prompt that already went out.
  const record = (outcome: DeferredPostResult) => {
    try {
      recordOutcome(db, job, target, outcome, hub, now)
    } catch (caught) {
      console.error("deferred post outcome not recorded", caught)
    }
  }
  let outcome: DeferredPostOutcome
  try {
    outcome = target
      ? await runDeferredPost(db, job, base, headers, target)
      : { kind: "skipped", reason: "no_target" }
  } catch (caught) {
    const error =
      caught instanceof Error ? caught.message : "deferred post failed"
    const attempt = job.runCount + 1
    if (attempt < DEFERRED_POST_MAX_ATTEMPTS) {
      // Stays armed; the caller records the error and keeps the row.
      db.setCronNextRun(job.id, now + DEFERRED_POST_RETRY_MS)
      return `attempt ${attempt} of ${DEFERRED_POST_MAX_ATTEMPTS} failed (${error}); retrying in ${Math.round(DEFERRED_POST_RETRY_MS / 60_000)} min`
    }
    record({
      kind: "failed",
      error: `${attempt} attempts, last error: ${error}`,
    })
    db.deleteCronJob(job.id, job.userId, { keepNotices: true })
    return error
  }
  record(outcome)
  return null
}
