// Shared by control and the desktop. Only the exact service, never an
// agent-provided path, redirect, selector or query, reaches the browser.
export type DesktopSite = {
  name: string
  origin: string
  entry: string
  landing: string
  paths: string[]
  home: RegExp
}

// A refusal must describe the step the owner actually submitted. Use the
// same check for site observations and for counting attempts in control.
export function matchesLoginRefusal(stage: string, reason: string) {
  switch (stage) {
    case "username":
      return reason === "identifier"
    case "password":
      return reason === "password" || reason === "credentials"
    case "credentials":
      return ["identifier", "password", "credentials"].includes(reason)
    case "code":
      return reason === "invalid_code" || reason === "expired_code"
    default:
      return false
  }
}

function amazon(store: "com" | "ca"): DesktopSite {
  const origin = "https://www.amazon." + store
  const identifier = "http://specs.openid.net/auth/2.0/identifier_select"
  const params = new URLSearchParams({
    "openid.return_to": origin + "/",
    "openid.identity": identifier,
    "openid.assoc_handle": store === "com" ? "usflex" : "caflex",
    "openid.mode": "checkid_setup",
    "openid.claimed_id": identifier,
    "openid.ns": "http://specs.openid.net/auth/2.0",
  })
  return {
    name: store === "com" ? "Amazon US" : "Amazon Canada",
    origin,
    entry: origin + "/ap/signin?" + params,
    landing: origin + "/",
    paths: ["/", "/ap/signin", "/gp/sign-in.html"],
    home: /^\/(?:ref=[\w.-]+|gp\/css\/homepage\.html)?\/?$/,
  }
}
const facebook: DesktopSite = {
  name: "Facebook",
  origin: "https://www.facebook.com",
  entry:
    "https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2F",
  landing: "https://www.facebook.com/",
  paths: ["/", "/login", "/login/", "/login.php"],
  home: /^\/(?:home\.php)?$/,
}
const google: DesktopSite = {
  name: "Google",
  origin: "https://accounts.google.com",
  entry:
    "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F",
  landing: "https://myaccount.google.com/",
  paths: ["/", "/ServiceLogin", "/signin", "/signin/"],
  home: /^\/(?:u\/(\d{1,3})(?:\/|$))?(?:home\/?)?$/,
}
const us = amazon("com")
const ca = amazon("ca")
const sites = new Map([
  [facebook.origin, facebook],
  ["https://facebook.com", facebook],
  [us.origin, us],
  ["https://amazon.com", us],
  [ca.origin, ca],
  ["https://amazon.ca", ca],
  [google.origin, google],
  ["https://myaccount.google.com", google],
  ["https://www.google.com", google],
  ["https://google.com", google],
])

export function desktopSite(origin: string) {
  return sites.get(origin)
}

export function loginLanding(site: DesktopSite, url: string) {
  const current = URL.parse(url)
  if (!current || current.username || current.password) return "wrongPage"
  if (current.origin !== new URL(site.landing).origin)
    return current.origin === site.origin ? "stillSigningIn" : "wrongPage"
  if (site.home.test(current.pathname))
    return site.origin === google.origin && googleIndex(current) === false
      ? "wrongPage"
      : "home"
  return /^\/(?:login|checkpoint|auth|challenge|signin|ap\/|recover|two_step|captcha)/i.test(
    current.pathname,
  )
    ? "stillSigningIn"
    : "wrongPage"
}

// Keep the selected Google account even when it isn't the profile default.
// Rebuild from a bounded index only. Never copy arbitrary URL parameters.
function googleIndex(current: URL) {
  const match = google.home.exec(current.pathname)
  const values = current.searchParams.getAll("authuser")
  if (!match || values.length > 1) return false
  const query = values[0]
  if (
    query !== undefined &&
    (!/^\d{1,3}$/.test(query) || (match[1] && query !== match[1]))
  )
    return false
  return match[1] ?? query
}

export function taskLanding(site: DesktopSite, url: string) {
  if (site.origin !== google.origin) return site.landing
  const index = googleIndex(new URL(url))
  if (index === false) throw Error("Ambiguous account")
  return index ? site.landing + "u/" + index + "/" : site.landing
}

// Bind a guided handback to the document the owner saw. Keep the URL
// (which can include service parameters) inside the desktop.
export function reviewStamp(loaderId: string, url: string) {
  return new Bun.CryptoHasher("sha256")
    .update(loaderId + "\0" + url)
    .digest("hex")
}
