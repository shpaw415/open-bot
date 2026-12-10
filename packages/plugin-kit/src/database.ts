/**
 * Plugin database — `dashboard.database`.
 *
 * A plugin declares its tables (columns, primary key, indexes). The control
 * plane owns the server copy as one SQLite file per user and plugin, and
 * every dashboard frame keeps a mirror in the browser's own SQLite. A write
 * is a transaction on the server copy; the row images it produces are
 * appended to a log that each mirror replays in order. Every copy therefore
 * reaches the same rows whoever wrote them (a frame, the page server,
 * another tab) and however nondeterministic the SQL — random(), clock
 * functions and rowids are evaluated once, on the server.
 *
 * This module is the one contract both engines share: the schema, the SQL
 * screen, the wire codec and the limits. It is dependency-free on purpose —
 * the control plane's database process and the dashboard's mirror worker
 * both import it.
 */

export const PLUGIN_DB_TYPES = ["text", "integer", "real", "blob", "numeric"]
export const PLUGIN_ACTION_CONTEXTS = ["thread"] as const
export type PluginDbContext = (typeof PLUGIN_ACTION_CONTEXTS)[number]

export type PluginDbType = (typeof PLUGIN_DB_TYPES)[number]

export type PluginDbColumn = {
  name: string
  type: PluginDbType
  // Primary-key column. Key columns are always NOT NULL, and their type is
  // text or integer — the key is what every mirror addresses a row by.
  primaryKey?: boolean
  notNull?: boolean
  unique?: boolean
  // A constant default (a string, a number, a boolean or null) — never an
  // expression.
  default?: string | number | boolean | null
}

export type PluginDbIndex = {
  name: string
  columns: string[]
  unique?: boolean
}

export type PluginDbTable = {
  name: string
  columns: PluginDbColumn[]
  indexes?: PluginDbIndex[]
}

export type PluginDatabase = {
  tables: PluginDbTable[]
}

export const PLUGIN_DB_TABLES_MAX = 32
export const PLUGIN_DB_COLUMNS_MAX = 64
export const PLUGIN_DB_INDEXES_MAX = 16
export const PLUGIN_DB_INDEX_COLUMNS_MAX = 8
export const PLUGIN_DB_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/
/** Longest SQL text accepted for one statement. */
export const PLUGIN_DB_SQL_MAX = 8000
export const PLUGIN_DB_PARAMS_MAX = 64
/** Largest single value (a string's bytes, a blob's bytes). */
export const PLUGIN_DB_VALUE_MAX_BYTES = 64 * 1024
export const PLUGIN_DB_STMTS_MAX = 32
export const PLUGIN_DB_OPS_MAX = 32
/** Rows one read returns at most. */
export const PLUGIN_DB_ROWS_MAX = 1000
/** Log entries one pull returns at most. */
export const PLUGIN_DB_PAGE_MAX = 200
/** Rows one write may change at most — a larger change is split. */
export const PLUGIN_DB_CHANGE_ROWS_MAX = 2000
/** Serialized row images one write may produce at most. */
export const PLUGIN_DB_CHANGE_BYTES_MAX = 1_000_000
/** Log text one pull answers at most (always at least one entry). */
export const PLUGIN_DB_PULL_BYTES_MAX = 4_000_000
/** Log entries kept before the log is rewritten as a baseline. */
export const PLUGIN_DB_LOG_MAX = 2000
/** Rows per entry while a log is rewritten as a baseline. */
export const PLUGIN_DB_BASELINE_CHUNK_ROWS = 500
/** Ceiling of one plugin's database file, in MiB. */
export const PLUGIN_DB_SIZE_MAX_MB = 64
/** One request's budget in the database process; a request past it is
 * killed and answered `plugin_db_timeout`. */
export const PLUGIN_DB_TIMEOUT_MS = 5000

// A value as the engines bind it: what SQLite holds, plus booleans (stored
// as 1/0) and 64-bit integers.
export type DbValue = null | number | bigint | boolean | string | Uint8Array

