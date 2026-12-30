import {
  discoverWebsite,
  entryFor,
  websiteOperation,
  type Verified,
} from "./website-discovery"
import {
  websiteOccupancy,
  hasWebsiteBrowser,
  prepareWebsite,
  websiteRequest,
  websiteAction,
} from "./website-login"
import type { AgentQuestion, Db, User } from "@open-bot/db"
import {
  ASK_MARKER,
  answerMarker,
  helpModeQuestion,
  parseQuestion,
  uiQuestion,
  questionTtlMs,
  THREAD_QUESTION,
  threadContinuation,
  WORKER_TITLE,
  waitingForAnswer,
} from "./agent-questions"
import {
  delegationCreatorOf,
  handleDelegationIdle,
  lastTurnEnd,
} from "./delegations"
import { wakeDesktop } from "./desktop-wake"
import type { EventHub } from "./events"
import { sendDashboardPrompt } from "./prompt-send"
import { canDeliverReport, registerSignIn } from "./secure-sign-in"
import { withSessionSendLock } from "./session-send-lock"
import { fetchSessionStatusMap } from "./session-state"
import { signInSpec, sites } from "./sign-in-site"
import { registerDesktopLogin } from "./desktop-login"
import { TAIL_MESSAGES } from "./stale-wake"
import { postThreadPrompt } from "./thread-post"
import { fetchJson, flushThreadQueue, opencodeContext } from "./thread-queue"
import { redactSecrets } from "./watchdog-rules"

/**
 * A request from a thread's own agent (`ob-ask`, source "thread").
 *
 * The agent files it from inside a tool call, while its own turn is the
 * newest thing in the thread, and ends the turn. The request is bound to
 * that turn: the answer is delivered only when the thread is exactly as the
 * agent left it — the turn over and clean, nothing said in the thread since
 * — so an approval can never be carried into another context. Until then the
 * thread takes no other prompt (dashboard composer, queue and posts alike):
 * the answer is its next turn.
 *
 * The session is the agent's own word for it (no environment carries it), so
 * the daemon's view is what proves it: the request is filed for a top-level
 * thread that is running a turn, keyed to the step that asked. That thread
 * is a conversation, or a managed one (a council member, a background job);
 * a subagent's request belongs to the thread that spawned it.
 */

const SESSION_ID = /^ses_[\w-]{1,128}$/
/** An answer is delivered inside this window or the request is given up. */
const ANSWER_TTL_MS = 15 * 60_000
/** An unconfirmed send is reconciled from the transcript for this long. */
const SEND_GRACE_MS = 120_000
/** How far up a chain of parents a subagent's request may travel. */
const ROOT_HOPS = 6

type Message = {
  info?: {
    parentID?: unknown
    id?: unknown
    role?: unknown
    time?: { created?: unknown }
  }
  parts?: { type?: unknown; text?: unknown }[]
} | null

type SessionInfo = {
  id?: unknown
  title?: unknown
  parentID?: unknown
} | null

function createdOf(message: Message): number | null {
  const created = message?.info?.time?.created
  return typeof created === "number" ? created : null
}

/**
 * The top-level thread a session belongs to. Null when the chain cannot be
 * read to the top: an unreadable session or parent is not a thread anyone
 * may ask for.
 */
async function rootSession(
  ctx: { base: string; headers: Record<string, string> },
  session: string,
): Promise<SessionInfo> {
  let id = session
  for (let hop = 0; hop < ROOT_HOPS; hop++) {
    const info = (await fetchJson(
      ctx.base,
      ctx.headers,
      `/session/${id}`,
    )) as SessionInfo
    if (typeof info?.id !== "string" || info.id !== id) return null
    if (info.parentID === undefined || info.parentID === null) return info
    if (typeof info.parentID !== "string" || !SESSION_ID.test(info.parentID))
      return null
    id = info.parentID
  }
  return null
}

/** What the dashboard calls the asker: a member by its council and role,
 * anything else by its title. */
