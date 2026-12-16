import { resolve4 } from "node:dns/promises"
import type { QuestionSpec } from "@open-bot/db"
import { publicAddress } from "./secret-requests"

const reflectionKey = crypto.getRandomValues(new Uint8Array(32))
const formats = {
  amount: /^-?\d{1,12}([.,]\d{1,2})?$/,
  count: /^\d{1,9}$/,
  date: /^\d{4}-(0[1-9]|1[012])-(0[1-9]|[12]\d|3[01])$/,
  status: /^(paid|pending|unpaid|overdue|cancelled|shipped|delivered)$/i,
}

// Small, operator-reviewed HTML form adapters. No site scripts, ambient
// cookies, desktop profile, agent-defined selectors, URLs or subresources.
export type Site = {
  origin: string
  login: string
  username: string
  password: string
  rejected: string
  otp?: string
  code?: string
  invalidCode?: string
  approval?: { channel: "email" | "app"; pending: string; status: string }
  locked: string
  recovery?: string
  view: string
  account: string
  report: string
  hidden?: string[]
  fields: Record<string, { id: string; type: keyof typeof formats }>
}

const name = (s: unknown): s is string =>
  typeof s === "string" && /^[a-zA-Z][\w-]{0,63}$/.test(s)
const path = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= 200 &&
  /^\/[\w~/-]*$/.test(s) &&
  !s.includes("//")