// The same value on the wire (JSON, or a postMessage): integers past the
// safe range and blobs are tagged so nothing is lost in transit.
export type DbWireValue =
  | null
  | number
  | string
  | { $int: string }
  | { $blob: string }

export type DbStatement = { sql: string; params?: DbValue[] }
export type DbWireStatement = { sql: string; params?: DbWireValue[] }

export type DbStatementResult = {
  changes: number
  lastInsertRowid: DbWireValue
}

export type DbIssue = { path: string; message: string }

const RESERVED_COLUMN_NAMES = new Set(["rowid", "oid", "_rowid_"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * Validate a `dashboard.database` declaration. Every issue lands in
 * `issues` under `path`; returns whether the shape was a usable object.
 */
export function validatePluginDatabase(
  input: unknown,
  path: string,
  issues: DbIssue[],
): boolean {
  if (!isRecord(input)) {
    issues.push({ path, message: "dashboard.database must be an object" })
    return false
  }
  const tables = input.tables
  if (!Array.isArray(tables)) {
    issues.push({
      path: `${path}.tables`,
      message: "dashboard.database.tables must be a list",
    })
    return false
  }
  if (tables.length === 0 || tables.length > PLUGIN_DB_TABLES_MAX) {
    issues.push({
      path: `${path}.tables`,
      message: `dashboard.database.tables needs 1-${PLUGIN_DB_TABLES_MAX} tables`,
    })
    return false
  }
  const tableNames = new Set<string>()
  const indexNames = new Set<string>()
  for (const [index, table] of tables.entries()) {
    const at = `${path}.tables[${index}]`
    if (!isRecord(table)) {
      issues.push({ path: at, message: "table must be an object" })
      continue
    }
    const name = typeof table.name === "string" ? table.name : ""
    if (
      !name ||
      !PLUGIN_DB_NAME_PATTERN.test(name) ||
      name.startsWith("sqlite")
    ) {
      issues.push({
        path: `${at}.name`,
        message:
          "table.name must be lowercase letters, digits and underscores, starting with a letter (max 40, not sqlite*)",
      })
      continue
    }
    if (tableNames.has(name)) {
      issues.push({ path: `${at}.name`, message: `duplicate table: ${name}` })
      continue
    }
    tableNames.add(name)
    const columns = table.columns
    if (!Array.isArray(columns)) {
      issues.push({
        path: `${at}.columns`,
        message: "table.columns must be a list",
      })
      continue
    }
    if (columns.length === 0 || columns.length > PLUGIN_DB_COLUMNS_MAX) {
      issues.push({
        path: `${at}.columns`,
        message: `table.columns needs 1-${PLUGIN_DB_COLUMNS_MAX} columns`,
      })
      continue
    }
    const columnNames = new Set<string>()
    let keys = 0
    for (const [columnIndex, column] of columns.entries()) {
      const columnPath = `${at}.columns[${columnIndex}]`
      if (!isRecord(column)) {
        issues.push({ path: columnPath, message: "column must be an object" })
        continue
      }
      const columnName = typeof column.name === "string" ? column.name : ""
      if (
        !columnName ||
        !PLUGIN_DB_NAME_PATTERN.test(columnName) ||
        RESERVED_COLUMN_NAMES.has(columnName)
      ) {
        issues.push({
          path: `${columnPath}.name`,
          message:
            "column.name must be lowercase letters, digits and underscores, starting with a letter (max 40; rowid, oid and _rowid_ are reserved)",
        })
        continue
      }
      if (columnNames.has(columnName)) {
        issues.push({
          path: `${columnPath}.name`,
          message: `duplicate column: ${columnName}`,
        })
        continue
      }
      columnNames.add(columnName)
      if (!PLUGIN_DB_TYPES.includes(column.type as PluginDbType)) {
        issues.push({
          path: `${columnPath}.type`,
          message: `column.type must be one of ${PLUGIN_DB_TYPES.join(", ")}`,
        })
      }
      for (const flag of ["primaryKey", "notNull", "unique"] as const) {
        if (column[flag] !== undefined && typeof column[flag] !== "boolean") {
          issues.push({
            path: `${columnPath}.${flag}`,
            message: `column.${flag} must be a boolean`,
          })
        }
      }
      if (column.primaryKey === true) {
        keys++
        if (column.type !== "text" && column.type !== "integer") {
          issues.push({
            path: `${columnPath}.type`,
            message:
              "a primary-key column is text or integer — mirrors address rows by their key",
          })
        }
      }
      const fallback = column.default
      if (
        fallback !== undefined &&
        fallback !== null &&
        typeof fallback !== "string" &&
        typeof fallback !== "number" &&
        typeof fallback !== "boolean"
      ) {
        issues.push({
          path: `${columnPath}.default`,
          message:
            "column.default is a constant: a string, a number, a boolean or null",
        })
      } else if (
        typeof fallback === "string" &&
        (fallback.length > 1024 || hasControlChar(fallback))
      ) {
        issues.push({
          path: `${columnPath}.default`,
          message:
            "column.default is at most 1024 characters on one line (no control characters)",
        })
      } else if (typeof fallback === "number" && !Number.isFinite(fallback)) {
        issues.push({
          path: `${columnPath}.default`,
          message: "column.default must be a finite number",
        })
      }
    }
    if (keys === 0) {
      issues.push({
        path: at,
        message: "table needs a primary key: mark a column primaryKey",
      })
    }
    const indexes = table.indexes
    if (indexes === undefined) continue
    if (!Array.isArray(indexes)) {
      issues.push({
        path: `${at}.indexes`,
        message: "table.indexes must be a list",
      })
      continue
    }
    if (indexes.length > PLUGIN_DB_INDEXES_MAX) {
      issues.push({
        path: `${at}.indexes`,
        message: `table.indexes is limited to ${PLUGIN_DB_INDEXES_MAX} entries`,
      })
    }
    for (const [position, entry] of indexes.entries()) {
      const entryPath = `${at}.indexes[${position}]`
      if (!isRecord(entry)) {
        issues.push({ path: entryPath, message: "index must be an object" })
        continue
      }
      const entryName = typeof entry.name === "string" ? entry.name : ""
      if (!entryName || !PLUGIN_DB_NAME_PATTERN.test(entryName)) {
        issues.push({
          path: `${entryPath}.name`,
          message:
            "index.name must be lowercase letters, digits and underscores, starting with a letter (max 40)",
        })
      } else if (indexNames.has(entryName) || tableNames.has(entryName)) {
        issues.push({
          path: `${entryPath}.name`,
          message: `duplicate index name: ${entryName}`,
        })
      } else {
        indexNames.add(entryName)
      }
      const on = entry.columns
      if (!Array.isArray(on) || on.length === 0) {
        issues.push({
          path: `${entryPath}.columns`,
          message: "index.columns needs at least one column",
        })
        continue
      }
      if (on.length > PLUGIN_DB_INDEX_COLUMNS_MAX) {
        issues.push({
          path: `${entryPath}.columns`,
          message: `index.columns is limited to ${PLUGIN_DB_INDEX_COLUMNS_MAX} columns`,
        })
      }
      const seen = new Set<string>()
      for (const [which, column] of on.entries()) {
        if (typeof column !== "string") {
          issues.push({
            path: `${entryPath}.columns[${which}]`,
            message: "index column is a column name",
          })
        } else if (!columnNames.has(column)) {
          issues.push({
            path: `${entryPath}.columns[${which}]`,
            message: `unknown index column: ${column}`,
          })
        } else if (seen.has(column)) {
          issues.push({
            path: `${entryPath}.columns[${which}]`,
            message: `duplicate index column: ${column}`,
          })
        } else {
          seen.add(column)
        }
      }
      if (entry.unique !== undefined && typeof entry.unique !== "boolean") {
        issues.push({
          path: `${entryPath}.unique`,
          message: "index.unique must be a boolean",
        })
      }
    }
  }
  return true
}

/** Names of a table's primary-key columns, in declaration order. */
export function pluginDbPkColumns(table: PluginDbTable): string[] {
  return table.columns
    .filter((column) => column.primaryKey)
    .map((column) => column.name)
}

/** A double-quoted SQLite identifier, for a validated name. */
export function quoteDbIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function literal(value: string | number | boolean | null): string {
  if (value === null) return "NULL"
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL"
  }
  if (typeof value === "boolean") return value ? "1" : "0"
  return `'${value.replace(/'/g, "''")}'`
}

function schemaLiteral(name: string): string {
  return `'${name.replace(/'/g, "''")}'`
}

/**
 * The statement that creates one declared table (`IF NOT EXISTS`): its
 * columns in order, key columns NOT NULL, a single key inline and a
 * composite one as a table constraint.
 */
export function pluginDbTableDdl(table: PluginDbTable): string {
  const keys = pluginDbPkColumns(table)
  const defs: string[] = []
  for (const column of table.columns) {
    const pieces = [
      quoteDbIdent(column.name),
      column.type.toUpperCase(),
      column.primaryKey && keys.length === 1 ? "PRIMARY KEY" : "",
      // A key column can never hold NULL: mirrors address rows by it.
      column.primaryKey || column.notNull ? "NOT NULL" : "",
      column.unique ? "UNIQUE" : "",
      column.default !== undefined ? `DEFAULT ${literal(column.default)}` : "",
    ]
    defs.push(pieces.filter(Boolean).join(" "))
  }
  if (keys.length > 1) {
    defs.push(`PRIMARY KEY (${keys.map(quoteDbIdent).join(", ")})`)
  }
  return `CREATE TABLE IF NOT EXISTS ${quoteDbIdent(table.name)} (${defs.join(", ")})`
}

/** The statements that create one declared table's indexes, in order. */
export function pluginDbIndexDdl(table: PluginDbTable): string[] {
  return (table.indexes ?? []).map(
    (index) =>
      `CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quoteDbIdent(
        index.name,
      )} ON ${quoteDbIdent(table.name)} (${index.columns
        .map(quoteDbIdent)
        .join(", ")})`,
  )
}

/** Every table then every index of the declared schema, each `IF NOT
 * EXISTS`. */
export function pluginDbDdl(spec: PluginDatabase): string[] {
  return spec.tables.flatMap((table) => [
    pluginDbTableDdl(table),
    ...pluginDbIndexDdl(table),
  ])
}

// The platform's own tables, on the server copy only. `_ob_log` is the
// ordered record every mirror replays; `_ob_pending` collects what one
// write changed while its triggers fire; `_ob_meta` holds the log's own
// bookkeeping (how many baseline entries it starts with).
export const PLUGIN_DB_PLATFORM_DDL = [
  'CREATE TABLE IF NOT EXISTS "_ob_log" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "op_id" TEXT NOT NULL UNIQUE, "actor" TEXT NOT NULL, "changes" TEXT NOT NULL, "result" TEXT, "at" INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS "_ob_pending" ("n" INTEGER PRIMARY KEY, "tbl" TEXT NOT NULL, "op" TEXT NOT NULL, "rid" INTEGER, "key" TEXT)',
  'CREATE TABLE IF NOT EXISTS "_ob_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)',
]

// A primary-key value as the wire encodes it: text stays itself, an
// integer is a JSON number inside the safe range and a tagged string past
// it — a mirror must read the exact integer, not a rounded double.
function keyExpr(owner: string, column: string): string {
  const ref = `${owner}.${quoteDbIdent(column)}`
  return (
    `CASE typeof(${ref}) WHEN 'integer' THEN CASE WHEN abs(${ref}) > 9007199254740991 ` +
    `THEN json_object('$int', CAST(${ref} AS TEXT)) ELSE ${ref} END ELSE ${ref} END`
  )
}

/**
 * The statements that make every write record itself: per declared table,
 * after-insert/update/delete triggers append the affected row — its rowid,
 * read back once the write is done — and, when a key changes or a row goes
 * away, the key that left. The platform owns the schema, so no
 * plugin-defined trigger can stand between a write and its record.
 */
export function pluginDbTriggers(spec: PluginDatabase): string[] {
  const out: string[] = []
  const pending = `"tbl","op","rid"`
  for (const table of spec.tables) {
    const name = quoteDbIdent(table.name)
    const literalName = schemaLiteral(table.name)
    const keys = pluginDbPkColumns(table)
    const oldKey = `json_array(${keys
      .map((column) => keyExpr("OLD", column))
      .join(", ")})`
    const keyChanged = keys
      .map(
        (column) =>
          `OLD.${quoteDbIdent(column)} IS NOT NEW.${quoteDbIdent(column)}`,
      )
      .join(" OR ")
    const trigger = (suffix: string, on: string, body: string) =>
      `CREATE TRIGGER IF NOT EXISTS "_ob_${suffix}_${table.name}" ${on} ${name} BEGIN ${body} END`
    out.push(
      trigger(
        "ai",
        "AFTER INSERT ON",
        `INSERT INTO "_ob_pending"(${pending}) VALUES (${literalName},'u',NEW.rowid);`,
      ),
      trigger(
        "au",
        "AFTER UPDATE ON",
        `INSERT INTO "_ob_pending"(${pending}) VALUES (${literalName},'u',NEW.rowid); ` +
          `INSERT INTO "_ob_pending"("tbl","op","key") SELECT ${literalName},'k',${oldKey} WHERE ${keyChanged};`,
      ),
      trigger(
        "ad",
        "AFTER DELETE ON",
        `INSERT INTO "_ob_pending"("tbl","op","key") VALUES (${literalName},'d',${oldKey});`,
      ),
    )
  }
  return out
}

// ---- Wire codec ----------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  let text = ""
  const step = 0x8000
  for (let at = 0; at < bytes.length; at += step) {
    text += String.fromCharCode(...bytes.subarray(at, at + step))
  }
  return btoa(text)
}

