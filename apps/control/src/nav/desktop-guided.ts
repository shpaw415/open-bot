// The owner edits only the named site's native fields. CDP never returns
// their contents to control. Each submitted step needs a fresh painted frame.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { WebsiteView } from "../website-browser"
import { type CdpSocket, listPageTargets, openSocket } from "./cdp"
import { checkLanding } from "./desktop-account"
import {
  type DesktopSite,
  desktopSite,
  loginFormAllowed,
  loginLanding,
  matchesLoginRefusal,
  reviewStamp,
} from "./desktop-login-sites"
import { loginElements } from "./login-elements"
import { loginPort } from "./login-epoch"
import type { LoginFields } from "./login-profile"
import { discoverLogin, loginPath, recoveryPolicy } from "./login-recovery"

type Clip = {
  x: number
  y: number
  width: number
  height: number
  scale: number
}
type Snapshot = WebsiteView & {
  entryPath?: string
  temporary?: boolean
  clip?: Clip
  stamp?: string
  visibleRefusal?: boolean
}
type SubmitControl = HTMLButtonElement | HTMLInputElement
type Correction = {
  target: string
  reason: NonNullable<WebsiteView["reason"]>
  focus: boolean
}
type Input = {
  type: string
  key?: string
  text?: string
  id?: string
  x?: number
  y?: number
}
type Action = {
  action: string
  stamp?: string
  event?: Input
  stage?: string
  correction?: Correction
  profile?: LoginFields
  formAllowed?: boolean
  outlook?: boolean
  steamSubmitted?: boolean
  aiSubmitted?: boolean
  pendingPhase?: string
  pendingTarget?: string
  codeNotified?: boolean
  recovery?: ReturnType<typeof recoveryPolicy>
  followLogin?: boolean
  identifierSubmitted?: boolean
  recoveredTarget?: string
}

