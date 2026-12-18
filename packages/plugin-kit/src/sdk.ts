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
  | "apps_unavailable"
  | "apps_invalid" // apps.request intent validation failure
  | "apps_busy"
  | "apps_cancelled" // apps.request intent cancelled by user
  | "apps_timeout" // apps.request intent timed out
  | "file_not_found" // filepath:<abs-path> intent does not exist on desktop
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

/**
 * Explicit desktop file reference passed inside cross-plugin `apps.request`
 * inputs, `apps.open` / `apps.embed` / `apps.render` `params`, or `extension`
 * queries so the API distinguishes real file paths from plain strings and
 * verifies the file exists before forwarding (otherwise rejecting with
 * `code: "file_not_found"`, message `"the file does not exists"`).
 */
export type FilepathRef = `filepath:/${string}`

export type AppLaunchParams = Record<string, JsonValue>

export type AppDescriptor = {
  /** Owning plugin id (e.g. "pdf-viewer"). */
  pluginId: string
  /** Display name of the owning plugin. */
  pluginName: string
  /** App tab id declared under dashboard.tabs[] (e.g. "viewer"). */
  tabId: string
  /** Canonical app identifier "<pluginId>:<tabId>". */
  app: string
  /** Display title of the app tab. */
  title: string
  /** Optional icon (emoji or material icon name). */
  icon?: string
  /** Optional plugin description. */
  description?: string
  /** Default plugin-server-relative path for this app tab. */
  path: string
  /** Normalized lowercase compatibility tokens (file extensions like ".pdf", formats like "url"/"url:https"/"base64"/"json", or MIME types like "image/*"). */
  extensions: readonly string[]
  /** True when this app is the user's preferred opener for the queried extension. */
  preferred?: boolean
}

export type AppListFilter = {
  /** Filter to apps declaring compatibility with this extension, format, MIME type, URL, data URI prefix (max 2048 chars — pass "base64" or "data:<mime>;base64," rather than a full payload), or file path. */
  extension?: string
  /** Alias for `extension` when filtering by non-file format/protocol (e.g. "url", "base64", "jwt", "image/png"). */
  format?: string
  /** Filter to apps belonging to a specific plugin id. */
  pluginId?: string
}

export type AppTarget = {
  /** Canonical "<pluginId>:<tabId>" (same as AppDescriptor.app). */
  app?: string
  /** Target plugin id (optionally paired with `tab`, or defaults to the plugin's first matching app tab). */
  pluginId?: string
  /** Target app tab id (within `pluginId`, or within the calling plugin when `pluginId` is omitted). */
  tab?: string
  /** Optional plugin-server-relative route override (e.g. "/viewer"). */
  path?: string
  /** Launch arguments passed to the target app (e.g. { file: "/home/agent/doc.pdf", page: 2 }). Plain JSON object, max 4 KiB serialized. */
  params?: AppLaunchParams
}

export type AppOpenOptions = AppTarget & {
  /** Open beside the current view in a split pane ("split", default) or replace the current pane ("current"). */
  target?: "split" | "current"
  /** Optional split pane width share (0.25–0.75) when target is "split". */
  width?: number
  /** Optional file extension, path, URL, MIME type, or format token to open via a host "Open with…" chooser when no specific app/pluginId is given. */
  extension?: string
  /** Alias for `extension` (e.g. "url", "base64", "json"). */
  format?: string
}

export type AppOpenResult = {
  /** "opened" when a pane was opened/navigated; "already_open" when delivered live to an already-open split pane without reloading. */
  status: "opened" | "already_open"
  app: string
  pluginId: string
  tabId: string
  title: string
  path: string
  params: Readonly<AppLaunchParams> | null
}

export type AppOpenEvent = {
  /** Plugin id of the caller that sent the launch/file arguments, or null if sent by the shell. */
  from: string | null
  tabId: string
  path: string
  params: Readonly<AppLaunchParams> | null
  /** True when delivered live to an already-open app without refreshing. */
  live: boolean
}

export type AppEmbedOptions = AppTarget & {
  /** Optional file extension, path, URL, MIME type, or format token: if `app`/`pluginId` is omitted, resolves the user's preferred (or first) compatible app. */
  extension?: string
  /** Alias for `extension` (e.g. "url", "base64", "image/*"). */
  format?: string
  /** Set true to always mint an embedded iframe even when the target app is already open in the split screen. */
  forceEmbed?: boolean
}

