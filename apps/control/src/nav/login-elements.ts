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
  const accountReady = () => {
    if (
      !document.body.childElementCount ||
      challenged() ||
      unfinishedSensitive().length ||
      all('form[action*="/login"]').length
    )
      return false
    if (!profile) return true
    if (
      [profile.username, profile.password, profile.code, profile.device].some(
        (selector) => all(selector).length,
      )
    )
      return false
    return all(profile.account).some((el) => {
      const box = el.getBoundingClientRect()
      return box.top < innerHeight && box.bottom > 0
    })
  }
  return { visible, all, challenged, accountReady, unfinishedSensitive }
}
