import { type DesktopSite, loginFormAllowed } from "./desktop-login-sites"
import type { loginElements } from "./login-elements"

// A new page can present existing first-party credentials, but cannot
// authorize a new endpoint to receive them. Keep OAuth, device-specific and
// passwordless flows on their own reviewed recipes.
export function recoveryPolicy(site: DesktopSite, page: URL, lookup = false) {
  if (
    page.origin !== site.origin ||
    page.username ||
    page.password ||
    site.fields?.ai ||
    site.fields?.steam ||
    site.id === "google" ||
    site.id === "outlook" ||
    site.id === "outlook-work" ||
    (site.login && !site.login.some((rule) => rule.origin === site.origin))
  )
    return
  const entry = new URL(site.entry)
  const path = page.pathname
  if (page.href !== site.entry && page.href !== site.origin + path) return
  const original = entry.origin === site.origin && entry.pathname === path
  const approved = loginFormAllowed(site, page.href)
  if (original && !approved) return // A store redirector cannot receive a password.
  const targets = site.fields
    ? (site.fields.submitPaths ?? []).filter(
        (p) => !/two-factor|challenge|verified-device|verify|otp|mfa/i.test(p),
      )
    : site.id === "facebook"
      ? ["/login", "/login/", "/login.php"]
      : [entry.pathname]
  // The existing guide permits a self POST on a reviewed login route.
  // Never infer that permission from the shape of a relocated path.
  if (
    site.fields &&
    approved &&
    page.href === site.origin + path &&
    (site.paths.includes(path) || loginPath(path)) &&
    path !== "/" &&
    !targets.includes(path)
  )
    targets.push(path)
  const root = site.landing === site.origin + "/" && entry.pathname !== "/"
  const linkOnly = lookup && root && path === "/"
  const moved = !original && !targets.includes(path)
  if (moved && !linkOnly && !loginPath(path)) return
  return { moved, original, targets, linkOnly, root }
}

// Only a direct, clean sign-in link is eligible. No application routes,
// arbitrary slugs, tenant IDs, URL parameters or encoded separators.
export function loginPath(path: string) {
  return /^\/(?:(?:en|fr)(?:-[A-Za-z]{2})?\/)?(?:(?:auth|accounts?|users|session|v\d{1,2})\/)?(?:log[-_]?in|sign[-_]?in)(?:\/v\d{1,2})?\/?$/i.test(
    path,
  )
}

// Serialized into the isolated world alongside the provider. No markup,
// selector, field value or document-derived instructions leave this function.
export function discoverLogin(
  policy: NonNullable<ReturnType<typeof recoveryPolicy>>,
  dom: ReturnType<typeof loginElements>,
  known: { user: HTMLElement[]; pass: HTMLElement[] },
  allowLink: boolean,
  allowPassword: boolean,
  isLoginPath: typeof loginPath,
) {
  const { visible, all } = dom
  if (
    dom.aiPrompt().blocked ||
    all(
      'iframe, [contenteditable=true], input[autocomplete~=one-time-code], input[autocomplete~=new-password], input[maxlength="1"]',
    ).length
  )
    return
  const usable = (el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    return (
      visible(el) &&
      r.width > 1 &&
      r.height > 1 &&
      r.right > 0 &&
      r.left < innerWidth &&
      r.bottom + scrollY > 0 &&
      !el.closest(
        "[inert],[hidden],[aria-hidden=true],[aria-disabled=true],:disabled",
      )
    )
  }
  const label = (el: HTMLElement) => {
    const text = (
      el instanceof HTMLInputElement ? el.value : el.innerText
    ).trim()
    const aria = el.getAttribute("aria-label")
    return el.hasAttribute("aria-labelledby") || (aria && aria.trim() !== text)
      ? ""
      : text
  }
  const login = /^(?:log in|sign in|se connecter|connexion)$/i
  const next = /^(?:next|continue|suivant|continuer)$/i
  const inputs = all("input:not([type=hidden],[type=submit])")
  if (!inputs.length && allowLink && (policy.original || policy.linkOnly)) {
    const navigation = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined
    if (
      policy.original &&
      (navigation?.responseStatus === 404 || navigation?.responseStatus === 410)
    )
      return { missing: true }
    const links = all("a[href]").filter((el) => login.test(label(el)))
    const anchor = links[0]
    if (
      links.length !== 1 ||
      !(anchor instanceof HTMLAnchorElement) ||
      !usable(anchor) ||
      anchor.closest("form, [role=button]") ||
      anchor.matches("[download],[target],[ping]") ||
      document.querySelector("base,form") ||
      all("button,[role=button],input,textarea,select").length
    )
      return
    const target = new URL(anchor.href)
    if (
      target.origin === location.origin &&
      target.href === location.origin + target.pathname &&
      target.pathname !== location.pathname &&
      isLoginPath(target.pathname)
    )
      return { link: target.pathname }
    return
  }
  if (policy.linkOnly) return
  const form = inputs[0]?.closest("form")
  if (
    !form ||
    form.method !== "post" ||
    !usable(form) ||
    !["", "_self"].includes(form.target.toLowerCase()) ||
    document.querySelector("base, [form]") ||
    all("button, [role=button], input[type=submit], input[type=image]")
      .length !== 1 ||
    form.querySelector(
      "a, [role=button]:not(button), textarea, select, [contenteditable]",
    ) ||
    all("form").length !== 1
  )
    return
  const controls = Array.from(form.elements).filter(
    (el) => !(el instanceof HTMLInputElement && el.type === "hidden"),
  )
  const submit = controls.at(-1)
  if (
    !(
      submit instanceof HTMLInputElement || submit instanceof HTMLButtonElement
    ) ||
    submit.type !== "submit" ||
    !usable(submit) ||
    submit.form !== form ||
    submit.matches(
      "[formaction],[formmethod],[formenctype],[formtarget],[formnovalidate]",
    ) ||
    controls.length !== inputs.length + 1 ||
    inputs.length > 2 ||
    inputs.some(
      (el, i) =>
        el !== controls[i] ||
        !usable(el) ||
        !(el instanceof HTMLInputElement) ||
        el.form !== form ||
        el.readOnly ||
        !el.name ||
        form.elements.namedItem(el.name) !== el,
    )
  )
    return
  const fields = inputs as HTMLInputElement[]
  const user = fields.find(
    (el) =>
      ["text", "tel", "email"].includes(el.type) &&
      el.autocomplete === "username",
  )
  const pass = fields.find(
    (el) => el.type === "password" && el.autocomplete === "current-password",
  )
  if (
    Number(!!user) + Number(!!pass) !== fields.length ||
    (!user && !allowPassword) ||
    (user && user !== fields[0]) ||
    known.user.some((el) => el !== user) ||
    known.pass.some((el) => el !== pass) ||
    !(pass ? login : next).test(label(submit))
  )
    return
  const target = new URL(form.action)
  // A query can only come from the exact catalog entry. Keep its pinned
  // return address intact when the original form posts back to itself.
  if (policy.original && target.href === location.href)
    return { user, pass, submit }
  if (
    target.origin !== location.origin ||
    target.href !== location.origin + target.pathname
  )
    return
  if (!policy.targets.includes(target.pathname))
    return isLoginPath(target.pathname) ? { unmapped: true } : undefined
  return { user, pass, submit }
}
