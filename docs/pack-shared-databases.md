# Pack Shared SQLite Databases & Live Change Listeners

Team Packs can optionally declare one or more **shared SQLite databases** directly in the pack configuration (`resources.databases`) for cross-user and cross-plugin data transfer, synchronization, and live updates.

This complements per-plugin `dashboard.database` sharing (where one plugin shares its own database across users via `scope: "group" | "pack" | "organization"`): a pack-level database is owned by the pack, can be accessed by multiple plugins inside that pack as well as desktop agents/CLIs, and pushes live change notifications to browser UIs, page servers, and CLI watchers.

## Pack configuration (`resources.databases`)

Add a `databases` array (up to 16 databases per pack) under `draft.resources` via **Admin → Team Packs → Contenu → Bases SQLite partagées** or `ob-pack`:

```json
{
  "resources": {
    "databases": [
      {
        "id": "team-handoff",
        "name": "Team Handoff",
        "description": "Shared queue for cross-user and cross-plugin sync",
        "scope": "pack",
        "plugins": ["crm-app", "billing-app"],
        "schema": {
          "tables": [
            {
              "name": "tasks",
              "columns": [
                { "name": "id", "type": "text", "primaryKey": true },
                { "name": "title", "type": "text", "notNull": true },
                { "name": "status", "type": "text", "notNull": true, "default": "open" },
                { "name": "updated_at", "type": "integer", "notNull": true }
              ],
              "indexes": [
                { "name": "tasks_status", "columns": ["status"] }
              ]
            }
          ]
        }
      }
    ]
  }
}
```

### Fields

| Field | Required | Rules |
| --- | --- | --- |
| `id` | Yes | Lowercase letters, digits, hyphens (`^[a-z0-9][a-z0-9-]{1,62}$`), unique in the pack |
| `name` | No | Display name (1–80 chars, defaults to `id`) |
| `description` | No | Optional description (up to 400 chars) |
| `scope` | No | `"pack"` *(default)*, `"group"`, or `"organization"` |
| `groupId` | When `scope === "group"` | Group ID from the Team Packs catalog |
| `plugins` | No | Optional allowlist of plugin IDs (up to 32). When omitted, every plugin declared in that pack may access the database |
| `schema` | Yes | Standard `dashboard.database` schema (1–32 tables, each with a primary key, validated by `validatePluginDatabase`) |

### Scopes & storage

- **`pack`** *(default)*: shared by all authorized members of that pack (`owner = pack-db:pack:<packId>`).
- **`group`**: shared by authorized pack members who also belong to `groupId` (`owner = pack-db:group:<groupId>`).
- **`organization`**: shared across authorized members of packs referencing the same `id` at organization scope (`owner = pack-db:organization`).

Files live under `DATA_DIR/plugin-db/shared/<sha256(owner)>/<dbId>.sqlite` and run inside the isolated `plugin-db-process.ts` SQLite worker (WAL mode, 64 MiB cap, 5 s statement budget, screened SQL, and `sharedPluginDbSchema` compatibility checks across trials and rollbacks).

## Live change listeners

Every committed write records touched table names (`tables: string[]`) from the SQLite change log (`_ob_log`) and dispatches lightweight metadata-only change notifications (no row payloads on the event bus):

- **Dashboard event stream (`EventHub`):**
  - `plugin-db.changed`: `{ pluginId, seq, tables, source? }`
  - `pack-db.changed`: `{ packId, dbId, seq, tables, actor, source?, at }`
- **SSE live endpoints (metadata + cursor catch-up + immediate revocation):**
  - `GET /api/plugins/db/events?tables=a,b&since=N&excludeSource=TAG` (`x-open-bot-page-token`)
  - `GET /api/plugins/pack-db/:packId/:dbId/events?tables=a,b&since=N&excludeSource=TAG` (`x-open-bot-page-token`)
  - `GET /api/pack-db/:packId/:dbId/events?tables=a,b&since=N&excludeSource=TAG` (session cookie or desktop agent bearer token)

### Loop prevention & reconnect catch-up

