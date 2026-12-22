import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import type { PluginDatabase } from "@open-bot/plugin-kit"
import { DbEngineError, PluginDbEngine, receiptTable } from "./plugin-db-engine"

const spec: PluginDatabase = {
  tables: [
    {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "" },
        { name: "hits", type: "integer" },
        { name: "data", type: "blob" },
        { name: "email", type: "text", unique: true },
      ],
      indexes: [{ name: "notes_hits", columns: ["hits"] }],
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

const open = (limits?: { logMax: number; baselineChunkRows: number }) =>
  new PluginDbEngine(
    new Database(":memory:", { strict: true, safeIntegers: true }),
    spec,
    limits,
  )

const codeOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return error instanceof DbEngineError ? error.code : String(error)
  }
  return "no error"
}

const rows = (engine: PluginDbEngine, sql: string) =>
  engine.read(sql, [], 100).rows
const log = (engine: PluginDbEngine) => engine.pull(0, 500).entries

describe("plugin database engine (server copy)", () => {
  test("close releases prepared statements before a snapshot changes journal mode", () => {
    const path = `/tmp/opencode/plugin-close-${crypto.randomUUID()}.sqlite`
    const engine = PluginDbEngine.open(path, spec)
    try {
      rows(engine, "SELECT * FROM notes")
      engine.close()
      const snapshot = new Database(path)
      try {
        expect(snapshot.query("PRAGMA journal_mode=DELETE").get()).toEqual({
          journal_mode: "delete",
        })
      } finally {
        snapshot.close()
      }
    } finally {
      engine.close()
      rmSync(path, { force: true })
    }
  })

  test("creates the declared schema and the platform's own tables", () => {
    const engine = open()
    const schema = engine.schema()
    expect(schema.tables.map((table) => table.name)).toEqual(["notes", "tags"])
    expect(schema.tables[0]?.sql).toContain(
      '"id" TEXT PRIMARY KEY NOT NULL, "body" TEXT NOT NULL DEFAULT \'\'',
    )
    expect(schema.tables[0]?.key).toEqual(["id"])
    expect(schema.tables[0]?.columns.map((column) => column.name)).toEqual([
      "id",
      "body",
      "hits",
      "data",
      "email",
    ])
    expect(schema.tables[1]?.key).toEqual(["note", "tag"])
    expect(schema.indexes).toEqual([
      'CREATE INDEX IF NOT EXISTS "notes_hits" ON "notes" ("hits")',
    ])
    expect(
      schema.tables[0]?.sql?.startsWith("CREATE TABLE IF NOT EXISTS"),
    ).toBe(true)
    const triggers = (
      engine.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((row) => row.name)
    expect(triggers).toEqual([
      "_ob_ad_notes",
      "_ob_ad_tags",
      "_ob_ai_notes",
      "_ob_ai_tags",
      "_ob_au_notes",
      "_ob_au_tags",
    ])
    expect(engine.cursor()).toBe(0)
    expect(engine.logCount()).toBe(0)
    expect(engine.db.query("PRAGMA recursive_triggers").get()).toEqual({
      recursive_triggers: 1n,
    })
  })

  test("a write records the rows it produced, as the server holds them", () => {
    const engine = open()
    const outcome = engine.write("client", "op-1", [
      {
        sql: "INSERT INTO notes (id, body, hits, data) VALUES (?, ?, ?, ?)",
        params: ["a", "hello", 3, new Uint8Array([1, 2, 255])],
      },
      { sql: "INSERT INTO tags (note, tag) VALUES ('a', 'x')" },
    ])
    expect(outcome.duplicate).toBe(false)
    expect(outcome.seq).toBe(1)
    expect(outcome.results).toEqual([
      { changes: 1, lastInsertRowid: 1 },
      { changes: 1, lastInsertRowid: 1 },
    ])
    expect(outcome.changes).toEqual([
      {
        o: "u",
        t: "notes",
        k: ["a"],
        r: {
          id: "a",
          body: "hello",
          hits: 3,
          data: { $blob: "AQL/" },
          email: null,
        },
      },
      { o: "u", t: "tags", k: ["a", "x"], r: { note: "a", tag: "x" } },
    ])
    const page = engine.pull(0, 10)
    expect(page.cursor).toBe(1)
    expect(page.more).toBe(false)
    expect(page.entries).toEqual([
      { seq: 1, opId: "op-1", actor: "client", changes: outcome.changes },
    ])
    expect(rows(engine, "SELECT id, body, hits, email FROM notes")).toEqual([
      ["a", "hello", 3, null],
    ])
  })

  test("nondeterministic SQL is evaluated once, on the server", () => {
    const engine = open()
    const { changes } = engine.write("server", "op-r", [
      {
        sql: "INSERT INTO notes (id, body, hits) VALUES ('r', 'x', abs(random()))",
      },
      {
        sql: "INSERT INTO notes (id, body) VALUES ('clock', strftime('%Y', 'now'))",
      },
      { sql: "INSERT INTO tags (note, tag) VALUES ('r', 't')" },
    ])
    const random = changes[0]
    const clock = changes[1]
    if (random?.o !== "u" || clock?.o !== "u") throw new Error("upserts")
    // The log carries the values the server stored — not the statements
    // (random() is a 64-bit integer: past the safe range it is a tagged
    // string on the wire, exactly as the read below answers it).
    expect([random.r.hits]).toEqual(
      rows(engine, "SELECT hits FROM notes WHERE id = 'r'")[0],
    )
    expect(rows(engine, "SELECT hits FROM notes WHERE id = 'r'")).toEqual([
      [random.r.hits],
    ])
    expect(clock.r.body).toMatch(/^\d{4}$/)
    // An integer primary key with no value given: the assigned rowid is
    // part of the image's statement result.
    expect(
      engine.write("server", "op-seq", [
        { sql: "INSERT INTO tags (note, tag) VALUES ('r', 'u')" },
      ]).results,
    ).toEqual([{ changes: 1, lastInsertRowid: 2 }])
  })

  test("updates, deletes, key changes and REPLACE conflicts all reach the log", () => {
    const engine = open()
    engine.write("client", "seed", [
      { sql: "INSERT INTO notes (id, body, email) VALUES ('a', 'one', 'a@x')" },
      { sql: "INSERT INTO notes (id, body, email) VALUES ('b', 'two', 'b@x')" },
      { sql: "INSERT INTO tags (note, tag) VALUES ('a', 't')" },
    ])
    // An update records the row as it stands afterwards.
    expect(
      engine.write("client", "upd", [
        { sql: "UPDATE notes SET body = 'uno' WHERE id = 'a'" },
      ]).changes,
    ).toEqual([
      {
        o: "u",
        t: "notes",
        k: ["a"],
        r: { id: "a", body: "uno", hits: null, data: null, email: "a@x" },
      },
    ])
    // A key change is the old key leaving and the new one arriving.
    expect(
      engine.write("client", "rekey", [
        { sql: "UPDATE notes SET id = 'z' WHERE id = 'a'" },
      ]).changes,
    ).toEqual([
      {
        o: "u",
        t: "notes",
        k: ["z"],
        r: { id: "z", body: "uno", hits: null, data: null, email: "a@x" },
      },
      { o: "d", t: "notes", k: ["a"] },
    ])
    // A composite key is one key.
    expect(
      engine.write("client", "retag", [
        { sql: "UPDATE tags SET tag = 'u' WHERE note = 'a'" },
      ]).changes,
    ).toEqual([
      { o: "u", t: "tags", k: ["a", "u"], r: { note: "a", tag: "u" } },
      { o: "d", t: "tags", k: ["a", "t"] },
    ])
    // REPLACE on the unique column displaces a row: that row's departure
    // is recorded (recursive triggers), not left for a mirror to guess.
    expect(
      engine.write("client", "replace", [
        {
          sql: "INSERT OR REPLACE INTO notes (id, body, email) VALUES ('c', 'three', 'a@x')",
        },
      ]).changes,
    ).toEqual([
      { o: "d", t: "notes", k: ["z"] },
      {
        o: "u",
        t: "notes",
        k: ["c"],
        r: { id: "c", body: "three", hits: null, data: null, email: "a@x" },
      },
    ])
    // INSERT OR IGNORE that ignores records nothing.
    expect(
      engine.write("client", "ignore", [
        {
          sql: "INSERT OR IGNORE INTO notes (id, body, email) VALUES ('d', 'four', 'b@x')",
        },
      ]).changes,
    ).toEqual([])
    expect(
      engine.write("client", "del", [
        { sql: "DELETE FROM notes WHERE id = 'c'" },
      ]).changes,
    ).toEqual([{ o: "d", t: "notes", k: ["c"] }])
    expect(rows(engine, "SELECT id FROM notes ORDER BY id")).toEqual([["b"]])
    // A row inserted and removed inside one write leaves no trace to replay.
    expect(
      engine.write("client", "ghost", [
        { sql: "INSERT INTO notes (id, body) VALUES ('g', 'gone')" },
        { sql: "DELETE FROM notes WHERE id = 'g'" },
      ]).changes,
    ).toEqual([{ o: "d", t: "notes", k: ["g"] }])
    expect(rows(engine, "SELECT count(*) AS n FROM _ob_pending")).toEqual([[0]])
  })

  test("a repeated op id runs nothing and answers the first write's results", () => {
    const engine = open()
    const first = engine.write("client", "same", [
      { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
    ])
    const again = engine.write("client", "same", [
      { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
    ])
    expect(again.duplicate).toBe(true)
    expect(again.seq).toBe(first.seq)
    expect(again.results).toEqual(first.results)
    expect(again.changes).toEqual([])
    expect(engine.logCount()).toBe(1)
    expect(rows(engine, "SELECT count(*) AS n FROM notes")).toEqual([[1]])
  })

  test("a lost acknowledgement across automatic compaction and restart increments once", () => {
    const path = `/tmp/opencode/plugin-db-${crypto.randomUUID()}.sqlite`
    const limits = { logMax: 1, baselineChunkRows: 1 }
    let engine = PluginDbEngine.open(path, spec, limits)
    try {
      engine.write("client", "seed", [
        { sql: "INSERT INTO notes (id, hits) VALUES ('a', 0)" },
      ])
      const increment = [{ sql: "UPDATE notes SET hits = hits + 1" }]
      const lost = engine.write("client", "increment", increment)
      expect(engine.floor()).toBeGreaterThanOrEqual(lost.seq)
      engine.close()
      engine = PluginDbEngine.open(path, spec, limits)
      const baseline = engine.pull(0)
      expect(engine.write("client", "increment", increment)).toEqual({
        ...lost,
        changes: [],
        duplicate: true,
      })
      expect(engine.pull(0)).toEqual(baseline)
      expect(rows(engine, "SELECT hits FROM notes")).toEqual([[1]])
    } finally {
      engine.close()
      rmSync(path, { force: true })
    }
  })

  test("a receipt failure rolls back the log and data and allows retry", () => {
    const engine = open()
    engine.db.exec(`CREATE TRIGGER reject_receipt AFTER INSERT ON _ob_receipts
      BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`)
    const insert = [{ sql: "INSERT INTO notes (id) VALUES ('a')" }]
    expect(codeOf(() => engine.write("client", "op", insert))).toBe(
      "plugin_db_constraint",
    )
    expect(engine.cursor()).toBe(0)
    expect(rows(engine, "SELECT id FROM notes")).toEqual([])
    engine.db.exec("DROP TRIGGER reject_receipt")
    expect(engine.write("client", "op", insert).duplicate).toBe(false)
  })

  test("only the newest 4096 writes survive compaction as receipts", () => {
    const engine = open()
    const noop = [{ sql: "DELETE FROM tags" }]
    for (let i = 0; i <= 4096; i++) {
      engine.write("client", `op-${i}`, noop, { compact: false })
    }
    expect(engine.write("client", "op-0", noop).duplicate).toBe(true)
    engine.compact()
    expect(engine.write("client", "op-1", noop).duplicate).toBe(true)
    expect(engine.write("client", "op-4096", noop).duplicate).toBe(true)
    expect(engine.write("client", "op-0", noop).duplicate).toBe(false)
    engine.close()
  })

  test("a failed statement rolls the whole write back", () => {
    const engine = open()
    const code = codeOf(() =>
      engine.write("client", "boom", [
        { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
        { sql: "INSERT INTO notes (id, body) VALUES ('a', 'again')" },
      ]),
    )
    expect(code).toBe("plugin_db_constraint")
    expect(engine.logCount()).toBe(0)
    expect(rows(engine, "SELECT count(*) AS n FROM notes")).toEqual([[0]])
    expect(rows(engine, "SELECT count(*) AS n FROM _ob_pending")).toEqual([[0]])
    // The same op id may then be used for a write that succeeds.
    expect(
      engine.write("client", "boom", [
        { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
      ]).duplicate,
    ).toBe(false)
    expect(
      codeOf(() =>
        engine.write("client", "null", [
          { sql: "UPDATE notes SET body = NULL WHERE id = 'a'" },
        ]),
      ),
    ).toBe("plugin_db_constraint")
    expect(
      codeOf(() =>
        engine.write("client", "bind", [
          {
            sql: "UPDATE notes SET body = ? WHERE id = ?",
            params: ["only one"],
          },
        ]),
      ),
    ).toBe("plugin_db_sql")
  })

  test("plugin SQL never runs unchecked", () => {
    const engine = open()
    expect(
      codeOf(() =>
        engine.write("client", "x1", [{ sql: "SELECT * FROM notes" }]),
      ),
    ).toBe("plugin_db_sql")
    expect(
      codeOf(() =>
        engine.write("client", "x2", [
          { sql: "INSERT INTO _ob_log (op_id) VALUES ('z')" },
        ]),
      ),
    ).toBe("plugin_db_sql")
    expect(
      codeOf(() =>
        engine.write("client", "x3", [
          { sql: "ATTACH DATABASE '/data/open-bot.sqlite' AS x" },
        ]),
      ),
    ).toBe("plugin_db_sql")
    expect(
      codeOf(() =>
        engine.write("client", "x4", [{ sql: "PRAGMA journal_mode = DELETE" }]),
      ),
    ).toBe("plugin_db_sql")
    expect(
      codeOf(() =>
        engine.write("client", "x5", [
          { sql: "DELETE FROM notes; DELETE FROM tags" },
        ]),
      ),
    ).toBe("plugin_db_sql")
    // NOT NULL is SQLite's to enforce: the statement aims at a declared
    // table and fails there, and the refusal names the constraint.
    expect(
      codeOf(() =>
        engine.write("client", "x6", [
          { sql: "INSERT INTO notes (body) VALUES ('no id')" },
        ]),
      ),
    ).toBe("plugin_db_constraint")
    expect(codeOf(() => engine.write("client", "x7", []))).toBe(
      "plugin_db_request",
    )
    expect(
      codeOf(() =>
        engine.write("client", "bad id", [{ sql: "DELETE FROM tags" }]),
      ),
    ).toBe("plugin_db_request")
    expect(
      codeOf(() =>
        engine.write(
          "client",
          "x8",
          Array.from({ length: 33 }, () => ({ sql: "DELETE FROM tags" })),
        ),
      ),
    ).toBe("plugin_db_request")
    expect(codeOf(() => engine.read("DELETE FROM notes", []))).toBe(
      "plugin_db_sql",
    )
    expect(codeOf(() => engine.read("PRAGMA table_info(notes)", []))).toBe(
      "plugin_db_sql",
    )
    expect(codeOf(() => engine.read("SELECT 1; SELECT 2", []))).toBe(
      "plugin_db_sql",
    )
    expect(
      codeOf(() =>
        engine.read("INSERT INTO tags VALUES ('a','b') RETURNING *", []),
      ),
    ).toBe("plugin_db_sql")
    expect(engine.logCount()).toBe(0)
  })

  test("a write past the change window is refused whole", () => {
    const engine = open()
    const code = codeOf(() =>
      engine.write("client", "bulk", [
        {
          sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2001) INSERT INTO notes (id, body) SELECT 'r' || x, 'body' FROM c",
        },
      ]),
    )
    expect(code).toBe("plugin_db_change_limit")
    expect(rows(engine, "SELECT count(*) AS n FROM notes")).toEqual([[0]])
    expect(engine.logCount()).toBe(0)
    // 2000 is inside the window.
    engine.write("client", "bulk-ok", [
      {
        sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000) INSERT INTO notes (id, body) SELECT 'r' || x, 'body' FROM c",
      },
    ])
    expect(rows(engine, "SELECT count(*) AS n FROM notes")).toEqual([[2000]])
  })

  test("reads answer in the wire's values and stop at the row cap", () => {
    const engine = open()
    engine.write("server", "w", [
      {
        sql: "INSERT INTO notes (id, hits, data) VALUES ('big', ?, ?)",
        params: [9223372036854775807n, new Uint8Array([0, 0, 0])],
      },
      { sql: "INSERT INTO notes (id, hits) VALUES ('neg', -3)" },
    ])
    expect(
      engine.read("SELECT id, hits, data FROM notes ORDER BY id", []),
    ).toEqual({
      columns: ["id", "hits", "data"],
      rows: [
        ["big", { $int: "9223372036854775807" }, { $blob: "AAAA" }],
        ["neg", -3, null],
      ],
    })
    engine.write("server", "many", [
      {
        sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 60) INSERT INTO tags (note, tag) SELECT 'n', 't' || x FROM c",
      },
    ])
    // The cap is asked for, bounded by the row ceiling.
    expect(engine.read("SELECT tag FROM tags", [], 10).rows).toHaveLength(10)
    expect(engine.read("SELECT count(*) AS n FROM tags", []).rows).toEqual([
      [60],
    ])
    expect(
      codeOf(() => engine.read("SELECT * FROM notes WHERE id = ?", ["a", "b"])),
    ).toBe("plugin_db_sql")
  })

  test("pull pages the log in order and clamps a cursor behind the retained window", () => {
    const engine = open()
    for (const letter of "abcdef") {
      engine.write("client", `op-${letter}`, [
        {
          sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
          params: [letter, letter],
        },
      ])
    }
    const first = engine.pull(0, 4)
    expect(first.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4])
    expect(first.cursor).toBe(4)
    expect(first.more).toBe(true)
    const second = engine.pull(first.cursor, 4)
    expect(second.entries.map((entry) => entry.opId)).toEqual(["op-e", "op-f"])
    expect(second.more).toBe(false)
    expect(engine.pull(6, 4).entries).toEqual([])
    expect(engine.pull(99, 4).cursor).toBe(99)
    // A cursor from before the log's first entry is read as "nothing yet".
    engine.db.exec("DELETE FROM _ob_log WHERE seq <= 3")
    expect(engine.pull(0, 10).entries.map((entry) => entry.seq)).toEqual([
      4, 5, 6,
    ])
    expect(engine.pull(0, 10).cursor).toBe(6)
  })

  test("a computed value past the cap is refused, and a pull is bounded in bytes", () => {
    const engine = open()
    // randomblob() makes a value no write could have stored: the read is
    // refused instead of shipping megabytes to every mirror.
    expect(
      codeOf(() => engine.read("SELECT randomblob(70000) AS blob", [])),
    ).toBe("plugin_db_sql")
    expect(
      engine.read("SELECT randomblob(1000) AS blob", []).rows[0]?.[0],
    ).toEqual({
      $blob: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/),
    })
    // Six valid entries of ~0.9 MB each (15 rows of 60 KB, under every
    // write cap): a pull answers about four of them and says there is more.
    const body = "x".repeat(60_000)
    for (const op of ["a", "b", "c", "d", "e", "f"]) {
      engine.write(
        "client",
        `op-${op}`,
        Array.from({ length: 15 }, (_, index) => ({
          sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
          params: [`${op}${index}`, body],
        })),
      )
    }
    expect(engine.logCount()).toBe(6)
    const page = engine.pull(0, 200)
    expect(page.entries.length).toBeGreaterThanOrEqual(4)
    expect(page.entries.length).toBeLessThan(6)
    expect(page.more).toBe(true)
    const rest = engine.pull(page.cursor, 200)
    expect(rest.entries.length).toBe(6 - page.entries.length)
    expect(rest.more).toBe(false)
  })

  test("a declaration the validator refuses never reaches SQLite", () => {
    expect(
      codeOf(
        () =>
          new PluginDbEngine(
            new Database(":memory:", { strict: true, safeIntegers: true }),
            {
              tables: [
                {
                  name: 'notes"; DROP TABLE _ob_log; --',
                  columns: [{ name: "id", type: "text", primaryKey: true }],
                },
              ],
            },
          ),
      ),
    ).toBe("plugin_db_request")
    expect(
      codeOf(
        () =>
          new PluginDbEngine(
            new Database(":memory:", { strict: true, safeIntegers: true }),
            {
              tables: [
                {
                  name: "notes",
                  columns: [{ name: "id", type: "blob", primaryKey: true }],
                },
              ],
            },
          ),
      ),
    ).toBe("plugin_db_request")
  })

  test("the log is rewritten as a baseline past its window, as ordinary entries", () => {
    const engine = open({ logMax: 4, baselineChunkRows: 3 })
    for (const letter of "abcde") {
      engine.write("client", `op-${letter}`, [
        {
          sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
          params: [letter, letter],
        },
      ])
    }
    // Five writes for a window of four: the log was rewritten.
    expect(engine.logCount()).toBeLessThan(5)
    const entries = log(engine)
    const first = entries[0]
    expect(first?.opId).toMatch(/^baseline-/)
    expect(first?.actor).toBe("system")
    // The baseline empties every table, then writes the rows that exist.
    expect(first?.changes.slice(0, 2)).toEqual([
      { o: "c", t: "notes" },
      { o: "c", t: "tags" },
    ])
    const replayed: string[] = []
    for (const entry of entries)
      replayed.push(
        ...entry.changes.map(
          (change) =>
            `${change.o}:${change.t}:${"k" in change ? change.k.join("/") : ""}`,
        ),
      )
    expect(replayed.slice(2, 5)).toEqual([
      "u:notes:a",
      "u:notes:b",
      "u:notes:c",
    ])
    // Three rows per entry: the five rows span two baseline entries, and
    // the write that crossed the window is one of them (its own entry went
    // with the window).
    expect(entries.map((entry) => entry.opId)).toEqual([
      "baseline-6",
      "baseline-7",
    ])
    expect(replayed.slice(5)).toEqual(["u:notes:d", "u:notes:e"])
    // Another window of writes compacts again, from the new baseline.
    for (const letter of "fghij") {
      engine.write("client", `op-${letter}`, [
        {
          sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
          params: [letter, letter],
        },
      ])
    }
    expect(rows(engine, "SELECT count(*) AS n FROM notes")).toEqual([[10]])
    // Ten rows at three per entry: four baseline entries, nothing else.
    expect(log(engine).map((entry) => entry.opId)).toEqual([
      "baseline-13",
      "baseline-14",
      "baseline-15",
      "baseline-16",
    ])
  })

  test("an older file is brought up to the declared schema", () => {
    const path = `/tmp/opencode/plugin-db-engine-${crypto.randomUUID()}.sqlite`
    const older: PluginDatabase = {
      tables: [
        {
          name: "notes",
          columns: [
            { name: "id", type: "text", primaryKey: true },
            { name: "legacy", type: "text" },
          ],
        },
      ],
    }
    const first = PluginDbEngine.open(path, older)
    const seed = first.write("server", "seed", [
      { sql: "INSERT INTO notes (id, legacy) VALUES ('a', 'kept')" },
    ])
    const schema = first.schema()
    expect(schema.tables[0]?.columns.map((column) => column.def)).toEqual([
      '"id" TEXT NOT NULL',
      '"legacy" TEXT',
    ])
    first.db.exec("DROP TABLE _ob_receipts")
    first.close()
    // Reopened under the full declaration: tables, columns and indexes
    // are added; the row and its undeclared column stay.
    const reopened = PluginDbEngine.open(path, spec)
    expect(
      reopened
        .schema()
        .tables[0]?.columns.map((column) => `${column.name} ${column.def}`),
    ).toEqual([
      'id "id" TEXT NOT NULL',
      'legacy "legacy" TEXT',
      "body \"body\" TEXT NOT NULL DEFAULT ''",
      'hits "hits" INTEGER',
      'data "data" BLOB',
      'email "email" TEXT',
    ])
    expect(reopened.schema().indexes).toEqual([
      'CREATE INDEX IF NOT EXISTS "notes_hits" ON "notes" ("hits")',
    ])
    expect(rows(reopened, "SELECT id, legacy, body FROM notes")).toEqual([
      ["a", "kept", ""],
    ])
    // Images carry declared columns only.
    reopened.write("server", "touch", [
      { sql: "UPDATE notes SET legacy = 'still here' WHERE id = 'a'" },
    ])
    expect(log(reopened).at(-1)?.changes).toEqual([
      {
        o: "u",
        t: "notes",
        k: ["a"],
        r: { id: "a", body: "", hits: null, data: null, email: null },
      },
    ])
    // Opening again changes nothing.
    reopened.compact()
    const again = PluginDbEngine.open(path, spec)
    expect(
      again.write("server", "seed", [{ sql: "DELETE FROM notes" }]),
    ).toEqual({
      ...seed,
      duplicate: true,
      changes: [],
    })
    expect(again.schema()).toEqual(reopened.schema())
    expect(again.logCount()).toBe(reopened.logCount())
    again.close()
    reopened.close()
  })
})

