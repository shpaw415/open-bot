// Self-contained declaration for @open-bot/plugin-server (verified by src/types-parity.test.ts).
// Must contain zero relative ("./") and zero "@open-bot/plugin-kit" imports.
import type { ServerWebSocket } from "bun"

export type ServiceRecord = Record<string, string | number | boolean>
export interface PluginServices {
  call(binding: string, method: string, input: ServiceRecord): Promise<ServiceRecord>
}

export type AiModelInfo = {
  id: string
  execution: "inference" | "sandbox" | "desktop"
  kind: string
  capabilities: Record<string, boolean>
  limits: { context?: number; output?: number; dimension?: number }
}
export type AiSelection = { kind?: string; requires?: string[]; execution?: AiModelInfo["execution"] }
export type AiRequest = { model: string; [key: string]: unknown }
export interface PluginAi {
  models(): Promise<AiModelInfo[]>
  select(filter: AiSelection): Promise<AiModelInfo>
  chat(input: AiRequest): Promise<{choices: {message: {content: string | null; tool_calls?: unknown}}[]}>
  responses(input: AiRequest): Promise<{output: unknown[]}>
  embed(input: AiRequest): Promise<{data: {embedding:number[] | string}[]}>
  media(kind: "image" | "video" | "model3d", input: AiRequest): Promise<{data: {b64_json:string}[]}>
  usage(): Promise<{model:string;calls:number;tokens:number}[]>
}

export type DbValue = null | boolean | number | bigint | string | Uint8Array

export type PluginHookEvent =
  | "session.idle"
  | "thread.created"
  | "user.login"
  | "user.logout"
  | "user.online"
  | "user.offline"
  | "desktop.start"
  | "desktop.stop"
  | "plugin.enable"
  | "plugin.disable"
  | "plugin.configChanged"

export type MessageEventName =
  | "message.beforeSend"
  | "message.beforeQueue"
  | "message.beforeDispatch"
  | "message.afterSend"
  | "message.received"
  | "message.stream"
  | "message.beforeRender"
  | "message.error"
  | "thread.created"
  | "thread.idle"
  | "thread.deleted"

export type MessagePayload<E extends MessageEventName = MessageEventName> = {
  event: E
  threadId: string
  text: string
  messageId?: string
}

export type MessageDecision = {
  action: "allow" | "cancel" | "modify" | "confirm"
  text?: string
  reason?: string
}

export type AuthTier = "owner" | "page" | "none"
export type TokenEnv = { pageToken: string; ownerToken: string }
export type CallerIdentity = "owner" | "page" | "none" | "invalid"

export declare const PAGE_TOKEN_HEADER: "x-open-bot-page-token"
export declare const OWNER_TOKEN_HEADER: "x-open-bot-owner-token"
export declare const MIDDLEWARE_HEADER: "x-open-bot-middleware"

export declare function isConfiguredToken(raw: string | undefined): raw is string
export declare function safeTokenEqual(left: string, right: string): boolean
export declare function readTokenEnv(env: Record<string, string | undefined>): TokenEnv
export declare function classifyCaller(req: Request, tokens: TokenEnv): CallerIdentity
export declare function hasHookAuth(req: Request, tokens: TokenEnv): boolean
export declare function hasMiddlewareAuth(req: Request, tokens: TokenEnv): boolean
export declare function scrubSecrets(text: string, secrets: readonly string[]): string

export declare const BLOCKED_CORS_HEADERS: Set<string>
export declare function allowHeadersFor(raw: string | null): string
export declare function withCors(res: Response, req?: Request): Response

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "ALL"

export type CompiledRoute<H> = {
  key: string
  method: HttpMethod
  pattern: string
  auth: AuthTier
  handler: H
  segments: readonly string[]
  isStatic: boolean
}

export type RouteMatch<H> = {
  route: CompiledRoute<H>
  params: Record<string, string>
}

