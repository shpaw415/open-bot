import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import type { PluginDatabase } from "@open-bot/plugin-kit"
import { httpErrorResponse } from "./http-error"
import { sha256 } from "./passwords"
import {
  deleteAllPluginDatabases,
  deletePluginDatabase,
  deleteUserPluginDatabases,
  handlePluginDb,
  handlePluginDbPage,
  isPluginDbPagePath,
  isPluginDbPath,
  pluginDatabasePath,
  setPluginDbRootForTests,
  stopPluginDatabases,
} from "./plugin-db"
import { clearPluginPageState, registerPageTokenForTests } from "./plugin-pages"
import { createServer } from "./server"

const spec: PluginDatabase = {
  tables: [
    {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "" },
        { name: "hits", type: "integer" },
      ],
      indexes: [{ name: "notes_hits", columns: ["hits"] }],
    },
  ],
}

const user = { id: "user-1", disabled: false, mustChangePassword: false }
const session = { userId: "user-1", expiresAt: Date.now() + 60_000 }
const installed = {
  pluginId: "notes-pro",
  enabled: true,
  manifest: { dashboard: { pages: { entry: "server.ts" }, database: spec } },
}
const plain = {
  pluginId: "plain-pro",
  enabled: true,
  manifest: { dashboard: { pages: { entry: "server.ts" } } },
}
const db = {
  sessionByHash: (hash: string) => (hash === sha256("tok") ? session : null),
  userById: (id: string) => (id === "user-1" ? user : null),
  installedPlugin: (userId: string, pluginId: string) =>
    userId === "user-1" && pluginId === "notes-pro"
      ? installed
      : userId === "user-1" && pluginId === "plain-pro"
        ? plain
        : userId === "user-2" && pluginId === "notes-pro"
          ? { ...installed }
          : null,
  getSetting: () => null,
} as unknown as Db

const events: { userId: string; type: string; properties: unknown }[] = []
const hub = {
  emit(userId: string, event: { type: string; properties?: unknown }) {
    events.push({ userId, type: event.type, properties: event.properties })
  },
}

let dir = ""
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "plugin-db-test-"))
  setPluginDbRootForTests(dir)
  // Generous on a loaded machine; the budget test narrows it for itself.
  process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS = "3000"
})
afterAll(() => {
  stopPluginDatabases()
  clearPluginPageState()
  delete process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS
  rmSync(dir, { force: true, recursive: true })
})

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

// A handler throws what the server's own catch turns into a response.
const http = async (run: () => Promise<Response | null>) => {
  try {
    return (await run()) ?? new Response("not found", { status: 404 })
  } catch (error) {
    return httpErrorResponse(error)
  }
}
const bodyOf = (response: Response): Promise<any> => response.json()
type State = {
  schema: { tables: { name: string; sql: string }[] }
  cursor: number
  floor: number
}
const sessionCall = (path: string, init: RequestInit = {}) =>
  http(() =>
    handlePluginDb(
      new Request(`http://x${path}`, init),
      new URL(`http://x${path}`),
      db,
      user,
      hub,
    ),
  )
const push = (ops: unknown) =>
  sessionCall("/api/plugins/db/notes-pro/push", json("POST", { ops }))
const readState = async (path = "/api/plugins/db/notes-pro/state") =>
  (await bodyOf(await sessionCall(path))) as State

const pageCall = (path: string, token: string | null, body: unknown) =>
  http(() =>
    handlePluginDbPage(
      new Request(`http://x${path}`, {
        ...json("POST", body),
        headers: {
          "content-type": "application/json",
          ...(token ? { "x-open-bot-page-token": token } : {}),
        },
      }),
      new URL(`http://x${path}`),
      db,
      hub,
    ),
  )