export type EmbeddedAppFrame =
  | {
      /** Newly minted embedded iframe ready to mount. */
      status: "embedded"
      /** Single-use bootstrap URL to set as an iframe's `src`. Only loads inside an `<iframe>` (`Sec-Fetch-Dest: iframe`). */
      url: string
      /** Recommended iframe `sandbox` attribute ("allow-scripts allow-forms allow-popups"). */
      sandbox: string
      /** Recommended iframe `referrerPolicy` attribute ("no-referrer"). */
      referrerPolicy: "no-referrer"
      /** Canonical app identifier "<pluginId>:<tabId>". */
      app: string
      pluginId: string
      tabId: string
      title: string
      path: string
      params: Readonly<AppLaunchParams> | null
      /** Timestamp (ms) when the one-time bootstrap URL expires if not yet loaded into an iframe. */
      expiresAt: number
    }
  | {
      /** Target app is already open in the split screen; params were delivered live to it via `apps.onOpen` without reloading, so no iframe needs to be rendered. */
      status: "already_open"
      url: null
      sandbox: string
      referrerPolicy: "no-referrer"
      app: string
      pluginId: string
      tabId: string
      title: string
      path: string
      params: Readonly<AppLaunchParams> | null
      expiresAt: null
    }

export type EmbeddedAppUpdate = Omit<Partial<AppEmbedOptions>, "params"> & {
  /** New launch params, or null to clear existing params. */
  params?: AppLaunchParams | null
}

export type EmbeddedAppHandle = {
  /** "embedded" when mounted into an iframe; "already_open" when delivered live to an existing split pane without creating an iframe. */
  readonly status: "embedded" | "already_open"
  /** The rendered iframe element, or null when `status === "already_open"`. */
  readonly iframe: HTMLIFrameElement | null
  readonly app: string
  readonly pluginId: string
  readonly tabId: string
  readonly title: string
  readonly path: string
  readonly params: Readonly<AppLaunchParams> | null
  /** Update the target app's params (delivered live without reloading when app/path unchanged, or re-resolved/reloaded otherwise). Pass `params: null` to clear params. */
  update(next: EmbeddedAppUpdate): Promise<void>
  /** Reload the embedded iframe (or re-deliver if already open in split screen). */
  reload(): Promise<void>
  /** Tear down listeners and remove the iframe (if created by render()). */
  destroy(): void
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
  /** Launch arguments passed when opening or embedding this app (e.g. { file: "/path/to/doc.pdf" }). */
  params?: Readonly<AppLaunchParams> | null
  /** True when this app is rendered embedded inside another plugin's iframe. */
  embedded?: boolean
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
    open(tab: string, options?: { path?: string; params?: AppLaunchParams }): Promise<true>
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
    /**
     * Send a cross-plugin intent to a live handler. Any string prefixed with
     * `filepath:<absolute-filepath>` is verified on the desktop before
     * forwarding (otherwise rejects with `code: "file_not_found"`, message
     * `"the file does not exists"`).
     */
    request<T extends JsonValue = JsonValue>(request: { intent: string; input: JsonValue }): Promise<T>
    /** List enabled installed apps, optionally filtered by file extension or pluginId. */
    list(filter?: AppListFilter): Promise<AppDescriptor[]>
    /** Open an app (split pane or current pane) with optional path and JSON arguments/params, or deliver live if already open in split screen. Chooser dismissal rejects with `code: "cancelled"` (`code: "apps_busy"` if another chooser is open). */
    open(options: AppOpenOptions): Promise<AppOpenResult>
    /** Mint a one-time embeddable iframe descriptor for an app with optional path and params, or return status "already_open" after live delivery if already open in split screen. */
    embed(options: AppEmbedOptions): Promise<EmbeddedAppFrame>
    /** Render an app into a container element or existing <iframe> with params, or return status "already_open" (iframe: null) after live delivery if already open in split screen. */
    render(target: HTMLElement, options: AppEmbedOptions): Promise<EmbeddedAppHandle>
    /** Subscribe to live open/file-handoff events delivered to this app without reloading it. */
    onOpen(listener: (event: AppOpenEvent) => void): Unsubscribe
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
