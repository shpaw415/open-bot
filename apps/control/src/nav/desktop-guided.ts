// The owner edits only the named site's native fields. CDP never returns
// their contents to control. Each submitted step needs a fresh painted frame.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { WebsiteView } from "../website-browser"
import {
  boundCdpPort,
  type CdpSocket,
  listPageTargets,
  openSocket,
} from "./cdp"
import {
  type DesktopSite,
  desktopSite,
  loginLanding,
  reviewStamp,
} from "./desktop-login-sites"

type Clip = {
  x: number
  y: number
  width: number
  height: number
  scale: number
}
type Snapshot = WebsiteView & { clip?: Clip; stamp?: string }
type Input = {
  type: string
  key?: string
  text?: string
  id?: string
  x?: number
  y?: number
}
type Action = { action: string; stamp?: string; event?: Input; stage?: string }

// Executed in a dedicated isolated world in the pinned top-level frame.
// No selectors, URLs, expressions or arbitrary clicks originate in the agent.
function provider(
  name: string,
  url: string,
  home: boolean,
  command: Action,
): Snapshot {
  const changed: Snapshot = {
    phase: "unsupported",
    reason: "changed",
    refused: true,
  }
  if (
    location.href !== url ||
    !document.hasFocus() ||
    document.visibilityState !== "visible" ||
    !document.body ||
    document.readyState === "loading"
  )
    return command.action === "inspect" ? { phase: "checking" } : changed
  const visible = (el: Element) =>
    el.getClientRects().length &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  const all = (selector: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(visible)
  const facebook = name === "Facebook"
  const google = name === "Google"
  const path = location.pathname
  const alerts = all(
    facebook
      ? "#login_error, #error_box, [role=alert]"
      : google
        ? "[aria-live=assertive], [role=alert], .o6cuMc"
        : "#auth-error-message-box, #auth-warning-message-box, .a-alert-error, [role=alert]",
  )
  const notices = alerts.map((el) =>
    el.innerText
      .replace(/\s+/g, " ")
      .replace(/[’]/g, "'")
      .trim()
      .slice(0, 2048),
  )
  const any = (pattern: RegExp) =>
    notices.some((message) => pattern.test(message))
  // A restriction in any of the site's alerts supersedes a retryable error.
  if (
    any(
      /account (?:is |has been )?(?:temporarily |permanently )?(?:locked|suspended|disabled)|compte (?:est )?(?:temporairement )?(?:verrouillé|suspendu|désactivé)/i,
    )
  )
    return { phase: "unsupported", reason: "locked" }
  if (
    any(
      /too many (?:failed |incorrect )?(?:sign[ -]?in |login |password |verification )?(?:attempts|requests|tries)|try again later|wait .{1,60}before (?:you try|trying) again|try again in \d+ (?:minutes?|hours?|seconds?)|trop de tentatives|réessayez plus tard/i,
    )
  )
    return { phase: "unsupported", reason: "limited" }
  if (any(/sign.in (?:was )?denied|request (?:was )?denied|connexion refusée/i))
    return { phase: "unsupported", reason: "denied" }
  if (
    any(
      /recover (?:your|this) account to continue|(?:you must|required to|need to) (?:recover your account|reset your password)|récupérez votre compte pour continuer|vous devez réinitialiser votre mot de passe/i,
    ) ||
    /\/(?:recover|recovery|forgotpassword|forgot_password)(?:\/|$)/i.test(path)
  )
    return { phase: "unsupported", reason: "recovery" }
  if (
    all('iframe[src*="captcha"], input[name=captcha], #captchacharacters')
      .length
  )
    return { phase: "unsupported", reason: "unknown" }
  const login = facebook
    ? /^\/(?:login(?:\.php)?\/?|checkpoint\/.*|two_step_verification\/.*)?$/
    : google
      ? /^\/(?:ServiceLogin|(?:v\d+\/)?signin\/(?:v\d+\/)?(?:identifier|challenge\/[\w-]+|password)\/?)$/
      : /^\/ap\/(?:signin|mfa|cvf\/.*|challenge\/.*)\/?$/
  if (
    login.test(path) &&
    (all(
      "#auth-mfa-approval-alert, #auth-pending-approval, [data-view-id=authzen], #authzenView",
    ).length ||
      (google && /\/challenge\/az\/?$/.test(path)))
  )
    return { phase: "device" }
  const user = all(
    facebook
      ? "input[name=email]"
      : google
        ? "input#identifierId[name=identifier]"
        : "input#ap_email, input#ap_email_login",
  )
  const pass = all(
    facebook
      ? "input[name=pass]"
      : google
        ? "input[name=Passwd]"
        : "input#ap_password",
  )
  const code = all(
    facebook
      ? "input[name=approvals_code], input[autocomplete=one-time-code]"
      : google
        ? "input[name=totpPin], input[name=idvPin], input#totpPin, input#idvPin"
        : "input#auth-mfa-otpcode, input[name=otpCode]",
  )
  const fields = [...user, ...pass, ...code] as HTMLInputElement[]
  if (login.test(path)) {
    // Only an explicit refusal counts. Do not assemble one from unrelated
    // notices, a help question, or a conditional recovery suggestion.
    const match = (pattern: RegExp) =>
      notices.some((text) =>
        text
          .split(/(?<=[.!?])\s+/)
          .some(
            (sentence) =>
              !/\?|\b(?:if|si)\b/i.test(sentence) && pattern.test(sentence),
          ),
      )
    const errors: [WebsiteView["reason"], RegExp][] = [
      [
        "expired_code",
        /(?:verification |security |one.time )?code (?:has |is )?expired|code (?:de vérification )?(?:a )?expiré/i,
      ],
      [
        "invalid_code",
        /(?:incorrect|invalid|wrong) (?:verification |security |one.time )?code|code (?:you entered |is )*(?:incorrect|invalid)|code (?:de vérification )?(?:incorrect|invalide|erroné)/i,
      ],
      [
        "credentials",
        /(?:e-?mail(?: address)?|username|phone number) or password (?:that |you |entered |is |are |was )*(?:incorrect|invalid)|(?:incorrect|invalid) (?:credentials|e-?mail(?: address)? or password|username or password)|identifiants (?:invalides|incorrects)/i,
      ],
      [
        "password",
        /(?:wrong|incorrect|invalid) password|password (?:that |you |entered |is |was )*(?:incorrect|invalid)|mot de passe (?:que vous avez saisi |est )*(?:incorrect|invalide|erroné)/i,
      ],
      [
        "identifier",
        /couldn'?t find your google account|cannot find an account|can'?t find (?:your|an) account|(?:email|phone number|mobile number)(?: address)? (?:you entered )?(?:isn'?t|is not) (?:connected|associated|registered)|(?:impossible de trouver|aucun) (?:votre |un )?compte/i,
      ],
    ]
    for (const [reason, pattern] of errors) {
      if (!match(pattern)) continue
      // A challenge can render before the old error disappears. Never
      // charge a refusal for a step the provider has already advanced past.
      if (
        (code.length &&
          reason !== "invalid_code" &&
          reason !== "expired_code") ||
        (pass.length && !user.length && reason === "identifier")
      )
        return { phase: "unsupported", reason: "unknown" }
      return { phase: "rejected", reason }
    }
  }
  if (!fields.length) {
    if (
      home &&
      document.body.childElementCount &&
      !all(
        'input[type=password],input[type=email],input[autocomplete=username],input[autocomplete=one-time-code],form[action*="/login"]',
      ).length
    )
      return { phase: "account" }
    return document.readyState === "complete"
      ? { phase: "unsupported", reason: "unknown" }
      : { phase: "checking" }
  }
  if (
    !login.test(path) ||
    user.length > 1 ||
    pass.length > 1 ||
    code.length > 1 ||
    (code.length && fields.length !== 1) ||
    fields.some(
      (el) =>
        el.readOnly ||
        el.disabled ||
        (el === pass[0]
          ? el.type !== "password"
          : !["text", "email", "tel", "number"].includes(el.type)),
    )
  )
    return changed
  const phase = code.length
    ? "code"
    : pass.length
      ? user.length
        ? "credentials"
        : "password"
      : "username"
  const button = facebook
    ? code.length
      ? '#checkpointSubmitButton, button[name="submit[Continue]"], button[type=submit]'
      : "button[name=login], input[name=login]"
    : google
      ? code.length
        ? "#totpNext button, #idvPreregisteredPhoneNext button, #idvAnyPhoneNext button"
        : pass.length
          ? "#passwordNext button"
          : "#identifierNext button"
      : code.length
        ? "#auth-signin-button, #auth-submit-button"
        : pass.length
          ? "#signInSubmit"
          : "#continue"
  // Amazon overlays a transparent submit input on its visible button label.
  // Only the exact submit control inside that visible wrapper is actionable.
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>(button),
  ).filter((el) => {
    if (!el.matches("button, input[type=submit]")) return false
    if (visible(el)) return true
    const wrapper = el.closest(".a-button")
    return (
      !facebook &&
      !google &&
      el.matches("input.a-button-input[type=submit]") &&
      el.getClientRects().length &&
      getComputedStyle(el).visibility === "visible" &&
      wrapper &&
      visible(wrapper) &&
      !!wrapper.querySelector(".a-button-text")
    )
  })
  const submit = buttons[0] as HTMLButtonElement
  const form = fields[0].form
  if (
    buttons.length !== 1 ||
    fields.some((field) => field.form !== form) ||
    (submit.form && submit.form !== form) ||
    (form &&
      (submit.formMethod || form.method).toLowerCase() !== "post" &&
      (submit.type === "submit" || !google)) ||
    (form && new URL(form.action, url).origin !== location.origin) ||
    (submit.formAction &&
      new URL(submit.formAction, url).origin !== location.origin)
  )
    return changed
  const roles = fields.map((el) =>
    el === pass[0] ? "password" : el === code[0] ? "code" : "username",
  )
  const world = globalThis as typeof globalThis & {
    nodes?: WeakMap<HTMLElement, string>
  }
  world.nodes ??= new WeakMap()
  const ids = world.nodes
  const identity = (el: HTMLElement) => {
    if (!ids.has(el)) ids.set(el, crypto.randomUUID())
    return ids.get(el)
  }
  const stamp = () =>
    [...fields, submit].map(identity).join("/") +
    "/" +
    fields.findIndex((el) => el === document.activeElement)
  if (
    (command.stage && command.stage !== phase) ||
    (command.stamp && command.stamp !== stamp())
  )
    return changed
  const validate = !form?.noValidate && !submit.formNoValidate
  const emailOnly = validate && user.length && fields[0].type === "email"
  const base: Snapshot = {
    phase,
    identifier: emailOnly ? "email" : "email_or_phone",
  }
  if (command.action === "inspect") return base
  const index = fields.findIndex((el) => el === document.activeElement)
  if (command.action === "editor" && index < 0)
    fields[0].focus({ preventScroll: true })
  if (command.action === "commit") {
    const missing = fields.findIndex(
      (el) => !el.value.length || (validate && !el.validity.valid),
    )
    if (missing >= 0) {
      fields[missing].focus({ preventScroll: true })
      return {
        ...base,
        error:
          roles[missing] === "code"
            ? "invalid_code_format"
            : roles[missing] === "password"
              ? "invalid_password"
              : "invalid_username",
      }
    }
    if (submit.disabled || submit.getAttribute("aria-disabled") === "true")
      return changed
    submit.click()
    return { phase: "checking", confirmed: true }
  }
  function layout() {
    const rects = fields.map((el) => el.getBoundingClientRect())
    const left = Math.min(...rects.map((r) => r.left)),
      right = Math.max(...rects.map((r) => r.right))
    const top = Math.min(...rects.map((r) => r.top)),
      bottom = Math.max(...rects.map((r) => r.bottom))
    const unit = Math.ceil(
      Math.max((right - left + 12) / 480, (bottom - top + 12) / 216),
    )
    const clip = {
      x: Math.max(0, Math.round(scrollX + (left + right - 480 * unit) / 2)),
      y: Math.max(0, Math.round(scrollY + (top + bottom - 216 * unit) / 2)),
      width: 480 * unit,
      height: 216 * unit,
      scale: 1 / unit,
    }
    const controls = rects.map((r, i) => ({
      id: roles[i],
      role: roles[i],
      label:
        roles[i] === "password"
          ? "Password"
          : roles[i] === "code"
            ? "Verification code"
            : emailOnly
              ? "Email"
              : "Email or phone",
      focused: document.activeElement === fields[i],
      x: (scrollX + r.x - clip.x) / unit,
      y: (scrollY + r.y - clip.y) / unit,
      width: r.width / unit,
      height: r.height / unit,
    }))
    return { clip, controls }
  }
  if (command.action === "input") {
    const e = command.event
    if (!e || index < 0) return changed
    const key = e.key ?? ""
    if (
      e.type === "focus" ||
      e.type === "pointer" ||
      key === "Tab" ||
      key === "Shift+Tab"
    ) {
      const next =
        e.type === "focus"
          ? roles.findIndex((role) => role === e.id)
          : e.type === "pointer"
            ? layout().controls.findIndex(
                (c) =>
                  e.x! >= c.x &&
                  e.x! < c.x + c.width &&
                  e.y! >= c.y &&
                  e.y! < c.y + c.height,
              )
            : (index + (key === "Tab" ? 1 : -1) + fields.length) % fields.length
      if (next >= 0) fields[next].focus({ preventScroll: true })
    } else if (
      e.type === "paste" ||
      (e.type === "key" && /^[^\p{C}]$/u.test(key))
    ) {
      document.execCommand(
        "insertText",
        false,
        e.type === "paste" ? e.text : key,
      )
    } else if (e.type === "key" && (key === "Backspace" || key === "Delete")) {
      document.execCommand(key === "Backspace" ? "delete" : "forwardDelete")
    } else if (
      e.type === "key" &&
      ["Home", "End", "ArrowLeft", "ArrowRight"].includes(key)
    ) {
      getSelection()?.modify(
        "move",
        key === "Home" || key === "ArrowLeft" ? "backward" : "forward",
        key === "Home" || key === "End" ? "lineboundary" : "character",
      )
    } else return changed
  }
  if (!fields.some((el) => el === document.activeElement)) return changed
  return { ...base, ...layout(), stamp: stamp() }
}

const changed: WebsiteView = {
  phase: "unsupported",
  reason: "changed",
  refused: true,
}
type Frame = { id: string; loaderId: string; url: string; urlFragment?: string }
export class DesktopGuide {
  private socket?: CdpSocket
  private displayed?: {
    generation: string
    stamp: string
    url: string
    loader: string
    phase: string
  }
  private pending?: string
  private closed = false
  constructor(
    private site: DesktopSite,
    private port: number,
    private target: string,
    private current: () => boolean,
  ) {}
  close() {
    this.closed = true
    this.socket?.close()
  }
  private async frame(socket: CdpSocket) {
    const { frameTree } = (await socket.call("Page.getFrameTree")) as {
      frameTree: { frame: Frame }
    }
    const frame = frameTree.frame
    return { ...frame, url: frame.url + (frame.urlFragment ?? "") }
  }
  async run(cmd: Record<string, unknown>): Promise<WebsiteView> {
    if (this.closed || !this.current()) return changed
    if (cmd.action === "discardEditor") return {}
    const inspect = cmd.action === "inspect"
    try {
      if (!this.socket) {
        const tab = (await listPageTargets(this.port)).find(
          (t) => t.id === this.target,
        )
        if (!tab) return changed
        this.socket = await openSocket(
          tab.webSocketDebuggerUrl,
          undefined,
          5000,
        )
      }
      const socket = this.socket
      if (cmd.action === "retry") {
        this.displayed = undefined
        this.pending = undefined
        if (!this.current()) return changed
        const nav = (await socket.call("Page.navigate", {
          url: this.site.entry,
        })) as { errorText?: string }
        return nav.errorText ? changed : { phase: "checking" }
      }
      if (
        !["inspect", "frame", "editor", "input", "commit"].includes(
          String(cmd.action),
        )
      )
        return changed
      const frame = await this.frame(socket)
      if (frame.url === "about:blank" && inspect) return { phase: "checking" }
      const url = new URL(frame.url)
      const home = loginLanding(this.site, frame.url) === "home"
      if (
        url.username ||
        url.password ||
        (!home && url.origin !== this.site.origin)
      )
        return { phase: "unsupported", reason: "destination", refused: true }
      const action: Action = { action: String(cmd.action) }
      const last = this.displayed
      if (!inspect && cmd.action !== "editor") {
        if (
          !last ||
          last.url !== frame.url ||
          last.loader !== frame.loaderId ||
          (cmd.action !== "frame" && cmd.generation !== last.generation)
        )
          return changed
        action.stamp = last.stamp
        action.stage = last.phase
        if (cmd.action === "input") action.event = cmd.event as Input
      } else if (cmd.action === "editor") action.stage = String(cmd.stage)
      const { executionContextId } = (await socket.call(
        "Page.createIsolatedWorld",
        {
          frameId: frame.id,
          worldName: "open-bot-owner-login",
        },
      )) as { executionContextId: number }
      if (!this.current() || this.closed) return changed
      const { result, exceptionDetails } = (await socket.call(
        "Runtime.callFunctionOn",
        {
          executionContextId,
          functionDeclaration: provider.toString(),
          returnByValue: true,
          arguments: [this.site.name, frame.url, home, action].map((value) => ({
            value,
          })),
        },
      )) as { result: { value: Snapshot }; exceptionDetails?: unknown }
      if (exceptionDetails || !result.value) return changed
      const { clip, stamp, ...view } = result.value
      if (cmd.action === "commit") {
        this.displayed = undefined
        if (view.phase !== "checking" || !view.confirmed)
          return view.phase === last?.phase && view.error ? view : changed
        this.pending = last!.phase
        return { phase: "checking" }
      }
      if (inspect) {
        if (view.phase === "rejected") {
          const relevant =
            this.pending === "code"
              ? ["invalid_code", "expired_code"]
              : this.pending === "password"
                ? ["password", "credentials"]
                : this.pending === "username"
                  ? ["identifier"]
                  : this.pending === "credentials"
                    ? ["identifier", "password", "credentials"]
                    : []
          return relevant.includes(view.reason ?? "")
            ? view
            : { phase: "unsupported", reason: "unknown" }
        }
        if (this.pending && view.phase === this.pending)
          return { phase: "checking" }
        if (view.phase !== "checking") this.pending = undefined
        if (view.phase !== "account") return view
      } else if (
        !stamp ||
        !clip ||
        !view.phase ||
        this.pending === view.phase
      ) {
        return { ...changed, reason: view.reason ?? "changed" }
      }
      if (!this.current() || this.closed) return changed
      const { data } = (await socket.call("Page.captureScreenshot", {
        format: "jpeg",
        quality: 85,
        ...(clip ? { clip, captureBeyondViewport: true } : {}),
      })) as { data: string }
      const after = await this.frame(socket)
      if (
        !this.current() ||
        this.closed ||
        frame.loaderId !== after.loaderId ||
        frame.url !== after.url ||
        data.length > 2000000
      )
        return changed
      if (inspect)
        return {
          phase: "account",
          image: data,
          generation: reviewStamp(frame.loaderId, frame.url),
        }
      const generation =
        last &&
        last.stamp === stamp &&
        last.loader === frame.loaderId &&
        last.url === frame.url
          ? last.generation
          : crypto.randomUUID()
      this.displayed = {
        generation,
        stamp: stamp!,
        url: frame.url,
        loader: frame.loaderId,
        phase: view.phase!,
      }
      return { ...view, generation, image: data }
    } catch {
      return inspect ? { phase: "checking" } : changed
    }
  }
}

async function serve() {
  const [, , session, id, origin] = process.argv
  const site = desktopSite(origin)
  if (
    !site ||
    site.origin !== origin ||
    !/^[\w-]{1,128}$/.test(session) ||
    !/^[a-f0-9-]{36}$/.test(id)
  )
    return
  const path = join(process.env.HOME || "/home/agent", ".open-bot/vnc", session)
  const read = (suffix: string) => readFileSync(path + suffix, "utf8").trim()
  const { port, target } = JSON.parse(read(".login"))
  if (!/^[a-f0-9]{32}$/i.test(target)) return
  const current = () => {
    const marker = JSON.parse(read(".login"))
    return (
      read(".hold") === id &&
      marker.id === id &&
      marker.origin === origin &&
      marker.target === target &&
      marker.port === port &&
      boundCdpPort(session, 0) === port
    )
  }
  const guide = new DesktopGuide(site, port, target, current)
  const lines = createInterface({ input: process.stdin })
  try {
    for await (const line of lines) {
      const cmd = JSON.parse(line)
      const view = await guide.run(cmd)
      process.stdout.write(
        JSON.stringify({ requestId: cmd.requestId, ...view }) + "\n",
      )
    }
  } finally {
    lines.close()
    guide.close()
  }
}
if (import.meta.main)
  await serve().catch(() => {
    process.exitCode = 1
  })