function base64ToBytes(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null
  const decoded = atob(text)
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i)
  }
  return bytes
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)

/** An engine value onto the wire. */
export function encodeDbValue(value: DbValue | undefined): DbWireValue {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "bigint") {
    return value >= SAFE_MIN && value <= SAFE_MAX
      ? Number(value)
      : { $int: value.toString() }
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === "string") return value
  return { $blob: bytesToBase64(value) }
}

/**
 * A wire value into an engine value, or an error saying why it is not one.
 * Objects the codec does not tag are refused — nothing else crosses.
 */
export function decodeDbValue(
  value: unknown,
): { ok: true; value: DbValue } | { ok: false; error: string } {
  if (value === null) return { ok: true, value: null }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { ok: true, value }
      : { ok: false, error: "a value is not a finite number" }
  }
  if (typeof value === "boolean") return { ok: true, value: value ? 1 : 0 }
  if (typeof value === "string") {
    return byteLength(value) <= PLUGIN_DB_VALUE_MAX_BYTES
      ? { ok: true, value }
      : {
          ok: false,
          error: `a value is larger than ${PLUGIN_DB_VALUE_MAX_BYTES} bytes`,
        }
  }
  if (typeof value === "bigint") {
    return { ok: true, value }
  }
  if (value instanceof Uint8Array) {
    return value.byteLength <= PLUGIN_DB_VALUE_MAX_BYTES
      ? { ok: true, value }
      : {
          ok: false,
          error: `a value is larger than ${PLUGIN_DB_VALUE_MAX_BYTES} bytes`,
        }
  }
  if (isRecord(value) && Object.keys(value).length === 1) {
    if ("$int" in value) {
      const text = value.$int
      if (typeof text !== "string" || !/^-?\d{1,19}$/.test(text)) {
        return { ok: false, error: "an integer value is malformed" }
      }
      try {
        return { ok: true, value: BigInt(text) }
      } catch {
        return { ok: false, error: "an integer value is malformed" }
      }
    }
    if ("$blob" in value) {
      const text = value.$blob
      if (typeof text !== "string") {
        return { ok: false, error: "a blob value is malformed" }
      }
      const bytes = base64ToBytes(text)
      if (!bytes || bytes.byteLength > PLUGIN_DB_VALUE_MAX_BYTES) {
        return {
          ok: false,
          error: `a blob value is malformed or larger than ${PLUGIN_DB_VALUE_MAX_BYTES} bytes`,
        }
      }
      return { ok: true, value: bytes }
    }
  }
  return { ok: false, error: "a value is not a supported type" }
}

