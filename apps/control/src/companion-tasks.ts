import type { Db, User } from "@open-bot/db"
import type { Tour } from "../../../packages/plugin-kit/src/tours"
import {
  answerMarker,
  waitingForAnswer,
  waitingQuestion,
} from "./agent-questions"
import { createSession } from "./cron"
import { wakeableSessionRow } from "./delegations"
import { resolveDesktopDaemon } from "./desktop-daemon"
import { wakeDesktop } from "./desktop-wake"
import { isCompactionUserMessage } from "./effort"
import type { EventHub } from "./events"
import { stripSecrets } from "./improvements"
import { isInternalPrompt } from "./internal-prompt"
import { instanceLanguage } from "./language"
import {
  displayMessage,
  interceptMessage,
  middlewareEnabled,
  observeMessage,
} from "./message-middleware"
import { redactBrowserText } from "./nav/privacy"
import { sha256 } from "./passwords"
import { prepareDashboardPrompt } from "./prompt-send"
import { withSessionSendLock } from "./session-send-lock"
import { fetchSessionStatusMap, STARTING_GRACE_MS } from "./session-state"
import { TAIL_MESSAGES } from "./stale-wake"
import { fetchJson } from "./thread-queue"
import { handleTours } from "./tours"
import { redactSecrets } from "./watchdog-rules"

type Receipt = {
  taskId: string
  threadId: string
  status: "running" | "done" | "failed" | "cancelled" | "waiting" | "unknown"
  text?: string
  tourId?: string
  target?: string
}
type Task = Receipt & {
  prompt: string
  digest: string
  started: number
  selected: boolean
  tour?: boolean
  beforeTours?: string[]
}
type State = { sessions: string[]; tasks: Task[] }
type Owner = { db: Db; user: User; hub: EventHub }
type Desktop = { base: string; headers: Record<string, string> }
type Message = {
  info: {
    id: string
    sessionID?: string
    role: string
    parentID?: string
    summary?: boolean
    finish?: string
    error?: { name?: string }
  }
  parts?: {
    type: string
    text?: string
    ignored?: boolean
    synthetic?: boolean
  }[]
}

const session = /^ses_[a-zA-Z0-9_-]{1,100}$/
const maxActive = 6
const key = (id: string) => `companion_tasks:${id}`
const active = (t: Task) => ["running", "waiting", "unknown"].includes(t.status)
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } })
const error = (code: string, status = 400) =>
  json({ error: code, code }, status)

function read({ db, user }: Owner): State {
  try {
    const parsed = JSON.parse(db.getSetting(key(user.id)) ?? '{"sessions":[],"tasks":[]}')
    if (parsed && Array.isArray(parsed.sessions) && Array.isArray(parsed.tasks)) return parsed
  } catch { /* recover cleanly from corrupted setting */ }
  return { sessions: [], tasks: [] }
}

function save({ db, user }: Owner, state: State) {
  let finished = 0
  state.tasks = state.tasks.filter((t) => active(t) || ++finished <= 32)
  db.setSetting(key(user.id), JSON.stringify(state))
}

function receipt(t: Task, includeText = true): Receipt {
  const { taskId, threadId, status, text, tourId, target } = t
  return {
    taskId,
    threadId,
    status,
    text: includeText ? text : undefined,
    tourId,
    target,
  }
}

// Serialize admission and reconciliation, never the actual OpenCode runs.
// A poll, a retry and a cancellation must not overwrite each other's receipts.
const locks = new Map<string, Promise<void>>()
async function serialized<T>(id: string, work: () => Promise<T>) {
  const previous = locks.get(id)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  locks.set(id, gate)
  try {
    await previous
    return await work()
  } finally {
    release()
    if (locks.get(id) === gate) locks.delete(id)
  }
}

async function ordinary({ db, user }: Owner, desktop: Desktop, id: string) {
  if (
    !session.test(id) ||
    db.sandboxBySession(id) ||
    db.councilMemberBySession(user.id, id) ||
    db.cronJobs(user.id).some((job) => job.sessionId === id)
  )
    return false
  const row = (await fetchJson(
    desktop.base,
    desktop.headers,
    `/session/${id}`,
  )) as {
    id?: string
    title?: string
    parentID?: string
    time?: { archived?: number }
  } | null
  return row?.id === id && !row.time?.archived && wakeableSessionRow(row)
}

