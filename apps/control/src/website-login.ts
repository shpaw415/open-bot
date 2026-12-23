import type { AgentQuestion, Db, QuestionSpec } from "@open-bot/db"
import type { EventHub } from "./events"
import { protectedVault } from "./protected-vault"
import {
  startWebsiteBrowser,
  type WebsiteBrowser,
  type WebsiteView,
} from "./website-browser"

type Login = {
  owner: string
  thread: string
  origin: string
  loginPath: string
  expires: number
  browser?: string
  chrome?: WebsiteBrowser
  revision: string
  saved: string | null
  busy?: boolean
  credentials?: { username: string; password: string }
  submitted?: boolean
  review?: boolean
  shared?: boolean
  image?: string
}

const logins = new Map<string, Login>()
const attempts = new Map<string, number[]>()
const reply = (
  state: string,
  status = 200,
  data: Record<string, unknown> = {},
) =>
  Response.json(
    { state, ...data },
    { status, headers: { "cache-control": "no-store" } },
  )
function close(id: string) {
  const row = logins.get(id)
  logins.delete(id)
  row?.chrome?.close()
}
export function logoutWebsites(browser: string) {
  for (const [id, row] of logins) if (row.browser === browser) close(id)
}

function validOrigin(origin: unknown): origin is string {
  if (
    typeof origin !== "string" ||
    origin.length > 160 ||
    !/^https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(origin) ||
    origin.includes("xn--") ||
    URL.parse(origin)?.origin !== origin
  )
    return false
  return true
}

export function websiteRequest(origin: unknown, loginPath: unknown = "/") {
  // Show exactly what Chrome will open. Dot segments would be normalized away.
  if (
    !validOrigin(origin) ||
    !path(loginPath) ||
    loginPath.split("/").some((part) => part === "." || part === "..")
  )
    return null
  const report = "Connexion Chrome privée"
  const spec: QuestionSpec = {
    kind: "information",
    title: report,
    question: report,
    context: origin,
    options: [],
    recommended: null,
    signIn: { chrome: true, origin, report },
  }
  return { spec, loginPath }
}
export function registerWebsite(q: AgentQuestion, loginPath: string) {
  const origin = q.spec.signIn?.origin
  if (!origin) return
  logins.set(q.id, {
    owner: q.userId,
    thread: q.threadId,
    origin,
    loginPath,
    expires: q.expiresAt,
    revision: crypto.randomUUID(),
    saved: protectedVault.website(q.userId, origin)?.revision ?? null,
  })
  setTimeout(() => close(q.id), Math.max(0, q.expiresAt - Date.now())).unref()
}

function authorized(db: Db, owner: string, browser: string) {
  const user = db.userById(owner)
  const session = db.sessionByHash(browser)
  return (
    !!user &&
    !user.disabled &&
    !user.mustChangePassword &&
    session?.userId === owner &&
    session.expiresAt > Date.now()
  )
}

function valid(db: Db, id: string, row: Login) {
  const q = db.userQuestion(id, row.owner)
  return (
    logins.get(id) === row &&
    row.expires > Date.now() &&
    !!row.browser &&
    authorized(db, row.owner, row.browser) &&
    q?.threadId === row.thread &&
    q.spec.signIn?.chrome === true &&
    q.spec.signIn.origin === row.origin &&
    (protectedVault.website(row.owner, row.origin)?.revision ?? null) ===
      row.saved
  )
}
export function canResumeWebsite(db: Db, q: AgentQuestion) {
  const row = logins.get(q.id)
  return (
    !!row?.shared &&
    row.owner === q.userId &&
    valid(db, q.id, row) &&
    ["answered", "sending"].includes(
      db.userQuestion(q.id, q.userId)?.state ?? "",
    )
  )
}

function path(value: unknown): value is string {
  return (
    typeof value === "string" && /^\/(?!\/)[a-zA-Z0-9_./~-]{0,512}$/.test(value)
  )
}
function point(x: unknown, y: unknown) {
  return (
    Number.isInteger(x) &&
    Number(x) >= 0 &&
    Number(x) < 960 &&
    Number.isInteger(y) &&
    Number(y) >= 0 &&
    Number(y) < 720
  )
}
function limited(scope: string) {
  const now = Date.now()
  const recent = (attempts.get(scope) ?? []).filter((t) => now - t < 900000)
  if (recent.length >= 5) return true
  recent.push(now)
  attempts.set(scope, recent)
  setTimeout(() => {
    if (attempts.get(scope) === recent) attempts.delete(scope)
  }, 900000).unref()
  return false
}