export declare function normalizeRoutePath(raw: string): string
export declare function parseRouteKey(key: string): { method: HttpMethod; pattern: string }
export declare function compileRoute<H>(key: string, auth: AuthTier, handler: H): CompiledRoute<H>
export declare function matchPathSegments(
  routeSegments: readonly string[],
  pathname: string,
): { ok: true; params: Record<string, string> } | { ok: false; badEncoding?: true }
export declare function routeSignature(method: HttpMethod, segments: readonly string[]): string
export declare function matchRoutes<H>(
  routes: readonly CompiledRoute<H>[],
  method: string,
  pathname: string,
):
  | { kind: "matched"; match: RouteMatch<H> }
  | { kind: "method_not_allowed"; allowed: HttpMethod[]; matchingRoutes: CompiledRoute<H>[] }
  | { kind: "bad_encoding" }
  | { kind: "not_found" }

export type PluginVaultEntry = {
  apiKey?: string
  secret?: string
  accountId?: string
  baseUrl?: string
  [key: string]: unknown
}

export type PluginConfigDocument<
  Settings extends Record<string, unknown> = Record<string, unknown>,
  Vault extends Record<string, PluginVaultEntry | undefined> = Record<
    string,
    PluginVaultEntry | undefined
  >,
> = {
  settings: Settings
  language: string
  vault: Vault
}

export interface PluginConfigStore {
  read<
    Settings extends Record<string, unknown> = Record<string, unknown>,
    Vault extends Record<string, PluginVaultEntry | undefined> = Record<
      string,
      PluginVaultEntry | undefined
    >,
  >(): PluginConfigDocument<Settings, Vault>
  vault<T extends PluginVaultEntry = PluginVaultEntry>(slug: string): T | undefined
}

export type ConfigStoreOptions = {
  env: Record<string, string | undefined>
  configPath?: string
  dataDir?: string
}

export declare function resolveConfigPath(opts: ConfigStoreOptions): string
export declare function resolveDataDir(opts: ConfigStoreOptions, ensureExists?: boolean): string
export declare function createConfigStore(opts: ConfigStoreOptions): PluginConfigStore
export declare function collectVaultSecrets(opts: ConfigStoreOptions): string[]

export declare class HttpError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, message: string, code?: string)
}

export type ThreadFolderContext = { id: string; name: string }
export type ThreadProjectContext = {
  id: string
  slug: string
  name: string
  inherited: boolean
}
export type ThreadContext = {
  id: string
  title: string
  persona: string | null
  folder: ThreadFolderContext | null
  project: ThreadProjectContext | null
}

export declare function parseThreadHeaders(headers: Headers): ThreadContext | null
export declare function readBoundedText(req: Request, maxBytes: number): Promise<string>
export declare function readBoundedJson<T = unknown>(req: Request, maxBytes?: number): Promise<T>

export type SseWriter = {
  send(data: unknown, event?: string, id?: string): void
  comment(text: string): void
  close(): void
  readonly signal: AbortSignal
}
export type SseOptions = { heartbeatMs?: number }
export type SseCleanup = (() => void) | undefined
export type SseProducer = (
  writer: SseWriter,
) => SseCleanup | void | Promise<SseCleanup | void>
export declare function createSseResponse(
  producer: SseProducer,
  parentSignal: AbortSignal,
  opts?: SseOptions,
): Response