export function askerLabel(
  db: Db,
  userId: string,
  thread: string,
  title: string,
): string {
  const member = db.councilMemberBySession(userId, thread)
  const council = member ? db.councilById(member.councilId, userId) : null
  const name = redactSecrets(title.replace(WORKER_TITLE, "").trim())
  return (
    redactSecrets(
      council ? [council.name, member?.role].filter(Boolean).join(" · ") : name,
    ).slice(0, 120) || "Conversation"
  )
}

/** `POST /api/ask` (agent token): files one request for the calling thread. */
export async function askThread(
  db: Db,
  hub: EventHub,
  userId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  if (body.kind === "website-action") return websiteAction(db, userId, body)
  if (body.kind === "website")
    return websiteOperation(userId, body, () =>
      fileQuestion(db, hub, userId, body),
    )
  return fileQuestion(db, hub, userId, body)
}

async function fileQuestion(
  db: Db,
  hub: EventHub,
  userId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const entry =
    body.kind === "website"
      ? entryFor(userId, String(body.session), body.discovery)
      : undefined
  if (
    body.kind === "website" &&
    ["select", "request"].includes(String(body.mode)) &&
    !entry
  )
    return Response.json({ state: "blocked", waiting: false, reason: "stale" })
  const website =
    body.kind === "website"
      ? websiteRequest(entry?.origin ?? body.origin, entry?.path ?? body.path)
      : null
  if (body.kind === "website" && !website)
    return Response.json(
      {
        error:
          "Use a public HTTPS site and a plain login path such as /login, without a query or fragment.",
      },
      { status: 400 },
    )
  const session = body.session
  // The request body is the cron marker's JSON with the session beside it;
  // the parser ignores what it does not read and bounds everything it does.
  const site =
    body.kind === "sign-in"
      ? sites().find((s) => s.origin === body.origin)
      : undefined
  if (
    body.kind === "sign-in" &&
    (!site ||
      Object.keys(body).some((k) => !["session", "kind", "origin"].includes(k)))
  )
    return Response.json(
      { error: "This private report is unavailable. Stop without asking for credentials." },
      { status: 400 },
    )
  const spec =
    website?.spec ??
    (site
      ? signInSpec(site)
      : body.kind === "ui"
        ? uiQuestion(body)
        : body.kind === "help-mode"
          ? helpModeQuestion(body)
          : parseQuestion(`${ASK_MARKER}${JSON.stringify(body)}`))
  const ttlMs = spec?.signIn ? 15 * 60_000 : questionTtlMs(body.ttl)
  if (
    typeof session !== "string" ||
    !SESSION_ID.test(session) ||
    !spec ||
    ttlMs === null
  )
    return Response.json(
      {
        error:
          body.kind === "ui"
            ? "Invalid dialog. Check the title, fields, size and TTL with ob-ask --help. Never include secrets."
            : "Invalid request: a session, a title and a question are required, a ttl is 5 minutes to 7 days; never include secrets.",
        code: "invalid_question",
      },
      { status: 400 },
    )
  const ctx = await opencodeContext(db, userId)
  if (!ctx)
    return Response.json(
      {
        error: website
          ? "Desktop unavailable. Stop without asking for credentials."
          : "Desktop unavailable. Ask in chat and stop.",
        code: "desktop_unavailable",
      },
      { status: 503 },
    )
  const info = await rootSession(ctx, session)
  const thread = typeof info?.id === "string" ? info.id : ""
  const title = typeof info?.title === "string" ? info.title : ""
  // A cron run has its own way to ask (the marker its prompt teaches).
  if (
    !info ||
    /^cron-run:/.test(title) ||
    ((spec.signIn || spec.helpMode) &&
      (thread !== session ||
        WORKER_TITLE.test(title) ||
        Boolean(db.councilMemberBySession?.(userId, thread))))
  )
    return Response.json(
      {
        error: "Not a thread that can ask. Stop.",
        code: "thread_not_askable",
      },
      { status: 409 },
    )
  if (waitingForAnswer(db.threadQuestion(userId, thread)?.state))
    return Response.json(
      {
        error: "This thread already waits for an answer. End the turn.",
        code: "already_waiting",
      },
      { status: 409 },
    )
  const path = `/session/${thread}`
  const [messages, status] = await Promise.all([
    fetchJson(
      ctx.base,
      ctx.headers,
      `${path}/message?limit=${website ? TAIL_MESSAGES : 1}`,
    ),
    fetchSessionStatusMap(ctx.base, ctx.headers),
  ])
  const asking = Array.isArray(messages) ? (messages.at(-1) as Message) : null
  // The newest message during a tool call is the assistant step that
  // issued it: that step is what the request is keyed to.
  const step =
    asking?.info?.role === "assistant" &&
    typeof asking.info.id === "string" &&
    asking.info.id
      ? asking.info.id
      : null
  // Anything but an idle entry is a running turn (the queue gate's rule).
  const running = status?.[thread]
  if (!step || !running || running.type === "idle")
    return Response.json(
      {
        error: website
          ? "Sign-in requires an active turn. Stop."
          : "Not a thread running a turn. Ask in chat and stop.",
        code: "thread_not_askable",
      },
      { status: 409 },
    )
  const publish = (verified?: Verified) => {
    const createdAt = Date.now()
    if (waitingForAnswer(db.threadQuestion(userId, thread)?.state))
      return Response.json({ error: "Already waiting" }, { status: 409 })
    const display = spec.ui?.displayOnly
    // Views don't reserve the next prompt. Bound accumulating views per account.
    if (
      spec.ui &&
      db.questionInbox(userId, false).questions.filter((q) => q.spec.ui)
        .length >= 16
    )
      return Response.json(
        { error: "Too many pending dialogs" },
        { status: 429 },
      )
    const register =
      website && verified
        ? prepareWebsite(
            userId,
            verified.loginPath ?? website.loginPath,
            verified,
          )
        : undefined
    const row = db.createAgentQuestion({
      id: crypto.randomUUID(),
      userId,
      source: display ? "display" : THREAD_QUESTION,
      runId: `${userId}:${thread}`,
      messageId: step,
      label: askerLabel(db, userId, thread, title),
      threadId: thread,
      spec,
      createdAt,
      expiresAt: createdAt + ttlMs,
    })
    if (!row)
      return Response.json(
        {
          error: "Already requested in this step. End the turn.",
          code: "already_requested",
        },
        { status: 409 },
      )
    register?.(row)
    if (spec.signIn?.desktop)
      registerDesktopLogin(db, hub, row, () => loginTaskReady(db, row))
    if (site) registerSignIn(row, site)
    const coordinator = withCoordinators(db, userId, [row])[0]?.coordinator
    hub.emit(userId, {
      type: "questions.changed",
      // Views update the inbox without sending an answer-required alert.
      properties: display
        ? {}
        : {
            created: {
              id: row.id,
              title: row.spec.title,
              threadId: row.threadId,
              ...(coordinator ? { coordinator } : {}),
            },
          },
    })
    return Response.json(
      {
        waiting: !display,
        question: row.id,
        thread,
        next: display
          ? "View posted. Continue without waiting."
          : "End your turn now. The answer arrives as this thread's next prompt.",
      },
      { status: 201 },
    )
  }
  if (!website) return publish()
  const anchor = (tail: unknown) => {
    if (!Array.isArray(tail)) return
    const last = tail.at(-1)?.info
    const user = tail
      .slice()
      .reverse()
      .find(
        (m) => m?.info?.role === "user" && !isNonConversationalUserMessage(m),
      )?.info?.id
    if (
      last?.id === step &&
      last.role === "assistant" &&
      typeof user === "string" &&
      (!last.parentID || last.parentID === user)
    )
      return user
  }
  const turn = anchor(messages)
  if (!turn)
    return Response.json(
      { error: "Cannot verify the calling turn." },
      { status: 409 },
    )
  const live = async () => {
    const [tail, current, root] = await Promise.all([
      fetchJson(
        ctx.base,
        ctx.headers,
        `${path}/message?limit=${TAIL_MESSAGES}`,
      ),
      fetchSessionStatusMap(ctx.base, ctx.headers),
      rootSession(ctx, session),
    ])
    const owner = db.userById(userId)
    return (
      !!owner &&
      !owner.mustChangePassword &&
      !owner.disabled &&
      root?.id === thread &&
      !!current?.[thread] &&
      current[thread].type !== "idle" &&
      anchor(tail) === turn &&
      !waitingForAnswer(db.threadQuestion(userId, thread)?.state)
    )
  }
  return discoverWebsite(
    userId,
    thread,
    turn,
    { origin: website.spec.signIn!.origin, path: website.loginPath },
    body,
    (origin) => websiteOccupancy(userId, origin),
    live,
    publish,
    () => publish(),
  )
}

