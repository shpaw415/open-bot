/** Import from @open-bot/plugin-kit/sdk or copy this file into a plugin UI. */
export type ChatAdapter = {
  request(chat: Record<string, unknown>): Record<string, unknown>
  response(value: unknown, chat: Record<string, unknown>): Record<string, unknown>
  stream?(
    lines: AsyncIterable<string>,
    chat: Record<string, unknown>,
  ): AsyncIterable<Record<string, unknown>>
}
export type Unsubscribe = () => void
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export type OpenBotErrorCode =
  | "unavailable"
  | "timeout"
  | "cancelled"
  | "busy"
  | "invalid_request"
  | "unconfirmed"
  | "invalid_resource"
  | "pane_refused"
  | "images_unavailable"
  | "storage_invalid"
  | "storage_quota"
  | "storage_thread"
  | "storage_unavailable"
  | "owner_only"
  | "binding_exists"
  | "vault_format_conflict"
  | "rate_limited"
  | "expired"
  | `plugin_db_${string}`
  | (string & {}) // Keep completions while allowing newer host codes.

export type OpenBotError = Error & { code: OpenBotErrorCode }

export function isOpenBotError(error: unknown): error is OpenBotError {
  return error instanceof Error && "code" in error && typeof error.code === "string"
}

export type ThreadFolderContext = {
  id: string
  name: string
}

export type ThreadProjectContext = {
  id: string
  slug: string
  name: string
  /** True when the project is inherited from the thread's folder rather than bound directly. */
  inherited: boolean
}

export type VaultRequestSpec = {
  /** Declared in manifest permissions.vaultCreate (never a shared provider slug). */
  slug: string
  /** Defaults to "append-binding" when `binding` is provided, otherwise "set". */
  mode?: "append-binding" | "set"
  /** Optional short heading shown in the owner consent dialog (<= 80 chars). */
  title?: string
  /** Optional explanation shown in the owner consent dialog (<= 240 chars). */
  reason?: string
  /** Exact destination shown prominently in the consent dialog (e.g. URL or host:port). */
  destination: string
  /** Exact permissions/scopes shown prominently in the consent dialog (1..16 items). */
  permissions: readonly string[]
  /** Label for the owner-entered password input (default "Secret"). */
  secretLabel?: string
  /** Property name inside the binding object storing the owner's secret (default "secret"). */
  secretField?: string
  /** Optional non-secret account identifier for mode "set". */
  accountId?: string
  /** Optional non-secret base URL for mode "set". */
  baseUrl?: string
  /** Structured non-secret binding template for mode "append-binding". Siblings are never overwritten. */
  binding?: {
    id: string
    label?: string
    fields?: Record<string, string | number | boolean>
  }
}

export type VaultRequestReceipt = {
  ok: true
  slug: string
  mode: "append-binding" | "set"
  bindingId?: string
  bindingCount?: number
  destination: string
  permissions: string[]
  savedAt: number
  configSync?: string
}

export type OpenBotContext = {
  plugin: { id: string | null }
  action: { id: string | null }
  thread: {
    id: string
    title: string
    persona: string | null
    /** Folder this thread is filed in, or null when unfiled. */
    folder?: ThreadFolderContext | null
    /** Active team project for this thread (direct binding or inherited from its folder), or null. */
    project?: ThreadProjectContext | null
  } | null
}

export type StorageScope = "user" | "session" | "thread" | "window"
export type LifecycleState = "running" | "suspended" | "closing"
export type LifecycleEvents = {
  suspend: () => void
  resume: () => void
  beforeClose: () => void
  contextChanged: (context: OpenBotContext) => void
}

export type WindowState = Readonly<{
  active: boolean
  split: boolean
  visible: boolean
}>

export type ThemeToken =
  | "background"
  | "surface"
  | "text"
  | "muted"
  | "border"
  | "accent"
  | "primary"

export interface OpenBotTheme {
  /** Null mode and empty tokens until the first dashboard theme arrives. */
  readonly mode: "light" | "dark" | null
  readonly tokens: Readonly<Partial<Record<ThemeToken, string>>>
  onChange(listener: (theme: OpenBotTheme) => void): Unsubscribe
}

export type FileCopy = { name: string; bytes: ArrayBuffer; mime?: string }
type Resource = { uri: string; name: string; source: string }
export type FileResource = Resource & Required<FileCopy> & { kind: "file" }
export type FolderResource = Resource & { kind: "folder"; path: string }
export type OpenBotInput = { command: string; threadId: string } & (
  | { kind: "selection" | "message"; text: string }
  | { kind: "card"; type: string; data: Record<string, unknown> }
  | { kind: "resource"; mode: "open" | "send"; resource: FileResource | FolderResource }
)