// Executed in a dedicated isolated world in the pinned top-level frame.
// No selectors, URLs, expressions or arbitrary clicks originate in the agent.
async function provider(
  name: string,
  url: string,
  home: boolean,
  command: Action,
  dom: ReturnType<typeof loginElements>,
  discover: typeof discoverLogin,
  isLoginPath: typeof loginPath,
): Promise<Snapshot> {
  const changed: Snapshot = {
    phase: "unsupported",
    reason: "changed",
    refused: true,
  }
  const world = globalThis as typeof globalThis & {
    nodes?: WeakMap<HTMLElement, { id: string; binding: string }>
    codeGuard?: {
      activate: (button: SubmitControl) => boolean
      release: () => void
    }
    submission?: {
      submit: SubmitControl
      label: string
      notice?: HTMLElement
    }
    edits?: Map<HTMLInputElement, { salt: string; initial: string }>
  }
  // The old value is never retained. Even the salted comparison lives
  // only in this document's isolated world and is discarded on submit.
  async function fingerprint(salt: string, value: string) {
    const input = new TextEncoder().encode(salt + value)
    return new Uint8Array(await crypto.subtle.digest("SHA-256", input)).join()
  }
  const correction = command.correction
  let corrected: HTMLInputElement | undefined
  if (correction && command.action === "commit" && world.edits) {
    // Complete asynchronous comparisons before rechecking the live route,
    // restrictions, fields and button together with the actual click.
    for (const [field, { salt, initial }] of world.edits) {
      const value = field.value
      if (
        initial !== (await fingerprint(salt, value)) &&
        field.value === value
      ) {
        corrected = field
        break
      }
    }
  }
  if (
    location.href !== url ||
    !document.hasFocus() ||
    document.visibilityState !== "visible" ||
    !document.body ||
    document.readyState === "loading"
  )
    return command.action === "inspect" ? { phase: "checking" } : changed
  const profile = command.profile
  const { visible, all, challenged, accountReady, unfinishedSensitive } = dom
  const facebook = name === "Facebook"
  const google = name === "Google"
  const path = location.pathname
  const alerts = all(
    profile
      ? profile.alerts
      : facebook
        ? "#login_error, #error_box, [role=alert]"
        : google
          ? "[aria-live=assertive], [role=alert], .o6cuMc"
          : "#auth-error-message-box, #auth-warning-message-box, .a-alert-error, [role=alert]",
  )
  const notices = dom.noticesFor(alerts)
  const blocked = dom.restriction(notices)
  if (blocked) return blocked
  if (challenged())
    return { phase: "unsupported", reason: profile ? "challenge" : "unknown" }
  let login = profile
    ? command.formAllowed === true
    : (facebook
        ? /^\/(?:login(?:\.php)?\/?|checkpoint\/.*|two_step_verification\/.*)?$/
        : google
          ? /^\/(?:ServiceLogin|(?:v\d+\/)?signin\/(?:v\d+\/)?(?:identifier|challenge\/[\w-]+|password)\/?)$/
          : /^\/ap\/(?:signin|mfa|cvf\/.*|challenge\/.*)\/?$/
      ).test(path)
  if (
    login &&
    !profile &&
    (all(
      "#auth-mfa-approval-alert, #auth-pending-approval, [data-view-id=authzen], #authzenView",
    ).length ||
      (google && /\/challenge\/az\/?$/.test(path)))
  )
    return { phase: "device" }
  const user = all(
    profile
      ? profile.username
      : facebook
        ? "input[name=email]"
        : google
          ? "input#identifierId[name=identifier]"
          : "input#ap_email, input#ap_email_login",
  )
  const pass = all(
    profile
      ? profile.password
      : facebook
        ? "input[name=pass]"
        : google
          ? "input[name=Passwd]"
          : "input#ap_password",
  )
  const code = all(
    profile
      ? profile.code
      : facebook
        ? "input[name=approvals_code], input[autocomplete=one-time-code]"
        : google
          ? "input[name=totpPin], input[name=idvPin], input#totpPin, input#idvPin"
          : "input#auth-mfa-otpcode, input[name=otpCode]",
  )
  // Keep the catalog recipe when it still describes the complete step.
  // A replacement can supply missing roles, never override a conflicting
  // named control, reuse an editor or add a credential destination.
  const matchesLabel = (
    el: HTMLElement,
    labels?: string[],
    text = el.innerText,
  ) => {
    if (!labels) return true
    const label = el instanceof HTMLInputElement ? el.value : text
    return labels.some(
      (value) => value.toLowerCase() === label.trim().toLowerCase(),
    )
  }
  let recovered: SubmitControl | undefined
  let change: WebsiteView["loginChange"]
  if (command.recovery && !code.length && command.pendingPhase !== "code") {
    // Restrictions and explicit challenges above take priority. Until the
    // page settles, unfamiliar fields might be a replacement login form.
    if (document.readyState !== "complete")
      return command.action === "inspect" ? { phase: "checking" } : changed
    const policy = command.recovery
    const step = discover(
      policy,
      dom,
      { user, pass },
      !!command.followLogin,
      !!command.identifierSubmitted,
      isLoginPath,
    )
    if (step?.missing && !notices.some(Boolean))
      return { phase: "checking", entryPath: "/" }
    if (step?.link && !notices.some(Boolean))
      return { phase: "checking", entryPath: step.link }
    if (policy.linkOnly) return changed
    // An unchanged submit button cannot authorize a new destination.
    // Enforce this on every editor operation, including a direct open.
    if (step?.unmapped) {
      if (
        command.action !== "inspect" ||
        command.pendingPhase ||
        correction ||
        notices.some(Boolean)
      )
        return changed
      return { ...changed, loginChange: "unmapped" }
    }
    const selector = profile
      ? pass.length
        ? profile.signIn
        : profile.next
      : facebook
        ? "button[name=login], input[name=login]"
        : pass.length
          ? "#signInSubmit"
          : "#continue"
    const known = all(selector)
    if (
      step?.submit &&
      (!login ||
        !known.length ||
        !matchesLabel(
          step.submit,
          step.pass ? profile?.signInLabels : profile?.nextLabels,
        ) ||
        user[0] !== step.user ||
        pass[0] !== step.pass)
    ) {
      if (
        known.some((el) => el !== step.submit) ||
        (notices.some(Boolean) && !command.pendingPhase && !correction)
      )
        return changed
      if (!user.length && step.user) user.push(step.user)
      if (!pass.length && step.pass) pass.push(step.pass)
      recovered = step.submit
      change = policy.moved ? "location" : "form"
      login = true
    }
  }
  if (command.recoveredTarget && !recovered) return changed
  const fields = [...user, ...pass, ...code] as HTMLInputElement[]
  if (profile?.ai) {
    const unsupported: Snapshot = {
      phase: "unsupported",
      reason: "ai_challenge",
    }
    const prompt = dom.aiPrompt()
    if (prompt.blocked) return unsupported
    const passwords = all("input[type=password]")
    // An email alternative is a separate action. Never edit, submit, or
    // return a password field, even if it has the ID of an approved input.
    const choose = (
      buttons: HTMLElement[],
      phase: "aiEntry" | "aiEmail" | "aiCode",
      action: string,
    ): Snapshot => {
      const button = buttons[0]
      if (
        buttons.length !== 1 ||
        !(button instanceof HTMLButtonElement) ||
        button.closest("a,:disabled,[aria-disabled=true]") ||
        button.matches(
          "[form],[formaction],[formmethod],[formtarget],[popovertarget],[commandfor],[type=reset]",
        ) ||
        button.querySelector("input,a,button") ||
        (button.form && button.type !== "button") ||
        (button.form &&
          (button.form.hasAttribute("action") ||
            button.form.hasAttribute("target")))
      )
        return unsupported
      world.nodes ??= new WeakMap()
      const form = button.form
      if (form && !world.nodes.has(form))
        world.nodes.set(form, { id: crypto.randomUUID(), binding: "choice" })
      const binding = JSON.stringify([
        phase,
        form && world.nodes.get(form)?.id,
        form?.method,
        button.innerText,
        button.type,
        button.name,
        button.value,
        button.id,
        button.dataset.testid,
      ])
      let node = world.nodes.get(button)
      if (node?.binding !== binding) {
        node = { id: crypto.randomUUID(), binding }
        world.nodes.set(button, node)
      }
      if (command.action === "inspect") return { phase, stamp: node.id }
      if (command.action !== action || command.stamp !== node.id) return changed
      button.click()
      return { phase: "checking", confirmed: true }
    }
    if (passwords.length) {
      if (
        login &&
        profile.ai.oneTime &&
        passwords.length === 1 &&
        command.aiSubmitted &&
        !fields.length &&
        prompt.alternate.length
      )
        return choose(prompt.alternate, "aiCode", "sendCode")
      return { phase: "unsupported", reason: "ai_password" }
    }
    if (
      code.length &&
      (!command.aiSubmitted ||
        fields.length !== 1 ||
        !["text", "tel"].includes(fields[0].type) ||
        fields[0].matches(
          "[oninput],[onchange],[onkeyup],[onkeydown],[onpaste]",
        ))
    )
      return unsupported
    if (fields.length) {
      const form = fields[0].form
      if (home) {
        // Some products present a first-party sign-in dialog on their
        // clean home. Do not give an ordinary home form field access.
        const dialog = form?.closest(
          "dialog[open],[role=dialog][aria-modal=true]",
        )
        if (
          !profile.ai.modal ||
          !dialog ||
          !Array.from(
            dialog.querySelectorAll<HTMLElement>("h1,h2,h3,[role=heading]"),
          ).some(
            (el) =>
              visible(el) &&
              /^(?:log in|sign in|se connecter|connexion)$/i.test(
                el.innerText.trim(),
              ),
          )
        )
          return unsupported
        login = true
      }
      if (
        !login ||
        !form ||
        fields.length !== 1 ||
        fields[0].closest("form") !== form ||
        fields[0].hasAttribute("form") ||
        fields[0].matches(
          "[autocomplete~=new-password],[autocomplete~=current-password]",
        ) ||
        Array.from(form.elements).some(
          (el) =>
            el.matches(
              "[name*=redirect i],[name*=return i],[name=next i],[name=client_id i],[name=scope i],[name=password i]",
            ) ||
            (el !== fields[0] &&
              el.matches(
                "input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,select",
              )),
        )
      )
        return unsupported
    } else if (login || home) {
      if (unfinishedSensitive().length) return unsupported
      if (prompt.inbox || prompt.device) {
        if (!command.aiSubmitted || (prompt.inbox && prompt.device))
          return unsupported
        return { phase: prompt.inbox ? "aiInbox" : "device" }
      }
      if (prompt.email.length && (login || profile.ai.modal))
        return choose(prompt.email, "aiEmail", "chooseEmail")
      if (prompt.entry.length && (login || profile.ai.modal))
        return choose(prompt.entry, "aiEntry", "openLogin")
      if (
        prompt.guest ||
        (all(
          "input:not([type=hidden]):not([type=search]),form button[type=submit]",
        ).length &&
          login)
      )
        return unsupported
    }
  }
  if (profile?.steam) {
    // A segmented Guard code can submit on the last keypress, before the
    // owner has reviewed the step. Never open it as an ordinary editor.
    const guard = dom.steamGuard()
    if (guard === "code") return { phase: "unsupported", reason: "steam_guard" }
    // The starting page advertises mobile sign-in. Require a dedicated
    // confirmation prompt after an actual owner submission.
    if (guard === "phone") {
      if (
        !login ||
        !command.steamSubmitted ||
        fields.length ||
        unfinishedSensitive().length
      )
        return { phase: "unsupported", reason: "unknown" }
      return { phase: "device" }
    }
    if (login && fields.length) {
      const [account, password] = fields
      const label = (input: HTMLInputElement) => {
        const labels = Array.from(input.labels ?? []).filter(visible)
        return labels.length === 1 ? labels[0].innerText.trim() : ""
      }
      if (
        user.length !== 1 ||
        pass.length !== 1 ||
        !/^(?:Sign in with account name|Se connecter avec un nom de compte)$/i.test(
          label(account),
        ) ||
        !/^(?:Password|Mot de passe)$/i.test(label(password)) ||
        !account.form ||
        account.form.hasAttribute("method") ||
        account.form.hasAttribute("action")
      )
        return changed
    }
  }
  if (
    profile &&
    login &&
    unfinishedSensitive().some((el) => !fields.includes(el as HTMLInputElement))
  )
    return { phase: "unsupported", reason: "challenge" }
  let rejection: Snapshot | undefined
  if (login) {
    // Only an explicit refusal counts. Do not assemble one from unrelated
    // notices, a help question, or a conditional recovery suggestion.
    // Page-wide restrictions always stop the flow. For Steam and AI, only an
    // inline error from the actual sign-in panel can spend an attempt.
    const refusalNotices =
      profile?.steam || profile?.ai
        ? notices.filter(
            (_, i) => fields[0] && alerts[i].closest("form") === fields[0].form,
          )
        : notices
    const statements = refusalNotices.flatMap((text) =>
      text
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => !/\?|\b(?:if|si)\b/i.test(sentence)),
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
        /(?:wrong|incorrect|invalid) password|password (?:that |you |you've |entered |is |was )*(?:incorrect|invalid)|mot de passe (?:que vous avez saisi |est )*(?:incorrect|invalide|erroné)/i,
      ],
      [
        "identifier",
        /couldn'?t find your google account|(?:we )?(?:cannot|can'?t|couldn'?t) find (?:your|an) account(?: with that (?:e-?mail(?: address)?|phone number|mobile number))?|(?:email|phone number|mobile number)(?: address)? (?:you entered )?(?:isn'?t|is not) (?:connected|associated|registered)(?: (?:to|with) (?:an|your) account)?|(?:impossible de trouver|aucun) (?:votre |un )?compte/i,
      ],
    ]
    for (const statement of statements) {
      // A help or warning sentence containing "incorrect password"
      // does not say the submitted password was refused.
      const message = statement
        .toLowerCase()
        .replace(/[.!]+$/, "")
        .replace(/^(?:error|erreur)\s*:\s*/, "")
        .trim()
      const generic = message.replace(/^(?:the|your|le|votre) /, "")
      for (const [reason, pattern] of errors) {
        const exact =
          reason &&
          profile?.errors?.[
            reason as keyof NonNullable<LoginFields["errors"]>
          ]?.some(
            (value) => message === value.toLowerCase().replace(/[’]/g, "'"),
          )
        if (!exact && pattern.exec(generic)?.[0] !== generic) continue
        if (
          (rejection && rejection.reason !== reason) ||
          (code.length &&
            reason !== "invalid_code" &&
            reason !== "expired_code") ||
          (pass.length && !user.length && reason === "identifier")
        )
          return { phase: "unsupported", reason: "unknown" }
        rejection = { phase: "rejected", reason }
      }
    }
  }
  // Only the refusal that opened this correction can linger while the
  // owner edits. Restrictions and foreign destinations always win.
  if (
    rejection &&
    command.action !== "inspect" &&
    rejection.reason !== correction?.reason
  )
    return changed
  if (!fields.length) {
    if (rejection) return rejection
    if (
      login &&
      command.outlook &&
      all("#tilesHolder, #otherTile, #accountList, [data-testid=accountPicker]")
        .length
    ) {
      // Only the provider's "use another account" action is eligible.
      // Do not expose account tiles, names or email addresses to control.
      const choices = all("#otherTile")
      const other = choices[0]
      if (
        choices.length !== 1 ||
        !other.matches("div[role=button],button[type=button]") ||
        other.closest("a,form,[aria-disabled=true],:disabled") ||
        other.querySelector("a,input,button") ||
        !/^(?:use another account|utiliser un autre compte)$/i.test(
          other.innerText.trim(),
        )
      )
        return { phase: "unsupported", reason: "account_picker" }
      world.nodes ??= new WeakMap()
      const binding = JSON.stringify([
        other.tagName,
        other.innerText,
        other.getAttribute("role"),
      ])
      let node = world.nodes.get(other)
      if (node?.binding !== binding) {
        node = { id: crypto.randomUUID(), binding }
        world.nodes.set(other, node)
      }
      if (command.action === "inspect")
        return { phase: "accountPicker", stamp: node.id }
      if (command.action !== "enterEmail" || command.stamp !== node.id)
        return changed
      other.click()
      return { phase: "checking", confirmed: true }
    }
    if (login && profile?.device && all(profile.device).length) {
      const numbers = all("#idRichContext_DisplaySign")
      if (numbers.length > 1)
        return { phase: "unsupported", reason: "challenge" }
      const [number] = numbers
      if (!number || !command.outlook) return { phase: "device" }
      const rect = number.getBoundingClientRect()
      if (
        !/^\d{2,3}$/.test(number.innerText.trim()) ||
        rect.width > 320 ||
        rect.height > 160
      )
        return { phase: "unsupported", reason: "challenge" }
      return {
        phase: "device",
        clip: {
          x: rect.x + scrollX,
          y: rect.y + scrollY,
          width: rect.width,
          height: rect.height,
          scale: 1,
        },
      }
    }
    if (
      login &&
      command.outlook &&
      all(
        "#KmsiDescription, #KmsiCheckboxField, #idDiv_KMSI_Description, #kmsiTitle",
      ).length
    ) {
      // Outlook asks the owner whether this browser may stay signed in.
      // Never infer consent from a generic Microsoft Next or Accept button.
      const yes = all("#idSIButton9, #acceptButton")
      const no = all("#idBtn_Back")
      const form = (yes[0] as HTMLInputElement | undefined)?.form
      const label = (el: HTMLElement) =>
        (el instanceof HTMLInputElement ? el.value : el.innerText).trim()
      if (
        yes.length !== 1 ||
        no.length !== 1 ||
        !form ||
        (no[0] as HTMLInputElement).form !== form ||
        !/^(?:yes|oui)$/i.test(label(yes[0])) ||
        !/^(?:no|non)$/i.test(label(no[0])) ||
        !/stay signed in\s*\?|rester connect[ée](?:\(e\))?\s*\?/i.test(
          form.innerText,
        ) ||
        form.method !== "post" ||
        new URL(form.action).origin !== location.origin ||
        new URL(form.action).search ||
        new URL(form.action).hash ||
        new URL(form.action).username ||
        new URL(form.action).password ||
        !/^\/(?:common\/)?kmsi\/?$/i.test(new URL(form.action).pathname) ||
        all(
          "input[type=password],input[autocomplete=username],input[autocomplete=one-time-code]",
        ).length ||
        [yes[0], no[0]].some(
          (el) =>
            !el.matches("button, input[type=submit], input[type=button]") ||
            el.matches(
              ":disabled, [aria-disabled=true], [type=reset], [formaction], [formmethod], [formtarget]",
            ),
        ) ||
        !["", "_self"].includes(
          (
            form.target ||
            document.querySelector<HTMLBaseElement>("base[target]")?.target ||
            ""
          ).toLowerCase(),
        )
      )
        return changed
      world.nodes ??= new WeakMap()
      const binding = JSON.stringify([
        form.action,
        form.target,
        form.method,
        form.noValidate,
        document.querySelector<HTMLBaseElement>("base[target]")?.target,
        ...[yes[0], no[0]].map((el) => {
          const control = el as HTMLInputElement | HTMLButtonElement
          return [
            control.name,
            control.type,
            control.value,
            label(el),
            control.formNoValidate,
          ]
        }),
      ])
      const stamp = [form, yes[0], no[0]]
        .map((el) => {
          let node = world.nodes!.get(el)
          if (node?.binding !== binding) {
            node = { id: crypto.randomUUID(), binding }
            world.nodes!.set(el, node)
          }
          return node.id
        })
        .join("/")
      if (command.action === "inspect") return { phase: "persistence", stamp }
      if (
        (command.action !== "stay" && command.action !== "once") ||
        command.stamp !== stamp
      )
        return changed
      const button = command.action === "stay" ? yes[0] : no[0]
      button.click()
      return { phase: "checking", confirmed: true }
    }
    if (home && accountReady()) return { phase: "account" }
    // A first-party shell can finish loading before its sign-in controls
    // or authenticated header arrive. Never interpret a blank shell as success.
    if (profile && (home || login)) return { phase: "checking" }
    return document.readyState === "complete"
      ? { phase: "unsupported", reason: "unknown" }
      : { phase: "checking" }
  }
  const trackRefusal = profile?.steam || profile?.ai
  const phase = code.length
    ? "code"
    : pass.length
      ? user.length
        ? "credentials"
        : "password"
      : "username"
  // Only a read of the submitted document can observe disabled controls.
  // Verify the complete live binding below before treating them as busy.
  const watchingSubmission =
    command.action === "inspect" &&
    command.pendingPhase === phase &&
    !!command.pendingTarget
  if (
    !login ||
    user.length > 1 ||
    pass.length > 1 ||
    code.length > 1 ||
    (code.length && fields.length !== 1) ||
    fields.some(
      (el) =>
        el.readOnly ||
        (el.disabled && !watchingSubmission) ||
        (el === pass[0]
          ? el.type !== "password"
          : !["text", "email", "tel", "number"].includes(el.type)),
    )
  )
    return changed
  const button = profile
    ? code.length
      ? profile.verify
      : pass.length
        ? profile.signIn
        : profile.next
    : facebook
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
  if (!button) return changed
  const labels = code.length
    ? profile?.verifyLabels
    : pass.length
      ? profile?.signInLabels
      : profile?.nextLabels
  if (profile && !labels?.length) return changed
  // A site may replace the text on the submitted button with a spinner.
  // Retain its binding only while observing that same disabled button.
  const buttonText = (el: HTMLElement) =>
    watchingSubmission &&
    world.submission?.submit === el &&
    world.submission.submit.disabled
      ? world.submission.label
      : el.innerText
  const buttons = recovered
    ? [recovered]
    : Array.from(document.querySelectorAll<HTMLElement>(button)).filter(
        (el): el is SubmitControl => {
          if (!el.matches("button, input[type=submit]")) return false
          if (!matchesLabel(el, labels, buttonText(el))) return false
          if (visible(el)) return true
          const wrapper = el.closest(".a-button")
          return (
            !profile &&
            !facebook &&
            !google &&
            el.matches("input.a-button-input[type=submit]") &&
            el.getClientRects().length > 0 &&
            getComputedStyle(el).visibility === "visible" &&
            !!wrapper &&
            visible(wrapper) &&
            !!wrapper.querySelector(".a-button-text")
          )
        },
      )
  const form = fields[0].form
  // Facebook's new form pairs a visible scripted action with a hidden
  // native submit. Check the native owner and destination as usual, but
  // only ever activate the visible action the site supplies.
  let facebookAction: HTMLElement | undefined
  if (facebook && phase === "credentials" && form) {
    const loginLabel = /^(?:log in|se connecter)$/i
    const actions = Array.from(
      form.querySelectorAll<HTMLDivElement>("div[role=button]"),
    ).filter(
      (el) =>
        loginLabel.test(el.innerText.trim()) ||
        loginLabel.test(el.getAttribute("aria-label")?.trim() ?? ""),
    )
    if (actions.length) {
      const blocked = (el: HTMLElement) =>
        el.closest("[hidden],[inert],[aria-hidden=true i]") ||
        el.parentElement?.closest("[aria-disabled=true i],:disabled") ||
        (!watchingSubmission && el.matches("[aria-disabled=true i],:disabled"))
      if (
        buttons.length ||
        actions.length !== 1 ||
        !/^\/login\/?$/.test(path) ||
        form.id !== "login_form" ||
        form.action !== url ||
        form.method !== "post" ||
        fields.some(
          (el) =>
            el.closest("form") !== form ||
            el.hasAttribute("form") ||
            blocked(el),
        )
      )
        return changed
      const action = actions[0]
      const box = action.getBoundingClientRect()
      const overrides =
        "[form],[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate]"
      if (
        action.getAttribute("tabindex") !== "0" ||
        action.closest("form") !== form ||
        action.innerText.trim().toLowerCase() !==
          action.getAttribute("aria-label")?.trim().toLowerCase() ||
        !visible(action) ||
        box.width <= 1 ||
        box.height <= 1 ||
        box.right <= 0 ||
        box.left >= innerWidth ||
        box.bottom + scrollY <= 0 ||
        getComputedStyle(action).pointerEvents === "none" ||
        blocked(action) ||
        action.matches(
          `${overrides},[disabled],[aria-labelledby],[aria-haspopup],[popovertarget],[commandfor]`,
        ) ||
        action.parentElement?.closest(
          "a,button,label,[role=button],[role=link]",
        ) ||
        action.querySelector(
          "a,button,input,select,textarea,[role=button],[role=link]",
        )
      )
        return changed
      const other = Array.from(form.elements).filter(
        (el) =>
          el !== user[0] &&
          el !== pass[0] &&
          !el.matches("input[type=hidden]:not([name=email],[name=pass])"),
      )
      const native = other[0]
      if (
        other.length !== 1 ||
        !(native instanceof HTMLInputElement) ||
        native.type !== "submit" ||
        native.name ||
        native.closest("form") !== form ||
        !native.closest("[hidden]") ||
        visible(native) ||
        native.matches(`${overrides},:disabled,[aria-disabled=true i]`) ||
        // Image submitters are excluded from form.elements.
        form.querySelector("input[type=image]") ||
        document.querySelector("input[type=image][form=login_form]")
      )
        return changed
      facebookAction = action
      buttons.push(native)
    }
  }
  const submit = buttons[0]
  const sameSiteAction = (value: string) => {
    const target = new URL(value, url)
    if (target.origin !== location.origin || target.username || target.password)
      return false
    if (facebook && phase === "credentials" && command.recovery)
      return command.recovery.targets.includes(target.pathname)
    if (!profile || target.href === url) return true
    return (
      !target.search &&
      !target.hash &&
      !!profile.submitPaths?.includes(target.pathname)
    )
  }
  const detached =
    profile?.scripted &&
    phase !== "code" &&
    profile.detached?.includes(phase) &&
    submit?.type === "button"
  // Native form submission inherits the first base target when neither
  // control sets one. The owner is reviewing only the tracked top frame.
  const defaultTarget =
    document.querySelector<HTMLBaseElement>("base[target]")?.target
  if (
    buttons.length !== 1 ||
    fields.some((field) => field.form !== form) ||
    submit.type === "reset" ||
    (profile?.ai &&
      (submit.closest("form") !== form ||
        submit.closest("a") ||
        submit.hasAttribute("formnovalidate"))) ||
    ((profile?.steam || profile?.ai) &&
      submit.matches("[formaction],[formmethod],[formtarget],[form]")) ||
    (submit.hasAttribute("form") && !submit.form) ||
    ((submit.form || correction || (!google && !detached)) &&
      submit.form !== form) ||
    (profile && !form && !detached) ||
    !["", "_self"].includes(
      (submit.formTarget || form?.target || defaultTarget || "").toLowerCase(),
    ) ||
    (form &&
      (submit.formMethod || form.method).toLowerCase() !== "post" &&
      (submit.type === "submit" || !google) &&
      !(
        profile?.scripted &&
        (!form.hasAttribute("method") ||
          (profile.ai?.dialog &&
            form.method === "dialog" &&
            !form.hasAttribute("action"))) &&
        !submit.hasAttribute("formmethod")
      )) ||
    (form && !sameSiteAction(form.action)) ||
    (submit.hasAttribute("formaction") && !sameSiteAction(submit.formAction))
  )
    return changed
  const roles = fields.map((el) =>
    el === pass[0] ? "password" : el === code[0] ? "code" : "username",
  )
  world.nodes ??= new WeakMap()
  const ids = world.nodes
  const identity = (el: HTMLElement) => {
    // Keep form destinations in the isolated world. A changed destination
    // or repurposed input invalidates the opaque control identity too.
    const binding =
      el === form
        ? JSON.stringify([
            form.action,
            form.method,
            form.target,
            form.noValidate,
          ])
        : el === submit
          ? JSON.stringify([
              submit.formAction,
              submit.formMethod,
              submit.formTarget,
              submit.formNoValidate,
              submit.type,
              submit.name,
              submit.value,
              profile || recovered ? buttonText(submit) : undefined,
              submit.getAttribute("aria-label"),
              submit.form === form,
            ])
          : el === facebookAction
            ? JSON.stringify([el.innerText, el.getAttribute("aria-label")])
            : JSON.stringify([
                el.getAttribute("name"),
                el.getAttribute("type"),
                el.getAttribute("autocomplete"),
              ])
    let node = ids.get(el)
    if (node?.binding !== binding) {
      node = { id: crypto.randomUUID(), binding }
      ids.set(el, node)
    }
    return node.id
  }
  const controls: HTMLElement[] = [...fields, submit]
  if (form) controls.push(form)
  if (facebookAction) controls.push(facebookAction)
  const target = controls.map(identity).join("/")
  if (
    recovered &&
    command.action !== "inspect" &&
    command.recoveredTarget !== target
  )
    return changed
  const stamp = () =>
    target + "/" + fields.findIndex((el) => el === document.activeElement)
  if (
    (correction && correction.target !== target) ||
    (command.stage && command.stage !== phase) ||
    (command.stamp && command.stamp !== stamp())
  )
    return changed
  // A site can clear its last error only after submission. Require the
  // original error slot to become empty while the same form is busy.
  // A replaced, obscured or merely reworded message is inconclusive.
  const formBusy = () =>
    submit.disabled || fields.every((field) => field.disabled)
  // A hidden message cannot prove a refusal, but revealing a retained
  // error on the next submission cannot prove a new refusal either.
  const inlineNotices = () =>
    trackRefusal
      ? Array.from(
          document.querySelectorAll<HTMLElement>(profile.alerts),
        ).filter((el) => el.closest("form") === form && el.textContent?.trim())
      : []
  const noticeCleared = () => {
    const notice = world.submission?.notice
    // Re-read after the click too. The site can move the same warning
    // into a new alert in the submit handler without ever clearing it.
    return (
      trackRefusal &&
      world.submission?.submit === submit &&
      notice?.isConnected &&
      notice.closest("form") === form &&
      !notice.textContent?.trim() &&
      formBusy() &&
      !inlineNotices().length
    )
  }
  if (
    watchingSubmission &&
    (submit.disabled ||
      submit.matches("[aria-disabled=true i]") ||
      facebookAction?.matches("[aria-disabled=true i]") ||
      fields.some((field) => field.matches(":disabled,[aria-disabled=true i]")))
  ) {
    if (
      command.pendingTarget !== target ||
      [...fields, facebookAction ?? submit].some((el) => {
        if (
          el.parentElement?.closest("[inert],[aria-disabled=true i],:disabled")
        )
          return true
        const rect = el.getBoundingClientRect()
        const top = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        )
        return !el.contains(top)
      })
    )
      return changed
    return {
      phase: "checking",
      stamp: target,
      ...(!rejection && noticeCleared() && { visibleRefusal: false }),
    }
  }
  const validate = !form?.noValidate && !submit.formNoValidate
  const emailOnly = validate && user.length && fields[0].type === "email"
  const base: Snapshot = {
    phase,
    identifier: emailOnly ? "email" : (profile?.identifier ?? "email_or_phone"),
  }
  if (command.action === "inspect") {
    if (!rejection)
      return { ...base, stamp: target, ...(change && { loginChange: change }) }
    if (
      !form ||
      submit.form !== form ||
      (profile?.ai && rejection.reason === "expired_code")
    )
      return { ...rejection, stamp: target }
    return {
      ...rejection,
      temporary: !!recovered,
      correctionStage: phase,
      stamp: target,
      identifier: base.identifier,
    }
  }
  const index = fields.findIndex((el) => el === document.activeElement)
  const failed =
    correction?.reason === "identifier"
      ? user[0]
      : correction?.reason === "password"
        ? pass[0]
        : code[0]
  if (command.action === "editor") {
    if (correction?.focus) {
      world.edits = new Map()
      const field = (failed ?? fields[0]) as HTMLInputElement
      field.focus({ preventScroll: true })
      if (document.activeElement !== field) return changed
      field.select()
    } else if (index < 0) fields[0].focus({ preventScroll: true })
  }
  if (command.action === "commit") {
    if (correction && (!corrected || !fields.includes(corrected)))
      return { ...base, error: "correction_required" }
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
    // A provider can submit a code from its input listener. Notify it
    // only on the owner's explicit Verify, never when typing or pasting.
    const notifyCode = profile?.ai && code.length && !command.codeNotified
    if (
      !notifyCode &&
      (submit.disabled || submit.getAttribute("aria-disabled") === "true")
    )
      return changed
    let previousRefusal = !!rejection
    if (trackRefusal) {
      const inline = correction ? inlineNotices() : []
      previousRefusal ||= inline.length > 0
      world.submission = {
        submit,
        label: submit.innerText,
        notice: inline.length === 1 ? inline[0] : undefined,
      }
    }
    // A client-rendered form may leave the method unspecified. Prevent
    // a native GET if its JavaScript handler is missing or fails.
    const preventGet = (event: Event) => event.preventDefault()
    const scripted = form && form.method !== "post" && profile?.scripted
    if (scripted) form.addEventListener("submit", preventGet, true)
    try {
      if (notifyCode && form) {
        // Never let an input listener submit (now or on a timer). Only
        // the revalidated click below gets a single native submission.
        // Release the guard on the next owner action, including a trusted
        // key or pointer event after handover to the full desktop viewer.
        world.codeGuard?.release()
        let permit = false
        const onSubmit = (event: SubmitEvent) => {
          if (event.target !== form) return
          if (scripted) event.preventDefault()
          if (
            !permit ||
            form.action !== url ||
            (event.submitter && event.submitter !== submit) ||
            submit.matches("[formaction],[formmethod],[formtarget],[form]")
          ) {
            event.preventDefault()
            event.stopImmediatePropagation()
          }
          permit = false
        }
        const release = () => {
          window.removeEventListener("submit", onSubmit, true)
          window.removeEventListener("keydown", manual, true)
          window.removeEventListener("pointerdown", manual, true)
          if (world.codeGuard?.release === release) delete world.codeGuard
        }
        const manual = (event: Event) => {
          if (event.isTrusted) release()
        }
        world.codeGuard = {
          release,
          activate(button) {
            if (button !== submit || button.form !== form) return false
            permit = true
            try {
              button.click()
            } finally {
              permit = false
            }
            return true
          },
        }
        window.addEventListener("submit", onSubmit, true)
        window.addEventListener("keydown", manual, true)
        window.addEventListener("pointerdown", manual, true)
        fields[0].dispatchEvent(
          new InputEvent("input", { bubbles: true, composed: true }),
        )
        // Give the site a task to process the edit, and allow a bounded
        // wait for validation only while the original button is disabled.
        const until = performance.now() + 500
        do {
          await new Promise((resolve) => window.setTimeout(resolve, 16))
        } while (
          submit.isConnected &&
          performance.now() < until &&
          (submit.disabled || submit.getAttribute("aria-disabled") === "true")
        )
        return provider(
          name,
          url,
          home,
          { ...command, codeNotified: true },
          dom,
          discover,
          isLoginPath,
        )
      } else if (command.codeNotified) {
        if (!world.codeGuard?.activate(submit)) return changed
      } else {
        const action = facebookAction ?? submit
        action.click()
      }
      delete world.edits
    } finally {
      if (scripted) form.removeEventListener("submit", preventGet, true)
    }
    return {
      phase: "checking",
      confirmed: true,
      visibleRefusal: previousRefusal && !noticeCleared(),
      stamp: target,
    }
  }
  function layout() {
    const rects = fields.map((el) => el.getBoundingClientRect())
    const left = Math.min(...rects.map((r) => r.left)),
      right = Math.max(...rects.map((r) => r.right))
    const top = Math.min(...rects.map((r) => r.top)),
      bottom = Math.max(...rects.map((r) => r.bottom))
    // Both dimensions are multiples of 24. Integer clip dimensions keep the
    // decoded image exactly 480 × 216 without halving a slightly wide field.
    const units = Math.ceil(
      Math.max(24, (right - left + 12) / 20, (bottom - top + 12) / 9),
    )
    // Chrome truncates fractional pixels after converting to float. Round
    // the factor upward so e.g. 234 × (24 / 26) doesn't decode as 215px.
    const scale = Math.min(1, (24 / units) * 1.000001)
    const clip = {
      x: Math.max(0, Math.round(scrollX + (left + right - 20 * units) / 2)),
      y: Math.max(0, Math.round(scrollY + (top + bottom - 9 * units) / 2)),
      width: 20 * units,
      height: 9 * units,
      scale,
    }
    // A floating label can sit in the extra top padding. Only remove that
    // space for a single line of known height, never the line or its edges.
    // Leave overlapping boxes intact for the viewer's rejection checks.
    const [a, b] = rects
    const overlap =
      b &&
      a.left < b.right &&
      b.left < a.right &&
      a.top < b.bottom &&
      b.top < a.bottom
    const lineBox = (r: DOMRect, i: number) => {
      const el = fields[i]
      const css = getComputedStyle(el)
      const top = parseFloat(css.paddingTop)
      const bottom = parseFloat(css.paddingBottom)
      const line = Math.max(
        parseFloat(css.lineHeight),
        parseFloat(css.fontSize) * 1.25,
      )
      const space =
        r.height -
        top -
        bottom -
        parseFloat(css.borderTopWidth) -
        parseFloat(css.borderBottomWidth)
      if (
        !overlap &&
        css.writingMode === "horizontal-tb" &&
        css.transform === "none" &&
        Math.abs(el.offsetHeight - r.height) < 1 &&
        top - bottom >= 10 &&
        bottom >= 4 &&
        space >= line
      ) {
        const trim = top - bottom
        return new DOMRect(r.x, r.y + trim, r.width, r.height - trim)
      }
      return r
    }
    const controls = rects.map(lineBox).map((r, i) => ({
      id: roles[i],
      role: roles[i],
      label:
        roles[i] === "password"
          ? "Password"
          : roles[i] === "code"
            ? "Verification code"
            : base.identifier === "email"
              ? "Email"
              : base.identifier === "email_or_username"
                ? "Email or username"
                : base.identifier === "username"
                  ? "Username"
                  : base.identifier === "phone"
                    ? "Phone"
                    : "Email or phone",
      focused: document.activeElement === fields[i],
      x: (scrollX + r.x - clip.x) * scale,
      y: (scrollY + r.y - clip.y) * scale,
      width: r.width * scale,
      height: r.height * scale,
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
      (e.type === "key" &&
        (/^[^\p{C}]$/u.test(key) || key === "Backspace" || key === "Delete"))
    ) {
      const field = fields[index]
      // Focus, cursor movement and ineffective edits do not permit a retry.
      const before =
        correction && (!failed || field === failed) && !world.edits?.has(field)
          ? field.value
          : undefined
      if (profile?.ai && code.length) {
        // setRangeText edits the native field without firing an input
        // event. Keep the value in Chrome and preserve normal selection.
        let start = field.selectionStart!
        let end = field.selectionEnd!
        const deleting = key === "Backspace" || key === "Delete"
        if (deleting && start === end) {
          if (key === "Backspace") start = Math.max(0, start - 1)
          else end = Math.min(field.value.length, end + 1)
        }
        const value = deleting ? "" : e.type === "paste" ? e.text! : key
        if (
          field.maxLength < 0 ||
          field.value.length - (end - start) + value.length <= field.maxLength
        )
          field.setRangeText(value, start, end, "end")
      } else if (key === "Backspace" || key === "Delete")
        document.execCommand(key === "Backspace" ? "delete" : "forwardDelete")
      else
        document.execCommand(
          "insertText",
          false,
          e.type === "paste" ? e.text : key,
        )
      if (before !== undefined && field.value !== before && world.edits) {
        const salt = crypto.randomUUID()
        world.edits.set(field, {
          salt,
          initial: await fingerprint(salt, before),
        })
      }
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
const choicePhase = new Map([
  ["stay", "persistence"],
  ["once", "persistence"],
  ["enterEmail", "accountPicker"],
  ["openLogin", "aiEntry"],
  ["chooseEmail", "aiEmail"],
  ["sendCode", "aiCode"],
])
const choicePhases = new Set(choicePhase.values())
export class DesktopGuide {
  private socket?: CdpSocket
  private displayed?: {
    generation: string
    stamp: string
    url: string
    loader: string
    phase: string
  }
  private refused?: {
    loader: string
    url: string
    reason: string
    target?: string
  }
  private pending?: {
    phase: string
    url: string
    loader: string
    target: string
    visibleRefusal: boolean
  }
  private correction?: {
    stage: string
    loader: string
    url: string
    field: Correction
  }
  private choice?: { phase: string; loader: string; url: string; stamp: string }
  private choicesSent = new Set<string>()
  private steamSubmitted = false
  private aiSubmitted = false
  private canFollowLogin = true
  private checkedHome = false
  private identifierSubmitted = false
  private candidate?: { key: string; seen: number }
  private recovered?: { loader: string; url: string; target: string }
  private active = false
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
    if (this.closed || !this.current() || this.active) return changed
    if (cmd.action === "discardEditor") {
      this.displayed = undefined
      return {}
    }
    const choose = choicePhase.get(String(cmd.action))
    const retry = cmd.action === "retry"
    const inspect = cmd.action === "inspect" || retry
    this.active = true
    try {
      // A fresh bridge after VNC may only preview the tracked landing page.
      // Never rediscover fields, select an account or submit another form.
      if (cmd.action === "review") {
        const result = await checkLanding(this.site, this.port, this.target)
        if (!this.current() || this.closed) return changed
        if (typeof result === "string") return { error: result }
        return {
          phase: "account",
          generation: result.generation,
          image: result.image,
        }
      }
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
      if (
        !inspect &&
        !choose &&
        !["frame", "editor", "input", "commit"].includes(String(cmd.action))
      )
        return changed
      const frame = await this.frame(socket)
      if (frame.url === "about:blank" && inspect) return { phase: "checking" }
      const url = new URL(frame.url)
      const home = loginLanding(this.site, frame.url) === "home"
      const formAllowed = loginFormAllowed(this.site, frame.url)
      const recovery = recoveryPolicy(
        this.site,
        url,
        this.checkedHome && this.canFollowLogin,
      )
      if (
        inspect &&
        !home &&
        !formAllowed &&
        !recovery &&
        (frame.url === this.site.entry ||
          (this.site.id === "outlook" &&
            url.origin === "https://login.microsoftonline.com" &&
            url.pathname === "/common/federation/oauth2msa") ||
          (url.origin === this.site.origin &&
            this.site.fields &&
            !this.site.fields.ai &&
            this.site.paths.includes(url.pathname) &&
            !this.site.login?.some(
              (rule) =>
                rule.origin === url.origin && rule.path.test(url.pathname),
            )))
      )
        return { phase: "checking" }
      if (url.username || url.password || (!home && !formAllowed && !recovery))
        return { phase: "unsupported", reason: "destination", refused: true }
      if (!inspect || retry) this.canFollowLogin = false
      if (
        !inspect &&
        this.recovered &&
        (frame.loaderId !== this.recovered.loader ||
          frame.url !== this.recovered.url)
      )
        return changed
      const action: Action = {
        action: inspect ? "inspect" : String(cmd.action),
        profile: this.site.fields,
        formAllowed,
        recovery,
        followLogin:
          !cmd.finalCheck &&
          this.canFollowLogin &&
          !this.pending &&
          !this.correction,
        identifierSubmitted: this.identifierSubmitted,
        recoveredTarget: !inspect ? this.recovered?.target : undefined,
        steamSubmitted: this.steamSubmitted,
        aiSubmitted: this.aiSubmitted,
        pendingPhase: this.pending?.phase,
        pendingTarget:
          cmd.action === "inspect" &&
          this.pending?.loader === frame.loaderId &&
          this.pending.url === frame.url
            ? this.pending.target
            : undefined,
        outlook: this.site.id === "outlook" || this.site.id === "outlook-work",
      }
      const last = this.displayed
      if (choose) {
        const expected = this.choice
        this.choice = undefined
        if (
          !expected ||
          expected.phase !== choose ||
          expected.loader !== frame.loaderId ||
          expected.url !== frame.url
        )
          return changed
        action.stamp = expected.stamp
      } else if (!inspect && cmd.action !== "editor") {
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
        if (cmd.action === "commit") this.displayed = undefined
      } else if (cmd.action === "editor") action.stage = String(cmd.stage)
      const correction = this.correction
      if (!inspect) {
        if (correction) {
          if (
            correction.loader !== frame.loaderId ||
            correction.url !== frame.url ||
            correction.stage !== action.stage
          )
            return changed
          action.correction = correction.field
        } else if (this.pending) return changed
      }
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
          functionDeclaration: `function(name,url,home,command){return (${provider.toString()})(name,url,home,command,(${loginElements.toString()})(command.profile),${discoverLogin.toString()},${loginPath.toString()})}`,
          awaitPromise: true,
          returnByValue: true,
          arguments: [this.site.name, frame.url, home, action].map((value) => ({
            value,
          })),
        },
      )) as { result: { value: Snapshot }; exceptionDetails?: unknown }
      if (exceptionDetails || !result.value) return changed
      const {
        clip,
        stamp,
        visibleRefusal,
        correctionStage,
        entryPath,
        temporary,
        ...view
      } = result.value
      if (inspect && !retry) {
        // Let a loading shell settle before following a link or reporting a
        // changed form. Every observation must describe the same document.
        if (entryPath || view.loginChange) {
          const key = JSON.stringify([
            frame.loaderId,
            frame.url,
            entryPath,
            view.loginChange,
            stamp,
          ])
          if (this.candidate?.key !== key) {
            this.candidate = { key, seen: Date.now() }
            return { phase: "checking" }
          }
          if (Date.now() - this.candidate.seen < 300)
            return { phase: "checking" }
          const live = await this.frame(socket)
          if (
            !this.current() ||
            this.closed ||
            live.loaderId !== frame.loaderId ||
            live.url !== frame.url
          )
            return changed
          if (entryPath) {
            if (!action.followLogin || !recovery) return changed
            // A 404/410 may only consult the catalog's own public home
            // page once. Only an observed, clean sign-in link can leave it.
            if (entryPath === "/") {
              if (this.checkedHome || !recovery.original) return changed
              if (!recovery.root) return { ...changed, loginChange: "location" }
              this.checkedHome = true
            } else {
              if (
                (!recovery.original && !recovery.linkOnly) ||
                !loginPath(entryPath) ||
                (this.checkedHome &&
                  entryPath === new URL(this.site.entry).pathname)
              )
                return changed
              this.canFollowLogin = false
            }
            const nav = (await socket.call("Page.navigate", {
              url: this.site.origin + entryPath,
            })) as { errorText?: string }
            return {
              ...(nav.errorText ? changed : { phase: "checking" as const }),
              loginChange: "location",
            }
          }
          if (stamp)
            this.recovered = {
              loader: frame.loaderId,
              url: frame.url,
              target: stamp,
            }
        } else {
          this.candidate = undefined
          if (!correction && view.phase !== "rejected")
            this.recovered = undefined
        }
      }
      if (choose) {
        if (!view.confirmed)
          return { ...changed, reason: view.reason ?? "changed" }
        this.choicesSent.add(choose)
        return { phase: "checking" }
      }
      if (
        inspect &&
        !retry &&
        view.phase &&
        choicePhases.has(view.phase) &&
        stamp
      ) {
        if (this.choicesSent.has(view.phase)) return { phase: "checking" }
        this.choice = {
          phase: view.phase,
          loader: frame.loaderId,
          url: frame.url,
          stamp,
        }
        this.pending = undefined
        return { phase: view.phase }
      }
      if (retry) {
        // A user may leave the refusal open while the site changes its
        // instructions. A retry cannot dismiss a lockout or a new challenge.
        const prior = this.refused
        this.refused = undefined
        if (view.phase === "unsupported") return view
        if (
          !prior ||
          view.phase !== "rejected" ||
          view.reason !== prior.reason ||
          frame.loaderId !== prior.loader ||
          frame.url !== prior.url ||
          stamp !== prior.target
        )
          return changed
        const observed = await this.frame(socket)
        if (
          !this.current() ||
          this.closed ||
          observed.loaderId !== prior.loader ||
          observed.url !== prior.url
        )
          return changed
        this.displayed = undefined
        this.pending = undefined
        this.correction = undefined
        const nav = (await socket.call("Page.navigate", {
          url: this.site.entry,
        })) as { errorText?: string }
        if (nav.errorText) return changed
        // A fresh attempt can legitimately show the picker again. The
        // preceding document's selections and receipts cannot be reused.
        this.choice = undefined
        this.choicesSent.clear()
        this.steamSubmitted = false
        this.aiSubmitted = false
        this.recovered = undefined
        this.identifierSubmitted = false
        return { phase: "checking" }
      }
      if (cmd.action === "commit") {
        if (view.phase !== "checking" || !view.confirmed || !stamp)
          return view.phase === last?.phase && view.error
            ? view
            : { ...changed, reason: view.reason ?? "changed" }
        this.refused = undefined
        if (last?.phase === "username") this.identifierSubmitted = true
        if (this.site.fields?.ai && last?.phase === "username")
          this.aiSubmitted = true
        this.steamSubmitted =
          this.site.fields?.steam === true && last?.phase === "credentials"
        this.pending = {
          phase: last!.phase,
          url: frame.url,
          loader: frame.loaderId,
          target: stamp,
          visibleRefusal: !!visibleRefusal,
        }
        this.correction = undefined
        return { phase: "checking" }
      }
      if (inspect) {
        // Never return to an editor pinned to a form the site replaced.
        if (
          correction &&
          view.phase !== "account" &&
          view.phase !== "checking"
        ) {
          if (view.phase === "unsupported" && view.reason !== "changed")
            return view
          if (
            correction.loader !== frame.loaderId ||
            correction.url !== frame.url ||
            correction.field.target !== stamp ||
            (view.phase !== "rejected" && view.phase !== correction.stage)
          )
            return { phase: "unsupported", reason: "correction_changed" }
        }
        if (
          view.phase === "checking" &&
          visibleRefusal === false &&
          this.pending &&
          this.pending.target === stamp &&
          this.pending.url === frame.url &&
          this.pending.loader === frame.loaderId
        )
          this.pending.visibleRefusal = false
        if (view.phase === "rejected") {
          // A POST may render a new document at the same URL between the
          // frame lookup and evaluation. Observe again with the right loader.
          const observed = await this.frame(socket)
          if (
            observed.loaderId !== frame.loaderId ||
            observed.url !== frame.url
          )
            return { phase: "checking" }
          const pending = this.pending
          if (
            !pending ||
            !view.reason ||
            !matchesLoginRefusal(pending.phase, view.reason)
          )
            return { phase: "unsupported", reason: "unknown" }
          // Changing a banner's wording or replacing its DOM node does not
          // prove a second refusal. Require a new document or an error that
          // wasn't present at submission or was cleared during processing.
          const sameDocument = pending.loader === frame.loaderId
          if (
            sameDocument &&
            (frame.url !== pending.url ||
              (stamp && stamp !== pending.target) ||
              (correctionStage && correctionStage !== pending.phase))
          )
            return changed
          if (sameDocument && pending.visibleRefusal)
            return { phase: "checking" }
          this.steamSubmitted = false
          if (pending.phase === "username") this.aiSubmitted = false
          this.refused = {
            url: frame.url,
            loader: frame.loaderId,
            reason: view.reason,
            target: stamp,
          }
          if (stamp && correctionStage === pending.phase) {
            this.recovered = temporary
              ? { loader: frame.loaderId, url: frame.url, target: stamp }
              : undefined
            this.correction = {
              stage: correctionStage,
              loader: frame.loaderId,
              url: frame.url,
              field: { target: stamp, reason: view.reason, focus: true },
            }
            return { ...view, correctionStage }
          }
          return view
        }
        if (this.pending && view.phase === this.pending.phase)
          return { phase: "checking" }
        if (view.phase !== "checking") this.pending = undefined
        if (view.phase !== "account" && !(view.phase === "device" && clip))
          return view
      } else if (!stamp || !clip || !view.phase) {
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
      if (inspect && view.phase === "device")
        return { phase: "device", image: data }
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
      if (correction) {
        this.pending = undefined
        correction.field.focus = false
      }
      return { ...view, generation, image: data }
    } catch {
      return inspect ? { phase: "checking" } : changed
    } finally {
      this.active = false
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
      marker.epoch === process.env.OPEN_BOT_LOGIN_EPOCH &&
      marker.origin === origin &&
      marker.target === target &&
      marker.port === port &&
      loginPort(session) === port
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