/**
 * The answer as the thread's next prompt, the way a prompt reaches that
 * kind of thread: a conversation through the dashboard path, a managed
 * thread exactly as a post (same system line, same model pick).
 */
async function sendAnswer(
  db: Db,
  user: User,
  ctx: { base: string; headers: Record<string, string>; password: string },
  threadId: string,
  text: string,
  permit?: () => boolean,
): Promise<boolean> {
  const info = (await fetchJson(
    ctx.base,
    ctx.headers,
    `/session/${encodeURIComponent(threadId)}`,
  )) as SessionInfo
  // A thread that cannot be read is not one to post into blind.
  if (typeof info?.id !== "string" || info.id !== threadId) return false
  if (
    permit &&
    (info.parentID || WORKER_TITLE.test(String(info.title)) || !permit())
  )
    return false
  if (WORKER_TITLE.test(typeof info.title === "string" ? info.title : ""))
    return postThreadPrompt(db, user.id, ctx.base, ctx.headers, threadId, text)
  const body = { parts: [{ type: "text", text }] }
  return permit
    ? sendDashboardPrompt(
        db,
        user,
        ctx.password,
        ctx.base,
        threadId,
        body,
        permit,
      )
    : sendDashboardPrompt(db, user, ctx.password, ctx.base, threadId, body)
}

