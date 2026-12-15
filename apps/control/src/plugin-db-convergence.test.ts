import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import type { PluginDatabase } from "@open-bot/plugin-kit"
import { PluginDbClient } from "../../web/src/plugin-db"
import { type MirrorSql, PluginDbMirror } from "../../web/src/plugin-db-engine"
import { httpErrorResponse } from "./http-error"
import {
  deleteAllPluginDatabases,
  deleteUserPluginDatabases,
  handlePluginDb,
  handlePluginDbPage,
  pluginDatabasePath,
  setPluginDbRootForTests,
  stopPluginDatabases,
} from "./plugin-db"
import { clearPluginPageState, registerPageTokenForTests } from "./plugin-pages"

// Two dashboard frames, one page server and the control plane's real
// database process: whoever writes, every browser copy ends on the same
// rows as the server — through the real routes and the real child process,
// with the real mirror engine behind each frame.

const spec: PluginDatabase = {
  tables: [
    {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "" },
        { name: "roll", type: "integer" },
        { name: "data", type: "blob" },
      ],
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
const user = { id: "user-1" }
const db = {
  installedPlugin: () => ({
    pluginId: "notes-pro",
    enabled: true,
    manifest: { dashboard: { pages: { entry: "server.ts" }, database: spec } },
  }),
  getSetting: () => null,
} as unknown as Db
const events: string[] = []
const hub = {
  emit(userId: string, event: { type: string; properties?: unknown }) {
    events.push(`${userId}:${event.type}:${JSON.stringify(event.properties)}`)
  },
}

// A frame's worker: the real mirror on bun:sqlite, in the worker protocol.
function frameWorker() {
  const db = new Database(":memory:", {
    create: true,
    strict: true,
    safeIntegers: true,
  })
  const sql: MirrorSql = {
    async run(statement, params = []) {
      db.prepare(statement).run(...(params as never[]))
    },
    async rows(statement, params = [], limit) {
      const out: Record<string, unknown>[] = []
      for (const row of db
        .prepare(statement)
        .all(...(params as never[])) as Record<string, unknown>[]) {
        const record: Record<string, unknown> = {}
        for (const [column, value] of Object.entries(row)) {
          record[column] = typeof value === "bigint" ? Number(value) : value
        }
        out.push(record)
        if (out.length >= limit) break
      }
      return out as never
    },
  }
  const mirror = new PluginDbMirror(sql)
  let chain = Promise.resolve()
  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as ((event: unknown) => void) | null,
    terminate() {},
    postMessage(input: { id: number; method: string; args: unknown[] }) {
      const data = structuredClone(input)
      chain = chain.then(async () => {
        try {
          const value =
            data.method === "open"
              ? await mirror.init()
              : data.method === "schema"
                ? await mirror.ensureSchema(data.args[0] as never)
                : data.method === "apply"
                  ? await mirror.apply(data.args[0] as never)
                  : await mirror.query(
                      String(data.args[0]),
                      data.args[1] as never,
                      data.args[2] as number,
                    )
          worker.onmessage?.({ data: { id: data.id, value } })
        } catch (error) {
          worker.onmessage?.({
            data: {
              id: data.id,
              error: error instanceof Error ? error.message : String(error),
              code: (error as { code?: string })?.code,
            },
          })
        }
      })
    },
  }
  return worker as unknown as Worker
}

