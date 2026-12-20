import {
  type DbLogPage,
  type DbPushed,
  type DbState,
  type DbValue,
  type DbWireStatement,
  decodeDbValue,
  PLUGIN_DB_ROWS_MAX,
  screenDbRead,
} from "../../../packages/plugin-kit/src/database"

/**
 * A plugin database as the dashboard holds it (`dashboard.database`).
 *
 * The page in a plugin frame reaches its database through `window.openbot`
 * (control's bridge); the frame host answers with this client. It owns two
 * things for one plugin:
 *
 * - the mirror: a worker running the browser's own copy of the tables
 *   (plugin-db.worker.ts), which every read is answered from;
 * - the sync: pulls of the server's log, applied in order, after a write
 *   and whenever the control plane says the database changed.
 *
 * A write is the server's: it is pushed, applied there in a transaction,
 * and answered once this mirror has replayed it — so what a page reads
 * right after its write includes that write. Nothing is written locally on
 * its own: with the control plane unreachable a write fails, and the
 * only a personal mirror keeps serving what it last held.
 */

export type PluginDbStatus = "starting" | "ready" | "offline" | "error"

/** A request to the control plane — a path and its init — answered with a Response. */
export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>
type Deps = { worker?: () => Worker; fetch?: Fetcher; timeoutMs?: number }

/** The control plane's refusal, with its code (a plugin_db_* one). */
export class PluginDbRequestError extends Error {
  constructor(
    readonly status: number,
    body: Record<string, unknown>,
  ) {
    super(typeof body.error === "string" ? body.error : `HTTP ${status}`)
    this.name = "PluginDbRequestError"
    this.code = typeof body.code === "string" ? body.code : `http_${status}`
  }
  readonly code: string
}

/** A statement the SQL screen or the mirror refused. */
export class PluginDbError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "PluginDbError"
  }
}

