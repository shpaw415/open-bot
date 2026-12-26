import type { WebsiteView } from "../website-browser"
import type { LoginFields } from "./login-profile"

// Serialized into Chrome's isolated world. Review and final confirmation
// (including manual completion) must agree on what is still visible.
export function loginElements(profile?: LoginFields) {
  const visible = (el: Element) => {
    if (
      !el.getClientRects().length ||
      !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      return false
    if (!profile) return true
    const box = el.getBoundingClientRect()
    return (
      !el.closest('[hidden], [aria-hidden="true"], .moveOffScreen, [inert]') &&
      box.width > 1 &&
      box.height > 1 &&
      box.right > 0 &&
      box.left < innerWidth &&
      box.bottom + scrollY > 0
    )
  }
  const all = (selector?: string) =>
    selector
      ? Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
          visible,
        )
      : []
  const noticesFor = (alerts: HTMLElement[]) =>
    alerts.map((el) =>
      el.innerText.replace(/\s+/g, " ").replace(/[’]/g, "'").trim(),
    )
  // Reuse these checks when confirming the page. A denial may arrive
  // after the owner was shown an otherwise valid account preview.
  const restriction = (notices: string[]): WebsiteView | undefined => {
    // Never discard a possible restriction at the end of an oversized notice.
    if (notices.some((message) => message.length > 2048))
      return { phase: "unsupported", reason: "unknown" }
    const any = (pattern: RegExp) =>
      notices.some((message) => pattern.test(message))
    const phrase = (text: string, value: string) =>
      text.toLowerCase().includes(value.toLowerCase().replace(/[’]/g, "'"))
    for (const reason of ["locked", "limited", "recovery"] as const) {
      if (
        profile?.errors?.[reason]?.some((value) =>
          notices.some((text) => phrase(text, value)),
        )
      )
        return { phase: "unsupported", reason }
    }
    // A restriction in any of the site's alerts supersedes a retryable error.
    if (
      any(
        /account (?:is |has been |was )?(?:temporarily |permanently )?(?:locked|suspended|disabled|blocked)|(?:locked|suspended|disabled|blocked) (?:your|this|the) account|compte (?:est |a été )?(?:temporairement )?(?:verrouillé|suspendu|désactivé|bloqué)|(?:verrouillé|suspendu|désactivé|bloqué) (?:votre|ce|le) compte/i,
      )
    )
      return { phase: "unsupported", reason: "locked" }
    if (
      any(
        /too many (?:failed |incorrect )?(?:sign[ -]?in |login |password |verification )?(?:attempts|requests|tries|times)|try again later|wait .{1,60}before (?:you try|trying) again|try again in \d+ (?:minutes?|hours?|seconds?)|trop de (?:tentatives|fois|demandes)|réessayez plus tard/i,
      )
    )
      return { phase: "unsupported", reason: "limited" }
    if (
      any(/sign.in (?:was )?denied|request (?:was )?denied|connexion refusée/i)
    )
      return { phase: "unsupported", reason: "denied" }
    if (
      any(
        /(?:recover (?:your|this) account|(?:reset|change) your password) to (?:continue|sign in|log in)|(?:you must|required to|need to) (?:recover your account|(?:reset|change) your password)|(?:récupérez votre compte|(?:réinitialisez|modifiez) votre mot de passe) pour (?:continuer|vous connecter)|vous devez (?:réinitialiser votre mot de passe|récupérer votre compte)/i,
      ) ||
      /\/(?:recover|recovery|forgotpassword|forgot_password)(?:\/|$)/i.test(
        location.pathname,
      )
    )
      return { phase: "unsupported", reason: "recovery" }
  }
  const sensitive =
    "input[type=password], input[type=email], input[autocomplete~=username], input[autocomplete~=one-time-code], input[name=approvals_code]"
  const challenge =
    'iframe[src*="captcha" i], input[name=captcha], #captchacharacters, #captcha-container, iframe[title*="captcha" i], input[autocomplete~=new-password]'
  const challenged = () =>
    all(profile?.challenge).length > 0 || all(challenge).length > 0
  const unfinishedSensitive = () =>
    all(sensitive).filter((el) => {
      // A separate newsletter subscription in a storefront footer isn't a
      // login. Named login controls below still veto even in that form.
      if (
        profile &&
        el instanceof HTMLInputElement &&
        el.type === "email" &&
        !el.matches("[autocomplete~=username],[autocomplete~=one-time-code]") &&
        el.form?.closest("footer") &&
        el.closest("form") === el.form &&
        ![profile.username, profile.password, profile.code].some((selector) =>
          all(selector).some(
            (field) => (field as HTMLInputElement).form === el.form,
          ),
        ) &&
        el.getBoundingClientRect().top >= innerHeight
      ) {
        const action = new URL(el.form.action)
        if (
          action.origin === location.origin &&
          /^\/newsletter(?:\/subscribe)?\/?$/.test(action.pathname)
        )
          return false
      }
      return true
    })
  // Steam may replace the password panel before it removes a refusal or
  // account header. Guard prompts take priority at review and handback.
  const steamGuard = () => {
    if (!profile?.steam) return
    if (
      all(
        'input[autocomplete~=one-time-code],input[maxlength="1"],input[maxlength="5"]',
      ).length
    )
      return "code"
    const lines = document.body.innerText.split("\n").map((line) =>
      line
        .trim()
        .replace(/[.!…]+$/, "")
        .replace(/\s+/g, " "),
    )
    if (
      lines.some((line) =>
        /^(?:enter (?:the |your )?(?:steam guard )?code (?:from|sent to)|saisissez le code (?:steam guard |envoyé ))/i.test(
          line,
        ),
      )
    )
      return "code"
    if (
      lines.some((line) =>
        /^(?:check your steam mobile app|use the steam mobile app to confirm your sign[ -]?in|confirm your sign[ -]?in (?:using|with|in) the steam mobile app|confirmez votre connexion (?:avec|dans|sur) l['’]application mobile steam|consultez votre application mobile steam)$/i.test(
          line,
        ),
      )
    )
      return "phone"
  }
  // Shared by the guide and the final account check. Never treat a guest
  // header, verification prompt or consent screen as a signed-in session.
  const aiPrompt = () => {
    const headings = all("h1,h2,h3,[role=heading],legend").map((el) =>
      el.innerText
        .trim()
        .replace(/\s+/g, " ")
        .replace(/[.!…]+$/, ""),
    )
    const has = (pattern: RegExp) => headings.some((text) => pattern.test(text))
    const buttons = all("button,a,[role=button]")
    const matching = (pattern: RegExp) =>
      buttons.filter((el) =>
        pattern.test(el.innerText.trim().replace(/\s+/g, " ")),
      )
    const entry = matching(/^(?:log in|login|sign in|se connecter|connexion)$/i)
    const email = matching(
      /^(?:(?:continue|log ?in|sign in) with (?:your )?e-?mail|(?:continuer|se connecter) avec (?:un |votre )?(?:e-?mail|adresse e-?mail|courriel)|use another account|utiliser un autre compte)$/i,
    )
    const alternate = matching(
      /^(?:(?:use|log in with|sign in with|send)(?: a)? (?:one[- ]time (?:code|password)|email code)|(?:utiliser|envoyer) un code à usage unique)$/i,
    )
    const inbox = has(
      /^(?:check your (?:e-?mail|inbox)|verify your e-?mail(?: address)?|vérifiez (?:votre (?:boîte de réception|adresse e-?mail)|vos (?:e-?mails|courriels)))$/i,
    )
    const device = has(
      /^(?:check your phone|approve (?:the |this )?(?:login|sign.in)(?: request)?(?: on your phone)?|check (?:the |your )?chatgpt app|consultez votre téléphone|confirmez la connexion sur votre téléphone)$/i,
    )
    const blocked =
      has(
        /^(?:sign up|create (?:your |a |an )?(?:new )?account|register|reset (?:your )?password|forgot password|authorize|(?:allow|grant|approve) access|consent|s'inscrire|créer (?:un |votre )?compte|autoriser)\b/i,
      ) ||
      matching(
        /^(?:authorize|grant access|allow access|approve access|autoriser|accorder l’accès)$/i,
      ).length > 0 ||
      all(
        'input[maxlength="1"],[data-input-otp],input[autocomplete~=new-password],form input[type=checkbox][required]',
      ).length > 0
    const guest =
      blocked ||
      has(
        /^(?:log in|login|sign in|se connecter|connexion|enter (?:your |the )?(?:verification )?code|verify your identity)\b/i,
      ) ||
      all("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]")
        .length > 0 ||
      inbox ||
      device ||
      entry.length ||
      email.length ||
      alternate.length ||
      matching(
        /^(?:sign up|create account|register|s’inscrire|créer un compte|(?:continue|log ?in|sign in) with (?:google|apple|microsoft|github|facebook|x|sso)|(?:continuer|se connecter) avec (?:google|apple|microsoft|github|facebook|x|sso))$/i,
      ).length ||
      all(
        '[data-testid=login-button],a[href="/login"],a[href="/auth/login"],a[href="/sign-in"],input[name=code],input[name=otp]',
      ).length
    return { entry, email, alternate, inbox, device, blocked, guest }
  }
  const accountReady = () => {
    if (
      profile?.ai &&
      (aiPrompt().guest || noticesFor(all(profile.alerts)).some(Boolean))
    )
      return false
    if (
      !document.body.childElementCount ||
      challenged() ||
      unfinishedSensitive().length ||
      all('form[action*="/login"]').length
    )
      return false
    if (!profile) return true
    if (
      profile.steam &&
      (steamGuard() ||
        restriction(noticesFor(all(profile.alerts))) ||
        all('#global_actions a[href*="/login"]').length)
    )
      return false
    if (
      [profile.username, profile.password, profile.code, profile.device].some(
        (selector) => all(selector).length,
      )
    )
      return false
    return all(profile.account).some((el) => {
      const box = el.getBoundingClientRect()
      return (
        box.top < innerHeight &&
        box.bottom > 0 &&
        (!profile.steam || !!el.innerText.trim())
      )
    })
  }
  return {
    visible,
    all,
    restriction,
    noticesFor,
    challenged,
    accountReady,
    unfinishedSensitive,
    steamGuard,
    aiPrompt,
  }
}
