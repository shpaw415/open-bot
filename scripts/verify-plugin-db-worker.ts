// Behavioral verifier for the plugin database's mirror worker: the real
// wa-sqlite worker (apps/web/src/plugin-db.worker.ts, built by
// apps/web/scripts/message-db-assets.ts) in the host's own Chrome, replaying
// a real server log produced by the control plane's engine.
//
//   bun scripts/verify-plugin-db-worker.ts
//
// What it proves: the worker opens its IndexedDB-backed file, takes the
// server's schema, replays log entries to the server's rows (blobs and
// 64-bit integers included), answers reads, refuses a write, keeps its place
// across a reload of the page (a fresh worker resumes at the stored cursor),
// and keeps two plugins' databases apart. Self-contained: a throwaway
// profile, a loopback static server, no control plane and no desktop.

import { Database } from "bun:sqlite"
import { rmSync } from "node:fs"
import type { PluginDatabase } from "@open-bot/plugin-kit"
import { PluginDbEngine } from "../apps/control/src/plugin-db-engine"
import { launchBrowser, sleep } from "./bench-browser"

const results: [boolean, string][] = []
function check(ok: boolean, label: string, detail?: unknown) {
  results.push([ok, label])
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`)
  if (!ok && detail !== undefined) {
    console.log(`     ${JSON.stringify(detail).slice(0, 800)}`)
  }
}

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

// The server's log, made by the real engine.
const server = new PluginDbEngine(
  new Database(":memory:", { create: true, strict: true, safeIntegers: true }),
  spec,
)
server.write("client", "op-1", [
  {
    sql: "INSERT INTO notes (id, body, hits, data) VALUES (?, ?, ?, ?)",
    params: ["a", "one", 1, new Uint8Array([1, 2, 255])],
  },
  { sql: "INSERT INTO notes (id, body, hits) VALUES ('b', 'two', 1)" },
  { sql: "INSERT INTO tags (note, tag) VALUES ('a', 'x')" },
])
server.write("server", "op-2", [
  // A nondeterministic write: the mirror must hold the server's own values.
  {
    sql: "INSERT INTO notes (id, body, hits) VALUES ('c', 'clock ' || strftime('%Y', 'now'), abs(random()))",
  },
  { sql: "UPDATE notes SET body = 'uno' WHERE id = 'a'" },
  { sql: "DELETE FROM notes WHERE id = 'b'" },
  { sql: "UPDATE tags SET tag = 'y' WHERE note = 'a'" },
])
const first = server.pull(0, 500)
const schema = server.schema()
// What a mirror must hold once it replayed the first page — read before
// the later write exists.
const expected = {
  notes: server.read("SELECT * FROM notes ORDER BY id", []).rows,
  tags: server.read("SELECT * FROM tags", []).rows,
}
// A write made after that page: only a mirror that pulls again holds it.
server.write("client", "op-3", [
  { sql: "INSERT INTO notes (id, body) VALUES ('d', 'four')" },
])
const later = server.pull(first.cursor, 500)

// Build the worker the dashboard really serves.
const build = Bun.spawnSync(
  [process.execPath, "apps/web/scripts/message-db-assets.ts", "public"],
  { stdout: "inherit", stderr: "inherit" },
)
if (build.exitCode !== 0) throw new Error("the worker build failed")

const asset = Bun.file("apps/web/public/message-db/v1/plugin-worker.js")
const wasm = Bun.file("apps/web/public/message-db/v1/wa-sqlite-async.wasm")
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url)
    if (pathname === "/message-db/v1/plugin-worker.js") {
      return new Response(asset, {
        headers: { "content-type": "text/javascript; charset=utf-8" },
      })
    }
    if (pathname === "/message-db/v1/wa-sqlite-async.wasm") {
      return new Response(wasm, {
        headers: { "content-type": "application/wasm" },
      })
    }
    return new Response("<!doctype html><title>mirror</title><body>ok</body>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  },
})
const origin = `http://127.0.0.1:${site.port ?? 0}`

const browser = await launchBrowser({ width: 800, height: 600, dpr: 1 })
try {
  const page = async (expression: string, input: unknown) =>
    browser.evaluate(
      `(async () => { const input = ${JSON.stringify(input)}; ${expression} })()`,
    )

  // The page's side: open a worker, talk the worker's protocol, answer
  // JSON-safe values (a BigInt keeps its digits, bytes become a list).
  const harness = `
    const open = () => {
      const worker = new Worker("/message-db/v1/plugin-worker.js", { type: "module" })
      const waiters = new Map()
      let seq = 0
      worker.onerror = (event) => {
        for (const waiter of waiters.values()) waiter.reject(new Error(event.message || "worker error"))
        waiters.clear()
      }
      worker.onmessage = (event) => {
        const waiter = waiters.get(event.data.id)
        if (!waiter) return
        waiters.delete(event.data.id)
        if (event.data.error !== undefined)
          waiter.reject(Object.assign(new Error(event.data.error), { code: event.data.code }))
        else waiter.resolve(event.data.value)
      }
      const call = (method, ...args) =>
        new Promise((resolve, reject) => {
          const id = ++seq
          const timer = setTimeout(() => reject(new Error("timeout: " + method)), 30000)
          waiters.set(id, {
            resolve: (value) => { clearTimeout(timer); resolve(value) },
            reject: (error) => { clearTimeout(timer); reject(error) },
          })
          worker.postMessage({ id, method, args })
        })
      return { worker, call }
    }
    const plain = (value) => {
      if (typeof value === "bigint") return { bigint: value.toString() }
      if (value instanceof Uint8Array) return { bytes: Array.from(value) }
      return value
    }
    const rows = (list) => list.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, plain(value)])))
  `

  await browser.send("Page.navigate", { url: `${origin}/` })
  await sleep(400)

  const firstRun = await page(
    `${harness}
    const out = {}
    try {
      const mirror = open()
      out.open = await mirror.call("open", input.identity, "notes-pro")
      await mirror.call("schema", input.schema)
      out.applied = await mirror.call("apply", input.first)
      out.notes = rows(await mirror.call("query", "SELECT * FROM notes ORDER BY id", []))
      out.tags = rows(await mirror.call("query", "SELECT * FROM tags", []))
      try {
        await mirror.call("query", "DELETE FROM notes", [])
        out.refused = "it ran"
      } catch (error) { out.refused = error.code || error.message }
      mirror.worker.terminate()
      // Another plugin's database on the same account: its own mirror.
      const other = open()
      out.otherOpen = await other.call("open", input.identity, "other-pro")
      other.worker.terminate()
    } catch (error) {
      out.error = String(error && error.stack || error)
    }
    return out`,
    { identity: "verify-user", schema, first: first.entries },
  )
  check(
    firstRun.error === undefined,
    "the worker opened and replayed the log",
    firstRun,
  )
  if (firstRun.error !== undefined) throw new Error("the mirror worker failed")

  check(firstRun.open === 0, "a fresh mirror starts at cursor 0", firstRun.open)
  check(
    firstRun.applied === first.cursor,
    "replaying the log reaches its cursor",
    firstRun,
  )
  const expectedJson = JSON.stringify({
    notes: expected.notes.map((row) => row.map(wire)),
    tags: expected.tags.map((row) => row.map(wire)),
  })
  const gotJson = JSON.stringify({ notes: firstRun.notes, tags: firstRun.tags })
  // Rows as objects, compared key by key (the wire order is the server's).
  const sameRows =
    sameTable(expected.notes, ["id", "body", "hits", "data"], firstRun.notes) &&
    sameTable(expected.tags, ["note", "tag"], firstRun.tags)
  check(
    sameRows,
    "the mirror holds the server's rows (blobs, 64-bit integers, deletes, key changes)",
    {
      expected: JSON.parse(expectedJson),
      got: JSON.parse(gotJson),
    },
  )
  check(
    firstRun.refused === "plugin_db_sql",
    "a write through the read path is refused",
    firstRun.refused,
  )
  check(
    firstRun.otherOpen === 0,
    "another plugin's database is another mirror",
    firstRun.otherOpen,
  )

  // The page reloads: a fresh worker resumes from the stored cursor and
  // only the entries after it are replayed.
  await browser.send("Page.navigate", { url: `${origin}/?reload=1` })
  await sleep(400)
  const secondRun = await page(
    `${harness}
    const out = {}
    try {
      const mirror = open()
      out.resumed = await mirror.call("open", input.identity, "notes-pro")
      await mirror.call("schema", input.schema)
      out.before = rows(await mirror.call("query", "SELECT id FROM notes ORDER BY id", []))
      out.applied = await mirror.call("apply", input.later)
      out.after = rows(await mirror.call("query", "SELECT id FROM notes ORDER BY id", []))
      // Replaying what was already applied changes nothing.
      out.again = await mirror.call("apply", input.later)
      out.count = rows(await mirror.call("query", "SELECT count(*) AS n FROM notes", []))
      mirror.worker.terminate()
    } catch (error) {
      out.error = String(error && error.stack || error)
    }
    return out`,
    { identity: "verify-user", schema, later: later.entries },
  )
  check(
    secondRun.error === undefined,
    "a reloaded page resumed its mirror",
    secondRun,
  )
  check(
    secondRun.resumed === first.cursor,
    "the stored cursor is where the page stopped",
    secondRun,
  )
  check(
    JSON.stringify(secondRun.before) ===
      JSON.stringify([{ id: "a" }, { id: "c" }]),
    "the rows were still there after the reload",
    secondRun.before,
  )
  check(
    secondRun.applied === later.cursor,
    "the next entries bring it to the server's cursor",
    secondRun,
  )
  check(
    JSON.stringify(secondRun.after) ===
      JSON.stringify([{ id: "a" }, { id: "c" }, { id: "d" }]),
    "the later write is held",
    secondRun.after,
  )
  check(
    secondRun.count?.[0]?.n === 3,
    "replaying twice adds nothing",
    secondRun.count,
  )
} finally {
  browser.close()
  browser.proc.kill()
  rmSync(browser.profile, { recursive: true, force: true })
  site.stop(true)
}

const failed = results.filter(([ok]) => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed ? 1 : 0)

// The server's wire row against the page's JSON-safe row.
function sameTable(
  wireRows: unknown[][],
  columns: string[],
  got: Record<string, unknown>[],
): boolean {
  if (wireRows.length !== got.length) return false
  return wireRows.every((row, index) =>
    columns.every((column, at) => {
      const mine = wire(row[at])
      return JSON.stringify(mine) === JSON.stringify(got[index]?.[column])
    }),
  )
}
function wire(value: unknown): unknown {
  if (value && typeof value === "object") {
    if ("$int" in (value as object)) {
      return { bigint: (value as { $int: string }).$int }
    }
    if ("$blob" in (value as object)) {
      const bytes = Uint8Array.from(
        atob((value as { $blob: string }).$blob),
        (char) => char.charCodeAt(0),
      )
      return { bytes: Array.from(bytes) }
    }
  }
  return value ?? null
}
