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
  | "apps_failed" // Receiver failed privately
  | "apps_invalid" // apps.request / apps.handle / apps.listIntents validation failure
  | "apps_invalid_payload" // strict canonical intent payload or receipt validation failure
  | "apps_unsupported_format" // live handler(s) exist for intent, but none match offered/return format(s)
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
 * Explicit desktop file reference used in `file/ref` and `file/refs`
 * payloads, `apps.open` / `apps.embed` / `apps.render` `params`, or `extension`
 * queries so the API distinguishes real file paths from plain strings and
 * verifies the file exists before forwarding (otherwise rejecting with
 * `code: "file_not_found"`, message `"the file does not exists"`).
 */
export type FilepathRef = `filepath:/${string}`

/** Closed canonical cross-plugin intent verbs. */
export type IntentKind =
  | "data.open"
  | "data.import"
  | "data.edit"
  | "data.convert"
  | "data.pick"

/** Closed canonical cross-plugin data formats. */
export type IntentFormat =
  | "text/plain"
  | "text/markdown"
  | "text/html"
  | "text/csv"
  | "text/code"
  | "data/table"
  | "data/json"
  | "link/url"
  | "media/data-url"
  | "file/ref"
  | "file/refs"

/** Canonical formats that support optional `mimeTypes` filtering. */
export type IntentMimeFormat = "media/data-url" | "file/ref" | "file/refs"

/** Non-MIME canonical formats (cannot declare `mimeTypes`). */
export type IntentNonMimeFormat = Exclude<IntentFormat, IntentMimeFormat>

/** Single desktop file reference inside `file/ref` or `file/refs`. */
export type IntentFileRefItem = {
  path: FilepathRef
  mime?: string
  filename?: string
}

/** Exact closed-key payload data shape per canonical format (host-enforced). */
export type IntentDataMap = {
  "text/plain": { text: string; title?: string }
  "text/markdown": { markdown: string; title?: string }
  "text/html": { html: string; title?: string }
  "text/csv": {
    csv: string
    delimiter?: "," | ";" | "\t"
    hasHeader?: boolean
    title?: string
  }
  "text/code": { code: string; language?: string; filename?: string }
  "data/table": {
    columns: readonly string[]
    rows: readonly (readonly (string | number | boolean | null)[])[]
    title?: string
  }
  "data/json": { value: JsonValue; title?: string }
  "link/url": { url: string; title?: string; description?: string }
  "media/data-url": {
    dataUrl: string
    mime: string
    filename?: string
    alt?: string
  }
  "file/ref": IntentFileRefItem
  "file/refs": { files: readonly IntentFileRefItem[] }
}

/** Strict canonical intent payload envelope. */
export type IntentPayload<F extends IntentFormat = IntentFormat> = {
  [K in F]: { format: K; data: IntentDataMap[K] }
}[F]

/** Normalized format capability returned by discovery (`apps.listIntents`) and `ctx.returns`. */
export type IntentFormatSpec =
  | { format: IntentNonMimeFormat; mimeTypes?: undefined }
  | { format: IntentMimeFormat; mimeTypes?: readonly string[] }

/** Shorthand or structured format declaration used in `accepts`, `produces`, and `returns`. */
export type IntentFormatChoice =
  | IntentFormat
  | { readonly format: IntentNonMimeFormat }
  | { readonly format: IntentMimeFormat; readonly mimeTypes?: readonly string[] }

/** Extract the literal `IntentFormat` union from a list of `IntentFormatChoice` items. */
export type IntentFormatOfChoice<C extends IntentFormatChoice> =
  C extends IntentFormat
    ? C
    : C extends { readonly format: infer F extends IntentFormat }
      ? F
      : never

/** Strict closed-key receipt returned by `data.open` and `data.import` handlers. */
export type IntentReceipt = {
  ok: true
  count?: number
  summary?: string
}

