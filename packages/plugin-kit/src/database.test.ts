import { describe, expect, test } from "bun:test"
import {
  byteLength,
  decodeDbValue,
  encodeDbValue,
  type PluginDatabase,
  type PluginDbTable,
  pluginDbDdl,
  pluginDbDeleteSql,
  pluginDbPkColumns,
  pluginDbTriggers,
  pluginDbUpsertSql,
  screenDbRead,
  screenDbWrite,
  tokenizeSql,
  validatePluginDatabase,
} from "./database"

const spec: PluginDatabase = {
  tables: [
    {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "it's" },
        { name: "n", type: "integer", unique: true },
        { name: "done", type: "integer", default: false },
        { name: "data", type: "blob" },
        { name: "ratio", type: "real", default: null },
      ],
      indexes: [{ name: "notes_n", columns: ["n", "body"], unique: true }],
    },
    {
      name: "tags",
      columns: [
        { name: "note", type: "text", primaryKey: true },
        { name: "tag", type: "text", primaryKey: true },
      ],
    },
  ],
}

const issuesOf = (input: unknown) => {
  const issues: { path: string; message: string }[] = []
  validatePluginDatabase(input, "dashboard.database", issues)
  return issues.map((issue) => issue.message).join("\n")
}

describe("plugin database declaration", () => {
  test("accepts keyed tables and derives their key columns", () => {
    expect(issuesOf(spec)).toBe("")
    expect(pluginDbPkColumns(spec.tables[0] as PluginDbTable)).toEqual(["id"])
    expect(pluginDbPkColumns(spec.tables[1] as PluginDbTable)).toEqual([
      "note",
      "tag",
    ])
  })

  test("refuses what mirrors cannot address a row by", () => {
    expect(issuesOf(null)).toContain("must be an object")
    expect(issuesOf({ tables: "notes" })).toContain("must be a list")
    expect(issuesOf({ tables: [] })).toContain("needs 1-32 tables")
    expect(
      issuesOf({
        tables: [{ name: "t", columns: [{ name: "a", type: "text" }] }],
      }),
    ).toContain("needs a primary key")
    expect(
      issuesOf({
        tables: [
          {
            name: "t",
            columns: [{ name: "a", type: "real", primaryKey: true }],
          },
        ],
      }),
    ).toContain("a primary-key column is text or integer")
    expect(
      issuesOf({
        tables: [
          {
            name: "t",
            columns: [{ name: "a", type: "text", primaryKey: true }],
          },
          {
            name: "t",
            columns: [{ name: "a", type: "text", primaryKey: true }],
          },
        ],
      }),
    ).toContain("duplicate table: t")
    expect(
      issuesOf({
        tables: [
          {
            name: "t",
            columns: [{ name: "Bad", type: "text", primaryKey: true }],
          },
        ],
      }),
    ).toContain("column.name must be")
    expect(
      issuesOf({
        tables: [
          {
            name: "t",
            columns: [{ name: "a", type: "text", primaryKey: true }],
            indexes: [{ name: "t_ix", columns: ["zzz"] }],
          },
        ],
      }),
    ).toContain("unknown index column: zzz")
  })

  test("derives the same schema text for the server and every mirror", () => {
    expect(pluginDbDdl(spec)).toEqual([
      'CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY NOT NULL, "body" TEXT NOT NULL DEFAULT \'it\'\'s\', "n" INTEGER UNIQUE, "done" INTEGER DEFAULT 0, "data" BLOB, "ratio" REAL DEFAULT NULL)',
      'CREATE UNIQUE INDEX IF NOT EXISTS "notes_n" ON "notes" ("n", "body")',
      'CREATE TABLE IF NOT EXISTS "tags" ("note" TEXT NOT NULL, "tag" TEXT NOT NULL, PRIMARY KEY ("note", "tag"))',
    ])
  })

  test("triggers record the row a write touched and the key that left", () => {
    const triggers = pluginDbTriggers(spec)
    expect(triggers).toHaveLength(6)
    expect(triggers[0]).toBe(
      'CREATE TRIGGER IF NOT EXISTS "_ob_ai_notes" AFTER INSERT ON "notes" BEGIN INSERT INTO "_ob_pending"("tbl","op","rid") VALUES (\'notes\',\'u\',NEW.rowid); END',
    )
    // A composite key is one JSON array; an integer past the safe range is
    // a tagged string, so a mirror reads the exact key.
    expect(triggers[4]).toContain(
      `SELECT 'tags','k',json_array(CASE typeof(OLD."note") WHEN 'integer' THEN CASE WHEN abs(OLD."note") > 9007199254740991 THEN json_object('$int', CAST(OLD."note" AS TEXT)) ELSE OLD."note" END ELSE OLD."note" END, CASE typeof(OLD."tag")`,
    )
    expect(triggers[4]).toContain(
      'WHERE OLD."note" IS NOT NEW."note" OR OLD."tag" IS NOT NEW."tag"',
    )
    expect(triggers[4]).toContain("AFTER UPDATE ON")
    expect(triggers[4]).toContain(`VALUES ('tags','u',NEW.rowid)`)
    expect(triggers[5]).toContain('AFTER DELETE ON "tags"')
    // The update trigger's second record is "k" — the key an UPDATE left
    // behind — so a statement's touched rows are counted once.
    expect(triggers[4]).toContain(`VALUES ('tags','u',NEW.rowid)`)
    expect(triggers[5]).toContain(`VALUES ('tags','d',json_array(`)
    expect(triggers[2]).toContain(`VALUES ('notes','d',json_array(`)
    // Every trigger writes the platform table only.
    for (const trigger of triggers) {
      expect(trigger.startsWith('CREATE TRIGGER IF NOT EXISTS "_ob_')).toBe(
        true,
      )
      expect(trigger).toContain('"_ob_pending"')
    }
  })
})