// The dashboard's routes, answered as the server answers them.
const sessionFetch = async (path: string, init: RequestInit = {}) => {
  const request = new Request(`http://x${path}`, init)
  try {
    return (
      (await handlePluginDb(request, new URL(request.url), db, user, hub)) ??
      new Response("not found", { status: 404 })
    )
  } catch (error) {
    return httpErrorResponse(error)
  }
}
const pageFetch = async (path: string, body: unknown) => {
  const request = new Request(`http://x${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-open-bot-page-token": "f".repeat(64),
    },
    body: JSON.stringify(body),
  })
  try {
    return await handlePluginDbPage(request, new URL(request.url), db, hub)
  } catch (error) {
    return httpErrorResponse(error)
  }
}

let dir = ""
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "plugin-db-convergence-"))
  setPluginDbRootForTests(dir)
  registerPageTokenForTests("user-1", "notes-pro", "f".repeat(64))
})
afterAll(() => {
  stopPluginDatabases()
  clearPluginPageState()
  deleteAllPluginDatabases()
  rmSync(dir, { force: true, recursive: true })
})

const frame = (identity: string) =>
  new PluginDbClient("notes-pro", identity, {
    worker: frameWorker,
    fetch: sessionFetch,
    timeoutMs: 5_000,
  })
// One row, whichever side answered it: a mirror answers objects with
// BigInts and bytes, the server's route answers wire values.
function canon(row: Record<string, unknown> | unknown[], columns?: string[]) {
  const record = Array.isArray(row)
    ? Object.fromEntries(
        (columns ?? []).map((column, index) => [column, row[index]]),
      )
    : row
  const plain = (value: unknown): unknown => {
    if (typeof value === "bigint") return Number(value)
    if (value instanceof Uint8Array) return Array.from(value)
    if (value && typeof value === "object") {
      if ("$int" in value) return Number((value as { $int: string }).$int)
      if ("$blob" in value)
        return Array.from(
          Buffer.from((value as { $blob: string }).$blob, "base64"),
        )
    }
    return value ?? null
  }
  return [record.id, record.body, plain(record.roll), plain(record.data)]
}
const dump = async (client: PluginDbClient) =>
  JSON.stringify(
    (await client.query("SELECT * FROM notes ORDER BY id")).map((row) =>
      canon(row),
    ),
  )
const serverDump = async () => {
  const body = (await (
    await pageFetch("/api/plugins/db/query", {
      sql: "SELECT * FROM notes ORDER BY id",
    })
  ).json()) as { columns: string[]; rows: unknown[][] }
  return JSON.stringify(body.rows.map((row) => canon(row, body.columns)))
}

describe("a plugin database, end to end", () => {
  test("shared ledgers isolate groups, reject stale clients and survive rollback and reset", async () => {
    const scopes = new Map([
      ["amy", "amy"],
      ["bob", "group:accounting"],
      ["sam", "group:sales"],
    ])
    const resolve = (_: Db, id: string) => scopes.get(id) ?? null
    let schema = spec
    const row = (userId: string) => ({
      userId,
      enabled: true,
      manifest: { dashboard: { database: schema } },
    })
    const store = {
      installedPlugin: row,
      installedPluginsByPluginId: () =>
        ["amy", "bob", "sam", "outsider"].map(row),
    } as unknown as Db
    const recipients: string[] = []
    const bus = {
      emit: (id: string) => {
        recipients.push(id)
      },
    }
    let offline = false
    const frame = (id: string) =>
      new PluginDbClient("notes-pro", id, {
        worker: frameWorker,
        fetch: async (path, init) => {
          if (offline) throw new Error("offline")
          const url = new URL(path, "http://x")
          return (
            (await handlePluginDb(
              new Request(url, init),
              url,
              store,
              { id },
              bus,
              resolve,
            )) ?? new Response(null, { status: 404 })
          )
        },
      })
    const token = "c".repeat(64)
    registerPageTokenForTests("amy", "notes-pro", token)
    const page = (action: string, sql: string) => {
      const url = new URL(`http://x/api/plugins/db/${action}`)
      return handlePluginDbPage(
        new Request(url, {
          method: "POST",
          headers: { "x-open-bot-page-token": token },
          body: JSON.stringify({ sql }),
        }),
        url,
        store,
        bus,
        resolve,
      )
    }
    const ids = "SELECT id FROM notes ORDER BY id"
    const add = (id: string) => [
      { sql: "INSERT INTO notes(id) VALUES (?)", params: [id] },
    ]
    const personal = frame("amy")
    await personal.write(add("private"))
    scopes.set("amy", "group:accounting")
    await expect(personal.write(add("stale"))).rejects.toMatchObject({
      status: 409,
    })
    const amy = frame("amy"),
      bob = frame("bob"),
      sales = frame("sam")
    recipients.length = 0
    await amy.write(add("ledger"))
    expect(recipients).toEqual(["amy", "bob"])
    await bob.sync()
    expect(await bob.query(ids)).toEqual([{ id: "ledger" }])
    await sales.sync()
    expect(sales.cursor).toBe(0)
    expect(await sales.query(ids)).toEqual([])
    recipients.length = 0
    expect(
      (await page("exec", "INSERT INTO notes(id) VALUES ('page')")).status,
    ).toBe(200)
    expect(recipients).toEqual(["amy", "bob"])
    await bob.write(add("peer"))
    await amy.sync()
    expect(await amy.query(ids)).toEqual([
      { id: "ledger" },
      { id: "page" },
      { id: "peer" },
    ])
    offline = true
    await expect(amy.query(ids)).rejects.toThrow("offline")
    scopes.delete("amy")
    offline = false
    await expect(amy.query(ids)).rejects.toMatchObject({ status: 404 })
    expect(amy.closed).toBe(true)
    expect(amy.cursor).toBe(0)
    await expect(amy.sync()).rejects.toThrow()
    await expect(amy.write(add("after"))).rejects.toThrow()
    await expect(frame("amy").sync()).rejects.toMatchObject({ status: 404 })
    expect((await page("query", ids)).status).toBe(404)
    expect((await page("exec", "DELETE FROM notes")).status).toBe(404)
    scopes.set("amy", "amy")
    const restored = frame("amy")
    await restored.ready()
    expect(await restored.query(ids)).toEqual([{ id: "private" }])
    deleteUserPluginDatabases("amy")
    schema = structuredClone(spec)
    schema.tables[0]?.columns.push({ name: "added", type: "integer" })
    await bob.write([{ sql: "UPDATE notes SET added=42" }])
    schema = spec
    stopPluginDatabases()
    const rollback = frame("bob")
    await rollback.ready()
    expect(await rollback.query("SELECT added FROM notes")).toEqual(
      Array(3).fill({ added: 42 }),
    )
    schema = structuredClone(spec)
    const column = schema.tables[0]?.columns[2]
    if (column) column.type = "text"
    await expect(frame("bob").sync()).rejects.toThrow(
      "Incompatible shared database schema",
    )
    for (const client of [bob, sales, restored, rollback]) client.dispose()
  })
  const a = frame("user-a")
  const b = frame("user-a")
  afterAll(() => {
    a.dispose()
    b.dispose()
  })

  test("every copy ends on the server's rows, whoever wrote", async () => {
    await a.write([
      {
        sql: "INSERT INTO notes (id, body, data) VALUES (?, ?, ?)",
        params: ["a", "one", { $blob: "AQI=" }],
      },
      {
        sql: "INSERT INTO notes (id, body, roll) VALUES ('r', 'rolled', abs(random()))",
      },
    ])
    expect(await a.query("SELECT id FROM notes ORDER BY id")).toEqual([
      { id: "a" },
      { id: "r" },
    ])
    // The second frame knew nothing yet.
    await b.ready()
    expect(await b.query("SELECT id FROM notes ORDER BY id")).toEqual([
      { id: "a" },
      { id: "r" },
    ])
    const roll = (await a.query("SELECT roll FROM notes WHERE id = 'r'"))[0]
      ?.roll
    // A nondeterministic value was evaluated once, on the server.
    expect(
      (await b.query("SELECT roll FROM notes WHERE id = 'r'"))[0]?.roll,
    ).toBe(roll)
    expect(typeof roll).toBe("number")

    // The page server wrote through its own route.
    const wrote = await pageFetch("/api/plugins/db/exec", {
      stmts: [
        { sql: "INSERT INTO notes (id, body) VALUES ('s', 'from the server')" },
        { sql: "UPDATE notes SET body = 'uno' WHERE id = 'a'" },
        { sql: "INSERT INTO tags (note, tag) VALUES ('a', 'x')" },
      ],
    })
    expect(wrote.status).toBe(200)
    // Three statements, one transaction: one log entry.
    expect(events.at(-1)).toBe(
      'user-1:plugin-db.changed:{"pluginId":"notes-pro","seq":2}',
    )
    await Promise.all([a.sync(), b.sync()])
    expect(await a.query("SELECT body FROM notes WHERE id = 'a'")).toEqual([
      { body: "uno" },
    ])
    expect(await b.query("SELECT id FROM notes ORDER BY id")).toEqual([
      { id: "a" },
      { id: "r" },
      { id: "s" },
    ])

    // Two frames writing at once: one ordered log, the same end.
    await Promise.all([
      a.write([{ sql: "INSERT INTO notes (id, body) VALUES ('x', 'from a')" }]),
      b.write([{ sql: "INSERT INTO notes (id, body) VALUES ('y', 'from b')" }]),
      b.write([
        { sql: "UPDATE notes SET body = 'changed by b' WHERE id = 's'" },
      ]),
    ])
    await Promise.all([a.sync(), b.sync()])
    expect(await dump(a)).toBe(await dump(b))
    expect(await serverDump()).toBe(await dump(a))
    expect((await a.query("SELECT count(*) AS n FROM notes"))[0]?.n).toBe(5)
    // A delete and a key change travel too.
    await a.write([
      { sql: "DELETE FROM notes WHERE id = 'y'" },
      { sql: "UPDATE notes SET id = 'x2' WHERE id = 'x'" },
      { sql: "UPDATE tags SET tag = 'y' WHERE note = 'a'" },
    ])
    expect(await dump(b)).not.toBe(await dump(a))
    await b.sync()
    expect(await dump(b)).toBe(await dump(a))
    expect(await serverDump()).toBe(await dump(a))
    expect(await a.query("SELECT * FROM tags")).toEqual([
      { note: "a", tag: "y" },
    ])
  })

  test("the file outlives the process; a fresh frame resumes from the log", async () => {
    stopPluginDatabases()
    expect(await dump(a)).toBe(await serverDump())
    const fresh = frame("user-a")
    try {
      await fresh.ready()
      expect(await dump(fresh)).toBe(await dump(a))
      await fresh.write([
        { sql: "INSERT INTO notes (id, body) VALUES ('z', 'late')" },
      ])
      await a.sync()
      expect(await dump(a)).toBe(await dump(fresh))
    } finally {
      fresh.dispose()
    }
    expect(pluginDatabasePath("user-1", "notes-pro")).toContain("plugin-db")
  })
})