describe("plugin database routes (the real database process)", () => {
  test("a push records, a pull replays, and a repeated op runs nothing twice", async () => {
    const response = await push([
      {
        opId: "op-1",
        stmts: [
          {
            sql: "INSERT INTO notes (id, body, hits) VALUES (?, ?, ?)",
            params: ["a", "one", 1],
          },
          { sql: "INSERT INTO notes (id, body) VALUES ('b', 'two')" },
        ],
      },
    ])
    expect(response.status).toBe(200)
    expect(await bodyOf(response)).toEqual({
      applied: [
        {
          opId: "op-1",
          seq: 1,
          results: [
            { changes: 1, lastInsertRowid: 1 },
            { changes: 1, lastInsertRowid: 2 },
          ],
          duplicate: false,
        },
      ],
      cursor: 1,
    })
    expect(events.at(-1)).toEqual({
      userId: "user-1",
      type: "plugin-db.changed",
      properties: { pluginId: "notes-pro", seq: 1 },
    })

    expect(await readState()).toMatchObject({
      schema: { tables: [{ name: "notes" }] },
      cursor: 1,
      floor: 0,
    })
    expect((await readState()).schema.tables[0]?.sql).toContain("PRIMARY KEY")

    const page = await bodyOf(
      await sessionCall("/api/plugins/db/notes-pro/pull?since=0"),
    )
    expect(page.entries).toEqual([
      {
        seq: 1,
        opId: "op-1",
        actor: "client",
        changes: [
          {
            o: "u",
            t: "notes",
            k: ["a"],
            r: { id: "a", body: "one", hits: 1 },
          },
          {
            o: "u",
            t: "notes",
            k: ["b"],
            r: { id: "b", body: "two", hits: null },
          },
        ],
      },
    ])
    expect(page.cursor).toBe(1)
    expect(page.more).toBe(false)
    expect(
      (
        await bodyOf(
          await sessionCall("/api/plugins/db/notes-pro/pull?since=1"),
        )
      ).entries,
    ).toEqual([])

    // A lost answer may be repeated: the first write's results come back
    // and nothing runs — not even different statements under the same id.
    const before = events.length
    const again = await bodyOf(
      await push([{ opId: "op-1", stmts: [{ sql: "DELETE FROM notes" }] }]),
    )
    expect((again.applied as { duplicate: boolean }[])[0]?.duplicate).toBe(true)
    expect(events.length).toBe(before)
    expect((await readState()).cursor).toBe(1)
  })

  test("what SQLite or a limit refuses is the plugin's 400, with the reason", async () => {
    const refused = async (run: () => Promise<Response>) => {
      const response = await run()
      return {
        status: response.status,
        body: (await response.json()) as { code: string; error: string },
      }
    }
    const one = (opId: string, stmts: unknown) => push([{ opId, stmts }])
    expect(
      await refused(() =>
        one("bad-sql", [{ sql: "DELETE FROM sqlite_master" }]),
      ),
    ).toMatchObject({ status: 400, body: { code: "plugin_db_sql" } })
    expect(
      await refused(() =>
        one("dup", [
          { sql: "INSERT INTO notes (id, body) VALUES ('a', 'again')" },
        ]),
      ),
    ).toMatchObject({ status: 400, body: { code: "plugin_db_constraint" } })
    expect(
      await refused(() =>
        one("huge", [
          {
            sql: "INSERT INTO notes (id, body) VALUES ('h', ?)",
            params: ["x".repeat(64 * 1024 + 1)],
          },
        ]),
      ),
    ).toMatchObject({ status: 400, body: { code: "plugin_db_request" } })
    expect(
      await refused(() =>
        one("bind", [
          {
            sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
            params: ["only-one"],
          },
        ]),
      ),
    ).toMatchObject({ status: 400, body: { code: "plugin_db_sql" } })
    expect(await refused(() => push([]))).toMatchObject({
      status: 400,
      body: { code: "plugin_db_request" },
    })
    expect(await refused(() => one("no stmts", []))).toMatchObject({
      status: 400,
    })
    expect(
      await refused(() => one("bad id!", [{ sql: "DELETE FROM notes" }])),
    ).toMatchObject({ status: 400 })
    expect(await refused(() => push("ops"))).toMatchObject({ status: 400 })
    expect(
      await refused(() =>
        sessionCall("/api/plugins/db/notes-pro/pull?since=-1"),
      ),
    ).toMatchObject({ status: 400, body: { code: "bad_request" } })
    expect(
      await refused(() =>
        sessionCall("/api/plugins/db/notes-pro/push", {
          method: "POST",
          body: "{not json",
        }),
      ),
    ).toMatchObject({ status: 400, body: { code: "bad_request" } })
    // A failed write left nothing behind.
    expect((await readState()).cursor).toBe(1)
  })

  test("an unknown plugin, a disabled one or one without a database is 404", async () => {
    for (const pluginId of ["plain-pro", "missing-pro"]) {
      const response = await sessionCall(`/api/plugins/db/${pluginId}/state`)
      expect(response.status, pluginId).toBe(404)
    }
    expect(isPluginDbPath("/api/plugins/db/notes-pro/push")).toBe(true)
    expect(isPluginDbPath("/api/plugins/db/notes-pro/drop")).toBe(false)
    expect(isPluginDbPath("/api/plugins/NOT-A-PLUGIN/state")).toBe(false)
    expect(isPluginDbPath("/api/plugins/installed")).toBe(false)
    // Wrong verbs are refused, not treated as another route.
    expect(
      (await sessionCall("/api/plugins/db/notes-pro/state", json("POST", {})))
        .status,
    ).toBe(405)
  })

  test("two pushes at once are one queue: both land", async () => {
    const both = await Promise.all([
      push([
        {
          opId: "op-p",
          stmts: [{ sql: "INSERT INTO notes (id, body) VALUES ('p', 'p')" }],
        },
      ]),
      push([
        {
          opId: "op-q",
          stmts: [{ sql: "INSERT INTO notes (id, body) VALUES ('q', 'q')" }],
        },
      ]),
    ])
    for (const response of both) expect(response.status).toBe(200)
    expect((await readState()).cursor).toBe(3)
  })

  test("a statement past the budget is stopped and named; the database goes on", async () => {
    const pageToken = "a".repeat(64)
    registerPageTokenForTests("user-1", "notes-pro", pageToken)
    process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS = "300"
    const started = Date.now()
    const slow = await pageCall("/api/plugins/db/query", pageToken, {
      sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) AS n FROM c",
    })
    expect(slow.status).toBe(503)
    expect(((await slow.json()) as { code: string }).code).toBe(
      "plugin_db_timeout",
    )
    expect(Date.now() - started).toBeLessThan(4_000)
    process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS = "3000"
    // The next request starts a fresh process on the same file.
    const answer = await pageCall("/api/plugins/db/query", pageToken, {
      sql: "SELECT count(*) AS n FROM notes",
    })
    expect(await answer.json()).toEqual({ columns: ["n"], rows: [[4]] })
  })

  test("the page server's routes answer its token and nothing else", async () => {
    const pageToken = "e".repeat(64)
    registerPageTokenForTests("user-1", "plain-pro", "b".repeat(64))
    registerPageTokenForTests("user-2", "notes-pro", pageToken)
    const exec = (token: string | null, body: unknown) =>
      pageCall("/api/plugins/db/exec", token, body)
    const query = (token: string | null, body: unknown) =>
      pageCall("/api/plugins/db/query", token, body)

    expect((await exec(null, { sql: "DELETE FROM notes" })).status).toBe(401)
    expect(
      (await exec("c".repeat(64), { sql: "DELETE FROM notes" })).status,
    ).toBe(401)
    expect((await exec("short", { sql: "DELETE FROM notes" })).status).toBe(401)
    // A page server whose plugin declares no database.
    expect((await query("b".repeat(64), { sql: "SELECT 1" })).status).toBe(404)
    // Another user's install of the same plugin is another database.
    const before = events.length
    const wrote = await exec(pageToken, {
      sql: "INSERT INTO notes (id, body) VALUES ('u2', 'theirs')",
    })
    expect(wrote.status).toBe(200)
    expect(((await wrote.json()) as { seq: number }).seq).toBe(1)
    expect(events.slice(before)).toEqual([
      {
        userId: "user-2",
        type: "plugin-db.changed",
        properties: { pluginId: "notes-pro", seq: 1 },
      },
    ])
    // An exec may be a transaction of statements; a failing one writes
    // nothing of it.
    const tx = await exec(pageToken, {
      stmts: [
        { sql: "INSERT INTO notes (id, body) VALUES ('u2b', 'kept')" },
        { sql: "INSERT INTO notes (id, body) VALUES ('u2b', 'dup')" },
      ],
    })
    expect(tx.status).toBe(400)
    expect(((await tx.json()) as { code: string }).code).toBe(
      "plugin_db_constraint",
    )
    expect(
      await (
        await query(pageToken, { sql: "SELECT id FROM notes ORDER BY id" })
      ).json(),
    ).toEqual({ columns: ["id"], rows: [["u2"]] })
    expect((await exec(pageToken, { stmts: [] })).status).toBe(400)
    expect((await query(pageToken, { sql: "SELECT 1" })).status).toBe(200)
    expect((await query(pageToken, {})).status).toBe(400)
    // A read is a read: the page server cannot write through it.
    expect((await query(pageToken, { sql: "DELETE FROM notes" })).status).toBe(
      400,
    )
    expect(isPluginDbPagePath("/api/plugins/db/query")).toBe(true)
    expect(isPluginDbPagePath("/api/plugins/db/exec")).toBe(true)
    expect(isPluginDbPagePath("/api/plugins/db/notes-pro/exec")).toBe(false)
  })

  test("the file outlives its process; deleting it starts over", async () => {
    stopPluginDatabases()
    expect((await readState()).cursor).toBe(3)
    expect(existsSync(pluginDatabasePath("user-1", "notes-pro"))).toBe(true)
    deletePluginDatabase("user-1", "notes-pro")
    expect(existsSync(pluginDatabasePath("user-1", "notes-pro"))).toBe(false)
    deletePluginDatabase("user-1", "notes-pro")
    expect((await readState()).cursor).toBe(0)
    // Another user's file is not this user's to delete.
    expect(existsSync(pluginDatabasePath("user-2", "notes-pro"))).toBe(true)
    deleteUserPluginDatabases("user-2")
    expect(existsSync(pluginDatabasePath("user-2", "notes-pro"))).toBe(false)
    deleteUserPluginDatabases("user-2")
    deleteAllPluginDatabases()
    expect(existsSync(pluginDatabasePath("user-1", "notes-pro"))).toBe(false)
    expect(existsSync(dir)).toBe(false)
  })
})