/** An engine statement onto the wire. */
export function encodeDbStatement(stmt: DbStatement): DbWireStatement {
  return {
    sql: stmt.sql,
    ...(stmt.params ? { params: stmt.params.map(encodeDbValue) } : {}),
  }
}

/**
 * A statement off the wire: one `sql` text and at most
 * PLUGIN_DB_PARAMS_MAX values. The SQL itself is screened apart (a read or
 * a write, by the caller); a string is returned when the shape is wrong.
 */
export function parseDbStatement(raw: unknown): DbStatement | string {
  if (!isRecord(raw)) return "a statement is an object"
  const sql = raw.sql
  if (typeof sql !== "string" || sql.trim().length === 0) {
    return "a statement needs an sql text"
  }
  if (sql.length > PLUGIN_DB_SQL_MAX) {
    return `a statement is longer than ${PLUGIN_DB_SQL_MAX} characters`
  }
  const params: DbValue[] = []
  if (raw.params !== undefined) {
    if (!Array.isArray(raw.params)) return "statement.params must be a list"
    if (raw.params.length > PLUGIN_DB_PARAMS_MAX) {
      return `a statement takes at most ${PLUGIN_DB_PARAMS_MAX} params`
    }
    for (const item of raw.params) {
      const decoded = decodeDbValue(item)
      if (!decoded.ok) return decoded.error
      params.push(decoded.value)
    }
  }
  return { sql, ...(params.length ? { params } : {}) }
}