test("a receipt and its change log commit together and survive ordinary deduplication eviction", async () => {
  const { default: ledger } = await import(
    "../../../examples/workers/ledger/open-bot.plugin.json"
  )
  const engine = PluginDbEngine.open(
    ":memory:",
    ledger.dashboard.database as PluginDatabase,
  )
  const args = {
    table: "orders",
    receipt: "a".repeat(64),
    fingerprint: "b".repeat(64),
    row: { id: "sample", amount: 2 },
  }
  try {
    engine.db.exec(
      "CREATE TRIGGER fail_log BEFORE INSERT ON _ob_log BEGIN SELECT RAISE(ABORT,'write failed'); END",
    )
    expect(() => engine.receipt(args)).toThrow()
    expect(engine.receipt({ ...args, row: undefined })).toEqual({
      status: "missing",
      seq: 0,
    })
    expect(rows(engine, "SELECT id FROM orders")).toEqual([])
    engine.db.exec("DROP TRIGGER fail_log")
    expect(engine.receipt(args)).toEqual({
      status: "inserted",
      receipt: args.receipt,
      seq: 1,
    })
    engine.compact()
    engine.db.exec("DELETE FROM _ob_receipts")
    const seq = engine.cursor()
    expect(engine.receipt(args)).toEqual({
      status: "replayed",
      receipt: args.receipt,
      seq,
    })
    expect(engine.receipt({ ...args, fingerprint: "c".repeat(64) })).toEqual({
      status: "conflict",
      seq,
    })
    expect(engine.cursor()).toBe(seq)
  } finally {
    engine.close()
  }
})

