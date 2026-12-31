# Page server framework (`@open-bot/plugin-server`)

Read this whenever your plugin has a `dashboard.pages.entry` server (API routes, `kind: "app"` or `kind: "page"` tabs, WebSockets, SSE, synced DB, lifecycle hooks, message middleware, `@mentions`, or action badges). New page servers use the host-provided `@open-bot/plugin-server` framework instead of raw `Bun.serve`.

## Non-negotiable contract

- **Exact bare import only:** `import { definePluginServer, servePlugin, HttpError, PluginDbError } from "@open-bot/plugin-server"`. Never use a relative path or subpath (`@open-bot/plugin-server/*` is hard-blocked at build and runtime).
- **Manifest floor:** set `compatibility.minApiVersion` to at least `1.1.0`. Keep the higher floor required by other features, including `1.5.0` for [React apps](react.md). `ob-plugin doctor` fails if a server imports `@open-bot/plugin-server` with a lower or missing `minApiVersion`.
- **Anti-shadowing & strict TypeScript:** use strict TypeScript for `server/server.ts`, root `smoke.test.ts` and client code (starter examples include `server/app.ts` and React `ui/main.tsx`). Keep the scaffold's repo-root `tsconfig.json` in git for `tsc --noEmit` — **never** declare `tsconfig.json`, `jsconfig.json`, `bunfig.toml`, `.bunfig.toml`, `package.json`, or `node_modules/**` in `files[]`.
- **Single listener, clean export:** export `app` and guard `servePlugin` with `import.meta.main` so `smoke.test.ts` and `ob-plugin compat-test` can inspect `app` zero-port without binding a socket:
  ```ts
  export const app = definePluginServer({ /* ... */ })
  if (import.meta.main) await servePlugin(app)
  ```
- **No synthetic overrides:** never pass synthetic `env`/tokens to `servePlugin`/`createPluginHandler` in production code, never open a secondary `Bun.serve`/`Bun.listen`/`node:http`/`node:https`/`node:net` listener, and never mutate `process.env.OPEN_BOT_PAGE_*`, `OPEN_BOT_PLUGIN_COMPAT_MODE`, or global prototypes.

## What the framework handles automatically

- **Auth before routing (fail-closed):** constant-time SHA-256 verification of `OPEN_BOT_PAGE_TOKEN` and `OPEN_BOT_PAGE_OWNER_TOKEN` (always rejecting `""` and `"dev-preview"`). Missing/forged credentials return `401`; page-token-only requests to `"owner"` routes or unknown paths return `403` (zero route enumeration); valid owner requests to unknown paths return `404` and wrong methods return `405` with `Allow`.
- **Opaque-frame CORS:** non-credentialed wildcard `Access-Control-Allow-Origin: *` on every response (including `401`/`403`/`500` and `/healthz`), pre-auth `204` `OPTIONS` preflight stripping sensitive headers, never setting `Access-Control-Allow-Credentials: true`.
- **Bun/proxy invariants:** binds all interfaces (never pins `hostname`), always sets `development: false` (no `/_bun/hmr` reconnect loops), branches frozen `OPEN_BOT_PAGE_UI` (`GET` + headers-only `HEAD`) vs a live HTML import for plain apps, scrubs page/owner tokens and vault secrets from `500` error logs, and serializes `bun --hot` reloads via `server.reload()` (`onStop` finishes bounded before the new `onStart` runs).

## `definePluginServer(spec)` reference

