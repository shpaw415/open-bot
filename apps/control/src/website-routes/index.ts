import { liveRoute, reviewedCookie } from "./releases"

type InputStep = "username" | "password" | "credentials" | "code"
type Form = {
  post: string
  username?: string
  password?: string
  code?: string
  submit: string
}
export type Builtin = {
  origin: string
  path: string
  posts: string[]
  review: string
  account: string
  // Manual handback requires a separately reviewed, host-only session cookie.
  sessionCookie?: string
  forms: Partial<Record<InputStep, Form>>
  stages: (InputStep | "device" | "account")[]
}
type Registration = {
  name: string
  version: string
  builtin: Builtin
}

// These contracts are candidates exercised on the isolated TLS fixture. A
// synthetic success does not establish compatibility with a live account.
const facebook: Registration = {
  name: "Facebook",
  version: "facebook-personal-v1",
  builtin: {
    origin: "https://www.facebook.com",
    path: "/login/",
    posts: ["/login/", "/checkpoint/"],
    review: "/me/",
    account: "[data-account-name]",
    stages: ["credentials", "code", "device", "account"],
    forms: {
      credentials: {
        post: "/login/",
        username: "email",
        password: "pass",
        submit: '[name="login"]',
      },
      code: { post: "/checkpoint/", code: "otp", submit: '[name="verify"]' },
    },
  },
}
function amazon(store: "us" | "ca"): Registration {
  return {
    name: store === "us" ? "Amazon US" : "Amazon Canada",
    version: `amazon-${store}-v1`,
    builtin: {
      origin:
        store === "us" ? "https://www.amazon.com" : "https://www.amazon.ca",
      path: "/ap/signin",
      posts: ["/ap/signin", "/ap/mfa"],
      review: "/gp/css/homepage.html",
      account: "#nav-link-accountList-nav-line-1",
      stages: ["username", "password", "code", "device", "account"],
      forms: {
        username: {
          post: "/ap/signin",
          username: "email",
          submit: "#continue",
        },
        password: {
          post: "/ap/signin",
          password: "password",
          submit: "#signInSubmit",
        },
        code: { post: "/ap/mfa", code: "otp", submit: "#auth-signin-button" },
      },
    },
  }
}
const registrations = new Map(
  [facebook, amazon("us"), amazon("ca")].map((r) => [r.builtin.origin, r]),
)
const restricted = new Map([
  [
    "https://business.facebook.com",
    { name: "Facebook Business", reason: "service_isolation_required" },
  ],
  [
    "https://myaccount.google.com",
    { name: "Google Account", reason: "google_sign_in_unavailable" },
  ],
  [
    "https://accounts.google.com",
    { name: "Google", reason: "google_sign_in_unavailable" },
  ],
])
export function websiteName(origin: string) {
  return (
    registrations.get(origin)?.name ??
    restricted.get(origin)?.name ??
    new URL(origin).hostname
  )
}

type Decision =
  | { kind: "generic" }
  | { kind: "blocked"; reason: string }
  | ({ kind: "builtin" } & Registration)
export function websiteRoute(origin: string, path: string): Decision {
  const registration = registrations.get(origin)
  if (registration) {
    if (path !== "/" && path !== registration.builtin.path)
      return { kind: "blocked", reason: "unsupported_route" }
    if (!liveRoute(registration.version))
      return { kind: "blocked", reason: "route_pending_verification" }
    return {
      kind: "builtin",
      ...registration,
      builtin: {
        ...registration.builtin,
        sessionCookie: reviewedCookie(registration.version),
      },
    }
  }
  const held = restricted.get(origin)
  if (held) {
    if (
      origin === "https://accounts.google.com" &&
      /^\/(?:o\/oauth2|oauth2)(?:\/|$)/.test(path)
    )
      return { kind: "blocked", reason: "google_oauth_requires_external" }
    return { kind: "blocked", reason: held.reason }
  }
  // An unreviewed alias cannot fall back to generic credential discovery.
  // Suffix matching can only deny a site. It never chooses a recipient.
  if (
    /(^|\.)(facebook\.com|amazon\.(com|ca)|google\.com)$/.test(
      new URL(origin).hostname,
    )
  )
    return { kind: "blocked", reason: "unsupported_route" }
  return { kind: "generic" }
}

export function websiteRouteCurrent(origin: string, version?: string) {
  if (process.env.OPEN_BOT_PRIVATE_LOGIN !== "1") return false
  const route = websiteRoute(origin, "/")
  return route.kind === "generic"
    ? version === undefined
    : route.kind === "builtin" && route.version === version
}

export function registeredVersion(version: string) {
  return [...registrations.values()].some((entry) => entry.version === version)
}
