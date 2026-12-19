import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"

const script = join(import.meta.dir, "ob-db.sh")

let server: ReturnType<typeof Bun.serve>
let baseUrl = ""
const requests: { method: string; path: string; query: string; body: string }[] =
  []

async function runDb(args: string[], stdin?: string) {
  const proc = Bun.spawn(["bash", script, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      OPEN_BOT_LLM_TOKEN: "test-token",
      OPEN_BOT_CONTROL_URL: baseUrl,
    },
    stdin: stdin === undefined ? undefined : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, stdout, stderr }
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const body = req.method === "POST" ? await req.text() : ""
      requests.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        body,
      })
      if (req.headers.get("authorization") !== "Bearer test-token") {
        return Response.json({ error: "unauthorized" }, { status: 401 })
      }
      if (url.pathname === "/api/pack-db") {
        return Response.json({
          databases: [
            {
              packId: "pack-1",
              dbId: "ops-sync",
              scope: "pack",
              tables: ["tasks"],
            },
          ],
        })
      }
      if (url.pathname === "/api/pack-db/pack-1/ops-sync/state") {
        return Response.json({ cursor: 5, floor: 0, shared: true })
      }
      if (url.pathname === "/api/pack-db/pack-1/ops-sync/query") {
        return Response.json({
          columns: ["id", "title"],
          rows: [
            ["t1", "Hello"],
            ["t2", "World"],
          ],
        })
      }
      if (url.pathname === "/api/pack-db/pack-1/ops-sync/exec") {
        return Response.json({
          seq: 6,
          results: [{ changes: 1, lastInsertRowid: 1 }],
          tables: ["tasks"],
        })
      }
      if (url.pathname === "/api/pack-db/pack-1/ops-sync/pull") {
        return Response.json({ entries: [], cursor: 6, more: false })
      }
      if (url.pathname === "/api/pack-db/pack-1/ops-sync/events") {
        const mode = url.searchParams.get("excludeSource")
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: ready\ndata: {"packId":"pack-1","dbId":"ops-sync","cursor":6}\n\n',
              ),
            )
            if (mode === "trigger-revoke") {
              controller.enqueue(
                encoder.encode(
                  'event: revoked\ndata: {"code":"db_access_revoked"}\n\n',
                ),
              )
            } else {
              controller.enqueue(
                encoder.encode(
                  'event: change\ndata: {"packId":"pack-1","dbId":"ops-sync","seq":7,"tables":["tasks"],"source":"other"}\n\n',
                ),
              )
            }
            controller.close()
          },
        })
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

describe("ob-db CLI", () => {
  test("list, state, query (--objects), exec (--source), tx (stdin), pull", async () => {
    const listed = await runDb(["list"])
    expect(listed.code, listed.stderr).toBe(0)
    expect(JSON.parse(listed.stdout).databases[0].dbId).toBe("ops-sync")

    const state = await runDb(["state", "pack-1", "ops-sync"])
    expect(state.code, state.stderr).toBe(0)
    expect(JSON.parse(state.stdout).cursor).toBe(5)

    const queried = await runDb([
      "query",
      "pack-1",
      "ops-sync",
      "SELECT id, title FROM tasks",
      "[]",
      "--limit",
      "10",
      "--objects",
    ])
    expect(queried.code, queried.stderr).toBe(0)
    expect(JSON.parse(queried.stdout)).toEqual([
      { id: "t1", title: "Hello" },
      { id: "t2", title: "World" },
    ])
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      sql: "SELECT id, title FROM tasks",
      params: [],
      limit: 10,
    })

    const execed = await runDb([
      "exec",
      "pack-1",
      "ops-sync",
      "INSERT INTO tasks (id, title) VALUES (?, ?)",
      '["t3","New"]',
      "--source",
      "cli-worker",
    ])
    expect(execed.code, execed.stderr).toBe(0)
    expect(JSON.parse(execed.stdout).tables).toEqual(["tasks"])
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      sql: "INSERT INTO tasks (id, title) VALUES (?, ?)",
      params: ["t3", "New"],
      source: "cli-worker",
    })

    const tx = await runDb(
      ["tx", "pack-1", "ops-sync", "-", "--source", "batch"],
      '[{"sql":"DELETE FROM tasks WHERE id=?","params":["t1"]}]',
    )
    expect(tx.code, tx.stderr).toBe(0)
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      stmts: [{ sql: "DELETE FROM tasks WHERE id=?", params: ["t1"] }],
      source: "batch",
    })

    const pulled = await runDb(["pull", "pack-1", "ops-sync", "--since", "5"])
    expect(pulled.code, pulled.stderr).toBe(0)
    expect(requests.at(-1)!.query).toBe("?since=5&limit=200")
  })

  test("watch streams change event (--once) and exits 3 on revoked", async () => {
    const watched = await runDb([
      "watch",
      "pack-1",
      "ops-sync",
      "--tables",
      "tasks",
      "--since",
      "6",
      "--exclude-source",
      "me",
      "--once",
      "--timeout",
      "5",
    ])
    expect(watched.code, watched.stderr).toBe(0)
    const ev = JSON.parse(watched.stdout.trim())
    expect(ev.seq).toBe(7)
    expect(ev.tables).toEqual(["tasks"])
    expect(requests.at(-1)!.query).toContain("tables=tasks")
    expect(requests.at(-1)!.query).toContain("excludeSource=me")

    const revoked = await runDb([
      "watch",
      "pack-1",
      "ops-sync",
      "--exclude-source",
      "trigger-revoke",
      "--timeout",
      "5",
    ])
    expect(revoked.code).toBe(3)
    expect(revoked.stderr).toContain("db_access_revoked")
  })

  test("validates missing args and invalid JSON params with exit 2", async () => {
    expect((await runDb([])).code).toBe(2)
    expect(
      (await runDb(["query", "pack-1", "ops-sync", "SELECT 1", "not-json"]))
        .code,
    ).toBe(2)
    expect(
      (await runDb(["tx", "pack-1", "ops-sync", '{"not":"array"}'])).code,
    ).toBe(2)
  })
})