export type PluginDbParam = DbValue | boolean | undefined
export type PluginDbStatement = { sql: string; params?: readonly PluginDbParam[] }
export type PluginDbQueryResult = {
  columns: string[]
  rows: DbValue[][]
  truncated?: boolean
}
export type PluginDbRunResult = {
  seq: number
  changes: number
  lastInsertRowid: DbValue
  tables?: string[]
}
export type PluginDbTxResult = {
  seq: number
  results: { changes: number; lastInsertRowid: DbValue }[]
  tables?: string[]
}
export type PluginDbWriteOptions = {
  source?: string
  opId?: string
}
export type PluginDbChangeEvent = {
  seq: number
  tables: string[]
  actor?: string
  source?: string
  at?: number
  catchUp?: boolean
}
export type PackDbChangeEvent = PluginDbChangeEvent & {
  packId: string
  dbId: string
}
export type PluginDbWatchOptions = {
  tables?: readonly string[]
  since?: number
  excludeSource?: string
  reconnectMs?: number
  onError?: (error: unknown) => void
  onRevoked?: () => void
}
export type PluginDbUnsubscribe = () => void
export type PackDatabaseInfo = {
  packId: string
  packName: string
  dbId: string
  name: string
  description: string
  scope: "pack" | "group" | "organization"
  groupId?: string
  plugins?: string[]
  tables: string[]
}
export type PackDbPullEntry = {
  seq: number
  opId: string
  actor: string
  changes: unknown[]
}
export type PackDbPullResult = {
  entries: PackDbPullEntry[]
  cursor: number
  more: boolean
}

export declare class PluginDbError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, code?: string, status?: number)
}

export interface PluginDbClient {
  query(
    sql: string,
    params?: readonly PluginDbParam[],
    opts?: { limit?: number },
  ): Promise<PluginDbQueryResult>
  all<Row extends Record<string, unknown> = Record<string, DbValue>>(
    sql: string,
    params?: readonly PluginDbParam[],
    opts?: { limit?: number },
  ): Promise<Row[]>
  get<Row extends Record<string, unknown> = Record<string, DbValue>>(
    sql: string,
    params?: readonly PluginDbParam[],
  ): Promise<Row | undefined>
  run(
    sql: string,
    params?: readonly PluginDbParam[],
    opts?: PluginDbWriteOptions,
  ): Promise<PluginDbRunResult>
  tx(
    stmts: readonly PluginDbStatement[],
    opts?: PluginDbWriteOptions,
  ): Promise<PluginDbTxResult>
  onChange(
    listener: (event: PluginDbChangeEvent) => void,
    opts?: PluginDbWatchOptions,
  ): PluginDbUnsubscribe
}

export interface PackDbClient {
  list(): Promise<PackDatabaseInfo[]>
  query(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
    opts?: { limit?: number },
  ): Promise<PluginDbQueryResult>
  all<Row extends Record<string, unknown> = Record<string, DbValue>>(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
    opts?: { limit?: number },
  ): Promise<Row[]>
  get<Row extends Record<string, unknown> = Record<string, DbValue>>(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
  ): Promise<Row | undefined>
  run(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
    opts?: PluginDbWriteOptions,
  ): Promise<PluginDbRunResult>
  tx(
    packId: string,
    dbId: string,
    stmts: readonly PluginDbStatement[],
    opts?: PluginDbWriteOptions,
  ): Promise<PluginDbTxResult>
  pull(
    packId: string,
    dbId: string,
    opts?: { since?: number; limit?: number },
  ): Promise<PackDbPullResult>
  onChange(
    packId: string,
    dbId: string,
    listener: (event: PackDbChangeEvent) => void,
    opts?: PluginDbWatchOptions,
  ): PluginDbUnsubscribe
}

export type PluginDbClientOptions = {
  controlUrl?: string
  pageToken: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  shutdownSignal?: AbortSignal
}

export declare function createPluginDbClient(opts: PluginDbClientOptions): PluginDbClient
export declare function createPackDbClient(opts: PluginDbClientOptions): PackDbClient

export type UserPresence = { online: boolean; connections: number; graceMs: number }
export type ModalOpenOptions = {
  data?: unknown
  deferred?: boolean
  timeout?: number
  signal?: AbortSignal
}
export type ModalResult = {
  status: "pending" | "submitted" | "dismissed" | "expired"
  data?: unknown
}
export type FabPatch = {
  badge?: number | string | null
  label?: string
  tooltip?: string
  color?: string
  icon?: string
  progress?: number | null
  active?: boolean
  pulse?: boolean
  visible?: boolean
  disabled?: boolean
  loading?: boolean
  reset?: boolean
}

