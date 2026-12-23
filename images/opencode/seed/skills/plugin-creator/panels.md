# Chat actions, the open conversation, and the synced database

For a native button on a reply or composer, dictation or read-aloud, use [dashboard actions](dashboard-actions.md). These controls work without giving the plugin thread context.

Read this when the ask is any of: a button in the chat that opens your page beside the conversation; a page that must know which thread is open; data your plugin keeps. All three need a page server and an app tab (`pages-theme.md`) — add them to that scaffold, never instead of it.

For independent windows in **Desktop Mode** (`/desk`), read `desktop-mode.md` for `openbot.window` capabilities, dirty state, checkpoints and recovery. A thread action stays bound to its original conversation there. Switching Chat away suspends the view. Returning can resume it, but changing or closing Chat invalidates pending thread handoffs. Never retry a delivery automatically.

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
- `context: ["thread"]` tells the page which conversation is open. The button waits until one is open. In Classic the pane follows the conversation while it stays open — switching threads in the chat switches what the page is told, with no reload. Omit it for a page that is not about the conversation. Optional `threadImages: true` exposes `openbot.images` (`reference/shell-surfaces.md`).
- In Classic, `width` (0.25-0.75) is the share of the window the pane asks for when it opens; the person can still drag the divider.

The buttons render in a row under the chat's title bar — one per action, for every enabled plugin. A label is plain text (max 48), an icon an emoji or a material icon name.

## Optional count on the button

Add `"badge": true` to the action and register `actionBadges: { "open-notes": async (ctx) => ... }` in `definePluginServer` (`server.md`). The framework mounts `GET /api/action-badge?action=<id>` with `"owner"` auth, validates non-negative safe integers and the ≤1024-byte cap, and returns `204` on `null` (zero or failure hides the badge; above 99 shows `99+`, 3-second budget). This is an automatic read **before opening**, never mark items read here. With `context: ["thread"]` the request carries `x-open-bot-thread` (`ctx.thread?.id`). Use the panel's filter, e.g. `ctx.db.get("SELECT COUNT(*) AS n FROM notes WHERE thread_id = ?", [ctx.thread.id])`. Test two threads including one empty. The visible chat refreshes on plugin database changes and every 30 seconds.

## What the page is told: `window.openbot`

For [React apps](react.md), keep `compatibility.minApiVersion` at least `1.5.0` and use `useBridge()`, `useCapabilities()` and `useThread()` under `PluginProvider`. The hooks handle capability discovery. Skip the SDK copy.

For typed access in a plain app, copy `~/.config/opencode/skills/plugin/sdk.ts` (self-contained, zero external imports) into your frontend sources, include it in `files[]`, and import `getOpenBot` and `isOpenBotError` relatively. `getOpenBot()` returns `undefined` outside the dashboard. Declare `compatibility.minApiVersion` of at least `1.1.0` for `@open-bot/plugin-server` plugins (or `"1.0.0"` only for legacy raw servers needing frame SDK v1).

Read `openbot.apiVersion` and `await openbot.system.info()` (`{ apiVersion, language, theme, capabilities }`) before checking `openbot.supports("storage.set")`. Use `openbot.storage.{get,set,remove,keys}` (`user` default, `thread`, `session`, `window`) for browser-local JSON preferences, never secrets or durable records. `openbot.lifecycle.state` reports `"running" | "suspended" | "closing"`, and `openbot.lifecycle.on("suspend", pause)` returns an unsubscribe function; resume on `resume`, refresh on `contextChanged`, and save early because `beforeClose` is best effort.

The dashboard injects `window.openbot` into every plugin frame, ahead of the page's scripts:

- `openbot.context` → `{ plugin: {id}, action: {id}, thread: {id, title, persona, folder?: {id, name}, project?: {id, slug, name, inherited}} | null, params?, embedded? }`. `openbot.onContext(listener)` returns an unsubscribe function — render from the listener's argument, because the title can arrive a moment after the id and the whole object is replaced when the conversation or launch arguments change. When opened with arguments (`obparams`) or rendered embedded (`obembed=1`), `context.params` holds the JSON object synchronously on boot and `context.embedded` is `true` inside an embedded iframe (note: `openbot.db` and `openbot.packDb` are omitted in embedded frames — use your page server routes).
- `openbot.apps` → `list({ extension?, format?, pluginId? })` discovers enabled app tabs (combining `dashboard.tabs[].extensions` — `.ext`, `url`/`url:https`, `base64`/`data-url`, `image/*`, `json`, etc. — and `dashboard.fileHandlers`), `open({ app?, pluginId?, tab?, extension?, format?, path?, params?, target?, width? })` opens an app with arguments (or a host "Open with…" chooser when only `extension`/`format` is given), `embed(...)` / `render(el, ...)` embeds an app in an opaque-origin iframe, and `onOpen((event) => ...)` receives live zero-refresh file/argument handoffs when a Classic split pane or a selected Desktop window receives the launch (callers receive `status: "already_open"` and `url: null` / `iframe: null` so they skip rendering a duplicate iframe; pass `forceEmbed: true` to embed anyway). For live cross-plugin data transfer via strict canonical intents (`apps.handle`, `apps.listIntents`, `apps.request` with strict canonical formats and automatic `offers`/`returns` negotiation), load the standalone **`intent`** skill (single source of truth for receiver & sender examples). Prefix desktop file paths with **`filepath:<absolute-filepath>`** so the API verifies the file exists before forwarding (otherwise returning `code: "file_not_found"`, message `"the file does not exists"`). See **`apps-handoff.md`** for full "Open with…" / embed examples.
- The page's own `fetch`/XHR calls to its page server carry `x-open-bot-thread`, `x-open-bot-thread-title`, `x-open-bot-thread-persona`, plus authoritatively resolved `x-open-bot-thread-folder-id`, `x-open-bot-thread-folder`, `x-open-bot-thread-project`, `x-open-bot-thread-project-id`, `x-open-bot-thread-project-name`, and `x-open-bot-thread-project-inherited` (`"1"|"0"`) headers (title/persona/folder/project-name are percent-encoded; `@open-bot/plugin-server`'s `ctx.thread` decodes all of these automatically). A header you set yourself is left alone; requests to another origin carry nothing. The document request gets the same facts as query params (`obthread`, `obtitle`, `obpersona`, `obaction`, `obplugin`, `obfolderid`, `obfolder`, `obproject`, `obprojectid`, `obprojectname`, `obprojectinherited`, plus `obparams`, `obtheme`, and `obembed=1`).
- `await openbot.pane.navigate(path)` asks the pane to render another of the plugin's routes (the page reloads there), `openbot.pane.setWidth(share)` resizes a Classic split when supported, `openbot.pane.close()` closes it.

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
const ob = window.openbot
if (!ob?.db) {
  show("This page needs the installed plugin.")
  return
}
const thread = ob.context.thread?.id ?? ""
const row = (await ob.db.get<{ body: string }>("SELECT body FROM notes WHERE thread_id = ?", [thread])) ?? { body: "" }
const noteId = existingId ?? crypto.randomUUID()
await ob.db.run("INSERT INTO notes (id, thread_id, body) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body", [noteId, thread, text])
const undo = ob.db.onChange(() => void render())   // another tab or the server wrote
```

`db.get(sql, params)` returns the first row or `undefined`; `db.all(sql, params)` the rows (objects keyed by column); `db.run(sql, params, opts?)` → `{changes, lastInsertRowid}`; `db.tx(stmts, opts?)` runs `[{sql, params}, …]` in one transaction and returns `{seq, results}` (each entry `{changes, lastInsertRowid}`); `db.sync()` pulls now; `db.onChange(listener)` or `db.onChange({ tables, excludeSource }, listener)` returns an unsubscribe function and delivers `(seq, { seq, tables, source? })`; `db.status` is `starting` | `ready` | `offline` | `error`. Pass `{ source: "my-tag" }` on writes and `excludeSource: "my-tag"` on listeners to avoid self-trigger loops. A read is answered from the browser's copy; a write goes to the server and resolves once the copy holds it. Positional `?` params only.

**Pack-level shared SQLite databases (`window.openbot.packDb`):** When a Team Pack declares `resources.databases[]` for cross-user / cross-plugin sharing, authorized plugins in that pack can call `ob.packDb.list()`, `.get(packId, dbId, sql, params)`, `.all(...)`, `.run(..., opts?)`, `.tx(..., opts?)`, and subscribe to live updates with `ob.packDb.onChange(packId, dbId, { tables?, excludeSource? }, (ev) => ...)`.

**In the page server** — use `ctx.db` / `runtime.db` (and `ctx.packDb` / `runtime.packDb` for pack-level shared databases) from `@open-bot/plugin-server` (`server.md`), which forwards `x-open-bot-page-token`, encodes/decodes `$int`/`$blob`, supports live SSE change listeners (`runtime.db.onChange(fn, { tables?, since?, excludeSource? })` and `runtime.packDb.onChange(packId, dbId, fn, opts)`), and throws typed `PluginDbError`:

```ts
const notes = await ctx.db.all<{ id: string; body: string }>(
  "SELECT id, body FROM notes WHERE thread_id = ?",
  [ctx.thread?.id ?? ""],
)
await ctx.db.run("UPDATE notes SET body = ? WHERE id = ?", [text, id])
await ctx.db.tx([{ sql: "DELETE FROM notes WHERE id = ?", params: [id] }])
```

*(Legacy `1.0.0` raw servers without `@open-bot/plugin-server` call `POST ${process.env.OPEN_BOT_CONTROL_URL ?? "http://open-bot:8787"}/api/plugins/db/{query,exec}` with `x-open-bot-page-token` directly.)*

The page server's requests learn the conversation from `ctx.thread` (decoded from `x-open-bot-thread*` headers on dashboard frames' requests) or from a thread id the page passes in its own API calls.

## Rules (enforced, and the errors to expect)

- **Tables & indexes:** 1-32 tables, each with a primary key (one or more `text`/`integer` columns — every copy addresses a row by it), 1-64 columns each, types `text` | `integer` | `real` | `blob` | `numeric`, optional `notNull`/`unique`/`default` (constant string ≤1024 without control chars, finite number, boolean, or `null` — never SQL expressions). Identifiers match `^[a-z][a-z0-9_]{0,39}$` (no `sqlite*` table names; reserved columns `rowid`/`oid`/`_rowid_` forbidden). Up to 16 indexes per table (max 8 columns each, optional `unique: true`, index names globally unique and distinct from table names).
- **Reads:** one `SELECT` (or `WITH … SELECT`), SQL ≤8,000 chars, ≤64 params, at most 1,000 rows. Anything else is refused with `plugin_db_sql`.
- **Writes:** `INSERT` / `UPDATE` / `DELETE` / `REPLACE` on declared tables only — no `PRAGMA`, `ATTACH`, `CREATE`, `ALTER`. At most 32 statements per write, 2,000 changed rows, and 1 MB of serialized row changes; a statement that fails rolls the whole write back (a unique or not-null violation is `plugin_db_constraint`).
- **Values:** at most 64 KB each. Integers past the safe range cross the wire as `{$int: "…"}` and blobs as `{$blob: "<base64>"}`.
- **Size and time:** the file is capped at 64 MB (`plugin_db_full`); a statement that outlives its 5 s budget is stopped (`503 plugin_db_timeout`) — add the index, page the query.
- **Offline:** a read still answers from the browser's copy; a write fails. Nothing is written locally on its own.
- **Schema changes:** adding a table, column or index migrates every copy on the next open; removing or retyping one does not (what exists stays) — never change a primary key.
- **Team Pack sharing & pack-level `packDb`:** an admin can share any plugin's `dashboard.database` via Team Packs (`personal | group | pack | organization`) with zero manifest changes, and cross-plugin/agent sharing uses pack `resources.databases[]` (`window.openbot.packDb` / `ctx.packDb` / `ob-db`). Read **`reference/databases-sync.md`** for multi-user schema compatibility (`sharedPluginDbSchema`), `403`/`409` handling, `source`/`excludeSource` live listeners, and exact identifier/index caps.
- **Lifecycle:** uninstalling the plugin deletes its database; disabling keeps it. A desktop backup includes the user's private plugin databases. Shared databases restore with the control database on restart.

## Test it

For automatic chat checks, declare `permissions.messages` with `read: true`, explicit `events` such as `["message.beforeSend"]`, and only required `modify`, `cancel`, `stream` flags, then add `messages: { beforeSend(payload, runtime) { return { action: "allow" } } }` to `definePluginServer` (`server.md` — mounts `POST /openbot/messages` with middleware auth automatically; legacy `1.0.0` raw servers used `createMessageHandler` from the bundled SDK). User enables scope under Config → Plugins → Middleware. Test allow, cancel, confirm and modify with synthetic text. Queue checks run on admission; observer events are best effort. Do not log message bodies or credentials.

For a `dashboard.pages.ui` (or full-stack `entry` + `ui`) plugin after council approval, run `ob-plugin test DIR` for static manifest, UI/server build and database checks, then `ob-plugin dev DIR` under `ob-process`. Open its printed `stageUrl` (chromeless full-bleed stage) or `url` with `ob-chrome navigate`, and drive the opaque sandboxed iframe with `ob-page --frame` and `ob-chrome --frame`. In full-stack mode, `ob-plugin dev` spawns your bundled page server with production flat `files[]` staging, proxies `/api/pages/_frame/<token>/` (HTTP + WebSockets, CORS preflights, `FRAME_STORAGE_SHIM`, `window.openbot`, and header stripping/injection), and backs both `window.openbot.db` and server `/api/plugins/db/{query,exec}` with one shared disposable SQLite worker. Use `controlUrl` to test threads, language, theme, `authMode` (`owner`/`public`/`expired`), and denied permissions, `probeUrl` to verify `kind: "page"` `dataUrl`, action badges, and mentions, and `diagnosticsUrl` to confirm zero escaped root requests or loops. Stop it after testing. Any edit requires fresh approval and a new launch. Report simulator results separately from installed dashboard behavior.

Because this desktop's browser still cannot open the user's signed-in dashboard directly, combine `ob-plugin dev` (full-stack framed UI + simulated `window.openbot` + disposable synced SQLite) with these three complementary checks, and state clearly what only the user's real chat pane confirms:

1. **`bun test` the page's data logic against a stub.** Keep the queries in a small module that takes `db` and the thread id (no DOM, no `window`), and test it with this `window.openbot` — the bridge's shape over an in-memory SQLite holding your declared tables. It lives under `test/`, never in `files[]`: it does not ship.

   ```ts
   // server/notes.ts — the page's data logic, no DOM
   export type Db = {
     all<T extends Record<string, unknown> = Record<string, unknown>>(
       sql: string,
       params?: readonly (string | number | null)[],
     ): Promise<T[]>
     run(
       sql: string,
       params?: readonly (string | number | null)[],
     ): Promise<{ changes: number; lastInsertRowid: unknown }>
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
  for (const t of tables) {
    const pkCols = t.columns.filter((c) => c.primaryKey).map((c) => c.name)
    const defs = t.columns.map((c) => `${c.name} ${c.type}${c.notNull ? " NOT NULL" : ""}`)
    if (pkCols.length > 0) defs.push(`PRIMARY KEY (${pkCols.join(", ")})`)
    sqlite.run(`CREATE TABLE ${t.name} (${defs.join(", ")})`)
  }
  const contextListeners = new Set<(context: unknown) => void>()
  const changeListeners = new Set<() => void>()
  const bind = (params: readonly unknown[]) => params as SQLQueryBindings[]
  const rows = <T>(sql: string, params: readonly unknown[]) => sqlite.query(sql).all(...bind(params)) as T[]
  let seq = 0
  const run = async (sql: string, params: readonly unknown[] = []) => {
    const { changes, lastInsertRowid } = sqlite.run(sql, bind(params))
    for (const l of changeListeners) l()
    return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) }
  }
  const openbot = {
    context: { plugin: { id: "test" }, action: { id: "test" }, thread: { id: "ses_a", title: "Thread A", persona: null } as Thread },
    onContext(listener: (context: unknown) => void) { contextListeners.add(listener); return () => contextListeners.delete(listener) },
    pane: { navigate: async () => {}, setWidth: async () => {}, close: async () => {} },
    /** The test switches conversation, as the dashboard does when the person opens another thread. */
    setThread(thread: Thread) { openbot.context = { ...openbot.context, thread }; for (const l of contextListeners) l(openbot.context) },
    db: {
      status: "ready",
      async all<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) { return rows<T>(sql, params) },
      async get<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) { return rows<T>(sql, params)[0] },
      run,
      async tx(stmts: readonly { sql: string; params?: readonly unknown[] }[]) { const results: { changes: number; lastInsertRowid: number }[] = []; for (const s of stmts) results.push(await run(s.sql, s.params)); return { seq: ++seq, results } },
      async sync() { return seq },
      onChange(
        filterOrListener: { tables?: readonly string[]; excludeSource?: string } | ((seq: number, detail: { seq: number; tables: string[] }) => void),
        maybeListener?: (seq: number, detail: { seq: number; tables: string[] }) => void,
      ) {
        const listener = typeof filterOrListener === "function" ? filterOrListener : maybeListener
        if (!listener) return () => {}
        const wrap = () => listener(seq, { seq, tables: [] })
        changeListeners.add(wrap)
        return () => changeListeners.delete(wrap)
      },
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

