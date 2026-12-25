import { createHash, timingSafeEqual } from "node:crypto"
import type { Db, InstalledPlugin } from "@open-bot/db"
import { type PluginManifest, publicRouteAllowed } from "@open-bot/plugin-kit"
import { readBoundedBytes } from "./body-limit"
import { wakeDesktop } from "./desktop-wake"
import { endpoint, pluginSetupDone, pluginSetupInFlight } from "./docker"
import { HttpError, RetryableError } from "./http-error"
import {
  applyPublicHooksCachePolicy,
  stripDirectPageHeaders,
} from "./plugin-frame-proxy"
import {
  assertPageNotUpdating,
  canAcceptPluginPageSocket,
  ensurePluginPageServer,
  PAGE_START_RETRY_SECONDS,
  pageStateFor,
  pluginUpstreamUrl,
  type RegisteredPluginPageSocket,
  registerPluginPageSocket,
  sanitizePluginRest,
  touchPluginPageActivity,
} from "./plugin-pages"
import type { UpgradeServer } from "./preview"

// Public HTTP surface for plugin page servers. Canonical URLs are
// user-scoped, /hooks/<userId>/<pluginId>/<path>, so coexisting installs of
// one plugin id on a shared instance never collide. The short legacy form
// /hooks/<pluginId>/<path> stays as a deprecated alias. Both behave like a
// normal web server in front of the plugin — any method, HTML/assets/
// streams, WebSocket upgrades — opt-in per plugin via manifest
// dashboard.pages.public. A hit wakes a sleeping desktop, boots the page
// server, and proxies the request. An install may set an optional secret
// (header X-Open-Bot-Webhook-Secret or ?secret=) to require authentication.

export const WEBHOOK_BODY_MAX_BYTES = 25_000_000
export const WEBHOOK_UPSTREAM_TIMEOUT_MS = 30_000
const WEBHOOK_WINDOW_MS = 60_000
const WEBHOOK_WINDOW_MAX = 30
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/
const USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SECRET_HEADER = "x-open-bot-webhook-secret"
const ASYNC_PARAM = "ob_async"
export const WEBHOOK_SECRET_MAX_LENGTH = 128

// Every answer the control plane produces on /hooks carries this. A reverse
// proxy in front of the instance with a common `proxy_cache_valid any`
// template stores whatever has no policy: an opaque 404 answered before a
// reinstall was replayed after it while the route worked internally (#416,
// #417), and the first answer of a cold start could stand in for every
// later one (#403). The errors raised on the way out (a start still
// booting, a body too large) answer through httpErrorResponse, which sets
// the same header.
const NEVER_STORED = { "cache-control": "no-store" }

export type ParsedWebhookPath =
  | { kind: "user"; userId: string; pluginId: string; rest: string }
  | { kind: "legacy"; pluginId: string; rest: string }

export function parseWebhookPath(pathname: string): ParsedWebhookPath | null {
  // User-scoped canonical form: /hooks/<userId>/<pluginId>/<path>. Claimed
  // only when the first segment looks like a user id; anything else falls
  // through to the legacy alias below.
  const scoped = pathname.match(/^\/hooks\/([^/]+)\/([^/]+)(\/.*)?$/)
  if (scoped?.[1] && scoped[2] && USER_ID_PATTERN.test(scoped[1])) {
    const pluginId = scoped[2]
    if (!PLUGIN_ID_PATTERN.test(pluginId)) return null
    const rest = sanitizePluginRest(scoped[3])
    if (rest === null) return null
    return { kind: "user", userId: scoped[1], pluginId, rest }
  }
  // Deprecated alias: /hooks/<pluginId>/<path>.
  const legacy = pathname.match(/^\/hooks\/([^/]+)(\/.*)?$/)
  if (!legacy?.[1]) return null
  const pluginId = legacy[1]
  if (!PLUGIN_ID_PATTERN.test(pluginId)) return null
  const rest = sanitizePluginRest(legacy[2])
  if (rest === null) return null
  return { kind: "legacy", pluginId, rest }
}

export function webhookSecret(req: Request, url: URL) {
  const header = req.headers.get(SECRET_HEADER)?.trim()
  if (header) return header
  const query = url.searchParams.get("secret")?.trim()
  return query || null
}

// Query-string secrets leak into access logs, proxy logs, browser history,
// and Referer headers. The header is the canonical form; query-param secrets
// still work but every response announces the deprecation so callers migrate
// before header-only enforcement lands.
export function secretCameFromQuery(req: Request, url: URL) {
  if (req.headers.get(SECRET_HEADER)?.trim()) return false
  return Boolean(url.searchParams.get("secret")?.trim())
}

