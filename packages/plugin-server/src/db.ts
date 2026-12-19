import {
  type DbValue,
  decodeDbValue,
  encodeDbValue,
  PLUGIN_DB_STMTS_MAX,
} from "@open-bot/plugin-kit"
import { isConfiguredToken, PAGE_TOKEN_HEADER } from "./auth"

export type PluginDbParam = DbValue | boolean | undefined
export type PluginDbStatement = {
  sql: string
  params?: readonly PluginDbParam[]
}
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

export class PluginDbError extends Error {
  readonly code: string
  readonly status: number

  constructor(message: string, code = "plugin_db_error", status = 502) {
    super(message)
    this.name = "PluginDbError"
    this.code = code
    this.status = status
  }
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

function encodeParams(params?: readonly PluginDbParam[]) {
  return params
    ? params.map((p) => encodeDbValue(p as DbValue | undefined))
    : undefined
}

function decodeCell(raw: unknown): DbValue {
  const decoded = decodeDbValue(raw)
  if (!decoded.ok) {
    throw new PluginDbError(decoded.error, "plugin_db_decode", 502)
  }
  return decoded.value
}

function subscribeSseEvents<T extends PluginDbChangeEvent>(options: {
  controlUrl?: string
  pageToken: string
  fetchImpl: typeof fetch
  shutdownSignal?: AbortSignal
  path: string
  watchOpts?: PluginDbWatchOptions
  onEvent: (event: T) => void
}): PluginDbUnsubscribe {
  const {
    controlUrl,
    pageToken,
    fetchImpl,
    shutdownSignal,
    path,
    watchOpts,
    onEvent,
  } = options
  let stopped = false
  let activeController: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastSeq: number | undefined =
    typeof watchOpts?.since === "number" &&
    Number.isFinite(watchOpts.since) &&
    watchOpts.since >= 0
      ? Math.floor(watchOpts.since)
      : undefined
  const baseReconnectMs = Math.max(100, watchOpts?.reconnectMs ?? 1_000)

  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    activeController?.abort()
    activeController = null
    shutdownSignal?.removeEventListener("abort", stop)
  }

  if (shutdownSignal?.aborted) {
    stopped = true
    return stop
  }
  shutdownSignal?.addEventListener("abort", stop, { once: true })

  const runLoop = async () => {
    let attempt = 0
    while (!stopped) {
      if (!controlUrl || !isConfiguredToken(pageToken)) {
        watchOpts?.onError?.(
          new PluginDbError(
            "Installed page server token and OPEN_BOT_CONTROL_URL required",
            "plugin_db_unavailable",
            503,
          ),
        )
        return
      }
      const url = new URL(path, controlUrl)
      if (watchOpts?.tables && watchOpts.tables.length > 0) {
        url.searchParams.set("tables", watchOpts.tables.join(","))
      }
      if (watchOpts?.excludeSource) {
        url.searchParams.set("excludeSource", watchOpts.excludeSource)
      }
      if (lastSeq !== undefined) {
        url.searchParams.set("since", String(lastSeq))
      }
      const ac = new AbortController()
      activeController = ac
      try {
        const res = await fetchImpl(url, {
          method: "GET",
          redirect: "error",
          signal: ac.signal,
          headers: {
            accept: "text/event-stream",
            [PAGE_TOKEN_HEADER]: pageToken,
          },
        })
        if (!res.ok || !res.body) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            watchOpts?.onRevoked?.()
            stop()
            return
          }
          throw new PluginDbError(
            `Plugin DB events HTTP ${res.status}`,
            "plugin_db_error",
            res.status,
          )
        }
        attempt = 0
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        while (!stopped) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          for (;;) {
            const crlf = buffer.indexOf("\r\n\r\n")
            const lf = buffer.indexOf("\n\n")
            if (crlf === -1 && lf === -1) break
            const useCrlf = crlf !== -1 && (lf === -1 || crlf < lf)
            const rawBlock = useCrlf
              ? buffer.slice(0, crlf)
              : buffer.slice(0, lf)
            buffer = useCrlf ? buffer.slice(crlf + 4) : buffer.slice(lf + 2)
            let eventType = "message"
            const dataLines: string[] = []
            for (const line of rawBlock.split(/\r?\n/)) {
              if (!line || line.startsWith(":")) continue
              if (line.startsWith("event:")) {
                eventType = line.slice(6).trim()
              } else if (line.startsWith("data:")) {
                dataLines.push(
                  line.startsWith("data: ") ? line.slice(6) : line.slice(5),
                )
              }
            }
            if (dataLines.length === 0) continue
            let parsed: Record<string, unknown> | null = null
            try {
              parsed = JSON.parse(dataLines.join("\n")) as Record<
                string,
                unknown
              >
            } catch {
              continue
            }
            if (!parsed) continue
            if (eventType === "revoked") {
              watchOpts?.onRevoked?.()
              stop()
              return
            }
            if (eventType === "ready") {
              if (
                lastSeq === undefined &&
                typeof parsed.cursor === "number" &&
                Number.isFinite(parsed.cursor)
              ) {
                lastSeq = parsed.cursor
              }
              continue
            }
            if (eventType === "change") {
              if (
                typeof parsed.seq === "number" &&
                Number.isFinite(parsed.seq)
              ) {
                lastSeq = Math.max(lastSeq ?? 0, parsed.seq)
              }
              try {
                onEvent(parsed as unknown as T)
              } catch (err) {
                watchOpts?.onError?.(err)
              }
            }
          }
        }
      } catch (error) {
        if (stopped || ac.signal.aborted) return
        watchOpts?.onError?.(error)
      } finally {
        if (activeController === ac) activeController = null
      }
      if (stopped) return
      const delay = Math.min(5_000, baseReconnectMs * 2 ** Math.min(attempt, 4))
      attempt++
      await new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = null
          resolve()
        }, delay)
        ;(timer as { unref?: () => void }).unref?.()
      })
    }
  }

  void runLoop()
  return stop
}