function validSite(s: Site) {
  if (
    !s ||
    typeof s.origin !== "string" ||
    !/^https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(s.origin) ||
    URL.parse(s.origin)?.origin !== s.origin ||
    s.origin.includes("xn--") ||
    s.origin === process.env.OPEN_BOT_PUBLIC_URL ||
    !path(s.login) ||
    !path(s.view) ||
    s.login === s.view ||
    ![s.username, s.password, s.rejected, s.locked, s.account].every(name) ||
    s.username === s.password ||
    (s.hidden !== undefined &&
      (!Array.isArray(s.hidden) ||
        s.hidden.length > 8 ||
        !s.hidden.every(
          (k) => name(k) && ![s.username, s.password, s.code].includes(k),
        ))) ||
    (s.otp !== undefined &&
      (!path(s.otp) || !name(s.code) || !name(s.invalidCode))) ||
    (s.approval !== undefined &&
      (!s.approval ||
        !["email", "app"].includes(s.approval.channel) ||
        !name(s.approval.pending) ||
        !path(s.approval.status) ||
        [s.view, s.login, s.otp, s.recovery].includes(s.approval.status) ||
        [s.rejected, s.locked, s.account, s.invalidCode].includes(
          s.approval.pending,
        ))) ||
    (s.recovery !== undefined && !path(s.recovery)) ||
    typeof s.report !== "string" ||
    !/^[\p{L}\d ,’'().-]{1,100}$/u.test(s.report) ||
    !s.fields ||
    typeof s.fields !== "object" ||
    Array.isArray(s.fields)
  )
    return false
  const fields = Object.entries(s.fields)
  return (
    fields.length > 0 &&
    fields.length <= 10 &&
    fields.every(
      ([key, { id, type }]) =>
        name(key) &&
        typeof type === "string" &&
        Object.hasOwn(formats, type) &&
        name(id) &&
        id !== s.account &&
        !/secret|password|cookie|token|session|csrf|otp/i.test(`${key} ${id}`),
    )
  )
}

export function sites(): Site[] {
  try {
    const dashboard = process.env.OPEN_BOT_PUBLIC_URL
    if (
      !dashboard?.startsWith("https://") ||
      URL.parse(dashboard)?.origin !== dashboard
    )
      return []
    const list = JSON.parse(process.env.OPEN_BOT_SIGN_IN_SITES || "[]")
    return Array.isArray(list) &&
      list.length <= 12 &&
      list.every(validSite) &&
      new Set(list.map((s) => s.origin)).size === list.length
      ? list
      : []
  } catch {
    return []
  }
}

export function signInSpec(site: Site): QuestionSpec {
  const { origin, report, recovery } = site
  return {
    kind: "information",
    title: `Connexion ponctuelle · ${new URL(origin).hostname}`,
    context: origin,
    question: report,
    options: [],
    recommended: null,
    signIn: {
      origin,
      report,
      ...(recovery ? { recovery: origin + recovery } : {}),
    },
  }
}

type Page = { status: number; headers: Headers; html: string }
type Load = (
  url: string,
  cookies: string,
  signal: AbortSignal,
  body?: string,
  allowed?: () => boolean,
) => Promise<Page>

/** Pin a public address and keep TLS host verification. Both the form and
 * cookie line travel via stdin. Ignore curlrc, proxies, stderr and redirects. */
export const transport = {
  async load(url, cookies, signal, body, allowed) {
    const { hostname, origin } = new URL(url)
    const [ip] = await resolve4(hostname)
    if (!ip || !publicAddress(ip) || signal.aborted || !allowed?.())
      throw Error()
    const input = [
      cookies && `header = "Cookie: ${cookies}"`,
      body && `data-binary = "${body}"`,
    ]
      .filter(Boolean)
      .join("\n")
    const proc = Bun.spawn(
      [
        "/usr/bin/curl",
        "-q",
        "--proto",
        "=https",
        "--globoff",
        "--noproxy",
        "*",
        "--resolve",
        `${hostname}:443:${ip}`,
        "--max-time",
        "10",
        "--max-filesize",
        "524288",
        "--silent",
        "--include",
        "--http1.1",
        "-H",
        `Origin: ${origin}`,
        "-H",
        "Expect:",
        "--config",
        "-",
        url,
      ],
      {
        env: {},
        cwd: "/",
        stdin: Buffer.from(input),
        stdout: "pipe",
        stderr: "ignore",
      },
    )
    const kill = () => proc.kill()
    signal.addEventListener("abort", kill, { once: true })
    try {
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of proc.stdout) {
        length += chunk.length
        if (length > 560000) {
          kill()
          throw Error()
        }
        chunks.push(Buffer.from(chunk))
      }
      if (await proc.exited) throw Error()
      const raw = Buffer.concat(chunks).toString()
      const split = raw.indexOf("\r\n\r\n")
      if (split < 0) throw Error()
      const lines = raw.slice(0, split).split("\r\n")
      const status = Number(lines.shift()?.split(" ")[1])
      const headers = new Headers()
      for (const line of lines) {
        const at = line.indexOf(":")
        if (at <= 0) throw Error()
        headers.append(line.slice(0, at), line.slice(at + 1).trim())
      }
      return { status, headers, html: raw.slice(split + 4) }
    } finally {
      signal.removeEventListener("abort", kill)
    }
  },
} satisfies { load: Load }

// Only the exact configured POST form can supply hidden anti-CSRF inputs.
function inspect(page: Page, site: Site, target: string, required: string[]) {
  if (!/^text\/html(?:;|$)/i.test(page.headers.get("content-type") ?? ""))
    throw Error()
  const ids = new Map<string, string>()
  const form = new URLSearchParams()
  const fields = new Set<string>()
  let active = false
  let count = 0
  const parser = new HTMLRewriter()
    .on("form", {
      element(el) {
        active =
          el.getAttribute("method")?.toLowerCase() === "post" &&
          [target, site.origin + target].includes(
            el.getAttribute("action") ?? "",
          )
        if (active) count++
        el.onEndTag(() => {
          active = false
        })
      },
    })
    .on("input", {
      element(el) {
        const key = el.getAttribute("name")
        if (
          !active ||
          !key ||
          el.hasAttribute("disabled") ||
          el.hasAttribute("form")
        )
          return
        const type = el.getAttribute("type")?.toLowerCase() ?? "text"
        if (
          type === "hidden" &&
          site.hidden?.includes(key) &&
          !required.includes(key)
        )
          form.append(key, el.getAttribute("value") ?? "")
        if (
          key === site.password && target === site.login
            ? type === "password"
            : ["text", "email", "tel", "number", "password"].includes(type)
        )
          fields.add(key)
      },
    })
  const markers = [
    site.approval?.pending,
    site.rejected,
    site.invalidCode,
    site.locked,
    site.account,
    ...Object.values(site.fields).map((field) => field.id),
  ]
  for (const id of new Set(markers)) {
    if (!id) continue
    parser.on(`#${id}`, {
      element() {
        if (ids.has(id)) throw Error()
        ids.set(id, "")
      },
      text(chunk) {
        ids.set(id, ids.get(id) + chunk.text)
      },
    })
  }
  parser.transform(page.html)
  return {
    ids,
    form: count === 1 && required.every((k) => fields.has(k)) ? form : null,
  }
}