export function withSecretDeprecation(response: Response): Response {
  const out = new Response(response.body, response)
  out.headers.set("deprecation", "true")
  out.headers.set(
    "warning",
    "299 open-bot - The secret query parameter is deprecated; send X-Open-Bot-Webhook-Secret as a header instead. Query secrets will stop being accepted.",
  )
  return out
}

function secretMatches(candidate: string | null, provided: string) {
  if (!candidate) return false
  const left = createHash("sha256").update(candidate).digest()
  const right = createHash("sha256").update(provided).digest()
  return timingSafeEqual(left, right)
}

export type WebhookTarget =
  | { kind: "ok"; row: InstalledPlugin }
  | { kind: "not_found" }
  | { kind: "ambiguous" }

export function publicPagesEnabled(manifest: PluginManifest) {
  const pages = manifest.dashboard?.pages
  return Boolean(pages?.entry && pages.public === true)
}

// One plugin id may be installed by several users on a shared instance.
// Secured installs only match with their secret; public installs resolve
// directly when unambiguous. Only reached via the deprecated legacy form —
// user-scoped URLs go through resolveUserWebhookTarget.
export function resolveWebhookTarget(
  db: Db,
  pluginId: string,
  secret: string | null,
): WebhookTarget {
  const candidates = db
    .installedPluginsByPluginId(pluginId)
    .filter(
      (row) =>
        row.enabled && publicPagesEnabled(row.manifest as PluginManifest),
    )
  if (candidates.length === 0) return { kind: "not_found" }
  if (secret) {
    const row = candidates.find((row) =>
      secretMatches(row.webhookToken, secret),
    )
    return row ? { kind: "ok", row } : { kind: "not_found" }
  }
  const pub = candidates.filter((row) => !row.webhookToken)
  if (pub.length === 1) return { kind: "ok", row: pub[0] as InstalledPlugin }
  if (pub.length > 1) return { kind: "ambiguous" }
  return { kind: "not_found" }
}

// Canonical user-scoped resolution: (userId, pluginId) is unique, so the
// lookup is direct — secured installs still demand their secret.
export function resolveUserWebhookTarget(
  db: Db,
  userId: string,
  pluginId: string,
  secret: string | null,
): WebhookTarget {
  const row = db.installedPlugin(userId, pluginId)
  if (
    !row ||
    !row.enabled ||
    !publicPagesEnabled(row.manifest as PluginManifest)
  ) {
    return { kind: "not_found" }
  }
  if (row.webhookToken) {
    if (!secret || !secretMatches(row.webhookToken, secret)) {
      return { kind: "not_found" }
    }
    return { kind: "ok", row }
  }
  if (secret) return { kind: "not_found" }
  return { kind: "ok", row }
}

const hits = new Map<string, number[]>()
let sweep: ReturnType<typeof setTimeout> | undefined

// One timer for all active installs. Also forget one-off callers that
// never visit again, without a scan on the request path.
function scheduleSweep() {
  if (sweep || !hits.size) return
  sweep = setTimeout(() => {
    sweep = undefined
    const cutoff = Date.now() - WEBHOOK_WINDOW_MS
    for (const [key, timestamps] of hits) {
      if ((timestamps.at(-1) ?? 0) <= cutoff) hits.delete(key)
    }
    scheduleSweep()
  }, WEBHOOK_WINDOW_MS)
  sweep.unref()
}

export function webhookRetryAfter(userId: string, pluginId: string) {
  const key = `${userId}\0${pluginId}`
  const now = Date.now()
  const recent = (hits.get(key) ?? []).filter(
    (at) => now - at < WEBHOOK_WINDOW_MS,
  )
  if (recent.length >= WEBHOOK_WINDOW_MAX) {
    hits.set(key, recent)
    return Math.max(
      1,
      Math.ceil((WEBHOOK_WINDOW_MS - (now - recent[0])) / 1000),
    )
  }
  recent.push(now)
  hits.set(key, recent)
  scheduleSweep()
  return 0
}

export function clearWebhookState() {
  clearTimeout(sweep)
  sweep = undefined
  hits.clear()
}

export function webhookHeaders(headers: Headers, token: string) {
  const out = new Headers(headers)
  out.delete("host")
  out.delete("accept-encoding")
  out.delete("cookie")
  out.delete("authorization")
  // Only control supplies platform context, credentials and permissions.
  // A caller cannot supply a newer platform header an older proxy overlooked.
  for (const name of headers.keys()) {
    if (name.startsWith("x-open-bot-")) out.delete(name)
  }
  out.set("x-open-bot-page-token", token)
  return out
}

function checkCaller(req: Request) {
  if (req.signal.aborted)
    throw new HttpError(499, "webhook request cancelled", "webhook_cancelled")
}