describe("plugin database through the real listener", () => {
  process.env.PORT = "0"
  const server = createServer(db, {} as never, "127.0.0.1", hub as never)
  afterAll(() => {
    server.stop(true)
    stopPluginDatabases()
  })
  const base = `http://127.0.0.1:${server.port}`
  const cookie = { cookie: "ob_session=tok" }

  test("the dashboard's routes need the session and answer JSON", async () => {
    expect((await fetch(`${base}/api/plugins/db/notes-pro/state`)).status).toBe(
      401,
    )
    const stateResponse = await fetch(
      `${base}/api/plugins/db/notes-pro/state`,
      {
        headers: cookie,
      },
    )
    expect(stateResponse.status).toBe(200)
    expect(stateResponse.headers.get("cache-control")).toBe("no-store")
    const pushed = await fetch(`${base}/api/plugins/db/notes-pro/push`, {
      method: "POST",
      headers: { ...cookie, "content-type": "application/json" },
      body: JSON.stringify({
        ops: [
          {
            opId: "http-1",
            stmts: [
              { sql: "INSERT INTO notes (id, body) VALUES ('h', 'via http')" },
            ],
          },
        ],
      }),
    })
    expect(pushed.status).toBe(200)
    expect(
      (
        await fetch(`${base}/api/plugins/db/notes-pro/state`, {
          method: "POST",
          headers: cookie,
        })
      ).status,
    ).toBe(405)
  })

  test("the page server's routes take the page token, not a cookie or the agent token", async () => {
    const pageToken = "d".repeat(64)
    registerPageTokenForTests("user-1", "notes-pro", pageToken)
    const body = JSON.stringify({ sql: "SELECT count(*) AS n FROM notes" })
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/api/plugins/db/query`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      })
    expect((await post({ cookie: cookie.cookie })).status).toBe(401)
    expect((await post({ authorization: "Bearer anything" })).status).toBe(401)
    expect(
      await (await post({ "x-open-bot-page-token": pageToken })).json(),
    ).toEqual({
      columns: ["n"],
      rows: [[1]],
    })
  })
})
