import { canResumeWebsite, logoutWebsites } from "./website-login"
import type { AgentQuestion, Db } from "@open-bot/db"
import type { EventHub } from "./events"
import {
  authenticate,
  type Challenge,
  type Outcome,
  type Site,
  type Submission,
  sites,
} from "./sign-in-site"

type Flow = {
  site: Site
  state: "ready" | "checking" | Outcome["state"]
  revision: string
  controller: AbortController
  challenge?: Challenge
  browser?: string
  expiresAt: number
}
// On restart the durable question remains cancellable, but can no longer
// dispatch. No re-creation from a question, including after a lost POST.
const flows = new Map<string, Flow>()
const attempts = new Map<string, number[]>()
const active = new Set<string>()

function authorized(db: Db, owner: string, browser: string) {
  const session = db.sessionByHash(browser)
  if (!session || session.expiresAt <= Date.now() || session.userId !== owner)
    return false
  const user = db.userById(owner)
  return !!user && !user.disabled && !user.mustChangePassword
}

function configured(flow: Flow) {
  return sites().some(
    (site) => JSON.stringify(site) === JSON.stringify(flow.site),
  )
}

// Keep only the isolated session while the owner is confirming with the
// provider. No HTTP request, password, or submitted form in this timer.
function watchApproval(
  db: Db,
  hub: EventHub,
  q: AgentQuestion,
  flow: Flow,
  session: Extract<Outcome, { state: "approval" }>["session"],
  resume: (q: AgentQuestion) => void,
) {
  const { id, userId } = q
  const allowed = () =>
    flows.get(id) === flow &&
    flow.state === "approval" &&
    Date.now() < flow.expiresAt &&
    !!flow.browser &&
    authorized(db, userId, flow.browser) &&
    configured(flow) &&
    db.userQuestion(id, userId)?.state === "pending"
  const changed = () => hub.emit(userId, { type: "questions.changed" })
  const check = async () => {
    if (!allowed()) {
      release(id)
      return
    }
    const signal = AbortSignal.any([
      flow.controller.signal,
      AbortSignal.timeout(25000),
    ])
    const result = await authenticate(
      flow.site,
      { approval: session },
      signal,
      allowed,
    ).catch((): Outcome => ({ state: "unknown" }))
    if (!allowed()) {
      release(id)
      return
    }
    if (!signal.aborted && result.state === "approval") return schedule()
    if (!signal.aborted && result.state === "verified") {
      flow.state = "verified"
      const resolved = db.answerQuestion(id, userId, result.report)
      if (resolved) resume(resolved)
    } else {
      flow.state =
        result.state === "denied" || result.state === "locked"
          ? result.state
          : "unknown"
    }
    changed()
  }
  function schedule() {
    const timer = setTimeout(() => {
      flow.controller.signal.removeEventListener("abort", stop)
      void check().catch(() => release(id))
    }, 5000).unref()
    const stop = () => clearTimeout(timer)
    flow.controller.signal.addEventListener("abort", stop, { once: true })
  }
  schedule()
}

function release(id: string) {
  flows.get(id)?.controller.abort()
  flows.delete(id)
}

// The provider session is gone. Only a live consent binding can authorize
// a queued report. Losing it (including a restart) must fail closed.
export function canDeliverReport(db: Db, q: AgentQuestion) {
  if (q.spec.signIn?.chrome) return canResumeWebsite(db, q)
  const flow = flows.get(q.id)
  if (
    flow?.state !== "verified" ||
    !flow.browser ||
    Date.now() >= flow.expiresAt ||
    !configured(flow) ||
    !authorized(db, q.userId, flow.browser)
  )
    return false
  const row = db.userQuestion(q.id, q.userId)
  return (
    row?.threadId === q.threadId &&
    row.messageId === q.messageId &&
    row.answer === q.answer &&
    (row.state === "answered" || row.state === "sending")
  )
}

export function closeBrowserSignIns(browser: string) {
  logoutWebsites(browser)
  for (const [id, flow] of flows) if (flow.browser === browser) release(id)
}

export function registerSignIn(q: AgentQuestion, site: Site) {
  flows.set(q.id, {
    site,
    state: "ready",
    expiresAt: q.expiresAt,
    revision: crypto.randomUUID(),
    controller: new AbortController(),
  })
  setTimeout(() => release(q.id), Math.max(0, q.expiresAt - Date.now())).unref()
}

const reply = (
  state: string,
  status = 200,
  revision?: string,
  expiresAt?: number,
  channel?: "app" | "email",
) =>
  Response.json(
    { state, revision, expiresAt, channel },
    { status, headers: { "cache-control": "no-store" } },
  )