async function readWebhookBody(req: Request) {
  if (req.method === "GET" || req.method === "HEAD") return undefined
  try {
    const bytes = await readBoundedBytes(
      req,
      WEBHOOK_BODY_MAX_BYTES,
      "webhook_body",
      "webhook body too large",
      req.signal,
    )
    return bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes)
  } catch (error) {
    checkCaller(req)
    throw error
  }
}

function webhookQuery(url: URL, row: InstalledPlugin) {
  const query = new URLSearchParams(url.searchParams)
  query.delete(ASYNC_PARAM)
  if (row.webhookToken) query.delete("secret")
  return query.toString()
}

function discardReply(response: Response) {
  // No consumer will read this response. Release even a long-lived SSE
  // connection without waiting for a remote peer to finish its cleanup.
  void response.body?.cancel().catch(() => {})
}

type PageServerState = NonNullable<ReturnType<typeof pageStateFor>>

export async function forwardToPlugin(
  req: Request,
  url: URL,
  row: InstalledPlugin,
  parsed: ParsedWebhookPath,
  state: Pick<PageServerState, "port" | "token">,
  body: BodyInit | undefined,
  base: string,
  detached = false,
): Promise<Response> {
  const dest = pluginUpstreamUrl(base, parsed.rest, webhookQuery(url, row))
  // The deadline covers reaching the plugin (headers), not the body —
  // long-lived responses (SSE, downloads) keep streaming after that.
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    WEBHOOK_UPSTREAM_TIMEOUT_MS,
  )
  let upstream: Response
  try {
    upstream = await fetch(dest, {
      method: req.method,
      headers: webhookHeaders(req.headers, state.token),
      body,
      redirect: "manual",
      signal: detached
        ? controller.signal
        : AbortSignal.any([controller.signal, req.signal]),
    })
  } catch (error) {
    if (!detached) checkCaller(req)
    const name = error instanceof Error ? error.name : ""
    if (name === "TimeoutError" || name === "AbortError") {
      throw new HttpError(
        504,
        "plugin page server did not respond in time",
        "webhook_timeout",
      )
    }
    throw new HttpError(
      502,
      "plugin page server is not responding",
      "webhook_page_server",
    )
  } finally {
    clearTimeout(timer)
  }
  // Public /hooks/ sits on the dashboard origin: strip upstream Set-Cookie
  // and wildcard CORS headers (plus stale content-encoding/length from Bun
  // fetch decompression) so a public plugin cannot plant dashboard cookies or
  // accidentally open cross-origin LAN/VPN browser access (#395).
  return applyPublicHooksCachePolicy(stripDirectPageHeaders(upstream))
}

function starting() {
  return new RetryableError(
    503,
    "plugin page is starting or restarting",
    "plugin_page_starting",
    PAGE_START_RETRY_SECONDS,
  )
}

// Desktop wake starts the pack refresh and payload restoration in the
// background. Give that shared job a short head start, never cancel it or
// leave a deferred delivery behind when the request runs out of time.
async function waitForSetup(userId: string) {
  if (!pluginSetupInFlight(userId)) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pluginSetupDone(userId),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  if (pluginSetupInFlight(userId)) throw starting()
}

