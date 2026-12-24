import type { Db, User } from "@open-bot/db"
import { resolveDesktopDaemon } from "./desktop-daemon"
import { endpoint, opencodeExec } from "./docker"
import { HttpError } from "./http-error"
import {
  FRAME_ANSWER_HEADER,
  FRAME_STORAGE_SHIM,
  framePathLeavesOrigin,
  PREVIEW_HTML_LIMIT,
  parsePreviewFramePath,
  previewFrameCors,
  previewFrameUrl,
  REDIRECT_STATUSES,
  rewritePageRedirectLocation,
  rewritePreviewBody,
  rewritePreviewCss,
  rewritePreviewHtml,
  stripPreviewRequestHeaders,
  stripPreviewResponseHeaders,
} from "./plugin-frame-proxy"
import { resolveRootSession, screenSessionId } from "./screens"

export {
  FRAME_ANSWER_HEADER,
  FRAME_STORAGE_SHIM,
  framePathLeavesOrigin,
  PREVIEW_HTML_LIMIT,
  parsePreviewFramePath,
  previewFrameCors,
  previewFrameUrl,
  rewritePreviewCss,
  rewritePreviewHtml,
}

export const PREVIEW_PORT_MIN = 4700
export const PREVIEW_PORT_MAX = 4719
export const PREVIEW_TTL_MS = 10 * 60 * 1000
// Connect plus response headers, per proxied request. Cleared once the
// headers arrive, so a streamed body (SSE, a slow download) is never cut.
export const PREVIEW_UPSTREAM_TIMEOUT_MS = 30_000
// How long a frame navigation waits for a sleeping desktop to come back.
// The wake itself is the shared idempotent start and keeps running past
// this; the request answers "waking, retry" instead of holding the edge.
export const PREVIEW_WAKE_WAIT_MS = 20_000
// A failed or unfinished wake is not retried more often than this per user.
export const PREVIEW_WAKE_COOLDOWN_MS = 60_000
// The preview servers stop with the desktop while the registry survives, so
// an unreachable port earns one automatic `ob-preview up` per session per
// window; a preview that stays down under a running desktop is the agent's
// to restart, and must not be re-run on every frame request.
export const PREVIEW_REVIVE_COOLDOWN_MS = 60_000
// A relaunch that served gives the window back ten seconds after it served —
// not at once, so a server that answers one request and dies is not
// relaunched per request.
export const PREVIEW_REVIVE_REGAP_MS = 10_000
const WAKE_RETRY_SECONDS = 10
const UPSTREAM_ALIVE_TIMEOUT_MS = 1_500
// The restart exec is bounded like the request that waits on it.
const PREVIEW_RESTART_TIMEOUT_MS = 60_000

const PORT_CACHE_MS = 5_000
// A missing registration is remembered too, briefly: an open page keeps
// asking while its desktop sleeps, and each ask must not be an exec. Every
// path that may wake or wait re-reads the registry uncached.
const PORT_CACHE_NULL_MS = 2_000

export const PREVIEW_REPLY =
  "To show a page, a site design, or a small web app, load the preview skill and run ob-preview with this thread's screen id. Use that dev server so edits hot-reload. End the reply with ![short title](open-bot://preview). The chat embeds the page. Do not paste the HTML as the only deliverable."

type Grant = {
  userId: string
  sessionId: string
  expiresAt: number
  active: () => boolean
}

// Capture only the minting authority. Never keep the whole browser request
// or the user's provider settings alive for the lifetime of a frame.
export function previewAccess(
  db: Db,
  userId: string,
  sessionHash: string | null,
) {
  const token = db.desktop(userId)?.llmToken
  return () => {
    try {
      return (
        !!token && db.desktopAccessRole(userId, sessionHash, token, Date.now()) !== null
      )
    } catch {
      return false
    }
  }
}

export type UpgradeServer = {
  // Bun's server: drops the listener idle timeout for one request. A
  // frame request that wakes a desktop holds open for its whole boot.
  timeout?(req: Request, seconds: number): void
  upgrade(
    req: Request,
    options: {
      data: {
        kind: "proxy"
        previewHeaders?: Record<string, string>
        upstreamHeaders?: Record<string, string>
        target: string
        upstream: WebSocket | null
        queue: (string | Buffer)[]
        queueBytes?: number
        onOpen?: (
          close: (code?: number, reason?: string) => void,
        ) => boolean | void
        onActivity?: () => boolean | void
        onClose?: () => void
      }
    },
  ): boolean
}

const grants = new Map<string, Grant>()
type PortEntry = {
  port: number | null
  at: number
  auth?: PreviewRegistry["auth"]
}
const portCache = new Map<string, PortEntry>()
const portReads = new Map<string, Promise<PortEntry>>()
// One in-flight restart per session: a page load fires many frame requests
// at once, and two concurrent `ob-preview up` runs race on one registry.
const restarts = new Map<string, Promise<PortEntry | null>>()
// The last wake per user that did not finish cleanly, and the last automatic
// preview relaunch per session: both bound how often a failing path retries.
type WakeOutcome = "failed" | "timeout"
const lastWake = new Map<
  string,
  { at: number; outcome: WakeOutcome; error?: unknown }
>()
const wakeJobs = new Map<string, Promise<WakeResult>>()
const reviveWindows = new Map<string, { at: number; served: boolean }>()
// An answer that is not "up" is kept a few seconds, as it was given: an
// open page keeps asking while its desktop sleeps or boots, and each ask
// must not be a docker call.
const AWAKE_MEMO_MS = 5_000
const awakeMemo = new Map<string, { at: number; phase: DesktopPhase }>()

