import type { AgentQuestion, Db, QuestionSpec } from "@open-bot/db"
import type { EventHub } from "./events"
import { protectedVault } from "./protected-vault"
import {
  startWebsiteBrowser,
  type WebsiteBrowser,
  type WebsiteView,
} from "./website-browser"
import { rediscover, type Verified } from "./website-discovery"
import { type PrivateState, privateOwner } from "./website-private"
import { websiteRouteCurrent } from "./website-routes"
import { countLogin } from "./website-routes/metrics"
import { desktopSite } from "./nav/desktop-login-sites"
import {
  canResumeDesktop,
  desktopOwner,
  hasDesktopLogin,
  logoutDesktopLogins,
} from "./desktop-login"

export type Login = {
  privateLogin?: boolean
  manualOnly?: boolean
  routeVersion?: string
  privateState?: PrivateState
  heartbeat?: ReturnType<typeof setInterval>
  interrupt?: () => Response
  owner: string
  thread: string
  origin: string
  loginPath: string
  fields: Verified["fields"]
  identifier?: WebsiteView["identifier"]
  recipient: string
  route: string[]
  expires: number
  browser?: string
  chrome?: WebsiteBrowser
  revision: string
  saved: string | null
  busy?: boolean
  credentials?: { username: string; password: string }
  submitted?: boolean
  phase?:
    | "username"
    | "credentials"
    | "password"
    | "code"
    | "device"
    | "checking"
    | "inspect"
    | "review"
    | "rejected"
    | "unsupported"
  username?: string
  until?: number
  codeUntil?: number
  siteError?: string
  triedProfile?: boolean
  canBack?: boolean
  attempt?: "saved"
  shared?: boolean
  image?: string
}

const logins = new Map<string, Login>()
const attempts = new Map<string, number[]>()
// A close event and the last status request can cross on the wire. Retain
// only the safe reason for the original dashboard session, never the browser.
const stopped = new Map<
  string,
  {
    owner: string
    browser: string
    reason: WebsiteView["reason"]
  }
