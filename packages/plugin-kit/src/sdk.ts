/** Import from @open-bot/plugin-kit/sdk or copy this file into a plugin UI. */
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
  | `plugin_db_${string}`
  | (string & {}) // Keep completions while allowing newer host codes.

export type OpenBotError = Error & { code: OpenBotErrorCode }

export function isOpenBotError(error: unknown): error is OpenBotError {
  return error instanceof Error && "code" in error && typeof error.code === "string"
}

export type OpenBotContext = {
  plugin: { id: string | null }
  action: { id: string | null }
  thread: { id: string; title: string; persona: string | null } | null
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

export interface OpenBot {
  readonly apiVersion: "1.0.0"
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