// Whether the session may rerun its registration: never inside the window
// of a relaunch that did not serve, and not right behind one that did.
function reviveAllowed(key: string) {
  const window = reviveWindows.get(key)
  if (!window) return true
  return (
    Date.now() - window.at >=
    (window.served ? PREVIEW_REVIVE_REGAP_MS : PREVIEW_REVIVE_COOLDOWN_MS)
  )
}

// The relaunch did what it is for — the port answered — so the session's
// window is its own again a moment later: a desktop that sleeps once more
// under the page gets a relaunch for that sleep, not a refusal left over.
function reviveServed(key: string) {
  if (!reviveWindows.has(key)) return
  // Counted from the moment it served, not from its launch: a slow entry
  // must not give the window back the moment it first answers.
  reviveWindows.set(key, { at: Date.now(), served: true })
}

export function previewRegistryPath(sessionId: string) {
  return `/home/agent/.open-bot/preview/${sessionId}`
}

export function previewPortAllowed(port: number) {
  return (
    Number.isInteger(port) &&
    port >= PREVIEW_PORT_MIN &&
    port <= PREVIEW_PORT_MAX
  )
}

// Roots the preview proxy may serve: the agent's workspace and the plugin dev
// checkouts. Both are agent-writable already, so the capability token in the
// frame URL stays the real gate; this keeps a rogue registry file from
// pointing the proxy anywhere it likes.
export function previewRootAllowed(root: string) {
  if (root.includes("\0") || root.includes("..")) return false
  return (
    root === "/home/agent/workspace" ||
    root.startsWith("/home/agent/workspace/") ||
    root === "/home/agent/plugins-create" ||
    root.startsWith("/home/agent/plugins-create/")
  )
}

export function parsePreviewRegistry(
  text: string,
): { port: number; root: string } | null {
  const [portRaw, rootRaw] = text.split("\n")
  const port = Number(portRaw?.trim())
  if (!previewPortAllowed(port)) return null
  const root = rootRaw?.trim() ?? ""
  if (!previewRootAllowed(root)) return null
  return { port, root }
}

export type PreviewRegistry = {
  auth?: { page: string; owner: string }
  port: number
  root: string
  kind: "dir" | "entry"
  // The entry file for an entry preview, null for a directory preview or
  // any registration that does not name a usable one.
  entry: string | null
}

// Five legacy lines, then optional per-launch plugin preview credentials.
export function parsePreviewRegistryFull(text: string): PreviewRegistry | null {
  const basic = parsePreviewRegistry(text)
  if (!basic) return null
  const [, , , kindRaw, entryRaw, page, owner] = text.split("\n")
  const kind = kindRaw?.trim()
  const entry = entryRaw?.trim() ?? ""
  // Only a well-formed entry registration names an entry; anything else
  // restarts as a directory preview of the root (the script re-validates
  // both against the allowed roots before it runs anything).
  const named =
    kind === "entry" &&
    entry.startsWith("/") &&
    !entry.includes("\0") &&
    previewRootAllowed(entry) &&
    entry.slice(0, entry.lastIndexOf("/")) === basic.root
  return {
    ...basic,
    ...(named &&
    entry.startsWith("/home/agent/plugins-create/") &&
    page &&
    owner &&
    page !== owner &&
    [page, owner].every((v) => /^[a-f0-9-]{36}$/.test(v))
      ? { auth: { page, owner } }
      : {}),
    kind: named ? "entry" : "dir",
    entry: named ? entry : null,
  }
}

// parsePreviewFramePath, framePathLeavesOrigin, and previewFrameUrl live in
// `./plugin-frame-proxy.ts` so the standalone desktop preview simulator shares
// the exact path validation and URL prefix rules with zero drift.

// All grants have the same sliding TTL. Move a touched grant to the tail
// so minting needs to visit only the expired prefix.
function expireGrants(now: number) {
  for (const [token, grant] of grants) {
    if (grant.expiresAt > now) break
    grants.delete(token)
  }
}

// A closed page might never make another request. Release its credentials
// and short-lived cooldowns even if the desktop or the thread was deleted.
let sweep: ReturnType<typeof setTimeout> | undefined
function scheduleSweep() {
  if (sweep) return
  sweep = setTimeout(() => {
    sweep = undefined
    const now = Date.now()
    expireGrants(now)
    for (const [key, entry] of portCache)
      if (now - entry.at >= PORT_CACHE_MS) portCache.delete(key)
    for (const [key, entry] of awakeMemo)
      if (now - entry.at >= AWAKE_MEMO_MS) awakeMemo.delete(key)
    for (const [key, entry] of lastWake)
      if (now - entry.at >= PREVIEW_WAKE_COOLDOWN_MS) lastWake.delete(key)
    for (const key of reviveWindows.keys())
      if (reviveAllowed(key)) reviveWindows.delete(key)
    if (
      grants.size ||
      portCache.size ||
      awakeMemo.size ||
      lastWake.size ||
      reviveWindows.size
    )
      scheduleSweep()
  }, 60_000)
  sweep.unref()
}

export function mintPreviewToken(
  userId: string,
  sessionId: string,
  active: () => boolean,
  now = Date.now(),
) {
  expireGrants(now)
  scheduleSweep()
  const token = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url")
  const expiresAt = now + PREVIEW_TTL_MS
  grants.set(token, { userId, sessionId, expiresAt, active })
  return { token, expiresAt, frameUrl: previewFrameUrl(token) }
}

function currentGrant(token: string, now = Date.now()): Grant | null {
  const grant = grants.get(token)
  if (!grant || grant.expiresAt <= now || !grant.active()) {
    grants.delete(token)
    return null
  }
  return grant
}

export function touchPreviewToken(
  token: string,
  now = Date.now(),
): Grant | null {
  const grant = currentGrant(token, now)
  if (!grant) return null
  grants.delete(token)
  grant.expiresAt = now + PREVIEW_TTL_MS
  grants.set(token, grant)
  return grant
}