async function tail(d: Desktop, id: string): Promise<Message[] | null> {
  const rows = await fetchJson(
    d.base,
    d.headers,
    `/session/${id}/message?limit=${TAIL_MESSAGES}`,
  )
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (m) =>
        typeof m?.info?.id === "string" &&
        (!m.info.sessionID || m.info.sessionID === id) &&
        ["user", "assistant"].includes(m.info.role),
    )
  )
    return null
  return rows.slice(-TAIL_MESSAGES)
}

function textOf(m: Message) {
  if (!Array.isArray(m.parts)) return ""
  return m.parts
    .filter(
      (p) =>
        p?.type === "text" &&
        !p.synthetic &&
        !p.ignored &&
        typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n")
    .trim()
}

async function visible({ db, user }: Owner, id: string, m: Message) {
  if (m.info.summary === true || m.info.error) return ""
  let text = textOf(m)
  if (
    !text ||
    isInternalPrompt(text) ||
    /^\[(?:ob-answer:|secret request\]|teammate|council:|cron:)/i.test(text)
  )
    return ""
  if (m.info.role === "assistant" && middlewareEnabled(db, user.id)) {
    const change = await displayMessage(db, user.id, id, m.info.id, text)
    if (change) text = change.text ?? ""
  }
  // Redact before clipping: a truncated credential may no longer match.
  text = text
    .replace(
      /<openviking-context\b[^>]*>[\s\S]*?(?:<\/openviking-context>|$)/gi,
      "",
    )
    .replace(/```plugin-card\b[\s\S]*?(?:```|$)/gi, "")
    .replace(/\b(?:obr|obm)_[\w-]+/g, "[redacted]")
    .replace(
      /\b(?:[\w-]*(?:password|secret|token|api[_-]?key)|authorization|cookie)["']?\s*[:=]\s*[^\n]+/gi,
      "[redacted]",
    )
  return stripSecrets(redactSecrets(redactBrowserText(text))).trim()
}

async function context(owner: Owner, d: Desktop, id: string, summary: boolean) {
  if (!(await ordinary(owner, d, id))) return error("thread_not_found", 404)
  const rows = await tail(d, id)
  if (!rows) return error("thread_unavailable", 502)
  const lines: string[] = []
  for (const row of rows.reverse()) {
    const text = await visible(owner, id, row)
    if (text)
      lines.unshift(
        `${row.info.role}: ${text.replace(/\s+/g, " ").slice(0, summary ? 160 : 450)}`,
      )
    if (lines.length === (summary ? 4 : 6)) break
  }
  return json({ threadId: id, text: lines.join("\n") })
}

const tourInstructions = `The user wants guidance only. Use the tour skill and ob-tour targets, describe and draft.
Choose a fresh personal slug, run ob-tour validate FILE then ob-tour create FILE. Do not perform the task or include thread IDs.
End with the exact marker from ob-tour offer using the actual returned ID, or ob-tour highlight TARGET for a single control. Never invent a marker.`

function personalIds({ db, user }: Owner) {
  try {
    const tours: Tour[] = JSON.parse(
      db.getSetting(`tour_custom:${user.id}`) ?? "[]",
    )
    return Array.isArray(tours) ? tours.map((t) => t.id) : []
  } catch {
    return []
  }
}

async function tourResult({ db, user }: Owner, task: Task, text: string) {
  const match =
    /(?:^|\n)\[\[ob-tour:([\w.-]+)(?::(highlight|continue))?\]\]$/.exec(text)
  if (!match) return false
  const url = new URL("http://control/api/tours")
  const res = await handleTours(new Request(url), url, db, user, true)
  const { tours, targets } = (await res.json()) as {
    tours: Tour[]
    targets: { id: string }[]
  }
  const id = match[1]
  if (match[2] === "highlight" && id.startsWith("target.")) {
    const target = id.slice(7)
    if (targets.some((t) => t.id === target)) task.target = target
  } else if (
    id.startsWith("personal.") &&
    !task.beforeTours?.includes(id) &&
    tours.some(
      (t) =>
        t.id === id &&
        t.group === "personal" &&
        t.steps.every((s) => !s.thread),
    )
  ) {
    task.tourId = id
  }
  return !!(task.tourId || task.target)
}

// Walk only this prompt's answers. A dashboard reply to an ob-ask card is a
// new user message: follow it only when the question belongs to our step.
function turn({ db, user }: Owner, task: Task, rows: Message[]) {
  let parent = task.prompt
  let reply: Message | undefined
  let seen = false
  let moved = false
  const steps = new Set<string>()
  for (const [i, m] of rows.entries()) {
    const info = m.info
    if (info.role === "assistant") {
      if (info.parentID !== parent) {
        if (seen) {
          moved = true
          break
        }
        continue
      }
      seen = true
      steps.add(info.id)
      if (info.summary !== true) reply = m
    } else if (info.id === parent) seen = true
    else if (seen) {
      const marker = /^\[ob-answer:([\w-]+)\]/.exec(textOf(m))
      const q = marker && db.userQuestion(marker[1], user.id)
      if (
        !isCompactionUserMessage(rows, i) &&
        !(
          q &&
          q.threadId === task.threadId &&
          q.state === "resumed" &&
          steps.has(q.messageId) &&
          marker?.[0] === answerMarker(q)
        )
      ) {
        moved = true
        break
      }
      task.prompt = parent = info.id
      reply = undefined
    }
  }
  const q = db.threadQuestion(user.id, task.threadId)
  return {
    seen,
    moved,
    reply,
    question: q && steps.has(q.messageId) ? q : null,
  }
}

async function inspect(
  owner: Owner,
  d: Desktop,
  t: Task,
  busy: boolean,
  cancel: boolean,
): Promise<Task["status"]> {
  const { db, user } = owner
  const id = t.threadId
  if (!(await ordinary(owner, d, id))) return "unknown"
  const rows = await tail(d, id)
  if (!rows) return "unknown"
  const { seen, moved, reply, question } = turn(owner, t, rows)
  if (question && waitingForAnswer(question.state)) return "waiting"
  if (question && ["failed", "expired", "rejected"].includes(question.state))
    return "failed"
  const starting = Date.now() - t.started < STARTING_GRACE_MS
  if (!seen) return starting && t.status === "running" ? "running" : "unknown"
  const info = reply?.info
  if (busy && !moved) {
    // Abort is session-wide. Require live activity AND the exact newest turn;
    // never abort a subsequent dashboard message or an outstanding question.
    if (
      cancel &&
      !info?.error &&
      info?.finish !== "stop" &&
      !waitingQuestion(db, user.id, id)
    ) {
      const res = await fetch(`${d.base}/session/${id}/abort`, {
        method: "POST",
        headers: d.headers,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null)
      if (!res?.ok || (await res.json().catch(() => null)) === false)
        return "unknown"
      return "cancelled"
    }
    return "running"
  }
  if (info?.error)
    return info.error.name === "MessageAbortedError" ? "cancelled" : "failed"
  if (!reply || !info?.finish) return !moved && starting ? "running" : "unknown"
  if (info.finish !== "stop") return "failed"
  const text = await visible(owner, id, reply)
  if (t.beforeTours && !(await tourResult(owner, t, text))) return "failed"
  t.text = text
    .replace(/\[\[ob-tour:[^\]]+\]\]/g, "")
    .trim()
    .slice(0, 3000)
  return "done"
}

function notify({ db, user, hub }: Owner, t: Task) {
  const fr = instanceLanguage(db) === "fr"
  hub.emit(user.id, {
    type: "plugin.notice",
    properties: {
      name: fr ? "Compagnon" : "Companion",
      tag: t.taskId,
      sessionId: t.threadId,
      title:
        t.status === "done"
          ? fr
            ? "Réponse disponible"
            : "Reply ready"
          : t.status === "waiting"
            ? fr
              ? "Réponse requise"
              : "Waiting for you"
            : t.status === "cancelled"
              ? fr
                ? "Tâche annulée"
                : "Task cancelled"
              : fr
                ? "Échec de la tâche"
                : "Task failed",
      ...receipt(t, false),
    },
  })
}

async function refresh(
  owner: Owner,
  state: State,
  d: Desktop,
  cancel?: string,
) {
  const map = await fetchSessionStatusMap(d.base, d.headers)
  if (!map) return null
  const busy = (id: string) => !!map[id] && map[id].type !== "idle"
  const changes: Task[] = []
  await Promise.all(
    state.tasks.filter(active).map(async (t) => {
      const prev = t.status
      t.status = await inspect(
        owner,
        d,
        t,
        busy(t.threadId),
        t.taskId === cancel,
      )
      if (prev !== t.status && (t.status === "waiting" || !active(t)))
        changes.push(t)
      if (!active(t)) delete t.beforeTours
    }),
  )
  if (owner.db.getSetting(key(owner.user.id))) {
    save(owner, state)
    for (const t of changes) notify(owner, t)
  }
  return busy
}

// One passive watcher per account, independent of the HTTP/voice connection.
// agent_list/status also reconcile persisted turns after a control restart.
const watching = new Set<string>()
function watch(owner: Owner, state: State) {
  const { db, user } = owner
  if (watching.has(user.id) || !state.tasks.some(active)) return
  watching.add(user.id)
  const delay = state.tasks.some(
    (t) => t.status === "running" || t.status === "unknown",
  )
    ? 3000
    : 30_000
  setTimeout(() => {
    void serialized(user.id, async () => {
      watching.delete(user.id)
      const current = read(owner)
      if (
        !current.tasks.some(active) ||
        db.userById(user.id)?.disabled !== false
      )
        return
      const desktop = await resolveDesktopDaemon(db, user)
      if (desktop.ready) await refresh(owner, current, desktop)
      if (
        current.tasks.some(
          (t) => active(t) && Date.now() - t.started < 24 * 3600_000,
        )
      )
        watch(owner, current)
    }).catch(() => {})
  }, delay).unref()
}

async function dispatch(
  owner: Owner,
  state: State,
  d: Desktop,
  threadId: string,
  message: string,
  digest: string,
  selected: boolean,
  tour: boolean,
) {
  const { db, user } = owner
  const held = () => waitingQuestion(db, user.id, threadId)
  if (held()) return error("question_pending", 409)
  const middleware = middlewareEnabled(db, user.id)
  if (middleware) {
    const review = await interceptMessage(db, user.id, threadId, message, [
      "message.beforeSend",
      "message.beforeDispatch",
    ])
    if (review.response)
      return error("message_review_required", review.response.status)
    message = review.text
  }
  return withSessionSendLock(user.id, threadId, async () => {
    const map = await fetchSessionStatusMap(d.base, d.headers)
    if (!map) return error("status_unavailable", 503)
    if (held()) return error("question_pending", 409)
    if (
      (map[threadId] && map[threadId].type !== "idle") ||
      db.threadQueueHeadId(user.id, threadId) !== null
    )
      return error("thread_busy", 409)
    const desktop = db.desktop(user.id)!
    const body = await prepareDashboardPrompt(
      db,
      user,
      desktop.opencodePassword,
      d.base,
      d.headers,
      threadId,
      {
        parts: [{ type: "text", text: message }],
        ...(tour && { system: tourInstructions }),
      },
    )
    // Match OpenCode's ascending message IDs (low six bytes of ms << 12).
    const started = Date.now()
    const stamp = BigInt.asUintN(48, BigInt(started) << 12n)
      .toString(16)
      .padStart(12, "0")
    const prompt = `msg_${stamp}${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`
    const task: Task = {
      taskId: crypto.randomUUID(),
      threadId,
      status: "unknown",
      prompt,
      selected,
      digest,
      started,
      ...(tour && { tour: true, beforeTours: personalIds(owner) }),
    }
    // Persist before the only write. A lost acknowledgement is never replayed.
    state.tasks.unshift(task)
    save(owner, state)
    db.touchDesktop(user.id)
    const res = await fetch(`${d.base}/session/${threadId}/prompt_async`, {
      method: "POST",
      headers: d.headers,
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ ...body, messageID: prompt }),
    }).catch(() => null)
    if (middleware)
      void observeMessage(
        db,
        user.id,
        threadId,
        res?.ok ? "message.afterSend" : "message.error",
        message,
      )
    task.status = res?.ok
      ? "running"
      : res && res.status < 500
        ? "failed"
        : "unknown"
    if (db.getSetting(key(user.id))) {
      save(owner, state)
      if (!active(task)) notify(owner, task)
      watch(owner, state)
    }
    return json(receipt(task))
  })
}