/** Handler registration options per canonical intent. */
export type IntentHandlerSpec =
  | { description?: string; accepts: readonly IntentFormatChoice[] }
  | {
      description?: string
      accepts: readonly IntentFormatChoice[]
      produces?: readonly IntentFormatChoice[]
    }
  | { description?: string; produces: readonly IntentFormatChoice[] }

export type IntentSpecFor<
  K extends IntentKind,
  A extends readonly IntentFormatChoice[],
  P extends readonly IntentFormatChoice[],
> = K extends "data.pick"
  ? { description?: string; produces: P }
  : K extends "data.open" | "data.import"
    ? { description?: string; accepts: A }
    : K extends "data.convert"
      ? { description?: string; accepts: A; produces: P }
      : { description?: string; accepts: A; produces?: P }

export type IntentHandlerFor<
  K extends IntentKind,
  A extends readonly IntentFormatChoice[],
  P extends readonly IntentFormatChoice[],
> = K extends "data.pick"
  ? (
      input: { prompt?: string },
      context: IntentReturnContext,
    ) =>
      | IntentPayload<IntentFormatOfChoice<P[number]>>
      | Promise<IntentPayload<IntentFormatOfChoice<P[number]>>>
  : K extends "data.open" | "data.import"
    ? (
        payload: IntentPayload<IntentFormatOfChoice<A[number]>>,
        context: IntentContext,
      ) => IntentReceipt | Promise<IntentReceipt>
    : (
        payload: IntentPayload<IntentFormatOfChoice<A[number]>>,
        context: IntentReturnContext,
      ) =>
        | IntentPayload<IntentFormatOfChoice<P[number]>>
        | Promise<IntentPayload<IntentFormatOfChoice<P[number]>>>

/** Metadata passed as the 2nd argument to `data.open` and `data.import` handlers. */
export type IntentContext = {
  readonly intent: IntentKind
  /** Canonical app id "<pluginId>:<tabId>" of the calling plugin. */
  readonly from: string
  /** Plugin id of the calling plugin. */
  readonly fromPluginId: string
}

/** Metadata passed as the 2nd argument to `data.edit`, `data.convert`, and `data.pick` handlers. */
export type IntentReturnContext = IntentContext & {
  /** Negotiated return formats acceptable to the caller (in caller preference order). */
  readonly returns: readonly IntentFormatSpec[]
}

/** Filter for discovering live split-view intent handlers (`apps.listIntents`). */
export type IntentListFilter = {
  intent?: IntentKind
  accepts?: IntentFormat | { format: IntentMimeFormat; mime?: string }
  produces?: IntentFormat | { format: IntentMimeFormat; mime?: string }
  pluginId?: string
  app?: string
}

/** Live split-view intent handler descriptor returned by `apps.listIntents`. */
export type IntentDescriptor = {
  intent: IntentKind
  /** Canonical app identifier "<pluginId>:<tabId>" of the live receiver. */
  app: string
  pluginId: string
  tabId: string
  title: string
  description?: string
  /** Accepted input formats in receiver preference order (`[]` for `data.pick`). */
  accepts: readonly IntentFormatSpec[]
  /** Produced output formats in receiver preference order (`[]` for `data.open`/`data.import`). */
  produces: readonly IntentFormatSpec[]
}

export type IntentOpenOrImportRequest = {
  intent: "data.open" | "data.import"
  target?: string
} & ({ payload: IntentPayload; offers?: undefined } | { offers: readonly IntentPayload[]; payload?: undefined })

export type IntentEditRequestWithReturns<
  R extends readonly IntentFormatChoice[] = readonly IntentFormatChoice[],
> = {
  intent: "data.edit"
  returns: R
  target?: string
} & ({ payload: IntentPayload; offers?: undefined } | { offers: readonly IntentPayload[]; payload?: undefined })

export type IntentEditRequestDefault = {
  intent: "data.edit"
  returns?: undefined
  target?: string
} & ({ payload: IntentPayload; offers?: undefined } | { offers: readonly IntentPayload[]; payload?: undefined })

export type IntentConvertRequest<
  R extends readonly IntentFormatChoice[] = readonly IntentFormatChoice[],