test("the SQLite page limit stops new orders while earlier receipts remain readable", async () => {
  const { default: ledger } = await import(
    "../../../examples/workers/ledger/open-bot.plugin.json"
  )
  const engine = PluginDbEngine.open(
    ":memory:",
    ledger.dashboard.database as PluginDatabase,
  )
  const order = (index: number) => ({
    table: "orders",
    receipt: index.toString(16).padStart(64, "0"),
    fingerprint: "f".repeat(64),
    row: { id: "x".repeat(1024), amount: 2 },
  })
  try {
    engine.receipt(order(0))
    const pages = engine.db.query("PRAGMA page_count").values()[0][0]
    engine.db.exec(`PRAGMA max_page_count=${pages}`)
    let i = 1
    while (i < 30 && codeOf(() => engine.receipt(order(i))) === "no error") i++
    expect(i).toBeLessThan(30)
    expect(codeOf(() => engine.receipt(order(i)))).toBe("plugin_db_full")
    expect(engine.receipt({ ...order(i), row: undefined })).toEqual({
      status: "missing",
      seq: i,
    })
    expect(engine.receipt(order(0))).toEqual({
      status: "replayed",
      receipt: order(0).receipt,
      seq: i,
    })
    engine.db.exec("PRAGMA max_page_count=16384")
    expect(engine.receipt(order(i)).status).toBe("inserted")
  } finally {
    engine.close()
  }
})

