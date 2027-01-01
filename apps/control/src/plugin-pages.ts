import { checkReactSnapshot } from "./plugin-react-recovery"
import { reactName, reactServerName, verifyReactLaunch } from "./plugin-react"
import { createHash, timingSafeEqual } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Db, InstalledPlugin, User } from "@open-bot/db"
import {
  compareApiVersion,
  type PluginDashboardPages,
  type PluginManifest,
  pageLifecycle,
  serializeAppParams,
} from "@open-bot/plugin-kit"
import { DesktopLease } from "./desktop-lease"
import { wakeDesktop } from "./desktop-wake"
import { desktopPhase, endpoint, pluginSetupInFlight } from "./docker"
import { names, pagesOrigin, publicOrigin, trustProxy, webDist } from "./env"
import { HttpError, httpErrorResponse, RetryableError } from "./http-error"
import { instanceLanguage } from "./language"
import { backgroundInventory } from "./maintenance"
import { effectiveProto } from "./origin-guard"
import { randomToken } from "./passwords"
import { PLUGIN_UI_FILE_NAME } from "./plugin-artifact"
import {
  applyResolvedThreadProjectHeaders,
  applyThreadContext,
  pluginFrameBridge,
  threadContextOf,
  validThreadIdHeader,
} from "./plugin-frame-bridge"
import {
  pageFrameCors as applyPageFrameCors,
  parsePageFramePath,
  REDIRECT_STATUSES,
  rewritePageBody,
  rewritePageRedirectLocation,
  sanitizePluginRest,
  stripDirectPageHeaders,
  stripFrameRequestHeaders as strippedHeaders,
} from "./plugin-frame-proxy"
import { frameNoticeHtml, type UpgradeServer } from "./preview"
import { resolveThreadFolderAndProject } from "./viking-projects"

export {
  parsePageFramePath,
  rewritePageRedirectLocation,
  sanitizePluginRest,
  strippedHeaders,
}

import { sh } from "./shell"

// Minimal hub shape so routes holding a plain {emit} can defer restarts too
// (EventHub satisfies it structurally).
export type PageHub = {
  emit: (userId: string, event: { type: string; properties?: unknown }) => void
}

// Plugin page servers: one Bun HTTP server per plugin (manifest
// dashboard.pages.entry) on the desktop, proxied to the dashboard under
// /api/pages/<pluginId>/… with streaming (SSE) and WebSocket pass-through.

export const PAGE_PORT_MIN = 4740
export const PAGE_PORT_MAX = 4759
const PAGE_HEALTH_TTL_MS = 5_000
const PAGE_START_POLL_MS = 250
// How long one request waits for a server that is still starting before it
// is answered "starting — retry" (503) instead. The start itself goes on
// under the server's own budget (dashboard.pages.startTimeoutSeconds).
export const PAGE_REQUEST_WAIT_MS = 15_000
// A navigation of the app frame holds less, then gets a notice that reloads
// itself: a slow cold start is a "Starting…" page, never a blank frame.
export const PAGE_NAV_HOLD_MS = 5_000
export const PAGE_START_RETRY_SECONDS = 2
// An explicit restart (ob-plugin restart, install, owner-token rotate) waits
// for the whole cold start so its receipt is a verdict — bounded, since the
// CLI that calls it has its own deadline.
const PAGE_RESTART_WAIT_MAX_MS = 120_000
// An install or upgrade waits less: its caller may be a client without the
// recoverable install receipt, and the edge in front of the control plane
// cuts a request near 100 s. Past this the install is answered with the
// server still starting — it comes up by itself, and the first request
// shares that start.
export const PAGE_INSTALL_WAIT_MAX_MS = 60_000
// Consecutive failed starts back off — 5 s, 10 s, 20 s … — so a server that
// cannot boot is retried, never hammered by every request. An explicit
// restart is a person's or an agent's call and skips the wait.
const PAGE_START_BACKOFF_MS = 5_000
const PAGE_START_BACKOFF_MAX_MS = 5 * 60_000
// One liveness reading is shared by every waiter for this long: one docker
// exec per second per starting server, however many callers are waiting.
const PAGE_PID_CACHE_MS = 1_000
// Idle lifecycle (the default): servers exist only while they are being
// used. Any request (dashboard proxy, app frame, webhook, @mention lookup)
// resets the window; the sweeper stops whatever overstays it. A server
// declared dashboard.pages.alwaysOn is exempt and is kept running instead.
const PAGE_IDLE_STOP_MS = 5 * 60 * 1000
const PAGE_IDLE_SWEEP_MS = 30_000

// Surfaced with the install/update responses so harnesses see the page
// server's port and health instead of polling blind.
export type PluginPageStartStatus = {
  pending?: boolean
  attempted: boolean
  running: boolean
  port: number | null
  error?: string
}

export function pluginPagePath(pluginId: string) {
  return `/home/agent/.open-bot/pages/${pluginId}`
}

export function pluginPageBin(pluginId: string, entry: string) {
  return `/usr/local/bin/ob-plugin-${pluginId}-${entry}`
}

// The bundled dashboard UI (manifest dashboard.pages.ui) is installed as
// a frozen file next to the tools. React uses a digest-specific filename
// even for local snapshots. Legacy checkouts continue to import live HTML.
export function pageUiEnv(
  pluginId: string,
  manifest: PluginManifest,
  checkoutEntry: string | null,
  receipt?: InstalledPlugin["applied"]["reactUi"],
): string[] {
  if (manifest.dashboard?.pages?.uiRuntime) {
    if (!receipt)
      throw new HttpError(
        409,
        "React UI receipt missing",
        "plugin_react_revision",
      )
    return [
      "-e",
      "OPEN_BOT_PAGE_UI=" + pluginPageBin(pluginId, reactName(receipt)),
    ]
  }
  if (checkoutEntry) return []
  if (!manifest.dashboard?.pages?.ui) return []
  return [
    "-e",
    `OPEN_BOT_PAGE_UI=${pluginPageBin(pluginId, PLUGIN_UI_FILE_NAME)}`,
  ]
}

// Local installs run the page server straight from the checkout so edits show
// up without a reinstall. Returns the checkout entry's absolute path, or null
// for marketplace installs and unsafe paths (the source itself is schema-validated
// relative, but the localPath arrives from the outside and gets quoted into a
// shell command — refuse quotes, backslashes, and escapes from the plugin root).
export function pageCheckoutEntry(
  row: Pick<InstalledPlugin, "source" | "localPath"> &
    Partial<Pick<InstalledPlugin, "applied">>,
  manifest: PluginManifest,
  entry: string,
): string | null {
  if (row.source !== "local" || !row.localPath) return null
  const root = row.applied?.review?.snapshot ?? row.localPath
  if (root.includes("'") || root.includes("\\")) return null
  if (entry.includes("'") || entry.includes("\\")) return null
  // Preferred: the entry is also a files[] payload, so the checkout path is
  // exactly the installed copy's source. Fall back to <checkout>/<entry> so
  // local installs hot-reload even when the manifest does not duplicate the
  // page entry under files[] — the caller still test -f's the result before
  // spawning, and a missing checkout file drops to the frozen bin.
  const source = (manifest.files ?? []).find(
    (file) => file.name === entry,
  )?.source
  if (source && !source.includes("'")) return `${root}/${source}`
  return `${root}/${entry}`
}

// Absolute paths only: the resolution runs `test -f <path>` without `--`
// (dash's builtin test rejects `--` and always failed the check, silently
// pushing every local install onto the frozen bin), so the path must start
// with `/` to never parse as an operator.
export function isPageCheckoutPath(path: string | null): path is string {
  return typeof path === "string" && path.startsWith("/")
}
export const PAGE_HARDENED_TSCONFIG = "/opt/open-bot/plugin-server-tsconfig.json"
export const PAGE_HARDENED_BUNFIG = "/opt/open-bot/empty-bunfig.toml"
export const PAGE_HARDENED_FORBIDDEN = "/opt/open-bot/plugin-server-forbidden.ts"

function pageBunFlags(hardened?: boolean): string {
  return hardened
    ? `--install=disable --config=${PAGE_HARDENED_BUNFIG} --tsconfig-override=${PAGE_HARDENED_TSCONFIG} `
    : "--install=disable "
}

// The exact bun command line the exec'd server ends up with (exec replaces
// the shell, argv space-joined) — recorded in <id>.cmd so the stop path can
// pkill an orphan even when its pidfile was clobbered by a failed spawn.
export function pageServerCmdline(opts: {
  bin: string
  checkoutEntry?: string | null
  reviewed?: boolean
  hardened?: boolean
}) {
  const flags = pageBunFlags(opts.hardened)
  return opts.checkoutEntry
    ? `bun ${flags}${opts.reviewed ? "" : "--hot "}run ${opts.checkoutEntry}`
    : `bun ${flags}run ${opts.bin}`
}

// The in-container shell line that runs the page server: records the pid,
// token, resolved port, and exact bun command line next to each other
// (~/.open-bot/pages/<id>.{pid,token,port,cmd}), then execs bun. Local
// checkouts run with --hot so edits apply live; the installed bin (frozen
// payload copy) is the default and the fallback when the checkout file
// disappeared.
export function pageServerCommand(opts: {
  pidFile: string
  token: string
  ownerToken: string
  port: number
  bin: string
  checkoutEntry?: string | null
  reviewed?: boolean
  hardened?: boolean
}) {
  const flags = pageBunFlags(opts.hardened)
  const run = opts.checkoutEntry
    ? `exec bun ${flags}${opts.reviewed ? "" : "--hot "}run '${opts.checkoutEntry}' >> '${opts.pidFile}.log' 2>&1`
    : `exec bun ${flags}run '${opts.bin}' >> '${opts.pidFile}.log' 2>&1`
  const cmdline = pageServerCmdline(opts)
  return [
    "umask 077",
    `echo $$ > '${opts.pidFile}.pid'`,
    `printf '%s' '${opts.token}' > '${opts.pidFile}.token'`,
    `printf '%s' '${opts.ownerToken}' > '${opts.pidFile}.owner-token'`,
    `printf '%s' '${opts.port}' > '${opts.pidFile}.port'`,
    `printf '%s' '${cmdline}' > '${opts.pidFile}.cmd'`,
    // exec replaces the shell, so the log redirection rides the exec'd
    // command itself — chained after && it would never run and boot
    // errors (bad entry, EADDRINUSE) would vanish.
    run,
  ].join(" && ")
}

// Decode until stable, then reject traversal, backslash, and protocol-relative
// paths. `new URL("//host", base)` would otherwise replace the upstream origin.
// #27: a stable, NON-SECRET identity for one mounted dashboard tab. The
// shell generates it once per tab mount and passes it on every frame mint,
// so a reminted/remounted opaque iframe can tell "I am the same tab, reset
// my keyed client state" apart from "a different tab". It is never an auth
// capability: any id shape is accepted, it only has to be URL-safe and
// bounded. Plugins read it from location.search (`obtab`).
export function sanitizeTabContextId(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  return /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(raw) ? raw : null
}

// Shape the minted frame URL with the host-wide language and, when given,
// the per-tab context id. Both ride the query string so the framed document
// request forwards them to the plugin server and the plugin's client JS can
// read them from location.search. Never throws: on any URL weirdness the
// minted URL is returned untouched.
export function withFrameQuery(
  frameUrl: string,
  lang: string,
  tabContextId: string | null,
): string {
  try {
    const parsed = new URL(frameUrl, "http://frame.local")
    for (const key of [...parsed.searchParams.keys()]) {
      if (key.toLowerCase() === "obtab") parsed.searchParams.delete(key)
    }
    parsed.searchParams.set("lang", lang)
    const tab = sanitizeTabContextId(tabContextId)
    if (tab) parsed.searchParams.set("obtab", tab)
    return frameUrl.startsWith("/")
      ? `${parsed.pathname}${parsed.search}`
      : parsed.toString()
  } catch {
    return frameUrl
  }
}

// sanitizePluginRest is imported from ./plugin-frame-proxy and re-exported above.

export function pluginUpstreamUrl(base: string, rest: string, search: string) {
  if (!rest.startsWith("/") || rest.startsWith("//")) {
    throw new HttpError(400, "bad plugin path", "plugin_path")
  }
  const baseUrl = new URL(base)
  const dest = new URL(baseUrl.origin)
  dest.pathname = rest
  dest.search = search.startsWith("?") ? search.slice(1) : search
  if (dest.origin !== baseUrl.origin) {
    throw new HttpError(400, "bad plugin path", "plugin_path")
  }
  return dest
}

export function parsePluginPagePath(pathname: string) {
  const match = pathname.match(/^\/api\/pages\/([^/]+)(\/.*)?$/)
  if (!match?.[1]) return null
  const pluginId = match[1]
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) return null
  const rest = sanitizePluginRest(match[2])
  if (rest === null) return null
  return { pluginId, rest }
}

// Deterministic port per plugin inside the page range; collisions with an
// already-started sibling server linear-probe upward (in-memory only — the
// assignment is stable for one control lifetime, and servers die with the
// desktop anyway).
export function basePluginPagePort(pluginId: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < pluginId.length; index++) {
    hash ^= pluginId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  const span = PAGE_PORT_MAX - PAGE_PORT_MIN + 1
  return PAGE_PORT_MIN + ((hash >>> 0) % span)
}

type PageState = {
  revision?: string
  port: number
  token: string
  // Owner proof: injected ONLY by the dashboard surfaces (/api/pages,
  // _frame, internal control fetches) as x-open-bot-owner-token. The public
  // /hooks proxy never carries it, so a page server can require it on
  // owner-only routes; `token` alone merely proves "came through a proxy".
  ownerToken: string
  startedAt: number
  // dashboard.pages.alwaysOn: kept running, never stopped for idleness.
  alwaysOn: boolean
}

// A cold start in progress: the server was spawned — or found already
// booting — and /healthz has not answered yet. It is shared: a request that
// arrives while the server boots adopts this start and waits for it. The
// start used to belong to the request that triggered it — the next request
// killed the booting server and spawned another, on another port — so a
// server whose cold start outlived one request's patience could never come
// up: every retry set it back to zero.
type PageAttempt = {
  revision?: string
  port: number
  token: string
  ownerToken: string
  pidFile: string
  startedAt: number
  // The server's cold-start budget, counted from its own spawn.
  deadline: number
  alwaysOn: boolean
  liveness: { state: PagePidState; at: number } | null
  // When the spawned process was first read as gone; null while it is not.
  deadAt: number | null
  // Finalized: promoted to a running state, failed, or stopped.
  done: boolean
  // The server's address on the docker network, resolved once per start:
  // it does not change while the start is in flight (it dies with the
  // desktop), and resolving it is a docker inspect.
  base: string | null
  // The reading every waiter shares for one poll interval (see readAttempt).
  reading: { at: number; promise: Promise<PageReading> } | null
}

// One look at a start: what /healthz answered and whether the spawned
// process is still there.
type PageReading = { verdict: PageProbe; liveness: PagePidState }

// Consecutive starts that failed, when the last one did, and when the next
// one may be tried.
type PageFailures = {
  count: number
  nextAt: number
  message: string
  at: number
}