export type ThreadImage = {
  id: string
  name: string
  mime: string
  bytes: number
  createdAt: number
}

type TourResult = ReturnType<() => void> | Unsubscribe
export type TourHandler = (visit: {
  signal: AbortSignal
  step: string
  sample?: string
}) => TourResult | Promise<TourResult>

export type DbValue = null | number | string | { $int: string } | { $blob: string }
export type DbStatement = { sql: string; params?: readonly DbValue[] }
export type DbResult = { changes: number; lastInsertRowid: DbValue }
type DbRow = Record<string, unknown>

export interface OpenBotDatabase {
  readonly status: "starting" | "ready" | "offline" | "error"
  get<Row = DbRow>(sql: string, params?: readonly DbValue[]): Promise<Row | undefined>
  all<Row = DbRow>(sql: string, params?: readonly DbValue[]): Promise<Row[]>
  run(sql: string, params?: readonly DbValue[]): Promise<DbResult>
  tx(stmts: readonly DbStatement[]): Promise<{ seq: number; results: DbResult[] }>
  sync(): Promise<number>
  onChange(listener: (seq: number) => void): Unsubscribe
}

export type AgentRequestOptions = { resultType?: string }
export type AgentReceipt = { status: "sent" | "queued" }

export type OpenBotUiControl = {
  state(): Promise<Record<string, unknown>>
  read(opts?: {
    pane?: "primary" | "secondary" | "auto"
    selector?: string
    name?: string
    includeText?: boolean
  }): Promise<Record<string, unknown>>
  navigate(
    path: string,
    opts?: { pane?: "primary" | "secondary"; replaceSelf?: boolean },
  ): Promise<Record<string, unknown>>
  click(
    targetId: string,
    opts?: { pane?: "primary" | "secondary" },
  ): Promise<Record<string, unknown>>
  type(
    targetId: string,
    text: string,
    opts?: { pane?: "primary" | "secondary" },
  ): Promise<Record<string, unknown>>
  select(
    targetId: string,
    option: string,
    opts?: { pane?: "primary" | "secondary" },
  ): Promise<Record<string, unknown>>
  scroll(
    direction: "up" | "down",
    pages?: number,
    opts?: { pane?: "primary" | "secondary"; selector?: string },
  ): Promise<Record<string, unknown>>
  key(
    key: string,
    opts?: { pane?: "primary" | "secondary" },
  ): Promise<Record<string, unknown>>
  wait(opts?: {
    pane?: "primary" | "secondary"
    selector?: string
    name?: string
    route?: string
    timeoutMs?: number
  }): Promise<Record<string, unknown>>
  release(): Promise<Record<string, unknown>>
}

export interface OpenBot {
  readonly apiVersion: string
  /** Await system.info() first for capabilities advertised by the host. */
  supports(name: string): boolean
  system: {
    info(): Promise<{
      apiVersion: OpenBot["apiVersion"]
      language: string
      theme: OpenBotTheme
      capabilities: readonly string[]
    }>
  }
  readonly context: OpenBotContext
  onContext(listener: (context: OpenBotContext) => void): Unsubscribe
  onInput(listener: (input: OpenBotInput) => void): Unsubscribe
  theme: OpenBotTheme
  lifecycle: {
    readonly state: LifecycleState
    on<E extends keyof LifecycleEvents>(event: E, listener: LifecycleEvents[E]): Unsubscribe
  }
  /** Scope defaults to user. Missing keys read as null. */
  storage: {
    get<T extends JsonValue = JsonValue>(key: string, scope?: StorageScope): Promise<T | null>
    set(key: string, value: JsonValue, scope?: StorageScope): Promise<void>
    remove(key: string, scope?: StorageScope): Promise<void>
    keys(scope?: StorageScope): Promise<string[]>
  }
  window: {
    readonly state: WindowState | null
    onChange(listener: (state: WindowState) => void): Unsubscribe
    open(tab: string): Promise<true>
    focus(): Promise<true>
    maximize(): Promise<true>
    close(): Promise<true>
    save(value: JsonValue): Promise<true>
    restore<T extends JsonValue = JsonValue>(): Promise<T | null>
    status(command: string, label: string, progress?: number): Promise<true>
  }
  pane: {
    navigate(path: string): Promise<true>
    setWidth(share: number): Promise<true>
    close(): Promise<true>
  }
  resources: {
    pickFile(): Promise<FileResource>
    pickFolder(): Promise<FolderResource>
    share(file: FileCopy): Promise<true>
    drag(event: DragEvent, file: FileCopy): void
  }
  apps: {
    /** Replaces the prior handler for this intent. Only the current subscription can unregister it. */
    handle(intent: string, handler: (input: JsonValue) => JsonValue | Promise<JsonValue>): Unsubscribe
    request<T extends JsonValue = JsonValue>(request: { intent: string; input: JsonValue }): Promise<T>
  }
  /** Editable chat requests. The complete draft is limited to 8000 characters; only a submission receipt returns. */
  agent: {
    request(text: string, options?: AgentRequestOptions): Promise<AgentReceipt>
    summarize(text: string, options?: AgentRequestOptions): Promise<AgentReceipt>
    extract(text: string, fields: readonly string[], options?: AgentRequestOptions): Promise<AgentReceipt>
    classify(text: string, labels: readonly string[], options?: AgentRequestOptions): Promise<AgentReceipt>
    generate(prompt: string, options?: AgentRequestOptions): Promise<AgentReceipt>
    translate(text: string, to: string, options?: AgentRequestOptions): Promise<AgentReceipt>
  }
  images: {
    list(): Promise<ThreadImage[]>
    read(item: string): Promise<Blob>
    onChange(listener: () => void): Unsubscribe
  }
  tours: {
    offer(id: string): void
    feature(id: string): void
    register(name: string, handler: TourHandler): Unsubscribe
    simulate(name: string, handler: TourHandler): Unsubscribe
  }
  /** Owner-only native write-only vault consent dialog (#376). Returns a non-secret receipt only. */
  vault?: {
    request(spec: VaultRequestSpec): Promise<VaultRequestReceipt>
  }
  /** Dashboard UI control API (requires manifest permissions.uiControl). */
  ui?: OpenBotUiControl
  /** Only injected for plugins declaring dashboard.database. */
  db?: OpenBotDatabase
}