// ---- SQL screen ----------------------------------------------------------

type SqlKind = "word" | "punct" | "value"
type SqlToken = { text: string; kind: SqlKind }

/**
 * Split SQL into words (unquoted identifiers and keywords), punctuation
 * (one character each) and values — string literals, quoted names and
 * bracketed names, each one token; comments are dropped. Null when a
 * literal or a comment is left open: such text is not screened, it is
 * refused.
 */
export function tokenizeSql(sql: string): SqlToken[] | null {
  const out: SqlToken[] = []
  const n = sql.length
  let i = 0
  while (i < n) {
    const ch = sql.charAt(i)
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === "-" && sql.charAt(i + 1) === "-") {
      const end = sql.indexOf("\n", i + 2)
      if (end === -1) break
      i = end + 1
      continue
    }
    if (ch === "/" && sql.charAt(i + 1) === "*") {
      const end = sql.indexOf("*/", i + 2)
      if (end === -1) return null
      i = end + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      let text = ""
      i++
      for (;;) {
        if (i >= n) return null
        const at = sql.charAt(i)
        if (at === ch) {
          if (sql.charAt(i + 1) === ch) {
            text += ch
            i += 2
            continue
          }
          i++
          break
        }
        text += at
        i++
      }
      out.push({ text, kind: "value" })
      continue
    }
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1)
      if (end === -1) return null
      out.push({ text: sql.slice(i + 1, end), kind: "value" })
      i = end + 1
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1
      while (end < n && /[A-Za-z0-9_$]/.test(sql.charAt(end))) end++
      out.push({ text: sql.slice(i, end), kind: "word" })
      i = end
      continue
    }
    out.push({ text: ch, kind: "punct" })
    i++
  }
  return out
}

