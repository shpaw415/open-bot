// Shared by control and the desktop. Only the exact service, never an
// agent-provided path, redirect, selector or query, reaches the browser.
import { aiLoginQuery, aiLogins } from "./login-ai"
import { outlookLogins } from "./login-outlook"
import type { LoginProfile } from "./login-profile"
import { serviceLogins } from "./login-services"
import { shoppingLogins } from "./login-shopping"
import { steamLogins } from "./login-steam"

export type DesktopSite = Omit<LoginProfile, "login" | "fields"> &
  Partial<Pick<LoginProfile, "login" | "fields">>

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
    id: store === "com" ? "amazon" : "amazon-ca",
    aliases: store === "com" ? ["amazon-us"] : [],
    origins: ["https://amazon." + store],
    name: store === "com" ? "Amazon US" : "Amazon Canada",
    origin,
    entry: origin + "/ap/signin?" + params,
    landing: origin + "/",
    paths: ["/", "/ap/signin", "/gp/sign-in.html"],
    home: /^\/(?:ref=[\w.-]+|gp\/css\/homepage\.html)?\/?$/,
  }
}
const facebook: DesktopSite = {
  id: "facebook",
  origins: ["https://facebook.com"],
  name: "Facebook",
  origin: "https://www.facebook.com",
  entry:
    "https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2F",
  landing: "https://www.facebook.com/",
  paths: ["/", "/login", "/login/", "/login.php"],
  home: /^\/(?:home\.php)?$/,
}
const google: DesktopSite = {
  id: "google",
  aliases: ["gemini", "google-gemini", "google-ai-studio"],
  origins: [
    "https://myaccount.google.com",
    "https://www.google.com",
    "https://google.com",
  ],
  name: "Google",
  origin: "https://accounts.google.com",
  entry:
    "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F",
  landing: "https://myaccount.google.com/",
  paths: ["/", "/ServiceLogin", "/signin", "/signin/"],
  home: /^\/(?:u\/(\d{1,3})(?:\/|$))?(?:home\/?)?$/,
}
export const desktopServices: DesktopSite[] = [
  facebook,
  amazon("com"),
  amazon("ca"),
  google,
  ...outlookLogins,
  ...shoppingLogins,
  ...serviceLogins,
  ...steamLogins,
  ...aiLogins,
]
const sites = new Map<string, DesktopSite>()
const shortcuts = new Map<string, DesktopSite>()
const reserved = new Set<string>()
const normalize = (value: string) =>
  value.trim().toLowerCase().replace(/ +/g, "-")
for (const site of desktopServices) {
  for (const origin of [site.origin, ...(site.origins ?? [])]) {
    if (sites.has(origin)) throw Error("Duplicate website connection origin")
    sites.set(origin, site)
  }
  for (const key of [site.id, site.name, ...(site.aliases ?? [])]) {
    const id = normalize(key)
    if (shortcuts.has(id) && shortcuts.get(id) !== site)
      throw Error("Ambiguous website connection shortcut")
    shortcuts.set(id, site)
  }
  for (const endpoint of site.login ?? []) reserved.add(endpoint.origin)
}

export function desktopService(value: string) {
  return shortcuts.get(normalize(value))
}

export function desktopSite(origin: string) {
  return sites.get(origin)
}

// A suffix can prevent an unexpected hostname from using generic sign-in.
// Only an exact catalog entry can ever open a built-in connection.
export function reservedLoginOrigin(origin: string) {
  const url = URL.parse(origin)
  return (
    !!url &&
    (sites.has(origin) ||
      reserved.has(origin) ||
      /(^|\.)(?:chatgpt\.com|openai\.com|anthropic\.com|claude\.(?:com|ai)|z\.ai|x\.ai|grok\.com|mistral\.ai|openrouter\.ai|groq\.com|poe\.com|perplexity\.ai|deepseek\.com|kimi\.ai|moonshot\.ai|minimax\.io)$/.test(
        url.hostname,
      ) ||
      /(^|\.)(?:facebook\.com|amazon\.(?:com|ca)|google\.com|etsy\.com|aliexpress\.com|alibaba\.com|newegg\.(?:com|ca)|ebay\.(?:com|ca)|github\.com|gitlab\.com|linkedin\.com|discord\.com|steampowered\.com|steamcommunity\.com|outlook\.(?:com|live\.com|office\.com|cloud\.microsoft)|login\.(?:live|microsoftonline)\.com)$/.test(
        url.hostname,
      ))
  )
}

export function loginFormAllowed(site: DesktopSite, url: string) {
  const page = URL.parse(url)
  if (!page || page.username || page.password) return false
  if (!site.login) return page.origin === site.origin
  if (site.fields?.ai && !aiLoginQuery(site.id, site.origin, page)) return false
  // Steam's login path can also lead to third-party OpenID approval.
  // Our own entries never need a goto, redirect, or fragment.
  if (site.fields?.steam && (page.search || page.hash)) return false
  return site.login.some(({ origin, path, query }) => {
    if (page.origin !== origin || !path.test(page.pathname)) return false
    // An unpinned client or return address cannot add an authorization
    // request to an ordinary credential step.
    for (const key of page.searchParams.keys()) {
      const name = key.toLowerCase()
      if (
        ["client_id", "redirect_uri", "return_url"].includes(name) &&
        !query?.[name]
      )
        return false
    }
    if (!query) return true
    return Object.entries(query).every(([name, expected]) => {
      const matches = Array.from(page.searchParams).filter(
        ([key]) => key.toLowerCase() === name,
      )
      return (
        matches.length === 1 &&
        matches[0][0] === name &&
        matches[0][1] === expected
      )
    })
  })
}

export function loginLanding(site: DesktopSite, url: string) {
  const current = URL.parse(url)
  if (!current || current.username || current.password) return "wrongPage"
  if (site.login && loginFormAllowed(site, url)) return "stillSigningIn"
  if (
    current.origin !== new URL(site.landing).origin &&
    !site.homeOrigins?.includes(current.origin)
  )
    return current.origin === site.origin ? "stillSigningIn" : "wrongPage"
  if (site.fields?.ai && (current.search || current.hash)) return "wrongPage"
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
  if (site.fields) {
    if (loginLanding(site, url) !== "home")
      throw Error("Unverified service page")
    const landing = new URL(site.landing)
    return new URL(landing.pathname + landing.search, new URL(url).origin).href
  }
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
