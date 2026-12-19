# Synced Databases, Team Pack Sharing & Live Listeners Reference

Read when declaring `dashboard.database`, targeting Team Pack shared databases, or using pack-level `resources.databases[]` (`packDb` / `ob-db`).

## Exact `dashboard.database` limits

- **Tables & columns:** 1–32 tables, 1–64 columns/table, each table requires a primary key (`text` or `integer` columns). Types: `text | integer | real | blob | numeric`. Optional `notNull`, `unique`, and constant-only `default` (string ≤1024 without control chars, finite number, boolean, or `null` — never SQL expressions).
- **Identifiers:** `^[a-z][a-z0-9_]{0,39}$`; no `sqlite*` table names; reserved columns `rowid`, `oid`, `_rowid_` forbidden.
- **Indexes:** max 16/table, max 8 columns/index, optional `unique: true`, globally unique index names distinct from table names.
- **Queries & writes:** reads are one `SELECT` / `WITH … SELECT` (SQL ≤8,000 chars, ≤64 params, ≤1,000 rows); writes allow 1–32 statements, ≤2,000 changed rows, ≤1 MB serialized row changes, ≤64 KB per value, 64 MiB file cap, 5 s statement timeout.

## Team Pack sharing of `dashboard.database`

An admin can distribute any plugin with `dashboard.database` in a Team Pack using `scope: "personal" | "group" | "pack" | "organization"` — **no manifest change required**. `window.openbot.db` and `ctx.db` transparently bind to the shared SQLite file.

Design shareable plugins for concurrent multi-user access:
- Use collision-free primary keys (`crypto.randomUUID()`), never assume a single owner or singleton row without scoping.
- Keep migrations compatible across staged trials and rollbacks (`sharedPluginDbSchema`): never change primary keys; any new column on an existing table must be nullable or carry a constant `default`; avoid adding new `UNIQUE` columns or `UNIQUE` indexes to existing tables.
- Handle `403 plugin_db_access` and `409 plugin_db_binding` gracefully (prompt to reload/reopen when pack membership or scope changes).
- Never store secrets or raw `x-open-bot-thread*` titles/personas in shared tables.

## Pack-level shared SQLite (`resources.databases[]` / `packDb`)

For **cross-plugin** or **agent/CLI (`ob-db`)** data transfer inside a Team Pack, admins declare `resources.databases[]` in the pack config (`id`, optional `name`/`description`, `scope: "pack" | "group" | "organization"`, `groupId`, optional `plugins` allowlist, and standard `schema`).

- **Browser UI (`window.openbot.packDb`, omitted in embedded frames):**
  - `list()` → `PackDatabaseInfo[]` (`{ packId, packName, dbId, name, description, scope, groupId?, plugins?, tables }`)
  - `get(packId, dbId, sql, params?)` / `all(packId, dbId, sql, params?)`
  - `run(packId, dbId, sql, params?, { source? })` → `{ changes, lastInsertRowid, seq, tables }`
  - `tx(packId, dbId, stmts, { source? })` → `{ seq, results, tables }`
  - `onChange(packId, dbId, filter?, (ev) => ...)` → delivers `{ packId, dbId, seq, tables, actor?, source?, at? }`
- **Page server (`ctx.packDb` / `runtime.packDb`):**
  - `list()`, `query`, `all`, `get`, `run`, `tx`, `pull(packId, dbId, { since?, limit? })` → `{ entries, cursor, more }`, `onChange(packId, dbId, listener, opts)`.
- **Desktop CLI / scripts:** load `db` and use `ob-db list|state|query|exec|tx|pull|watch`.
- Feature-check `window.openbot?.packDb` and treat empty `list()` or `404`/`403` cleanly when installed outside a Team Pack.

## Live change listeners & loop prevention

- Both `openbot.db.onChange(filter?, fn)` / `openbot.packDb.onChange(...)` (UI) and `runtime.db.onChange(fn, opts)` / `runtime.packDb.onChange(...)` (page server SSE) support `tables: [...]` filtering and `excludeSource: "my-tag"` loop prevention paired with `{ source: "my-tag" }` on writes.
- Server SSE `PluginDbWatchOptions`: `{ tables?, since?, excludeSource?, reconnectMs?, onError?, onRevoked? }`; reconnects automatically with `?since=<lastSeq>` catch-up and stops on `401`/`403`/`404` or `event: revoked`.