const STATEMENT_HEADS = ["SELECT", "INSERT", "UPDATE", "DELETE", "REPLACE"]
const WRITE_HEADS = ["INSERT", "UPDATE", "DELETE", "REPLACE"]
const WRITE_STARTS = new Set(["WITH", ...WRITE_HEADS])
// Words that reach past a statement's own rows: pragmas, the file, the
// schema. All reserved in SQLite, so none is a plain column name.
const FORBIDDEN_WORDS = new Set([
  "PRAGMA",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "CREATE",
  "DROP",
  "ALTER",
  "REINDEX",
  "ANALYZE",
])

const upper = (token: SqlToken | undefined) =>
  token?.kind === "word" ? token.text.toUpperCase() : ""

/**
 * Where a statement begins and what it is. The head is the first
 * top-level SELECT/INSERT/UPDATE/DELETE/REPLACE — after any WITH clause
 * (a CTE named `replace` is skipped: it is followed by AS). `multi` says
 * a second statement follows the first semicolon.
 */
export function dbSqlHead(tokens: SqlToken[]): {
  head: string | null
  index: number
  multi: boolean
} {
  let depth = 0
  let head: string | null = null
  let index = -1
  let closed = false
  let multi = false
  for (const [at, token] of tokens.entries()) {
    if (token.kind === "word" && closed) multi = true
    if (token.kind === "punct") {
      if (token.text === "(") depth++
      else if (token.text === ")") depth--
      else if (token.text === ";") {
        closed = true
        continue
      }
    }
    if (depth !== 0 || head !== null || token.kind !== "word") continue
    const word = token.text.toUpperCase()
    if (!STATEMENT_HEADS.includes(word)) continue
    if (word === "REPLACE" && upper(tokens[at + 1]) === "AS") {
      continue
    }
    head = word
    index = at
  }
  return { head, index, multi }
}