>()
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
  clearInterval(row?.heartbeat)
  row?.privateState?.viewer?.close(true)
  row?.chrome?.close()
}
export function logoutWebsites(browser: string) {
  logoutDesktopLogins(browser)
  for (const [id, row] of logins) {
    if (row.browser !== browser) continue
    if (row.interrupt && !row.shared) row.interrupt()
    else close(id)
  }
  for (const [id, receipt] of stopped)
    if (receipt.browser === browser) stopped.delete(id)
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
  const site = desktopSite(origin)
  const report = site ? "Connexion · " + site.name : "Connexion Chrome privée"
  const destination = site?.origin ?? origin
  const spec: QuestionSpec = {
    kind: "information",
    title: report,
    question: report,
    context: destination,
    options: [],
    recommended: null,
    signIn: {
      chrome: true,
      origin: destination,
      report,
      ...(site ? { desktop: site.name } : {}),
    },
  }
  return { spec, loginPath }
}
export function hasWebsiteBrowser(id: string) {
  if (hasDesktopLogin(id)) return true
  const chrome = logins.get(id)?.chrome
  return !!chrome && !chrome.closed?.()
}
export function websiteOccupancy(owner: string, origin: string) {
  for (const [id, r] of logins)
    if (r.owner === owner && r.chrome?.closed?.()) {
      if (r.interrupt && !r.shared) r.interrupt()
      else close(id)
    }
  const active = [...logins.values()].filter(
    (r) => r.owner === owner && r.chrome,
  )
  return active.some((r) => r.origin === origin || r.recipient === origin)
    ? 2
    : active.length
}
export function prepareWebsite(
  owner: string,
  loginPath: string,
  verified: Verified,
) {
  // Read the vault only after verifying the form and before inserting a row.
  const saved = verified.manualOnly
    ? null
    : (protectedVault.website(owner, verified.recipient)?.revision ?? null)
  const privateState: PrivateState | undefined = verified.privateLogin
    ? {
        state: verified.manualOnly ? "manual_ready" : "ready",
        attempts: 0,
        codes: 0,
        manual: false,
        stamp: protectedVault.websiteStamp(owner, verified.recipient),
      }
    : undefined
  return (q: AgentQuestion) => {
    const origin = q.spec.signIn?.origin
    if (!origin) return
    logins.set(q.id, {
      ...verified,
      privateState,
      owner: q.userId,
      thread: q.threadId,
      origin,
      loginPath,
      expires: q.expiresAt,
      revision: crypto.randomUUID(),
      saved,
    })
    setTimeout(() => close(q.id), Math.max(0, q.expiresAt - Date.now())).unref()
  }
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
    !row.chrome?.closed?.() &&
    row.expires > Date.now() &&
    !!row.browser &&
    authorized(db, row.owner, row.browser) &&
    q?.threadId === row.thread &&
    q.spec.signIn?.chrome === true &&
    q.spec.signIn.origin === row.origin &&
    (row.privateState
      ? websiteRouteCurrent(row.origin, row.routeVersion) &&
        protectedVault.websiteStamp(row.owner, row.recipient) ===
          row.privateState.stamp
      : (protectedVault.website(row.owner, row.recipient)?.revision ?? null) ===
        row.saved)
  )
}
export function canResumeWebsite(db: Db, q: AgentQuestion) {
  if (q.spec.signIn?.desktop) return canResumeDesktop(db, q)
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
    if (action === "list" || action === "active") {
      const sessions = []
      for (const [key, r] of logins) {
        if (
          r.owner !== owner ||
          !r.shared ||
          (action === "active" && input.thread !== r.thread)
        )
          continue
        const state = db.userQuestion(key, owner)?.state
        if (
          !valid(db, key, r) ||
          !state ||
          !["answered", "sending", "resumed"].includes(state)
        ) {
          close(key)
          continue
        }
        sessions.push({
          id: key,
          origin: r.origin,
          expires: r.expires,
          resumed: state === "resumed",
        })
      }
      return reply("ok", 200, {
        sessions,
        ...(action === "list" ? { sites: protectedVault.websites(owner) } : {}),
      })
    }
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
        if (r.owner === owner && r.recipient === input.origin) {
          if (r.interrupt && !r.shared) r.interrupt()
          else close(key)
        }
      return reply("deleted")
    }
    return reply("stale", 409)
  }
  const receipt = stopped.get(id)
  if (
    action === "status" &&
    receipt?.owner === owner &&
    receipt.browser === browser
  ) {
    return reply("stopped", 200, { privateLogin: true, reason: receipt.reason })
  }
  const q = db.userQuestion(id, owner)
  if (q?.spec.signIn?.desktop) {
    const fields = new Map([
      ["status", []],
      ["open", []],
      ["cancel", []],
      ["review", ["revision"]],
      ["back", ["revision"]],
      ["finish", ["revision"]],
      ["retry", ["revision"]],
      ["enterEmail", ["revision"]],
      ["openLogin", ["revision"]],
      ["chooseEmail", ["revision"]],
      ["sendCode", ["revision"]],
      ["stay", ["revision"]],
      ["once", ["revision"]],
      ["refresh", ["revision"]],
      ["attach", ["revision", "en"]],
      ["commit", ["revision", "epoch", "sequence"]],
    ]).get(action)
    if (
      req.headers.get("x-open-bot-desktop-login") !== "1" ||
      q.spec.signIn.origin === dashboard ||
      !fields ||
      Object.keys(input).some(
        (key) => key !== "action" && !fields.includes(key),
      )
    )
      return reply("forbidden", 403)
    return desktopOwner(db, q, browser, action, resume, input)
  }
  if (
    !q?.spec.signIn?.chrome ||
    q.state !== "pending" ||
    q.expiresAt <= Date.now()
  )
    return reply("gone", 409)
  const changed = () => hub.emit(owner, { type: "questions.changed" })
  if (action === "cancel") {
    const active = logins.get(id)
    if (active?.privateState) countLogin(active.routeVersion, "cancelled")
    close(id)
    db.answerQuestion(id, owner, null)
    changed()
    return reply("cancelled")
  }
  const row = logins.get(id)
  if (
    !row ||
    row.owner !== owner ||
    row.origin === dashboard ||
    row.recipient === dashboard
  )
    return reply("interrupted", 409)
  if (row.browser && row.browser !== browser) return reply("otherDevice", 409)
  const pilot = row.privateState
  if (pilot) {
    // Older tabs would render local credential fields for "ready". Refuse
    // before claiming the dashboard session or returning a form description.
    if (req.headers.get("x-open-bot-website-viewer") !== "1")
      return reply("interrupted", 409)
    if (!row.browser && action === "status") row.browser = browser
    const pending = () =>
      valid(db, id, row) && db.userQuestion(id, owner)?.state === "pending"
    const settle = (reason?: WebsiteView["reason"]) => {
      if (logins.get(id) !== row || row.shared) return
      close(id)
      if (reason) {
        stopped.set(id, { owner, browser, reason })
        setTimeout(() => stopped.delete(id), 30000).unref()
      }
      if (db.answerQuestion(id, owner, null)) {
        // Allow the active viewer's final status to reach its owner before
        // removing the card on the other dashboard surfaces.
        if (reason) setTimeout(changed, 1500).unref()
        else changed()
      }
    }
    const interrupt = () => {
      settle("closed")
      return reply("stopped", 409, { privateLogin: true, reason: "closed" })
    }
    if (!row.browser) return reply("stale", 409)
    if (!pending()) return interrupt()
    if (!row.heartbeat) {
      row.interrupt = interrupt
      row.heartbeat = setInterval(() => {
        try {
          if (!pending()) interrupt()
        } catch {
          interrupt()
        }
      }, 1000)
      row.heartbeat.unref()
    }
    return privateOwner(row, pilot, input, {
      db,
      pending,
      interrupt,
      settle,
      reply,
      limited,
      share: () => {
        if (!pending()) throw Error()
        const resolved = db.answerQuestion(id, owner, "Chrome")
        if (!resolved) throw Error()
        row.shared = true
        countLogin(
          row.routeVersion,
          pilot.manual ? "manualCompleted" : "guidedCompleted",
        )
        clearInterval(row.heartbeat)
        row.interrupt = undefined
        row.busy = false
        row.credentials = undefined
        row.username = undefined
        row.image = undefined
        pilot.identity = undefined
        changed()
        resume(resolved)
        return reply("shared")
      },
    })
  }
  const current = protectedVault.website(owner, row.recipient)
  if ((current?.revision ?? null) !== row.saved)
    return reply("interrupted", 409)
  const status = (error?: string) =>
    reply(row.busy ? "busy" : (row.phase ?? "ready"), 200, {
      revision: row.revision,
      loginPath: row.loginPath,
      fields: row.fields,
      identifier: row.identifier,
      recipient: row.recipient,
      saved: !!current,
      canSave: !!row.submitted && !!row.credentials,
      submitted: !!row.submitted,
      siteError: row.siteError,
      hint:
        (!row.phase || row.phase === "rejected") && current
          ? Array.from(current.username)[0] + "••••"
          : undefined,
      image:
        !row.busy && (row.phase === "inspect" || row.phase === "review")
          ? row.image
          : undefined,
      canBack: row.canBack,
      watching: row.phase === "inspect" && (row.until ?? 0) > Date.now(),
      error,
    })
  if (row.chrome?.closed?.()) {
    close(id)
    return reply("interrupted", 409)
  }
  if (action === "status") {
    if (!row.browser && row.chrome) {
      row.browser = browser
      row.busy = true
      const view = await row.chrome.run({ action: "verify" }).catch(() => null)
      row.busy = false
      if (!valid(db, id, row)) return reply("interrupted", 409)
      if (
        !view ||
        view.phase !== row.fields ||
        view.identifier !== row.identifier ||
        (view.recipient ?? row.origin) !== row.recipient
      )
        row.phase = "unsupported"
    }
    return status()
  }
  if (!row.browser) return reply("stale", 409)
  if (row.busy || row.revision !== revision) return reply("stale", 409)
  const pending = () =>
    valid(db, id, row) && db.userQuestion(id, owner)?.state === "pending"
  const reset = async (phase?: "rejected", siteError?: string) => {
    row.chrome?.close()
    let chrome: WebsiteBrowser
    try {
      chrome = startWebsiteBrowser()
    } catch {
      close(id)
      return reply("interrupted", 409)
    }
    Object.assign(row, {
      chrome,
      credentials: undefined,
      submitted: false,
      phase,
      siteError,
      busy: true,
      username: undefined,
      image: undefined,
      canBack: false,
      until: undefined,
      codeUntil: undefined,
      triedProfile: false,
      attempt: undefined,
      revision: crypto.randomUUID(),
    })
    const view = await rediscover(
      { origin: row.origin, path: row.loginPath },
      row.route,
      chrome,
      row.recipient,
      pending,
    ).catch(() => undefined)
    if (!pending()) {
      chrome.close()
      return reply("interrupted", 409)
    }
    row.busy = false
    if (view) {
      row.fields = view.phase
      row.identifier = view.identifier
    } else row.phase = "unsupported"
    return status()
  }
  if (!row.chrome || !pending()) return reply("interrupted", 409)
  if (action === "correct") {
    if (limited(owner + row.recipient + "correct")) return status("limited")
    return reset()
  }
  const entry = !row.phase || row.phase === "rejected"
  const stage = entry ? row.fields : row.phase
  const only = (...names: string[]) =>
    Object.keys(input).every((k) =>
      ["action", "revision", ...names].includes(k),
    )
  let cmd: Record<string, unknown> = { action }
  if (
    action === "open" &&
    entry &&
    current &&
    input.saved === true &&
    only("saved")
  ) {
    row.attempt = "saved"
    cmd = { action: "verify" }
  } else if (action === "share" && row.phase === "review" && row.submitted)
    cmd = { action: "confirm" }
  else if (
    action === "inspect" &&
    (row.phase === "review" ||
      row.phase === "device" ||
      row.phase === "checking")
  ) {
    clearAttempt(row)
    row.until = row.phase === "review" ? 0 : Date.now() + 15000
    row.phase = row.image ? "inspect" : "unsupported"
    row.revision = crypto.randomUUID()
    return status()
  } else if (
    action === "username" &&
    stage === "username" &&
    only("username") &&
    !row.submitted
  ) {
    if (!validName(input.username)) return status("invalid")
    if (limited(owner + row.recipient + action)) return status("limited")
    row.username = input.username
    cmd.username = row.username
  } else if (
    action === "login" &&
    !row.submitted &&
    ((stage === "credentials" && only("username", "password")) ||
      (stage === "password" && only("password")))
  ) {
    const username = row.phase === "password" ? row.username : input.username
    if (!validName(username) || !validPassword(input.password))
      return status("invalid")
    if (limited(owner + row.recipient + action)) return status("limited")
    row.credentials = { username, password: input.password }
    cmd = { action, ...row.credentials }
  } else if (
    action === "code" &&
    only("code") &&
    row.submitted &&
    row.phase === "code"
  ) {
    if (
      typeof input.code !== "string" ||
      !/^[-a-zA-Z0-9]{4,16}$/.test(input.code)
    )
      return status("invalid")
    if (limited(owner + row.recipient + action)) return status("limited")
    row.siteError = undefined
    cmd.code = input.code
    row.codeUntil = Date.now() + 6000
  } else if (
    action === "observe" &&
    (row.phase === "checking" ||
      row.phase === "device" ||
      row.phase === "inspect")
  ) {
    // Check the live result once more after a backgrounded tab wakes up.
    // Never infer failure solely from a stale image or submit a late form.
    if (Date.now() >= (row.until ?? 0)) {
      clearAttempt(row)
      if (row.phase !== "checking" || !(row.submitted || row.username)) {
        row.phase = row.image ? "inspect" : "unsupported"
        row.revision = crypto.randomUUID()
        return status()
      }
    }
    cmd = { action: "read" }
  } else if (row.phase === "inspect") {
    if (action === "click" && point(input.x, input.y))
      cmd = { action, x: input.x, y: input.y }
    else if (action === "scroll" && [480, -480].includes(input.dy))
      cmd.dy = input.dy
    else if (action !== "read" && !(action === "back" && row.canBack))
      return status("invalid")
  } else return status("invalid")

  row.siteError = undefined
  if (action !== "observe") row.until = Date.now() + 12000
  row.busy = true
  row.revision = crypto.randomUUID()
  const chrome = row.chrome
  const rotate = () => {
    row.busy = false
    row.revision = crypto.randomUUID()
  }
  const finish = (phase: Login["phase"], error?: string) => {
    row.phase = phase
    if (phase !== "checking") clearAttempt(row)
    rotate()
    return status(error)
  }
  try {
    // A single owner gesture may advance through a recognized two-page login.
    // Each credential stage is consumed before dispatch, even if its reply is lost.
    for (;;) {
      if (!pending()) throw Error()
      if (cmd.action === "login") {
        row.submitted = true
        row.attempt = undefined
      }
      const view: WebsiteView = await chrome.run(cmd)
      if (!pending()) throw Error()
      if (cmd.action === "confirm") {
        if (!view.confirmed) return finish("checking", "changed")
        if (input.save === true && row.credentials) {
          if (
            !protectedVault.updateWebsite(
              owner,
              row.recipient,
              row.saved,
              row.credentials,
            )
          )
            throw Error()
          row.saved =
            protectedVault.website(owner, row.recipient)?.revision ?? null
        }
        const resolved = db.answerQuestion(id, owner, "Chrome")
        if (!resolved) throw Error()
        row.credentials = undefined
        row.username = undefined
        row.image = undefined
        row.shared = true
        rotate()
        changed()
        resume(resolved)
        return reply("shared")
      }
      if (
        cmd.action === "verify" &&
        (view.phase !== row.fields ||
          (view.recipient ?? row.origin) !== row.recipient)
      )
        return finish("unsupported")
      if (view.restored) {
        row.canBack = false
        return finish("inspect")
      }
      if (!view.external && view.phase === "rejected")
        return reset("rejected", view.siteError)
      if (view.external || view.phase === "unsupported")
        return finish("unsupported")
      if (view.refused) {
        if (cmd.action === "click") return finish("inspect", "refused")
        return finish("unsupported")
      }
      if (view.unavailable || !view.image) {
        row.image = undefined
        row.canBack = false
        clearAttempt(row)
        if (
          cmd.action === "read" &&
          (row.phase === "inspect" || Date.now() >= (row.until ?? 0))
        )
          return finish("unsupported")
        row.until ??= Date.now() + 12000
        return finish("checking")
      }
      row.image = view.image
      row.canBack = view.canBack
      const phase = view.phase
      const waitingOnForm =
        (row.submitted &&
          (phase === "credentials" ||
            phase === "password" ||
            phase === "username")) ||
        (!!row.username && phase === "username")
      if (
        row.username &&
        (phase === "code" || phase === "device" || phase === "account")
      )
        row.submitted = true
      if (phase === "device" && row.submitted) {
        if (row.phase !== "device") row.until = Date.now() + 300000
        return finish("device")
      }
      if (phase === "code" && row.submitted) {
        if (!view.siteError && (row.codeUntil ?? 0) > Date.now())
          return finish("checking")
        if (view.siteError || view.repeatedCodeError) {
          row.siteError = view.siteError ?? view.repeatedCodeError
          row.codeUntil = undefined
          return finish("code")
        }
        return finish("code", row.codeUntil ? "codePending" : undefined)
      }
      if (
        !row.submitted &&
        (phase === "credentials" ||
          phase === "password" ||
          phase === "username")
      ) {
        if (row.username && phase === "credentials") return reset("rejected")
        if (phase === "username" && row.username) {
          // A delayed first step is observed, never submitted twice.
        } else if (row.attempt) {
          const account = current
          if (!account || (phase === "password" && !row.username))
            return finish("unsupported")
          const next = phase === "username" ? "username" : "login"
          if (limited(owner + row.recipient + next))
            return finish("unsupported", "limited")
          row.username = account.username
          cmd = { action: next, username: account.username }
          if (next === "login") cmd.password = account.password
          row.until = Date.now() + 12000
          continue
        } else if (phase !== "password" || row.username) return finish(phase)
      }
      // A spinner or blank SPA route can still turn into an error or MFA
      // challenge. Keep observing that tab until the fallback deadline.
      const checkLanding =
        Date.now() >= (row.until ?? 0) &&
        phase === "unknown" &&
        !row.triedProfile &&
        !view.clean &&
        row.phase === "checking"
      if (
        row.submitted &&
        !view.blocked &&
        (phase === "account" || checkLanding)
      ) {
        if (view.clean && phase === "account") return finish("review")
        if (
          cmd.action !== "review" &&
          cmd.action !== "back" &&
          (row.phase !== "inspect" ||
            cmd.action !== "read" ||
            !row.triedProfile)
        ) {
          row.triedProfile = true
          cmd = { action: "review" }
          continue
        }
      }
      if (waitingOnForm && (view.clean || cmd.action === "review"))
        return reset("rejected")
      if (row.phase === "inspect" || cmd.action === "review" || view.clean)
        return finish("inspect")
      if (row.phase !== "checking") row.until = Date.now() + 12000
      if (Date.now() >= (row.until ?? 0))
        return waitingOnForm ? reset("rejected") : finish("inspect")
      return finish("checking")
    }
  } catch {
    close(id)
    return reply("interrupted", 409)
  }
}

function clearAttempt(row: Login) {
  row.attempt = undefined
  if (!row.submitted) row.credentials = undefined
}

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024
}

function validName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && name.length <= 254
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