| Field | Contract |
| --- | --- |
| `ui` | `{ routes?: string[]; html: () => Promise<{ default: unknown }> }`. `routes` defaults to `["/"]` and cannot overlap declared `GET`/`HEAD`/`ALL` or `ws` routes. |
| `routes` | `Record<string, RouteHandler \| { auth?: "owner" \| "page" \| "none"; handler: RouteHandler }>`. Key is `"METHOD /path/:param"` or `"/path"` (defaults to `GET`; supports `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `ALL`). Default `auth` is **`"owner"`**. `auth: "page"` is for public `/hooks` paths listed in `dashboard.pages.publicRoutes`. `auth: "none"` is scrutinized in security review (forged tokens still return `401`). |
| `ws` | `Record<string, { auth?: "owner" \| "page"; maxPayloadLength?: number; upgrade?(ctx, req); open?(ws, rt); message?(ws, msg, rt); close?(ws, code, reason, rt) }>`. Default `auth: "owner"`, `maxPayloadLength: 16_384` (oversized frames close `1009`; throwing in `open`/`message` closes `1011`). Return value of `upgrade(ctx, req)` populates `ws.data.custom`. Same path may also serve HTTP/SSE in `routes`. `ws.data` carries `{ path, thread, lang, isOwner, contextId, custom }`. `hub.removeAll(ws)` runs automatically on socket `close`. |
| `hooks` / `hooksEndpoint` | `hooks` maps lifecycle events (`session.idle`, `thread.created`, `user.login`, `user.logout`, `user.online`, `user.offline`, `desktop.start`, `desktop.stop`, `plugin.enable`, `plugin.disable`, `plugin.configChanged`) to `(payload, runtime) => void \| Promise<void>`. Mounted at `hooksEndpoint ?? "/openbot/hooks"` (manifest `hooks[]` must explicitly set `"endpoint": "/openbot/hooks"` or the matching path), requires **both** page + owner tokens, 64 KiB cap, validates `pluginId`, answers `204`. |
| `messages` | Mounts `POST /openbot/messages` (requires page token + `x-open-bot-middleware: 1`, 64 KiB cap). CamelCase handlers: `beforeSend`, `beforeQueue`, `beforeDispatch`, `afterSend`, `onReceived`, `onStream`, `beforeRender`, `onError`, `onThreadCreated`, `onThreadIdle`, `onThreadDeleted` taking `(payload, runtime)` and returning `{ action: "allow" \| "cancel" \| "modify" \| "confirm", text?, reason? }`. |
| `mentions` | Single handler (mounted at `GET /mentions`) or `Record<string, (ctx, req) => MentionItem[] \| Promise<MentionItem[]>>`. Always `"owner"` auth; wraps returned items in `{ items }`. |
| `actionBadges` | `Record<string, (ctx, req) => number \| null \| { count: number } \| Promise<...>>`. Mounted at `GET /api/action-badge?action=<id>`, always `"owner"` auth; validates non-negative safe int and ≤1024 B, returns `204` on `null`. |
| `fallback` | `{ auth?: "owner" \| "page"; fetch(req, ctx): Response \| Promise<Response> }` escape hatch for unmatched routes (e.g., mounting a sub-router). Default `"owner"`; `"none"` is disallowed. |
| `onStart` / `onStop` / `healthCheck` | Async `onStart(runtime)` runs without blocking bind — `GET /healthz` answers `503` while `onStart` is running or `healthCheck(runtime)` returns `false`, then `200 ok`; if `onStart` rejects, `servePlugin` stops the server and exits with code `1`. `onStop(runtime)` runs on shutdown (bounded by `shutdownTimeoutMs`, default `1200` ms) and on `bun --hot` reload (bounded by `500` ms). |
| `selfTest` | `(t: PluginSelfTestContext) => void \| Promise<void>`. Shipped inside `server.ts`, reviewed by Security, and run zero-port by `verifyPluginServer(app)`, `ob-plugin compat-test`, `ob-plugin doctor`, and post-update compatibility sweeps. Must be **hermetic**: zero outbound network, zero host filesystem reads, zero subprocesses, zero CPU spin loops. |

## `ctx` (`PluginRequestContext`) and `runtime` (`PluginRuntime`)

Every `runtime` (and every `ctx`) exposes:

- `pluginId`: `string | null` (validated lazily against `PLUGIN_ID_PATTERN` when `config.read()` or `dataDir()` needs it).
- `db`: synced SQLite client (`all`, `get`, `query`, `run`, `tx`, and live SSE `onChange(listener, opts)` — transparently targets personal or Team Pack shared `dashboard.database`; full options in `reference/databases-sync.md`). Automatically encodes/decodes `$int`/`$blob` and throws `PluginDbError`.
- `packDb`: Team Pack shared SQLite client for pack-declared `resources.databases[]` (`list`, `query`, `all`, `get`, `run`, `tx`, `pull`, `onChange` — `reference/databases-sync.md`).
- `openbot`: host interactions client — `modal.{open,request,result}`, `fab.{update,hide,show,reset}`, `user.presence()` (`permissions.modals`/`presence`; full shapes in `reference/shell-surfaces.md`).
- `config`: uncached fresh reads from `~/.config/open-bot/plugin-<id>.json` — `config.read<Settings, Vault>()` → `{ settings, language, vault }` and `config.vault(slug)`. Never cache secrets across requests.
- `dataDir(ensureExists?)`: returns `DATA_DIR` or `~/.open-bot/pages-data/<pluginId>` (creates dir when `ensureExists` is `true`).
- `hub`: built-in WebSocket topic hub — `add(topic, ws)`, `remove(topic, ws)`, `removeAll(ws)`, `broadcast(topic, payload)`, `size(topic?)`.
- `signal`: on `runtime`, `AbortSignal` aborted on shutdown or hot-reload; on `ctx`, aborts on either client disconnect or server shutdown/hot-reload.

`ctx` adds per-request helpers:

- [`ctx.projects`](projects.md) (API 1.11.0+) lets owner routes call `list()`, `create({ name })` and `edit(id, { name })` under separate `permissions.projects` grants. This client is available only on the request context.
- `req`, `url`, `params` (`Readonly<Record<string, string>>`), `isOwner`, `lang` (`x-open-bot-language`, default `"en"`), `contextId` (`x-open-bot-context`), `thread` (`{ id, title, persona, folder, project } | null`, percent-decoded safely).
- `await ctx.json<T>(maxBytes = 1_048_576)`: bounded request-body JSON parser (throws `HttpError` `400`/`413` — for JSON responses use `Response.json(...)`; for plain text import `readBoundedText`).
- `ctx.sse((writer) => cleanup, { heartbeatMs = 25_000 })`: SSE `Response` with `x-accel-buffering: no`, `writer.send(data, event?, id?)`, `writer.comment(text)`, `writer.close()`, `writer.signal`, and automatic timer/subscription cleanup.
- Throw `new HttpError(status, message, code?)` inside any route handler to return `{ error, code }` with that HTTP status (other thrown errors return `500 { error: "internal error" }` with scrubbed stderr logs).
- For extra exports (`readBoundedText`, `withCors`, `scrubSecrets`, `createPackDbClient`, `createPluginHandler`), runtime env vars (`OPEN_BOT_CONTROL_URL`, `OPEN_BOT_PLUGIN_ID`, `NODE_ENV=production`), and harness options, see **`reference/server-testing-api.md`**.

## Compact end-to-end example for a plain app

[React starters](react.md) use `import("../ui/index.html")` in `server/server.ts`. In an existing plugin, resolve the import relative to the server entry so it reaches `dashboard.pages.ui`. Keep every declared UI route.

```ts
import {
  definePluginServer,
  HttpError,
  PluginDbError,
  servePlugin,
} from "@open-bot/plugin-server"

export const app = definePluginServer({
  ui: {
    routes: ["/", "/notes"],
    html: () => import("./index.html"),
  },
  routes: {
    "GET /api/notes": async (ctx) => {
      const threadId = ctx.thread?.id ?? ""
      if (!threadId) return Response.json({ notes: [] })
      try {
        const notes = await ctx.db.all<{ id: string; body: string }>(
          "SELECT id, body FROM notes WHERE thread_id = ? ORDER BY updated_at DESC",
          [threadId],
        )
        return Response.json({ notes })
      } catch (error) {
        if (error instanceof PluginDbError) {
          throw new HttpError(error.status, error.message, error.code)
        }
        throw error
      }
    },
    "POST /api/notes": async (ctx) => {
      const body = await ctx.json<{ text?: string }>()
      const text = String(body.text ?? "").trim()
      if (!text) throw new HttpError(400, "text is required", "bad_input")
      const id = crypto.randomUUID()
      await ctx.db.run(
        "INSERT INTO notes (id, thread_id, body, updated_at) VALUES (?, ?, ?, ?)",
        [id, ctx.thread?.id ?? "", text, Date.now()],
      )
      ctx.hub.broadcast("notes", { type: "added", id })
      return Response.json({ id }, { status: 201 })
    },
  },
  ws: {
    "/api/ws": {
      open(ws, rt) {
        rt.hub.add("notes", ws)
        ws.send(JSON.stringify({ type: "ready" }))
      },
    },
  },
  actionBadges: {
    "open-notes": async (ctx) => {
      const tid = ctx.thread?.id
      if (!tid) return 0
      const row = await ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM notes WHERE thread_id = ?",
        [tid],
      )
      return Number(row?.n ?? 0)
    },
  },
  async selfTest(t) {
    t.mockDb((route) =>
      route === "query"
        ? { columns: ["id", "body"], rows: [["n1", "hello"]] }
        : { seq: 1, results: [{ changes: 1, lastInsertRowid: 1 }] },
    )
    await t.check("notes route reads from synced db", async () => {
      const res = await t.fetch("/api/notes", {
        auth: "owner",
        thread: {
          id: "ses_test",
          title: "Demo",
          persona: null,
          folder: null,
          project: null,
        },
      })
      t.assertEqual(res.status, 200)
      const data = (await res.json()) as { notes: { id: string }[] }
      t.assertEqual(data.notes[0]?.id, "n1")
    })
  },
})

if (import.meta.main) {
  await servePlugin(app)
}
```

Test it zero-port in root `smoke.test.ts` with `verifyPluginServer(app)` and `createPluginTestHarness(app)` — see `testing.md`.