function forbiddenWord(tokens: SqlToken[]): string | null {
  for (const token of tokens) {
    if (
      token.kind === "word" &&
      FORBIDDEN_WORDS.has(token.text.toUpperCase())
    ) {
      return `a statement may not use ${token.text.toUpperCase()}`
    }
  }
  return null
}

/**
 * Whether `sql` is one read statement. Null when it is; else the reason it
 * is not — a write, a second statement, a pragma or anything that touches
 * more than rows.
 */
export function screenDbRead(sql: string): string | null {
  if (sql.length > PLUGIN_DB_SQL_MAX) {
    return `a statement is longer than ${PLUGIN_DB_SQL_MAX} characters`
  }
  const tokens = tokenizeSql(sql)
  if (!tokens) return "a statement has an unterminated literal or comment"
  const first = upper(tokens[0])
  if (first !== "SELECT" && first !== "WITH") {
    return "a read starts with SELECT or WITH"
  }
  const { head, multi } = dbSqlHead(tokens)
  if (multi) return "one statement at a time"
  if (head !== "SELECT") return "a read is a SELECT, not a write"
  return forbiddenWord(tokens)
}

/**
 * Whether `sql` is one write statement aimed at a declared table. `target`
 * is that table, in its declared spelling, and `kind` what the statement
 * does to it; `error` says why it may not run.
 */