type Pending = {
  resolve: (value: never) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

const WORKER_TIMEOUT_MS = 15_000
const IDLE_MS = 30_000

async function request<T>(
  fetcher: Fetcher,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetcher(path, {
    cache: "no-store",
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  })
  const body = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >
  if (!response.ok) throw new PluginDbRequestError(response.status, body)
  return body as T
}

export class PluginDbClient {
  status: PluginDbStatus = "starting"
  /** The newest log entry the mirror holds. */
  cursor = 0
  private worker: Worker | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private queue: Promise<unknown> = Promise.resolve()
  private opening: Promise<void> | null = null
  private syncing: Promise<number> | null = null
  private syncHandle?: string
  private disposed = false
  private binding = ""
  private shared = false

  get closed() {
    return this.disposed
  }

  // The mirror is shared. Authorization belongs to each call, never to the
  // first window that happened to acquire the client.
  private async bound<T>(action: string, handle?: string, init: RequestInit = {}): Promise<T> {
    if (this.disposed)
      throw new PluginDbError(
        "plugin_db_unavailable",
        "Reopen the app to reconnect to its database",
      )
    const result = await request<T>(
      this.fetcher,
      `/api/plugins/db/${this.pluginId}/${action}`,
      {
        signal: AbortSignal.timeout(30_000),
        ...init,
        headers: {
          ...(this.binding && { "x-open-bot-db-binding": this.binding }),
          ...(handle !== undefined && { "x-open-bot-desktop-handle": handle }),
        },
      },
    )
    if (this.disposed)
      throw new PluginDbError("plugin_db_unavailable", "Database closed")
    return result
  }
  private changeListeners = new Set<
    (seq: number, detail: { seq: number; tables: string[]; source?: string }) => void
  >()
  private statusListeners = new Set<(status: PluginDbStatus) => void>()
  private fetcher: Fetcher
  private timeoutMs: number

  constructor(
    readonly pluginId: string,
    private identity: string,
    private deps: Deps = {},
  ) {
    this.fetcher = deps.fetch ?? ((path, init) => fetch(path, init))
    this.timeoutMs = deps.timeoutMs ?? WORKER_TIMEOUT_MS
  }

  onChange(
    listener: (
      seq: number,
      detail: { seq: number; tables: string[]; source?: string },
    ) => void,
  ): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  onStatus(listener: (status: PluginDbStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  private setStatus(status: PluginDbStatus) {
    if (this.status === status) return
    this.status = status
    for (const listener of this.statusListeners) listener(status)
  }

  // ---- the worker (the mirror) ----

  // One operation at a time: wa-sqlite's async build permits no other
  // order, and a batch must land whole before the next is read.
  private rpc<T>(method: string, ...args: unknown[]): Promise<T> {
    const run = this.queue.then(() => this.send<T>(method, args))
    this.queue = run.catch(() => {})
    return run
  }

  private send<T>(method: string, args: unknown[]): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.disposed) {
        reject(
          new PluginDbError("plugin_db_unavailable", "the database was closed"),
        )
        return
      }
      const worker = this.worker ?? this.openWorker()
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.fail()
        reject(
          new PluginDbError(
            "plugin_db_unavailable",
            "the browser's database did not answer",
          ),
        )
      }, this.timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      try {
        worker.postMessage({ id, method, args })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        this.fail()
        reject(error)
      }
    })
  }

  private openWorker(): Worker {
    const worker =
      this.deps.worker?.() ??
      new Worker("/message-db/v1/plugin-worker.js", { type: "module" })
    this.worker = worker
    worker.onmessage = (event: MessageEvent) => {
      const reply = event.data as {
        id: number
        value?: unknown
        error?: string
        code?: string
      }
      const waiting = this.pending.get(reply.id)
      if (!waiting) return
      this.pending.delete(reply.id)
      clearTimeout(waiting.timer)
      if (reply.error !== undefined) {
        waiting.reject(
          new PluginDbError(reply.code ?? "plugin_db_unavailable", reply.error),
        )
      } else {
        waiting.resolve(reply.value as never)
      }
    }
    worker.onerror = () => this.fail()
    return worker
  }

  // A worker that stopped or hung is ended: the next operation opens a
  // fresh one on the same file.
  private fail() {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(
        new PluginDbError(
          "plugin_db_unavailable",
          "the browser's database stopped",
        ),
      )
    }
    this.pending.clear()
    this.worker?.terminate()
    this.worker = null
    this.opening = null
    this.setStatus("error")
  }

  // ---- the server (the log) ----

  // Pin this frame to one binding, even across worker restarts.
  private ensureOpen(handle?: string): Promise<void> {
    if (this.disposed)
      return Promise.reject(
        new PluginDbError("plugin_db_unavailable", "Database closed"),
      )
    if (!this.opening) {
      this.opening = (async () => {
        this.setStatus("starting")
        const state = await this.bound<
          DbState & { binding: string; shared: boolean }
        >("state", handle)
        if (
          !state.binding ||
          typeof state.shared !== "boolean" ||
          (this.binding && this.binding !== state.binding)
        )
          throw new PluginDbRequestError(409, { code: "plugin_db_binding" })
        this.binding = state.binding
        this.shared = state.shared
        this.cursor = Number(
          await this.rpc<number>(
            "open",
            JSON.stringify([this.identity, this.binding]),
            this.pluginId,
            this.shared,
          ),
        )
        await this.rpc("schema", state.schema)
        // The mirror is open and answers reads; a pull that then fails
        // says the control plane went out of reach.
        this.setStatus("ready")
      })().catch((error) => {
        this.opening = null
        // A worker that failed said so already; a request that failed
        // says whether the database is gone or merely out of reach.
        this.noteFailure(error)
        throw error
      })
    }
    return this.opening
  }

  private async refreshSchema(handle?: string) {
    const state = await this.bound<DbState>("state", handle)
    await this.rpc("schema", state.schema)
  }

  private async pull(handle?: string): Promise<number> {
    let pulled = 0
    try {
      for (;;) {
        const page = await this.bound<DbLogPage>(`pull?since=${this.cursor}`, handle)
        if (page.entries.length > 0) {
          try {
            await this.rpc<number>("apply", page.entries)
          } catch (error) {
            // A table or column the server added since the schema was
            // read: take the server's schema and replay the same page.
            if (
              !(error instanceof PluginDbError) ||
              error.code !== "plugin_db_schema"
            ) {
              throw error
            }
            await this.refreshSchema(handle)
            await this.rpc<number>("apply", page.entries)
          }
          pulled += page.entries.length
        }
        this.cursor = page.cursor
        if (page.entries.length > 0) {
          const touched = new Set<string>()
          for (const entry of page.entries) {
            for (const change of entry.changes) {
              if (typeof change.t === "string") touched.add(change.t)
            }
          }
          const detail = { seq: page.cursor, tables: [...touched].sort() }
          for (const listener of this.changeListeners)
            listener(page.cursor, detail)
        }
        if (!page.more) break
      }
      this.setStatus("ready")
    } catch (error) {
      this.noteFailure(error)
      throw error
    }
    return pulled
  }

  /** Bring the mirror up to the server's log; resolves once it is. */
  sync(handle?: string): Promise<number> {
    if (this.syncing && this.syncHandle !== handle) {
      const next = () => this.sync(handle)
      return this.syncing.then(next, next)
    }
    if (!this.syncing) {
      this.syncHandle = handle
      this.syncing = this.ensureOpen(handle)
        .then(() => this.pull(handle))
        .finally(() => {
          this.syncing = null
          this.syncHandle = undefined
        })
    }
    return this.syncing
  }

  /** The mirror is open and holds everything the server last answered. A
   * control plane that cannot be reached is not an error here: the mirror
   * serves what it has. */
  async ready(handle?: string): Promise<void> {
    await this.ensureOpen(handle)
    await this.sync(handle).catch((error) => {
      if (handle !== undefined || this.shared || this.disposed) throw error
    })
  }

  /** Read the mirror: one SELECT, at most PLUGIN_DB_ROWS_MAX rows. */
  async query(
    sql: string,
    params: unknown[] = [],
    limit = PLUGIN_DB_ROWS_MAX,
    handle?: string,
  ): Promise<Record<string, unknown>[]> {
    const refused = screenDbRead(sql)
    if (refused) throw new PluginDbError("plugin_db_sql", refused)
    const values: DbValue[] = []
    for (const item of params) {
      const decoded = decodeDbValue(item)
      if (!decoded.ok)
        throw new PluginDbError("plugin_db_request", decoded.error)
      values.push(decoded.value)
    }
    await this.ensureOpen(handle)
    try {
      const current = await this.bound<{ binding: string }>("state?access", handle)
      if (current.binding !== this.binding)
        throw new PluginDbRequestError(409, { code: "plugin_db_binding" })
    } catch (error) {
      this.noteFailure(error)
      if (
        handle !== undefined ||
        this.shared ||
        this.disposed ||
        (error instanceof PluginDbRequestError && error.status < 500)
      )
        throw error
    }
    return this.rpc<Record<string, unknown>[]>("query", sql, values, limit)
  }

  // A request that failed says whether the database is gone or merely out
  // of reach; a worker that failed said so itself.
  private noteFailure(error: unknown) {
    if (this.disposed || error instanceof PluginDbError) return
    // One retired lease must not dispose another window's shared mirror.
    if (error instanceof PluginDbRequestError && error.code === "desktop_revoked") return
    if (
      error instanceof PluginDbRequestError &&
      [401, 403, 404, 409, 410].includes(error.status)
    )
      this.dispose()
    else this.setStatus("offline")
  }

  /** Write on the server, in one transaction; resolves with each
   * statement's result once the mirror holds the write. */
  async write(
    stmts: DbWireStatement[],
    opts?: { source?: string },
    handle?: string,
  ): Promise<{ seq: number; results: DbPushed["applied"][number]["results"] }> {
    const opId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    let pushed: DbPushed
    try {
      await this.ensureOpen(handle)
      pushed = await this.bound<DbPushed>("push", handle, {
        method: "POST",
        body: JSON.stringify({
          ops: [{ opId, stmts }],
          ...(opts?.source ? { source: opts.source } : {}),
        }),
        signal: AbortSignal.timeout(45_000),
      })
    } catch (error) {
      this.noteFailure(error)
      throw error
    }
    await this.sync(handle)
    if (this.cursor < pushed.cursor) await this.sync(handle)
    return {
      seq: pushed.applied[0]?.seq ?? pushed.cursor,
      results: pushed.applied[0]?.results ?? [],
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.cursor = 0
    this.fail()
    this.changeListeners.clear()
    this.statusListeners.clear()
  }
}