export interface OpenBotInteractionsClient {
  modal: {
    request(id: string, options?: Omit<ModalOpenOptions, "signal">): Promise<{ requestId: string }>
    result(requestId: string): Promise<ModalResult>
    open(id: string, options?: ModalOpenOptions): Promise<ModalResult>
  }
  fab: {
    update(id: string, patch: FabPatch): Promise<{ ok: true }>
    hide(id: string): Promise<{ ok: true }>
    show(id: string): Promise<{ ok: true }>
    reset(id: string): Promise<{ ok: true }>
  }
  user: {
    presence(): Promise<UserPresence>
  }
}

export type LifecycleHookPayload = {
  event: PluginHookEvent
  at: number
  pluginId: string
  presence: UserPresence
  sessionId?: string
  folder?: ThreadFolderContext | null
  project?: ThreadProjectContext | null
}
export type LifecycleHookHandler<R> = (
  payload: LifecycleHookPayload,
  runtime: R,
) => unknown | Promise<unknown>
export type LifecycleHooks<R> = Partial<Record<PluginHookEvent, LifecycleHookHandler<R>>>

export type OpenBotClientOptions = {
  controlUrl?: string
  pluginId?: string
  pageToken: string
  fetchImpl?: typeof fetch
  shutdownSignal?: AbortSignal
  pollIntervalMs?: number
}

export declare function createOpenbotClient(opts: OpenBotClientOptions): OpenBotInteractionsClient
export declare function createHooksRequestHandler<R>(
  hooks: LifecycleHooks<R>,
  tokens: TokenEnv,
  pluginId: string | undefined,
  getRuntime: () => R,
): (req: Request) => Promise<Response>

