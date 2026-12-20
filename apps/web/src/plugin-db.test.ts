import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import {
  type DbStatement,
  type DbWireStatement,
  type PluginDatabase,
  parseDbStatement,
} from "../../../packages/plugin-kit/src/database"
import {
  DbEngineError,
  PluginDbEngine,
} from "../../control/src/plugin-db-engine"
import {
  type Fetcher,
  PluginDbClient,
  PluginDbError,
  PluginDbRequestError,
  type PluginDbStatus,
} from "./plugin-db"
import { type MirrorSql, PluginDbMirror } from "./plugin-db-engine"

const spec: PluginDatabase = {
  tables: [
    {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "" },
        { name: "hits", type: "integer" },
      ],
    },
  ],
}

// The control plane, in one process: the real server engine behind the
// three routes a frame's mirror uses. (The database process and the HTTP
// listener are exercised by the control plane's own tests.)
function control(initial: PluginDatabase = spec) {
  let server = new PluginDbEngine(
    new Database(":memory:", {
      create: true,
      strict: true,
      safeIntegers: true,
    }),
    initial,
  )
  let offline = false
  const calls: string[] = []
  const fetcher: Fetcher = async (path, init) => {
    if (offline) return Response.json({ error: "unreachable" }, { status: 502 })
    const url = new URL(path, "http://x")
    const action = url.pathname.split("/").at(-1)
    calls.push(
      `${init?.method ?? "GET"} ${url.searchParams.has("access") ? "access" : action}`,
    )
    if (action === "state") {
      return Response.json({
        binding: "personal",
        shared: false,
        schema: server.schema(),
        cursor: server.cursor(),
        floor: server.floor(),
      })
    }
    if (action === "pull") {
      return Response.json(
        server.pull(Number(url.searchParams.get("since") ?? 0), 200),
      )
    }
    const body = JSON.parse(String(init?.body)) as {
      ops: { opId: string; stmts: DbWireStatement[] }[]
    }
    try {
      const applied = body.ops.map((op) => {
        const outcome = server.write(
          "client",
          op.opId,
          op.stmts.map((item) => {
            const parsed = parseDbStatement(item)
            if (typeof parsed === "string")
              throw new DbEngineError("plugin_db_request", parsed)
            return parsed as DbStatement
          }),
          { compact: false },
        )
        return {
          opId: op.opId,
          seq: outcome.seq,
          results: outcome.results,
          duplicate: outcome.duplicate,
        }
      })
      server.compactIfNeeded()
      return Response.json({ applied, cursor: server.cursor() })
    } catch (error) {
      // What the control plane answers a write SQLite refused.
      const code =
        error instanceof DbEngineError ? error.code : "plugin_db_request"
      return Response.json(
        { error: error instanceof Error ? error.message : "refused", code },
        { status: 400 },
      )
    }
  }
  return {
    fetcher,
    calls,
    get server() {
      return server
    },
    set offline(value: boolean) {
      offline = value
    },
    /** A new version of the plugin: the server takes the wider schema. */
    upgrade(next: PluginDatabase) {
      server = new PluginDbEngine(server.db, next)
    },
  }
}