// One client per account and plugin for as long as a frame asks for it;
// kept warm a moment after the last frame goes, for a remount.
const registry = new Map<
  string,
  {
    client: PluginDbClient
    users: number
    idle?: ReturnType<typeof setTimeout>
  }
>()

export function acquirePluginDb(options: {
  pluginId: string
  identity: string
  deps?: Deps
}): PluginDbClient {
  const key = `${options.identity}\0${options.pluginId}`
  const known = registry.get(key)
  if (known?.client.closed) {
    if (known.idle) clearTimeout(known.idle)
    registry.delete(key)
  } else if (known) {
    known.users++
    if (known.idle) clearTimeout(known.idle)
    known.idle = undefined
    return known.client
  }
  const client = new PluginDbClient(
    options.pluginId,
    options.identity,
    options.deps,
  )
  registry.set(key, { client, users: 1 })
  return client
}

export function releasePluginDb(client: PluginDbClient): void {
  for (const [key, entry] of registry) {
    if (entry.client !== client) continue
    entry.users--
    if (entry.users > 0 || entry.idle) return
    entry.idle = setTimeout(() => {
      registry.delete(key)
      client.dispose()
    }, IDLE_MS)
    entry.idle.unref?.()
  }
}

export function pluginDbRegistrySize(): number {
  return registry.size
}