// Live frame grants: what the mint sweep above keeps bounded.
export function previewGrantCount() {
  return grants.size
}

export function clearPreviewTokens() {
  clearTimeout(sweep)
  sweep = undefined
  grants.clear()
  portCache.clear()
  portReads.clear()
  restarts.clear()
  lastWake.clear()
  wakeJobs.clear()
  reviveWindows.clear()
  awakeMemo.clear()
}

export async function readPreviewRegistry(
  userId: string,
  sessionId: string,
): Promise<PreviewRegistry | null> {
  if (!screenSessionId(sessionId)) return null
  const result = await opencodeExec(userId, [
    "cat",
    "--",
    previewRegistryPath(sessionId),
  ])
  if (result.code !== 0) return null
  return parsePreviewRegistryFull(result.stdout)
}

// A cold page can request dozens of assets at once. Share that lookup,
// and always keep the launch credentials paired with the port we read.
function readPort(userId: string, sessionId: string): Promise<PortEntry> {
  const key = `${userId}\0${sessionId}`
  const existing = portReads.get(key)
  if (existing) return existing
  const pending = readPreviewRegistry(userId, sessionId)
    .then((registry) => {
      const entry = {
        port: registry?.port ?? null,
        auth: registry?.auth,
        at: Date.now(),
      }
      if (portReads.get(key) === pending) {
        portCache.set(key, entry)
        scheduleSweep()
      }
      return entry
    })
    .finally(() => {
      if (portReads.get(key) === pending) portReads.delete(key)
    })
  portReads.set(key, pending)
  return pending
}

// A desktop that slept lost every preview server (its containers stop with
// it) while the registry files live on the home volume, so a request that
// comes back after the sleep still reaches a dead port. This reruns the
// agent's own registration through `ob-preview up` — the command the agent
// would run, on the desktop, with the script's own root/entry validation —
// and answers the port it took, or null when nothing came up. It is the
// rate-limited `revivePreview` that calls it (once per session per window,
// never for a session whose registry is gone), so a preview that is really
// down is not relaunched on every frame request.
function restartPreviewAfterWake(
  userId: string,
  sessionId: string,
  registry: PreviewRegistry,
): Promise<PortEntry | null> {
  const key = `${userId}\0${sessionId}`
  const existing = restarts.get(key)
  if (existing) return existing
  const promise = restartPreviewAfterWakeInner(
    userId,
    sessionId,
    registry,
  ).finally(() => {
    if (restarts.get(key) === promise) restarts.delete(key)
  })
  restarts.set(key, promise)
  return promise
}

async function restartPreviewAfterWakeInner(
  userId: string,
  sessionId: string,
  registry: PreviewRegistry,
) {
  const key = `${userId}\0${sessionId}`
  if (!reviveAllowed(key)) return null
  reviveWindows.set(key, { at: Date.now(), served: false })
  const target =
    registry.kind === "entry" && registry.entry
      ? ["--entry", registry.entry]
      : [registry.root]
  const result = await within(
    opencodeExec(userId, [
      "/usr/local/bin/ob-preview",
      "up",
      "--session",
      sessionId,
      ...target,
    ]),
    PREVIEW_RESTART_TIMEOUT_MS,
  ).catch(() => null)
  portCache.delete(key)
  portReads.delete(key)
  if (!result || result.ok !== true || result.value.code !== 0) return null
  // Use the new registration for this retry. The next request must
  // independently confirm that the relaunched server is still registered.
  const latest = await readPreviewRegistry(userId, sessionId).catch(() => null)
  return latest && { port: latest.port, auth: latest.auth, at: Date.now() }
}

// A promise raced against a deadline: the loser is left running (the wake
// and the restart are shared, idempotent jobs) and never rejects late.
export type Within<T> =
  | { ok: true; value: T }
  | { ok: false; timedOut: true }
  | { ok: false; error: unknown }

function within<T>(promise: Promise<T>, ms: number): Promise<Within<T>> {
  return new Promise((resolve) => {
    let settled = false
    const done = (value: Within<T>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => done({ ok: false, timedOut: true }), ms)
    promise.then(
      (value) => done({ ok: true, value }),
      (error) => done({ ok: false, error }),
    )
  })
}

async function cachedPreviewPort(userId: string, sessionId: string) {
  const key = `${userId}\0${sessionId}`
  const hit = portCache.get(key)
  const now = Date.now()
  if (
    hit &&
    now - hit.at < (hit.port === null ? PORT_CACHE_NULL_MS : PORT_CACHE_MS)
  )
    return { ...hit, cached: true }
  return { ...(await readPort(userId, sessionId)), cached: false }
}

// stripPreviewResponseHeaders, rewritePreviewBody, FRAME_ANSWER_HEADER, and
// previewFrameCors live in `./plugin-frame-proxy.ts`.

function ownAnswer(req: Request, response: Response) {
  const headers = new Headers(response.headers)
  headers.set(FRAME_ANSWER_HEADER, "error")
  return previewFrameCors(
    req,
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  )
}

// The dashboard's embed answered through an uncaught throw before (#182):
// a dead preview port turned into a bare 500 "request failed", which the
// edge reports as 502 while the agent's own `curl 127.0.0.1` answers 200.
// Every hop the proxy adds is now a structured 502 naming the port and
// the hop that failed.
function upstreamError(
  req: Request,
  port: number,
  hop: string,
  error: unknown,
) {
  // The endpoint hop's text is docker's own ("No such container:
  // ob-oc-<user key>"): it names the user's container, so that hop carries
  // a fixed sentence instead.
  const reason =
    hop === "endpoint"
      ? "the desktop container address could not be resolved"
      : error instanceof Error
        ? error.message
        : String(error)
  return frameAnswer(
    req,
    502,
    {
      error: "preview upstream unreachable",
      code: "preview_upstream_unreachable",
      port,
      hop,
      reason: reason.slice(0, 200),
    },
    {
      title: "The preview could not be reached",
      detail: `The control plane could not reach the preview server (${hop}). Reload the page in a moment; if it stays, the agent's \`ob-preview relay\` names the hop.`,
    },
  )
}