2. **The installed copy, server side.** After `review.md` and isolated tests, `ob-plugin install --path ~/plugins-create/<slug>` installs a snapshot. Use `ob-plugin page <slug>` for the port. Call a database read route with `ob-plugin owner-token <slug>` (pass `--rotate` if you ever need to rotate it) inside the command, never printing the credential. Rows prove the server → control plane → database path. `@open-bot/plugin-server` enforces exact owner-token auth by default (`401` when unconfigured/invalid, `403` without owner token). Reject any legacy raw-server guard that is open while no owner token is configured; reject placeholders too. A preview token is not valid for the installed database. Never show an error as empty data.

   ```ts
   // Legacy 1.0.0 raw Bun.serve reference only (handled automatically by @open-bot/plugin-server):
   const notesAuthorized = (req: Request) =>
     authorized(req) ||
     (expectedOwner !== "" && expectedOwner !== "dev-preview" &&
       req.headers.get("x-open-bot-owner-token") === expectedOwner)
   ```
3. **Live dashboard check (`ui-control`) or user's click.** If the user currently has an active dashboard tab open, you can load `ui-control` (`ob-ui`) to inspect/drive the live dashboard tab, split panes (`--pane secondary`), and plugin iframes (`--frame`); otherwise leave the final chat-button/pane click to the user (it stays disabled until a conversation is open when it declares `context`) and say what should happen — or state plainly that the pane is unverified. Never report the pane as tested without actually verifying it.

The `ob-preview` embed carries no `window.openbot` and its server has no page token the control plane knows (its database calls answer 401), so a preview cannot exercise this surface — say so when you show a preview.