/**
 * Whether the thread is exactly as the agent left it when it asked, read
 * from the newest messages alone. `unknown` means the tail cannot reach
 * back to the request, so nothing can be proven either way.
 */
function isNonConversationalUserMessage(message: Message): boolean {
  if (!message || message.info?.role !== "user") return false
  if ((message.info as { summary?: unknown }).summary === true) return true
  const parts = Array.isArray(message.parts) ? message.parts : []
  const textParts = parts.filter(
    (p) => p?.type === "text" && typeof p.text === "string" && !(p as { ignored?: unknown }).ignored,
  )
  if (textParts.length === 0) return false
  // Ignore pure compaction/synthetic user messages and passive cron-result drops.
  if (textParts.every((p) => (p as { synthetic?: unknown }).synthetic === true))
    return true
  const joined = textParts.map((p) => p.text ?? "").join("\n").trim()
  if (joined.startsWith("[cron-result:")) return true
  return false
}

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
    if (isNonConversationalUserMessage(message)) continue
    const created = createdOf(message)
    if (created === null || created >= askedAt) return "thread-moved-on"
  }
  return "ok"
}

// A profile change can close tabs. Check the original task before touching
// Chrome, independently of the delivery-time check after owner approval.
async function loginTaskReady(db: Db, q: AgentQuestion) {
  const ctx = await opencodeContext(db, q.userId)
  if (!ctx) return false
  const [root, status, tail] = await Promise.all([
    rootSession(ctx, q.threadId),
    fetchSessionStatusMap(ctx.base, ctx.headers),
    fetchJson(
      ctx.base,
      ctx.headers,
      `/session/${encodeURIComponent(q.threadId)}/message?limit=${TAIL_MESSAGES}`,
    ),
  ])
  const running = status?.[q.threadId]
  return (
    root?.id === q.threadId &&
    !!status &&
    (!running || running.type === "idle") &&
    resumeVerdict(tail, q.createdAt) === "ok" &&
    Array.isArray(tail) &&
    tail.some((m) => m?.info?.role === "assistant" && m.info.id === q.messageId)
  )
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
    if (db.transitionQuestion(q.id, from, ok ? "resumed" : "failed")) {
      hub.emit(userId, { type: "questions.changed" })
      if (!ok) {
        void flushThreadQueue(db, hub, userId, threadId).catch(() => {})
        void handleDelegationIdle(db, userId, threadId, hub).catch(() => {})
      }
    }
  }
  try {
    await withSessionSendLock(userId, threadId, async () => {
      const user = db.userById(userId)
      if (
        !user ||
        user.disabled ||
        (q.spec.signIn && !reserved && !canDeliverReport(db, q)) ||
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
      const permit = q.spec.signIn ? () => canDeliverReport(db, q) : undefined
      if (permit && !permit()) return settle(false)
      if (
        q.spec.signIn &&
        (Date.now() >= q.expiresAt ||
          !Array.isArray(tail) ||
          !tail.some(
            (m) => m?.info?.role === "assistant" && m.info.id === q.messageId,
          ))
      )
        return settle(false)
      if (!db.transitionQuestion(q.id, "answered", "sending")) return
      reserved = true
      const sent = await sendAnswer(
        db,
        user,
        ctx,
        threadId,
        threadContinuation(q),
        permit,
      )
      if (sent) settle(true)
    })
  } finally {
    resuming.delete(q.id)
  }
}