const states = new Map<string, PageState>()
const attempts = new Map<string, PageAttempt>()
const failures = new Map<string, PageFailures>()
// The plugins whose last stop did not run (the kill exec failed or timed
// out). Their old server may well be alive with its files intact — exactly
// what a launch adopts — so the next launch must not adopt: it kills first
// and fails if it cannot.
const noAdopt = new Set<string>()
const lastActivity = new Map<string, number>()
const healthCache = new Map<string, { probe: PageProbe; at: number }>()

const PAGE_FRAME_TTL_MS = 10 * 60 * 1000
const PAGE_FRAME_MAX = 1000
const PAGE_FRAME_PER_USER_MAX = 64
const PAGE_EMBED_TTL_MS = 60 * 1000
const PAGE_EMBED_MAX = 500
const PAGE_EMBED_PER_USER_MAX = 32
const PAGE_EMBED_RATE_WINDOW_MS = 60 * 1000
const PAGE_EMBED_RATE_MAX = 60
const EMBEDDED_CSP_SANDBOX = "sandbox allow-scripts allow-forms allow-popups"
const RESERVED_OB_PARAMS = new Set([
  "obplugin",
  "obaction",
  "obthread",
  "obtitle",
  "obpersona",
  "obfolderid",
  "obfolder",
  "obproject",
  "obprojectid",
  "obprojectslug",
  "obprojectname",
  "obprojectinherited",
  "obparams",
  "obembed",
  "obtheme",
  "obtab",
  "tabcontextid",
  "obshare",
  "obsurface",
  "obslot",
  "obtoken",
])
export type HostFrameSurface = "embed" | "dashboard-modal" | "declared-modal"
export type FrameSurfaceHint = "modal" | "floating"
export type EmbedFrameSlot =
  | "home"
  | "chat"
  | "chat-inline"
  | "dock"
  | "modal-embed"

export function stripReservedObParams(rest: string): string {
  const q = rest.indexOf("?")
  if (q === -1) return rest
  const pathPart = rest.slice(0, q)
  const rawQuery = rest.slice(q + 1).split("#", 1)[0] ?? ""
  const kept = new URLSearchParams()
  for (const [k, v] of new URLSearchParams(rawQuery)) {
    if (!RESERVED_OB_PARAMS.has(k.toLowerCase())) kept.append(k, v)
  }
  const serialized = kept.toString()
  return serialized ? `${pathPart}?${serialized}` : pathPart
}

let desktopPhaseOverride: ((userId: string) => Promise<string> | string) | null = null
export function setDesktopPhaseResolverForTest(
  fn: ((userId: string) => Promise<string> | string) | null,
) {
  desktopPhaseOverride = fn
}
export async function resolveDesktopPhase(userId: string): Promise<string> {
  return desktopPhaseOverride ? await desktopPhaseOverride(userId) : await desktopPhase(userId)
}

type PageFrameGrant = {
  viewer?: { sessionHash: string; revision: string }
  lease?: DesktopLease
  passive: boolean
  embedded: boolean
  hostSurface?: HostFrameSurface
  embedSlot?: EmbedFrameSlot
  frameSurface?: FrameSurfaceHint
  embedFrom?: string | null
  embedTab?: string
  embedPath?: string
  userId: string
  pluginId: string
  expiresAt: number
  // Stable, non-secret per-tab identity (#27): the dashboard tab picks it
  // once and re-sends it on every remint, so a plugin can tell its tabs
  // apart (restore per-tab UI state) across frame recreations. It is an
  // identifier only — it never authorizes anything.
  contextId: string
}
type DesktopEmbed = { parent: DesktopLease; revision: string }
type PageEmbedTicket = {
  desktop?: DesktopEmbed
  userId: string
  pluginId: string
  rest: string
  lang: string
  paramsJson: string | null
  theme: "light" | "dark" | null
  fromPluginId: string | null
  tabId: string
  expiresAt: number
}

export function validFrameContextId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value)
    ? value
    : null
}

function newFrameContextId(): string {
  return `ctx-${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url")}`
}
const pageFrameGrants = new Map<string, PageFrameGrant>()
const pageEmbedTickets = new Map<string, PageEmbedTicket>()
const embedMintWindows = new Map<string, number[]>()

function evictGrantMap<
  T extends { userId: string; expiresAt: number; lease?: DesktopLease },
>(
  map: Map<string, T>,
  userId: string,
  perUserMax: number,
  globalMax: number,
  now: number,
) {
  for (const [key, entry] of [...map]) {
    if (entry.expiresAt <= now) {
      entry.lease?.retire(true)
      map.delete(key)
    }
  }
  const userKeys: string[] = []
  for (const [key, entry] of map) {
    if (entry.userId === userId) userKeys.push(key)
  }
  while (userKeys.length >= perUserMax) {
    const oldest = userKeys.shift()
    if (!oldest) break
    map.get(oldest)?.lease?.retire()
    map.delete(oldest)
  }
  while (map.size >= globalMax) {
    const counts = new Map<string, { count: number; oldest: string }>()
    for (const [key, entry] of map) {
      const slot = counts.get(entry.userId)
      if (slot) slot.count++
      else counts.set(entry.userId, { count: 1, oldest: key })
    }
    let victimKey: string | null = null
    let victimCount = -1
    for (const [owner, info] of counts) {
      if (
        info.count > victimCount ||
        (info.count === victimCount && owner === userId)
      ) {
        victimCount = info.count
        victimKey = info.oldest
      }
    }
    if (!victimKey) break
    map.get(victimKey)?.lease?.retire()
    map.delete(victimKey)
  }
}

export function resetPageEmbedStateForTest() {
  pageEmbedTickets.clear()
  embedMintWindows.clear()
}
export type PluginPageSocketSurface = "dashboard" | "public"
export const MAX_PLUGIN_PAGE_SOCKETS = 32
export const MAX_PUBLIC_PLUGIN_PAGE_SOCKETS = 16
type ActivePageSocket = {
  close: (code?: number, reason?: string) => void
  surface: PluginPageSocketSurface
  lastActivityAt: number
  isAlive?: () => boolean
}
const activePageSockets = new Map<string, Set<ActivePageSocket>>()

function stateKey(userId: string, pluginId: string) {
  return `${userId}\0${pluginId}`
}

function surfaceSocketLimit(surface: PluginPageSocketSurface) {
  return surface === "public"
    ? MAX_PUBLIC_PLUGIN_PAGE_SOCKETS
    : MAX_PLUGIN_PAGE_SOCKETS
}

function surfaceSocketCount(
  set: Set<ActivePageSocket> | undefined,
  surface: PluginPageSocketSurface,
) {
  if (!set) return 0
  let count = 0
  for (const entry of set) {
    if (entry.surface === surface) count++
  }
  return count
}

export function canAcceptPluginPageSocket(
  userId: string,
  pluginId: string,
  surface: PluginPageSocketSurface = "dashboard",
) {
  return (
    surfaceSocketCount(
      activePageSockets.get(stateKey(userId, pluginId)),
      surface,
    ) < surfaceSocketLimit(surface)
  )
}

export function activePluginPageSocketCount(
  userId: string,
  pluginId: string,
  surface?: PluginPageSocketSurface,
) {
  const set = activePageSockets.get(stateKey(userId, pluginId))
  if (!set) return 0
  return surface ? surfaceSocketCount(set, surface) : set.size
}

export type RegisteredPluginPageSocket = {
  unregister: () => void
  touch: () => void
}

// Tracks an open proxied WebSocket for a plugin page server: enforces
// separate per-surface caps (so public /hooks traffic can never starve
// dashboard sockets), keeps the lazy idle sweeper from killing the server
// while live sockets remain open, evicts silent public sockets or expired
// frame grants, and closes everything when the server stops/rotates.
export function registerPluginPageSocket(
  userId: string,
  pluginId: string,
  close: (code?: number, reason?: string) => void,
  options: {
    surface?: PluginPageSocketSurface
    isAlive?: () => boolean
  } = {},
): RegisteredPluginPageSocket | null {
  const surface = options.surface ?? "dashboard"
  const key = stateKey(userId, pluginId)
  let set = activePageSockets.get(key)
  if (surfaceSocketCount(set, surface) >= surfaceSocketLimit(surface)) {
    return null
  }
  if (!set) {
    set = new Set()
    activePageSockets.set(key, set)
  }
  const entry: ActivePageSocket = {
    close,
    surface,
    lastActivityAt: Date.now(),
    isAlive: options.isAlive,
  }
  set.add(entry)
  touchPluginPageActivity(userId, pluginId)
  let removed = false
  return {
    touch() {
      entry.lastActivityAt = Date.now()
    },
    unregister() {
      if (removed) return
      removed = true
      const current = activePageSockets.get(key)
      if (current) {
        current.delete(entry)
        if (current.size === 0) activePageSockets.delete(key)
      }
      touchPluginPageActivity(userId, pluginId)
    },
  }
}

export function closePluginPageSockets(
  userId: string,
  pluginId: string,
  code = 1001,
  reason = "plugin page stopped",
) {
  const key = stateKey(userId, pluginId)
  const set = activePageSockets.get(key)
  if (!set) return
  const snapshot = [...set]
  activePageSockets.delete(key)
  for (const entry of snapshot) {
    try {
      entry.close(code, reason)
    } catch {
      // Already closed.
    }
  }
}

// Revokes all dashboard frame tokens and closes all open plugin page sockets
// for a user (on logout, disable, forced password reset, or deletion).
export function revokeUserPluginPageAccess(userId: string) {
  for (const [token, grant] of [...pageFrameGrants]) {
    if (grant.userId === userId) {
      grant.lease?.retire()
      pageFrameGrants.delete(token)
    }
  }
  for (const [ticket, entry] of [...pageEmbedTickets]) {
    if (entry.userId === userId) pageEmbedTickets.delete(ticket)
  }
  embedMintWindows.delete(userId)
  const prefix = `${userId}\0`
  for (const [key, set] of [...activePageSockets]) {
    if (!key.startsWith(prefix)) continue
    const snapshot = [...set]
    activePageSockets.delete(key)
    for (const entry of snapshot) {
      try {
        entry.close(1008, "session revoked")
      } catch {
        // Already closed.
      }
    }
  }
}

function userAllowedForPluginPage(db: Db, userId: string): boolean {
  if (typeof db.userById !== "function") return true
  const user = db.userById(userId)
  return Boolean(user && !user.disabled && !user.mustChangePassword)
}

// Cross-Site WebSocket Hijacking (CSWSH) guard for cookie-authenticated
// /api/pages/<pluginId>/* upgrades: browsers always attach cookies and an
// Origin header on WebSocket upgrades, so a mismatched, downgraded-scheme,
// or opaque ("null") Origin must be rejected before waking or upgrading.
export function sameOriginWebSocketAllowed(
  req: Request,
  url: URL,
  canonicalOrigin = "",
): boolean {
  const rawOrigin = req.headers.get("origin")
  if (!rawOrigin) return true
  if (rawOrigin === "null") return false
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(rawOrigin)
  } catch {
    return false
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false
  }
  let canonical: URL | null = null
  if (canonicalOrigin) {
    try {
      canonical = new URL(canonicalOrigin)
      if (parsedOrigin.origin === canonical.origin) return true
    } catch {
      canonical = null
    }
  }
  const proto = effectiveProto(
    {
      forwardedProto: req.headers.get("x-forwarded-proto"),
      host: req.headers.get("host"),
      protocol: url.protocol,
    },
    { canonicalOrigin, trustProxy },
  )
  const rawHost = req.headers.get("host") || url.host
  let normalizedHost: string
  try {
    normalizedHost = new URL(`${proto}://${rawHost}`).host
  } catch {
    return false
  }
  if (parsedOrigin.host !== normalizedHost) return false
  if (
    canonical &&
    canonical.protocol === "https:" &&
    normalizedHost === canonical.host &&
    parsedOrigin.protocol !== "https:"
  ) {
    return false
  }
  return parsedOrigin.protocol === `${proto}:`
}

function canonicalOriginFor(db: Db): string {
  const configured =
    typeof db.getSetting === "function" ? db.getSetting("public_origin") : null
  return configured || publicOrigin()
}

export function pageStateFor(userId: string, pluginId: string) {
  return states.get(stateKey(userId, pluginId)) ?? null
}

// Most recent hub seen — the proxy and frame paths always pass one — so the
// idle sweeper can announce stops to the dashboard even though it runs
// outside any request.
let pageHub: PageHub | null = null

// Any request that reaches a running page server resets its idle window.
// No-op while the server is down (starting one stamps fresh activity).
export function touchPluginPageActivity(userId: string, pluginId: string) {
  const key = stateKey(userId, pluginId)
  if (!states.has(key)) return
  lastActivity.set(key, Date.now())
  ensureIdleSweeper()
}

// The ports recorded beside a live server's pid — a server from a previous
// control lifetime still holds its port (it dies with the desktop, not with
// the control restart, while the in-memory state does not survive it). A
// recording whose server is gone is not a claim: pid files outlive the
// desktop's restart on the home volume, and counting them moved a server off
// its deterministic port on every first start after one.
export function liveRecordedPortsScript(dir: string) {
  return [
    `for f in ${dir}/*.port`,
    `do [ -f "$f" ] || continue`,
    `pid=$(cat "\${f%.port}.pid" 2>/dev/null || true)`,
    `owner=$(cat "\${f%.port}.owner-token" 2>/dev/null || true)`,
    // The mark, not `kill -0`: a pid file outlives its process, and after a
    // desktop restart the number can be any agent process — counting it
    // moved a server off its deterministic port for as long as that process
    // lived.
    `[ -n "$pid" ] && [ -n "$owner" ] && ${pageMarkCheck()} && cat "$f"`,
    "done; true",
  ].join("; ")
}

