import type { Db } from "@open-bot/db"
import { protectedVault } from "./protected-vault"
import { startWebsiteBrowser, type WebsiteView } from "./website-browser"
import { rediscover } from "./website-discovery"
import type { Login } from "./website-login"
import { websiteName } from "./website-routes"
import { countLogin } from "./website-routes/metrics"
import { hardStop, WebsiteViewer } from "./website-viewer"

type Reason = NonNullable<WebsiteView["reason"]>
type Phase =
  | "ready"
  | "password"
  | "code"
  | "device"
  | "checking"
  | "review"
  | "manual_ready"
  | "manual"
  | "rejected"
  | "stopped"
export type PrivateState = {
  state: Phase
  stamp: string | null
  attempts: number
  codes: number
  manual: boolean
  viewer?: WebsiteViewer
  reason?: Reason
  identity?: string
  readOnly?: boolean
  savedUsed?: boolean
  savedPending?: boolean
  verified?: boolean
  deadline?: number
  approvalUntil?: number
  draft?: string
  checkingCode?: boolean
  fresh?: boolean
}

type Context = {
  db: Db
  pending: () => boolean
  interrupt: () => Response
  settle: (reason: Reason) => void
  share: () => Response
  reply: (
    state: string,
    status?: number,
    data?: Record<string, unknown>,
  ) => Response
  limited: (scope: string) => boolean
}