type UpstreamAttempt =
  | { response: Response; hop?: undefined }
  | {
      response?: undefined
      hop: "upstream_connect" | "upstream_timeout"
      error: unknown
    }

// One upstream fetch bounded on connect plus headers only: the timer is
// cleared the moment the headers arrive, so a long-lived streamed body is
// never cut, and the hop names whether nothing answered or nothing came
// back in time.
async function fetchUpstream(
  dest: URL,
  req: Request,
  headers: Headers,
  timeoutMs: number,
  methodOverride?: string,
): Promise<UpstreamAttempt> {
  const method = methodOverride ?? req.method
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const response = await fetch(dest, {
      method,
      headers,
      redirect: "manual",
      body: method === "GET" || method === "HEAD" ? undefined : req.body,
      duplex: "half",
      signal: AbortSignal.any([controller.signal, req.signal]),
    } as RequestInit)
    return { response }
  } catch (error) {
    return { hop: timedOut ? "upstream_timeout" : "upstream_connect", error }
  } finally {
    clearTimeout(timer)
  }
}

export type PreviewProxyOptions = {
  // Makes sure the caller's desktop is running — wakes a sleeping one
  // through the shared idempotent path, for a navigation of the embed that
  // has the person behind it (a click: isEmbedNavigation + userActivated).
  // The server wiring provides it; tests inject a fake. Without it a
  // sleeping desktop answers 404 as before.
  wake?: (userId: string) => Promise<unknown>
  // The desktop's start already in flight, if any: what a load with nobody
  // behind it may wait on — and only wait on.
  inflight?: (userId: string) => Promise<unknown> | null | undefined
  // The desktop's state, as `desktopPhase` reports it. A desktop that is
  // up owes nobody a wake — and a wake touches its idle clock; one that is
  // starting is only ever waited on. Unknown reads as sleeping.
  phase?: (userId: string) => Promise<"running" | "starting" | "sleeping">
  language?: string
  upstreamTimeoutMs?: number
  wakeWaitMs?: number
}

type DesktopPhase = "running" | "starting" | "sleeping"

// A load of the embed: the frame's own document, any way it is loaded.
// The line is the browser's Fetch Metadata, recorded from Chrome 154
// against a sandboxed iframe like the dashboard's: every navigation of the
// frame — its first load, a reload, a click or a script inside it, a form
// or a meta refresh — carries `sec-fetch-mode: navigate` + `sec-fetch-dest:
// iframe`; the page's script and fetches are cross-site with another mode
// (`no-cors`/`cors`, `script`/`empty`); a websocket upgrade carries no
// Fetch Metadata at all.
export function isEmbedNavigation(req: Request): boolean {
  return (
    req.headers.get("sec-fetch-mode") === "navigate" &&
    req.headers.get("sec-fetch-dest") === "iframe"
  )
}

// ...and whether the person is behind it: Chrome adds `sec-fetch-user: ?1`
// to a navigation only on user activation (a click on a link in the
// preview, Enter on a focused one, a form submit) — never to the frame's
// first load, a parent-driven reload, a script navigation or a meta refresh.
export function userActivated(req: Request): boolean {
  return req.headers.get("sec-fetch-user") === "?1"
}

export type FrameNotice = {
  title: string
  detail?: string
  reloadAfter?: number
  link?: { href: string; label: string }
}

// The small standalone document behind a control-plane notice in a frame:
// title, a line of detail, an optional link, and — when the answer is one the
// page may repeat by itself — a meta refresh that reloads the frame. It is
// the only thing a notice page may do: under `default-src 'none'` it loads
// nothing and runs no script. The inline colors are the light ones; a dark
// system gets a dark page through the sheet, which is why it overrides.
const FRAME_NOTICE_DARK =
  "@media (prefers-color-scheme:dark){body{background:#1b1d22;color:#e3e3e3 !important}p{color:#a8adb5 !important}a{color:#8ab4f8 !important}}"