export function createPluginDbClient(
  opts: PluginDbClientOptions,
): PluginDbClient {
  const fetchFn = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 10_000

  async function post<T>(route: "query" | "exec", body: unknown): Promise<T> {
    if (!opts.controlUrl || !isConfiguredToken(opts.pageToken)) {
      throw new PluginDbError(
        "Installed page server token and OPEN_BOT_CONTROL_URL required",
        "plugin_db_unavailable",
        503,
      )
    }
    let res: Response
    try {
      res = await fetchFn(
        new URL(`/api/plugins/db/${route}`, opts.controlUrl),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "content-type": "application/json",
            [PAGE_TOKEN_HEADER]: opts.pageToken,
          },
          body: JSON.stringify(body),
        },
      )
    } catch (error) {
      throw new PluginDbError(
        error instanceof Error ? error.message : "database request failed",
        "plugin_db_unavailable",
        503,
      )
    }
    const parsed = (await res.json().catch(() => null)) as
      | (T & { error?: string; code?: string })
      | null
    if (!res.ok || !parsed) {
      throw new PluginDbError(
        parsed?.error ?? `Plugin DB HTTP ${res.status}`,
        parsed?.code ??
          (res.status === 401 ? "unauthorized" : "plugin_db_error"),
        res.status,
      )
    }
    return parsed
  }

  async function query(
    sql: string,
    params?: readonly PluginDbParam[],
    qopts?: { limit?: number },
  ): Promise<PluginDbQueryResult> {
    const payload: Record<string, unknown> = { sql }
    const encoded = encodeParams(params)
    if (encoded) payload.params = encoded
    if (qopts?.limit !== undefined) payload.limit = qopts.limit
    const raw = await post<{
      columns: string[]
      rows: unknown[][]
      truncated?: boolean
    }>("query", payload)
    const rows = (raw.rows ?? []).map((row) => row.map(decodeCell))
    return {
      columns: raw.columns ?? [],
      rows,
      ...(raw.truncated !== undefined ? { truncated: raw.truncated } : {}),
    }
  }

  async function all<
    Row extends Record<string, unknown> = Record<string, DbValue>,
  >(
    sql: string,
    params?: readonly PluginDbParam[],
    qopts?: { limit?: number },
  ): Promise<Row[]> {
    const res = await query(sql, params, qopts)
    return res.rows.map((cells) => {
      const record: Record<string, DbValue> = {}
      for (let i = 0; i < res.columns.length; i++) {
        const col = res.columns[i]
        if (col !== undefined) record[col] = cells[i] ?? null
      }
      return record as Row
    })
  }

  async function get<
    Row extends Record<string, unknown> = Record<string, DbValue>,
  >(sql: string, params?: readonly PluginDbParam[]): Promise<Row | undefined> {
    const rows = await all<Row>(sql, params, { limit: 1 })
    return rows[0]
  }

  async function tx(
    stmts: readonly PluginDbStatement[],
    wopts?: PluginDbWriteOptions,
  ): Promise<PluginDbTxResult> {
    if (stmts.length === 0 || stmts.length > PLUGIN_DB_STMTS_MAX) {
      throw new PluginDbError(
        `tx requires 1-${PLUGIN_DB_STMTS_MAX} statements`,
        "plugin_db_request",
        400,
      )
    }
    const raw = await post<{
      seq: number
      results: { changes: number; lastInsertRowid: unknown }[]
      tables?: string[]
    }>("exec", {
      stmts: stmts.map((s) => ({
        sql: s.sql,
        ...(s.params ? { params: encodeParams(s.params) } : {}),
      })),
      ...(wopts?.source ? { source: wopts.source } : {}),
      ...(wopts?.opId ? { opId: wopts.opId } : {}),
    })
    return {
      seq: raw.seq,
      results: (raw.results ?? []).map((r) => ({
        changes: r.changes,
        lastInsertRowid: decodeCell(r.lastInsertRowid ?? 0),
      })),
      ...(Array.isArray(raw.tables) ? { tables: raw.tables } : {}),
    }
  }

  async function run(
    sql: string,
    params?: readonly PluginDbParam[],
    wopts?: PluginDbWriteOptions,
  ): Promise<PluginDbRunResult> {
    const out = await tx([{ sql, ...(params ? { params } : {}) }], wopts)
    const first = out.results[0]
    if (!first) {
      throw new PluginDbError(
        "database returned no statement result",
        "plugin_db_error",
        502,
      )
    }
    return {
      seq: out.seq,
      changes: first.changes,
      lastInsertRowid: first.lastInsertRowid,
      ...(out.tables ? { tables: out.tables } : {}),
    }
  }

  function onChange(
    listener: (event: PluginDbChangeEvent) => void,
    watchOpts?: PluginDbWatchOptions,
  ): PluginDbUnsubscribe {
    return subscribeSseEvents<PluginDbChangeEvent>({
      controlUrl: opts.controlUrl,
      pageToken: opts.pageToken,
      fetchImpl: fetchFn,
      shutdownSignal: opts.shutdownSignal,
      path: "/api/plugins/db/events",
      watchOpts,
      onEvent: listener,
    })
  }

  return { query, all, get, run, tx, onChange }
}