> = {
  intent: "data.convert"
  returns: R
  target?: string
} & ({ payload: IntentPayload; offers?: undefined } | { offers: readonly IntentPayload[]; payload?: undefined })

export type IntentPickRequest<
  R extends readonly IntentFormatChoice[] = readonly IntentFormatChoice[],
> = {
  intent: "data.pick"
  prompt?: string
  returns: R
  target?: string
}

export type IntentRequest =
  | IntentOpenOrImportRequest
  | IntentEditRequestWithReturns
  | IntentEditRequestDefault
  | IntentConvertRequest
  | IntentPickRequest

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
  /** Open beside the current view in a split pane ("split", default), replace the current pane ("current"), or open in the host dashboard modal ("modal", API 1.9.0+). */
  target?: "split" | "current" | "modal"
  /** Optional split pane width share (0.25–0.75) when target is "split". */
  width?: number
  /** Optional modal size preset when target is "modal" (API 1.9.0+). Fullscreen is user-toggle only. */
  modalSize?: "compact" | "medium" | "large"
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
  /** Host surface hosting this frame (API 1.9.0+). Omitted for default full-tab frames. */
  surface?: "modal" | "embed" | "floating"
  /** Host embed slot when `surface === "embed"` (API 1.9.0+). */
  embedSlot?: "home" | "chat" | "chat-inline" | "dock" | "modal-embed"
}

/**
 * Attributes accepted by the `<open-bot-dashboard>` target embed tag and
 * the `PluginDashboard` React component in composable modals.
 */
export type OpenBotDashboardTagProps = {
  plugin: string
  tab: string
  path?: string
  height?: "compact" | "medium" | "tall" | number
  id?: string
}

export type StorageScope = "user" | "session" | "thread" | "window"
export type LifecycleState = "running" | "suspended" | "closing"
export type LifecycleEvents = {
  suspend: () => void
  resume: () => void
  beforeClose: () => void
  contextChanged: (context: OpenBotContext) => void
}

export type SnapPlacement = "left" | "right" | "nw" | "ne" | "sw" | "se"
export type WindowState = Readonly<{
  active: boolean
  split: boolean
  visible: boolean
  mode?: "desktop" | "classic"
  minimized?: boolean
  placement?: "free" | "maximized" | SnapPlacement
}>

export type ThemeToken =
  | "background"
  | "surface"
  | "text"
  | "muted"
  | "border"
  | "accent"
  | "primary"
  | "nav"
  | "elevated"
  | "message"
  | "secondary"
  | "on-primary"
  | "focus"
  | "success"
  | "warning"
  | "danger"