test("delivery history shows only the intake's latest committed receipts and survives compaction", async () => {
  const { default: ledger } = await import(
    "../../../examples/workers/ledger/open-bot.plugin.json"
  )
  const engine = PluginDbEngine.open(
    ":memory:",
    ledger.dashboard.database as PluginDatabase,
  )
  try {
    const order = (source: string, n: number) => ({
      source,
      table: "orders",
      receipt: n.toString(16).padStart(64, "0"),
      fingerprint: "a".repeat(64),
      row: { id: "private", amount: 42 },
    })
    expect(engine.deliveries("quiet")).toEqual([])
    engine.receipt(order("quiet", 0))
    for (let i = 1; i < 25; i++) engine.receipt(order("busy", i))
    engine.compact()
    expect(engine.deliveries("busy")).toHaveLength(20)
    expect(engine.deliveries("quiet")).toEqual([
      { receipt: order("quiet", 0).receipt, at: expect.any(Number) },
    ])
    for (let i = 25; i <= 100; i++) engine.receipt(order("busy", i))
    expect(engine.deliveries("quiet")).toEqual([])
    expect(engine.receipt(order("quiet", 0)).status).toBe("replayed")
    expect(engine.deliveries("quiet")).toEqual([])
    expect(engine.deliveries("busy")[0].receipt).toBe(
      order("busy", 100).receipt,
    )
  } finally {
    engine.close()
  }
})

test("a receipt table must contain each declared column exactly once", () => {
  for (const name of [
    "constructor",
    "fingerprint",
    "receipt",
    "absent",
    "enabled",
  ]) {
    expect(
      receiptTable(
        {
          name: "events",
          columns: [
            { name: "receipt", type: "text", primaryKey: true },
            { name: "fingerprint", type: "text", notNull: true },
            { name, type: "integer", notNull: true },
          ],
        },
        { enabled: "boolean" },
      ),
    ).toBe(name === "enabled")
  }
})