const fields = {
  agent_ask: ["message"],
  agent_follow_up: ["taskId", "message"],
  agent_status: ["taskId"],
  agent_result: ["taskId"],
  agent_cancel: ["taskId"],
  agent_list: [],
  thread_context: [],
  thread_summary: [],
  thread_message: ["message"],
  tour_create: ["message"],
}

export async function companionTasks(
  req: Request,
  db: Db,
  userId: string,
  hub: EventHub,
): Promise<Response> {
  if (req.method !== "POST") return error("post_required", 405)
  const body = await req.json().catch(() => null)
  if (
    !body ||
    typeof body.name !== "string" ||
    !Object.hasOwn(fields, body.name) ||
    Object.keys(body).some((k) => !["name", "args", "threadId"].includes(k))
  )
    return error("invalid_request")
  const { name, args, threadId } = body
  const required: string[] = fields[name as keyof typeof fields]
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(args).length !== required.length ||
    required.some((k) => typeof args[k] !== "string" || !args[k].trim()) ||
    args.message?.length > 8000 ||
    args.taskId?.length > 100 ||
    (threadId !== undefined &&
      (typeof threadId !== "string" || !session.test(threadId))) ||
    (name.startsWith("thread_") && !threadId)
  )
    return error("invalid_arguments")

  return serialized(userId, async () => {
    const user = db.userById(userId)
    if (!user || user.disabled || user.mustChangePassword)
      return error("unauthorized", 403)
    const owner = { db, user, hub }
    const state = read(owner)
    const ref = state.tasks.find((t) => t.taskId === args.taskId)
    if (args.taskId && !ref) return error("task_not_found", 404)
    const message: string | undefined = args.message?.trim()
    const selected = name === "thread_message" || !!ref?.selected
    if (name === "agent_follow_up" && selected && ref?.threadId !== threadId)
      return error("select_thread", 409)
    const digest = sha256(
      JSON.stringify([name, args.taskId, selected && threadId, message]),
    )
    const duplicate =
      message &&
      state.tasks.find(
        (t) =>
          t.digest === digest && (active(t) || Date.now() - t.started < 30_000),
      )
    if (duplicate) {
      watch(owner, state)
      return json(receipt(duplicate))
    }
    if (!message && ref && !active(ref)) return json(receipt(ref))
    if (name === "agent_list" && !state.tasks.some(active))
      return json({ tasks: state.tasks.map((t) => receipt(t, false)) })
    let d = await resolveDesktopDaemon(db, user)
    if (!d.ready && message && (await wakeDesktop(db, userId)))
      d = await resolveDesktopDaemon(db, user)
    if (name === "thread_context" || name === "thread_summary")
      return d.ready
        ? context(owner, d, threadId, name === "thread_summary")
        : error("desktop_unavailable", 503)
    const busy =
      d.ready &&
      (await refresh(
        owner,
        state,
        d,
        name === "agent_cancel" ? args.taskId : undefined,
      ))
    watch(owner, state)
    if (!message) {
      const view = (t: Task) =>
        receipt(
          !busy && active(t) ? { ...t, status: "unknown" } : t,
          name !== "agent_list",
        )
      return json(ref ? view(ref) : { tasks: state.tasks.map(view) })
    }
    if (!d.ready || !busy) return error("desktop_unavailable", 503)
    const pending = state.tasks.filter(active)
    if (pending.length >= maxActive) return error("too_many_tasks", 429)
    const occupied = (id: string) =>
      busy(id) ||
      pending.some((t) => t.threadId === id) ||
      db.threadQueueHeadId(userId, id) !== null
    let id = ref?.threadId ?? (selected ? threadId : undefined)
    if (id) {
      if (!(await ordinary(owner, d, id))) return error("thread_not_found", 404)
      if (waitingQuestion(db, userId, id)) return error("question_pending", 409)
      if (occupied(id)) return error("thread_busy", 409)
    } else {
      for (const candidate of state.sessions) {
        if (
          !occupied(candidate) &&
          !waitingQuestion(db, userId, candidate) &&
          (await ordinary(owner, d, candidate))
        ) {
          id = candidate
          break
        }
      }
      if (!id) {
        const title = instanceLanguage(db) === "fr" ? "Compagnon" : "Companion"
        id = await createSession(d.base, d.headers, title)
        if (!session.test(id)) return error("session_unavailable", 502)
        state.sessions = [...state.sessions.slice(1 - maxActive), id]
        save(owner, state)
        hub.emit(userId, { type: "threads.changed" })
      }
    }
    return dispatch(
      owner,
      state,
      d,
      id,
      message,
      digest,
      selected,
      name === "tour_create" || !!ref?.tour,
    )
  }).catch(() => error("companion_unavailable", 502))
}
