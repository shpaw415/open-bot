import { sha256 } from "./passwords"
import { desktopSite, reservedLoginOrigin } from "./nav/desktop-login-sites"
import {
  startWebsiteBrowser,
  type WebsiteBrowser,
  type WebsiteView,
} from "./website-browser"
import {
  type Builtin,
  websiteRoute,
  websiteRouteCurrent,
} from "./website-routes"

export type Entry = { origin: string; path: string }
export type Verified = {
  chrome: WebsiteBrowser
  privateLogin?: boolean
  routeVersion?: string
  loginPath?: string
  identifier?: WebsiteView["identifier"]
  route: string[]
  recipient: string
} & (
  | { manualOnly?: false; fields: "username" | "credentials" }
  | { manualOnly: true; fields: undefined }
)
type Probe = {
  id: string
  owner: string
  thread: string
  turn: string
  entry: Entry
  privateLogin: boolean
  builtin?: Builtin
  routeVersion?: string
  revision: string
  chrome: WebsiteBrowser
  expires: number
  busy: boolean
  route: string[]
  view?: WebsiteView
  mapping?: Record<string, string>
}
const launches = new Map<string, number[]>()
const probes = new Map<string, Probe>()
// Retain this after cancellation so another request from the issuing turn
// cannot buy another pair of attempts. New owner turns have distinct keys.
const published = new Set<string>()
const receipts = new Map<
  string,
  { signature: string; result: Record<string, unknown> }
>()
const blocked = (reason: string) => ({
  waiting: false,
  state: "blocked",
  reason,
})
const uuid = () => crypto.randomUUID()
function discard(p: Probe, transfer = false) {
  if (!probes.delete(p.id)) return
  if (!transfer) p.chrome.close()
}
export function entryFor(owner: string, thread: string, id: unknown) {
  const p = typeof id === "string" ? probes.get(id) : undefined
  return p?.owner === owner && p.thread === thread ? p.entry : undefined
}

export function websiteOperation(
  owner: string,
  body: Record<string, unknown>,
  run: () => Promise<Response>,
) {
  const { operation, session, mode } = body
  if (
    body.version !== 2 ||
    typeof session !== "string" ||
    typeof operation !== "string" ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operation)
  )
    return Response.json(
      { error: "Update the desktop for verified sign-in." },
      { status: 400 },
    )
  if (
    mode === "status" &&
    Object.keys(body).some(
      (k) => !["version", "kind", "session", "operation", "mode"].includes(k),
    )
  )
    return Response.json(blocked("invalid"))
  const key = JSON.stringify([owner, session, operation])
  const prev = receipts.get(key)
  if (mode === "status")
    return Response.json(prev?.result ?? blocked("expired"))
  const encoded = JSON.stringify(body)
  if (encoded.length > 2048) return Response.json(blocked("limited"))
  const signature = sha256(encoded)
  if (prev)
    return Response.json(
      prev.signature === signature ? prev.result : blocked("conflict"),
    )
  if (receipts.size >= 4096) return Response.json(blocked("limited"))
  const receipt = {
    signature,
    result: { state: "discovering", operation, waiting: false } as Record<
      string,
      unknown
    >,
  }
  receipts.set(key, receipt)
  setTimeout(() => receipts.delete(key), 16 * 60000).unref()
  return run()
    .then(async (res) => {
      receipt.result = res.ok
        ? ((await res.clone().json()) as Record<string, unknown>)
        : blocked("refused")
      if (receipt.result.waiting && typeof body.discovery === "string") {
        // Old operation IDs can only recover the final receipt after handoff.
        for (const prior of receipts.values())
          if (prior.result.discovery === body.discovery)
            prior.result = receipt.result
      }
      return res
    })
    .catch(() => {
      receipt.result = blocked("interrupted")
      return Response.json(receipt.result)
    })
}

type FirstForm = WebsiteView & { phase: "username" | "credentials" }
function form(view: WebsiteView): view is FirstForm {
  return (
    !view.external &&
    !view.refused &&
    (view.phase === "username" || view.phase === "credentials")
  )
}

function safeManual(view: WebsiteView, origin: string) {
  return (
    view.manualSafe === true &&
    (view.phase === "password" || view.phase === "code") &&
    !view.reason &&
    view.recipient === origin &&
    !view.external &&
    !view.refused &&
    !view.unavailable &&
    !view.ambiguous
  )
}