export async function privateOwner(
  row: Login,
  s: PrivateState,
  input: Record<string, unknown>,
  ctx: Context,
) {
  const { pending, interrupt, reply, db } = ctx
  const { owner, recipient, origin } = row
  const { action, revision } = input
  const only = (...fields: string[]) =>
    Object.keys(input).every((k) =>
      ["action", "revision", ...fields].includes(k),
    )
  const limited = (name: string) =>
    ctx.limited(JSON.stringify([owner, recipient, name]))
  const stage = () => (s.state === "ready" ? row.fields : s.state)
  const entry = () =>
    ["username", "credentials", "password", "code"].includes(stage() ?? "")
  const canManual = () =>
    !s.manual &&
    s.state !== "stopped" &&
    s.state !== "review" &&
    recipient === origin
  const saved = () =>
    s.state === "ready" && row.saved && !s.savedUsed
      ? protectedVault.website(owner, recipient)
      : null
  function status(error?: string) {
    if (row.busy) return reply("busy", 200, { privateLogin: true })
    const current = saved()
    return reply(s.state, 200, {
      privateLogin: true,
      revision: row.revision,
      siteName: websiteName(origin),
      recipient,
      attemptsUsed: s.attempts,
      reason: s.reason,
      manual: s.manual,
      readOnly: s.readOnly,
      canManual: canManual(),
      saved: s.state === "review" ? !!row.saved : !!current,
      hint: current ? Array.from(current.username)[0] + "••••" : undefined,
      identifier: row.identifier,
      fields: row.fields,
      canSave: s.state === "review" && !s.manual && !!row.credentials,
      identity: s.state === "review" ? s.identity : undefined,
      image: s.state === "review" ? row.image : undefined,
      error,
    })
  }
  function clear() {
    row.credentials = undefined
    row.username = undefined
    row.image = undefined
    row.submitted = false
    s.identity = undefined
    s.savedPending = false
    s.checkingCode = false
    s.deadline = undefined
    s.approvalUntil = undefined
    s.draft = undefined
  }
  function finish(state: Phase, reason?: Reason, error?: string) {
    if ((reason === "unknown" || reason === "changed") && s.reason !== reason)
      countLogin(row.routeVersion, reason)
    if (state === "manual" && s.state !== "manual" && s.state !== "review")
      countLogin(row.routeVersion, "manualStarted")
    row.busy = false
    row.revision = crypto.randomUUID()
    s.state = state
    s.reason = reason
    return status(error)
  }
  function stop(reason: Reason) {
    clear()
    s.viewer?.close(true)
    row.chrome?.close()
    row.chrome = undefined
    const result = finish("stopped", reason)
    ctx.settle(reason)
    return result
  }
  function manualReady(reason: Reason, fresh = false) {
    clear()
    s.fresh = fresh
    return finish("manual_ready", reason)
  }
  async function run(command: Record<string, unknown>) {
    if (!pending() || !row.chrome) throw Error()
    const result = await row.chrome.run(command)
    if (!pending()) throw Error()
    return result
  }
  async function reset(manual: boolean) {
    clear()
    s.codes = 0
    s.fresh = false
    s.readOnly = false
    s.manual = manual
    row.chrome?.close()
    row.chrome = startWebsiteBrowser()
    const v = await rediscover(
      { origin, path: row.loginPath },
      row.route,
      row.chrome,
      recipient,
      pending,
      row.routeVersion,
      !!row.manualOnly,
    )
    if (!pending()) throw Error()
    if (!v) return stop("changed")
    if (v.phase === "username" || v.phase === "credentials") {
      row.fields = v.phase
      row.identifier = v.identifier
    } else if (!manual || !v.manualSafe) return stop("changed")
    return finish(manual ? "manual" : "ready")
  }
  const refused = (v: WebsiteView) =>
    v.external ? "destination" : hardStop(v.reason) ? v.reason : undefined
  function review(v: WebsiteView) {
    if (
      !v.clean ||
      v.phase !== "account" ||
      v.blocked ||
      !v.identity ||
      !v.image
    )
      return stop("unknown")
    s.identity = v.identity
    row.image = v.image
    s.savedPending = false
    return finish("review")
  }

  try {
    if (action === "status") {
      if (!s.verified && !row.busy) {
        s.verified = true
        row.busy = true
        const view = await run({ action: "verify" })
        row.busy = false
        const reason = refused(view)
        if (reason) return stop(reason)
        if (row.manualOnly)
          return view.manualSafe &&
            view.recipient === recipient &&
            !view.refused &&
            !view.unavailable
            ? status()
            : stop("changed")
        if (
          view.phase !== row.fields ||
          view.recipient !== recipient ||
          view.identifier !== row.identifier ||
          view.refused ||
          view.unavailable
        )
          return stop("changed")
      }
      return status()
    }
    if (!s.verified || row.busy || row.revision !== revision)
      return reply("stale", 409)
    if (s.state === "stopped") return status()
    if (
      action === "attach" &&
      only("en") &&
      typeof input.en === "boolean" &&
      (entry() || s.state === "manual")
    ) {
      const chrome = row.chrome
      const mode = stage()
      if (!chrome || !mode || !row.browser) return interrupt()
      s.viewer?.close(true)
      const draft = s.draft
      s.draft = undefined
      const viewer: WebsiteViewer = new WebsiteViewer({
        db,
        owner,
        session: row.browser,
        chrome,
        stage: mode,
        en: input.en,
        draft,
        readOnly: !!s.readOnly,
        current: () => {
          if (
            s.viewer !== viewer ||
            revision !== row.revision ||
            chrome !== row.chrome ||
            row.busy
          )
            return false
          if (pending()) return true
          interrupt()
          return false
        },
        blocked: (reason) => {
          if (s.viewer !== viewer) return
          viewer.close(true)
          if (reason === "changed" && !s.manual && canManual())
            manualReady(reason)
          else stop(reason)
        },
        disconnected: () => {
          if (s.viewer === viewer) s.viewer = undefined
        },
      })
      s.viewer = viewer
      return reply("ticket", 200, { ticket: viewer.ticket })
    }
    if (action === "manual" && only() && canManual()) {
      row.busy = true
      s.viewer?.close(true)
      if (s.fresh || s.state === "rejected") return await reset(true)
      s.readOnly =
        !!row.username ||
        !!row.submitted ||
        (s.state === "manual_ready" && !row.manualOnly)
      clear()
      s.manual = true
      return finish("manual", s.reason)
    }
    if (action === "continue" && only() && s.state === "manual" && s.readOnly) {
      s.viewer?.close(true)
      s.readOnly = false
      return finish("manual")
    }
    if (
      action === "finish" &&
      only("epoch", "sequence") &&
      s.state === "manual"
    ) {
      if (!s.viewer?.take(input.epoch, input.sequence))
        return reply("stale", 409)
      row.busy = true
      s.viewer?.close(true)
      const view = await run({ action: "manualReview" })
      const reason = refused(view)
      if (reason) return stop(reason)
      if (view.refused && !view.reason) return finish("manual", "unknown")
      if (view.refused || view.unavailable)
        return stop(view.reason ?? "unknown")
      return review(view)
    }
    if (
      action === "share" &&
      only("save") &&
      s.state === "review" &&
      s.identity &&
      (s.manual || row.submitted)
    ) {
      if (input.save === true && (s.manual || !row.credentials))
        return status("invalid")
      row.busy = true
      const view = await run({ action: "confirm" })
      if (!view.confirmed || refused(view))
        return stop(refused(view) ?? "changed")
      if (input.save === true && row.credentials) {
        if (
          !protectedVault.updateWebsite(
            owner,
            recipient,
            row.saved,
            row.credentials,
          )
        )
          throw Error()
        s.stamp = protectedVault.websiteStamp(owner, recipient)
      }
      return ctx.share()
    }
    if (
      action === "correct" &&
      only() &&
      ["password", "rejected", "review"].includes(s.state)
    ) {
      if (limited("correct")) return stop("limited")
      row.busy = true
      s.viewer?.close(true)
      if (!s.manual && s.attempts >= 2)
        return manualReady("different_account", true)
      return await reset(s.manual)
    }

    // Never accept dashboard values, replay an attempt or submit from a stale viewer.
    let command: Record<string, unknown>
    if (action === "commit" && entry() && only("epoch", "sequence")) {
      const generation = s.viewer?.take(input.epoch, input.sequence)
      if (!generation) return reply("stale", 409)
      row.busy = true
      const v = await run({ action: "commitEditor", generation })
      const reason = refused(v)
      if (reason) return stop(reason)
      const data = v.editorValues
      if (!data || v.refused || v.unavailable) return manualReady("changed")
      const step = stage()
      if (step === "code") {
        if (!data.code || !/^[-a-zA-Z0-9]{4,16}$/.test(data.code))
          return finish("code", s.reason, "invalid_code_format")
        if (s.codes >= 2) return manualReady("invalid_code")
        command = { action: "code", code: data.code }
      } else {
        const username = step === "password" ? row.username : data.username
        if (!username?.trim() || username.length > 254)
          return finish(s.state, undefined, "invalid_username")
        if (
          step !== "username" &&
          (!data.password || data.password.length > 1024)
        ) {
          if (step === "credentials") s.draft = username
          return finish(s.state, undefined, "invalid_password")
        }
        command =
          step === "username"
            ? { action: "username", username }
            : { action: "login", username, password: data.password }
      }
    } else if (
      action === "open" &&
      only("saved") &&
      input.saved === true &&
      saved()
    ) {
      row.busy = true
      s.viewer?.close(true)
      s.draft = undefined
      s.savedPending = true
      command = { action: "verify" }
    } else if (
      action === "observe" &&
      only() &&
      (s.state === "checking" || s.state === "device")
    ) {
      row.busy = true
      command = { action: "read" }
    } else return status("invalid")

    // A reservation is consumed before the first input event. Only a verified
    // split continuation may use the same reservation for a password.
    for (;;) {
      const op = command.action
      if (op === "login" || op === "username") {
        if (row.submitted || (op === "username" && row.username))
          return stop("changed")
        if (limited(op)) return stop("limited")
        if (!row.username) {
          if (s.attempts >= 2) return manualReady("unknown", true)
          s.attempts++
          s.savedUsed ||= s.savedPending
          row.username = command.username as string
        }
        if (op === "login") {
          row.submitted = true
          if (!s.savedPending)
            row.credentials = {
              username: row.username,
              password: command.password as string,
            }
          s.savedPending = false
        }
        s.deadline = Date.now() + 12000
      } else if (op === "code") {
        if (limited("code")) return stop("limited")
        s.codes++
        s.checkingCode = true
        s.deadline = Date.now() + 6000
      }
      const view = await run(command)
      const reason = refused(view)
      if (reason) return stop(reason)
      if (view.recipient && view.recipient !== recipient)
        return stop("destination")
      if (view.unavailable) return stop(view.reason ?? "unavailable")
      if (op === "review" && view.refused) {
        if (view.reason) return stop(view.reason)
        return manualReady("unknown")
      }
      if (view.refused || view.phase === "unsupported")
        return manualReady(view.reason ?? "changed")
      if (
        op === "verify" &&
        (view.phase !== row.fields ||
          view.identifier !== row.identifier ||
          view.recipient !== recipient)
      )
        return stop("changed")
      const { phase } = view
      if (
        phase === "rejected" &&
        view.reason &&
        ["identifier", "credentials", "password"].includes(view.reason)
      ) {
        clear()
        if (s.attempts >= 2) return manualReady(view.reason, true)
        return finish("rejected", view.reason)
      }
      if (phase === "code" && row.username) {
        row.submitted = true
        s.savedPending = false
        if (!s.checkingCode) return finish("code")
        if (view.reason === "invalid_code" || view.reason === "expired_code") {
          s.checkingCode = false
          if (s.codes >= 2) return manualReady(view.reason)
          return finish("code", view.reason)
        }
      }
      if (phase === "device" && row.username) {
        row.submitted = true
        s.savedPending = false
        s.approvalUntil ??= Date.now() + 300000
        s.deadline = s.approvalUntil
        if (Date.now() >= s.approvalUntil) return manualReady("timeout")
        return finish("device")
      }
      if (phase === "account" && !view.blocked && row.username) {
        row.submitted = true
        s.savedPending = false
        if (view.clean) return review(view)
        if (op === "review") return stop("unknown")
        command = { action: "review" }
        continue
      }
      if (op === "review") return stop("unknown")
      const split = phase === "password" && row.username && !row.submitted
      if (split || op === "verify") {
        if (split && Date.now() >= (s.deadline ?? 0))
          return manualReady("unknown")
        if (!s.savedPending) return finish("password")
        const current = protectedVault.website(owner, recipient)
        if (!current || current.revision !== row.saved) throw Error()
        command =
          phase === "username"
            ? { action: "username", username: current.username }
            : {
                action: "login",
                username: current.username,
                password: current.password,
              }
        continue
      }
      if (Date.now() >= (s.deadline ?? 0)) {
        if (s.approvalUntil && Date.now() >= s.approvalUntil)
          return manualReady("timeout")
        // A site may land on a plain welcome page. Try one isolated,
        // read-only account check. Never submit a second time on a timeout.
        if (phase === "unknown" && !view.blocked && row.submitted) {
          command = { action: "review" }
          continue
        }
        return manualReady("unknown")
      }
      return finish("checking")
    }
  } catch {
    return interrupt()
  }
}