export function createPackDbClient(
  opts: PluginDbClientOptions,
): PackDbClient {
  const fetchFn = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 10_000

  async function requestJson<T>(
    path: string,
    init: { method: "GET" | "POST"; body?: unknown },
  ): Promise<T> {
    if (!opts.controlUrl || !isConfiguredToken(opts.pageToken)) {
      throw new PluginDbError(
        "Installed page server token and OPEN_BOT_CONTROL_URL required",
        "plugin_db_unavailable",
        503,
      )
    }
    let res: Response
    try {
      res = await fetchFn(new URL(path, opts.controlUrl), {
        method: init.method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          ...(init.body !== undefined
            ? { "content-type": "application/json" }
            : {}),
          [PAGE_TOKEN_HEADER]: opts.pageToken,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      })
    } catch (error) {
      throw new PluginDbError(
        error instanceof Error ? error.message : "database request failed",
        "plugin_db_unavailable",
        503,
      )
    }
    const parsed = (await res.json().catch(() => null)) as
      | (T & { error?: string; code?: string })
      | null
    if (!res.ok || !parsed) {
      throw new PluginDbError(
        parsed?.error ?? `Pack DB HTTP ${res.status}`,
        parsed?.code ??
          (res.status === 401 ? "unauthorized" : "plugin_db_error"),
        res.status,
      )
    }
    return parsed
  }

  const basePath = (packId: string, dbId: string) =>
    `/api/plugins/pack-db/${encodeURIComponent(packId)}/${encodeURIComponent(dbId)}`

  async function list(): Promise<PackDatabaseInfo[]> {
    const res = await requestJson<{ databases?: PackDatabaseInfo[] }>(
      "/api/plugins/pack-db",
      { method: "GET" },
    )
    return Array.isArray(res.databases) ? res.databases : []
  }

  async function query(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
    qopts?: { limit?: number },
  ): Promise<PluginDbQueryResult> {
    const payload: Record<string, unknown> = { sql }
    const encoded = encodeParams(params)
    if (encoded) payload.params = encoded
    if (qopts?.limit !== undefined) payload.limit = qopts.limit
    const raw = await requestJson<{
      columns: string[]
      rows: unknown[][]
      truncated?: boolean
    }>(`${basePath(packId, dbId)}/query`, { method: "POST", body: payload })
    const rows = (raw.rows ?? []).map((row) => row.map(decodeCell))
    return {
      columns: raw.columns ?? [],
      rows,
      ...(raw.truncated !== undefined ? { truncated: raw.truncated } : {}),
    }
  }

  async function all<
    Row extends Record<string, unknown> = Record<string, DbValue>,
  >(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
    qopts?: { limit?: number },
  ): Promise<Row[]> {
    const res = await query(packId, dbId, sql, params, qopts)
    return res.rows.map((cells) => {
      const record: Record<string, DbValue> = {}
      for (let i = 0; i < res.columns.length; i++) {
        const col = res.columns[i]
        if (col !== undefined) record[col] = cells[i] ?? null
      }
      return record as Row
    })
  }

  async function get<
    Row extends Record<string, unknown> = Record<string, DbValue>,
  >(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
  ): Promise<Row | undefined> {
    const rows = await all<Row>(packId, dbId, sql, params, { limit: 1 })
    return rows[0]
  }

  async function tx(
    packId: string,
    dbId: string,
    stmts: readonly PluginDbStatement[],
    wopts?: PluginDbWriteOptions,
  ): Promise<PluginDbTxResult> {
    if (stmts.length === 0 || stmts.length > PLUGIN_DB_STMTS_MAX) {
      throw new PluginDbError(
        `tx requires 1-${PLUGIN_DB_STMTS_MAX} statements`,
        "plugin_db_request",
        400,
      )
    }
    const raw = await requestJson<{
      seq: number
      results: { changes: number; lastInsertRowid: unknown }[]
      tables?: string[]
    }>(`${basePath(packId, dbId)}/exec`, {
      method: "POST",
      body: {
        stmts: stmts.map((s) => ({
          sql: s.sql,
          ...(s.params ? { params: encodeParams(s.params) } : {}),
        })),
        ...(wopts?.source ? { source: wopts.source } : {}),
        ...(wopts?.opId ? { opId: wopts.opId } : {}),
      },
    })
    return {
      seq: raw.seq,
      results: (raw.results ?? []).map((r) => ({
        changes: r.changes,
        lastInsertRowid: decodeCell(r.lastInsertRowid ?? 0),
      })),
      ...(Array.isArray(raw.tables) ? { tables: raw.tables } : {}),
    }
  }

  async function run(
    packId: string,
    dbId: string,
    sql: string,
    params?: readonly PluginDbParam[],
    wopts?: PluginDbWriteOptions,
  ): Promise<PluginDbRunResult> {
    const out = await tx(
      packId,
      dbId,
      [{ sql, ...(params ? { params } : {}) }],
      wopts,
    )
    const first = out.results[0]
    if (!first) {
      throw new PluginDbError(
        "database returned no statement result",
        "plugin_db_error",
        502,
      )
    }
    return {
      seq: out.seq,
      changes: first.changes,
      lastInsertRowid: first.lastInsertRowid,
      ...(out.tables ? { tables: out.tables } : {}),
    }
  }

  async function pull(
    packId: string,
    dbId: string,
    popts?: { since?: number; limit?: number },
  ): Promise<PackDbPullResult> {
    const params = new URLSearchParams()
    if (popts?.since !== undefined) params.set("since", String(popts.since))
    if (popts?.limit !== undefined) params.set("limit", String(popts.limit))
    const qs = params.toString()
    return requestJson<PackDbPullResult>(
      `${basePath(packId, dbId)}/pull${qs ? `?${qs}` : ""}`,
      { method: "GET" },
    )
  }

  function onChange(
    packId: string,
    dbId: string,
    listener: (event: PackDbChangeEvent) => void,
    watchOpts?: PluginDbWatchOptions,
  ): PluginDbUnsubscribe {
    return subscribeSseEvents<PackDbChangeEvent>({
      controlUrl: opts.controlUrl,
      pageToken: opts.pageToken,
      fetchImpl: fetchFn,
      shutdownSignal: opts.shutdownSignal,
      path: `${basePath(packId, dbId)}/events`,
      watchOpts,
      onEvent: listener,
    })
  }

  return { list, query, all, get, run, tx, pull, onChange }
}