// Entry point wired in server.ts ahead of /api/ dispatch. No cookie auth —
// the URL is public; a secret is checked only when the install set one.
// Lookup failures answer a plain 404 so the surface leaks nothing. Every
// answer here is the control plane's own, so each is uncacheable.
export async function handlePluginWebhook(
  req: Request,
  url: URL,
  db: Db,
  server: UpgradeServer,
): Promise<Response | undefined> {
  const parsed = parseWebhookPath(url.pathname)
  if (!parsed)
    return new Response("not found", { status: 404, headers: NEVER_STORED })
  checkCaller(req)
  const secret = webhookSecret(req, url)
  const deprecate = (res: Response) =>
    secretCameFromQuery(req, url) ? withSecretDeprecation(res) : res
  const resolve = () =>
    parsed.kind === "user"
      ? resolveUserWebhookTarget(db, parsed.userId, parsed.pluginId, secret)
      : resolveWebhookTarget(db, parsed.pluginId, secret)
  const target = resolve()
  if (target.kind === "not_found") {
    return new Response("not found", { status: 404, headers: NEVER_STORED })
  }
  if (target.kind === "ambiguous") {
    return Response.json(
      {
        error: "this plugin id is ambiguous on this instance — set a secret",
        code: "webhook_ambiguous",
      },
      { status: 409, headers: NEVER_STORED },
    )
  }
  const missing = () =>
    new Response("not found", { status: 404, headers: NEVER_STORED })
  // Resolve legacy aliases again too. A second install must never cause
  // an in-flight request to switch accounts, even if the route is public.
  const authorized = (current: WebhookTarget) => {
    if (current.kind !== "ok") return null
    const row = current.row
    if (row.id !== target.row.id || row.userId !== target.row.userId)
      return null
    const user = db.userById(row.userId)
    if (!user || user.disabled || !db.desktop(row.userId)) return null
    const routes = (row.manifest as PluginManifest).dashboard?.pages
      ?.publicRoutes
    return publicRouteAllowed(routes, parsed.rest) ? row : null
  }
  // Deny private paths before throttle or wake.
  if (!authorized(target)) return missing()
  const { userId, pluginId } = target.row
  const retry = webhookRetryAfter(userId, pluginId)
  if (retry) {
    return Response.json(
      { error: "too many webhook requests", code: "webhook_throttled" },
      {
        status: 429,
        headers: { ...NEVER_STORED, "retry-after": String(retry) },
      },
    )
  }
  if (Number(req.headers.get("content-length")) > WEBHOOK_BODY_MAX_BYTES)
    throw new HttpError(413, "webhook body too large", "webhook_body")
  assertPageNotUpdating(userId, pluginId)
  if (!(await wakeDesktop(db, userId))) return missing()
  checkCaller(req)
  await waitForSetup(userId)
  checkCaller(req)
  const row = authorized(resolve())
  if (!row) return missing()
  assertPageNotUpdating(userId, pluginId)
  const port = await ensurePluginPageServer(userId, row)
  checkCaller(req)
  const state = pageStateFor(userId, pluginId)
  if (!state || state.port !== port) throw starting()

  // Buffer before the 202. After the last await, check the actual process
  // and access again, then hand off exactly once for HTTP, async or WS.
  const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket"
  const body = upgrade ? undefined : await readWebhookBody(req)
  checkCaller(req)
  const base = await endpoint(userId, "opencode", port)
  checkCaller(req)
  const current = authorized(resolve())
  if (!current) return missing()
  assertPageNotUpdating(userId, pluginId)
  if (
    pluginSetupInFlight(userId) ||
    pageStateFor(userId, pluginId) !== state ||
    state.revision !== row.frameRevision ||
    current.frameRevision !== row.frameRevision ||
    current.version !== row.version
  )
    throw starting()
  // The approved route belongs to a particular revision. Keep just its
  // identity for the socket lifetime, not the parsed manifest or readme.
  const { id, frameRevision, webhookToken } = current
  const isAlive = () =>
    pageStateFor(userId, pluginId) === state &&
    db.publicWebhookActive(userId, pluginId, id, frameRevision, webhookToken)
  touchPluginPageActivity(userId, pluginId)
  if (upgrade) {
    if (!canAcceptPluginPageSocket(userId, pluginId, "public")) {
      return new Response("too many websockets", {
        status: 429,
        headers: NEVER_STORED,
      })
    }
    let reg: RegisteredPluginPageSocket | null = null
    const ok = server.upgrade(req, {
      data: {
        kind: "proxy",
        target: pluginUpstreamUrl(
          base.replace(/^http/, "ws"),
          parsed.rest,
          webhookQuery(url, row),
        ).toString(),
        // Public /hooks carries ONLY the page token — never the owner token,
        // thread headers, or webhook secret.
        upstreamHeaders: {
          "x-open-bot-page-token": state.token,
        },
        upstream: null,
        queue: [],
        onOpen: (close) => {
          if (!isAlive()) return false
          reg = registerPluginPageSocket(userId, pluginId, close, {
            surface: "public",
            isAlive,
          })
          return reg !== null
        },
        onActivity: () => {
          if (!isAlive()) return false
          reg?.touch()
          touchPluginPageActivity(userId, pluginId)
          return true
        },
        onClose: () => {
          reg?.unregister()
          reg = null
        },
      },
    })
    return ok
      ? undefined
      : new Response("upgrade failed", { status: 400, headers: NEVER_STORED })
  }
  if (url.searchParams.get(ASYNC_PARAM) === "1") {
    // Once accepted, the POST outlives its caller. Never replay it.
    void forwardToPlugin(req, url, row, parsed, state, body, base, true).then(
      discardReply,
      () => {},
    )
    return deprecate(
      Response.json(
        { ok: true, accepted: true },
        { status: 202, headers: NEVER_STORED },
      ),
    )
  }
  const response = await forwardToPlugin(
    req,
    url,
    row,
    parsed,
    state,
    body,
    base,
  )
  // A dispatched POST may have committed already. Never return a retry hint
  // or expose the delayed response after a revocation.
  if (req.signal.aborted || !isAlive()) {
    discardReply(response)
    return missing()
  }
  return deprecate(response)
}