export async function websiteOwner(
  req: Request,
  db: Db,
  hub: EventHub,
  id: string,
  owner: string,
  browser: string,
  dashboard: string,
  resume: (q: AgentQuestion) => void,
) {
  if (
    !authorized(db, owner, browser) ||
    req.headers.get("origin") !== dashboard ||
    !/^https:\/\/|^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(
      dashboard,
    ) ||
    req.headers.get("sec-fetch-site") !== "same-origin" ||
    req.headers.get("x-open-bot-sign-in") !== "1" ||
    req.headers.has("authorization")
  )
    return reply("forbidden", 403)
  const length = Number(req.headers.get("content-length"))
  if (!length || length > 8192 || req.headers.has("content-encoding"))
    return reply("invalid", 400)
  const input = await req.json().catch(() => null)
  if (
    !input ||
    typeof input.action !== "string" ||
    !authorized(db, owner, browser)
  )
    return reply("invalid", 400)
  const { action, revision } = input
  if (!id) {
    if (action === "list")
      return reply("ok", 200, {
        sites: protectedVault.websites(owner),
        sessions: [...logins].flatMap(([id, r]) =>
          r.owner === owner && r.shared
            ? [{ id, origin: r.origin, expires: r.expires }]
            : [],
        ),
      })
    if (
      action === "stop" &&
      logins.get(input.id)?.owner === owner &&
      logins.get(input.id)?.shared
    ) {
      close(input.id)
      return reply("stopped")
    }
    if (
      action === "delete" &&
      validOrigin(input.origin) &&
      typeof revision === "string" &&
      protectedVault.updateWebsite(owner, input.origin, revision, null)
    ) {
      for (const [key, r] of logins)
        if (r.owner === owner && r.origin === input.origin) close(key)
      return reply("deleted")
    }
    return reply("stale", 409)
  }
  const q = db.userQuestion(id, owner)
  if (
    !q?.spec.signIn?.chrome ||
    q.state !== "pending" ||
    q.expiresAt <= Date.now()
  )
    return reply("gone", 409)
  const changed = () => hub.emit(owner, { type: "questions.changed" })
  if (action === "cancel") {
    close(id)
    db.answerQuestion(id, owner, null)
    changed()
    return reply("cancelled")
  }
  const row = logins.get(id)
  if (!row || row.owner !== owner || row.origin === dashboard)
    return reply("interrupted", 409)
  if (row.browser && row.browser !== browser) return reply("otherDevice", 409)
  const current = protectedVault.website(owner, row.origin)
  if ((current?.revision ?? null) !== row.saved)
    return reply("interrupted", 409)
  const status = (error?: string) =>
    reply(
      row.busy
        ? "busy"
        : row.review
          ? "review"
          : row.chrome
            ? "private"
            : "ready",
      200,
      {
        revision: row.revision,
        loginPath: row.loginPath,
        saved: !!current,
        canSave: !!row.credentials,
        submitted: row.submitted,
        image: row.image,
        error,
      },
    )
  if (action === "status") return status()
  if (row.busy || row.revision !== revision) return reply("stale", 409)
  if (action === "open") {
    if (row.chrome) return status("invalid")
    const active = [...logins.values()].filter(
      (r) => r.owner === owner && r.chrome,
    )
    if (active.length >= 2 || active.some((r) => r.origin === row.origin))
      return status("busy")
    row.browser = browser
    row.chrome = startWebsiteBrowser()
  } else if (!row.chrome || !valid(db, id, row))
    return reply("interrupted", 409)
  const pending = () =>
    valid(db, id, row) && db.userQuestion(id, owner)?.state === "pending"
  if (action === "share" && row.review && row.submitted && pending()) {
    if (input.save === true && row.credentials) {
      if (
        !protectedVault.updateWebsite(
          owner,
          row.origin,
          row.saved,
          row.credentials,
        )
      )
        return reply("stale", 409)
      row.saved = protectedVault.website(owner, row.origin)?.revision ?? null
    }
    row.credentials = undefined
    row.image = undefined
    row.shared = true
    const resolved = db.answerQuestion(id, owner, "Chrome")
    if (!resolved) {
      close(id)
      return reply("gone", 409)
    }
    changed()
    resume(resolved)
    return reply("shared")
  }
  if (action === "correct") {
    row.chrome.close()
    row.chrome = undefined
    row.image = undefined
    row.submitted = false
    row.credentials = undefined
    row.review = false
    row.revision = crypto.randomUUID()
    return status()
  }
  const cmd: Record<string, unknown> = { action }
  if (action === "open") {
    cmd.origin = row.origin
    cmd.path = row.loginPath
  } else if (action === "login" || action === "username") {
    if (row.submitted) return status("invalid")
    const { username, password } =
      input.saved === true ? (current ?? {}) : input
    if (
      typeof username !== "string" ||
      !username.trim() ||
      username.length > 254 ||
      (action === "login" &&
        (typeof password !== "string" || !password || password.length > 1024))
    )
      return status("invalid")
    if (limited(owner + row.origin + action)) return status("limited")
    cmd.username = username
    if (action === "login") {
      cmd.password = password
      row.credentials =
        input.saved === true ? undefined : { username, password }
      row.submitted = false
    }
  } else if (action === "code") {
    if (
      !row.submitted ||
      typeof input.code !== "string" ||
      !/^[-a-zA-Z0-9]{4,16}$/.test(input.code)
    )
      return status("invalid")
    if (limited(owner + row.origin + action)) return status("limited")
    cmd.code = input.code
  } else if (action === "click" && point(input.x, input.y)) {
    cmd.x = input.x
    cmd.y = input.y
  } else if (action === "scroll" && [480, -480].includes(input.dy))
    cmd.dy = input.dy
  else if (action === "review" && row.submitted && path(input.path))
    cmd.path = input.path
  else if (action !== "read") return status("invalid")
  row.review = false
  row.busy = true
  row.revision = crypto.randomUUID()
  row.image = undefined
  let view: WebsiteView
  try {
    view = await row.chrome.run(cmd)
  } catch {
    close(id)
    return reply("interrupted", 409)
  } finally {
    row.busy = false
  }
  if (!pending()) {
    close(id)
    return reply("interrupted", 409)
  }
  if (action === "login" && !view.refused && (!view.unavailable || view.filled))
    row.submitted = true
  row.revision = crypto.randomUUID()
  row.image = view.image
  if (view.refused || view.unavailable || !view.image)
    return status(view.refused ? "refused" : "unknown")
  if (action === "review") {
    if (view.blocked) return status("blocked")
    row.review = true
  }
  return status()
}