declare global {
  interface Window {
    readonly openbot?: OpenBot
  }
}

/** Returns the live bridge, or undefined in standalone previews and SSR. */
export function getOpenBot(): OpenBot | undefined {
  return typeof window === "undefined" ? undefined : window.openbot
}

const messageHooks = {
  "message.beforeSend": "beforeSend",
  "message.beforeQueue": "beforeQueue",
  "message.beforeDispatch": "beforeDispatch",
  "message.afterSend": "afterSend",
  "message.received": "onReceived",
  "message.stream": "onStream",
  "message.beforeRender": "beforeRender",
  "message.error": "onError",
  "thread.created": "onThreadCreated",
  "thread.idle": "onThreadIdle",
  "thread.deleted": "onThreadDeleted",
} as const

export type MessageEventName = keyof typeof messageHooks
export function isMessageEventName(value: unknown): value is MessageEventName {
  return typeof value === "string" && Object.hasOwn(messageHooks, value)
}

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
type HookResult = MessageDecision | void
export type MessageHooks = {
  [E in MessageEventName as (typeof messageHooks)[E]]?: (
    payload: MessagePayload<E>,
  ) => HookResult | Promise<HookResult>
}

/**
 * @deprecated For API 1.1.0+ plugins, prefer `definePluginServer({ messages })`
 * from `@open-bot/plugin-server` instead of bundling `createMessageHandler`.
 * Bun page server only. Mount at /openbot/messages; never expose the token to the UI.
 */
export function createMessageHandler(hooks: MessageHooks) {
  const runtime = globalThis as { Bun?: { env: Record<string, string | undefined> } }
  const token = runtime.Bun?.env.OPEN_BOT_PAGE_TOKEN
  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== "/openbot/messages")
      return new Response(null, { status: 404 })
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    if (!token || request.headers.get("x-open-bot-page-token") !== token ||
        request.headers.get("x-open-bot-middleware") !== "1")
      return new Response(null, { status: 403 })
    const body: unknown = await request.json().catch(() => null)
    if (!body || typeof body !== "object" || !("event" in body) || !isMessageEventName(body.event) ||
        !("threadId" in body) || typeof body.threadId !== "string" || !body.threadId.trim() ||
        !("text" in body) || typeof body.text !== "string" ||
        ("messageId" in body && typeof body.messageId !== "string"))
      return new Response(null, { status: 400 })
    // Each key selects the callback for precisely this event.
    const hook = hooks[messageHooks[body.event]] as ((data: MessagePayload) => HookResult | Promise<HookResult>) | undefined
    try {
      const result = await hook?.(body as MessagePayload)
      if (result === undefined) return Response.json({ action: "allow" })
      const { action, text, reason } = result
      if (!["allow", "cancel", "modify", "confirm"].includes(action) ||
          (text !== undefined && typeof text !== "string") ||
          (reason !== undefined && typeof reason !== "string"))
        return new Response(null, { status: 500 })
      return Response.json({ action, text, reason })
    } catch {
      return new Response(null, { status: 500 })
    }
  }
}
