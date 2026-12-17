# Chat actions, the open conversation, and the synced database

Read this when the ask is any of: a button in the chat that opens your page beside the conversation; a page that must know which thread is open; data your plugin keeps. All three need a page server and an app tab (`pages-theme.md`) — add them to that scaffold, never instead of it.

## Chat actions (`dashboard.actions`, max 8)

```json
{
  "dashboard": {
    "pages": { "entry": "server.ts", "ui": "server/index.html" },
    "tabs": [{ "id": "notes", "title": "Notes", "kind": "app" }],
    "actions": [{ "id": "open-notes", "label": "Notes", "icon": "📝", "tab": "notes", "path": "/notes", "context": ["thread"], "width": 0.4 }]
  }
}
```

- `tab` is the id of one of this plugin's `kind: "app"` tabs — the page the pane renders; `path` (optional) opens another route of that tab, so several actions can open different pages of one tab.
- `context: ["thread"]` tells the page which conversation is open. The button then waits (disabled) until one is, and the pane follows the conversation while it stays open — switching threads in the chat switches what the page is told, with no reload. Omit it for a page that is not about the conversation.
- `width` (0.25-0.75) is the share of the window the pane asks for when it opens; the person can still drag the divider.

The buttons render in a row under the chat's title bar — one per action, for every enabled plugin. A label is plain text (max 48), an icon an emoji or a material icon name.

## Optional count on the button

Add `"badge": true` to the action and serve `GET /api/action-badge?action=open-notes` (use your action id). Check the page token as for other private reads. Return only `{"count":3}` (nonnegative integer, response ≤1024 bytes, within 3 seconds). Zero or failure hides the badge; above 99 shows `99+`. This is an automatic read **before opening**, never mark items read here. With `context: ["thread"]` the request carries only `x-open-bot-thread` for conversation context. Use the panel's filter, e.g. `SELECT COUNT(*) FROM notes WHERE thread_id = ?` with the header bound as a parameter. Test two threads including one empty. The visible chat refreshes on plugin database changes and every 30 seconds.

## What the page is told: `window.openbot`

For typed access, copy `~/.config/opencode/skills/plugin/sdk.ts` into your frontend sources, include it in `files[]` and import `getOpenBot` relatively. It returns undefined outside the dashboard. If API v1 is essential declare `"compatibility": {"minApiVersion":"1.0.0"}` at manifest root. Await `openbot.system.info()` before checking `openbot.supports("storage.set")`. Use `openbot.storage.set(key, value, scope)` and `get(key, scope)` for browser-local JSON preferences (`user` default, `thread`, `session`, `window`), never secrets or durable records. `openbot.lifecycle.on("suspend", pause)` returns an unsubscribe function; resume on `resume`, refresh on `contextChanged`, and save early because `beforeClose` is best effort.

The dashboard injects `window.openbot` into every plugin frame, ahead of the page's scripts:

- `openbot.context` → `{ plugin: {id}, action: {id}, thread: {id, title, persona} | null }`. `openbot.onContext(listener)` returns an unsubscribe function — render from the listener's argument, because the title can arrive a moment after the id and the whole object is replaced when the conversation changes.
- The page's own `fetch`/XHR calls to its page server carry `x-open-bot-thread`, `x-open-bot-thread-title`, `x-open-bot-thread-persona` (title and persona percent-encoded — `decodeURIComponent`). A header you set yourself is left alone; requests to another origin carry nothing. The document request gets the same facts as query params (`obthread`, `obtitle`, `obpersona`, `obaction`, `obplugin`), so a server-rendered page can use them too.
- `await openbot.pane.navigate(path)` asks the pane to render another of the plugin's routes (the page reloads there), `openbot.pane.setWidth(share)` resizes it, `openbot.pane.close()` closes it.

Store the thread id as an opaque string and scope every query by it (`WHERE thread_id = ?`); never parse it. Do not copy the title or the persona into the database — they are conversation content and they change; keep the id and read the rest from `openbot.context` when you render.