// A desktop bearer is account-wide. Require the opaque question handle and
// matching thread too. Never forward an arbitrary client object into Chrome.
export async function websiteAction(
  db: Db,
  owner: string,
  body: Record<string, unknown>,
) {
  const { id, session, args } = body
  const row = typeof id === "string" ? logins.get(id) : undefined
  const allowed = () =>
    typeof id === "string" &&
    !!row?.shared &&
    row.owner === owner &&
    row.thread === session &&
    valid(db, id, row) &&
    db.userQuestion(id, owner)?.state === "resumed"
  if (typeof id !== "string" || !row?.chrome || !allowed())
    return reply("gone", 403)
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string"))
    return reply("invalid", 400)
  const [action, a, b, text] = args
  if (action === "close") {
    close(id)
    return reply("closed")
  }
  if (row.busy) return reply("busy", 409)
  const cmd: Record<string, unknown> = { action, agent: true }
  if (action === "navigate" && path(a)) cmd.path = a
  else if (
    action === "scroll" &&
    Math.abs(Number(a)) <= 3000 &&
    Number.isInteger(Number(a))
  )
    cmd.dy = Number(a)
  else if (
    (action === "click" || action === "type") &&
    point(Number(a), Number(b))
  ) {
    cmd.x = Number(a)
    cmd.y = Number(b)
    if (action === "type") {
      if (!text || text.length > 1000) return reply("invalid", 400)
      cmd.text = text
    }
  } else if (action !== "read") return reply("invalid", 400)
  row.busy = true
  try {
    const view = await row.chrome.run(cmd)
    if (!allowed() || view.unavailable || view.blocked || view.refused)
      return reply("unavailable", 409)
    return reply("ok", 200, { text: view.text, controls: view.controls })
  } catch {
    close(id)
    return reply("interrupted", 409)
  } finally {
    row.busy = false
  }
}