// A frame's worker: the real mirror on bun:sqlite, spoken to in the
// worker's own message protocol.
function frameWorker(options: { silent?: boolean } = {}) {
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
  let ended = false
  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as ((event: unknown) => void) | null,
    terminate() {
      ended = true
    },
    postMessage(input: { id: number; method: string; args: unknown[] }) {
      const data = structuredClone(input)
      if (options.silent) return
      chain = chain.then(async () => {
        if (ended) return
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

function frame(
  transport: ReturnType<typeof control>,
  options: { worker?: () => Worker } = {},
) {
  const statuses: PluginDbStatus[] = []
  const changes: number[] = []
  const client = new PluginDbClient("notes-pro", "user-a", {
    worker: options.worker ?? (() => frameWorker()),
    fetch: transport.fetcher,
    timeoutMs: 400,
  })
  client.onStatus((status) => statuses.push(status))
  client.onChange((seq) => changes.push(seq))
  return { client, statuses, changes }
}

describe("plugin database client (a frame's mirror and its sync)", () => {
  test("a page reads its own write back, and every frame converges", async () => {
    const transport = control()
    const a = frame(transport)
    const b = frame(transport)
    const written = await a.client.write([
      {
        sql: "INSERT INTO notes (id, body, hits) VALUES (?, ?, ?)",
        params: ["a", "one", 1],
      },
    ])
    expect(written.results).toEqual([{ changes: 1, lastInsertRowid: 1 }])
    expect(await a.client.query("SELECT id, body FROM notes")).toEqual([
      { id: "a", body: "one" },
    ])
    expect(a.client.status).toBe("ready")
    // A read that was refused before it left the frame.
    await expect(a.client.query("DELETE FROM notes")).rejects.toMatchObject({
      code: "plugin_db_sql",
    })
    await expect(
      a.client.query("SELECT * FROM notes WHERE id = ?", [
        "x".repeat(64 * 1024 + 1),
      ]),
    ).rejects.toMatchObject({ code: "plugin_db_request" })

    // Another frame catches up when it syncs.
    await b.client.ready()
    expect(await b.client.query("SELECT id FROM notes")).toEqual([{ id: "a" }])
    // The page server wrote through its own route: both mirrors replay it.
    transport.server.write("server", "srv-1", [
      { sql: "INSERT INTO notes (id, body) VALUES ('b', 'from the server')" },
    ])
    expect(await a.client.sync()).toBe(1)
    expect(await b.client.sync()).toBe(1)
    expect(await a.client.query("SELECT id FROM notes ORDER BY id")).toEqual([
      { id: "a" },
      { id: "b" },
    ])
    expect(await b.client.query("SELECT id FROM notes ORDER BY id")).toEqual([
      { id: "a" },
      { id: "b" },
    ])
    expect(a.changes.length).toBeGreaterThan(0)
    expect(a.statuses.at(-1)).toBe("ready")
    // Only the log is pulled, and one state to start with.
    expect(
      transport.calls.filter((call) => call.endsWith("state")),
    ).toHaveLength(2)
    a.client.dispose()
    b.client.dispose()
  })

  test("a refused write is the plugin's to fix, and nothing changes at home", async () => {
    const transport = control()
    const a = frame(transport)
    await a.client.write([
      { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
    ])
    const refused = a.client.write([
      { sql: "INSERT INTO notes (id, body) VALUES ('a', 'again')" },
    ])
    await expect(refused).rejects.toMatchObject({
      code: "plugin_db_constraint",
      status: 400,
    })
    expect(await a.client.query("SELECT count(*) AS n FROM notes")).toEqual([
      { n: 1 },
    ])
    await expect(
      a.client.write([{ sql: "DELETE FROM sqlite_master" }]),
    ).rejects.toBeInstanceOf(PluginDbRequestError)
    await expect(
      a.client.write([
        { sql: "UPDATE notes SET body = ? WHERE id = ?", params: ["only one"] },
      ]),
    ).rejects.toMatchObject({ code: "plugin_db_sql" })
    a.client.dispose()
  })

  test("without the control plane the mirror still answers; a write does not", async () => {
    const transport = control()
    const a = frame(transport)
    await a.client.write([
      { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
    ])
    transport.offline = true
    await expect(
      a.client.write([
        { sql: "INSERT INTO notes (id, body) VALUES ('b', 'two')" },
      ]),
    ).rejects.toBeInstanceOf(PluginDbRequestError)
    expect(a.client.status).toBe("offline")
    // Reads are the mirror's: what it last held.
    expect(await a.client.query("SELECT id FROM notes")).toEqual([{ id: "a" }])
    await expect(a.client.sync()).rejects.toBeInstanceOf(PluginDbRequestError)
    transport.offline = false
    expect(await a.client.sync()).toBe(0)
    expect(a.client.status).toBe("ready")
    await a.client.ready()
    a.client.dispose()
  })

  test("a plugin whose database is gone says so instead of answering", async () => {
    const client = new PluginDbClient("gone-pro", "user-a", {
      worker: () => frameWorker(),
      fetch: async () =>
        Response.json(
          { error: "plugin database not found", code: "plugin_db_not_found" },
          { status: 404 },
        ),
      timeoutMs: 400,
    })
    await expect(client.query("SELECT 1")).rejects.toMatchObject({
      code: "plugin_db_not_found",
    })
    expect(client.status).toBe("error")
    client.dispose()
  })

  test("a schema the server widened is taken before the page that needs it", async () => {
    const transport = control()
    const a = frame(transport)
    await a.client.write([
      { sql: "INSERT INTO notes (id, body) VALUES ('a', 'one')" },
    ])
    transport.upgrade({
      tables: [
        {
          name: "notes",
          columns: [
            { name: "id", type: "text", primaryKey: true },
            { name: "body", type: "text", notNull: true, default: "" },
            { name: "hits", type: "integer" },
            { name: "pinned", type: "integer", notNull: true, default: 0 },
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
    })
    transport.server.write("server", "srv-wide", [
      { sql: "UPDATE notes SET pinned = 1 WHERE id = 'a'" },
      { sql: "INSERT INTO tags (note, tag) VALUES ('a', 'x')" },
    ])
    expect(await a.client.sync()).toBe(1)
    expect(await a.client.query("SELECT id, pinned FROM notes")).toEqual([
      { id: "a", pinned: 1 },
    ])
    expect(await a.client.query("SELECT * FROM tags")).toEqual([
      { note: "a", tag: "x" },
    ])
    a.client.dispose()
  })

  test("a worker that stops is replaced; a write is never replayed on its own", async () => {
    const transport = control()
    let workers = 0
    const a = frame(transport, {
      worker: () => {
        workers++
        return frameWorker({ silent: workers === 1 })
      },
    })
    await expect(a.client.query("SELECT 1")).rejects.toMatchObject({
      code: "plugin_db_unavailable",
    })
    expect(a.client.status).toBe("error")
    expect(await a.client.query("SELECT 1 AS x")).toEqual([{ x: 1 }])
    expect(workers).toBe(2)
    expect(a.client.status).toBe("ready")
    a.client.dispose()
    await expect(a.client.query("SELECT 1")).rejects.toBeInstanceOf(
      PluginDbError,
    )
  })
})

test("Desktop DB checks each window's lease without disposing a surviving sibling", async () => {
  const server = control()
  const seen: string[] = []
  const client = new PluginDbClient("notes-pro", "user-a", {
    worker: () => frameWorker(),
    fetch: (path, init) => {
      const handle = new Headers(init?.headers).get("x-open-bot-desktop-handle")
      seen.push(`${handle}:${path.split("/").at(-1)?.split("?")[0]}`)
      if (handle !== "live") return Promise.resolve(Response.json(
        { code: "desktop_revoked" }, { status: 403 },
      ))
      return server.fetcher(path, init)
    },
  })
  try {
    await client.ready("live")
    await Promise.all([
      client.sync("live"),
      expect(client.sync("stale")).rejects.toMatchObject({ code: "desktop_revoked" }),
    ])
    const read = (handle: string) => client.query("SELECT id FROM notes", [], 5, handle)
    await expect(read("stale")).rejects.toMatchObject({ code: "desktop_revoked" })
    const write = (handle: string) => client.write(
      [{ sql: "INSERT INTO notes(id) VALUES ('a')" }], undefined, handle,
    )
    await expect(write("stale")).rejects.toMatchObject({ code: "desktop_revoked" })
    expect(client.closed).toBe(false)
    await write("live")
    expect(await read("live")).toEqual([{ id: "a" }])
    expect(seen).toEqual([
      "live:state", "live:pull", "live:pull", "stale:pull", "stale:state",
      "stale:push", "live:push", "live:pull", "live:state",
    ])
    server.offline = true
    await expect(read("live")).rejects.toMatchObject({ status: 502 })
  } finally {
    client.dispose()
  }
})