export function screenDbWrite(
  sql: string,
  tables: Iterable<string>,
):
  | { target: string; kind: "insert" | "update" | "delete" }
  | { error: string } {
  if (sql.length > PLUGIN_DB_SQL_MAX) {
    return {
      error: `a statement is longer than ${PLUGIN_DB_SQL_MAX} characters`,
    }
  }
  const tokens = tokenizeSql(sql)
  if (!tokens)
    return { error: "a statement has an unterminated literal or comment" }
  if (!WRITE_STARTS.has(upper(tokens[0]))) {
    return {
      error: "a write starts with INSERT, REPLACE, UPDATE, DELETE or WITH",
    }
  }
  const { head, index, multi } = dbSqlHead(tokens)
  if (multi) return { error: "one statement at a time" }
  if (!head || !WRITE_HEADS.includes(head) || index < 0) {
    return { error: "a write is an INSERT, REPLACE, UPDATE or DELETE" }
  }
  const forbidden = forbiddenWord(tokens)
  if (forbidden) return { error: forbidden }
  // INSERT [OR …] INTO t / REPLACE [OR …] INTO t / UPDATE [OR …] t /
  // DELETE FROM t: the table is the first name after the clause.
  let at = index + 1
  if (upper(tokens[at]) === "OR") at += 2
  if (head === "INSERT" || head === "REPLACE" || head === "DELETE") {
    const wanted = head === "DELETE" ? "FROM" : "INTO"
    if (upper(tokens[at]) !== wanted) {
      return { error: `a write is missing ${wanted}` }
    }
    at++
  }
  const name = tokens[at]
  if (!name?.text) return { error: "a write names the table it changes" }
  const next = tokens[at + 1]
  if (next?.kind === "punct" && next.text === ".") {
    return { error: "a write names its table without a schema prefix" }
  }
  const wanted = name.text.toLowerCase()
  for (const table of tables) {
    if (table === wanted) {
      return {
        target: table,
        kind:
          head === "UPDATE"
            ? "update"
            : head === "DELETE"
              ? "delete"
              : "insert",
      }
    }
  }
  return { error: `no declared table is named ${name.text}` }
}

// ---- Change log ----------------------------------------------------------

/** A row as it stands: its key and every column. */
export type DbUpsert = {
  o: "u"
  t: string
  k: DbWireValue[]
  r: Record<string, DbWireValue>
}

/** A row that left: its key. */
export type DbDelete = { o: "d"; t: string; k: DbWireValue[] }

/** A table emptied — a baseline starts with one per table. */
export type DbClear = { o: "c"; t: string }

/** One row's verdict in the log, as every mirror reads it. */
export type DbChange = DbUpsert | DbDelete | DbClear

export type DbLogEntry = {
  seq: number
  opId: string
  actor: string
  changes: DbChange[]
}

/** A read's answer as the wire carries it. */
export type DbQueryResult = {
  columns: string[]
  rows: DbWireValue[][]
}

/** A column as the server copy holds it, with the definition a mirror adds it by. */
export type DbSchemaColumn = { name: string; def: string }
export type DbSchemaTable = {
  name: string
  // The CREATE TABLE text SQLite keeps, `IF NOT EXISTS` restored: a fresh
  // mirror runs it as is.
  sql: string
  columns: DbSchemaColumn[]
  key: string[]
}
/** The schema as the server copy holds it — what a mirror makes itself equal to. */
export type DbSchema = { tables: DbSchemaTable[]; indexes: string[] }

/** `GET …/state`: the schema, the log's newest entry and where it starts. */
export type DbState = { schema: DbSchema; cursor: number; floor: number }

/** `GET …/pull`: log entries after a cursor, oldest first. */
export type DbLogPage = { entries: DbLogEntry[]; cursor: number; more: boolean }

/** `POST …/push`: what became of each op. */
export type DbPushedOp = {
  opId: string
  seq: number
  results: DbStatementResult[]
  // The log already held this op id: nothing ran, these are its results.
  duplicate: boolean
}
export type DbPushed = { applied: DbPushedOp[]; cursor: number }

/** A mirror writes a row back as it stands: the key columns decide which. */
export function pluginDbUpsertSql(table: string, columns: string[]): string {
  return `INSERT OR REPLACE INTO ${quoteDbIdent(table)} (${columns
    .map(quoteDbIdent)
    .join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
}

/** A mirror drops a row by its key (`IS`: a key that happens to be NULL
 * still matches). */
export function pluginDbDeleteSql(table: string, key: string[]): string {
  return `DELETE FROM ${quoteDbIdent(table)} WHERE ${key
    .map((column) => `${quoteDbIdent(column)} IS ?`)
    .join(" AND ")}`
}

/** A baseline empties a table before it writes the rows that exist. */
export function pluginDbClearSql(table: string): string {
  return `DELETE FROM ${quoteDbIdent(table)}`
}
