import type { AgentQuestion, Db } from "@open-bot/db"
import {
  ASK_MARKER,
  answerMarker,
  parseQuestion,
  QUESTION_TTL_MS,
  THREAD_QUESTION,
  threadContinuation,
  waitingForAnswer,
} from "./agent-questions"
import { lastTurnEnd } from "./delegations"
import { wakeDesktop } from "./desktop-wake"
import type { EventHub } from "./events"
import { sendDashboardPrompt } from "./prompt-send"
import { fetchSessionStatusMap } from "./session-state"
import { TAIL_MESSAGES } from "./stale-wake"
import { fetchJson, opencodeContext } from "./thread-queue"
import { redactSecrets } from "./watchdog-rules"

/**
 * A request from a chat thread's own agent (`ob-ask`, source "thread").
 *
 * The agent files it from inside a tool call, while its own turn is the
 * newest thing in the thread, and ends the turn. The request is bound to
 * that turn: the answer is delivered only when the thread is exactly as the
 * agent left it — the turn over and clean, nothing said in the thread since
 * — so an approval can never be carried into another context. Until then the
 * thread takes no other prompt (dashboard composer and queue alike): the
 * answer is its next turn.
 *
 * The session is the agent's own word for it (no environment carries it), so
 * the daemon's view is what proves it: the session must be a top-level chat
 * that is running a turn, and the request is keyed to the step that asked.
 */

const SESSION_ID = /^ses_[\w-]{1,128}$/
/** An answer is delivered inside this window or the request is given up. */
const ANSWER_TTL_MS = 15 * 60_000
/** An unconfirmed send is reconciled from the transcript for this long. */
const SEND_GRACE_MS = 120_000

type Message = {
  info?: { id?: unknown; role?: unknown; time?: { created?: unknown } }
  parts?: { type?: unknown; text?: unknown }[]
} | null

function createdOf(message: Message): number | null {
  const created = message?.info?.time?.created
  return typeof created === "number" ? created : null
}

/** `POST /api/ask` (agent token): files one request for the calling thread. */
export async function askThread(
  db: Db,
  hub: EventHub,
  userId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const session = body.session
  // The request body is the cron marker's JSON with the session beside it;
  // the parser ignores what it does not read and bounds everything it does.
  const spec = parseQuestion(`${ASK_MARKER}${JSON.stringify(body)}`)
  if (typeof session !== "string" || !SESSION_ID.test(session) || !spec)
    return Response.json(
      {
        error:
          "Invalid request: a session, a title and a question are required; never include secrets.",
        code: "invalid_question",
      },
      { status: 400 },
    )
  if (waitingForAnswer(db.threadQuestion(userId, session)?.state))
    return Response.json(
      {
        error: "This conversation already waits for an answer. End the turn.",
        code: "already_waiting",
      },
      { status: 409 },
    )
  const ctx = await opencodeContext(db, userId)
  if (!ctx)
    return Response.json(
      {
        error: "Desktop unavailable. Ask in chat and stop.",
        code: "desktop_unavailable",
      },
      { status: 503 },
    )
  const path = `/session/${session}`
  const [raw, messages, status] = await Promise.all([
    fetchJson(ctx.base, ctx.headers, path),
    fetchJson(ctx.base, ctx.headers, `${path}/message?limit=1`),
    fetchSessionStatusMap(ctx.base, ctx.headers),
  ])
  const info = raw as {
    id?: unknown
    title?: unknown
    parentID?: unknown
  } | null
  const asking = Array.isArray(messages) ? (messages.at(-1) as Message) : null
  // The newest message during a tool call is the assistant step that
  // issued it: that step is what the request is keyed to.
  const step =
    asking?.info?.role === "assistant" &&
    typeof asking.info.id === "string" &&
    asking.info.id
      ? asking.info.id
      : null
  const title = typeof info?.title === "string" ? info.title : ""
  // Anything but an idle entry is a running turn (the queue gate's rule).
  const running = status?.[session]
  if (
    !step ||
    info?.id !== session ||
    info.parentID ||
    /^(worker|cron-run):/.test(title) ||
    !running ||
    running.type === "idle"
  )
    return Response.json(
      {
        error: "Not a conversation running a turn. Ask in chat and stop.",
        code: "thread_not_askable",
      },
      { status: 409 },
    )
  const createdAt = Date.now()
  const row = db.createAgentQuestion({
    id: crypto.randomUUID(),
    userId,
    source: THREAD_QUESTION,
    runId: `${userId}:${session}`,
    messageId: step,
    label: redactSecrets(title).slice(0, 120) || "Conversation",
    threadId: session,
    spec,
    createdAt,
    expiresAt: createdAt + QUESTION_TTL_MS,
  })
  if (!row)
    return Response.json(
      {
        error: "Already requested in this step. End the turn.",
        code: "already_requested",
      },
      { status: 409 },
    )
  hub.emit(userId, { type: "questions.changed" })
  return Response.json(
    {
      waiting: true,
      question: row.id,
      next: "End your turn now. The answer arrives as this conversation's next prompt.",
    },
    { status: 201 },
  )
}