- Pass a `source` tag on writes (`{ source: "my-plugin" }` or `--source my-worker`) and pass `excludeSource: "my-plugin"` when subscribing so a listener ignores its own writes and avoids ping-pong loops.
- Pass `since=<lastSeq>` when reconnecting. If the database cursor advanced while disconnected, the server emits an immediate `change` event with `catchUp: true` right after `ready`.
- Authorization is re-checked on connect and before every emitted event. On revocation, the stream emits `event: revoked` and closes immediately.

## Usage across surfaces

### 1. Browser plugin UI (`window.openbot`)

```ts
const ob = window.openbot!

// Table-filtered listener on the plugin's own synced DB (1-arg onChange(seq) still works)
const stopOwn = ob.db?.onChange(
  { tables: ["notes"], excludeSource: "notes-ui" },
  (seq, detail) => {
    console.log("updated", seq, detail.tables)
  },
)

// Access a pack shared SQLite database from any authorized plugin in the pack
const dbs = await ob.packDb!.list()
const rows = await ob.packDb!.all(packId, "team-handoff", "SELECT * FROM tasks WHERE status = ?", ["open"])
await ob.packDb!.run(
  packId,
  "team-handoff",
  "INSERT INTO tasks (id, title, status, updated_at) VALUES (?, ?, ?, ?)",
  [id, "Review invoice", "open", Date.now()],
  { source: "crm-ui" },
)

// Live updates pushed into the iframe whenever another user, plugin, or agent writes
const stopPack = ob.packDb!.onChange(
  packId,
  "team-handoff",
  { tables: ["tasks"], excludeSource: "crm-ui" },
  (ev) => {
    console.log("pack DB changed", ev.seq, ev.tables)
  },
)
```

### 2. Plugin page server (`@open-bot/plugin-server`)

```ts
// Live listener on the plugin's own DB
const unsub = runtime.db.onChange(
  (ev) => console.log("plugin db changed", ev.seq, ev.tables),
  { tables: ["notes"], excludeSource: "notes-server" },
)

// Cross-plugin / cross-user access to a pack shared DB
const dbs = await ctx.packDb.list()
const open = await ctx.packDb.all(packId, "team-handoff", "SELECT * FROM tasks WHERE status = ?", ["open"])
await ctx.packDb.run(
  packId,
  "team-handoff",
  "UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?",
  ["done", Date.now(), taskId],
  { source: "billing-server" },
)
const unsubPack = runtime.packDb.onChange(
  packId,
  "team-handoff",
  (ev) => console.log("sync event", ev.seq, ev.tables),
  { tables: ["tasks"], excludeSource: "billing-server" },
)
```

### 3. Desktop CLI (`ob-db`)

```sh
ob-db list
ob-db state <packId> team-handoff
ob-db query <packId> team-handoff "SELECT id, title, status FROM tasks" '[]' --objects
ob-db exec <packId> team-handoff "INSERT INTO tasks (id, title, status, updated_at) VALUES (?, ?, ?, ?)" '["t1","Sync","open",1734600000]' --source agent
ob-db tx <packId> team-handoff '[{"sql":"UPDATE tasks SET status=? WHERE id=?","params":["done","t1"]}]' --source agent
ob-db pull <packId> team-handoff --since 0
ob-db watch <packId> team-handoff --tables tasks --exclude-source agent --once --timeout 30
```

## Security & backups

- Every route requires Team mode, an active (non-disabled) account, and current audience/group membership in the published (or active trial) pack.
- Plugin frames (`x-open-bot-plugin-id`) and page servers (`x-open-bot-page-token`) can only access pack databases belonging to packs that include that plugin (and matching `database.plugins` if restricted).
- Never store secrets, tokens, or passwords in shared pack databases.
- Because files live under `DATA_DIR/plugin-db/shared/` using the standard 64-hex owner digest and validated database ID, full-instance backups (`backup-plugin-db.ts`) automatically snapshot, checksum, encrypt, verify, and restore pack shared databases alongside the control database.
