import {
  type DbLogEntry,
  type DbSchema,
  type DbValue,
  type DbWireValue,
  decodeDbValue,
  PLUGIN_DB_ROWS_MAX,
  pluginDbClearSql,
  pluginDbDeleteSql,
  pluginDbUpsertSql,
  quoteDbIdent,
  screenDbRead,
} from "../../../packages/plugin-kit/src/database"

/**
 * The browser's copy of a plugin database (`dashboard.database`) — the
 * mirror. The control plane owns the server copy and its log
 * (apps/control/src/plugin-db-engine.ts); a mirror holds the rows that log
 * produces by replaying it in order, in the browser's own SQLite. It is
 * written by the log alone: a page reads it, and its writes go to the
 * server, which answers them once every mirror can hold them.
 */

/** The SQL a mirror runs on — the browser worker's wa-sqlite, or bun:sqlite in a test. */
export type MirrorSql = {
  /** One statement that returns no rows. */
  run(sql: string, params?: DbValue[]): Promise<void>
  /** At most `limit` rows of one read, as objects. */
  rows(
    sql: string,
    params: DbValue[] | undefined,
    limit: number,
  ): Promise<Record<string, DbValue>[]>
}

export class MirrorError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "MirrorError"
  }
}

function bind(value: DbWireValue): DbValue {
  const decoded = decodeDbValue(value)
  if (!decoded.ok) throw new MirrorError("plugin_db_log", decoded.error)
  return decoded.value
}

export class PluginDbMirror {
  /** The newest log entry applied. */
  cursor = 0
  // Key column names per table, as the server declared them.
  private keys = new Map<string, string[]>()

  constructor(private sql: MirrorSql) {}

  // The mirror keeps its own place in the log: a reload resumes there.
  async init(): Promise<number> {
    await this.sql.run(
      'CREATE TABLE IF NOT EXISTS "_ob_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)',
    )
    const rows = await this.sql.rows(
      'SELECT "value" FROM "_ob_meta" WHERE "key" = ?',
      ["cursor"],
      1,
    )
    this.cursor = Number(rows[0]?.value ?? 0) || 0
    return this.cursor
  }

  /**
   * Make the mirror's tables equal to the server's: a table it lacks is
   * created by the server's own statement, a column it lacks is added —
   * the same step the server took. The schema is the control plane's,
   * answered to the dashboard's session: trusted as any other API answer.
   */
  async ensureSchema(schema: DbSchema): Promise<void> {
    for (const table of schema.tables) {
      const present = new Set(
        (
          await this.sql.rows(
            `PRAGMA table_info(${quoteDbIdent(table.name)})`,
            [],
            256,
          )
        ).map((row) => String(row.name).toLowerCase()),
      )
      if (!table.sql)
        throw new MirrorError(
          "plugin_db_schema",
          `no statement for ${table.name}`,
        )
      if (present.size === 0) {
        await this.sql.run(table.sql)
      } else {
        for (const column of table.columns) {
          if (present.has(column.name.toLowerCase())) continue
          await this.sql.run(
            `ALTER TABLE ${quoteDbIdent(table.name)} ADD COLUMN ${column.def}`,
          )
        }
      }
      this.keys.set(table.name, [...table.key])
    }
    for (const index of schema.indexes) await this.sql.run(index)
  }

  knows(table: string): boolean {
    return this.keys.has(table)
  }

  /** Replay log entries, oldest first; returns the cursor reached. */
  async apply(entries: DbLogEntry[]): Promise<number> {
    if (entries.length === 0) return this.cursor
    await this.sql.run("BEGIN")
    try {
      for (const entry of entries) {
        for (const change of entry.changes) {
          try {
            await this.replay(change)
          } catch (error) {
            // A statement SQLite could not run is the schema behind the
            // log (a table or column the server has and this mirror has
            // not taken yet): named so the owner takes the server's schema
            // and replays the same page.
            if (error instanceof MirrorError) throw error
            throw new MirrorError(
              "plugin_db_schema",
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        this.cursor = entry.seq
      }
      await this.sql.run(
        'INSERT INTO "_ob_meta" ("key","value") VALUES (\'cursor\', ?) ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"',
        [String(this.cursor)],
      )
      await this.sql.run("COMMIT")
    } catch (error) {
      try {
        await this.sql.run("ROLLBACK")
      } catch {
        // the failed statement already ended the transaction
      }
      throw error
    }
    return this.cursor
  }

  private async replay(change: DbLogEntry["changes"][number]) {
    const key = this.keys.get(change.t)
    if (!key) {
      throw new MirrorError(
        "plugin_db_schema",
        `the log names a table this mirror does not hold: ${change.t}`,
      )
    }
    if (change.o === "c") {
      await this.sql.run(pluginDbClearSql(change.t))
    } else if (change.o === "d") {
      await this.sql.run(pluginDbDeleteSql(change.t, key), change.k.map(bind))
    } else {
      const columns = Object.keys(change.r)
      if (columns.length === 0) return
      await this.sql.run(
        pluginDbUpsertSql(change.t, columns),
        columns.map((column) => bind(change.r[column] as DbWireValue)),
      )
    }
  }

  /** One read against the mirror; at most PLUGIN_DB_ROWS_MAX rows. */
  async query(
    sqlText: string,
    params: DbValue[] = [],
    limit = PLUGIN_DB_ROWS_MAX,
  ): Promise<Record<string, DbValue>[]> {
    const refused = screenDbRead(sqlText)
    if (refused) throw new MirrorError("plugin_db_sql", refused)
    return this.sql.rows(
      sqlText,
      params,
      Math.min(
        PLUGIN_DB_ROWS_MAX,
        Math.max(1, Math.floor(limit) || PLUGIN_DB_ROWS_MAX),
      ),
    )
  }
}