/**
 * Whether the thread is exactly as the agent left it when it asked, read
 * from the newest messages alone. `unknown` means the tail cannot reach
 * back to the request, so nothing can be proven either way.
 */
export function resumeVerdict(
  messages: unknown,
  askedAt: number,
): "ok" | "turn-not-done" | "thread-moved-on" | "unknown" {
  if (!Array.isArray(messages) || !messages.length) return "unknown"
  if (lastTurnEnd(messages).state !== "done") return "turn-not-done"
  // Ties count as "after": a time the request shares cannot place a message
  // before it, and the step that asked always started earlier.
  const oldest = createdOf(messages[0] as Message)
  if (
    messages.length >= TAIL_MESSAGES &&
    (oldest === null || oldest >= askedAt)
  )
    return "unknown"
  for (const raw of messages) {
    const message = raw as Message
    if (message?.info?.role !== "user") continue
    const created = createdOf(message)
    if (created === null || created >= askedAt) return "thread-moved-on"
  }
  return "ok"
}

const resuming = new Set<string>()

/**
 * Delivers an answered request to its thread. Nothing is ever replayed on a
 * lost answer: the send is reserved first and an unconfirmed one is read
 * back from the transcript by the drain.
 */
export async function resumeThread(
  db: Db,
  hub: EventHub,
  q: AgentQuestion,
): Promise<void> {
  if (
    q.source !== THREAD_QUESTION ||
    (q.state !== "answered" && q.state !== "sending") ||
    resuming.has(q.id)
  )
    return
  resuming.add(q.id)
  const { userId, threadId } = q
  // The row moves answered → sending before the upstream mutation; a later
  // settle must start from where the row really is.
  let reserved = q.state === "sending"
  const settle = (ok: boolean) => {
    const from = reserved ? "sending" : "answered"
    if (db.transitionQuestion(q.id, from, ok ? "resumed" : "failed"))
      hub.emit(userId, { type: "questions.changed" })
  }
  try {
    const user = db.userById(userId)
    if (
      !user ||
      user.disabled ||
      Date.now() - (q.answeredAt ?? 0) > ANSWER_TTL_MS
    )
      return settle(false)
    // The user answered: waking the desktop is what they expect to happen.
    let ctx = await opencodeContext(db, userId)
    if (!ctx && (await wakeDesktop(db, userId)))
      ctx = await opencodeContext(db, userId)
    if (!ctx) return
    const status = await fetchSessionStatusMap(ctx.base, ctx.headers)
    // An unreadable status is not idle, and the agent's own turn may still
    // be running: the next drain reads again.
    const running = status?.[threadId]
    if (!status || (running && running.type !== "idle")) return
    const tail = await fetchJson(
      ctx.base,
      ctx.headers,
      `/session/${encodeURIComponent(threadId)}/message?limit=${TAIL_MESSAGES}`,
    )
    if (q.state === "sending") {
      const marker = answerMarker(q)
      const delivered =
        Array.isArray(tail) &&
        tail.some((raw) => {
          const message = raw as Message
          return (
            message?.info?.role === "user" &&
            Array.isArray(message.parts) &&
            message.parts.some(
              (part) =>
                part.type === "text" &&
                typeof part.text === "string" &&
                part.text.startsWith(marker),
            )
          )
        })
      if (delivered) settle(true)
      else if (Date.now() - (q.sentAt ?? 0) > SEND_GRACE_MS) settle(false)
      return
    }
    if (resumeVerdict(tail, q.createdAt) !== "ok") return settle(false)
    if (!db.transitionQuestion(q.id, "answered", "sending")) return
    reserved = true
    const sent = await sendDashboardPrompt(
      db,
      user,
      ctx.password,
      ctx.base,
      threadId,
      { parts: [{ type: "text", text: threadContinuation(q) }] },
    )
    if (sent) settle(true)
  } finally {
    resuming.delete(q.id)
  }
}

/** The drain: what the answer route could not deliver yet. */
export function resumeThreadAnswers(db: Db, hub: EventHub) {
  for (const q of db.undeliveredThreadAnswers())
    void resumeThread(db, hub, q).catch(() => {})
}
