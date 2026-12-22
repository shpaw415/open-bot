import { Database, type SQLiteError } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import {
  byteLength,
  type DbChange,
  type DbDelete,
  type DbIssue,
  type DbQueryResult,
  type DbSchema,
  type DbStatement,
  type DbStatementResult,
  type DbUpsert,
  type DbValue,
  type DbWireValue,
  encodeDbValue,
  PLUGIN_DB_BASELINE_CHUNK_ROWS,
  PLUGIN_DB_CHANGE_BYTES_MAX,
  PLUGIN_DB_CHANGE_ROWS_MAX,
  PLUGIN_DB_LOG_MAX,
  PLUGIN_DB_PLATFORM_DDL,
  PLUGIN_DB_PULL_BYTES_MAX,
  PLUGIN_DB_ROWS_MAX,
  PLUGIN_DB_SIZE_MAX_MB,
  PLUGIN_DB_STMTS_MAX,
  PLUGIN_DB_VALUE_MAX_BYTES,
  type PluginDatabase,
  type PluginDbTable,
  pluginDbIndexDdl,
  pluginDbPkColumns,
  pluginDbTableDdl,
  pluginDbTriggers,
  quoteDbIdent,
  screenDbRead,
  screenDbWrite,
  validatePluginDatabase,
} from "@open-bot/plugin-kit"
import {
  isWorkerShape,
  matchesWorkerValue,
  type WorkerShape,
} from "@open-bot/plugin-kit/worker"

/**
 * The server copy of a plugin database (`dashboard.database`).
 *
 * One SQLite file per user and plugin, owned by ONE database process
 * (plugin-db-process.ts) — this engine is the code that process runs. A
 * write is a transaction: its statements run inside it, platform triggers
 * record every row they touched, the rows are read back once and their
 * images go to `_ob_log` in the same transaction. A mirror replays the log
 * (`apps/web/src/plugin-db-engine.ts`) and holds the same rows, because the
 * images are the server's own values — random(), clock functions and
 * rowids are never evaluated a second time.
 *
 * Plugin SQL never runs unchecked: every statement is screened
 * (plugin-kit's SQL screen — one statement, a declared table, no pragma,
 * attach or schema change) before SQLite sees it, and a write that would
 * not record itself (too many rows) is rolled back instead of leaving a
 * mirror behind.
 */

export type DbEngineErrorCode =
  // The SQL or its params are refused or fail in SQLite.
  | "plugin_db_sql"
  // A constraint refused the write (unique, not null, check).
  | "plugin_db_constraint"
  // The file is at its ceiling.
  | "plugin_db_full"
  // The write would change more than one log entry may carry.
  | "plugin_db_change_limit"
  // The request itself is malformed (statement count, op ids).
  | "plugin_db_request"

export class DbEngineError extends Error {
  constructor(
    readonly code: DbEngineErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "DbEngineError"
  }
}

type Record_ = Record<string, DbValue>

export type DbWriteOutcome = {
  seq: number
  results: DbStatementResult[]
  // Empty for a repeated op id, even after its log entry was compacted.
  changes: DbChange[]
  duplicate: boolean
}

export type DbLogPage = {
  entries: { seq: number; opId: string; actor: string; changes: DbChange[] }[]
  cursor: number
  more: boolean
}

type ColumnInfo = {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}

function failSql(error: unknown): never {
  if (error instanceof DbEngineError) throw error
  const code = (error as SQLiteError)?.code ?? ""
  const message =
    error instanceof Error ? error.message : "the statement failed"
  if (code.startsWith("SQLITE_FULL")) {
    throw new DbEngineError(
      "plugin_db_full",
      `the plugin's database is at its ${PLUGIN_DB_SIZE_MAX_MB} MiB ceiling`,
    )
  }
  if (code.startsWith("SQLITE_CONSTRAINT")) {
    throw new DbEngineError("plugin_db_constraint", message)
  }
  throw new DbEngineError("plugin_db_sql", message)
}