async function pickPort(userId: string, pluginId: string) {
  const taken = new Set<number>()
  for (const [key, state] of states) {
    if (key.startsWith(`${userId}\0`) && key !== stateKey(userId, pluginId)) {
      taken.add(state.port)
    }
  }
  // Honor the ports other live servers recorded, this control lifetime's
  // and a previous one's (liveRecordedPortsScript).
  const ports = await opencodeExecUser(names(userId).opencode, [
    "sh",
    "-c",
    liveRecordedPortsScript("/home/agent/.open-bot/pages"),
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  for (const value of ports.stdout.split(/\s+/)) {
    const recorded = Number(value)
    if (
      Number.isInteger(recorded) &&
      recorded >= PAGE_PORT_MIN &&
      recorded <= PAGE_PORT_MAX
    ) {
      taken.add(recorded)
    }
  }
  let port = basePluginPagePort(pluginId)
  const span = PAGE_PORT_MAX - PAGE_PORT_MIN + 1
  for (let attempt = 0; attempt < span; attempt++) {
    if (!taken.has(port)) return port
    port = port >= PAGE_PORT_MAX ? PAGE_PORT_MIN : port + 1
  }
  throw new HttpError(
    502,
    "no free plugin page port on this desktop",
    "plugin_page_port",
  )
}

type PageProbe = "up" | "warming" | "down"

// One /healthz round trip. "up": the server answered. "warming": it answered
// 503 — it is listening but not ready to serve yet (the manifest contract:
// answer 503 from /healthz until you can serve). "down": nothing answered
// inside the deadline.
async function probe(
  userId: string,
  pluginId: string,
  port: number,
  opts: { fresh?: boolean; start?: PageAttempt } = {},
): Promise<PageProbe> {
  const key = stateKey(userId, pluginId)
  const hit = healthCache.get(key)
  const now = Date.now()
  // Callers probing a start in progress pass fresh: a cached failure (5 s
  // TTL) collapses the wait loop to ~3 real probes and reports "did not come
  // up" for a server that binds seconds later.
  if (!opts.fresh && hit && now - hit.at < PAGE_HEALTH_TTL_MS) return hit.probe
  let verdict: PageProbe = "down"
  try {
    // A start in flight resolves its server's address once: the wait loop
    // polls four times a second, and each resolution is a docker inspect.
    const start = opts.start
    if (start) start.base ??= await endpoint(userId, "opencode", port)
    const base = start ? start.base : await endpoint(userId, "opencode", port)
    if (!base) throw new Error("no address")
    const res = await fetch(`${base}/healthz`, {
      signal: AbortSignal.timeout(1_500),
    })
    // Any HTTP response proves a server is listening — plugins do not have
    // to implement /healthz (the seed skill recommends it anyway).
    verdict = res.status === 503 ? "warming" : "up"
  } catch {
    verdict = "down"
  }
  healthCache.set(key, { probe: verdict, at: now })
  return verdict
}

// "Is there a server to forward to?" Any answer counts, a 503 included: for
// a server already in service the plugin owns what it answers, and a
// degraded one must not be killed and respawned over its own 503. Only a
// start in progress reads the verdict itself (waitPageReady).
async function healthy(
  userId: string,
  pluginId: string,
  port: number,
  opts: { fresh?: boolean } = {},
) {
  return (await probe(userId, pluginId, port, opts)) !== "down"
}

// In-container probe: the control plane reaches the page server over the
// docker network (container IP), so a server pinned to a loopback hostname
// answers here while `healthy()` fails. Distinguishes a dead server from one
// the control plane simply cannot reach. Any HTTP response counts, same rule
// as `healthy()`.
async function loopbackAlive(userId: string, port: number) {
  const n = names(userId)
  const check = await opencodeExecUser(n.opencode, [
    "sh",
    "-c",
    `curl -s -m 2 -o /dev/null "http://127.0.0.1:${port}/healthz" 2>/dev/null`,
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  return check.code === 0
}

function emitChanged(hub: PageHub, userId: string) {
  try {
    hub.emit(userId, { type: "pages.changed" })
  } catch {
    // hub down — status refreshes on the next poll anyway
  }
}

// One short mutation at a time per (user, plugin) — a launch, a stop, a
// failure — so none of them lands on another's server. Waiting for a start
// happens outside it: ten callers on one slow boot are ten waiters, never a
// queue of ten waits.
const pageLocks = new Map<string, Promise<void>>()

function withPageLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (pageLocks.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(task)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  pageLocks.set(key, settled)
  void settled.then(() => {
    if (pageLocks.get(key) === settled) pageLocks.delete(key)
  })
  return run
}

export type PagePidState = "alive" | "dead" | "unknown"

// The identity test, as one shell line over the shell variables `pid` and
// `owner`: it succeeds while that process carries the mark — the owner token
// the control plane spawned the server with, read from the token file beside
// its pid. A pid file outlives its process (the desktop's restart keeps the
// home volume and starts pids over), and the number can be anyone's by the
// time it is read; the token is a secret nothing outside this plugin's own
// processes holds (a server's children inherit it, so the mark names the
// plugin's processes on this desktop, never one pid's number). It rides the
// process environment, which is not affected by how the server presents its
// own argv — the rule the previews already stop by. The mark or nothing.
function pageMarkCheck() {
  return `tr '\\0' '\\n' 2>/dev/null < /proc/$pid/environ | grep -Fxq "OPEN_BOT_PAGE_OWNER_TOKEN=$owner"`
}

// In-container: is the pid the spawn wrapper recorded still the server it
// recorded? Prints alive, dead, or unknown (no pid recorded yet). Uses if/else
// (never exit 0) so compound scripts like pageFilesScript always run later lines.
export function pagePidScript(pidFile: string) {
  return [
    `pid=$(cat '${pidFile}.pid' 2>/dev/null || true)`,
    `owner=$(cat '${pidFile}.owner-token' 2>/dev/null || true)`,
    `if [ -n "$pid" ]; then [ -n "$owner" ] && ${pageMarkCheck()} && echo alive || echo dead; else echo unknown; fi`,
  ].join("; ")
}

// Everything the previous run left beside its pid, in one read — seven lines:
// the pid, the recorded command line, the two tokens a restart reuses so
// direct clients survive it, the port, whether that pid is still that server,
// and whether the desktop image carries the hardened @open-bot/plugin-server
// runtime files (1 or 0).
export function pageFilesScript(pidFile: string) {
  const line = (suffix: string) =>
    `printf '%s\\n' "$(cat '${pidFile}.${suffix}' 2>/dev/null || true)"`
  return [
    line("pid"),
    line("cmd"),
    line("token"),
    line("owner-token"),
    line("port"),
    pagePidScript(pidFile),
    `[ -f '${PAGE_HARDENED_TSCONFIG}' ] && [ -f '${PAGE_HARDENED_BUNFIG}' ] && [ -f '${PAGE_HARDENED_FORBIDDEN}' ] && echo 1 || echo 0`,
  ].join("; ")
}

// One "dead" reading is cheap to doubt, and the wait it saves is worth less
// than a server stopped by mistake: the verdict needs the reading to hold
// this long.
const PAGE_EXIT_CONFIRM_MS = 500
// A "dead" reading is shared for less than that window — half of it — so
// the second reading that confirms an exit is always a new exec. Sharing it
// for the whole liveness interval let one reading answer twice.
const PAGE_DEAD_CACHE_MS = Math.floor(PAGE_EXIT_CONFIRM_MS / 2)

async function pagePidState(
  userId: string,
  attempt: PageAttempt,
): Promise<PagePidState> {
  const now = Date.now()
  if (attempt.liveness) {
    const ttl =
      attempt.liveness.state === "dead" ? PAGE_DEAD_CACHE_MS : PAGE_PID_CACHE_MS
    if (now - attempt.liveness.at < ttl) return attempt.liveness.state
  }
  const out = await opencodeExecUser(
    names(userId).opencode,
    ["sh", "-c", pagePidScript(attempt.pidFile)],
    PAGE_LIVENESS_EXEC_MS,
  ).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  const word = out.code === 0 ? out.stdout.trim() : ""
  const state: PagePidState =
    word === "alive" || word === "dead" ? word : "unknown"
  attempt.liveness = { state, at: now }
  return state
}

function pageBackoffMs(count: number) {
  return Math.min(
    PAGE_START_BACKOFF_MAX_MS,
    PAGE_START_BACKOFF_MS * 2 ** Math.max(0, count - 1),
  )
}

function recordPageFailure(
  key: string,
  message: string,
  previous = failures.get(key)?.count ?? 0,
) {
  const count = previous + 1
  const at = Date.now()
  failures.set(key, {
    count,
    nextAt: at + pageBackoffMs(count),
    message: message.slice(0, 200),
    at,
  })
}

function pageStarting(message: string, retryAfter = PAGE_START_RETRY_SECONDS) {
  return new RetryableError(503, message, "plugin_page_starting", retryAfter)
}

// Installs are serialized per desktop. Between stopping the old process and
// recording the new manifest a lazy launch could revive the old code, even
// on an idle plugin the installer has no reason to restart.
const updatingPages = new Set<string>()
export async function withPluginPageUpdate<T>(
  userId: string,
  pluginId: string,
  install: () => Promise<T>,
): Promise<T> {
  const key = stateKey(userId, pluginId)
  updatingPages.add(key)
  try {
    return await install()
  } finally {
    updatingPages.delete(key)
  }
}

export function assertPageNotUpdating(userId: string, pluginId: string) {
  if (updatingPages.has(stateKey(userId, pluginId)))
    throw pageStarting("plugin update in progress")
}

// Why a start ended once its budget was spent. Warming is its own verdict:
// the server listens and is not ready — the fix is the plugin's (answer
// /healthz without 503 once it can serve), not a longer wait.
function startFailure(
  pluginId: string,
  attempt: PageAttempt,
  verdict: PageProbe,
): HttpError {
  const seconds = Math.max(
    1,
    Math.round((attempt.deadline - attempt.startedAt) / 1000),
  )
  if (verdict === "warming") {
    return new HttpError(
      502,
      `page server is still warming up after ${seconds}s — its /healthz answers 503; answer it without 503 once the server can serve, or give the cold start more time with dashboard.pages.startTimeoutSeconds`,
      "plugin_page_warming",
    )
  }
  return new HttpError(
    502,
    `page server did not come up within ${seconds}s — see ~/.open-bot/pages/${pluginId}.log on the desktop; a slower cold start declares dashboard.pages.startTimeoutSeconds`,
    "plugin_page",
  )
}

// A start succeeded: it becomes the running state. Shared — the first caller
// to see the ready answer does it for every other one. Null when the start
// was finalized by someone else first (a stop landed between the reading
// and this call): a reading taken before the stop must not resurrect the
// server's state after it.
function promotePageAttempt(
  userId: string,
  pluginId: string,
  attempt: PageAttempt,
  hub: PageHub | undefined,
): number | null {
  const key = stateKey(userId, pluginId)
  if (attempt.done) return null
  attempt.done = true
  if (attempts.get(key) === attempt) attempts.delete(key)
  const state: PageState = {
    revision: attempt.revision,
    port: attempt.port,
    token: attempt.token,
    ownerToken: attempt.ownerToken,
    startedAt: attempt.startedAt,
    alwaysOn: attempt.alwaysOn,
  }
  states.set(key, state)
  failures.delete(key)
  healthCache.set(key, { probe: "up", at: Date.now() })
  touchPluginPageActivity(userId, pluginId)
  if (hub) {
    pageHub = hub
    emitChanged(hub, userId)
  }
  return state.port
}

// What a waiter of a start that ended under it gets: the port of the
// running server that replaced it, or the refusal to answer with. A start
// that failed has a reason of its own — the same one the waiter that ended
// it got — and is not dressed up as a restart to wait for.
type StartEnded =
  | { port: number; error?: undefined }
  | { error: HttpError | RetryableError; port?: undefined }

async function startEndedAnswer(
  userId: string,
  pluginId: string,
  attempt: PageAttempt,
  otherwise: string,
): Promise<StartEnded> {
  const key = stateKey(userId, pluginId)
  const state = states.get(key)
  if (state && (await healthy(userId, pluginId, state.port))) {
    touchPluginPageActivity(userId, pluginId)
    return { port: state.port }
  }
  const failure = failures.get(key)
  // Recorded after this start began, and not cleared since (an explicit
  // stop clears the history).
  if (failure && failure.at >= attempt.startedAt) {
    return { error: new HttpError(502, failure.message, "plugin_page") }
  }
  return { error: pageStarting(otherwise) }
}

// Ends a start that cannot succeed: stops what it spawned and records why,
// so the next attempt waits out a backoff instead of repeating at request
// rate. Idempotent, and only under the page lock — a launch must never adopt
// the start this is about to kill.
async function failPageAttemptLocked(
  userId: string,
  pluginId: string,
  attempt: PageAttempt,
  message: string,
) {
  const key = stateKey(userId, pluginId)
  if (attempt.done) return
  attempt.done = true
  if (attempts.get(key) === attempt) attempts.delete(key)
  // How many failed in a row is read before the stop: an explicit stop
  // clears the history, and this one is not that.
  const previous = failures.get(key)?.count ?? 0
  await stopPageServerLocked(userId, pluginId, undefined, true)
  recordPageFailure(key, message, previous)
}

// One reading of a start, shared by every waiter for one poll interval:
// however many requests wait on a cold start, it is one /healthz round trip
// per interval and — through the liveness cache — at most one docker exec a
// second, per starting server. Each waiter polling on its own was one
// health probe and one exec per waiter per interval, on the saturated
// desktop a cold start usually happens on.
async function readAttempt(
  userId: string,
  pluginId: string,
  attempt: PageAttempt,
): Promise<PageReading> {
  const now = Date.now()
  if (attempt.reading && now - attempt.reading.at < PAGE_START_POLL_MS)
    return attempt.reading.promise
  const entry = {
    at: now,
    promise: (async (): Promise<PageReading> => ({
      verdict: await probe(userId, pluginId, attempt.port, {
        fresh: true,
        start: attempt,
      }),
      liveness: await pagePidState(userId, attempt),
    }))(),
  }
  attempt.reading = entry
  return entry.promise
}

// Starts the server unless a start is already under way, and returns what
// the caller should wait for: the running state, or the start in progress.
// Only under the page lock, and it never waits for /healthz itself.
async function launchPageServerLocked(
  userId: string,
  row: InstalledPlugin,
  hub: PageHub | undefined,
  opts: {
    force?: boolean
    // The caller is the desktop's own start (it fires once the container is
    // up, while the start job that owns it is still running and the phase
    // still reads "starting").
    desktopUp?: boolean
    // Mint new tokens whatever the previous run left on disk: a rotation
    // whose stop did not run left the old token files in place.
    freshTokens?: boolean
  },
): Promise<PageState | PageAttempt> {
  const manifest = row.manifest as PluginManifest
  const entry = manifest.dashboard?.pages?.entry
  if (!entry || !row.enabled) {
    throw new HttpError(404, "this plugin has no page server", "plugin_page")
  }
  const pluginId = row.pluginId
  const key = stateKey(userId, pluginId)
  assertPageNotUpdating(userId, pluginId)
  const lifecycle = pageLifecycle(manifest.dashboard?.pages)
  const pending = attempts.get(key)
  if (pending && !pending.done) {
    if (Date.now() < pending.deadline) return pending
    // Its budget is spent and nobody has been back to end it.
    await failPageAttemptLocked(
      userId,
      pluginId,
      pending,
      "page server did not come up",
    )
  }
  const state = states.get(key)
  if (state && (await healthy(userId, pluginId, state.port))) return state
  // A just-waking desktop can report "sleeping" mid-restart (docker ps races
  // the container's boot); give it one short grace pass before failing the
  // install/enable that triggered this.
  // The desktop's own start knows the container is up whatever the phase
  // says: the start job it runs inside keeps the phase on "starting" until
  // it returns, which is after this hook.
  const runnable = async () => {
    const phase = await desktopPhase(userId)
    return phase === "running" || (opts.desktopUp && phase === "starting")
  }
  if (!(await runnable())) {
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    if (!(await runnable())) {
      throw new HttpError(
        502,
        lifecycle.alwaysOn
          ? "desktop is asleep — an always-on page server starts by itself when the desktop is next up"
          : "desktop is asleep",
        "plugin_page_desktop",
      )
    }
  }
  // A start that failed is not repeated at request rate: the next one waits
  // out the backoff, and a request in between is told to come back.
  const failure = opts.force ? undefined : failures.get(key)
  const backoff = failure ? failure.nextAt - Date.now() : 0
  if (failure && backoff > 0) {
    const retryAfter = Math.max(1, Math.ceil(backoff / 1000))
    // Its own code: a start is under way for nobody here, so a frame
    // navigation shows the failure once instead of reloading into it.
    throw new RetryableError(
      503,
      `page server did not start (${failure.message}); trying again in ${retryAfter}s`,
      "plugin_page_backoff",
      retryAfter,
    )
  }

  // Reuse the previous run's tokens so direct clients (the plugin's own page
  // code) survive a restart; only an explicit stop rotates them. The same
  // read tells whether the previous run is still serving: the in-memory
  // state dies with the control container while the desktop's server keeps
  // running, and adopting it saves every server a cold start after each
  // control-plane restart.
  const pidFile = pluginPagePath(pluginId)
  const n = names(userId)
  const prior = await opencodeExecUser(n.opencode, [
    "sh",
    "-c",
    pageFilesScript(pidFile),
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  const [
    pidOut = "",
    cmdOut = "",
    priorToken = "",
    priorOwner = "",
    portOut = "",
    pidWord = "",
    hardenedOut = "",
  ] = prior.stdout.split("\n").map((line) => line.trim())
  const hardened = hardenedOut === "1"
  const minApi = manifest.compatibility?.minApiVersion
  const needsHardened =
    Boolean(minApi && compareApiVersion(minApi, "1.1.0") >= 0) ||
    row.applied?.usesPluginServer === true
  if (!hardened && needsHardened) {
    throw new HttpError(
      503,
      "desktop image update required for plugin API 1.1.0 — restart or recreate desktop",
      "plugin_page",
    )
  }
  const reusable = !opts.freshTokens && !manifest.services?.imports
  const token =
    reusable && /^[0-9a-f]{64}$/.test(priorToken) ? priorToken : randomToken()
  // The owner token must differ from the page token or it proves nothing.
  let ownerToken =
    reusable && /^[0-9a-f]{64}$/.test(priorOwner) && priorOwner !== token
      ? priorOwner
      : randomToken()
  while (ownerToken === token) ownerToken = randomToken()
  const priorPort = Number(portOut)
  const reviewedCheckout = row.applied?.review
    ? pageCheckoutEntry(row, manifest, entry)
    : null
  if (manifest.dashboard?.pages?.uiRuntime) {
    if (row.localPath) await checkReactSnapshot(row)
    await verifyReactLaunch(row, reviewedCheckout)
  }
  const adoptable =
    !manifest.dashboard?.pages?.uiRuntime &&
    // The last stop did not run: these files may be a live server's, and
    // adopting it would undo that stop (a restart that restarts nothing, a
    // rotation that revokes nothing). It is killed below instead.
    !noAdopt.has(key) &&
    pidWord === "alive" &&
    /^[1-9]\d{0,9}$/.test(pidOut) &&
    cmdOut !== "" &&
    (!needsHardened ||
      cmdOut.includes(`--tsconfig-override=${PAGE_HARDENED_TSCONFIG}`)) &&
    (!row.applied?.review ||
      (isPageCheckoutPath(reviewedCheckout) &&
        cmdOut ===
          pageServerCmdline({
            bin: "",
            checkoutEntry: reviewedCheckout,
            reviewed: true,
            hardened,
          }))) &&
    token === priorToken &&
    ownerToken === priorOwner &&
    Number.isInteger(priorPort) &&
    priorPort >= PAGE_PORT_MIN &&
    priorPort <= PAGE_PORT_MAX
  if (adoptable) {
    const verdict = await probe(userId, pluginId, priorPort, { fresh: true })
    if (verdict !== "down") {
      const now = Date.now()
      const adopted: PageAttempt = {
        revision: row.frameRevision,
        port: priorPort,
        token,
        ownerToken,
        pidFile,
        startedAt: now,
        deadline: now + lifecycle.startTimeoutMs,
        alwaysOn: lifecycle.alwaysOn,
        liveness: { state: "alive", at: now },
        deadAt: null,
        done: false,
        base: null,
        reading: null,
      }
      if (verdict === "up") {
        promotePageAttempt(userId, pluginId, adopted, hub)
        return states.get(key) as PageState
      }
      // Still warming up: the wait is the caller's, the start is this one's.
      attempts.set(key, adopted)
      return adopted
    }
  }

  const port = await pickPort(userId, pluginId)
  const bin = pluginPageBin(
    pluginId,
    row.applied?.reactUi ? reactServerName(row.applied?.reactUi) : entry,
  )
  // Only legacy/manual checkouts run with --hot. Never fall back from a
  // reviewed snapshot to mutable source or a potentially stale installed bin.
  let checkoutEntry = pageCheckoutEntry(row, manifest, entry)
  if (!isPageCheckoutPath(checkoutEntry)) checkoutEntry = null
  if (checkoutEntry) {
    const exists = await opencodeExecUser(n.opencode, [
      "test",
      "-f",
      checkoutEntry,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
    if (exists.code !== 0) checkoutEntry = null
  }
  if (row.applied?.review && !checkoutEntry)
    throw new HttpError(
      409,
      "Reviewed snapshot missing; reinstall the plugin",
      "review_missing",
    )

  const made = await opencodeExecUser(n.opencode, [
    "sh",
    "-c",
    "mkdir -p -- /home/agent/.open-bot/pages /home/agent/.open-bot/pages-data && chmod 700 /home/agent/.open-bot/pages /home/agent/.open-bot/pages-data",
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  if (made.code !== 0) {
    throw new HttpError(
      502,
      "could not prepare the page directory",
      "plugin_page",
    )
  }
  // Kill anything of this plugin's that is still on the desktop before
  // spawning. Spawning without this leaves a server that is up but was not
  // adoptable holding the port: the new one dies on EADDRINUSE, overwrites
  // the pidfile with its dead pid, and the health probe below hits the
  // orphan and reports success with stale code. Restart keeps the token file
  // so clients keep working.
  const killed = await opencodeExecUser(n.opencode, [
    "sh",
    "-c",
    killPageServerScript(pidFile, true),
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  if (killed.code !== 0) {
    throw new HttpError(
      502,
      "could not stop the previous page server",
      "plugin_page",
    )
  }
  // A stop that ran clears the doubt the last one left.
  noAdopt.delete(key)
  // Detached spawn; the wrapper records the bun pid (exec replaces the shell)
  // so stop is a plain kill. stdout+stderr land next to the pid file: a server
  // that dies on boot (bad entry, EADDRINUSE) leaves a readable reason.
  // Settings + vault reach the server through the plugin config file
  // (~/.config/open-bot/plugin-<id>.json), same as tools.
  const startedAt = Date.now()
  let spawned: Awaited<ReturnType<typeof sh>>
  try {
    spawned = await sh(
      [
        "docker",
        "exec",
        "-d",
        "-u",
        "agent",
        "-e",
        "HOME=/home/agent",
        // Keep Bun.serve out of dev/HMR mode: installed page servers sit behind
        // the dashboard frame proxy where Bun's /_bun/hmr WebSocket escapes the
        // frame prefix and loops reconnects forever.
        "-e",
        "NODE_ENV=production",
        "-e",
        `OPEN_BOT_PAGE_PORT=${port}`,
        "-e",
        `OPEN_BOT_PAGE_TOKEN=${token}`,
        "-e",
        `OPEN_BOT_PAGE_OWNER_TOKEN=${ownerToken}`,
        "-e",
        `OPEN_BOT_PLUGIN_ID=${pluginId}`,
        ...pageUiEnv(pluginId, manifest, checkoutEntry, row.applied?.reactUi),
        n.opencode,
        "sh",
        "-c",
        pageServerCommand({
          pidFile,
          token,
          ownerToken,
          port,
          bin,
          checkoutEntry,
          reviewed: Boolean(row.applied?.review),
          hardened,
        }),
      ],
      undefined,
      30_000,
    )
  } catch (error) {
    // The spawn exec itself hit its deadline. Whether the server started is
    // not known, so the start counts as failed — with the backoff that
    // keeps a hung desktop from being asked again at request rate — and
    // the next attempt's kill clears whatever it left.
    const message = `could not start the page server: the desktop did not answer the spawn within 30s (${
      error instanceof Error ? error.message : "timed out"
    })`
    recordPageFailure(key, message)
    throw new HttpError(502, message, "plugin_page")
  }
  if (spawned.code !== 0) {
    throw new HttpError(
      502,
      `could not start the page server: ${spawned.stderr.slice(0, 200)}`,
      "plugin_page",
    )
  }
  const attempt: PageAttempt = {
    revision: row.frameRevision,
    port,
    token,
    ownerToken,
    pidFile,
    startedAt,
    // The server's own cold-start budget, counted from its spawn.
    deadline: startedAt + lifecycle.startTimeoutMs,
    alwaysOn: lifecycle.alwaysOn,
    liveness: null,
    deadAt: null,
    done: false,
    base: null,
    reading: null,
  }
  attempts.set(key, attempt)
  return attempt
}

// Waits for a start to finish, each caller on its own patience: `waitMs` is
// this request's, the deadline is the server's (its declared cold-start
// budget). A caller whose patience ends first is answered "starting" — the
// start goes on, and the next request adopts it.
async function waitPageReady(
  userId: string,
  pluginId: string,
  attempt: PageAttempt,
  hub: PageHub | undefined,
  waitMs: number,
): Promise<number> {
  const key = stateKey(userId, pluginId)
  const giveUpAt = Date.now() + waitMs
  for (;;) {
    if (attempts.get(key) !== attempt || attempt.done) {
      // Promoted, failed, or stopped by someone else while this caller
      // waited.
      const answer = await startEndedAnswer(
        userId,
        pluginId,
        attempt,
        "page server is restarting",
      )
      if (answer.port !== undefined) return answer.port
      throw answer.error
    }
    const { verdict, liveness } = await readAttempt(userId, pluginId, attempt)
    const now = Date.now()
    // Health alone can lie when a crashed spawn left a foreign server
    // holding the port — only accept the answer while the spawned process
    // is ours.
    if (verdict === "up" && liveness === "alive") {
      const port = promotePageAttempt(userId, pluginId, attempt, hub)
      // The start was finalized under the reading (a stop, most likely):
      // this caller's answer comes from what ended it, not from a state it
      // would resurrect.
      if (port !== null) return port
      const answer = await startEndedAnswer(
        userId,
        pluginId,
        attempt,
        "page server is restarting",
      )
      if (answer.port !== undefined) return answer.port
      throw answer.error
    }
    // A server that exited during startup is not worth anyone's patience:
    // the wait ends at the second "dead" reading, not at the budget. Only
    // while nothing answers on the port — a server that answers has not
    // exited, whatever the pid file says about the process it names.
    if (liveness === "dead") {
      if (attempt.deadAt === null) attempt.deadAt = now
    } else {
      attempt.deadAt = null
    }
    const exited =
      verdict === "down" &&
      liveness === "dead" &&
      attempt.deadAt !== null &&
      now - attempt.deadAt >= PAGE_EXIT_CONFIRM_MS
    const spent = now >= giveUpAt
    const exhausted = now >= attempt.deadline
    if (!spent && !exhausted && !exited) {
      await new Promise((resolve) => setTimeout(resolve, PAGE_START_POLL_MS))
      continue
    }
    if (!exhausted && !exited) throw pageStarting("page server is starting")
    // The start cannot succeed any more: end it here, once, and say why.
    let failure: HttpError
    if (exited) {
      failure = new HttpError(
        502,
        `page server exited during startup — see ~/.open-bot/pages/${pluginId}.log on the desktop`,
        "plugin_page",
      )
    } else if (
      verdict === "down" &&
      (await loopbackAlive(userId, attempt.port))
    ) {
      // A loopback-pinned server (author set `hostname` in Bun.serve) stays
      // alive on the desktop while the network probe keeps failing — name
      // the fix instead of reporting a boot failure.
      failure = new HttpError(
        502,
        `page server is running but bound to a loopback address — remove any "hostname" option in Bun.serve so it binds all interfaces (the control plane reaches it over the container network); log: ~/.open-bot/pages/${pluginId}.log`,
        "plugin_page_loopback",
      )
    } else {
      failure = startFailure(pluginId, attempt, verdict)
    }
    await withPageLock(key, () =>
      failPageAttemptLocked(userId, pluginId, attempt, failure.message),
    )
    throw failure
  }
}

export type EnsurePageOptions = {
  // This request's own patience for a start in progress. Default
  // PAGE_REQUEST_WAIT_MS; Infinity waits for the server's whole budget.
  waitMs?: number
  // An explicit call (restart, install, token rotation) is a person's or an
  // agent's decision: it skips the backoff that follows failed starts.
  force?: boolean
  // The caller is the desktop's own start (see launchPageServerLocked).
  desktopUp?: boolean
  // Mint new tokens whatever the previous run left on disk.
  freshTokens?: boolean
}

// Starts (or confirms) the plugin's page server and returns its port. One
// spawn per (user, plugin) at a time: concurrent callers — a restart route
// racing the boot re-sync, a lazy proxy start racing a settings save — share
// the start in progress instead of each spawning (the second server would
// die on EADDRINUSE and its dead pid would overwrite the pidfile while the
// health probe celebrated the first spawn's server).
export async function ensurePluginPageServer(
  userId: string,
  row: InstalledPlugin,
  hub?: PageHub,
  options: EnsurePageOptions = {},
): Promise<number> {
  const pluginId = row.pluginId
  const key = stateKey(userId, pluginId)
  const state = states.get(key)
  if (state && (await healthy(userId, pluginId, state.port))) {
    touchPluginPageActivity(userId, pluginId)
    return state.port
  }
  const target = await withPageLock(key, () =>
    launchPageServerLocked(userId, row, hub, options),
  )
  if ("pidFile" in target)
    return waitPageReady(
      userId,
      pluginId,
      target,
      hub,
      options.waitMs ?? PAGE_REQUEST_WAIT_MS,
    )
  touchPluginPageActivity(userId, pluginId)
  return target.port
}

// Kicks the server without waiting for its cold start: "running" when it is
// up, "starting" when a start is under way — this call's or one already in
// progress. Rejects with the definite refusals (desktop asleep, a start
// backing off after failures). For the surfaces that must not block on a
// boot: desktop start, enable, the always-on supervisor.
export async function launchPluginPageServer(
  userId: string,
  row: InstalledPlugin,
  hub?: PageHub,
  options: Pick<EnsurePageOptions, "desktopUp"> = {},
): Promise<"running" | "starting"> {
  const key = stateKey(userId, row.pluginId)
  const target = await withPageLock(key, () =>
    launchPageServerLocked(userId, row, hub, options),
  )
  return "pidFile" in target ? "starting" : "running"
}

// Every exec of the page lifecycle is bounded: these run while a request
// waits and — for the stop and the file read — under the page lock, and a
// `docker exec` that hangs on a saturated desktop (the moment a cold start
// usually happens in) must not hang the request or the lock with it. `sh`
// throws at the deadline; each caller says what that means for it.
const PAGE_EXEC_MS = 15_000
const PAGE_LIVENESS_EXEC_MS = 5_000

function opencodeExecUser(
  container: string,
  args: string[],
  timeoutMs = PAGE_EXEC_MS,
) {
  return sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      container,
      ...args,
    ],
    undefined,
    timeoutMs,
  )
}

// TERM the page server, wait up to 3 s, then KILL — an old server still
// holding the deterministic port would kill every future start with
// EADDRINUSE. Two targets: the pidfile pid, and pkill on the exact bun
// command line recorded at spawn (an orphan whose pidfile was overwritten by
// a failed duplicate spawn is invisible to the pid alone). agent-user only:
// pgrep/pkill match the server's own processes, never another user's. The
// pidfile pid is signalled only while it carries the server's mark (the
// owner token in its environment, see pageMarkCheck): a pid file outlives
// its process, and the number can be anyone's by the time it is read.
export function killPageServerScript(pidFile: string, keepToken: boolean) {
  const files = keepToken
    ? `'${pidFile}.pid' '${pidFile}.port' '${pidFile}.cmd'`
    : `'${pidFile}.pid' '${pidFile}.token' '${pidFile}.owner-token' '${pidFile}.port' '${pidFile}.cmd'`
  return [
    `pid=$(cat '${pidFile}.pid' 2>/dev/null || true)`,
    `cmd=$(cat '${pidFile}.cmd' 2>/dev/null || true)`,
    `owner=$(cat '${pidFile}.owner-token' 2>/dev/null || true)`,
    "own=0",
    `[ -n "$pid" ] && [ -n "$owner" ] && ${pageMarkCheck()} && own=1`,
    `[ "$own" = 1 ] && kill "$pid" 2>/dev/null || true`,
    `[ -n "$cmd" ] && pkill -TERM -x -f "$cmd" 2>/dev/null || true`,
    "i=0",
    `while [ "$i" -lt 30 ] && { { [ "$own" = 1 ] && kill -0 "$pid" 2>/dev/null; } || { [ -n "$cmd" ] && pgrep -x -f "$cmd" >/dev/null 2>&1; }; }; do sleep 0.1; i=$((i+1)); done`,
    `[ "$own" = 1 ] && kill -9 "$pid" 2>/dev/null || true`,
    `[ -n "$cmd" ] && pkill -KILL -x -f "$cmd" 2>/dev/null || true`,
    `rm -f ${files}`,
  ].join("; ")
}

// Stops the plugin's page server (disable/uninstall). Best effort. Restarts
// keep the token file so clients keep working; explicit stops rotate it.
export async function stopPluginPageServer(
  userId: string,
  pluginId: string,
  hub?: PageHub,
  keepToken = false,
): Promise<boolean> {
  return withPageLock(stateKey(userId, pluginId), () =>
    stopPageServerLocked(userId, pluginId, hub, keepToken),
  )
}

// The stop itself, under the page lock: a launch in flight finishes first,
// so the kill lands on its server instead of racing it. Whether the kill ran
// to its end is the answer: a stop whose exec failed or hit its deadline
// leaves the server's state as it was, and the next launch must not adopt
// what it finds (see noAdopt).
async function stopPageServerLocked(
  userId: string,
  pluginId: string,
  hub: PageHub | undefined,
  keepToken: boolean,
): Promise<boolean> {
  const key = stateKey(userId, pluginId)
  closePluginPageSockets(userId, pluginId)
  // A start in progress ends here too: its waiters find it gone and stop
  // waiting instead of waiting out a server that was just killed.
  const pending = attempts.get(key)
  if (pending) {
    pending.done = true
    attempts.delete(key)
  }
  states.delete(key)
  healthCache.delete(key)
  failures.delete(key)
  lastActivity.delete(key)
  const n = names(userId)
  const killed = await opencodeExecUser(n.opencode, [
    "sh",
    "-c",
    killPageServerScript(pluginPagePath(pluginId), keepToken),
  ]).catch(() => null)
  const ran = killed?.code === 0
  if (ran) noAdopt.delete(key)
  else noAdopt.add(key)
  if (hub) emitChanged(hub, userId)
  return ran
}

// Removes the page server's log file (uninstall cleanup only — the log is
// kept across restarts and disables so a crash stays diagnosable).
export async function removePluginPageLog(userId: string, pluginId: string) {
  const n = names(userId)
  const pidFile = pluginPagePath(pluginId)
  await opencodeExecUser(n.opencode, ["rm", "-f", `${pidFile}.log`]).catch(
    () => {},
  )
}

let idleSweeper: ReturnType<typeof setInterval> | null = null
// The always-on supervisor, once the server start registers one.
let pageSupervisor: (() => Promise<void>) | null = null

function ensureIdleSweeper() {
  if (idleSweeper) return
  idleSweeper = setInterval(() => {
    void sweepPageServers().catch(() => {})
  }, PAGE_IDLE_SWEEP_MS)
  idleSweeper.unref?.()
}

// One tick of the page-server sweep: ends the starts that can no longer
// succeed (and finishes the ones nobody waited for), stops the lazy servers
// that overstayed their idle window, and keeps the always-on ones up.
let pageSweepRunning = false

export async function sweepPageServers(hub?: PageHub) {
  // One sweep at a time: a tick that waits on several slow starts can
  // outlast the interval, and a second one alongside it would only repeat
  // its waits (the lock keeps it from repeating its spawns).
  if (pageSweepRunning) return
  pageSweepRunning = true
  try {
    const announce = hub ?? pageHub ?? undefined
    await sweepPendingPageAttempts(announce)
    await sweepIdlePluginPageServers(announce)
    await pageSupervisor?.()
  } finally {
    pageSweepRunning = false
  }
}

// A start nobody waits on any more still finishes by itself: one that became
// ready is promoted — a slow cold start is not thrown away with its server
// just because every caller's patience ended first — and one past its budget
// is ended.
async function sweepPendingPageAttempts(hub: PageHub | undefined) {
  for (const [key, attempt] of [...attempts]) {
    if (attempt.done || attempts.get(key) !== attempt) continue
    const [userId, pluginId] = key.split("\0")
    // The same reading the waiters take, so a tick costs nothing extra
    // while someone waits on the start.
    const { verdict, liveness } = await readAttempt(userId, pluginId, attempt)
    if (verdict === "up" && liveness === "alive") {
      promotePageAttempt(userId, pluginId, attempt, hub)
      continue
    }
    if (Date.now() >= attempt.deadline) {
      await withPageLock(key, () =>
        failPageAttemptLocked(
          userId,
          pluginId,
          attempt,
          "page server did not come up",
        ),
      )
    }
  }
}

// Stops every page server whose last request is older than the idle window.
// Runs on a 30 s interval (the first start arms it, and so does the server
// start when an always-on server may need bringing up) and is exported for
// tests. An always-on server is never stopped for idleness: staying up is
// what it is for. The page token is kept so the next visit restarts
// transparently — no frame remint, and direct clients survive. A stop
// against an asleep desktop fails harmlessly: the state entry is already
// gone, and the next request respawns.
export async function sweepIdlePluginPageServers(hub?: PageHub) {
  const now = Date.now()
  // Evict sockets whose grant/session expired or public /hooks sockets that
  // have had no application traffic for an entire idle window so they cannot
  // pin a lazy server alive forever.
  for (const [key, set] of [...activePageSockets]) {
    for (const entry of [...set]) {
      if (entry.isAlive && !entry.isAlive()) {
        set.delete(entry)
        try {
          entry.close(1008, "expired")
        } catch {
          // Already closed.
        }
        continue
      }
      if (
        entry.surface === "public" &&
        now - entry.lastActivityAt >= PAGE_IDLE_STOP_MS
      ) {
        set.delete(entry)
        try {
          entry.close(1001, "idle timeout")
        } catch {
          // Already closed.
        }
      }
    }
    if (set.size === 0) activePageSockets.delete(key)
  }
  for (const [key, state] of [...states]) {
    if (state.alwaysOn) continue
    if ((activePageSockets.get(key)?.size ?? 0) > 0) continue
    const last = lastActivity.get(key) ?? state.startedAt
    if (now - last < PAGE_IDLE_STOP_MS) continue
    const [userId, pluginId] = key.split("\0")
    await stopPluginPageServer(userId, pluginId, hub, true).catch(() => {})
  }
}

// The enabled installs of one user whose page server is declared always-on.
function alwaysOnRows(db: Db, userId: string): InstalledPlugin[] {
  return db.installedPlugins(userId).filter((row) => {
    if (!row.enabled) return false
    const pages = (row.manifest as PluginManifest).dashboard?.pages
    return Boolean(pages?.entry) && pageLifecycle(pages).alwaysOn
  })
}

// Arms the page-server sweep and registers the always-on supervisor: the
// servers declared dashboard.pages.alwaysOn are kept running for as long as
// their desktop is — started when it comes up, brought back when they die.
// It never wakes a sleeping desktop: "always on" means always on while the
// desktop is up. The first tick is the caller's (sweepPageServers), so a
// control-plane start adopts the servers a restart left running at once.
export function startPluginPageSupervisor(db: Db, hub: PageHub) {
  pageHub = hub
  pageSupervisor = () => reconcileAlwaysOnPages(db, hub)
  ensureIdleSweeper()
}

// Every always-on server of every running desktop is up, or is being
// started. A sleeping desktop is skipped — one phase probe per desktop per
// tick, and none at all while its servers answer.
// Desktops a tick found running, and when. A desktop that is up keeps the
// cheap order — its servers are probed first and nothing else is asked
// while they answer — and one that went to sleep is asked for its phase
// first: probing the stale state's address is a docker inspect for a server
// that no longer runs.
const awakeSince = new Map<string, number>()

async function reconcileAlwaysOnPages(db: Db, hub: PageHub) {
  const now = Date.now()
  const phases = new Map<string, Promise<boolean>>()
  const running = (userId: string) => {
    let phase = phases.get(userId)
    if (!phase) {
      phase = desktopPhase(userId)
        .then((value) => value === "running")
        .catch(() => false)
      phases.set(userId, phase)
    }
    return phase
  }
  const active = db.enabledPluginUsers()
  if (!active.length) {
    awakeSince.clear()
    return
  }
  const inventory = await backgroundInventory()
  for (const [id, at] of awakeSince)
    if (now - at >= 2 * PAGE_IDLE_SWEEP_MS) awakeSince.delete(id)
  for (const { userId } of active) {
    if (inventory(userId) !== "running") {
      awakeSince.delete(userId)
      continue
    }
    // The boot re-apply puts the always-on servers' own payload files back.
    // A start that lands inside it can run before they are there, fail, and
    // put the plugin in a backoff the desktop-up hook then has to wait out;
    // the hook starts these servers itself once the re-apply is done.
    if (pluginSetupInFlight(userId)) continue
    for (const plugin of alwaysOnRows(db, userId)) {
      const pluginId = plugin.pluginId
      const state = states.get(stateKey(userId, pluginId))
      const wasAwake =
        now - (awakeSince.get(userId) ?? 0) < 2 * PAGE_IDLE_SWEEP_MS
      if (state && wasAwake && (await healthy(userId, pluginId, state.port)))
        continue
      if (!(await running(userId))) {
        awakeSince.delete(userId)
        continue
      }
      awakeSince.set(userId, now)
      if (state && (await healthy(userId, pluginId, state.port))) continue
      await ensurePluginPageServer(userId, plugin, hub, {
        waitMs: 2_000,
      }).catch(() => {})
    }
  }
}

// Starts the always-on servers of one desktop that are not up, without
// waiting for their cold starts. Called when the desktop comes up (after the
// boot re-sync put its payload files in place) and on enable; the
// supervisor's tick is the backstop.
export async function startAlwaysOnPages(
  db: Db,
  userId: string,
  hub?: PageHub,
) {
  for (const row of alwaysOnRows(db, userId)) {
    const pluginId = row.pluginId
    const state = states.get(stateKey(userId, pluginId))
    if (state && (await healthy(userId, pluginId, state.port))) continue
    try {
      // This runs inside the desktop's start: its container is up while
      // the phase still reads "starting" (the start job is this hook's
      // caller and has not returned yet).
      await launchPluginPageServer(userId, row, hub, { desktopUp: true })
    } catch (error) {
      console.error(
        `plugin ${pluginId} always-on page start deferred: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  }
}

// On-demand runtime status for the agent (`ob-plugin page <id>`): the port
// comes from the in-memory state, falling back to the .port file the spawn
// writes (the state map only lives for one control lifetime); running is a
// live /healthz probe against that port. When the probe fails but the server
// answers from the desktop itself, `note` carries the loopback-bind diagnosis.
// `starting` says a cold start is under way, and `alwaysOn` (present when
// the manifest was given) that the server is kept running.
export async function pluginPageRuntime(
  userId: string,
  pluginId: string,
  pages?: PluginDashboardPages,
): Promise<{
  running: boolean
  starting: boolean
  alwaysOn?: boolean
  port: number | null
  pid: number | null
  desktop: string
  note?: string
}> {
  const desktop = await desktopPhase(userId)
  const lifecycle = pageLifecycle(pages)
  const attempt = attempts.get(stateKey(userId, pluginId))
  const starting = Boolean(attempt && !attempt.done)
  const n = names(userId)
  const pidFile = pluginPagePath(pluginId)
  const read = (suffix: string) =>
    opencodeExecUser(n.opencode, [
      "sh",
      "-c",
      `cat '${pidFile}.${suffix}' 2>/dev/null || true`,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  const [portOut, pidOut] = await Promise.all([read("port"), read("pid")])
  const state = pageStateFor(userId, pluginId)
  const fromFile = Number(portOut.stdout.trim())
  const port =
    state?.port ??
    attempt?.port ??
    (Number.isInteger(fromFile) && fromFile > 0 ? fromFile : null)
  const pidNumber = Number(pidOut.stdout.trim())
  const pid = Number.isInteger(pidNumber) && pidNumber > 0 ? pidNumber : null
  const running = port !== null && (await healthy(userId, pluginId, port))
  const runtime = {
    running,
    starting,
    ...(pages ? { alwaysOn: lifecycle.alwaysOn } : {}),
    port,
    pid,
    desktop,
  }
  if (!running && port !== null && (await loopbackAlive(userId, port))) {
    return {
      ...runtime,
      note: 'listening on the desktop loopback only — remove any "hostname" option in Bun.serve so it binds all interfaces (the control plane reaches the server over the container network)',
    }
  }
  if (!running && desktop !== "running") {
    return {
      ...runtime,
      note: lifecycle.alwaysOn
        ? `desktop is ${desktop} — an always-on page server starts by itself when the desktop is next up (ob-plugin restart ${pluginId} wakes the desktop and starts it)`
        : `desktop is ${desktop}, so no page server can be running — ob-plugin restart ${pluginId} wakes the desktop and starts it`,
    }
  }
  if (!running && starting) {
    const seconds = attempt
      ? Math.max(0, Math.round((Date.now() - attempt.startedAt) / 1000))
      : 0
    return {
      ...runtime,
      note: `${lifecycle.alwaysOn ? "always-on " : ""}page server is starting (${seconds}s since its spawn) — it answers by itself once it is up`,
    }
  }
  if (!running && lifecycle.alwaysOn) {
    return {
      ...runtime,
      note: `always-on page server is not running — it is started again by itself within ${Math.round(PAGE_IDLE_SWEEP_MS / 1000)}s, or now with ob-plugin restart ${pluginId}`,
    }
  }
  return runtime
}

// The owner proof for one running page server, for the agent's own
// verification calls (#119): the agent curls the page server on the
// desktop loopback with `x-open-bot-owner-token: <ownerToken>` and the
// server treats it exactly like a dashboard-proxied owner request.
// Scoped to this user's desktop and this plugin; null when no server run
// has minted one (never started, or stopped — an explicit stop rotates
// both tokens, which is also the revocation story).
export async function pluginPageOwnerToken(
  userId: string,
  pluginId: string,
): Promise<{ port: number; ownerToken: string } | null> {
  const state = pageStateFor(userId, pluginId)
  if (state) return { port: state.port, ownerToken: state.ownerToken }
  const n = names(userId)
  const pidFile = pluginPagePath(pluginId)
  const read = (suffix: string) =>
    opencodeExecUser(n.opencode, [
      "sh",
      "-c",
      `cat '${pidFile}.${suffix}' 2>/dev/null || true`,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  const [portOut, tokenOut] = await Promise.all([
    read("port"),
    read("owner-token"),
  ])
  const port = Number(portOut.stdout.trim())
  const ownerToken = tokenOut.stdout.trim()
  if (!Number.isInteger(port) || port <= 0) return null
  if (!/^[0-9a-f]{64}$/.test(ownerToken)) return null
  if (!(await healthy(userId, pluginId, port))) return null
  return { port, ownerToken }
}

// Revokes the current owner token (and page token): a stop that does not
// keep the token files, then a fresh start, which mints new ones.
export async function rotatePluginPageOwnerToken(
  userId: string,
  row: InstalledPlugin,
  hub?: PageHub,
) {
  const pluginId = row.pluginId
  // When the stop did not run, the old token files are still on disk and
  // the old server may be alive holding them: the next start mints new
  // tokens instead of reusing what was to be revoked, and kills before it
  // spawns instead of adopting the server that holds the old ones.
  const stopped = await stopPluginPageServer(userId, pluginId, hub, false)
  await ensurePluginPageServer(userId, row, hub, {
    force: true,
    waitMs: PAGE_RESTART_WAIT_MAX_MS,
    freshTokens: !stopped,
  })
  return pluginPageOwnerToken(userId, pluginId)
}

// Restart = stop + start. Used when settings change so the server observes
// the rewritten plugin config file on boot, and by the explicit restart
// route. An explicit call waits for the whole cold start (bounded) so its
// receipt is a verdict, and skips the backoff: it is a decision, not a
// request landing at a bad time.
export async function restartPluginPageServer(
  userId: string,
  row: InstalledPlugin,
  hub?: PageHub,
  options: { waitMs?: number } = {},
) {
  const key = stateKey(userId, row.pluginId)
  await withPageLock(key, () =>
    stopPageServerLocked(userId, row.pluginId, undefined, true),
  )
  return ensurePluginPageServer(userId, row, hub, {
    force: true,
    waitMs: options.waitMs ?? PAGE_RESTART_WAIT_MAX_MS,
  })
}

const PAGE_RESTART_DELAY_MS = 2_000
const pendingRestarts = new Map<string, ReturnType<typeof setTimeout>>()
const restartingPages = new Set<string>()
export function pageRestartPending(user:string,id:string) {
  const key=stateKey(user,id)
  return pendingRestarts.has(key) || restartingPages.has(key)
}

// Settings and vault saves ride on the page server itself (the page POSTs,
// the server forwards to the control plane, the control plane restarts the
// server). Restarting inline kills the request that triggered the save, so
// defer past the response and coalesce bursts into one restart. Lazy
// lifecycle: only a server that is actually up bounces — a stopped one reads
// the rewritten plugin config file on its next start. An always-on server
// that is still starting bounces too: it booted from the file as it was
// before this save.
export function schedulePluginPageRestart(
  db: Db,
  userId: string,
  row: InstalledPlugin,
  hub?: PageHub,
) {
  const key = stateKey(userId, row.pluginId)
  const existing = pendingRestarts.get(key)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(async () => {
    pendingRestarts.delete(key)
    // The plugin may have been uninstalled or disabled while the restart
    // waited — never resurrect a removed server.
    const current = db.installedPlugin(userId, row.pluginId)
    if (!current || !current.enabled) return
    const lifecycle = pageLifecycle(
      (current.manifest as PluginManifest).dashboard?.pages,
    )
    const state = states.get(key)
    if (!state && !(lifecycle.alwaysOn && attempts.has(key))) return
    restartingPages.add(key)
    try {
      if (state && !(await healthy(userId, row.pluginId, state.port))) return
      await restartPluginPageServer(userId, current, hub)
    } catch { /* the next live check reports the failure */ }
    finally { restartingPages.delete(key) }
  }, PAGE_RESTART_DELAY_MS)
  timer.unref?.()
  pendingRestarts.set(key, timer)
}

export function pendingPluginPageRestartsCount() {
  return pendingRestarts.size
}

// Which user's which plugin runs under a page token — what a page server
// presents when it calls the control plane itself (the plugin database).
// Compared by digest, in constant time: the token is a bearer credential.
export function pageServerByToken(
  token: string,
): { userId: string; pluginId: string } | null {
  if (!/^[0-9a-f]{64}$/.test(token)) return null
  const wanted = createHash("sha256").update(token).digest()
  let found: { userId: string; pluginId: string } | null = null
  for (const [key, state] of states) {
    if (
      timingSafeEqual(createHash("sha256").update(state.token).digest(), wanted)
    ) {
      const at = key.indexOf("\0")
      found = {
        userId: key.slice(0, at),
        pluginId: key.slice(at + 1),
      }
    }
  }
  return found
}

// A running page server's token, without a server: what a test needs to
// exercise the page-token routes (the plugin database) as a page server.
export function registerPageTokenForTests(
  userId: string,
  pluginId: string,
  token: string,
  revision?: string,
) {
  states.set(stateKey(userId, pluginId), {
    revision,
    port: 4741,
    token,
    ownerToken: randomToken(),
    startedAt: Date.now(),
    alwaysOn: false,
  })
}

export function clearPluginPageState() {
  for (const timer of pendingRestarts.values()) clearTimeout(timer)
  pendingRestarts.clear()
  if (idleSweeper) {
    clearInterval(idleSweeper)
    idleSweeper = null
  }
  pageSupervisor = null
  pageSweepRunning = false
  states.clear()
  attempts.clear()
  failures.clear()
  healthCache.clear()
  lastActivity.clear()
  noAdopt.clear()
  awakeSince.clear()
  pageLocks.clear()
  for (const grant of pageFrameGrants.values()) grant.lease?.retire()
  pageFrameGrants.clear()
  activePageSockets.clear()
}

export type PluginPageInfo = {
  pluginId: string
  name: string
  enabled: boolean
  running: boolean
  // dashboard.pages.alwaysOn: kept running while the desktop is up.
  alwaysOn: boolean
  // A cold start is under way.
  starting: boolean
  tabs: {
    id: string
    title: string
    kind: "page" | "iframe" | "app"
    path?: string
    dataUrl?: string
    pollSeconds?: number
  }[]
}

export async function pluginPageSummaries(
  db: Db,
  user: User,
): Promise<{
  pages: PluginPageInfo[]
  desktop: string
  pagesOrigin: boolean
}> {
  const desktop = await desktopPhase(user.id)
  const pages: PluginPageInfo[] = []
  for (const row of db.installedPlugins(user.id)) {
    const manifest = row.manifest as PluginManifest
    const tabs = (manifest.dashboard?.tabs ?? []).filter(
      (tab) => tab.kind === "app" || tab.dataUrl,
    )
    if (tabs.length === 0 && !manifest.dashboard?.pages) continue
    const state = states.get(stateKey(user.id, row.pluginId))
    const running =
      row.enabled && Boolean(state) && state
        ? await healthy(user.id, row.pluginId, state.port)
        : false
    const attempt = attempts.get(stateKey(user.id, row.pluginId))
    pages.push({
      pluginId: row.pluginId,
      name: manifest.name,
      enabled: row.enabled,
      running,
      alwaysOn: pageLifecycle(manifest.dashboard?.pages).alwaysOn,
      starting: row.enabled && Boolean(attempt && !attempt.done),
      tabs: tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        kind: tab.kind,
        path: tab.path,
        dataUrl: tab.dataUrl,
        pollSeconds: tab.pollSeconds,
      })),
    })
  }
  // Device access (mic/camera) in app-tab frames needs a secure context —
  // only the dedicated pages origin provides one (see env.pagesOrigin).
  return { pages, desktop, pagesOrigin: Boolean(pagesOrigin()) }
}

// GET /api/pages handler (session user only). Proxying goes through
// proxyPluginPage below, wired in server.ts ahead of the /api/ dispatch.
export async function handlePluginPagesStatus(
  db: Db,
  user: User,
): Promise<Response> {
  const body = await pluginPageSummaries(db, user)
  return Response.json(body)
}

// Whether a stored manifest declares a synced database — the frame bridge
// offers `openbot.db` only then. Older snapshots are plain objects: judged
// by shape, not by the validator.
export function pluginDeclaresDatabase(manifest: unknown): boolean {
  const database = (manifest as { dashboard?: { database?: unknown } } | null)
    ?.dashboard?.database
  return (
    Boolean(database) &&
    typeof database === "object" &&
    Array.isArray((database as { tables?: unknown }).tables) &&
    (database as { tables: unknown[] }).tables.length > 0
  )
}

// strippedHeaders, REDIRECT_STATUSES, rewritePageRedirectLocation, and
// rewritePageBody are imported from ./plugin-frame-proxy.

// Wakes a sleeping desktop so a dashboard app-tab visit can boot the instance
// (the webhook path does the same before forwarding). Also used by the
// explicit agent page-restart route: an agent asking to (re)start a page
// server means "boot it", not "fail because the desktop was asleep when I
// asked". No-op when already running — the phase probe is one docker inspect
// that only runs on the lazy-start path. Concurrent callers dedupe inside
// wakeDesktop. Structured HttpErrors (images missing, capacity, viking
// models) propagate to the caller like a webhook hit.
export async function wakeDesktopForPage(db: Db, userId: string) {
  if ((await desktopPhase(userId)) === "running") return
  await wakeDesktop(db, userId)
}

// The errors bringing a page server up can raise — the ones the proxies
// answer themselves, as a retryable "starting" or a readable failure.
// Anything else (a desktop wake refused for capacity, say) keeps its own
// response.
const PAGE_START_CODES = new Set([
  "plugin_page",
  "plugin_page_starting",
  "plugin_page_backoff",
  "plugin_page_loopback",
  "plugin_page_warming",
  "plugin_page_desktop",
])

function pageStartFailure(error: unknown) {
  return error instanceof HttpError && PAGE_START_CODES.has(error.code)
    ? error
    : null
}

// Whether a request is a document being loaded — the one kind a person
// reads as a page, and the only one answered with one. The browser's Fetch
// Metadata says it (recorded from Chrome 154: a frame's own load carries
// `navigate`, its scripts and fetches carry another mode); a client without
// the header is judged by what it accepts.
export function isPageNavigation(req: Request) {
  const mode = req.headers.get("sec-fetch-mode")
  return (
    req.method === "GET" &&
    (mode === "navigate" ||
      (mode === null &&
        (req.headers.get("accept") ?? "").includes("text/html")))
  )
}

const PAGE_NOTICE_HEADERS = {
  "cache-control": "no-store",
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
}

// Answers a start that did not finish. A start still under way is 503 with a
// retry hint — never a failure: the request may be repeated and succeed. A
// document gets a notice that reloads itself, so a slow cold start is a
// "Starting…" page instead of a blank frame or a bare error; everything
// else — the page's scripts and fetches, curl — gets the JSON. A start that
// failed is shown once, with its reason and a Retry link: a server that
// cannot boot is not re-asked for in a loop.
export function pageStartAnswer(
  req: Request,
  url: URL,
  error: HttpError,
  name: string,
) {
  if (!isPageNavigation(req)) return httpErrorResponse(error)
  const retryAfter =
    error instanceof RetryableError ? error.retryAfter : undefined
  const headers: Record<string, string> = {
    ...(retryAfter ? { "retry-after": String(retryAfter) } : {}),
    ...PAGE_NOTICE_HEADERS,
  }
  const starting = error.code === "plugin_page_starting"
  return new Response(
    frameNoticeHtml(
      starting
        ? {
            title: `Starting ${name}…`,
            detail: "This app loads by itself as soon as its server is up.",
            reloadAfter: retryAfter,
          }
        : {
            title: `${name} did not start`,
            detail: error.message,
            link: { href: url.pathname + url.search, label: "Retry" },
          },
    ),
    { status: error.status, headers },
  )
}

// Proxies one request to the plugin's page server on the desktop. Session
// auth happens in server.ts; here the plugin row decides 404s.
export async function proxyPluginPage(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: PageHub,
  server: UpgradeServer,
): Promise<Response | undefined> {
  const parsed = parsePluginPagePath(url.pathname)
  if (!parsed) return new Response("not found", { status: 404 })
  const row = db.installedPlugin(user.id, parsed.pluginId)
  if (!row || !row.enabled) {
    return new Response("plugin page not found", { status: 404 })
  }
  const manifest = row.manifest as PluginManifest
  if (!manifest.dashboard?.pages) {
    return new Response("plugin page not found", { status: 404 })
  }
  const isWs = req.headers.get("upgrade")?.toLowerCase() === "websocket"
  if (isWs) {
    if (!sameOriginWebSocketAllowed(req, url, canonicalOriginFor(db))) {
      return new Response("forbidden origin", { status: 403 })
    }
    if (!canAcceptPluginPageSocket(user.id, parsed.pluginId)) {
      return new Response("too many websockets", { status: 429 })
    }
  }
  let state = pageStateFor(user.id, parsed.pluginId)
  if (!state || !(await healthy(user.id, parsed.pluginId, state.port))) {
    const passivePage =
      !isWs &&
      (req.method === "GET" || req.method === "HEAD") &&
      req.headers.get("x-open-bot-passive") === "1"
    if (passivePage) {
      const phase = await resolveDesktopPhase(user.id)
      if (phase !== "running") {
        return Response.json(
          { error: "desktop_asleep", code: "plugin_page_desktop", phase },
          { status: 503, headers: { "cache-control": "no-store" } },
        )
      }
    } else {
      await wakeDesktopForPage(db, user.id)
    }
    try {
      await ensurePluginPageServer(user.id, row, hub)
    } catch (error) {
      const failure = pageStartFailure(error)
      if (!failure) throw error
      return pageStartAnswer(req, url, failure, manifest.name)
    }
    state = pageStateFor(user.id, parsed.pluginId)
    if (!state) {
      return new Response("page server is not running", { status: 502 })
    }
  }
  touchPluginPageActivity(user.id, parsed.pluginId)
  const base = await endpoint(user.id, "opencode", state.port)
  if (isWs) {
    if (!canAcceptPluginPageSocket(user.id, parsed.pluginId)) {
      return new Response("too many websockets", { status: 429 })
    }
    const wsBase = base.replace(/^http/, "ws")
    const expectedToken = state.token
    const expectedOwner = state.ownerToken
    let reg: RegisteredPluginPageSocket | null = null
    const isAlive = () => {
      if (!userAllowedForPluginPage(db, user.id)) return false
      const current = pageStateFor(user.id, parsed.pluginId)
      return Boolean(
        current &&
          current.token === expectedToken &&
          current.ownerToken === expectedOwner,
      )
    }
    const ok = server.upgrade(req, {
      data: {
        kind: "proxy",
        target: pluginUpstreamUrl(wsBase, parsed.rest, url.search).toString(),
        upstreamHeaders: {
          "x-open-bot-page-token": expectedToken,
          "x-open-bot-owner-token": expectedOwner,
          "x-open-bot-language": instanceLanguage(db),
        },
        upstream: null,
        queue: [],
        onOpen: (close) => {
          reg = registerPluginPageSocket(user.id, parsed.pluginId, close, {
            surface: "dashboard",
            isAlive,
          })
          return reg !== null
        },
        onActivity: () => {
          if (!isAlive()) return false
          reg?.touch()
          touchPluginPageActivity(user.id, parsed.pluginId)
          return true
        },
        onClose: () => {
          reg?.unregister()
          reg = null
        },
      },
    })
    return ok ? undefined : new Response("upgrade failed", { status: 400 })
  }
  const dest = pluginUpstreamUrl(base, parsed.rest, url.search)
  const upstream = await fetch(dest, {
    method: req.method,
    headers: strippedHeaders(
      req.headers,
      state.token,
      instanceLanguage(db),
      state.ownerToken,
    ),
    body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    // let SSE/streaming responses flow through untouched
    redirect: "manual",
    duplex: "half",
  } as RequestInit)
  const rewritten = await rewritePageBody(
    upstream,
    `/api/pages/${parsed.pluginId}`,
  )
  // Session-cookie /api/pages/<id>/* must never expose upstream CORS headers
  // or let a plugin plant cookies on the dashboard origin (#395).
  return stripDirectPageHeaders(rewritten)
}

// Control-side JSON GET against a plugin's page server — the same ingress the
// /api/pages proxy uses (lazily boots the server, injects the page token,
// strips client headers). Used for plugin data the control plane itself needs,
// e.g. dynamic @mention entry lists for the reference resolver. Throws when
// the desktop is down, the server never comes up, the answer is not JSON, or
// the timeout fires; the caller decides what "unavailable" means.
export async function pluginPageJson<T>(
  userId: string,
  row: InstalledPlugin,
  path: string,
  timeoutMs = 3000,
): Promise<T> {
  let state = pageStateFor(userId, row.pluginId)
  if (!state || !(await healthy(userId, row.pluginId, state.port))) {
    await ensurePluginPageServer(userId, row)
    state = pageStateFor(userId, row.pluginId)
    if (!state) {
      throw new HttpError(502, "page server is not running", "plugin_page_down")
    }
  }
  touchPluginPageActivity(userId, row.pluginId)
  const base = await endpoint(userId, "opencode", state.port)
  const res = await fetch(new URL(path, base), {
    // Control-plane-internal fetch for the owner's own surfaces (@mentions):
    // owner-trusted like the dashboard proxies above.
    headers: strippedHeaders(
      new Headers(),
      state.token,
      undefined,
      state.ownerToken,
    ),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "manual",
  })
  if (!res.ok) {
    throw new HttpError(
      502,
      `page server answered ${res.status}`,
      "plugin_page_status",
    )
  }
  return (await res.json()) as T
}

// Unlike navigating to a page, checking a count must never wake a desktop.
export async function handlePluginActionBadge(
  db: Db,
  user: User,
  req: Request,
  url: URL,
) {
  const pluginId = url.searchParams.get("plugin") ?? ""
  const row = db.installedPlugin(user.id, pluginId)
  const dashboard = (row?.manifest as PluginManifest | undefined)?.dashboard
  const action = dashboard?.actions?.find(
    (a) => a.id === url.searchParams.get("action"),
  )
  if (!row?.enabled || !dashboard?.pages || action?.badge !== true)
    return new Response(null, { status: 404 })
  const scoped = action.context?.includes("thread")
  const thread = scoped ? threadContextOf(req.headers)?.thread : null
  if (scoped && !thread) return new Response(null, { status: 400 })
  const headers = { "Cache-Control": "private, no-store" }
  try {
    await ensurePluginPageServer(user.id, row, undefined, { waitMs: 2000 })
    const state = pageStateFor(user.id, pluginId)
    if (!state) return new Response(null, { status: 204, headers })
    const base = await endpoint(user.id, "opencode", state.port)
    const target = new URL("/api/action-badge", base)
    target.searchParams.set("action", action.id)
    const upstream = strippedHeaders(
      new Headers(),
      state.token,
      undefined,
      state.ownerToken,
    )
    if (thread) {
      upstream.set("x-open-bot-thread", thread)
      applyResolvedThreadProjectHeaders(
        upstream,
        resolveThreadFolderAndProject(db, user, thread),
      )
    }
    const res = await fetch(target, {
      headers: upstream,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    })
    if (res.ok && res.body) {
      const bytes = new Uint8Array(1024)
      let size = 0
      for await (const chunk of res.body) {
        bytes.set(chunk, size)
        size += chunk.length
      }
      const count = JSON.parse(
        new TextDecoder().decode(bytes.subarray(0, size)),
      )?.count
      if (Number.isSafeInteger(count) && count >= 0)
        return Response.json({ count }, { headers })
    } else await res.body?.cancel()
  } catch {
    // Offline, still starting, oversized or malformed: leave the button usable.
  }
  return new Response(null, { status: 204, headers })
}

// parsePageFramePath is imported from ./plugin-frame-proxy and re-exported above.

export function pageFrameUrl(token: string, rest = "/") {
  const path = rest.startsWith("/") ? rest : `/${rest}`
  const rel = `/api/pages/_frame/${token}${path}`
  const origin = pagesOrigin()
  return origin ? `${origin}${rel}` : rel
}

export function pageEmbedUrl(ticket: string) {
  const rel = `/api/pages/_embed/${ticket}`
  const origin = pagesOrigin()
  return origin ? `${origin}${rel}` : rel
}

export function parsePageEmbedPath(pathname: string): { ticket: string } | null {
  const match = pathname.match(/^\/api\/pages\/_embed\/([A-Za-z0-9_-]{43,})$/)
  return match?.[1] ? { ticket: match[1] } : null
}

// Validate a bounded plain JSON object for app launch arguments (obparams).
export function sanitizeAppParams(raw: unknown): string | null {
  return serializeAppParams(raw)
}

// Single-use bootstrap ticket for rendering one plugin app inside another
// plugin's <iframe>. The host plugin only ever receives the ticket URL; the
// browser follows a 302 into the real capability-token frame only on an
// iframe navigation (Sec-Fetch-Dest: iframe), so the host plugin can never
// fetch() the embedded app's API or observe its frame token.
export function mintPageEmbedTicket(
  userId: string,
  pluginId: string,
  rest = "/",
  options: {
    lang?: string
    paramsJson?: string | null
    theme?: "light" | "dark" | null
    fromPluginId?: string | null
    desktop?: DesktopEmbed
    tabId?: string
    now?: number
  } = {},
) {
  const now = options.now ?? Date.now()
  const cutoff = now - PAGE_EMBED_RATE_WINDOW_MS
  if (embedMintWindows.size > 1000) {
    for (const [owner, times] of [...embedMintWindows]) {
      const fresh = times.filter((t) => t > cutoff)
      if (fresh.length === 0) embedMintWindows.delete(owner)
      else embedMintWindows.set(owner, fresh)
    }
  }
  const recent = (embedMintWindows.get(userId) ?? []).filter((t) => t > cutoff)
  if (recent.length >= PAGE_EMBED_RATE_MAX) {
    embedMintWindows.set(userId, recent)
    throw new HttpError(429, "too many embed requests", "rate_limited")
  }
  recent.push(now)
  embedMintWindows.set(userId, recent)
  evictGrantMap(
    pageEmbedTickets,
    userId,
    PAGE_EMBED_PER_USER_MAX,
    PAGE_EMBED_MAX,
    now,
  )
  const ticket = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url")
  const expiresAt = now + PAGE_EMBED_TTL_MS
  pageEmbedTickets.set(ticket, {
    desktop: options.desktop,
    userId,
    pluginId,
    rest: rest.startsWith("/") ? rest : `/${rest}`,
    lang: options.lang || "fr",
    paramsJson: options.paramsJson ?? null,
    theme: options.theme === "light" || options.theme === "dark" ? options.theme : null,
    fromPluginId:
      typeof options.fromPluginId === "string" && options.fromPluginId
        ? options.fromPluginId
        : null,
    tabId: typeof options.tabId === "string" ? options.tabId : "",
    expiresAt,
  })
  return {
    ticket,
    expiresAt,
    embedUrl: pageEmbedUrl(ticket),
    isolated: Boolean(pagesOrigin()),
  }
}

export function redeemPluginPageEmbed(
  req: Request,
  url: URL,
  db: Db,
  now = Date.now(),
): Response {
  const noCors = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": EMBEDDED_CSP_SANDBOX,
  }
  if (req.method !== "GET") {
    return new Response("method not allowed", { status: 405, headers: noCors })
  }
  const dest = req.headers.get("sec-fetch-dest")?.trim().toLowerCase()
  const mode = req.headers.get("sec-fetch-mode")?.trim().toLowerCase()
  if (dest !== "iframe" || (mode && mode !== "navigate")) {
    return new Response("forbidden", { status: 403, headers: noCors })
  }
  const parsed = parsePageEmbedPath(url.pathname)
  if (!parsed) {
    return new Response("not found", { status: 404, headers: noCors })
  }
  const entry = pageEmbedTickets.get(parsed.ticket)
  pageEmbedTickets.delete(parsed.ticket)
  if (!entry || entry.expiresAt <= now) {
    return new Response("unauthorized", { status: 401, headers: noCors })
  }
  if (!userAllowedForPluginPage(db, entry.userId)) {
    return new Response("forbidden", { status: 403, headers: noCors })
  }
  const row = db.installedPlugin(entry.userId, entry.pluginId)
  if (
    !row ||
    !row.enabled ||
    !(row.manifest as PluginManifest).dashboard?.pages
  ) {
    return new Response("plugin page not found", { status: 404, headers: noCors })
  }
  const binding = entry.desktop
  if (
    binding &&
    (!binding.parent.valid(now) || row.frameRevision !== binding.revision)
  ) {
    return new Response("unauthorized", { status: 401, headers: noCors })
  }
  const child = binding
    ? new DesktopLease(
        db,
        {
          ...binding.parent.binding,
          pluginId: entry.pluginId,
          revision: binding.revision,
        },
        binding.parent,
      )
    : undefined
  const cleanRestPath = entry.rest.split(/[?#]/)[0] || "/"
  const minted = mintPageFrameToken(
    entry.userId,
    entry.pluginId,
    entry.rest,
    now,
    undefined,
    false,
    true,
    {
      embedFrom: entry.fromPluginId,
      embedTab: entry.tabId,
      embedPath: cleanRestPath,
    },
    child,
  )
  // Capacity eviction during mint can invalidate the parent.
  if (child && !child.valid(now)) {
    return new Response("unauthorized", { status: 401, headers: noCors })
  }
  const base = "http://frame.local"
  const target = new URL(
    withFrameQuery(minted.frameUrl, entry.lang, null),
    base,
  )
  // Strip any reserved ob* parameters smuggled via entry.rest before writing
  // authoritative frame query parameters.
  for (const key of [...target.searchParams.keys()]) {
    if (RESERVED_OB_PARAMS.has(key.toLowerCase())) {
      target.searchParams.delete(key)
    }
  }
  target.searchParams.set("obplugin", entry.pluginId)
  target.searchParams.set("obembed", "1")
  if (entry.paramsJson) target.searchParams.set("obparams", entry.paramsJson)
  if (entry.theme) target.searchParams.set("obtheme", entry.theme)
  const location = minted.frameUrl.startsWith("/")
    ? `${target.pathname}${target.search}`
    : target.toString()
  return new Response(null, {
    status: 302,
    headers: {
      ...noCors,
      location,
    },
  })
}

export function mintPageFrameToken(
  userId: string,
  pluginId: string,
  rest = "/",
  now = Date.now(),
  requestedContextId?: unknown,
  passive = false,
  embedded = false,
  embedMeta?: {
    embedFrom?: string | null
    embedTab?: string
    embedPath?: string
  },
  lease?: DesktopLease,
  surfaceMeta?: {
    hostSurface?: HostFrameSurface
    embedSlot?: EmbedFrameSlot
    frameSurface?: FrameSurfaceHint
    viewer?: { sessionHash: string; revision: string }
  },
) {
  evictGrantMap(
    pageFrameGrants,
    userId,
    PAGE_FRAME_PER_USER_MAX,
    PAGE_FRAME_MAX,
    now,
  )
  const token = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url")
  const contextId =
    validFrameContextId(requestedContextId) ?? newFrameContextId()
  let deadline = now + PAGE_FRAME_TTL_MS
  pageFrameGrants.set(token, {
    viewer: surfaceMeta?.viewer ?? lease?.binding,
    ...(lease ? { lease } : {}),
    passive,
    embedded,
    ...(surfaceMeta?.hostSurface ? { hostSurface: surfaceMeta.hostSurface } : {}),
    ...(surfaceMeta?.embedSlot ? { embedSlot: surfaceMeta.embedSlot } : {}),
    ...(surfaceMeta?.frameSurface ? { frameSurface: surfaceMeta.frameSurface } : {}),
    ...(embedded
      ? {
          embedFrom: embedMeta?.embedFrom ?? null,
          embedTab: embedMeta?.embedTab ?? "",
          embedPath: embedMeta?.embedPath ?? (rest.split(/[?#]/)[0] || "/"),
        }
      : {}),
    userId,
    pluginId,
    get expiresAt() {
      return lease?.expiresAt ?? deadline
    },
    set expiresAt(next) {
      deadline = next
    },
    contextId,
  })
  if (lease) {
    if (lease.abort.signal.aborted) pageFrameGrants.delete(token)
    else
      lease.abort.signal.addEventListener(
        "abort",
        () => {
          pageFrameGrants.delete(token)
          for (const [ticket, entry] of pageEmbedTickets) {
            if (entry.desktop?.parent === lease) pageEmbedTickets.delete(ticket)
          }
        },
        { once: true },
      )
  }
  return {
    token,
    contextId,
    expiresAt: lease?.expiresAt ?? deadline,
    frameUrl: pageFrameUrl(token, rest),
    isolated: !surfaceMeta?.hostSurface && Boolean(pagesOrigin()),
  }
}

// A stream may only use an interactive app frame minted by this dashboard
// login for the current install. Reading the stream never renews a frame.
export function tabStreamFrameCurrent(token: string, user: string, session: string, plugin: string, revision: string) {
  const grant = pageFrameGrants.get(token)
  return !!grant && grant.expiresAt > Date.now() && (!grant.lease || grant.lease.valid()) &&
    !grant.passive && !grant.embedded && !grant.hostSurface && !grant.frameSurface &&
    grant.userId === user && grant.pluginId === plugin &&
    grant.viewer?.sessionHash === session && grant.viewer.revision === revision
}

export function touchPageFrameToken(token: string, now = Date.now()) {
  const grant = pageFrameGrants.get(token)
  if (grant?.lease) return grant.lease.valid(now) ? grant : null
  if (!grant || grant.expiresAt <= now) {
    pageFrameGrants.delete(token)
    return null
  }
  grant.expiresAt = now + PAGE_FRAME_TTL_MS
  return grant
}

// Identity of the deployed dashboard shell. Stamped on every frame-path
// response (x-open-bot-build) so a long-lived app tab can notice a newer web
// build on its existing keep-alive HEAD and reload itself once — the shell's
// JS is otherwise frozen at load and a deploy would strand it (the stale-shell
// trap that silently killed the media bridge). Content hash of index.html;
// "none" when the web UI is not built (dev).
let uiBuildHash: string | null = null

export function uiBuildId(): string {
  if (uiBuildHash) return uiBuildHash
  try {
    const index = join(webDist, "index.html")
    statSync(index)
    uiBuildHash = createHash("sha256")
      .update(readFileSync(index))
      .digest("hex")
      .slice(0, 16)
  } catch {
    uiBuildHash = "none"
  }
  return uiBuildHash
}

export function resetUiBuildId() {
  uiBuildHash = null
}

// Credentialed CORS for the frame path. The sandboxed frame is an opaque
// origin, so its fetches are cross-origin; edge SSO (Cloudflare Access) only
// passes them when the request carries the SSO cookie and the response echoes
// the origin with allow-credentials — "*" is rejected in credentialed mode.
// Reflect is safe: frame endpoints are gated by the 128-bit random frame
// token, and no other /api/* response carries CORS headers, so a page that
// knows the token gains nothing by also sending cookies.
function pageFrameCors(req: Request, response: Response) {
  return applyPageFrameCors(req, response, uiBuildId())
}

const PAGE_FRAME_UPSTREAM_HEADER_TIMEOUT_MS = 30_000

function withEmbeddedSandbox(
  req: Request,
  response: Response,
  embedded: boolean,
): Response {
  if (!embedded || req.method === "OPTIONS") return response
  const headers = new Headers(response.headers)
  // Append as an independent CSP header so an upstream Content-Security-Policy
  // header can never override or weaken the opaque-origin sandbox, and cover
  // every response type (HTML, JSON, text, SVG, redirects, errors) so an
  // embedding plugin omitting the iframe sandbox attribute cannot read
  // contentWindow.location.href or steal the frame token.
  headers.append("content-security-policy", EMBEDDED_CSP_SANDBOX)
  const nullBody =
    req.method === "HEAD" ||
    response.status < 200 ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
  return new Response(nullBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

// Capability-token frame for plugin app tabs. No session cookie: the token
// only authorizes this plugin's page server, so a framed page cannot call
// the rest of /api/*.
export async function proxyPluginPageFrame(
  req: Request,
  url: URL,
  db: Db,
  hub: PageHub,
  server: UpgradeServer,
  options: {
    navHoldMs?: number
    requestWaitMs?: number
    upstreamHeaderTimeoutMs?: number
  } = {},
): Promise<Response | undefined> {
  const parsed = parsePageFramePath(url.pathname)
  const current = parsed && pageFrameGrants.get(parsed.token)
  const isEmbedded = Boolean(
    current?.embedded || current?.lease || current?.hostSurface,
  )
  try {
    const res = await proxyPluginPageFrameInner(
      req,
      url,
      db,
      hub,
      server,
      options,
    )
    return res ? withEmbeddedSandbox(req, res, isEmbedded) : undefined
  } catch (error) {
    const res =
      error instanceof HttpError
        ? pageFrameCors(req, httpErrorResponse(error))
        : pageFrameCors(
            req,
            Response.json(
              { error: "page server error", code: "plugin_page" },
              { status: 502 },
            ),
          )
    return withEmbeddedSandbox(req, res, isEmbedded)
  }
}

async function proxyPluginPageFrameInner(
  req: Request,
  url: URL,
  db: Db,
  hub: PageHub,
  server: UpgradeServer,
  options: {
    navHoldMs?: number
    requestWaitMs?: number
    upstreamHeaderTimeoutMs?: number
  } = {},
): Promise<Response | undefined> {
  const parsed = parsePageFramePath(url.pathname)
  if (!parsed)
    return pageFrameCors(req, new Response("not found", { status: 404 }))
  if (req.method === "OPTIONS") {
    return pageFrameCors(req, new Response(null, { status: 204 }))
  }
  const grant = touchPageFrameToken(parsed.token)
  if (!grant)
    return pageFrameCors(req, new Response("unauthorized", { status: 401 }))
  if (grant.hostSurface) {
    const fetchDest = (req.headers.get("sec-fetch-dest") ?? "")
      .trim()
      .toLowerCase()
    if (
      fetchDest === "document" ||
      (isPageNavigation(req) && fetchDest && fetchDest !== "iframe")
    ) {
      return pageFrameCors(req, new Response("forbidden", { status: 403 }))
    }
  }
  if (!userAllowedForPluginPage(db, grant.userId))
    return pageFrameCors(req, new Response("forbidden", { status: 403 }))
  const row = db.installedPlugin(grant.userId, grant.pluginId)
  if (
    !row ||
    !row.enabled ||
    !(row.manifest as PluginManifest).dashboard?.pages
  ) {
    return pageFrameCors(
      req,
      new Response("plugin page not found", { status: 404 }),
    )
  }
  const lease = grant.lease
  const unauthorized = () =>
    pageFrameCors(req, new Response("unauthorized", { status: 401 }))
  let state = pageStateFor(grant.userId, grant.pluginId)
  if (!state || !(await healthy(grant.userId, grant.pluginId, state.port))) {
    if (lease && !lease.valid()) return unauthorized()
    // Never enter the wake path after a phase probe: sleep can race the probe.
    if (grant.passive || req.method === "HEAD") {
      if ((await resolveDesktopPhase(grant.userId)) !== "running")
        return pageFrameCors(req, new Response(null, { status: 503 }))
    } else await wakeDesktopForPage(db, grant.userId)
    if (lease && !lease.valid()) return unauthorized()
    try {
      // Avoid intermediate navigations while the Desktop bridge awaits
      // its one-use handshake. Classic keeps its brief warming screen.
      await ensurePluginPageServer(grant.userId, row, hub, {
        waitMs: isPageNavigation(req)
          ? (options.navHoldMs ?? (lease ? 60_000 : PAGE_NAV_HOLD_MS))
          : (options.requestWaitMs ?? PAGE_REQUEST_WAIT_MS),
      })
    } catch (error) {
      const failure = pageStartFailure(error)
      if (!failure) throw error
      return pageFrameCors(
        req,
        pageStartAnswer(
          req,
          url,
          failure,
          (row.manifest as PluginManifest).name,
        ),
      )
    }
    state = pageStateFor(grant.userId, grant.pluginId)
    if (!state) {
      return pageFrameCors(
        req,
        new Response("page server is not running", { status: 502 }),
      )
    }
  }
  touchPluginPageActivity(grant.userId, grant.pluginId)
  const base = await endpoint(grant.userId, "opencode", state.port)
  if (lease && !lease.valid()) return unauthorized()
  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    if (!canAcceptPluginPageSocket(grant.userId, grant.pluginId)) {
      return pageFrameCors(
        req,
        new Response("too many websockets", { status: 429 }),
      )
    }
    const expectedToken = state.token
    const expectedOwner = state.ownerToken
    const wsHeaders = new Headers()
    wsHeaders.set("x-open-bot-page-token", expectedToken)
    wsHeaders.set("x-open-bot-owner-token", expectedOwner)
    wsHeaders.set("x-open-bot-language", instanceLanguage(db))
    if (grant.contextId) wsHeaders.set("x-open-bot-context", grant.contextId)
    const wsThread =
      grant.embedded || grant.hostSurface
        ? ""
        : validThreadIdHeader(url.searchParams.get("obthread"))
    if (wsThread) {
      wsHeaders.set("x-open-bot-thread", wsThread)
      if (typeof db.userById === "function") {
        const owner = db.userById(grant.userId)
        if (owner) {
          applyResolvedThreadProjectHeaders(
            wsHeaders,
            resolveThreadFolderAndProject(db, owner, wsThread),
          )
        }
      }
    }
    let reg: RegisteredPluginPageSocket | null = null
    const grantValid = () => {
      if (lease && !lease.valid()) return false
      const currentGrant = pageFrameGrants.get(parsed.token)
      if (!currentGrant || currentGrant.expiresAt <= Date.now()) {
        pageFrameGrants.delete(parsed.token)
        return false
      }
      if (!userAllowedForPluginPage(db, grant.userId)) return false
      const current = pageStateFor(grant.userId, grant.pluginId)
      return Boolean(
        current &&
          current.token === expectedToken &&
          current.ownerToken === expectedOwner,
      )
    }
    let onRetire: (() => void) | undefined
    const ok = server.upgrade(req, {
      data: {
        kind: "proxy",
        target: pluginUpstreamUrl(
          base.replace(/^http/, "ws"),
          parsed.rest,
          url.search,
        ).toString(),
        upstreamHeaders: Object.fromEntries(wsHeaders.entries()),
        upstream: null,
        queue: [],
        onOpen: (close) => {
          if (lease && !lease.valid()) return false
          reg = registerPluginPageSocket(grant.userId, grant.pluginId, close, {
            surface: "dashboard",
            isAlive: grantValid,
          })
          if (lease && reg) {
            onRetire = () => close(1008, "frame retired")
            lease.abort.signal.addEventListener("abort", onRetire, {
              once: true,
            })
          }
          return reg !== null
        },
        onActivity: () => {
          if (!touchPageFrameToken(parsed.token)) return false
          if (!userAllowedForPluginPage(db, grant.userId)) return false
          const current = pageStateFor(grant.userId, grant.pluginId)
          if (
            !current ||
            current.token !== expectedToken ||
            current.ownerToken !== expectedOwner
          ) {
            return false
          }
          reg?.touch()
          touchPluginPageActivity(grant.userId, grant.pluginId)
          return true
        },
        onClose: () => {
          if (onRetire)
            lease?.abort.signal.removeEventListener("abort", onRetire)
          reg?.unregister()
          reg = null
        },
      },
    })
    return ok
      ? undefined
      : pageFrameCors(req, new Response("upgrade failed", { status: 400 }))
  }
  const dest = pluginUpstreamUrl(base, parsed.rest, url.search)
  // The shell's app-tab keep-alive probes this path with HEAD, but plugin
  // page servers route by method and commonly implement GET only — Web
  // Blueprint 404s a bare HEAD, which the shell misread as a dead frame and
  // "fixed" with a remint that reloaded the running app every 4 minutes.
  // Answer HEAD from the GET route and hand back headers only: a HEAD client
  // gets no body anyway, and skipping the rewrite avoids re-buffering an
  // 8 MB UI bundle on every keep-alive.
  const head = req.method === "HEAD"
  const upstreamHeaders = strippedHeaders(
    req.headers,
    state.token,
    instanceLanguage(db),
    state.ownerToken,
    grant.contextId,
  )
  if (!grant.embedded && !grant.hostSurface) {
    const frameThread = threadContextOf(req.headers)
    applyThreadContext(upstreamHeaders, frameThread)
    const effectiveThread =
      frameThread?.thread || validThreadIdHeader(url.searchParams.get("obthread"))
    if (effectiveThread && typeof db.userById === "function") {
      const owner = db.userById(grant.userId)
      if (owner) {
        applyResolvedThreadProjectHeaders(
          upstreamHeaders,
          resolveThreadFolderAndProject(db, owner, effectiveThread),
        )
      }
    }
  }
  const headerTimeoutMs =
    options.upstreamHeaderTimeoutMs ?? PAGE_FRAME_UPSTREAM_HEADER_TIMEOUT_MS
  const headerAbort = new AbortController()
  let timedOut = false
  const headerTimer = setTimeout(() => {
    timedOut = true
    headerAbort.abort()
  }, headerTimeoutMs)
  const signals = [headerAbort.signal]
  if (req.signal) signals.push(req.signal)
  if (lease) signals.push(lease.abort.signal)
  const signal = AbortSignal.any(signals)
  let upstream: Response
  try {
    upstream = await fetch(dest, {
      method: head ? "GET" : req.method,
      headers: upstreamHeaders,
      body: head || req.method === "GET" ? undefined : req.body,
      redirect: "manual",
      duplex: "half",
      signal,
    } as RequestInit)
  } catch {
    return pageFrameCors(
      req,
      new Response(
        timedOut ? "page server timed out" : "page server unavailable",
        { status: timedOut ? 504 : 502 },
      ),
    )
  } finally {
    clearTimeout(headerTimer)
  }
  if (lease && !lease.valid()) {
    void upstream.body?.cancel().catch(() => {})
    return unauthorized()
  }
  if (head) {
    void upstream.body?.cancel().catch(() => {})
    const headers = new Headers(upstream.headers)
    if (REDIRECT_STATUSES.has(upstream.status)) {
      const rewrittenLocation = rewritePageRedirectLocation(
        headers.get("location"),
        `/api/pages/_frame/${parsed.token}`,
      )
      if (rewrittenLocation) headers.set("location", rewrittenLocation)
    }
    headers.delete("x-frame-options")
    if (lease || grant.hostSurface) {
      headers.set("cache-control", "no-store")
      headers.set("referrer-policy", "no-referrer")
    }
    return pageFrameCors(
      req,
      new Response(null, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      }),
    )
  }
  // The proof never travels to the page server or an asset fetch. Only
  // the initial HTML iframe navigation may bootstrap the Desktop port.
  let desktopProof: string | undefined
  if (
    lease &&
    !grant.embedded &&
    isPageNavigation(req) &&
    req.headers.get("sec-fetch-dest") === "iframe" &&
    upstream.status === 200 &&
    /^text\/html(?:;|$)/i.test(upstream.headers.get("content-type") ?? "")
  ) {
    desktopProof = lease.proof
    lease.proof = undefined
    if (!desktopProof) {
      void upstream.body?.cancel().catch(() => {})
      return unauthorized()
    }
  }
  let rewritten: Response
  try {
    rewritten = await rewritePageBody(
      upstream,
      `/api/pages/_frame/${parsed.token}`,
      // Sandboxed opaque origin: keep storage-using pages alive and let edge
      // SSO cookies ride the page's fetches (see FRAME_STORAGE_SHIM). Embedded
      // and host-embedded surface frames use the storage-only variant so
      // clipboard/media/geo/MIDI shims can never post to the parent.
      grant.embedded || grant.hostSurface ? "embedded" : lease ? "desktop" : true,
      lease && !grant.embedded && !desktopProof ? "" : pluginFrameBridge({
        desktopProof,
        db: !grant.embedded && pluginDeclaresDatabase(row.manifest),
        embedded: grant.embedded,
        pluginId: grant.pluginId,
        hostSurface: grant.hostSurface,
        embedSlot: grant.embedSlot,
        frameSurface: grant.frameSurface,
        embedFrom: grant.embedFrom,
        embedTab: grant.embedTab,
        embedPath: grant.embedPath,
      }),
      url.pathname
        .slice(`/api/pages/_frame/${parsed.token}/`.length)
        .includes("/"),
    )
  } catch {
    void upstream.body?.cancel().catch(() => {})
    return pageFrameCors(
      req,
      new Response("page server error", { status: 502 }),
    )
  }
  if (lease || grant.hostSurface) {
    if (lease && !lease.valid()) {
      void rewritten.body?.cancel().catch(() => {})
      return unauthorized()
    }
    // A streamed response can still have immutable upstream headers.
    rewritten = new Response(rewritten.body, rewritten)
    rewritten.headers.set("cache-control", "no-store")
    rewritten.headers.set("referrer-policy", "no-referrer")
  }
  return pageFrameCors(req, rewritten)
}