export async function handleSignIn(
  req: Request,
  db: Db,
  hub: EventHub,
  id: string,
  owner: string,
  browser: string,
  resume: (q: AgentQuestion) => void,
) {
  const dashboard = process.env.OPEN_BOT_PUBLIC_URL
  if (
    !dashboard?.startsWith("https://") ||
    req.headers.get("origin") !== dashboard ||
    req.headers.get("sec-fetch-site") !== "same-origin" ||
    req.headers.get("x-open-bot-sign-in") !== "1" ||
    req.headers.has("authorization") ||
    !authorized(db, owner, browser)
  )
    return reply("forbidden", 403)
  const length = Number(req.headers.get("content-length"))
  if (!length || length > 8192 || req.headers.has("content-encoding"))
    return reply("invalid", 400)
  const body = (await req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null
  if (!body || typeof body !== "object" || Array.isArray(body))
    return reply("invalid", 400)
  const q = db.userQuestion(id, owner)
  if (!q?.spec.signIn || q.spec.signIn.chrome || q.source !== "thread")
    return reply("gone", 404)
  const pending = () =>
    authorized(db, owner, browser) &&
    Date.now() < q.expiresAt &&
    db.userQuestion(id, owner)?.state === "pending"
  if (!pending()) return reply("gone", 409)
  const flow = flows.get(id)
  const changed = () => hub.emit(owner, { type: "questions.changed" })
  if (body.action === "cancel") {
    release(id)
    if (!db.answerQuestion(id, owner, null)) return reply("gone", 409)
    changed()
    return reply("cancelled")
  }
  if (!flow || flow.expiresAt <= Date.now() || !configured(flow))
    return reply("interrupted")
  if (flow.browser && flow.browser !== browser) return reply("otherDevice")
  const status = () =>
    reply(
      flow.state,
      200,
      flow.revision,
      flow.expiresAt,
      flow.state === "approval" ? flow.site.approval?.channel : undefined,
    )
  if (body.action === "status") return status()
  if (
    body.revision !== flow.revision ||
    body.action !== "verify" ||
    !["ready", "rejected", "code", "invalidCode"].includes(flow.state)
  )
    return reply("stale", 409)
  const { username, password, code } = body
  let input: Submission
  if (flow.challenge) {
    if (
      typeof code !== "string" ||
      !/^[a-zA-Z0-9-]{4,16}$/.test(code) ||
      Object.keys(body).length !== 3
    )
      return reply("invalid", 400)
    input = { code, challenge: flow.challenge }
  } else {
    if (
      typeof username !== "string" ||
      !username.trim() ||
      username.length > 254 ||
      typeof password !== "string" ||
      !password ||
      password.length > 1024 ||
      Object.keys(body).length !== 4
    )
      return reply("invalid", 400)
    input = { username: username.trim(), password }
  }
  const scope = `${owner}:${flow.site.origin}`
  if (active.has(scope)) return reply("busy", 409)
  const now = Date.now()
  const recent = (attempts.get(scope) ?? []).filter((at) => at > now - 900_000)
  if (recent.length >= 5) return reply("limited", 429)
  recent.push(now)
  attempts.set(scope, recent)
  setTimeout(() => {
    if (attempts.get(scope) === recent) attempts.delete(scope)
  }, 900_000).unref()
  active.add(scope)
  flow.revision = crypto.randomUUID()
  flow.state = "checking"
  flow.browser = browser
  flow.challenge = undefined
  const signal = AbortSignal.any([
    flow.controller.signal,
    AbortSignal.timeout(35_000),
  ])
  try {
    const allowed = () =>
      flows.get(id) === flow &&
      Date.now() < flow.expiresAt &&
      pending() &&
      configured(flow)
    const result = await authenticate(flow.site, input, signal, allowed).catch(
      (): Outcome => ({ state: "unknown" }),
    )
    if (!allowed()) {
      release(id)
      return pending() ? reply("interrupted") : reply("gone", 409)
    }
    flow.revision = crypto.randomUUID()
    if (signal.aborted) flow.state = "unknown"
    else if (result.state === "verified") {
      flow.state = "verified"
      const resolved = db.answerQuestion(id, owner, result.report)
      if (!resolved) return reply("gone", 409)
      changed()
      resume(resolved)
      return reply("verified")
    } else {
      flow.state = result.state
      if ("challenge" in result || result.state === "approval") {
        if (!("challenge" in input)) {
          flow.expiresAt = Math.min(q.expiresAt, Date.now() + 300_000)
          setTimeout(() => release(id), flow.expiresAt - Date.now()).unref()
        }
        if (result.state === "approval")
          watchApproval(db, hub, q, flow, result.session, resume)
        else flow.challenge = result.challenge
      }
    }
    changed()
    return status()
  } finally {
    active.delete(scope)
  }
}