/** The drain: what the answer route could not deliver yet. */
export function resumeThreadAnswers(db: Db, hub: EventHub) {
  for (const q of db.undeliveredThreadAnswers())
    void resumeThread(db, hub, q).catch(() => {})
}

/**
 * For the dashboard: which conversation coordinates each request's thread.
 * A council member's request is shown in its coordinator's conversation too,
 * where the user already is. Read when the list is read, so a branch that
 * took the council over is the coordinator it names.
 */
export function withCoordinators<T extends { threadId: string }>(
  db: Db,
  userId: string,
  rows: T[],
): (T & { coordinator?: string })[] {
  return rows.map((row) => {
    if (
      typeof db.councilMemberBySession !== "function" ||
      !db.councilMemberBySession(userId, row.threadId)
    )
      return row
    const coordinator = delegationCreatorOf(db, userId, row.threadId)
    return coordinator ? { ...row, coordinator } : row
  })
}

/** A request left unanswered is raised again: first after this long. */
export const REMIND_AFTER_MS = 10 * 60_000
/** … then this often, for as long as it waits. */
export const REMIND_EVERY_MS = 60 * 60_000

// When each request was last raised. In memory on purpose: a restart may
// raise a request once more, never less often than it should.
const reminded = new Map<string, number>()

/**
 * Raises the requests the user has not answered yet, so an agent that waits
 * is not forgotten while the dashboard is open elsewhere. The request
 * itself is unchanged — this only says it is still owed.
 */
export function remindPendingQuestions(
  db: Db,
  hub: EventHub,
  now = Date.now(),
) {
  const live = new Map<string, number>()
  for (const q of db.pendingThreadQuestions()) {
    if (q.expiresAt <= now) continue
    if (q.spec.signIn?.chrome && !hasWebsiteBrowser(q.id)) {
      // Private browser state cannot survive a control restart.
      if (db.answerQuestion(q.id, q.userId, null))
        hub.emit(q.userId, { type: "questions.changed" })
      continue
    }
    const last = reminded.get(q.id)
    if (now - q.createdAt < REMIND_AFTER_MS) continue
    if (last !== undefined && now - last < REMIND_EVERY_MS) {
      live.set(q.id, last)
      continue
    }
    live.set(q.id, now)
    hub.emit(q.userId, {
      type: "question.reminder",
      properties: {
        id: q.id,
        title: q.spec.title,
        threadId: q.threadId,
        coordinator:
          withCoordinators(db, q.userId, [q])[0]?.coordinator ?? undefined,
      },
    })
  }
  reminded.clear()
  for (const [id, at] of live) reminded.set(id, at)
}
