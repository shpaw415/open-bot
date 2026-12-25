import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import type { PluginDatabase } from "../../../packages/plugin-kit/src/database"
import { PluginDbEngine } from "../../control/src/plugin-db-engine"
import { MirrorError, type MirrorSql, PluginDbMirror } from "./plugin-db-engine"

const spec: PluginDatabase = {
  tables: [
    {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "" },
        { name: "hits", type: "integer" },
        { name: "data", type: "blob" },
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

const sqlite = (path = ":memory:") =>
  new Database(path, { create: true, strict: true, safeIntegers: true })

const mirrorSql = (db: Database): MirrorSql => ({
  async run(sql, params = []) {
    db.prepare(sql).run(...(params as never[]))
  },
  async rows(sql, params = [], limit) {
    const out: Record<string, unknown>[] = []
    for (const row of db.prepare(sql).all(...(params as never[])) as Record<
      string,
      unknown
    >[]) {
      // bun:sqlite answers every integer as a BigInt in this mode; the
      // browser's engine answers a safe one as a number. Normalized to
      // what the worker really hands the page.
      const record: Record<string, unknown> = {}
      for (const [column, value] of Object.entries(row)) {
        record[column] =
          typeof value === "bigint" &&
          value >= BigInt(Number.MIN_SAFE_INTEGER) &&
          value <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(value)
            : value
      }
      out.push(record)
      if (out.length >= limit) break
    }
    return out as never
  },
})

const codeOf = (run: () => Promise<unknown>) =>
  run().then(
    () => "no error",
    (error) => (error instanceof MirrorError ? error.code : String(error)),
  )

describe("plugin database mirror (the browser's copy)", () => {
  test("holds the rows the server's log produces, whoever wrote them", async () => {
    const server = new PluginDbEngine(sqlite(), spec)
    const mirror = new PluginDbMirror(mirrorSql(sqlite()))
    expect(await mirror.init()).toBe(0)
    await mirror.ensureSchema(server.schema())
    expect(mirror.knows("notes")).toBe(true)

    const replay = async () => {
      const page = server.pull(mirror.cursor, 500)
      await mirror.apply(page.entries)
    }
    server.write("client", "op-1", [
      {
        sql: "INSERT INTO notes (id, body, hits, data) VALUES (?, ?, ?, ?)",
        params: ["a", "one", 1, new Uint8Array([1, 2])],
      },
      { sql: "INSERT INTO tags (note, tag) VALUES ('a', 'x')" },
    ])
    await replay()
    server.write("server", "op-2", [
      {
        sql: "UPDATE notes SET body = 'uno', hits = 9223372036854775807 WHERE id = 'a'",
      },
      { sql: "INSERT INTO notes (id, body) VALUES ('b', 'two')" },
      { sql: "UPDATE tags SET tag = 'y' WHERE note = 'a'" },
    ])
    await replay()
    server.write("client", "op-3", [
      { sql: "DELETE FROM notes WHERE id = 'b'" },
    ])
    await replay()
    expect(
      await mirror.query("SELECT id, body, hits FROM notes ORDER BY id"),
    ).toEqual([{ id: "a", body: "uno", hits: 9223372036854775807n }])
    expect(await mirror.query("SELECT data FROM notes")).toEqual([
      { data: new Uint8Array([1, 2]) },
    ])
    expect(await mirror.query("SELECT * FROM tags")).toEqual([
      { note: "a", tag: "y" },
    ])
    // Replaying what was already applied changes nothing.
    expect(await mirror.apply(server.pull(0, 500).entries)).toBe(mirror.cursor)
    expect(await mirror.query("SELECT count(*) AS n FROM notes")).toEqual([
      { n: 1 },
    ])
  })

  test("a baseline is replayed like any other entries", async () => {
    const server = new PluginDbEngine(sqlite(), spec, {
      logMax: 2,
      baselineChunkRows: 1,
    })
    for (const letter of "abcd") {
      server.write("client", `op-${letter}`, [
        {
          sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
          params: [letter, letter],
        },
      ])
    }
    const mirror = new PluginDbMirror(mirrorSql(sqlite()))
    await mirror.init()
    await mirror.ensureSchema(server.schema())
    const page = server.pull(0, 500)
    expect(page.entries[0]?.opId).toMatch(/^baseline-/)
    await mirror.apply(page.entries)
    expect(
      (await mirror.query("SELECT id FROM notes ORDER BY id")).map(
        (row) => row.id,
      ),
    ).toEqual(["a", "b", "c", "d"])
  })

  test("remembers its place in the log and resumes there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-plugin-mirror-"))
    const path = join(dir, "mirror.sqlite3")
    try {
      using upstream = sqlite()
      const server = new PluginDbEngine(upstream, spec)
      {
        using original = sqlite(path)
        const first = new PluginDbMirror(mirrorSql(original))
        await first.init()
        await first.ensureSchema(server.schema())
        server.write("server", "op-1", [
          { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
        ])
        await first.apply(server.pull(first.cursor, 500).entries)
        expect(first.cursor).toBe(1)
      }

      using reopened = sqlite(path)
      const resumed = new PluginDbMirror(mirrorSql(reopened))
      expect(await resumed.init()).toBe(1)
      await resumed.ensureSchema(server.schema())
      server.write("server", "op-2", [
        { sql: "INSERT INTO notes (id, body) VALUES ('b', 'two')" },
      ])
      const page = server.pull(resumed.cursor, 500)
      expect(page.entries.map((entry) => entry.opId)).toEqual(["op-2"])
      await resumed.apply(page.entries)
      expect(resumed.cursor).toBe(2)
      // Taking the schema again is harmless.
      await resumed.ensureSchema(server.schema())
      expect(
        (await resumed.query("SELECT id FROM notes ORDER BY id")).map(
          (row) => row.id,
        ),
      ).toEqual(["a", "b"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("refuses a write and a log that names what it does not hold", async () => {
    const server = new PluginDbEngine(sqlite(), spec)
    const mirror = new PluginDbMirror(mirrorSql(sqlite()))
    await mirror.init()
    await mirror.ensureSchema(server.schema())
    expect(await codeOf(() => mirror.query("DELETE FROM notes"))).toBe(
      "plugin_db_sql",
    )
    expect(await codeOf(() => mirror.query("PRAGMA table_info(notes)"))).toBe(
      "plugin_db_sql",
    )
    expect(await codeOf(() => mirror.query("SELECT 1; DELETE FROM tags"))).toBe(
      "plugin_db_sql",
    )
    expect(await mirror.query("SELECT count(*) AS n FROM notes")).toEqual([
      { n: 0 },
    ])
    // An entry for a table this mirror was never told about is refused whole.
    expect(
      await codeOf(() =>
        mirror.apply([
          {
            seq: 1,
            opId: "x",
            actor: "client",
            changes: [{ o: "u", t: "elsewhere", k: ["a"], r: { a: "a" } }],
          },
        ]),
      ),
    ).toBe("plugin_db_schema")
    expect(mirror.cursor).toBe(0)
    // A column the server added is not a refusal of the log: the error says
    // the schema is behind, so the owner of the mirror can catch up.
    expect(
      await codeOf(() =>
        mirror.apply([
          {
            seq: 1,
            opId: "x",
            actor: "client",
            changes: [
              { o: "u", t: "notes", k: ["a"], r: { id: "a", later: 1 } },
            ],
          },
        ]),
      ),
    ).toBe("plugin_db_schema")
    expect(mirror.cursor).toBe(0)
    expect(await mirror.query("SELECT count(*) AS n FROM notes")).toEqual([
      { n: 0 },
    ])
  })
})
