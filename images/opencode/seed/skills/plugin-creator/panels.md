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

## What the page is told: `window.openbot`

The dashboard injects `window.openbot` into every plugin frame, ahead of the page's scripts:

- `openbot.context` → `{ plugin: {id}, action: {id}, thread: {id, title, persona} | null }`. `openbot.onContext(listener)` returns an unsubscribe function — render from the listener's argument, because the title can arrive a moment after the id and the whole object is replaced when the conversation changes.
- The page's own `fetch`/XHR calls to its page server carry `x-open-bot-thread`, `x-open-bot-thread-title`, `x-open-bot-thread-persona` (title and persona percent-encoded — `decodeURIComponent`). A header you set yourself is left alone; requests to another origin carry nothing. The document request gets the same facts as query params (`obthread`, `obtitle`, `obpersona`, `obaction`, `obplugin`), so a server-rendered page can use them too.
- `await openbot.pane.navigate(path)` asks the pane to render another of the plugin's routes (the page reloads there), `openbot.pane.setWidth(share)` resizes it, `openbot.pane.close()` closes it.

Store the thread id as an opaque string and scope every query by it (`WHERE thread_id = ?`); never parse it.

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
- **Lifecycle:** uninstalling the plugin deletes its database; disabling keeps it; plugin databases are not in instance backups yet.

## Test it

`bun test` your server logic against `bun:sqlite` with the same tables. The bridge and the database routes need the real control plane: install the checkout (`ob-plugin install --path ~/plugins-create/<slug>` — it runs with `bun --hot`), then click the chat's action button and exercise the page. The `ob-preview` embed carries no `window.openbot` and its server has no page token the control plane knows (its database calls answer 401), so it cannot exercise this surface — say so when you show a preview.
