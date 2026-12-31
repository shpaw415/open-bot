import type { ServerWebSocket } from "bun"
import {
  type AuthTier,
  classifyCaller,
  readTokenEnv,
  scrubSecrets,
  type TokenEnv,
} from "./auth"
import {
  collectVaultSecrets,
  createConfigStore,
  type PluginConfigStore,
  resolveDataDir,
} from "./config"
import {
  createSseResponse,
  HttpError,
  parseThreadHeaders,
  readBoundedJson,
  type SseOptions,
  type SseProducer,
  type ThreadContext,
} from "./context"
import { withCors } from "./cors"
import {
  createPackDbClient,
  createPluginDbClient,
  type PackDbClient,
  type PluginDbClient,
} from "./db"
import {
  createHooksRequestHandler,
  createOpenbotClient,
  type LifecycleHooks,
  type OpenBotInteractionsClient,
} from "./interactions"
import {
  createMessagesRequestHandler,
  type MessageMiddlewareHooks,
} from "./messages"
import {
  type CompiledRoute,
  compileRoute,
  matchRoutes,
  normalizeRoutePath,
  routeSignature,
} from "./router"
import type { PluginSelfTestContext } from "./testing"

export const SERVER_FRAMEWORK_VERSION = "1.1.0"
export const DEFINITION_BRAND: symbol = Symbol.for(
  "open-bot.plugin-server.definition",
)
export const ACTIVE_SLOT_SYMBOL: symbol = Symbol.for(
  "open-bot.plugin-server.active",
)
export const COMPAT_CAPTURE_SYMBOL: symbol = Symbol.for(
  "open-bot.plugin-server.compat-captured",
)

export type MentionItem = {
  name: string
  description?: string
  aliases?: string[]
  hint?: string
}

export type MentionHandler = (
  ctx: PluginRequestContext,
  req: Request,
) => MentionItem[] | Promise<MentionItem[]>

export type ActionBadgeValue = number | null | { count: number }

export type ActionBadgeHandler = (
  ctx: PluginRequestContext,
  req: Request,
) => ActionBadgeValue | Promise<ActionBadgeValue>

export type PluginWsData<Custom = unknown> = {
  path: string
  thread: ThreadContext | null
  lang: string
  isOwner: boolean
  contextId: string | null
  custom: Custom
}

export type PluginWsHub = {
  add(topic: string, ws: ServerWebSocket<PluginWsData>): void
  remove(topic: string, ws: ServerWebSocket<PluginWsData>): void
  removeAll(ws: ServerWebSocket<PluginWsData>): void
  broadcast(topic: string, payload: string | Record<string, unknown>): void
  size(topic?: string): number
}

import { type PluginServices, serviceClient } from "./services"
import { aiClient, type PluginAi } from "./ai"
import { projectsClient, type PluginProjects } from "./projects"
import { accountsClient, type PluginAccounts } from "./accounts"
export type PluginRuntime = {
  readonly pluginId: string | null
  readonly db: PluginDbClient
  readonly services: PluginServices
  readonly ai: PluginAi
  readonly accounts: PluginAccounts
  readonly packDb: PackDbClient
  readonly openbot: OpenBotInteractionsClient
  readonly config: PluginConfigStore
  readonly hub: PluginWsHub
  readonly signal: AbortSignal
  dataDir(ensureExists?: boolean): string
}

export type PluginRequestContext = PluginRuntime & {
  /** Personal project operations for owner requests with permissions.projects. */
  readonly projects: PluginProjects
  readonly req: Request
  readonly url: URL
  readonly params: Readonly<Record<string, string>>
  readonly isOwner: boolean
  readonly lang: string
  readonly contextId: string | null
  readonly thread: ThreadContext | null
  json<T = unknown>(maxBytes?: number): Promise<T>
  sse(producer: SseProducer, opts?: SseOptions): Response
}

export type RouteHandler = (
  ctx: PluginRequestContext,
  req: Request,
) => Response | Promise<Response>

export type RouteSpec =
  | RouteHandler
  | {
      auth?: AuthTier
      handler: RouteHandler
    }

export type WsRouteSpec<Custom = unknown> = {
  auth?: "owner" | "page"
  maxPayloadLength?: number
  upgrade?: (
    ctx: PluginRequestContext,
    req: Request,
  ) => Custom | Promise<Custom>
  open?: (
    ws: ServerWebSocket<PluginWsData<Custom>>,
    runtime: PluginRuntime,
  ) => void | Promise<void>
  message?: (
    ws: ServerWebSocket<PluginWsData<Custom>>,
    message: string | Buffer,
    runtime: PluginRuntime,
  ) => void | Promise<void>
  close?: (
    ws: ServerWebSocket<PluginWsData<Custom>>,
    code: number,
    reason: string,
    runtime: PluginRuntime,
  ) => void | Promise<void>
}