// During a trial and after rollback, older writers must still capture all
// tables in baselines. Keep the widest compatible declaration in the file.
export function sharedPluginDbSchema(
  previous: PluginDatabase,
  next: PluginDatabase,
): PluginDatabase {
  const tables = structuredClone(previous.tables)
  function conflict(name: string): never {
    throw new DbEngineError(
      "plugin_db_request",
      `Incompatible shared database schema: ${name}`,
    )
  }
  for (const incoming of next.tables) {
    const table = tables.find((t) => t.name === incoming.name)
    if (!table) {
      tables.push(incoming)
      continue
    }
    const keys = (t: PluginDbTable) =>
      t.columns
        .filter((c) => c.primaryKey)
        .map((c) => c.name)
        .join(",")
    if (keys(table) !== keys(incoming)) conflict(table.name)
    for (const [from, to] of [
      [incoming, table],
      [table, incoming],
    ] as const) {
      for (const column of from.columns) {
        const other = to.columns.find((c) => c.name === column.name)
        if (
          !other
            ? column.unique || (column.notNull && column.default == null)
            : column.type !== other.type ||
              !!column.notNull !== !!other.notNull ||
              !!column.unique !== !!other.unique ||
              column.default !== other.default
        )
          conflict(`${table.name}.${column.name}`)
        if (!other && to === table) table.columns.push(column)
      }
      for (const index of from.indexes ?? []) {
        const other = to.indexes?.find((i) => i.name === index.name)
        if (
          !other
            ? index.unique
            : !!index.unique !== !!other.unique ||
              index.columns.join(",") !== other.columns.join(",")
        )
          conflict(index.name)
        if (!other && to === table) {
          table.indexes ??= []
          table.indexes.push(index)
        }
      }
    }
  }
  const issues: DbIssue[] = []
  if (
    !validatePluginDatabase({ tables }, "dashboard.database", issues) ||
    issues.length
  )
    conflict("tables")
  return { tables }
}

// Count committed writes, not log sequence numbers (baselines consume those).
const RECEIPT_MAX = 4096

export type ReceiptResult =
  | { status: "replayed" | "inserted"; receipt: string; seq: number }
  | { status: "missing" | "conflict"; seq: number }

// Reject lone surrogates and NUL before SQLite can change the stored text.
export function orderId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    byteLength(value) <= 1024 &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    !value.includes("\0")
  )
}

// Only receipt and fingerprint are host-owned. The provider may supply
// exactly the typed business columns, never identifiers or SQL.
export function receiptTable(
  table: PluginDbTable,
  fields: WorkerShape = { id: "string", amount: "integer" },
) {
  if (
    !isWorkerShape(fields) ||
    Object.hasOwn(fields, "receipt") ||
    Object.hasOwn(fields, "fingerprint")
  )
    return false
  const { columns } = table
  if (
    table.indexes?.length ||
    columns.some((c) => c.unique || c.default !== undefined) ||
    columns.length !== Object.keys(fields).length + 2 ||
    pluginDbPkColumns(table).join(",") !== "receipt"
  )
    return false
  const expected = { ...fields, receipt: "string", fingerprint: "string" }
  return Object.entries(expected).every(([name, type]) => {
    const c = columns.find((column) => column.name === name)
    return (
      c !== undefined &&
      c.type === (type === "string" ? "text" : "integer") &&
      (c.name === "receipt" || c.notNull)
    )
  })
}

export function validReceiptRow(
  fields: WorkerShape | undefined,
  value: unknown,
) {
  if (!matchesWorkerValue(fields ?? { id: "string", amount: "integer" }, value))
    return false
  if (!fields)
    return (
      orderId(value.id) && typeof value.amount === "number" && value.amount > 0
    )
  return Object.values(value).every(
    (v) => typeof v !== "string" || v === "" || orderId(v),
  )
}

export class PluginDbEngine {
  private readonly tables = new Map<string, PluginDbTable>()