export type MessageMiddlewareHooks<R> = {
  beforeSend?: (payload: MessagePayload<"message.beforeSend">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  beforeQueue?: (payload: MessagePayload<"message.beforeQueue">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  beforeDispatch?: (payload: MessagePayload<"message.beforeDispatch">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  afterSend?: (payload: MessagePayload<"message.afterSend">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  onReceived?: (payload: MessagePayload<"message.received">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  onStream?: (payload: MessagePayload<"message.stream">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  beforeRender?: (payload: MessagePayload<"message.beforeRender">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  onError?: (payload: MessagePayload<"message.error">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  onThreadCreated?: (payload: MessagePayload<"thread.created">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  onThreadIdle?: (payload: MessagePayload<"thread.idle">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
  onThreadDeleted?: (payload: MessagePayload<"thread.deleted">, runtime: R) => MessageDecision | void | Promise<MessageDecision | void>
}

export declare function createMessagesRequestHandler<R>(
  hooks: MessageMiddlewareHooks<R>,
  tokens: TokenEnv,
  getRuntime: () => R,
): (req: Request) => Promise<Response>

export declare const SERVER_FRAMEWORK_VERSION: "1.1.0"
export declare const DEFINITION_BRAND: symbol
export declare const ACTIVE_SLOT_SYMBOL: symbol
export declare const COMPAT_CAPTURE_SYMBOL: symbol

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

export type PluginProject = { id: string; name: string }

export interface PluginProjects {
  list(): Promise<{ projects: PluginProject[] }>
  create(input: { name: string }): Promise<{ project: PluginProject }>
  edit(id: string, input: { name: string }): Promise<{ project: PluginProject }>
}

export type PluginProviderAccount = {
  accountId: string
  label: string
  provider: "openai" | "codex" | "claude-code" | "antigravity"
  active: boolean
  weeklyRemainingPct: number | null
  shortWindowRemainingPct: number | null
  resetAt: number | null
  weeklyResetAt: number | null
  shortWindowResetAt: number | null
  status:
    | "ok"
    | "warning"
    | "critical"
    | "exhausted"
    | "reauth_required"
    | "rate_limited"
    | "error"
    | "unknown"
  observedAt: number | null
  stale: boolean
}

export interface PluginAccounts {
  list(options?: {
    provider?: "openai" | "codex" | "claude-code" | "antigravity"
  }): Promise<{ accounts: PluginProviderAccount[] }>
}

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
  | { auth?: AuthTier; handler: RouteHandler }

export type WsRouteSpec<Custom = unknown> = {
  auth?: "owner" | "page"
  maxPayloadLength?: number
  upgrade?: (ctx: PluginRequestContext, req: Request) => Custom | Promise<Custom>
  open?: (ws: ServerWebSocket<PluginWsData<Custom>>, runtime: PluginRuntime) => void | Promise<void>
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
  fetch: (req: Request, ctx: PluginRequestContext) => Response | Promise<Response>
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
  wsRoutes: ReadonlyMap<string, Required<Pick<WsRouteSpec, "auth" | "maxPayloadLength">> & WsRouteSpec>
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

export type ServeOptions = PluginRuntimeEnv & { shutdownTimeoutMs?: number }

export type PluginHandler = {
  readonly routes: Record<string, unknown>
  fetch(req: Request, server?: Bun.Server<PluginWsData>): Promise<Response | undefined>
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

export declare function isPluginServerDefinition(value: unknown): value is PluginServerDefinition
export declare function definePluginServer(spec: PluginServerSpec): PluginServerDefinition
export declare function createPluginHandler(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  runtimeEnv?: PluginRuntimeEnv,
): Promise<PluginHandler>
export declare function servePlugin(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  options?: ServeOptions,
): Promise<PluginServerHandle>

export type HarnessAuthMode = "none" | "page" | "owner" | "hook" | "middleware"
export type HarnessFetchOptions = {
  method?: string
  auth?: HarnessAuthMode
  headers?: Record<string, string>
  body?: unknown
  thread?: ThreadContext
  lang?: string
  contextId?: string
}
export type MockDbHandler = (
  route: "query" | "exec",
  body: Record<string, unknown>,
) => unknown | Promise<unknown>
export type MockInteractionsHandler = (
  body: Record<string, unknown>,
) => unknown | Promise<unknown>
export type CompatCheckResult = { name: string; ok: boolean; error?: string }

export interface PluginSelfTestContext {
  readonly pluginId: string
  readonly pageToken: string
  readonly ownerToken: string
  readonly handler: PluginHandler
  fetch(path: string, opts?: HarnessFetchOptions): Promise<Response>
  seedConfig(doc: Partial<PluginConfigDocument>): void
  mockDb(handler: MockDbHandler): void
  mockInteractions(handler: MockInteractionsHandler): void
  assert(condition: unknown, message?: string): void
  assertEqual<T>(actual: T, expected: T, message?: string): void
  check(name: string, fn: () => void | Promise<void>): Promise<void>
}

export type PluginTestHarness = PluginSelfTestContext & {
  readonly checks: readonly CompatCheckResult[]
  readonly tempDir: string
  readonly configPath: string
  readonly dataDir: string
  close(): Promise<void>
}

export type HarnessOptions = {
  pluginId?: string
  env?: Record<string, string | undefined>
  config?: Partial<PluginConfigDocument>
  db?: MockDbHandler
  interactions?: MockInteractionsHandler
  pollIntervalMs?: number
}

export declare function createPluginTestHarness(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  opts?: HarnessOptions,
): Promise<PluginTestHarness>

export type PluginVerificationReport = {
  ok: boolean
  frameworkVersion: string
  checks: CompatCheckResult[]
  durationMs: number
}

export declare function verifyPluginServer(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  opts?: HarnessOptions & { runSelfTest?: boolean },
): Promise<PluginVerificationReport>