export type FallbackSpec = {
  auth?: "owner" | "page"
  fetch: (
    req: Request,
    ctx: PluginRequestContext,
  ) => Response | Promise<Response>
}

export type UiSpec = {
  routes?: string[]
  html: () => Promise<{ default: unknown }>
}

export type PluginServerSpec = {
  ui?: UiSpec
  routes?: Record<string, RouteSpec>
  ws?: Record<string, WsRouteSpec>
  hooks?: LifecycleHooks<PluginRuntime>
  hooksEndpoint?: string
  messages?: MessageMiddlewareHooks<PluginRuntime>
  mentions?: MentionHandler | Record<string, MentionHandler>
  actionBadges?: Record<string, ActionBadgeHandler>
  fallback?: FallbackSpec
  onStart?: (runtime: PluginRuntime) => void | Promise<void>
  onStop?: (runtime: PluginRuntime) => void | Promise<void>
  healthCheck?: (runtime: PluginRuntime) => boolean | Promise<boolean>
  selfTest?: (t: PluginSelfTestContext) => void | Promise<void>
  shutdownTimeoutMs?: number
}

export type PluginServerDefinition = Readonly<{
  readonly __openBotPluginServerDefinition: true
  spec: PluginServerSpec
  compiledRoutes: readonly CompiledRoute<RouteHandler>[]
  wsRoutes: ReadonlyMap<
    string,
    Required<Pick<WsRouteSpec, "auth" | "maxPayloadLength">> & WsRouteSpec
  >
  mentionRoutes: ReadonlyMap<string, MentionHandler>
  uiRoutes: readonly string[]
  hooksEndpoint: string | null
}>

export type PluginRuntimeEnv = {
  env?: Record<string, string | undefined>
  fetchImpl?: typeof fetch
  configPath?: string
  dataDir?: string
  signal?: AbortSignal
  pollIntervalMs?: number
}

export type ServeOptions = PluginRuntimeEnv & {
  shutdownTimeoutMs?: number
}

export type PluginHandler = {
  readonly routes: Record<string, unknown>
  fetch(
    req: Request,
    server?: Bun.Server<PluginWsData>,
  ): Promise<Response | undefined>
  readonly websocket: Bun.WebSocketHandler<PluginWsData>
  readonly ready: Promise<void>
  close(): Promise<void>
  readonly openbot: OpenBotInteractionsClient
  readonly db: PluginDbClient
  readonly services: PluginServices
  readonly ai: PluginAi
  readonly accounts: PluginAccounts
  readonly packDb: PackDbClient
  readonly config: PluginConfigStore
  readonly hub: PluginWsHub
  readonly spec: PluginServerSpec
  readonly definition: PluginServerDefinition
}

export type PluginServerHandle = {
  readonly port: number
  readonly ready: Promise<void>
  readonly handler: PluginHandler
  stop(): Promise<void>
}

const DEFAULT_WS_MAX_PAYLOAD = 16_384
const BADGE_MAX_BYTES = 1024
const HOT_STOP_TIMEOUT_MS = 500
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1200

export function isPluginServerDefinition(
  value: unknown,
): value is PluginServerDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    DEFINITION_BRAND in value &&
    (value as Record<PropertyKey, unknown>)[DEFINITION_BRAND] === true
  )
}

function createWsHub(): PluginWsHub {
  const topics = new Map<string, Set<ServerWebSocket<PluginWsData>>>()
  const sockets = new Set<ServerWebSocket<PluginWsData>>()

  return {
    add(topic, ws) {
      let set = topics.get(topic)
      if (!set) {
        set = new Set()
        topics.set(topic, set)
      }
      set.add(ws)
      sockets.add(ws)
    },
    remove(topic, ws) {
      const set = topics.get(topic)
      if (!set) return
      set.delete(ws)
      if (set.size === 0) topics.delete(topic)
      let stillPresent = false
      for (const members of topics.values()) {
        if (members.has(ws)) {
          stillPresent = true
          break
        }
      }
      if (!stillPresent) sockets.delete(ws)
    },
    removeAll(ws) {
      sockets.delete(ws)
      for (const [topic, set] of topics) {
        set.delete(ws)
        if (set.size === 0) topics.delete(topic)
      }
    },
    broadcast(topic, payload) {
      const set = topics.get(topic)
      if (!set) return
      const text =
        typeof payload === "string" ? payload : JSON.stringify(payload)
      for (const ws of [...set]) {
        try {
          ws.send(text)
        } catch {
          this.removeAll(ws)
        }
      }
    },
    size(topic) {
      if (topic !== undefined) return topics.get(topic)?.size ?? 0
      return sockets.size
    },
  }
}