describe("plugin database wire codec", () => {
  test("round-trips every SQLite value", () => {
    const blob = new Uint8Array([0, 1, 2, 255])
    const values = [
      null,
      1,
      -1.5,
      "text",
      true,
      false,
      blob,
      9223372036854775807n,
      42n,
    ]
    const decoded = values.map((value) => {
      const wire = JSON.parse(JSON.stringify(encodeDbValue(value as never)))
      return decodeDbValue(wire)
    })
    expect(decoded[0]).toEqual({ ok: true, value: null })
    expect(decoded[1]).toEqual({ ok: true, value: 1 })
    expect(decoded[2]).toEqual({ ok: true, value: -1.5 })
    expect(decoded[3]).toEqual({ ok: true, value: "text" })
    expect(decoded[4]).toEqual({ ok: true, value: 1 })
    expect(decoded[5]).toEqual({ ok: true, value: 0 })
    expect(decoded[6]).toEqual({ ok: true, value: blob })
    expect(decoded[7]).toEqual({ ok: true, value: 9223372036854775807n })
    // A bigint inside the safe range crosses as a plain number.
    expect(encodeDbValue(42n)).toBe(42)
    expect(encodeDbValue(9223372036854775807n)).toEqual({
      $int: "9223372036854775807",
    })
    expect(encodeDbValue(Number.NaN)).toBeNull()
    expect(byteLength("é")).toBe(2)
  })

  test("refuses what is not a value", () => {
    expect(decodeDbValue(Number.POSITIVE_INFINITY).ok).toBe(false)
    expect(decodeDbValue({ $int: "12x" }).ok).toBe(false)
    expect(decodeDbValue({ $int: 5 }).ok).toBe(false)
    expect(decodeDbValue({ $blob: "not base64!" }).ok).toBe(false)
    expect(decodeDbValue({ other: 1 }).ok).toBe(false)
    expect(decodeDbValue({ $int: "1", extra: 2 }).ok).toBe(false)
    expect(decodeDbValue("x".repeat(64 * 1024 + 1)).ok).toBe(false)
    expect(decodeDbValue(new Uint8Array(64 * 1024 + 1)).ok).toBe(false)
    expect(decodeDbValue(undefined).ok).toBe(false)
    expect(decodeDbValue([]).ok).toBe(false)
  })
})