  constructor(
    readonly db: Database,
    readonly spec: PluginDatabase,
    // The log window and the baseline's chunk size; the defaults are the
    // shipped ones, a test may narrow them.
    readonly limits: { logMax: number; baselineChunkRows: number } = {
      logMax: PLUGIN_DB_LOG_MAX,
      baselineChunkRows: PLUGIN_DB_BASELINE_CHUNK_ROWS,
    },
    shared = false,
  ) {
    // The declaration built this file's schema once (it was validated at
    // install); a stored manifest is read again here, so nothing that is not
    // a valid declaration ever reaches SQLite — names go into DDL.
    const issues: DbIssue[] = []
    if (
      !validatePluginDatabase(spec as unknown, "dashboard.database", issues) ||
      issues.length > 0
    ) {
      throw new DbEngineError(
        "plugin_db_request",
        `dashboard.database is not a valid declaration: ${issues[0]?.message ?? "malformed"}`,
      )
    }
    this.configure()
    if (shared) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS _ob_declaration (id INTEGER PRIMARY KEY, spec TEXT NOT NULL)",
      )
      const stored = db
        .prepare("SELECT spec FROM _ob_declaration WHERE id=1")
        .get() as { spec: string } | null
      if (stored)
        this.spec = sharedPluginDbSchema(JSON.parse(stored.spec), spec)
    }
    for (const table of this.spec.tables) this.tables.set(table.name, table)
    this.migrate(shared)
  }

  /** Open (or create) the file at `path` as the server copy of `spec`. */
  static open(
    path: string,
    spec: PluginDatabase,
    limits?: { logMax: number; baselineChunkRows: number },
    shared = false,
  ): PluginDbEngine {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
    const db = new Database(path, {
      create: true,
      strict: true,
      safeIntegers: true,
    })
    return new PluginDbEngine(db, spec, limits, shared)
  }

  close() {
    try {
      this.db.close(true)
    } catch {
      // already closed
    }
  }

  // Per-connection settings: every open sets them again.
  private configure() {
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec("PRAGMA busy_timeout = 5000")
    // The file's ceiling, enforced by SQLite itself: a write past it fails
    // (SQLITE_FULL) instead of filling the control plane's disk.
    this.db.exec(
      `PRAGMA max_page_count = ${(PLUGIN_DB_SIZE_MAX_MB * 1024 * 1024) / 4096}`,
    )
    // A REPLACE deletes the row it displaces; with this on, that deletion
    // fires the delete trigger and reaches the log — a mirror would else
    // learn the new row and keep the one it replaced.
    this.db.exec("PRAGMA recursive_triggers = ON")
  }

  private tableInfo(name: string): ColumnInfo[] {
    return this.db
      .prepare(`PRAGMA table_info(${quoteDbIdent(name)})`)
      .all() as unknown as ColumnInfo[]
  }

  // Create what is missing and bring older files up to the declared
  // schema. Adding a table, a column or an index is a migration; removing
  // or retyping one is not (what exists stays), so a mirror's own step
  // (same rule, driven by the schema this engine reports) stays identical.
  private migrate(shared: boolean) {
    this.db.exec("BEGIN")
    try {
      for (const statement of PLUGIN_DB_PLATFORM_DDL) this.db.exec(statement)
      // Older files have results only in the live log. Baselines have none.
      this.db.exec(`CREATE TABLE IF NOT EXISTS _ob_receipts (
        seq INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, result TEXT NOT NULL
      )`)
      this.db.exec(`INSERT OR IGNORE INTO _ob_receipts (seq, op_id, result)
        SELECT seq, op_id, result FROM _ob_log
        WHERE result IS NOT NULL AND seq > (SELECT COALESCE(MAX(seq), 0) FROM _ob_receipts)
        ORDER BY seq DESC LIMIT ${RECEIPT_MAX}`)
      this.pruneReceipts()
      for (const table of this.spec.tables) {
        const existing = this.tableInfo(table.name)
        if (existing.length === 0) {
          this.db.exec(pluginDbTableDdl(table))
        } else {
          for (const column of table.columns) {
            const present = existing.some(
              (info) => info.name.toLowerCase() === column.name,
            )
            if (present) continue
            // SQLite adds a column without a key or a unique flag. NOT NULL
            // needs a constant to fill the rows that already exist: the
            // declared one is used, and without one the column stays
            // nullable.
            let def = `${quoteDbIdent(column.name)} ${column.type.toUpperCase()}`
            const fill =
              column.default !== undefined && column.default !== null
                ? defaultLiteral(column.default)
                : null
            if (column.notNull && fill !== null) def += ` NOT NULL`
            if (fill !== null) def += ` DEFAULT ${fill}`
            this.db.exec(
              `ALTER TABLE ${quoteDbIdent(table.name)} ADD COLUMN ${def}`,
            )
          }
        }
      }
      for (const table of this.spec.tables) {
        for (const statement of pluginDbIndexDdl(table)) this.db.exec(statement)
      }
      // The triggers follow the declared keys: rebuilt on every open, so a
      // key that changed between versions records the rows it addresses.
      for (const row of this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_ob\\_%' ESCAPE '\\'",
        )
        .all() as { name: string }[]) {
        this.db.exec(`DROP TRIGGER IF EXISTS ${quoteDbIdent(row.name)}`)
      }
      for (const trigger of pluginDbTriggers(this.spec)) this.db.exec(trigger)
      if (shared)
        this.db
          .prepare("INSERT OR REPLACE INTO _ob_declaration VALUES (1,?)")
          .run(JSON.stringify(this.spec))
      this.db.exec("COMMIT")
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        // nothing to roll back
      }
      throw error
    }
  }

  /** The schema as this copy holds it — what a mirror makes itself equal to. */
  schema(): DbSchema {
    const tables = this.spec.tables.map((table) => {
      const stored = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table.name) as { sql: string } | null
      const columns = this.tableInfo(table.name).map((info) => ({
        name: info.name,
        def: columnDef(info),
      }))
      return {
        name: table.name,
        sql: stored?.sql ?? "",
        columns,
        key: pluginDbPkColumns(table),
      }
    })
    const indexes = (
      this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
        )
        .all() as { sql: string }[]
    ).map((row) => withIfMissing(row.sql, "INDEX"))
    // SQLite drops IF NOT EXISTS from the text it keeps; a mirror needs
    // it — the statement may land on a copy that already holds the object.
    for (const table of tables) table.sql = withIfMissing(table.sql, "TABLE")
    return { tables, indexes }
  }

  /** The newest log entry's seq (0 for an empty log). */
  cursor(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM _ob_log")
      .get() as { seq: bigint | number }
    return Number(row.seq)
  }

  /** Where the retained log starts, minus one: a mirror behind it starts
   * there (the baseline rewrote everything older). */
  floor(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MIN(seq), 1) - 1 AS seq FROM _ob_log")
      .get() as { seq: bigint | number }
    return Number(row.seq)
  }

  private pruneReceipts() {
    this.db.exec(`DELETE FROM _ob_receipts WHERE seq <= (
      SELECT seq FROM _ob_receipts ORDER BY seq DESC LIMIT 1 OFFSET ${RECEIPT_MAX}
    )`)
  }

  // Only the host receipt adapter uses this operation. The durable key and
  // original input fingerprint live with the business row, beyond log compaction
  // and eviction of ordinary operation IDs. No guest SQL or generic opId enters.
  receipt(
    args: Record<string, unknown>,
    timing?: { commitMs?: number },
  ): ReceiptResult {
    const { table, receipt, fingerprint, row, fields } = args
    if (fields !== undefined && !isWorkerShape(fields))
      throw new DbEngineError("plugin_db_request", "Invalid receipt fields")
    const spec = typeof table === "string" ? this.tables.get(table) : undefined
    if (
      !spec ||
      !receiptTable(spec, fields) ||
      typeof receipt !== "string" ||
      !/^[0-9a-f]{64}$/.test(receipt) ||
      typeof fingerprint !== "string" ||
      !/^[0-9a-f]{64}$/.test(fingerprint)
    )
      throw new DbEngineError("plugin_db_request", "Invalid receipt request")
    const name = quoteDbIdent(spec.name)
    const began = performance.now()
    this.db.exec(row === undefined ? "BEGIN" : "BEGIN IMMEDIATE")
    try {
      const previous = this.db
        .prepare(`SELECT fingerprint FROM ${name} WHERE receipt=?`)
        .get(receipt) as { fingerprint: string } | null
      if (previous || row === undefined) {
        const seq = this.cursor()
        this.db.exec("COMMIT")
        if (!previous) return { status: "missing", seq }
        return previous.fingerprint === fingerprint
          ? { status: "replayed", receipt, seq }
          : { status: "conflict", seq }
      }
      if (!validReceiptRow(fields, row))
        throw new DbEngineError("plugin_db_request", "Invalid receipt row")
      const values = row as Record<string, string | number | boolean>
      const names = spec.columns.map((c) => c.name)
      const params = names.map((key) => {
        if (key === "receipt") return receipt
        if (key === "fingerprint") return fingerprint
        const v = values[key]
        return typeof v === "boolean" ? Number(v) : v
      })
      this.db
        .prepare(
          `INSERT INTO ${name}(${names.map(quoteDbIdent).join(",")}) VALUES(${names.map(() => "?").join(",")})`,
        )
        .run(...params)
      const { seq } = this.appendLog(
        "worker",
        `worker-${crypto.randomUUID()}`,
        [],
      )
      // Keep a small, durable owner projection independent of log compaction.
      if (typeof args.source === "string") {
        this.db.exec(
          "CREATE TABLE IF NOT EXISTS _ob_worker_deliveries (seq INTEGER PRIMARY KEY, source TEXT NOT NULL, receipt TEXT NOT NULL, at INTEGER NOT NULL)",
        )
        this.db
          .prepare("INSERT INTO _ob_worker_deliveries VALUES(?,?,?,?)")
          .run(seq, args.source, receipt, Date.now())
        this.db.exec(
          "DELETE FROM _ob_worker_deliveries WHERE seq <= (SELECT seq FROM _ob_worker_deliveries ORDER BY seq DESC LIMIT 1 OFFSET 100)",
        )
      }
      this.db.exec("COMMIT")
      if (timing) timing.commitMs = performance.now() - began
      this.compactIfNeeded()
      return { status: "inserted", receipt, seq }
    } catch (error) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK")
      return failSql(error)
    }
  }

  deliveries(source: unknown) {
    if (
      typeof source !== "string" ||
      !this.db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_ob_worker_deliveries'",
        )
        .get()
    )
      return []
    return this.db
      .query<{ receipt: string; at: number | bigint }, [string]>(
        "SELECT receipt,at FROM _ob_worker_deliveries WHERE source=? ORDER BY seq DESC LIMIT 20",
      )
      .all(source)
      .map(({ receipt, at }) => ({ receipt, at: Number(at) }))
  }

  /** Run one write atomically, or return its retained acknowledgement. */
  write(
    actor: string,
    opId: string,
    stmts: DbStatement[],
    options: { compact?: boolean } = {},
  ): DbWriteOutcome {
    if (
      typeof opId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(opId)
    ) {
      throw new DbEngineError("plugin_db_request", "an op needs an opId")
    }
    if (!Array.isArray(stmts) || stmts.length === 0) {
      throw new DbEngineError("plugin_db_request", "a write needs a statement")
    }
    if (stmts.length > PLUGIN_DB_STMTS_MAX) {
      throw new DbEngineError(
        "plugin_db_request",
        `a write takes at most ${PLUGIN_DB_STMTS_MAX} statements`,
      )
    }
    this.db.exec("BEGIN IMMEDIATE")
    try {
      // Also honor an older entry still in an unusually long deferred batch.
      const prior = this.db
        .prepare(`SELECT seq, result FROM _ob_receipts WHERE op_id = ?
          UNION ALL SELECT seq, result FROM _ob_log WHERE op_id = ? LIMIT 1`)
        .get(opId, opId) as {
        seq: bigint | number
        result: string | null
      } | null
      if (prior) {
        const results = JSON.parse(prior.result ?? "[]") as DbStatementResult[]
        this.db.exec("COMMIT")
        return { seq: Number(prior.seq), results, changes: [], duplicate: true }
      }
      const { prepared, kinds } = this.prepareWrite(stmts)
      const results: DbStatementResult[] = []
      for (const [index, statement] of prepared.entries()) {
        const before = this.pendingMark()
        statement.run(...(stmts[index]?.params ?? []))
        results.push(this.statementEffect(before, kinds[index] === "insert"))
      }
      const { seq, changes } = this.appendLog(actor, opId, results)
      this.db.exec("COMMIT")
      if (options.compact !== false) this.compactIfNeeded()
      return { seq, results, changes, duplicate: false }
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        // the failed statement already ended the transaction
      }
      return failSql(error)
    }
  }

  private appendLog(actor: string, opId: string, results: DbStatementResult[]) {
    const changes = this.collectChanges()
    this.db.exec('DELETE FROM "_ob_pending"')
    const result = JSON.stringify(results)
    const { lastInsertRowid } = this.db
      .prepare(
        'INSERT INTO "_ob_log"("op_id","actor","changes","result","at") VALUES (?, ?, ?, ?, ?)',
      )
      .run(opId, actor, JSON.stringify(changes), result, Date.now())
    this.db
      .prepare("INSERT INTO _ob_receipts (seq, op_id, result) VALUES (?, ?, ?)")
      .run(lastInsertRowid, opId, result)
    this.pruneReceipts()
    return { seq: Number(lastInsertRowid), changes }
  }

  private prepareWrite(stmts: DbStatement[]) {
    const kinds: ("insert" | "update" | "delete")[] = []
    const prepared = stmts.map((stmt) => {
      const verdict = screenDbWrite(stmt.sql, this.tables.keys())
      if ("error" in verdict) {
        throw new DbEngineError("plugin_db_sql", verdict.error)
      }
      kinds.push(verdict.kind)
      try {
        const statement = this.db.prepare(stmt.sql)
        // Where Bun reports it, a statement that is read-only is not a
        // write whatever its first word said.
        const readonly = (statement as unknown as { readonly?: boolean })
          .readonly
        if (readonly === true) {
          throw new DbEngineError(
            "plugin_db_sql",
            "a write statement does not write",
          )
        }
        return statement
      } catch (error) {
        return failSql(error)
      }
    })
    return { prepared, kinds }
  }

  private pendingMark(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX("n"), 0) AS n FROM "_ob_pending"')
      .get() as { n: bigint | number }
    return Number(row.n)
  }

  // Rows a statement touched — its upserts and its deletes; a key change is
  // the same row — and, for an insert, the rowid the table gave its last row.
  // ("k" marks the key an UPDATE left behind: the "u" beside it is the row.)
  private statementEffect(before: number, insert: boolean): DbStatementResult {
    const marks = this.db
      .prepare(
        'SELECT "op", COUNT(*) AS n, MAX("rid") AS rid FROM "_ob_pending" WHERE "n" > ? GROUP BY "op"',
      )
      .all(before) as unknown as {
      op: string
      n: bigint | number
      rid: bigint | number | null
    }[]
    let touched = 0
    let rid: bigint | number | null = null
    for (const mark of marks) {
      if (mark.op === "u" || mark.op === "d") touched += Number(mark.n)
      if (mark.op === "u" && mark.rid !== null) rid = mark.rid
    }
    return {
      changes: touched,
      lastInsertRowid: insert ? encodeDbValue(rid) : null,
    }
  }

  // Read back what the write's triggers recorded, as log changes: one per
  // key it ended on, last write wins (each entry says all there is to know
  // about that row after it).
  private collectChanges(): DbChange[] {
    const pending = this.db
      .prepare(
        'SELECT "tbl", "op", "rid", "key" FROM "_ob_pending" ORDER BY "n"',
      )
      .all() as unknown as {
      tbl: string
      op: string
      rid: bigint | number | null
      key: string | null
    }[]
    if (pending.length > PLUGIN_DB_CHANGE_ROWS_MAX) {
      throw new DbEngineError(
        "plugin_db_change_limit",
        `a write may change at most ${PLUGIN_DB_CHANGE_ROWS_MAX} rows — split it`,
      )
    }
    const final = new Map<string, DbUpsert | DbDelete>()
    let bytes = 0
    for (const row of pending) {
      let change: DbUpsert | DbDelete
      if (row.op === "u") {
        const table = this.tables.get(row.tbl)
        if (!table) continue
        const record = this.db
          .prepare(`SELECT * FROM ${quoteDbIdent(row.tbl)} WHERE rowid = ?`)
          .get(row.rid) as Record_ | null
        // Gone before the write ended: a later entry carries its key.
        if (!record) continue
        change = this.image(table, record)
      } else {
        // "d": a row a DELETE (or a REPLACE displacement) removed; "k": the
        // key an UPDATE left behind. Both say the key is gone.
        const key = JSON.parse(row.key ?? "[]") as DbWireValue[]
        change = { o: "d", t: row.tbl, k: key }
      }
      const identity = `${change.t}\u0000${JSON.stringify(change.k)}`
      if (final.has(identity)) final.delete(identity)
      final.set(identity, change)
      bytes += JSON.stringify(change).length
    }
    if (bytes > PLUGIN_DB_CHANGE_BYTES_MAX) {
      throw new DbEngineError(
        "plugin_db_change_limit",
        `a write may produce at most ${PLUGIN_DB_CHANGE_BYTES_MAX} bytes of row changes — split it`,
      )
    }
    return [...final.values()]
  }

  private image(table: PluginDbTable, record: Record_): DbUpsert {
    const keys = pluginDbPkColumns(table)
    const row: Record<string, DbWireValue> = {}
    for (const column of table.columns) {
      const value = record[column.name]
      if (value !== undefined) row[column.name] = encodeDbValue(value)
    }
    return {
      o: "u",
      t: table.name,
      k: keys.map((column) => encodeDbValue(record[column])),
      r: row,
    }
  }

  /** One read statement, at most `limit` rows (never past the row cap). */
  read(
    sql: string,
    params: DbValue[],
    limit = PLUGIN_DB_ROWS_MAX,
  ): DbQueryResult {
    const refused = screenDbRead(sql)
    if (refused) throw new DbEngineError("plugin_db_sql", refused)
    const cap = Math.min(
      PLUGIN_DB_ROWS_MAX,
      Math.max(1, Math.floor(Number(limit) || PLUGIN_DB_ROWS_MAX)),
    )
    let statement: ReturnType<Database["prepare"]>
    try {
      statement = this.db.prepare(sql)
      const readonly = (statement as unknown as { readonly?: boolean }).readonly
      if (readonly === false) {
        throw new DbEngineError("plugin_db_sql", "a read is not a write")
      }
    } catch (error) {
      return failSql(error)
    }
    const columns = statement.columnNames
    const rows: DbWireValue[][] = []
    try {
      for (const record of statement.iterate(...params) as Iterable<Record_>) {
        // A computed value (randomblob(), a concatenation) is bounded like a
        // stored one: a value past the cap is refused, not shipped.
        for (const column of columns) {
          if (oversized(record[column])) {
            throw new DbEngineError(
              "plugin_db_sql",
              `a value is larger than ${PLUGIN_DB_VALUE_MAX_BYTES} bytes`,
            )
          }
        }
        rows.push(columns.map((column) => encodeDbValue(record[column])))
        if (rows.length >= cap) break
      }
    } catch (error) {
      return failSql(error)
    }
    return { columns, rows }
  }

  /** Log entries after `since`, oldest first, at most `limit` of them. */
  pull(since: number, limit = 200): DbLogPage {
    // A cursor from before the retained window starts at the window: the
    // baseline there holds everything older.
    const from = Math.max(0, Math.floor(Number(since) || 0), this.floor())
    const size = Math.min(500, Math.max(1, Math.floor(Number(limit) || 200)))
    const rows = this.db
      .prepare(
        'SELECT "seq", "op_id", "actor", "changes" FROM "_ob_log" WHERE "seq" > ? ORDER BY "seq" LIMIT ?',
      )
      .all(from, size + 1) as unknown as {
      seq: bigint | number
      op_id: string
      actor: string
      changes: string
    }[]
    // Bounded in bytes too: one huge entry is still one page's worth.
    let bytes = 0
    let taken = 0
    for (const row of rows.slice(0, size)) {
      bytes += row.changes.length
      taken++
      if (bytes > PLUGIN_DB_PULL_BYTES_MAX) break
    }
    const page = rows.slice(0, taken)
    return {
      entries: page.map((row) => ({
        seq: Number(row.seq),
        opId: row.op_id,
        actor: row.actor,
        changes: JSON.parse(row.changes) as DbChange[],
      })),
      cursor: page.length ? Number(page[page.length - 1]?.seq) : from,
      more: rows.length > taken,
    }
  }

  /** Rewrite the log as a baseline when it outgrew its window (see
   * {@link compact}). Called after every write; a caller that batches
   * writes calls it once at the end. */
  compactIfNeeded() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM _ob_log").get() as {
      n: bigint | number
    }
    const baseline = Number(
      (
        this.db
          .prepare("SELECT value FROM _ob_meta WHERE key = 'baseline_entries'")
          .get() as { value: string } | null
      )?.value ?? 0,
    )
    if (Number(row.n) - baseline <= this.limits.logMax) return
    this.compact()
  }

  /** Rewrite the log as a baseline now. Returns where the new log starts. */
  compact(): { floor: number; entries: number } {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const first = this.cursor() + 1
      let seq = first
      let changes: DbChange[] = this.spec.tables.map((table) => ({
        o: "c",
        t: table.name,
      }))
      let written = 0
      const insert = this.db.prepare(
        'INSERT INTO "_ob_log"("op_id","actor","changes","result","at") VALUES (?, ?, ?, NULL, ?)',
      )
      const flush = () => {
        if (changes.length === 0) return
        insert.run(
          `baseline-${seq}`,
          "system",
          JSON.stringify(changes),
          Date.now(),
        )
        seq++
        written++
        changes = []
      }
      let rows = 0
      for (const table of this.spec.tables) {
        const scan = this.db.prepare(
          `SELECT * FROM ${quoteDbIdent(table.name)}`,
        )
        for (const record of scan.iterate() as Iterable<Record_>) {
          changes.push(this.image(table, record))
          rows++
          if (rows % this.limits.baselineChunkRows === 0) flush()
        }
      }
      flush()
      this.db.prepare('DELETE FROM "_ob_log" WHERE "seq" < ?').run(first)
      this.db
        .prepare(
          'INSERT INTO "_ob_meta"("key","value") VALUES (\'baseline_entries\', ?) ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"',
        )
        .run(String(written))
      this.db.exec("COMMIT")
      return { floor: first, entries: written }
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        // nothing to roll back
      }
      throw error
    }
  }

  /** Entries the log holds right now. */
  logCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM _ob_log").get() as {
      n: bigint | number
    }
    return Number(row.n)
  }

  /** Rows per declared table — what a baseline or a debug read counts. */
  counts(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const table of this.spec.tables) {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS n FROM ${quoteDbIdent(table.name)}`)
        .get() as { n: bigint | number }
      out[table.name] = Number(row.n)
    }
    return out
  }
}

function withIfMissing(sql: string, what: "TABLE" | "INDEX"): string {
  const match = sql.match(
    new RegExp(`^CREATE\\s+(UNIQUE\\s+)?${what}\\s+`, "i"),
  )
  if (
    !match ||
    /^CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i.test(sql)
  ) {
    return sql
  }
  return `${sql.slice(0, match[0].length)}IF NOT EXISTS ${sql.slice(match[0].length)}`
}

function oversized(value: DbValue | undefined): boolean {
  if (typeof value === "string") {
    return byteLength(value) > PLUGIN_DB_VALUE_MAX_BYTES
  }
  return value instanceof Uint8Array
    ? value.byteLength > PLUGIN_DB_VALUE_MAX_BYTES
    : false
}

function defaultLiteral(value: string | number | boolean | null): string {
  if (value === null) return "NULL"
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL"
  }
  if (typeof value === "boolean") return value ? "1" : "0"
  return `'${value.replace(/'/g, "''")}'`
}

// The definition a mirror adds an existing column by, rebuilt from what
// SQLite reports about it.
function columnDef(info: ColumnInfo): string {
  return [
    quoteDbIdent(info.name),
    info.type.toUpperCase(),
    info.notnull ? "NOT NULL" : "",
    info.dflt_value !== null ? `DEFAULT ${info.dflt_value}` : "",
  ]
    .filter(Boolean)
    .join(" ")
}