## The synced database (`dashboard.database`)

```json
{
  "dashboard": {
    "pages": { "entry": "server.ts", "ui": "server/index.html" },
    "tabs": [{ "id": "notes", "title": "Notes", "kind": "app" }],
    "database": {
      "tables": [{
        "name": "notes",
        "columns": [
          { "name": "id", "type": "text", "primaryKey": true },
          { "name": "thread_id", "type": "text", "notNull": true },
          { "name": "body", "type": "text", "notNull": true, "default": "" },
          { "name": "updated_at", "type": "integer" }
        ],
        "indexes": [{ "name": "notes_thread", "columns": ["thread_id"] }]
      }]
    }
  }
}
```

One SQLite database for your plugin's own data. The control plane holds the server copy; every dashboard frame holds a mirror in the browser's own SQLite; your page server reads and writes the same data. A write is a transaction on the server copy, and the rows it produces go into one ordered log that every mirror replays — so all copies hold the same rows whoever wrote them, with `random()`, clock functions and rowids evaluated once, on the server.

**In the page** (feature-check first — `window.openbot?.db` is undefined without a database and in the `ob-preview` embed):

```ts
const db = window.openbot?.db
if (!db) show("This page needs the installed plugin.")
const thread = window.openbot.context.thread?.id ?? ""
const { body } = await db.get("SELECT body FROM notes WHERE thread_id = ?", [thread]) ?? { body: "" }
await db.run("INSERT INTO notes (id, thread_id, body) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body", [crypto.randomUUID(), thread, text])
const undo = db.onChange(() => void render())   // another tab or the server wrote
```

`db.get(sql, params)` returns the first row or `undefined`; `db.all(sql, params)` the rows (objects keyed by column); `db.run(sql, params)` → `{changes, lastInsertRowid}`; `db.tx(stmts)` runs `[{sql, params}, …]` in one transaction and returns each statement's result; `db.sync()` pulls now; `db.onChange(listener)` returns an unsubscribe function; `db.status` is `starting` | `ready` | `offline` | `error`. A read is answered from the browser's copy; a write goes to the server and resolves once the copy holds it. Positional `?` params only.

**In the page server** — through the control plane, with the page token it already checks:

```ts
const db = async (route: "query" | "exec", body: unknown) => {
  const base = process.env.OPEN_BOT_CONTROL_URL ?? "http://open-bot:8787"
  const res = await fetch(`${base}/api/plugins/db/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-open-bot-page-token": process.env.OPEN_BOT_PAGE_TOKEN ?? "" },
    body: JSON.stringify(body),
  })
  return res.json()   // {columns, rows} | {seq, results} | {error, code}
}
const notes = (await db("query", { sql: "SELECT id, body FROM notes WHERE thread_id = ?", params: [thread] })).rows
await db("exec", { stmts: [{ sql: "UPDATE notes SET body = ? WHERE id = ?", params: [text, id] }] })
```

The page server's requests learn the conversation from the `x-open-bot-thread*` headers above (on dashboard frames' requests) or from a thread id the page passes in its own API calls.

## Rules (enforced, and the errors to expect)

- **Tables:** 1-32, each with a primary key (one or more `text`/`integer` columns — every copy addresses a row by it), 1-64 columns each, types `text` | `integer` | `real` | `blob` | `numeric`.
- **Reads:** one `SELECT` (or `WITH … SELECT`), at most 1,000 rows. Anything else is refused with `plugin_db_sql`.
- **Writes:** `INSERT` / `UPDATE` / `DELETE` / `REPLACE` on declared tables only — no `PRAGMA`, `ATTACH`, `CREATE`, `ALTER`. At most 32 statements per write and 2,000 changed rows; a statement that fails rolls the whole write back (a unique or not-null violation is `plugin_db_constraint`).
- **Values:** at most 64 KB each. Integers past the safe range cross the wire as `{$int: "…"}` and blobs as `{$blob: "<base64>"}`.
- **Size and time:** the file is capped at 64 MB (`plugin_db_full`); a statement that outlives its 5 s budget is stopped (`503 plugin_db_timeout`) — add the index, page the query.
- **Offline:** a read still answers from the browser's copy; a write fails. Nothing is written locally on its own.
- **Schema changes:** adding a table, column or index migrates every copy on the next open; removing or retyping one does not (what exists stays) — never change a primary key.
- **Lifecycle:** uninstalling the plugin deletes its database; disabling keeps it. A desktop backup includes the user's private plugin databases. Shared databases restore with the control database on restart.

## Test it

For automatic chat checks, use `permissions.messages` with `read: true`, explicit `events` such as `["message.beforeSend"]`, and only required `modify`, `cancel`, `stream` flags. Bundle the seeded SDK with the Bun server, mount `createMessageHandler({beforeSend({text}) { return {action:"allow"} }})` at POST `/openbot/messages`. User enables scope under Config → Plugins → Middleware. Test allow, cancel, confirm and modify with synthetic text. Queue checks run on admission; observer events are best effort. Do not log message bodies or credentials.

For a `dashboard.pages.ui` (or full-stack `entry` + `ui`) plugin after council approval, run `ob-plugin test DIR` for static manifest, UI/server build and database checks, then `ob-plugin dev DIR` under `ob-process`. Open its printed `stageUrl` (chromeless full-bleed stage) or `url` with `ob-chrome navigate`, and drive the opaque sandboxed iframe with `ob-page --frame` and `ob-chrome --frame`. In full-stack mode, `ob-plugin dev` spawns your bundled page server with production flat `files[]` staging, proxies `/api/pages/_frame/<token>/` (HTTP + WebSockets, CORS preflights, `FRAME_STORAGE_SHIM`, `window.openbot`, and header stripping/injection), and backs both `window.openbot.db` and server `/api/plugins/db/{query,exec}` with one shared disposable SQLite worker. Use `controlUrl` to test threads, language, theme, `authMode` (`owner`/`public`/`expired`), and denied permissions, `probeUrl` to verify `kind: "page"` `dataUrl`, action badges, and mentions, and `diagnosticsUrl` to confirm zero escaped root requests or loops. Stop it after testing. Any edit requires fresh approval and a new launch. Report simulator results separately from installed dashboard behavior.

Because this desktop's browser still cannot open the user's signed-in dashboard directly, combine `ob-plugin dev` (full-stack framed UI + simulated `window.openbot` + disposable synced SQLite) with these three complementary checks, and state clearly what only the user's real chat pane confirms:

1. **`bun test` the page's data logic against a stub.** Keep the queries in a small module that takes `db` and the thread id (no DOM, no `window`), and test it with this `window.openbot` — the bridge's shape over an in-memory SQLite holding your declared tables. It lives under `test/`, never in `files[]`: it does not ship.

   ```ts
   // server/notes.ts — the page's data logic, no DOM
   export type Db = {
     all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
     run(sql: string, params?: unknown[]): Promise<{ changes: number; lastInsertRowid: number | null }>
   }
   export const listNotes = (db: Db, threadId: string) =>
     db.all<{ id: string; body: string }>("SELECT id, body FROM notes WHERE thread_id = ? ORDER BY updated_at DESC", [threadId])
   export const addNote = (db: Db, threadId: string, body: string) =>
     db.run("INSERT INTO notes (id, thread_id, body, updated_at) VALUES (?, ?, ?, ?)", [crypto.randomUUID(), threadId, body, Date.now()])
   ```

   ```ts
// test/openbot.ts
import { Database, type SQLQueryBindings } from "bun:sqlite"

type Thread = { id: string; title: string; persona: string | null } | null
type Table = { name: string; columns: { name: string; type: string; primaryKey?: boolean; notNull?: boolean }[] }