export function frameNoticeHtml(notice: FrameNotice): string {
  const escapeHtml = (text: string) =>
    text.replace(
      /[&<>"']/g,
      (char) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[char] ?? char,
    )
  const reload = notice.reloadAfter
    ? `<meta http-equiv="refresh" content="${notice.reloadAfter}">`
    : ""
  const detail = notice.detail
    ? `<p style="margin:0;color:#555">${escapeHtml(notice.detail)}</p>`
    : ""
  const link = notice.link
    ? `<p style="margin:12px 0 0"><a href="${escapeHtml(notice.link.href)}" style="color:#0b57d0">${escapeHtml(notice.link.label)}</a></p>`
    : ""
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${reload}<title>${escapeHtml(notice.title)}</title><style>${FRAME_NOTICE_DARK}</style><body style="font:15px/1.5 system-ui,sans-serif;color:#222;padding:24px"><h1 style="font-size:16px;margin:0 0 8px">${escapeHtml(notice.title)}</h1>${detail}${link}</body>`
}

// A frame answer a person can read: a navigation gets a small HTML notice
// that reloads itself when told to, everything else — the page's scripts
// and fetches, curl — the JSON the agent's `ob-preview relay` reads. Both
// carry the same headers.
function frameAnswer(
  req: Request,
  status: number,
  json: Record<string, unknown>,
  notice: FrameNotice,
  headers: Record<string, string> = {},
) {
  const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html")
  if (!wantsHtml)
    return ownAnswer(req, Response.json(json, { status, headers }))
  return ownAnswer(
    req,
    new Response(frameNoticeHtml(notice), {
      status,
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'",
      },
    }),
  )
}

const ASLEEP_ERROR =
  "the desktop is asleep; loading the preview in the dashboard wakes it"

// Not retryable by itself: the same request would answer the same thing
// while the desktop sleeps. A click in the preview or the pane's Wake
// button is what wakes it — the embed's own activated load, or the fresh
// mint that opens it.
function asleepAnswer(req: Request, navigation: boolean, href: string) {
  // The header says it for the dashboard's keep-alive HEAD, which has no
  // body to read.
  return frameAnswer(
    req,
    503,
    {
      error: ASLEEP_ERROR,
      code: "preview_desktop_asleep",
      retryable: false,
    },
    {
      title: "Desktop asleep",
      detail: navigation
        ? "This preview's desktop is asleep. Wake it, or click a link in the page."
        : undefined,
      // The frame's own address, loaded by a click: the inline embed in a
      // chat has no preview bar, so the page offers the wake itself.
      link: navigation ? { href, label: "Wake the desktop" } : undefined,
    },
    { "x-open-bot-preview-state": "asleep" },
  )
}

// The desktop is coming up — on its own or on somebody's wake — and nothing
// is asked of the requester but to ask again.
function wakeFailedAnswer(req: Request, error: unknown) {
  const reason = wakeFailure(error)
  return frameAnswer(
    req,
    503,
    {
      error: "the desktop could not be woken for this preview",
      code: "preview_wake_failed",
      reason,
      retryable: false,
    },
    { title: "The desktop could not be started", detail: reason },
  )
}

function startingAnswer(req: Request) {
  return frameAnswer(
    req,
    503,
    {
      error: "the desktop is still starting",
      code: "preview_waking",
      retryable: true,
      retryAfterSeconds: WAKE_RETRY_SECONDS,
    },
    {
      title: "Starting the desktop…",
      detail: "The preview loads by itself as soon as it is up.",
      reloadAfter: WAKE_RETRY_SECONDS,
    },
    {
      "retry-after": String(WAKE_RETRY_SECONDS),
      "x-open-bot-preview-state": "starting",
    },
  )
}

// The desktop's state per the wiring's probe, with an answer that is not
// "up" kept a few seconds: an open page keeps asking while its desktop
// sleeps or boots, and each ask must not be a docker call. Only "not up" is
// remembered — a desktop may sleep at any moment, and a stale "up" would
// answer 404 where the next load should wake it.
async function desktopPhaseOf(
  options: PreviewProxyOptions,
  userId: string,
): Promise<DesktopPhase> {
  if (!options.phase) return "sleeping"
  const sleeping = awakeMemo.get(userId)
  if (sleeping && Date.now() - sleeping.at < AWAKE_MEMO_MS)
    return sleeping.phase
  let phase: DesktopPhase = "sleeping"
  try {
    phase = await options.phase(userId)
  } catch {
    phase = "sleeping"
  }
  if (phase === "running") awakeMemo.delete(userId)
  else awakeMemo.set(userId, { at: Date.now(), phase })
  return phase
}

type WakeResult =
  | { ok: true }
  | { ok: false; timedOut: true }
  | { ok: false; error: unknown }

function wakeResult(outcome: Within<unknown>): WakeResult {
  if (outcome.ok) return { ok: true }
  return "timedOut" in outcome
    ? { ok: false, timedOut: true }
    : { ok: false, error: outcome.error }
}

// The wake is the shared idempotent start; this adds what it lacks — a
// bound on the wait, one job per user, and no new attempt while the last
// one is unfinished or just failed.
async function wakeBounded(
  options: PreviewProxyOptions,
  wake: (userId: string) => Promise<unknown>,
  userId: string,
): Promise<WakeResult> {
  const running = wakeJobs.get(userId)
  if (running) return running
  const last = lastWake.get(userId)
  if (last && Date.now() - last.at < PREVIEW_WAKE_COOLDOWN_MS)
    return last.outcome === "timeout"
      ? { ok: false, timedOut: true }
      : { ok: false, error: last.error }
  const job = (async (): Promise<WakeResult> => {
    const outcome: WakeResult = wakeResult(
      await within(wake(userId), options.wakeWaitMs ?? PREVIEW_WAKE_WAIT_MS),
    )
    if (outcome.ok) lastWake.delete(userId)
    else if ("timedOut" in outcome)
      lastWake.set(userId, { at: Date.now(), outcome: "timeout" })
    else
      lastWake.set(userId, {
        at: Date.now(),
        outcome: "failed",
        error: outcome.error,
      })
    return outcome
  })()
  wakeJobs.set(userId, job)
  void job.then(
    () => {
      wakeJobs.delete(userId)
    },
    () => {
      wakeJobs.delete(userId)
    },
  )
  return job
}

// Why a wake failed, in a sentence the requester may read: the control
// plane's own refusals (capacity, images) are named; anything else —
// docker's text names the user's container — is not quoted.
function wakeFailure(error: unknown) {
  return error instanceof HttpError
    ? error.message.slice(0, 200)
    : "The desktop did not come up"
}

// Reruns the session's registration when its port answers nothing: at most
// once per window per session, shared with concurrent requests through
// `restartPreviewAfterWake`'s own single flight. `known` is the port the
// caller just tried; a registration that moved meanwhile is returned
// without a rerun, and a session whose registry cannot be read spends no
// window at all.
async function revivePreview(
  userId: string,
  sessionId: string,
  known: number,
  active: () => boolean,
): Promise<PortEntry | null> {
  const key = `${userId}\0${sessionId}`
  const current = await readPreviewRegistry(userId, sessionId).catch(() => null)
  if (!active()) return null
  if (current && current.port !== known) {
    const entry = { port: current.port, auth: current.auth, at: Date.now() }
    portCache.set(key, entry)
    return entry
  }
  // A sibling's rerun already in flight is joined before the window is
  // consulted, so one page load gets one restart and every request of it
  // the port it took.
  const inflight = restarts.get(key)
  if (inflight) return inflight
  // The fast refusal for a session that already spent its window; the
  // rerun itself records the window only when it really runs.
  if (!current || !reviveAllowed(key)) return null
  portCache.delete(key)
  return restartPreviewAfterWake(userId, sessionId, current)
}

// Whether anything answers on the preview origin at all (any status).
async function upstreamAlive(
  base: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await fetch(`${base}/`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(UPSTREAM_ALIVE_TIMEOUT_MS),
      ]),
    })
    return true
  } catch {
    return false
  }
}

// Streaming downloads and event sources can outlive the login. Preserve
// backpressure, stop an idle upstream on revocation, and recheck each chunk
// before handing it to the browser.
function livePreviewResponse(response: Response, token: string) {
  if (!response.body) return response
  const reader = response.body.getReader()
  let idle: ReturnType<typeof setInterval> | undefined
  const stop = () => {
    clearInterval(idle)
    void reader.cancel().catch(() => {})
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start() {
        idle = setInterval(() => {
          if (!currentGrant(token)) stop()
        }, 2_000)
        idle.unref()
        const ended = () => clearInterval(idle)
        void reader.closed.then(ended, ended)
      },
      async pull(controller) {
        try {
          const chunk = await reader.read()
          if (chunk.done || !currentGrant(token)) {
            stop()
            controller.close()
          } else {
            controller.enqueue(chunk.value)
          }
        } catch (error) {
          stop()
          controller.error(error)
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  )
  return new Response(stream, response)
}

type Addressed = { ok: true; base: string } | { ok: false; response: Response }

// The route's own catch. An exception inside the proxy is still the control
// plane answering on the frame route, so it carries the stamp like every
// other answer of its own — the generic 500 must never read as a page the
// preview served (`ob-preview relay` tells the two apart by that header).
export async function proxyPreviewFrame(
  req: Request,
  url: URL,
  server: UpgradeServer,
  options: PreviewProxyOptions = {},
): Promise<Response | undefined> {
  try {
    return await proxyPreview(req, url, server, options)
  } catch (error) {
    console.error(error)
    return ownAnswer(
      req,
      Response.json(
        { error: "request failed", code: "internal" },
        { status: 500 },
      ),
    )
  }
}

export async function proxyPreview(
  req: Request,
  url: URL,
  server: UpgradeServer,
  options: PreviewProxyOptions = {},
): Promise<Response | undefined> {
  const parsed = parsePreviewFramePath(url.pathname)
  if (!parsed) return ownAnswer(req, new Response("not found", { status: 404 }))
  if (req.method === "OPTIONS") {
    return previewFrameCors(req, new Response(null, { status: 204 }))
  }
  const stopped = (unused?: Response) => {
    void unused?.body?.cancel().catch(() => {})
    return ownAnswer(
      req,
      req.signal.aborted
        ? new Response(null, { status: 499 })
        : new Response("preview expired", { status: 401 }),
    )
  }
  if (req.signal.aborted) return stopped()
  const grant = touchPreviewToken(parsed.token)
  if (!grant) return stopped()
  const active = () =>
    !req.signal.aborted && currentGrant(parsed.token) === grant
  // The path is judged decoded at the parse; the origin is checked again
  // where it is used, for the socket as for the request.
  if (framePathLeavesOrigin(parsed.rest, url.search))
    return ownAnswer(req, new Response("not found", { status: 404 }))
  const framePath = `${url.pathname}${url.search}`
  // A missing port is also what a sleeping desktop answers (its exec
  // cannot run). The embed stays open while the person reads a static page,
  // so the desktop sleeps under it: the embed's own load with the person
  // behind it wakes the desktop here instead of answering 404 until the
  // dashboard is reloaded.
  const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket"
  // A restart on the same port rotates the launch credentials. A socket
  // cannot retry after the upgrade, so skip the positive cache for it.
  const fresh = () => readPort(grant.userId, grant.sessionId).catch(() => null)
  const lookup = await cachedPreviewPort(grant.userId, grant.sessionId).catch(
    () => ({ port: null, auth: undefined, cached: false }),
  )
  if (!active()) return stopped()
  let { port, auth, cached: portFromCache } = lookup
  if (upgrade && portFromCache && port !== null) {
    const registration = await fresh()
    if (!active()) return stopped()
    port = registration?.port ?? null
    auth = registration?.auth
    portFromCache = false
  }
  const wake = options.wake
  if (port === null && wake) {
    const load = isEmbedNavigation(req)
    const start = load && req.method === "GET" && userActivated(req)
    // The person's own load is worth one uncached read: a registration that
    // just came back must not wait out the brief memory of its absence.
    let joined: Within<unknown> | null = null
    const latest = start && portFromCache ? await fresh() : null
    if (latest?.port != null) {
      port = latest.port
      auth = latest.auth
      portFromCache = false
    } else {
      const phase = await desktopPhaseOf(options, grant.userId)
      if (!active()) return stopped()
      // The person's own load — a click in the preview, Enter on its link —
      // is the one request that may start a desktop. Anything else of the
      // frame may only wait on a start that is already in flight: the
      // page's own script navigations and reloads, and every request of a
      // tab nobody is looking at, can bring back no desktop, least of all
      // one stopped on purpose.
      if (phase !== "running" && start && phase !== "starting") {
        // The request outlives the listener idle timeout through the boot.
        server.timeout?.(req, 0)
        const outcome = await wakeBounded(options, wake, grant.userId)
        if (!active()) return stopped()
        if (!outcome.ok) {
          if ("timedOut" in outcome) return startingAnswer(req)
          return wakeFailedAnswer(req, outcome.error)
        }
      } else if (phase !== "running") {
        const join = load && req.method === "GET" && phase === "starting"
        const inflight = join ? options.inflight?.(grant.userId) : null
        if (!inflight) {
          if (phase === "starting") return startingAnswer(req)
          return asleepAnswer(req, load, framePath)
        }
        // Waiting on somebody else's start, never calling the wake.
        server.timeout?.(req, 0)
        joined = await within(
          inflight,
          options.wakeWaitMs ?? PREVIEW_WAKE_WAIT_MS,
        )
      }
      // Read again whatever happened above: a sibling navigation may have
      // brought the desktop back between the first read and here.
      if (!active()) return stopped()
      const registration = await fresh()
      if (!active()) return stopped()
      port = registration?.port ?? null
      auth = registration?.auth
      portFromCache = false
    }
    // The start this load waited on is over, and there is no preview: said
    // as what it was — still starting (ask again), or a start that failed —
    // never a bare "not running", least of all to a person.
    if (port === null && joined) {
      if ("timedOut" in joined) return startingAnswer(req)
      if (!joined.ok) return wakeFailedAnswer(req, joined.error)
    }
  }
  if (port === null)
    return ownAnswer(
      req,
      new Response("preview is not running", { status: 404 }),
    )
  const address = async (target: number): Promise<Addressed> => {
    const value = await endpoint(grant.userId, "opencode", target).catch(
      (error: unknown) => error as never,
    )
    if (!active()) return { ok: false, response: stopped() }
    return typeof value === "string"
      ? { ok: true, base: value }
      : { ok: false, response: upstreamError(req, target, "endpoint", value) }
  }
  let resolved = await address(port)
  if (!resolved.ok) return resolved.response
  // The desktop came back without its preview servers — they stop with the
  // container while the registry survives, and a page left open across the
  // sleep reconnects its socket once its desktop is up again. The session's
  // own registration is rerun once per window before the upgrade.
  const key = `${grant.userId}\0${grant.sessionId}`
  if (upgrade && !(await upstreamAlive(resolved.base, req.signal))) {
    if (!active()) return stopped()
    const revived = await revivePreview(
      grant.userId,
      grant.sessionId,
      port,
      active,
    )
    if (!active()) return stopped()
    if (revived?.port != null) {
      port = revived.port
      auth = revived.auth
      resolved = await address(port)
      if (!resolved.ok) return resolved.response
      if (await upstreamAlive(resolved.base, req.signal)) reviveServed(key)
    }
  }
  if (upgrade) {
    if (!active()) return stopped()
    const wsHeaders: Record<string, string> = {}
    if (auth) {
      wsHeaders["x-open-bot-page-token"] = auth.page
      wsHeaders["x-open-bot-owner-token"] = auth.owner
    }
    if (options.language) {
      wsHeaders["x-open-bot-language"] = options.language
    }
    const wsBase = resolved.base.replace(/^http/, "ws")
    let idle: ReturnType<typeof setInterval> | undefined
    const ok = server.upgrade(req, {
      data: {
        kind: "proxy",
        target: `${wsBase}${parsed.raw}${url.search}`,
        ...(Object.keys(wsHeaders).length > 0
          ? { previewHeaders: wsHeaders }
          : {}),
        upstream: null,
        queue: [],
        onOpen(close) {
          idle = setInterval(() => {
            if (currentGrant(parsed.token)) return
            clearInterval(idle)
            close(1008, "revoked")
          }, 2_000)
          idle.unref()
        },
        onActivity: () => Boolean(touchPreviewToken(parsed.token)),
        onClose: () => clearInterval(idle),
      },
    })
    return ok
      ? undefined
      : ownAnswer(req, new Response("upgrade failed", { status: 400 }))
  }
  const timeoutMs = options.upstreamTimeoutMs ?? PREVIEW_UPSTREAM_TIMEOUT_MS
  // Keep-alive probes hit the frame with HEAD, while plugin servers commonly
  // route GET only (matching plugin-pages.ts). Translate HEAD to GET upstream
  // and answer headers-only so a GET-only server never triggers false expiry.
  const head = req.method === "HEAD"
  // The raw spelling: forwarded as it was asked. The decoded one used to be
  // rebuilt into a URL, which turned `%3F` and `%23` inside a segment into a
  // query and a fragment and `%2F` into a separator — another resource.
  const send = (target: string) => {
    const requestHeaders = stripPreviewRequestHeaders(
      req.headers,
      auth,
      options.language,
    )
    return fetchUpstream(
      new URL(`${parsed.raw}${url.search}`, target),
      req,
      requestHeaders,
      timeoutMs,
      head ? "GET" : undefined,
    )
  }
  let attempt = await send(resolved.base)
  // A dropped reply does not tell us whether the request took effect.
  // Never replay a write, even if it had an empty body.
  const safe = req.method === "GET" || head
  if (safe && attempt.hop === "upstream_connect") {
    if (!active()) return stopped()
    // Nothing answers on the registered port. The usual way here is a
    // desktop that slept with the registry left behind and came back
    // without its preview servers (the dashboard mints only once the
    // desktop runs, so the request that finds it has never woken it):
    // rerun the session's own registration — once per window, shared with
    // sibling requests — and never more often for a preview that is really
    // down. A sibling may have done it already, so the registry is read
    // again first.
    const revived = await revivePreview(
      grant.userId,
      grant.sessionId,
      port,
      active,
    )
    if (!active()) return stopped()
    if (revived?.port != null) {
      port = revived.port
      auth = revived.auth
      const next = await address(port)
      if (!next.ok) return next.response
      attempt = await send(next.base)
      if (attempt.response !== undefined) reviveServed(key)
    }
  } else if (
    attempt.response !== undefined &&
    (attempt.response.status === 401 || attempt.response.status === 403) &&
    portFromCache &&
    safe
  ) {
    // `ob-preview restart` reuses the same port with freshly rotated UUID
    // tokens. If a cached port/auth pair drew a 401/403 on a safe request,
    // re-read the registry once and retry when the port or tokens changed.
    if (!active()) return stopped(attempt.response)
    const registration = await fresh()
    if (!active()) return stopped(attempt.response)
    if (
      registration?.port != null &&
      (registration.port !== port ||
        registration.auth?.page !== auth?.page ||
        registration.auth?.owner !== auth?.owner)
    ) {
      void attempt.response.body?.cancel().catch(() => {})
      const target =
        registration.port !== port ? await address(registration.port) : resolved
      if (!target.ok) return target.response
      auth = registration.auth
      port = registration.port
      attempt = await send(target.base)
    }
  }
  if (!active()) return stopped(attempt.response)
  if (attempt.response === undefined)
    return upstreamError(req, port, attempt.hop, attempt.error)
  const framePrefix = previewFrameUrl(parsed.token)
  if (head) {
    void attempt.response.body?.cancel().catch(() => {})
    const rewrittenLocation = REDIRECT_STATUSES.has(attempt.response.status)
      ? rewritePageRedirectLocation(
          attempt.response.headers.get("location"),
          framePrefix,
        )
      : null
    return previewFrameCors(
      req,
      new Response(null, {
        status: attempt.response.status,
        statusText: attempt.response.statusText,
        headers: stripPreviewResponseHeaders(
          attempt.response.headers,
          rewrittenLocation,
        ),
      }),
    )
  }
  try {
    // HTML and CSS may stall while the rewriter waits for more bytes.
    // Guard that read too. If it consumed the input it can return a buffer
    // or replay a buffered prefix, which needs its own delivery check.
    const upstream = livePreviewResponse(attempt.response, parsed.token)
    const response = await rewritePreviewBody(upstream, framePrefix)
    if (!active()) return stopped(response)
    return previewFrameCors(
      req,
      upstream.bodyUsed ? livePreviewResponse(response, parsed.token) : response,
    )
  } catch (error) {
    if (!active()) return stopped()
    // The upstream died mid-body (the HTML/CSS rewrite buffers it).
    return upstreamError(req, port, "upstream_body", error)
  }
}

// The desktop daemon a preview mint resolves the session against. The
// dashboard's mint wakes a sleeping desktop first; the agent's mint runs
// inside its own desktop and only ever reports one that is not running.
export type PreviewDaemon = { base: string; headers: HeadersInit }

export async function agentPreviewDaemon(
  db: Db,
  agent: Pick<User, "id">,
): Promise<PreviewDaemon | Response> {
  const resolved = await resolveDesktopDaemon(db, agent)
  if (!resolved.ready)
    return Response.json(
      {
        error: resolved.error,
        ...(resolved.desktop
          ? { state: "desktop_down", desktop: resolved.desktop }
          : {}),
      },
      { status: resolved.status },
    )
  return { base: resolved.base, headers: resolved.headers }
}

// POST /api/preview/frame for either caller. The caller is already
// authenticated (session cookie, or the desktop LLM token), and everything
// is resolved on THAT user's desktop: a session id that lives on another
// user's desktop is simply not found, and a sandbox thread — which has no
// desktop preview — never gets a frame. The grant binds the root session
// (a subagent resolves to it), so the frame serves the preview its
// coordinator registered.
export async function mintPreviewFrame(
  db: Pick<Db, "sandboxBySession">,
  user: Pick<User, "id">,
  sessionIdRaw: string,
  daemon: () => Promise<PreviewDaemon | Response>,
  active: () => boolean,
  signal?: AbortSignal,
): Promise<Response> {
  const stopped = () => signal?.aborted || !active()
  const denied = () => Response.json({ error: "unauthorized" }, { status: 401 })
  const sessionId = screenSessionId(sessionIdRaw)
  if (!sessionId)
    return Response.json(
      { error: "invalid thread id", code: "bad_session" },
      { status: 400 },
    )
  if (db.sandboxBySession?.(sessionId))
    return Response.json(
      { error: "sandbox threads have no preview", code: "preview_unavailable" },
      { status: 400 },
    )
  if (stopped()) return denied()
  const resolved = await daemon()
  if (stopped()) return denied()
  if (resolved instanceof Response) return resolved
  let root: string
  try {
    root = await resolveRootSession(resolved.base, resolved.headers, sessionId)
  } catch (error) {
    if (error instanceof HttpError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      )
    throw error
  }
  if (stopped()) return denied()
  if (db.sandboxBySession?.(root))
    return Response.json(
      { error: "sandbox threads have no preview", code: "preview_unavailable" },
      { status: 400 },
    )
  const registry = await readPreviewRegistry(user.id, root)
  if (stopped()) return denied()
  if (!registry)
    return Response.json({ error: "preview is not running" }, { status: 404 })
  const key = `${user.id}\0${root}`
  portCache.delete(key)
  portReads.delete(key)
  const minted = mintPreviewToken(user.id, root, active)
  return Response.json({
    frameUrl: minted.frameUrl,
    expiresAt: minted.expiresAt,
  })
}
