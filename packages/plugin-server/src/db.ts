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
}
export type PluginDbTxResult = {
  seq: number
  results: { changes: number; lastInsertRowid: DbValue }[]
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
  ): Promise<PluginDbRunResult>
  tx(stmts: readonly PluginDbStatement[]): Promise<PluginDbTxResult>
}

export type PluginDbClientOptions = {
  controlUrl?: string
  pageToken: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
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
    }>("exec", {
      stmts: stmts.map((s) => ({
        sql: s.sql,
        ...(s.params ? { params: encodeParams(s.params) } : {}),
      })),
    })
    return {
      seq: raw.seq,
      results: (raw.results ?? []).map((r) => ({
        changes: r.changes,
        lastInsertRowid: decodeCell(r.lastInsertRowid ?? 0),
      })),
    }
  }

  async function run(
    sql: string,
    params?: readonly PluginDbParam[],
  ): Promise<PluginDbRunResult> {
    const out = await tx([{ sql, ...(params ? { params } : {}) }])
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
    }
  }

  return { query, all, get, run, tx }
}