/** A `window.openbot` for `bun test`: the bridge's shape over an in-memory SQLite holding the declared tables. */
export function openbotStub(tables: Table[]) {
  const sqlite = new Database(":memory:")
  for (const t of tables)
    sqlite.run(`CREATE TABLE ${t.name} (${t.columns.map((c) => `${c.name} ${c.type}${c.primaryKey ? " PRIMARY KEY" : ""}${c.notNull ? " NOT NULL" : ""}`).join(", ")})`)
  const contextListeners = new Set<(context: unknown) => void>()
  const changeListeners = new Set<() => void>()
  const bind = (params: unknown[]) => params as SQLQueryBindings[]
  const rows = <T>(sql: string, params: unknown[]) => sqlite.query(sql).all(...bind(params)) as T[]
  const run = async (sql: string, params: unknown[] = []) => {
    const { changes, lastInsertRowid } = sqlite.run(sql, bind(params))
    for (const l of changeListeners) l()
    return { changes: Number(changes), lastInsertRowid: lastInsertRowid === null ? null : Number(lastInsertRowid) }
  }
  const openbot = {
    context: { plugin: { id: "test" }, action: { id: "test" }, thread: { id: "ses_a", title: "Thread A", persona: null } as Thread },
    onContext(listener: (context: unknown) => void) { contextListeners.add(listener); return () => contextListeners.delete(listener) },
    pane: { navigate: async () => {}, setWidth: async () => {}, close: async () => {} },
    /** The test switches conversation, as the dashboard does when the person opens another thread. */
    setThread(thread: Thread) { openbot.context = { ...openbot.context, thread }; for (const l of contextListeners) l(openbot.context) },
    db: {
      status: "ready",
      async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []) { return rows<T>(sql, params) },
      async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []) { return rows<T>(sql, params)[0] },
      run,
      async tx(stmts: { sql: string; params?: unknown[] }[]) { const out = []; for (const s of stmts) out.push(await run(s.sql, s.params)); return out },
      async sync() {},
      onChange(listener: () => void) { changeListeners.add(listener); return () => changeListeners.delete(listener) },
    },
  }
  return openbot
}
   ```

   ```ts
// notes.test.ts
import { expect, test } from "bun:test"
import manifest from "./open-bot.plugin.json"
import { openbotStub } from "./test/openbot"
import { addNote, listNotes } from "./server/notes"

// The declared tables, read from the manifest — the stub never drifts from it.
const ob = openbotStub(manifest.dashboard.database.tables)

test("notes are scoped to the conversation and survive a switch", async () => {
  await addNote(ob.db, ob.context.thread?.id ?? "", "first")
  ob.setThread({ id: "ses_b", title: "Thread B", persona: null })
  expect(await listNotes(ob.db, "ses_a")).toHaveLength(1)
  expect(await listNotes(ob.db, "ses_b")).toHaveLength(0)
})
   ```

2. **The installed copy, server side.** After `review.md` and isolated tests, `ob-plugin install --path ~/plugins-create/<slug>` installs a snapshot. Use `ob-plugin page <slug>` for the port. Call a database read route that accepts the exact owner token with `ob-plugin owner-token <slug>` inside the command, never printing the credential. Rows prove the server → control plane → database path. Reject a guard that is open while no owner token is configured; reject placeholders too. A preview token is not valid for the installed database. Never show an error as empty data.

   ```ts
   const notesAuthorized = (req: Request) =>
     authorized(req) ||
     (expectedOwner !== "" && expectedOwner !== "dev-preview" &&
       req.headers.get("x-open-bot-owner-token") === expectedOwner)
   ```
3. **The button is the user's click.** You cannot press it. After 1 and 2, end with one line asking the person to click the button in their chat (it stays disabled until a conversation is open when it declares `context`) and say what should happen — or state plainly that the pane is unverified. Never report the pane as tested.

The `ob-preview` embed carries no `window.openbot` and its server has no page token the control plane knows (its database calls answer 401), so a preview cannot exercise this surface — say so when you show a preview.