describe("plugin database SQL screen", () => {
  test("lets reads through and keeps writes out of them", () => {
    expect(screenDbRead("SELECT * FROM notes")).toBeNull()
    expect(
      screenDbRead("select n, count(*) from notes where id = ? group by n"),
    ).toBeNull()
    expect(screenDbRead("WITH x AS (SELECT 1 AS a) SELECT * FROM x")).toBeNull()
    expect(
      screenDbRead(
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT x FROM c",
      ),
    ).toBeNull()
    expect(
      screenDbRead("select replace(body, 'a', 'b') from notes -- ; comment"),
    ).toBeNull()
    expect(screenDbRead("SELECT * FROM notes WHERE body = ';'")).toBeNull()
    expect(
      screenDbRead(
        "SELECT * FROM notes WHERE body = 'insert into t values (1)'",
      ),
    ).toBeNull()
    expect(screenDbRead("SELECT * FROM notes;")).toBeNull()
    expect(screenDbRead('select "create" from notes')).toBeNull()
    expect(screenDbRead("/* insert */ SELECT 1")).toBeNull()
    expect(screenDbRead("SELECT * FROM notes WHERE n = 0x1A")).toBeNull()

    expect(screenDbRead("INSERT INTO notes VALUES (1)")).toContain(
      "a read starts with",
    )
    expect(
      screenDbRead("WITH x AS (SELECT 1) INSERT INTO notes SELECT 1"),
    ).toBe("a read is a SELECT, not a write")
    expect(screenDbRead("DELETE FROM notes")).toContain("a read starts with")
    expect(screenDbRead("SELECT 1; DELETE FROM notes")).toBe(
      "one statement at a time",
    )
    expect(screenDbRead("SELECT 1; -- tail")).toBeNull()
    expect(screenDbRead("PRAGMA table_info(notes)")).toContain(
      "a read starts with",
    )
    expect(
      screenDbRead("SELECT * FROM notes WHERE n = (PRAGMA page_size)"),
    ).toContain("may not use PRAGMA")
    expect(
      screenDbRead("ATTACH DATABASE '/data/open-bot.sqlite' AS x"),
    ).toContain("a read starts with")
    expect(screenDbRead("SELECT load_extension('/tmp/x')")).toBeNull()
    expect(screenDbRead("SELECT 'unterminated")).toContain("unterminated")
    expect(screenDbRead("SELECT 1 /* open")).toContain("unterminated")
    expect(screenDbRead("VACUUM")).toContain("a read starts with")
    expect(screenDbRead("")).toContain("a read starts with")
    expect(screenDbRead("SELECT 'x'.repeat(10)")).toBeNull()
    expect(screenDbRead(`SELECT "${"x".repeat(8001)}"`)).toContain(
      "longer than 8000",
    )
  })

  test("lets a write through only when it aims at a declared table", () => {
    const tables = ["notes", "tags"]
    const accepted: [string, string][] = [
      ["INSERT INTO notes (id) VALUES (?)", "notes"],
      ["insert or ignore into NOTES (id) values (1)", "notes"],
      ["REPLACE INTO \"tags\" VALUES ('a','b')", "tags"],
      ["UPDATE Tags SET tag = tag WHERE note = ?", "tags"],
      ["UPDATE OR REPLACE notes SET body = ?", "notes"],
      ["DELETE FROM notes WHERE id = ?", "notes"],
      [
        "WITH gone AS (SELECT id FROM notes WHERE n = 1) DELETE FROM notes WHERE id IN (SELECT id FROM gone)",
        "notes",
      ],
      ["WITH x AS (SELECT 1 FROM notes) INSERT INTO tags VALUES (1,2)", "tags"],
      ["INSERT INTO notes (id) VALUES ('a; delete from tags')", "notes"],
      ["UPDATE notes SET body = replace(body, 'a', 'b')", "notes"],
      ["INSERT INTO notes VALUES (randomblob(16))", "notes"],
      ["INSERT INTO notes SELECT * FROM notes; -- trailing comment", "notes"],
      ["INSERT INTO notes VALUES (1);", "notes"],
      ["DELETE FROM notes WHERE body = ';'", "notes"],
      ["INSERT INTO tags VALUES (1,2)/*;*/", "tags"],
    ]
    for (const [sql, target] of accepted) {
      expect(screenDbWrite(sql, tables), sql).toMatchObject({ target })
    }
    // The verdict also says what the statement does to the table.
    expect(screenDbWrite("INSERT INTO notes (id) VALUES (1)", tables)).toEqual({
      target: "notes",
      kind: "insert",
    })
    expect(screenDbWrite("REPLACE INTO notes (id) VALUES (1)", tables)).toEqual(
      {
        target: "notes",
        kind: "insert",
      },
    )
    expect(screenDbWrite("UPDATE notes SET body = 'x'", tables)).toEqual({
      target: "notes",
      kind: "update",
    })
    expect(
      screenDbWrite("WITH x AS (SELECT 1) DELETE FROM tags", tables),
    ).toEqual({
      target: "tags",
      kind: "delete",
    })
    const refused: [string, string][] = [
      ["INSERT INTO _ob_log VALUES (1)", "no declared table is named _ob_log"],
      [
        "INSERT INTO _ob_pending (tbl) VALUES ('x')",
        "no declared table is named _ob_pending",
      ],
      [
        "INSERT INTO sqlite_master VALUES (1)",
        "no declared table is named sqlite_master",
      ],
      ["INSERT INTO main.notes (id) VALUES (1)", "without a schema prefix"],
      ["INSERT INTO temp.notes (id) VALUES (1)", "without a schema prefix"],
      ["INSERT notes (id) VALUES (1)", "missing INTO"],
      ["DELETE notes", "missing FROM"],
      [
        "UPDATE notes SET body = 'x'; DELETE FROM tags",
        "one statement at a time",
      ],
      ["SELECT * FROM notes", "a write starts with"],
      ["WITH x AS (SELECT 1) SELECT * FROM x", "a write is an INSERT"],
      ["PRAGMA journal_mode = WAL", "a write starts with"],
      ["CREATE TABLE x (a)", "a write starts with"],
      ["DROP TABLE notes", "a write starts with"],
      ["ALTER TABLE notes ADD COLUMN z TEXT", "a write starts with"],
      ["VACUUM", "a write starts with"],
      ["ATTACH DATABASE '/x' AS y", "a write starts with"],
      ["INSERT INTO notes VALUES (1) /* open", "unterminated"],
      ["INSERT INTO", "a write names the table"],
      [
        "INSERT INTO notes VALUES (1); DROP TABLE tags",
        "one statement at a time",
      ],
    ]
    for (const [sql, expected] of refused) {
      const result = screenDbWrite(sql, tables)
      expect("error" in result ? result.error : "", sql).toContain(expected)
    }
    // The declared tables are the caller's: an undeclared name never runs.
    expect(
      screenDbWrite("INSERT INTO notes (id) VALUES (1)", ["tags"]),
    ).toEqual({
      error: "no declared table is named notes",
    })
  })

  test("tokenizer tells a quoted name from a keyword", () => {
    expect(
      tokenizeSql(`select "insert", [update], \`delete\`, 'create' from t`),
    ).toEqual([
      { text: "select", kind: "word" },
      { text: "insert", kind: "value" },
      { text: ",", kind: "punct" },
      { text: "update", kind: "value" },
      { text: ",", kind: "punct" },
      { text: "delete", kind: "value" },
      { text: ",", kind: "punct" },
      { text: "create", kind: "value" },
      { text: "from", kind: "word" },
      { text: "t", kind: "word" },
    ])
    expect(tokenizeSql("select 'it''s'")).toEqual([
      { text: "select", kind: "word" },
      { text: "it's", kind: "value" },
    ])
    expect(tokenizeSql("select 1 -- gone\n+ 2")).toEqual([
      { text: "select", kind: "word" },
      { text: "1", kind: "punct" },
      { text: "+", kind: "punct" },
      { text: "2", kind: "punct" },
    ])
    expect(tokenizeSql("select [open")).toBeNull()
  })

  test("mirror statements are keyed by the declared columns", () => {
    expect(pluginDbUpsertSql("notes", ["id", "body"])).toBe(
      'INSERT OR REPLACE INTO "notes" ("id", "body") VALUES (?, ?)',
    )
    expect(pluginDbDeleteSql("tags", ["note", "tag"])).toBe(
      'DELETE FROM "tags" WHERE "note" IS ? AND "tag" IS ?',
    )
  })
})