export interface OpenBotTheme {
  /** Embedded frames may get a mode hint before any colors arrive. */
  readonly mode: "light" | "dark" | null
  /** Empty until the first snapshot. Older hosts supply the seven base keys. */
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
export type DbWriteOptions = { source?: string }
export type DbChangeDetail = { seq: number; tables: string[]; source?: string }
export type DbChangeFilter = {
  tables?: readonly string[]
  excludeSource?: string
}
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
export type PackDbChangeDetail = DbChangeDetail & {
  packId: string
  dbId: string
  actor?: string
  at?: number
}
type DbRow = Record<string, unknown>

export interface OpenBotDatabase {
  readonly status: "starting" | "ready" | "offline" | "error"
  get<Row = DbRow>(sql: string, params?: readonly DbValue[]): Promise<Row | undefined>
  all<Row = DbRow>(sql: string, params?: readonly DbValue[]): Promise<Row[]>
  run(sql: string, params?: readonly DbValue[], opts?: DbWriteOptions): Promise<DbResult>
  tx(stmts: readonly DbStatement[], opts?: DbWriteOptions): Promise<{ seq: number; results: DbResult[] }>
  sync(): Promise<number>
  onChange(listener: (seq: number, detail: DbChangeDetail) => void): Unsubscribe
  onChange(filter: DbChangeFilter, listener: (seq: number, detail: DbChangeDetail) => void): Unsubscribe
}

export interface OpenBotPackDatabase {
  list(): Promise<PackDatabaseInfo[]>
  get<Row = DbRow>(packId: string, dbId: string, sql: string, params?: readonly DbValue[]): Promise<Row | undefined>
  all<Row = DbRow>(packId: string, dbId: string, sql: string, params?: readonly DbValue[]): Promise<Row[]>
  run(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly DbValue[],
    opts?: DbWriteOptions,
  ): Promise<DbResult & { seq: number; tables: string[] }>
  tx(
    packId: string,
    dbId: string,
    stmts: readonly DbStatement[],
    opts?: DbWriteOptions,
  ): Promise<{ seq: number; results: DbResult[]; tables: string[] }>
  onChange(
    packId: string,
    dbId: string,
    listener: (detail: PackDbChangeDetail) => void,
  ): Unsubscribe
  onChange(
    packId: string,
    dbId: string,
    filter: DbChangeFilter,
    listener: (detail: PackDbChangeDetail) => void,
  ): Unsubscribe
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

export interface VoiceSession {
  stop(): void
  mute(): void
  unmute(): void
  interrupt(): void
  on(event: "transcript", fn: (data: { text: string }) => void): Unsubscribe
  on(
    event:
      | "listening"
      | "speaking"
      | "thinking"
      | "interrupted"
      | "audioLevel"
      | "error"
      | "ended",
    fn: (data: unknown) => void,
  ): Unsubscribe
}

/** Sanitized AI subscription account quota metadata (never exposes tokens or email). */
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

export type AccountSwitchReceipt = {
  status:
    | "completed"
    | "pending_drain"
    | "queued_for_boot"
    | "denied"
    | "busy"
    | "unavailable"
  provider: "openai" | "codex" | "claude-code" | "antigravity"
  accountId: string
}

/** Receipts contain no thread, message, draft or provider data. */
export type DashboardReceipt = { status: "accepted" | "completed"; handle?: string }
export type NavigationRequest = { target?: "beside" | "current" } & (
  | { destination: "home" | "apps" | "help" | "voice" | "language"; pick?: never }
  | { destination: "chat" | "projects" | "media" | "automations"; pick?: true }
)

/** The Chrome target may be omitted to join the one authorized stream for this app and conversation. */
export type DesktopShareOptions = {
  source: "tab"
  tabId?: string
  audio?: boolean
  autoReconnect?: boolean
}

export interface OpenBot {
  /** Managed desktop only. Check supports("desktop.share") after system.info(). */
  desktop: { share(options: DesktopShareOptions): Promise<MediaStream> }
  /** Host-controlled multi-account quota reads and user-confirmed switches (API 1.8.0). */
  accounts?: {
    list(options?: {
      provider?: "openai" | "codex" | "claude-code" | "antigravity"
    }): Promise<{ accounts: PluginProviderAccount[] }>
    requestSwitch(options: {
      provider: "openai" | "codex" | "claude-code" | "antigravity"
      accountId: string
    }): Promise<AccountSwitchReceipt>
  }
  /** Host-reviewed requests. Await system.info() and check supports() for each method. */
  navigation?: { open(options: NavigationRequest): Promise<DashboardReceipt> }
  chat?: {
    stt: {
      start(): Promise<DashboardReceipt>
      stop(handle: string): Promise<DashboardReceipt>
      cancel(handle: string): Promise<DashboardReceipt>
    }
    tts: {
      speak(options: {target: "latestReply" | "pick"}): Promise<DashboardReceipt>
      stop(handle: string): Promise<DashboardReceipt>
      setAutoRead(enabled: boolean): Promise<DashboardReceipt>
    }
    composer: { insert(options: {text: string}): Promise<DashboardReceipt> }
  }
  fab?: {
    update(id: string, patch: FabPatch): Promise<unknown>
    hide(id: string): Promise<unknown>
    show(id: string): Promise<unknown>
    reset(id: string): Promise<unknown>
  }
  floating?: {
    expand(): Promise<unknown>
    collapse(): Promise<unknown>
    hide(): Promise<unknown>
    resize(width: number, height: number): Promise<unknown>
    onExpand(fn: () => void): Unsubscribe
    onCollapse(fn: () => void): Unsubscribe
    onVisibilityChange(fn: (visible: boolean) => void): Unsubscribe
  }
  modal?: {
    open(spec: {
      id: string
      data?: unknown
      deferred?: boolean
      timeout?: number
    }): Promise<unknown>
    getData(): Promise<unknown>
    submit(data: unknown): Promise<unknown>
    close(): Promise<unknown>
  }
  voice?: {
    availability(): Promise<{
      available: boolean
      maxDurationSeconds: number
      billing: string
      creditsPerMinute?: number
    }>
    start(options: {
      personality: string
      language: string
      /** Omit to let the user choose within the host's current offer. */
      maxDurationSeconds?: number
      instructions: string
    }): Promise<VoiceSession>
  }
  ai?: PluginAi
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
    /** Desktop only. Check supports("window.minimize") etc. before calling. */
    minimize(): Promise<true>
    snap(placement: SnapPlacement): Promise<true>
    setDirty(dirty: boolean): Promise<true>
    /** Change this instance's subtitle. Pass null to clear it. */
    setTitle(title: string | null): Promise<true>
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
    /**
     * Register a strict canonical intent handler (`data.open`, `data.import`,
     * `data.edit`, `data.convert`, or `data.pick`). Replaces any prior handler
     * for the same intent.
     */
    handle<
      K extends IntentKind,
      const A extends readonly IntentFormatChoice[] = readonly IntentFormatChoice[],
      const P extends readonly IntentFormatChoice[] = A,
    >(
      intent: K,
      spec: IntentSpecFor<K, A, P>,
      handler: IntentHandlerFor<NoInfer<K>, NoInfer<A>, NoInfer<P>>,
    ): Unsubscribe
    /** Discover live split-view intent handlers and their canonical accepted/produced formats. */
    listIntents(filter?: IntentListFilter): Promise<IntentDescriptor[]>
    /** Send a strict `data.open` or `data.import` intent (single `payload` or multi-format `offers`) and await a strict receipt. */
    request(request: IntentOpenOrImportRequest): Promise<IntentReceipt>
    /** Send a strict `data.convert` intent and receive a canonical payload matching `returns`. */
    request<const R extends readonly IntentFormatChoice[]>(
      request: IntentConvertRequest<R>,
    ): Promise<IntentPayload<IntentFormatOfChoice<R[number]>>>
    /** Send a strict `data.pick` intent and receive a canonical payload matching `returns`. */
    request<const R extends readonly IntentFormatChoice[]>(
      request: IntentPickRequest<R>,
    ): Promise<IntentPayload<IntentFormatOfChoice<R[number]>>>
    /** Send a strict `data.edit` intent with explicit `returns` formats. */
    request<const R extends readonly IntentFormatChoice[]>(
      request: IntentEditRequestWithReturns<R>,
    ): Promise<IntentPayload<IntentFormatOfChoice<R[number]>>>
    /** Send a strict `data.edit` intent returning data in the edited format. */
    request(request: IntentEditRequestDefault): Promise<IntentPayload>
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
  /** Shared Team Pack SQLite databases authorized for this plugin. */
  packDb?: OpenBotPackDatabase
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

/** Only available in an approved chat.renderers HTML entry. Each update
 * replaces the full source of this one assistant code block. */
export type ChatRenderInput = {
  language: string
  source: string
  streaming: boolean
}
export type ChatRendererApi = {
  /** Register before DOMContentLoaded for the initial snapshot. Older hosts
   * may omit onTheme. Changes do not replay content through onRender. */
  onTheme?(listener: (snapshot: {
    readonly mode: "light" | "dark"
    readonly tokens: Readonly<Partial<Record<ThemeToken, string>>>
  }) => void): Unsubscribe
  onRender(draw: (input: ChatRenderInput) => void | Promise<void>): void
}
declare global {
  interface Window {
    openbotRenderer?: ChatRendererApi
  }
}