export function definePluginServer(
  spec: PluginServerSpec,
): PluginServerDefinition {
  if (!spec || typeof spec !== "object") {
    throw new Error("definePluginServer requires a spec object")
  }

  const hooksEndpoint = spec.hooks
    ? normalizeRoutePath(spec.hooksEndpoint ?? "/openbot/hooks")
    : null

  const mentionRoutes = new Map<string, MentionHandler>()
  if (typeof spec.mentions === "function") {
    mentionRoutes.set("/mentions", spec.mentions)
  } else if (spec.mentions && typeof spec.mentions === "object") {
    for (const [rawPath, fn] of Object.entries(spec.mentions)) {
      const p = normalizeRoutePath(rawPath)
      if (mentionRoutes.has(p)) {
        throw new Error(`Duplicate mentions path "${p}"`)
      }
      mentionRoutes.set(p, fn)
    }
  }

  const reservedPaths = new Set<string>(["/healthz"])
  if (spec.messages) reservedPaths.add("/openbot/messages")
  if (hooksEndpoint) reservedPaths.add(hooksEndpoint)
  if (spec.actionBadges) reservedPaths.add("/api/action-badge")
  for (const p of mentionRoutes.keys()) reservedPaths.add(p)

  const compiledRoutes: CompiledRoute<RouteHandler>[] = []
  const seenSignatures = new Set<string>()
  for (const [key, entry] of Object.entries(spec.routes ?? {})) {
    const auth: AuthTier =
      typeof entry === "function" ? "owner" : (entry.auth ?? "owner")
    const handler: RouteHandler =
      typeof entry === "function" ? entry : entry.handler
    if (auth !== "owner" && auth !== "page" && auth !== "none") {
      throw new Error(`Invalid auth tier "${String(auth)}" on route "${key}"`)
    }
    const compiled = compileRoute(key, auth, handler)
    if (reservedPaths.has(compiled.pattern)) {
      throw new Error(
        `Route "${key}" conflicts with reserved open-bot path "${compiled.pattern}"`,
      )
    }
    const sig = routeSignature(compiled.method, compiled.segments)
    if (seenSignatures.has(sig)) {
      throw new Error(`Duplicate route "${key}"`)
    }
    seenSignatures.add(sig)
    compiledRoutes.push(compiled)
  }

  const wsRoutes = new Map<
    string,
    Required<Pick<WsRouteSpec, "auth" | "maxPayloadLength">> & WsRouteSpec
  >()
  for (const [rawPath, wsSpec] of Object.entries(spec.ws ?? {})) {
    const p = normalizeRoutePath(rawPath)
    if (reservedPaths.has(p)) {
      throw new Error(`WebSocket path "${p}" conflicts with reserved path`)
    }
    const auth = wsSpec.auth ?? "owner"
    if (auth !== "owner" && auth !== "page") {
      throw new Error(`Invalid WebSocket auth tier "${String(auth)}" on "${p}"`)
    }
    const maxPayloadLength = wsSpec.maxPayloadLength ?? DEFAULT_WS_MAX_PAYLOAD
    if (!Number.isSafeInteger(maxPayloadLength) || maxPayloadLength <= 0) {
      throw new Error(`Invalid maxPayloadLength on WebSocket "${p}"`)
    }
    if (wsRoutes.has(p)) {
      throw new Error(`Duplicate WebSocket path "${p}"`)
    }
    wsRoutes.set(p, { ...wsSpec, auth, maxPayloadLength })
  }

  const uiRoutes: string[] = []
  if (spec.ui) {
    const rawList = spec.ui.routes?.length ? spec.ui.routes : ["/"]
    const seenUi = new Set<string>()
    for (const raw of rawList) {
      const p = normalizeRoutePath(raw)
      if (reservedPaths.has(p)) {
        throw new Error(`UI route "${p}" conflicts with reserved path`)
      }
      if (seenUi.has(p)) {
        throw new Error(`Duplicate UI route "${p}"`)
      }
      const uiSegments = p === "/" ? [] : p.slice(1).split("/")
      for (const method of ["GET", "HEAD", "ALL"] as const) {
        if (seenSignatures.has(routeSignature(method, uiSegments))) {
          throw new Error(`UI route "${p}" conflicts with declared route`)
        }
      }
      if (wsRoutes.has(p)) {
        throw new Error(`UI route "${p}" conflicts with WebSocket route`)
      }
      seenUi.add(p)
      uiRoutes.push(p)
    }
  }

  if (spec.fallback) {
    const fbAuth = spec.fallback.auth ?? "owner"
    if (fbAuth !== "owner" && fbAuth !== "page") {
      throw new Error(`Invalid fallback auth tier "${String(fbAuth)}"`)
    }
  }

  const definition: PluginServerDefinition = {
    __openBotPluginServerDefinition: true,
    spec,
    compiledRoutes,
    wsRoutes,
    mentionRoutes,
    uiRoutes,
    hooksEndpoint,
  }
  Object.defineProperty(definition, DEFINITION_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return Object.freeze(definition)
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid OPEN_BOT_PAGE_PORT "${raw}"`)
  }
  return n
}

function parseBadgeResponse(raw: ActionBadgeValue): Response {
  if (raw === null) return new Response(null, { status: 204 })
  const count = typeof raw === "number" ? raw : raw?.count
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new HttpError(
      500,
      "actionBadge must return null or a non-negative safe integer",
      "invalid_badge",
    )
  }
  const body = JSON.stringify({ count })
  if (Buffer.byteLength(body) > BADGE_MAX_BYTES) {
    throw new HttpError(500, "actionBadge payload too large", "invalid_badge")
  }
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

export async function createPluginHandler(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  runtimeEnv: PluginRuntimeEnv = {},
): Promise<PluginHandler> {
  const definition = isPluginServerDefinition(specOrDef)
    ? specOrDef
    : definePluginServer(specOrDef)
  const { spec } = definition
  const env = runtimeEnv.env ?? process.env
  const tokens: TokenEnv = readTokenEnv(env)
  const pluginId = env.OPEN_BOT_PLUGIN_ID?.trim() || null

  const ac = new AbortController()
  const onExternalAbort = () => ac.abort(runtimeEnv.signal?.reason)
  if (runtimeEnv.signal) {
    if (runtimeEnv.signal.aborted) ac.abort(runtimeEnv.signal.reason)
    else
      runtimeEnv.signal.addEventListener("abort", onExternalAbort, {
        once: true,
      })
  }

  const configOpts = {
    env,
    configPath: runtimeEnv.configPath,
    dataDir: runtimeEnv.dataDir,
  }
  const config = createConfigStore(configOpts)
  const db = createPluginDbClient({
    controlUrl: env.OPEN_BOT_CONTROL_URL,
    pageToken: tokens.pageToken,
    fetchImpl: runtimeEnv.fetchImpl,
    shutdownSignal: ac.signal,
  })
  const packDb = createPackDbClient({
    controlUrl: env.OPEN_BOT_CONTROL_URL,
    pageToken: tokens.pageToken,
    fetchImpl: runtimeEnv.fetchImpl,
    shutdownSignal: ac.signal,
  })
  const openbot = createOpenbotClient({
    controlUrl: env.OPEN_BOT_CONTROL_URL,
    pluginId: pluginId ?? undefined,
    pageToken: tokens.pageToken,
    fetchImpl: runtimeEnv.fetchImpl,
    shutdownSignal: ac.signal,
    pollIntervalMs: runtimeEnv.pollIntervalMs,
  })
  const hub = createWsHub()

  const services = serviceClient(
    env.OPEN_BOT_CONTROL_URL,
    tokens.pageToken,
    ac.signal,
    runtimeEnv.fetchImpl,
  )
  const ai=aiClient(env.OPEN_BOT_CONTROL_URL,tokens.pageToken,ac.signal,runtimeEnv.fetchImpl)
  const accounts = accountsClient(
    env.OPEN_BOT_CONTROL_URL,
    tokens.pageToken,
    ac.signal,
    runtimeEnv.fetchImpl,
  )
  const runtime: PluginRuntime = {
    pluginId,
    db,
    ai,
    accounts,
    services,
    packDb,
    openbot,
    config,
    hub,
    signal: ac.signal,
    dataDir: (ensureExists = false) => resolveDataDir(configOpts, ensureExists),
  }

  const logError = (context: string, error: unknown) => {
    const raw = error instanceof Error ? error.message : String(error)
    const secrets = [
      tokens.pageToken,
      tokens.ownerToken,
      ...collectVaultSecrets(configOpts),
    ]
    console.error(`[plugin-server] ${context}: ${scrubSecrets(raw, secrets)}`)
  }

  // Build static Bun routes for UI serving.
  const bunRoutes: Record<string, unknown> = {}
  if (spec.ui && definition.uiRoutes.length > 0) {
    const frozenPath = env.OPEN_BOT_PAGE_UI?.trim()
    if (frozenPath) {
      const uiEntry = {
        GET: (req: Request) =>
          withCors(
            new Response(Bun.file(frozenPath), {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
            req,
          ),
        HEAD: (req: Request) =>
          withCors(
            new Response(null, {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
            req,
          ),
      }
      for (const p of definition.uiRoutes) {
        bunRoutes[p] = uiEntry
      }
    } else {
      const loaded = await spec.ui.html()
      const bundle = loaded.default
      for (const p of definition.uiRoutes) {
        bunRoutes[p] = bundle
      }
    }
  }

  // Start async onStart without blocking createPluginHandler return.
  let started = !spec.onStart
  let startFailed = false
  const ready: Promise<void> = spec.onStart
    ? Promise.resolve()
        .then(() => spec.onStart?.(runtime))
        .then(
          () => {
            started = true
          },
          (error) => {
            startFailed = true
            logError("onStart failed", error)
            throw error
          },
        )
    : Promise.resolve()
  // Prevent unhandled rejection warnings if callers don't await ready immediately.
  ready.catch(() => {})

  const hooksHandler =
    spec.hooks && definition.hooksEndpoint
      ? createHooksRequestHandler(
          spec.hooks,
          tokens,
          pluginId ?? undefined,
          () => runtime,
        )
      : null

  const messagesHandler = spec.messages
    ? createMessagesRequestHandler(spec.messages, tokens, () => runtime)
    : null

  const activeSockets = new Set<ServerWebSocket<PluginWsData>>()

  function buildContext(
    req: Request,
    url: URL,
    params: Record<string, string>,
    isOwner: boolean,
    server?: Bun.Server<PluginWsData>,
  ): PluginRequestContext {
    const reqSignal = AbortSignal.any([req.signal, ac.signal])
    const lang = req.headers.get("x-open-bot-language")?.trim() || "en"
    const contextId = req.headers.get("x-open-bot-context")?.trim() || null
    const thread = parseThreadHeaders(req.headers)
    return {
      ...runtime,
      services: serviceClient(
        env.OPEN_BOT_CONTROL_URL,
        isOwner ? tokens.pageToken : "",
        reqSignal,
        runtimeEnv.fetchImpl,
      ),
      ai:aiClient(env.OPEN_BOT_CONTROL_URL,isOwner?tokens.pageToken:"",reqSignal,runtimeEnv.fetchImpl),
      projects: projectsClient(
        env.OPEN_BOT_CONTROL_URL,
        isOwner ? tokens.pageToken : "",
        reqSignal,
        runtimeEnv.fetchImpl,
      ),
      accounts: accountsClient(
        env.OPEN_BOT_CONTROL_URL,
        isOwner ? tokens.pageToken : "",
        reqSignal,
        runtimeEnv.fetchImpl,
      ),
      req,
      url,
      params,
      isOwner,
      lang,
      contextId,
      thread,
      signal: reqSignal,
      json: <T = unknown>(maxBytes?: number) =>
        readBoundedJson<T>(req, maxBytes),
      sse: (producer, opts) => {
        server?.timeout?.(req, 0)
        return createSseResponse(producer, reqSignal, opts)
      },
    }
  }

  function authorizeTier(
    caller: ReturnType<typeof classifyCaller>,
    tier: AuthTier,
  ): { ok: true; isOwner: boolean } | { ok: false; status: 401 | 403 } {
    if (caller === "invalid") {
      return { ok: false, status: 401 }
    }
    if (tier === "none") {
      return { ok: true, isOwner: caller === "owner" }
    }
    if (caller === "none") {
      return { ok: false, status: 401 }
    }
    if (tier === "owner" && caller !== "owner") {
      return { ok: false, status: 403 }
    }
    return { ok: true, isOwner: caller === "owner" }
  }

  async function dispatch(
    req: Request,
    server?: Bun.Server<PluginWsData>,
  ): Promise<Response | undefined> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204 })
    }

    const url = new URL(req.url)
    const pathname =
      url.pathname.length > 1 && url.pathname.endsWith("/")
        ? url.pathname.slice(0, -1)
        : url.pathname

    // 1. Readiness probe (/healthz)
    if (pathname === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        })
      }
      if (!started || startFailed) {
        return new Response("starting", { status: 503 })
      }
      if (spec.healthCheck) {
        const healthy = await spec.healthCheck(runtime)
        if (!healthy) return new Response("unhealthy", { status: 503 })
      }
      return new Response(req.method === "HEAD" ? null : "ok", { status: 200 })
    }

    // 2. Internal control-plane endpoints (/openbot/messages & hooksEndpoint)
    if (messagesHandler && pathname === "/openbot/messages") {
      return await messagesHandler(req)
    }
    if (hooksHandler && pathname === definition.hooksEndpoint) {
      return await hooksHandler(req)
    }

    // 3. Classify caller identity ONCE before routing/method checks
    const caller = classifyCaller(req, tokens)

    // 4. WebSocket upgrades (may share path with an HTTP route, e.g. /api/live)
    const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket"
    if (isUpgrade) {
      const wsRoute = definition.wsRoutes.get(pathname)
      if (!wsRoute) {
        if (caller === "invalid" || caller === "none") {
          return new Response("unauthorized", { status: 401 })
        }
        if (caller !== "owner") {
          return new Response("forbidden", { status: 403 })
        }
        return new Response("not found", { status: 404 })
      }
      const gate = authorizeTier(caller, wsRoute.auth)
      if (!gate.ok) {
        return new Response(
          gate.status === 401 ? "unauthorized" : "forbidden",
          { status: gate.status },
        )
      }
      if (!server) {
        return new Response("websocket server unavailable", { status: 501 })
      }
      const ctx = buildContext(req, url, {}, gate.isOwner)
      const custom = wsRoute.upgrade
        ? await wsRoute.upgrade(ctx, req)
        : undefined
      const data: PluginWsData = {
        path: pathname,
        thread: ctx.thread,
        lang: ctx.lang,
        isOwner: ctx.isOwner,
        contextId: ctx.contextId,
        custom,
      }
      const upgraded = server.upgrade(req, { data })
      if (upgraded) return undefined
      return new Response("upgrade failed", { status: 400 })
    }

    // 5. Built-in mentions routes (owner-only)
    const mentionHandler = definition.mentionRoutes.get(pathname)
    if (mentionHandler) {
      const gate = authorizeTier(caller, "owner")
      if (!gate.ok) {
        return new Response(
          gate.status === 401 ? "unauthorized" : "forbidden",
          { status: gate.status },
        )
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        })
      }
      const ctx = buildContext(req, url, {}, true)
      const items = await mentionHandler(ctx, req)
      return Response.json({ items })
    }

    // 6. Built-in action-badge route (owner-only)
    if (spec.actionBadges && pathname === "/api/action-badge") {
      const gate = authorizeTier(caller, "owner")
      if (!gate.ok) {
        return new Response(
          gate.status === 401 ? "unauthorized" : "forbidden",
          { status: gate.status },
        )
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        })
      }
      const action = url.searchParams.get("action") ?? ""
      const badgeHandler = Object.hasOwn(spec.actionBadges, action)
        ? spec.actionBadges[action]
        : undefined
      if (!badgeHandler) return new Response(null, { status: 204 })
      const ctx = buildContext(req, url, {}, true)
      const result = await badgeHandler(ctx, req)
      return parseBadgeResponse(result)
    }

    // 7. Declared HTTP routes (auth-before-routing for 401/403 vs 404/405)
    const matched = matchRoutes(definition.compiledRoutes, req.method, pathname)
    if (matched.kind === "bad_encoding") {
      if (caller === "invalid" || caller === "none") {
        return new Response("unauthorized", { status: 401 })
      }
      return Response.json(
        { error: "malformed path encoding" },
        { status: 400 },
      )
    }

    if (matched.kind === "matched") {
      const { route, params } = matched.match
      const gate = authorizeTier(caller, route.auth)
      if (!gate.ok) {
        return new Response(
          gate.status === 401 ? "unauthorized" : "forbidden",
          { status: gate.status },
        )
      }
      const ctx = buildContext(req, url, params, gate.isOwner, server)
      return await route.handler(ctx, req)
    }

    if (matched.kind === "method_not_allowed") {
      // Do not reveal method existence to unauthorized callers.
      if (caller === "invalid" || caller === "none") {
        return new Response("unauthorized", { status: 401 })
      }
      if (
        caller === "page" &&
        !matched.matchingRoutes.some(
          (r) => r.auth === "page" || r.auth === "none",
        )
      ) {
        return new Response("forbidden", { status: 403 })
      }
      return new Response("method not allowed", {
        status: 405,
        headers: { Allow: matched.allowed.join(", ") },
      })
    }

    // 8. Fallback handler or auth-before-404
    if (spec.fallback) {
      const gate = authorizeTier(caller, spec.fallback.auth ?? "owner")
      if (!gate.ok) {
        return new Response(
          gate.status === 401 ? "unauthorized" : "forbidden",
          { status: gate.status },
        )
      }
      const ctx = buildContext(req, url, {}, gate.isOwner, server)
      return await spec.fallback.fetch(req, ctx)
    }

    if (caller === "invalid" || caller === "none") {
      return new Response("unauthorized", { status: 401 })
    }
    if (caller !== "owner") {
      return new Response("forbidden", { status: 403 })
    }
    return new Response("not found", { status: 404 })
  }

  async function fetchHandler(
    req: Request,
    server?: Bun.Server<PluginWsData>,
  ): Promise<Response | undefined> {
    try {
      const res = await dispatch(req, server)
      const mediaType = res?.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase()
      if (mediaType === "text/event-stream") {
        server?.timeout?.(req, 0)
      }
      return res ? withCors(res, req) : undefined
    } catch (error) {
      if (error instanceof HttpError) {
        return withCors(
          Response.json(
            { error: error.message, code: error.code },
            { status: error.status },
          ),
          req,
        )
      }
      let pathname = req.url
      try {
        pathname = new URL(req.url).pathname
      } catch {
        // Malformed URL — keep raw req.url string for diagnostics.
      }
      logError(`unhandled error on ${req.method} ${pathname}`, error)
      return withCors(
        Response.json({ error: "internal error" }, { status: 500 }),
        req,
      )
    }
  }

  let globalWsMaxPayload = DEFAULT_WS_MAX_PAYLOAD
  for (const wsRoute of definition.wsRoutes.values()) {
    if (wsRoute.maxPayloadLength > globalWsMaxPayload) {
      globalWsMaxPayload = wsRoute.maxPayloadLength
    }
  }

  const websocket: Bun.WebSocketHandler<PluginWsData> = {
    maxPayloadLength: globalWsMaxPayload,
    open(ws) {
      activeSockets.add(ws)
      const wsRoute = definition.wsRoutes.get(ws.data.path)
      if (!wsRoute?.open) return
      Promise.resolve()
        .then(() => wsRoute.open?.(ws, runtime))
        .catch((error) => {
          logError(`ws open error on ${ws.data.path}`, error)
          try {
            ws.close(1011, "internal error")
          } catch {
            // Ignore already-closed sockets.
          }
        })
    },
    message(ws, message) {
      const wsRoute = definition.wsRoutes.get(ws.data.path)
      if (!wsRoute) {
        ws.close(1008, "unknown endpoint")
        return
      }
      const byteLength =
        typeof message === "string"
          ? Buffer.byteLength(message)
          : message.byteLength
      if (byteLength > wsRoute.maxPayloadLength) {
        ws.close(1009, "message too large")
        return
      }
      if (!wsRoute.message) return
      Promise.resolve()
        .then(() => wsRoute.message?.(ws, message, runtime))
        .catch((error) => {
          logError(`ws message error on ${ws.data.path}`, error)
          try {
            ws.close(1011, "internal error")
          } catch {
            // Ignore already-closed sockets.
          }
        })
    },
    close(ws, code, reason) {
      activeSockets.delete(ws)
      hub.removeAll(ws)
      const wsRoute = definition.wsRoutes.get(ws.data.path)
      if (!wsRoute?.close) return
      Promise.resolve()
        .then(() => wsRoute.close?.(ws, code, reason, runtime))
        .catch((error) => {
          logError(`ws close error on ${ws.data.path}`, error)
        })
    },
  }

  let closed = false
  async function close(): Promise<void> {
    if (closed) return
    closed = true
    runtimeEnv.signal?.removeEventListener("abort", onExternalAbort)
    if (!ac.signal.aborted) ac.abort(new Error("server shutting down"))
    for (const ws of [...activeSockets]) {
      try {
        ws.close(1001, "server shutting down")
      } catch {
        // Ignore already-closed sockets.
      }
    }
    activeSockets.clear()
    if (spec.onStop) {
      try {
        await spec.onStop(runtime)
      } catch (error) {
        logError("onStop error", error)
      }
    }
  }

  return {
    routes: bunRoutes,
    fetch: fetchHandler,
    websocket,
    ready,
    close,
    openbot,
    db,
    ai,
    accounts,
    services,
    packDb,
    config,
    hub,
    spec,
    definition,
  }
}

type ActiveSlot = {
  id: symbol
  server: Bun.Server<PluginWsData>
  handler: PluginHandler
  shutdownTimeoutMs: number
  signalsBound: boolean
}

function getGlobalStore(): Record<symbol, unknown> {
  return globalThis as unknown as Record<symbol, unknown>
}

async function boundedRun(promise: Promise<void>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export async function servePlugin(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  options: ServeOptions = {},
): Promise<PluginServerHandle> {
  if ("hostname" in options && (options as Record<string, unknown>).hostname) {
    throw new Error(
      "Setting hostname is forbidden in servePlugin: open-bot page servers must bind all interfaces",
    )
  }

  const definition = isPluginServerDefinition(specOrDef)
    ? specOrDef
    : definePluginServer(specOrDef)

  // Synchronous compat-capture check BEFORE first await so both awaited and
  // unawaited top-level servePlugin(...) calls capture cleanly with zero
  // side effects (no port bind, no ui.html() load, no onStart()).
  const env = options.env ?? process.env
  if (env.OPEN_BOT_PLUGIN_COMPAT_MODE === "1") {
    getGlobalStore()[COMPAT_CAPTURE_SYMBOL] = definition
    const noopHandler = {
      routes: {},
      fetch: async () => new Response(null, { status: 204 }),
      websocket: { message() {} },
      ready: Promise.resolve(),
      close: async () => {},
      spec: definition.spec,
      definition,
    } as unknown as PluginHandler
    return {
      port: 0,
      ready: Promise.resolve(),
      handler: noopHandler,
      stop: async () => {},
    }
  }

  const port = parsePort(env.OPEN_BOT_PAGE_PORT, 4740)
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ??
    definition.spec.shutdownTimeoutMs ??
    DEFAULT_SHUTDOWN_TIMEOUT_MS

  const store = getGlobalStore()
  const reloadChainSymbol = Symbol.for("open-bot.plugin-server.reload-chain")
  const prevChain =
    (store[reloadChainSymbol] as Promise<void> | undefined) ?? Promise.resolve()

  let releaseChain: () => void = () => {}
  const nextChain = new Promise<void>((resolve) => {
    releaseChain = resolve
  })
  store[reloadChainSymbol] = prevChain.catch(() => {}).then(() => nextChain)
  await prevChain.catch(() => {})

  try {
    const prior = store[ACTIVE_SLOT_SYMBOL] as ActiveSlot | undefined
    const slotId = Symbol("plugin-server-slot")

    // Supersede the prior slot BEFORE closing it so an abort-induced rejection
    // from prior's onStart never terminates the replacement, and finish prior's
    // bounded onStop before starting the new handler's onStart.
    if (prior) {
      store[ACTIVE_SLOT_SYMBOL] = { ...prior, id: slotId }
      await boundedRun(prior.handler.close(), HOT_STOP_TIMEOUT_MS)
    }

    const handler = await createPluginHandler(definition, options)

    let server: Bun.Server<PluginWsData>
    try {
      if (prior) {
        prior.server.reload({
          routes: handler.routes as never,
          fetch: handler.fetch,
          websocket: handler.websocket,
        })
        server = prior.server
      } else {
        server = Bun.serve<PluginWsData>({
          port,
          development: false,
          routes: handler.routes as never,
          fetch: handler.fetch,
          websocket: handler.websocket,
        })
      }
    } catch (error) {
      await boundedRun(handler.close(), shutdownTimeoutMs)
      if (
        !prior &&
        (store[ACTIVE_SLOT_SYMBOL] as ActiveSlot | undefined)?.id === slotId
      ) {
        delete store[ACTIVE_SLOT_SYMBOL]
      }
      throw error
    }

    const signalsBoundSymbol = Symbol.for("open-bot.plugin-server.signals-bound")
    const slot: ActiveSlot = {
      id: slotId,
      server,
      handler,
      shutdownTimeoutMs,
      signalsBound: true,
    }
    store[ACTIVE_SLOT_SYMBOL] = slot

    // If onStart rejects while this slot is still the active slot, stop and exit
    // nonzero immediately so plugin-pages.ts detects failure rapidly. Re-check
    // slot ownership after close() in case a hot-reload superseded us mid-close.
    handler.ready.catch(async () => {
      if ((store[ACTIVE_SLOT_SYMBOL] as ActiveSlot | undefined)?.id !== slotId) {
        return
      }
      await boundedRun(handler.close(), shutdownTimeoutMs)
      if ((store[ACTIVE_SLOT_SYMBOL] as ActiveSlot | undefined)?.id !== slotId) {
        return
      }
      server.stop(true)
      delete store[ACTIVE_SLOT_SYMBOL]
      process.exit(1)
    })

    if (!store[signalsBoundSymbol]) {
      store[signalsBoundSymbol] = true
      let stopping = false
      const onSignal = () => {
        if (stopping) return
        stopping = true
        const current = store[ACTIVE_SLOT_SYMBOL] as ActiveSlot | undefined
        if (!current) {
          process.exit(0)
          return
        }
        void boundedRun(
          current.handler.close(),
          current.shutdownTimeoutMs,
        ).finally(() => {
          current.server.stop(true)
          delete store[ACTIVE_SLOT_SYMBOL]
          process.exit(0)
        })
      }
      process.on("SIGTERM", onSignal)
      process.on("SIGINT", onSignal)
    }

    const resolvedPort = server.port ?? port

    return {
      port: resolvedPort,
      ready: handler.ready,
      handler,
      async stop() {
        await boundedRun(handler.close(), shutdownTimeoutMs)
        // Only stop the shared Bun.Server and clear the active slot if this
        // handle is still the active slot (never kill a newer hot-reload).
        if ((store[ACTIVE_SLOT_SYMBOL] as ActiveSlot | undefined)?.id === slotId) {
          server.stop(true)
          delete store[ACTIVE_SLOT_SYMBOL]
        }
      },
    }
  } finally {
    releaseChain()
  }
}