function approvedFirst(view: WebsiteView, origin: string, builtin?: Builtin) {
  if (
    view.recipient !== origin ||
    view.reason ||
    view.external ||
    view.refused ||
    view.unavailable ||
    view.ambiguous
  )
    return false
  if (!builtin) return true
  return form(view) && !!builtin.forms[view.phase]
}

function open(chrome: WebsiteBrowser, entry: Entry, builtin?: Builtin) {
  return chrome.run({
    action: "discover",
    ...entry,
    ...(builtin ? { builtin } : {}),
  })
}

export function rediscover(
  entry: Entry,
  route: string[],
  chrome: WebsiteBrowser,
  recipient: string,
  live: () => boolean,
  routeVersion?: string,
  manualOnly?: false,
): Promise<FirstForm | undefined>
export function rediscover(
  entry: Entry,
  route: string[],
  chrome: WebsiteBrowser,
  recipient: string,
  live: () => boolean,
  routeVersion: string | undefined,
  manualOnly: boolean,
): Promise<WebsiteView | undefined>
export async function rediscover(
  entry: Entry,
  route: string[],
  chrome: WebsiteBrowser,
  recipient: string,
  live: () => boolean,
  routeVersion?: string,
  manualOnly = false,
) {
  const privateLogin = process.env.OPEN_BOT_PRIVATE_LOGIN !== "0"
  const decision = privateLogin ? websiteRoute(entry.origin, entry.path) : null
  if (decision?.kind === "blocked") return
  const builtin = decision?.kind === "builtin" ? decision.builtin : undefined
  if (builtin && (route.length || entry.path !== builtin.path)) return
  const current = () =>
    live() &&
    (privateLogin
      ? websiteRouteCurrent(entry.origin, routeVersion) &&
        recipient === entry.origin
      : !routeVersion &&
        !manualOnly &&
        process.env.OPEN_BOT_PRIVATE_LOGIN === "0")
  if (!current()) return
  let view = await open(chrome, entry, builtin)
  for (const label of route) {
    if (!current()) return
    if (
      privateLogin &&
      (label !== "sign_in" ||
        view.entries?.length !== 1 ||
        !approvedFirst(view, entry.origin))
    )
      return
    const matches = view.entries?.filter((e) => e.label === label)
    if (matches?.length !== 1) return
    view = await chrome.run({ action: "enter", handle: matches[0].handle })
  }
  if (!current()) return
  if (privateLogin) {
    if (manualOnly && !builtin && safeManual(view, entry.origin)) {
      const fresh = await chrome.run({ action: "verify" })
      return current() &&
        fresh.phase === view.phase &&
        safeManual(fresh, entry.origin)
        ? fresh
        : undefined
    }
    if (!approvedFirst(view, entry.origin, builtin) || view.manualSafe) return
    if (!form(view)) return
    const fresh = await chrome.run({ action: "verify" })
    if (
      !current() ||
      !approvedFirst(fresh, entry.origin, builtin) ||
      fresh.manualSafe ||
      fresh.phase !== view.phase ||
      fresh.identifier !== view.identifier
    )
      return
  }
  if (form(view) && (view.recipient ?? entry.origin) === recipient) return view
}