type Session = {
  cookies: Map<string, { value: string; until: number }>
  username: string
  passwordHash: string
}
export type Challenge = Session & { form: URLSearchParams }
export type Outcome =
  | { state: "approval"; session: Session }
  | { state: "code" | "invalidCode"; challenge: Challenge }
  | { state: "verified"; report: string }
  | { state: "unknown" | "locked" | "rejected" | "denied" }
export type Submission =
  | { username: string; password: string }
  | { code: string; challenge: Challenge }
  | { approval: Session }

export async function authenticate(
  site: Site,
  input: Submission,
  signal: AbortSignal,
  allowed: () => boolean = () => true,
): Promise<Outcome> {
  const previous =
    "challenge" in input
      ? input.challenge
      : "approval" in input
        ? input.approval
        : null
  const cookies: Session["cookies"] = previous?.cookies ?? new Map()
  const username = "username" in input ? input.username : previous?.username
  if (!username) throw Error()
  const digest = (s: string) =>
    new Bun.CryptoHasher("sha256", reflectionKey).update(s).digest("hex")
  const passwordHash =
    "password" in input ? digest(input.password) : previous?.passwordHash
  if (!passwordHash) throw Error()
  async function visit(target: string, form?: URLSearchParams) {
    signal.throwIfAborted()
    if (!allowed()) throw Error()
    for (const [key, item] of cookies)
      if (item.until <= Date.now()) cookies.delete(key)
    if (previous && !cookies.size) throw Error()
    const cookie = [...cookies].map(([k, v]) => `${k}=${v.value}`).join("; ")
    if (cookie.length > 8192 || (form && form.toString().length > 32768))
      throw Error()
    const page = await transport.load(
      site.origin + target,
      cookie,
      signal,
      form?.toString(),
      () =>
        allowed() && [...cookies.values()].every((c) => Date.now() < c.until),
    )
    signal.throwIfAborted()
    for (const line of page.headers.getSetCookie()) {
      const item = Bun.Cookie.parse(line)
      if (
        !item ||
        !/^[\w.-]+$/.test(item.name) ||
        !/^[\w.+%=:~/-]*$/.test(item.value) ||
        item.path !== "/" ||
        (item.domain && item.domain !== new URL(site.origin).hostname)
      )
        throw Error()
      const until =
        item.maxAge !== undefined
          ? Date.now() + item.maxAge * 1000
          : (item.expires?.getTime() ?? Infinity)
      if (item.value && until > Date.now())
        cookies.set(item.name, { value: item.value, until })
      else cookies.delete(item.name)
    }
    return page
  }
  // An approval is a decision by the provider on this isolated session. The
  // dashboard cannot supply that decision, a URL, a code, or a replacement cookie.
  if ("approval" in input) {
    if (!site.approval || !cookies.size) return { state: "unknown" }
    const decision = await visit(site.approval.status)
    if ([423, 429].includes(decision.status)) return { state: "locked" }
    if (
      decision.status !== 200 ||
      !cookies.size ||
      !/^application\/json(?:;|$)/i.test(
        decision.headers.get("content-type") ?? "",
      )
    )
      return { state: "unknown" }
    const result = JSON.parse(decision.html)
    if (result?.state === "denied") return { state: "denied" }
    if (result?.state === "pending")
      return { state: "approval", session: input.approval }
    if (result?.state !== "approved" || result.account !== username)
      return { state: "unknown" }
    return readReport(await visit(site.view), site, input.approval, [], digest)
  }
  let reply: Page
  const mfa = "challenge" in input
  if (mfa) {
    if (!site.otp || !site.code) throw Error()
    input.challenge.form.set(site.code, input.code)
    reply = await visit(site.otp, input.challenge.form)
  } else {
    const login = await visit(site.login)
    if (login.status === 429 || login.status === 423) return { state: "locked" }
    if (login.status !== 200) return { state: "unknown" }
    const { form, ids } = inspect(login, site, site.login, [
      site.username,
      site.password,
    ])
    if (ids.has(site.locked)) return { state: "locked" }
    if (!form) return { state: "unknown" }
    form.set(site.username, username)
    form.set(site.password, input.password)
    reply = await visit(site.login, form)
  }
  let onView = false
  if ([302, 303].includes(reply.status)) {
    const location = reply.headers.get("location")
    const target = [site.otp, site.view].find(
      (p) => p && (location === p || location === site.origin + p),
    )
    if (!target) return { state: "unknown" }
    onView = target === site.view
    reply = await visit(target)
  }
  if ([423, 429].includes(reply.status)) return { state: "locked" }
  if (![200, 401, 403, 422].includes(reply.status)) return { state: "unknown" }
  const { ids, form } = inspect(reply, site, site.otp ?? "", [site.code ?? ""])
  if (ids.has(site.locked)) return { state: "locked" }
  if (!mfa && ids.has(site.rejected)) return { state: "rejected" }
  if (site.approval && ids.has(site.approval.pending)) {
    if (
      mfa ||
      form ||
      onView ||
      reply.status !== 200 ||
      !cookies.size ||
      ids.has(site.account) ||
      (site.invalidCode && ids.has(site.invalidCode))
    )
      return { state: "unknown" }
    return { state: "approval", session: { cookies, username, passwordHash } }
  }
  if (site.otp && form && site.invalidCode) {
    if (mfa && !ids.has(site.invalidCode)) return { state: "unknown" }
    return {
      state: mfa ? "invalidCode" : "code",
      challenge: { cookies, username, form, passwordHash },
    }
  }
  if (
    reply.status !== 200 ||
    !cookies.size ||
    (site.invalidCode && ids.has(site.invalidCode))
  )
    return { state: "unknown" }
  // A successful POST alone proves nothing. Read back the protected view in
  // this fresh session and compare the provider's authenticated identity.
  const view = onView ? reply : await visit(site.view)
  return readReport(
    view,
    site,
    { cookies, username, passwordHash },
    [mfa ? input.code : input.password],
    digest,
  )
}

function readReport(
  view: Page,
  site: Site,
  { cookies, username, passwordHash }: Session,
  privateValues: string[],
  digest: (s: string) => string,
): Outcome {
  if (view.status !== 200) return { state: "unknown" }
  const facts = inspect(view, site, "", []).ids
  if (
    facts.get(site.account)?.trim() !== username ||
    (site.approval && facts.has(site.approval.pending)) ||
    (site.invalidCode && facts.has(site.invalidCode)) ||
    facts.has(site.locked) ||
    facts.has(site.rejected)
  )
    return { state: "unknown" }
  const report: Record<string, string> = {}
  for (const [key, { id, type }] of Object.entries(site.fields)) {
    const value = facts.get(id)?.trim()
    // Only short structured report cells, never page prose or raw markup.
    if (
      !value ||
      !formats[type].test(value) ||
      digest(value) === passwordHash ||
      [
        ...Array.from(cookies.values(), (c) => c.value),
        username,
        ...privateValues,
      ].some((s) => value.includes(s))
    )
      return { state: "unknown" }
    report[key] = value
  }
  return { state: "verified", report: JSON.stringify(report) }
}