export async function discoverWebsite(
  owner: string,
  thread: string,
  turn: string,
  entry: Entry,
  body: Record<string, unknown>,
  occupied: (origin: string) => number,
  live: () => Promise<boolean>,
  publish: (verified: Verified) => Response,
  publishDesktop?: () => Response,
) {
  const { mode, discovery, revision } = body
  const start = mode === "auto" || mode === "discover"
  const allowed = start
    ? ["origin", "path"]
    : mode === "select"
      ? ["discovery", "revision", "handle"]
      : mode === "request"
        ? ["discovery", "revision", "mapping"]
        : []
  if (
    !allowed.length ||
    Object.keys(body).some(
      (k) =>
        ![
          "version",
          "kind",
          "session",
          "operation",
          "mode",
          ...allowed,
        ].includes(k),
    )
  )
    return Response.json(blocked("invalid"))
  // The public endpoint always supplies this callback. The isolated
  // driver and its fixture tests have no desktop authority.
  const desktop = publishDesktop && desktopSite(entry.origin)
  const privateLogin = process.env.OPEN_BOT_PRIVATE_LOGIN !== "0"
  if (publishDesktop && !desktop) {
    const route = websiteRoute(entry.origin, entry.path)
    if (route.kind === "blocked") return Response.json(blocked(route.reason))
    if (reservedLoginOrigin(entry.origin))
      return Response.json(blocked("unsupported_route"))
  }
  if (desktop && publishDesktop) {
    if (!start || !desktop.paths.includes(entry.path))
      return Response.json(
        blocked(
          /^\/(?:o\/oauth2|oauth2)(?:\/|$)/.test(entry.path) &&
            desktop.name === "Google"
            ? "google_oauth_requires_external"
            : "unsupported_route",
        ),
      )
    const key = JSON.stringify([owner, thread, turn, desktop.origin])
    if (published.has(key)) return Response.json(blocked("already_requested"))
    if (published.size >= 4096) return Response.json(blocked("limited"))
    if (!(await live())) return Response.json(blocked("stale"))
    if (published.has(key)) return Response.json(blocked("already_requested"))
    const response = publishDesktop()
    if (response.ok) {
      published.add(key)
      setTimeout(() => published.delete(key), 16 * 60_000).unref()
    }
    return response
  }
  const decision = privateLogin ? websiteRoute(entry.origin, entry.path) : null
  if (decision?.kind === "blocked")
    return Response.json(blocked(decision.reason))
  if (privateLogin && !start) return Response.json(blocked("stale"))
  const turnKey = JSON.stringify([owner, thread, turn, entry.origin])
  if (privateLogin && published.has(turnKey))
    return Response.json(blocked("already_requested"))
  if (privateLogin && published.size >= 4096)
    return Response.json(blocked("limited"))
  let p: Probe
  if (start) {
    for (const previous of probes.values()) {
      if (
        previous.owner === owner &&
        previous.thread === thread &&
        previous.turn !== turn
      )
        discard(previous)
    }
    const active = [...probes.values()].filter((x) => x.owner === owner)
    if (
      active.some(
        (x) => x.thread === thread || x.entry.origin === entry.origin,
      ) ||
      active.length + occupied(entry.origin) >= 2
    )
      return Response.json(blocked("occupied"))
    const now = Date.now()
    const recent = (launches.get(owner) ?? []).filter((at) => now - at < 60000)
    if (recent.length >= 12) return Response.json(blocked("limited"))
    recent.push(now)
    launches.set(owner, recent)
    setTimeout(() => {
      if (launches.get(owner) === recent) launches.delete(owner)
    }, 60000).unref()
    p = {
      id: uuid(),
      owner,
      thread,
      turn,
      entry:
        decision?.kind === "builtin"
          ? { ...entry, path: decision.builtin.path }
          : entry,
      privateLogin,
      ...(decision?.kind === "builtin"
        ? { builtin: decision.builtin, routeVersion: decision.version }
        : {}),
      revision: uuid(),
      expires: Date.now() + 60000,
      busy: false,
      chrome: startWebsiteBrowser(),
      route: [],
    }
    probes.set(p.id, p)
    setTimeout(() => discard(p), 60000).unref()
  } else {
    const found =
      typeof discovery === "string" ? probes.get(discovery) : undefined
    if (
      !found ||
      found.owner !== owner ||
      found.thread !== thread ||
      found.privateLogin !== privateLogin ||
      found.busy ||
      found.revision !== revision
    )
      return Response.json(blocked("stale"))
    if (found.turn !== turn) {
      discard(found)
      return Response.json(blocked("expired"))
    }
    p = found
  }
  const fail = (reason: string) => {
    discard(p)
    return Response.json(blocked(reason))
  }
  // Stop the entire operation before the CLI transport gives up, even
  // across several automatic clicks. A later explicit choice gets its own budget.
  const deadline = setTimeout(() => discard(p), 29000)
  deadline.unref()
  const valid = () =>
    probes.get(p.id) === p &&
    Date.now() < p.expires &&
    !p.chrome.closed?.() &&
    (p.privateLogin
      ? websiteRouteCurrent(p.entry.origin, p.routeVersion)
      : process.env.OPEN_BOT_PRIVATE_LOGIN === "0")
  p.busy = true
  p.revision = uuid()
  try {
    const result = { waiting: false, discovery: p.id, revision: p.revision }
    let view = start ? await open(p.chrome, p.entry, p.builtin) : p.view
    if (!view) return fail("stale")
    if (mode === "request") {
      const map = body.mapping
      if (
        !p.mapping ||
        !map ||
        typeof map !== "object" ||
        Array.isArray(map) ||
        Object.keys(map).length !== Object.keys(p.mapping).length ||
        Object.entries(p.mapping).some(
          ([k, v]) => (map as Record<string, unknown>)[k] !== v,
        )
      )
        return fail("stale")
    }
    if (
      mode === "select" &&
      (!view.entries?.length || typeof body.handle !== "string" || !body.handle)
    )
      return fail("stale")
    let selected = mode === "select" ? body.handle : undefined
    while (
      view.entries?.length &&
      !form(view) &&
      !(privateLogin && view.manualSafe)
    ) {
      if (
        privateLogin &&
        (p.builtin ||
          !approvedFirst(view, p.entry.origin) ||
          view.entries.length !== 1 ||
          view.entries[0].label !== "sign_in")
      )
        return fail("ambiguous")
      if (!valid() || !(await live()) || !valid()) return fail("expired")
      if (p.route.length >= 3) return fail("no_form")
      if (
        !privateLogin &&
        !selected &&
        (mode !== "auto" || view.entries.length !== 1)
      ) {
        p.view = view
        return Response.json({
          ...result,
          state: "choice_required",
          choices: view.entries,
        })
      }
      const choice = selected
        ? view.entries.find((e) => e.handle === selected)
        : view.entries[0]
      if (!choice) return fail("stale")
      if (p.route.includes(choice.label)) return fail("no_form")
      selected = undefined
      p.route.push(choice.label)
      view = await p.chrome.run({ action: "enter", handle: choice.handle })
    }
    const complete = (verified: Verified) => {
      const res = publish(verified)
      if (privateLogin && res.ok) {
        published.add(turnKey)
        setTimeout(() => published.delete(turnKey), 16 * 60_000).unref()
      }
      discard(p, res.ok)
      return res
    }
    if (privateLogin && view.manualSafe) {
      // Only the driver can attest to a safe manual challenge. A missing
      // form, unapproved provider or unrelated page never creates a card.
      if (
        p.builtin ||
        !safeManual(view, p.entry.origin) ||
        !valid() ||
        !(await live()) ||
        !valid()
      )
        return fail("unsupported_route")
      const fresh = await p.chrome.run({ action: "verify" })
      if (
        !valid() ||
        fresh.phase !== view.phase ||
        !safeManual(fresh, p.entry.origin) ||
        !(await live()) ||
        !valid()
      )
        return fail("stale")
      return complete({
        chrome: p.chrome,
        privateLogin: true,
        manualOnly: true,
        fields: undefined,
        route: p.route,
        recipient: p.entry.origin,
        loginPath: p.entry.path,
      })
    }
    if (!form(view))
      return fail(
        view.ambiguous
          ? "ambiguous"
          : view.external || view.phase === "unsupported"
            ? "unsupported_route"
            : view.phase === "code" || view.phase === "device"
              ? "challenge"
              : "no_form",
      )
    if (!valid() || !(await live()) || !valid()) return fail("expired")
    if (privateLogin && !approvedFirst(view, p.entry.origin, p.builtin))
      return fail("unsupported_route")
    if (!privateLogin && (mode === "discover" || mode === "select")) {
      p.view = view
      p.mapping = {
        identifier: uuid(),
        ...(view.phase === "credentials" ? { password: uuid() } : {}),
        submit: uuid(),
      }
      return Response.json({
        ...result,
        state: "form_ready",
        identifier: view.identifier,
        mapping: p.mapping,
      })
    }
    const verified = await p.chrome.run({ action: "verify" })
    if (
      !valid() ||
      !form(verified) ||
      (privateLogin &&
        (verified.manualSafe ||
          !approvedFirst(verified, p.entry.origin, p.builtin))) ||
      verified.phase !== view.phase ||
      verified.identifier !== view.identifier ||
      verified.recipient !== view.recipient ||
      !(await live()) ||
      !valid()
    )
      return fail("stale")
    return complete({
      chrome: p.chrome,
      ...(privateLogin
        ? {
            privateLogin: true,
            routeVersion: p.routeVersion,
            loginPath: p.entry.path,
          }
        : {}),
      fields: view.phase,
      identifier: view.identifier,
      route: p.route,
      recipient: view.recipient ?? entry.origin,
    })
  } catch {
    return fail("interrupted")
  } finally {
    clearTimeout(deadline)
    p.busy = false
  }
}
