# Reference: dashboard pages, @mentions, chat actions, the synced database

The `plugin` skill's full contract for everything a plugin shows or runs in the dashboard — read the section you need. A creator starts from the lean plugin-creator cards (`pages-theme.md`, `payloads.md`, `panels.md`) and comes here for the depth: the proxy's path mapping, the frame's sandbox and bridges, the page-server lifecycle, and the dev loop.

## Dashboard pages (live plugin dashboards)

A plugin can ship a dashboard: an app in the dashboard's Apps view (`/apps`, the launcher in the main navigation) where the user sees live data and can act on it (stock lists, trackers, admin panels). Two building blocks in the manifest:

- **Recommended Bun page server framework (`@open-bot/plugin-server`, `compatibility.minApiVersion: "1.1.0"`):** Import `{ definePluginServer, servePlugin }` from `"@open-bot/plugin-server"` (provided by the desktop runtime at `/opt/open-bot/node_modules/@open-bot/plugin-server` — never vendor it or add `tsconfig.json`/`bunfig.toml`/`.bunfig.toml`/`package.json` to `files[]`). It enforces owner-default auth (`401` unauthenticated, `403` page-token-only on owner routes), opaque-frame CORS (`withCors`), `/healthz` readiness (`503` while `onStart` runs), `development: false`, all-interface bind, frozen `OPEN_BOT_PAGE_UI` vs live `index.html`, `ctx.db`, `ctx.openbot`, `hooks`, `messages`, `mentions`, `actionBadges`, `ws`, `ctx.sse`, and reviewed `selfTest(t)` checks run automatically inside `ob-sandbox` after open-bot updates (`ob-plugin compat-test`).
- `dashboard.pages: { "entry": "server.ts", "ui": "server/index.html" }` — declares a page server: `entry` is a `files[]` payload (a Bun HTTP server, written in TypeScript — Bun runs `.ts` natively). The control plane installs it next to tools and runs it with Bun lazily: on the first dashboard request, webhook hit, or @mention lookup — never at install or boot — and it stops after five quiet minutes, so keep startup fast and stateless (a slow starter declares `alwaysOn`, next bullet). A cold start is shared: a request that arrives while the server boots waits for that start, and inside the start budget it is answered "starting" (503, `retryable`, `retryAfter`) — never a failure. Env: `OPEN_BOT_PAGE_PORT` (listen port), `OPEN_BOT_PAGE_TOKEN` (shared secret; check `x-open-bot-page-token` on requests if you want), `OPEN_BOT_PAGE_OWNER_TOKEN` (dashboard-owner proof; check `x-open-bot-owner-token` on owner-only routes — only dashboard requests carry it, `/hooks` never does), `OPEN_BOT_PLUGIN_ID`, and `OPEN_BOT_PAGE_UI` (see the UI bullet). Settings and vault keys arrive through the same `~/.config/open-bot/plugin-<id>.json` config file tools get; the file is regenerated from the control plane, so persist vault changes with `ob-plugin vault` (or `POST /api/plugins/installed/<id>/vault`), never by editing the file. Implement `GET /healthz` (any response counts as healthy once the server is up; while it is still loading, answer 503 and the control plane keeps waiting instead of forwarding to a half-ready server). Never set a `hostname` option in `Bun.serve` — the control plane reaches your server over the container network, so it must bind all interfaces (the default). A loopback pin (`"127.0.0.1"`) leaves the server alive while every health probe fails, and the dashboard reports it dead.
- `dashboard.pages.alwaysOn: true` — keeps the page server running for as long as the desktop is up: it starts at desktop start, at install and at enable, is restarted by itself when it dies (a 30 s supervisor; a control-plane restart adopts the running server instead of restarting it), and is never stopped for idleness. Use it when the cold start is slow enough to hurt (10 s+) or a public endpoint must answer at once — it costs the server's memory for as long as the desktop is awake. It never wakes a sleeping desktop and never keeps one awake: a request still wakes the desktop, then finds the server already up. `dashboard.pages.startTimeoutSeconds` (default 30, 1-600) is how long a cold start may take — the first `/healthz` answer that is not a 503 — before the start is reported as failed; raise it for a server that needs more time to boot. A start that fails is not retried at request rate: the next attempts back off 5 s, 10 s, 20 s … up to 5 min (requests in between are answered 503 `plugin_page_backoff`, retryable), and `ob-plugin restart` skips the wait.
- `dashboard.pages.ui` — the frontend, written as real files (`server/index.html` + `app.ts` + `styles.css`), never HTML-in-a-template-string. Set `ui` to the index.html `files[]` source and declare every frontend file in `files[]` (`exec: false`): the control plane bundles the entry with `bun build --compile --target=browser` into one self-contained HTML at install (TS/JSX transpiled, CSS and assets inlined) and serves it to your server through `OPEN_BOT_PAGE_UI`. `ob-plugin validate` runs the same build locally so errors surface before a release. Size budget: each frontend source counts against the 250,000-char per-file and 500,000-char total automated security-review windows (larger plugins publish as `unreviewed` with a risk warning), and the built bundle against a 32 MB cap (33,554,432 bytes) at install; `ob-plugin validate`/`doctor` print the budget before any build and measure the bundle after it. A vendor renderer with its fonts (KaTeX-class, several hundred KB) therefore cannot be inlined — ship it as its own `files[]` entry, serve it from a route on your page server, and import it lazily at runtime, or, when the file is an unmodified file of a published npm package version, declare the entry `vendored: {name, version, path}` and it leaves the windows once proven against the npm registry (the plugin-creator skill's `payloads.md` card has both recipes). Serve the page like this:

  ```ts
  // The HTML import only works as a static routes value — branch on the mode
  // before Bun.serve. Frozen installs get OPEN_BOT_PAGE_UI (scoped to GET/HEAD
  // so OPTIONS / falls through to fetch); local checkouts import live.
  const routes = process.env.OPEN_BOT_PAGE_UI
    ? { "/": { GET: (req: Request) => withCors(
        new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI as string),
          { headers: { "content-type": "text/html; charset=utf-8" } }), req) } }
    : { "/": await import("./index.html").then((m) => m.default) }
  Bun.serve({ port: Number(process.env.OPEN_BOT_PAGE_PORT ?? 4740), development: false, routes, fetch })
  ```

  Page rules: fetch with relative paths only (`fetch("api/items")` — a leading `/` escapes the dashboard proxy and 404s); never touch `localStorage`/`sessionStorage` without a try/catch (the sandboxed frame throws); never use `window.confirm`/`prompt`/`alert` (the sandboxed iframe silently blocks them — they return `false`/`null` with no error and no dialog, so the action just does nothing; build in-page dialogs instead); device access (microphone/camera/screen via `navigator.mediaDevices`, location via `navigator.geolocation`, MIDI via `navigator.requestMIDIAccess`, clipboard writes via `navigator.clipboard.writeText`) goes through the dashboard's consent bridge — call the standard APIs and feature-check `navigator.mediaDevices` first (`enumerateDevices` returns an empty list, and clipboard reads are unavailable in same-host frames); style pages to follow the dashboard theme — light default plus `@media (prefers-color-scheme: dark)` overrides (or CSS variables), never your own theme toggle, never a persisted theme choice, never one hardcoded palette; keep referenced assets small — every declared file fits full automated review up to 250,000 chars per file (500,000 chars total; larger plugins publish as `unreviewed`) and the bundle has a 32 MB cap (33,554,432 bytes).
- `dashboard.pages.public: true` — opt in to a public HTTP endpoint: `/hooks/<userId>/<pluginId>/<path>` (the dashboard shows the full URL; the short legacy `/hooks/<pluginId>/` form still works) behaves like a normal web server in front of your server — any method, pages and assets, streaming responses, even WebSocket upgrades. The user manages it on the web Config page's Endpoints tab (copy the URL, fire a test request, see whether the server is running, set an optional secret that makes callers authenticate with the `X-Open-Bot-Webhook-Secret` header — `?secret=` still works but is deprecated, since it leaks into access logs and Referer headers); the Plugins tab → Settings dialog shows the same per-plugin. A hit wakes a sleeping desktop, boots your server if needed, and forwards the request (method, headers minus cookies, body up to 25 MB); your response goes back to the caller verbatim, and the ~30 s deadline only covers reaching your server — streams keep flowing after. A `/hooks` answer is never cacheable by an intermediary unless you say so on a success: the control plane's own refusals (404, 409, 429, a cold start's 503) carry `cache-control: no-store`; a response of yours without `Cache-Control` goes out `private, no-store`; your own `Cache-Control` is kept on a 2xx only and replaced by `no-store` on a redirect or an error (set `public, max-age=…` yourself on a static asset a proxy may keep). Append `?ob_async=1` to the URL to accept 202 and process in the background (cold wake can exceed strict sender timeouts like GitHub's 10 s). The endpoint is public — treat requests as unauthenticated input, validate payloads, and never trust headers. Narrow it in the manifest with `dashboard.pages.publicRoutes` (max 16, requires `public: true`): each entry is an exact path (`"/api/info"`) or a trailing-`/*` prefix (`"/share/*"`, which also covers `/share`); the proxy answers 404 for anything not listed before your server (or a desktop wake) is ever touched. Absent the list, every route stays public — so a mixed plugin (public shares + owner admin) must set it, and must also gate owner routes on `x-open-bot-owner-token`, because `authorized()` passes for /hooks visitors too. The marketplace summary names the listed routes. You manage it from the shell too: `ob-plugin endpoint <id>` reports `{enabled, secured, url, secret}` (raw secret — agent-only), `ob-plugin endpoint <id> url` prints the shareable URL (the instance's public origin when the admin set one on the Plugins tab, else `OPEN_BOT_PUBLIC_URL` on the control plane, else the internal control URL), `ob-plugin endpoint <id> secret VALUE` / `secret --generate` set the secret, `secret clear` (or `ob-plugin endpoint <id> clear`) removes it; `ob-plugin endpoint <id> --verify` checks the endpoint from both sides when it works internally but not from the internet (a route that 404s or flips between 200 and 404, a stale answer): it compares the dashboard build the instance's public origin serves with the control plane's own (a mismatch can indicate stale content or a different installation) and asks the first exact `publicRoutes` entry (`/` when the list is absent) through the control plane and through the origin, printing both statuses — a public hit may wake a sleeping desktop and boots the page server; secured endpoints skip the public route check to keep the secret local. After confirming the origin independently, test a secured endpoint with `curl -s -H "X-Open-Bot-Webhook-Secret: $(ob-plugin endpoint <id> secret)" "$(ob-plugin endpoint <id> url)"`.
- `dashboard.tabs[]` — the apps the user opens from Apps:
  - `kind: "app"` — your server's UI in a sandboxed iframe, proxied by the control plane (WebSockets and streaming SSE pass through; prioritize authenticated WebSockets over `setInterval` polling for live updates). Optional `path` (default `/`) is the route on YOUR server the tab opens — not a dashboard URL.
  - `kind: "page"` with `dataUrl` + `pollSeconds` — the dashboard polls your server for JSON and feeds it to declarative `cards` (stat/table/list/markdown with `$.path` bindings). No HTML needed for read-only views. Consecutive `stat` cards lay out in responsive columns automatically; `span: 1-4` on a card claims several columns, and `emptyText` is shown (muted) when a stat's value or a table/list's data resolves empty instead of rendering nothing.
  - `kind: "iframe"` with `url` (https only) — embeds an external site directly; your server is not involved.

How the control-plane proxy maps paths (get this wrong and every route 404s):

- The dashboard reaches your server at `/api/pages/<pluginId><path>` (app tabs actually load a capability-token frame `/api/pages/_frame/<token><path>` — same mapping). The prefix is stripped before forwarding: your server sees exactly `<path>`. Write plain routes (`/`, `/api/summary`) and never repeat `/api/pages/...` in manifest paths, server routes, or redirects.
- `tabs[].path` and `dataUrl` are routes on your server. The dashboard prepends its own prefix, so `"dataUrl": "/api/summary"` polls your `/api/summary` — a value that already contains `/api/pages/` is always wrong.
- HTML and CSS responses are the only ones rewritten: root-absolute `href`/`src`/`action`/`poster`/`srcset`, inline `<style>` blocks, and `.css` files (`url(...)`, `@import`) get the proxy prefix injected plus a `<base>` tag, so absolute asset links work. JavaScript is never rewritten — fetch with relative paths only. Bodies over 32 MB skip the rewrite entirely.
- Request headers `cookie`, `authorization`, and `host` are stripped before your server sees the request, and `x-open-bot-page-token` is injected. The user's dashboard session never reaches your server — the page token is the only credential; require it on everything beyond `/healthz` (the scaffold's `authorized()` shows the pattern). It proves only "came through a control-plane proxy": public `/hooks` requests get it too. Owner-only routes require `x-open-bot-owner-token` (env `OPEN_BOT_PAGE_OWNER_TOKEN`, the scaffold's `ownerAuthorized()`): only the dashboard proxies inject it, `/hooks` strips any client copy, so an exact match is the dashboard owner — no second in-plugin unlock needed in the dashboard. WebSocket upgrades follow the exact same token contract: the proxy injects `x-open-bot-page-token` on every surface (and strips `?secret=` on `/hooks`) and `x-open-bot-owner-token` plus `x-open-bot-language` / `x-open-bot-context` (and validated `?obthread=` context) on dashboard/frame/preview upgrades only, blocks cross-origin and opaque `Origin` upgrades on cookie-authenticated `/api/pages/<pluginId>` routes, enforces separate per-plugin caps (32 dashboard + 16 public `/hooks` so public traffic cannot starve dashboard sockets), keeps lazy servers alive while live sockets are open (evicting silent public sockets and expired frame grants on sweep), and closes open sockets on server stop, disable, uninstall, token rotation, logout, or account disable. Always guard private WebSockets with `ownerAuthorized(req)` and keep them off `publicRoutes`.
- Language: the dashboard's language (Config page → Langue) reaches your plugin two ways — the `language` field in `~/.config/open-bot/plugin-<id>.json` (stable, read at boot or on the config re-sync that follows a change) and `x-open-bot-language` on every proxied request (`/api/pages/*` and the app frame), injected per request so a running server picks up a switch with no restart. The app frame URL also carries `?lang=` for client-side reads via `location.search`. Localize with these and never ship your own language selector.
- Frame tokens slide for 10 minutes per request and the dashboard remints them automatically on a 401 — never hardcode, persist, or share a frame URL, and treat a frame 401 around a deploy as normal churn, not a bug.

For the default React stock list, see `ui/Inventory.tsx` in the `ob-plugin new` scaffold. A plain TypeScript example follows.

```json
{
  "files": [
    { "name": "server.ts", "source": "server/server.ts", "exec": true },
    { "name": "index.html", "source": "server/index.html", "exec": false },
    { "name": "app.ts", "source": "server/app.ts", "exec": false },
    { "name": "styles.css", "source": "server/styles.css", "exec": false }
  ],
  "dashboard": {
    "pages": { "entry": "server.ts", "ui": "server/index.html" },
    "tabs": [
      { "id": "stock", "title": "Stock", "kind": "app" },
      { "id": "summary", "title": "Summary", "kind": "page", "dataUrl": "/api/summary", "pollSeconds": 15,
        "cards": [{ "kind": "table", "columns": ["Item", "Qty"], "rows": "$.rows" }] }
    ]
  }
}
```

```ts
// server/server.ts — API routes + the ui route above; no HTML strings.
// Require an exact match, including in the authenticated preview.
const expected = process.env.OPEN_BOT_PAGE_TOKEN ?? ""
const authorized = (req: Request) =>
  expected !== "" && expected !== "dev-preview" &&
  req.headers.get("x-open-bot-page-token") === expected
// Minimal CORS wrapper (the plain scaffold adds full
// Access-Control-Request-Headers sanitization for custom headers like x-open-bot-thread).
const withCors = (res: Response, req?: Request) => {
  const headers = new Headers(res.headers)
  headers.set("access-control-allow-origin", "*")
  if (req?.method === "OPTIONS") {
    headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
    headers.set("access-control-allow-headers", "content-type")
    headers.set("vary", "Access-Control-Request-Headers")
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
function handleRequest(req: Request): Response {
  const url = new URL(req.url)
  if (url.pathname === "/healthz") return new Response("ok")
  if (!authorized(req)) return new Response("unauthorized", { status: 401 })
  if (url.pathname === "/api/summary")
    return Response.json({ rows: items.map((i) => [i.name, String(i.qty)]) })
  return new Response("not found", { status: 404 })
}
Bun.serve({ port, development: false, routes, fetch(req) {
  if (req.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), req)
  try {
    return withCors(handleRequest(req), req)
  } catch {
    return withCors(new Response("internal error", { status: 500 }), req)
  }
} })
```

```html
<!-- server/index.html — real markup; app.ts and styles.css ride along -->
<body>
  <h1>Stock</h1>
  <script type="module" src="./app.ts"></script>
</body>
```

Keep page servers stateless across restarts or persist under `/home/agent/.open-bot/pages-data/<pluginId>/` (the home volume survives updates).

Dashboard pages load in a sandboxed iframe: no session cookies, and `localStorage`/`sessionStorage` throw `SecurityError` on touch (the control plane injects an in-memory fallback, but never rely on storage persisting across reloads) — an unguarded top-level read kills the whole script and every `fetch` on the page with it. The same frame blocks modal dialogs: `window.confirm`/`prompt`/`alert` return `false`/`null` silently (no error, no dialog), so a confirm-gated delete or a prompt-based rename just does nothing. Always build in-page dialogs (an inline form or a small overlay) instead of reaching for the browser modals.

Devices: the same-host frame has an opaque origin, so native capture is blocked even when the dashboard uses HTTPS. The injected shim bridges them: `getUserMedia({audio, video})` and `getDisplayMedia` ask the dashboard (live tracks arrive as a normal `MediaStream` over an in-page WebRTC relay; the relay mirrors the shell track's `muted` state onto the tracks you receive — trust `track.muted` over the wire, but never treat a WebRTC track's `enabled`/`ended` as a VAD), `geolocation.getCurrentPosition`/`watchPosition` deliver real position fixes, `requestMIDIAccess({sysex})` returns a working MIDIAccess-like object (inputs relay `onmidimessage`, outputs `send()`, `onstatechange` tracks plug/unplug), and `clipboard.writeText` writes through the shell — the user confirms mic/camera/screen/location/MIDI in an in-dashboard consent bar (remembered per mounted tab and device combination, with a fresh click for every screen share); clipboard writes ride the user's own copy click without extra prompts. Keep fallbacks for rejection (a `NotAllowedError`): an in-page notice, never a silent failure. `enumerateDevices` returns an empty list and clipboard reads are unavailable in same-host frames — never assume them. On an instance with a dedicated pages origin (`OPEN_BOT_PAGES_ORIGIN`) frames are real https origins: the browser's own permission flow handles everything natively.

Pass camera and microphone constraints directly to `getUserMedia`. The dashboard applies them to the source. Await the original call while the user retries browser permission. Stop each track separately, including audio when releasing a combined stream. An expired request rejects and must be started again.

## Desktop Mode app windows

On `/desk` each enabled `kind: "app"` tab can have several copies. See `~/.config/opencode/skills/plugin-creator/desktop-mode.md` for the `openbot.window` contract, capability checks, per-window storage and recovery. Desktop taskbar pins are independent of Classic dock overrides. For floating surfaces and the Workspace layout below use Classic.

## Floating controls, modals and lifecycle

Declare `dashboard.floating` with entries such as `{"id":"orb","title":"Assistant","path":"/floating","transparent":true,"width":80,"height":80,"expanded":{"width":320,"height":420}}`. Serve that route from the plugin page server. Even the compact frame is your HTML/CSS/JS; use relative requests, keyboard-accessible buttons and reduced-motion styles. `window.openbot.floating.expand()`, `collapse()`, `resize({width,height})` change size in place. Pause expensive work via `onVisibilityChange`. The widget does not wake a sleeping desktop. For a native button, use a `floating.action` contribution and command with `endpoint` (local POST path) or `modal` (declared ID).

In Classic, add `"enabledWhen":{"setting":"show_orb","equals":true}` to either control to follow a public `bool` config with key `show_orb` and `"def":"false"`. For runtime-only activation, use `"enabledByDefault":false` without a condition. Another active plugin frame can call `await openbot.fab.show(id)` / `await openbot.fab.hide(id)`. See the [creator reference](../../plugin-creator/reference/shell-surfaces.md) for precedence and server calls.

Set `permissions.modals:true` and declare `dashboard.modals:[{"id":"review","title":"Review","path":"/review"}]` (or API 1.9.0 `{"id":"quick-summary","title":"Summary","tab":"summary"}` referencing any own `dashboard.tabs[].id` — `page` and `iframe` tab modals are display-only, forbid `dismissible:false`, and need no `dashboard.pages.entry`). From an installed frame, `await window.openbot.modal.open({id:"review",data:{item:42}})` returns a status and optional data; `path` modals can also embed up to 6 live `<open-bot-dashboard>` slots between custom UI. In a `path` modal, `await window.openbot.modal.getData()` reads input; `submit(data)` answers and `close()` dismisses. Deferred requests appear in Notifications. Use small non-secret JSON. Test the dialog with a user in the dashboard.

**Embedded & Universal Modal surfaces (API 1.9.0):** Users can pin any installed `dashboard.tabs[]` onto Home (up to 6), the Chat drawer (4 global + 4/thread), the Global Dock (`Ctrl/Cmd+Shift+.`, up to 6), or open up to 4 side-by-side inside the Universal Dashboard Modal (`openbot.apps.open({ ..., target: "modal", modalSize?: "compact"|"medium"|"large" })`, advertised via `apps.open.modal`). Assistant replies can propose opt-in inline embeds with fenced ```` ```plugin-dashboard ```` JSON blocks (`{plugin, tab, path?, height?}`, never auto-mounted). Embedded and modal frames stay unconditionally on opaque origins (`sandbox="allow-scripts allow-forms allow-popups"`, no thread headers, restricted capability matrix; passive embeds never auto-wake a sleeping desktop) and expose `openbot.context.surface` (`"modal"|"embed"|"floating"`) and `openbot.context.embedSlot` (`"home"|"chat"|"chat-inline"|"dock"|"modal-embed"`). See [embedded dashboards](../../plugin-creator/embedded-dashboards.md).

For owner-only write-only secret entry into a plugin's own `permissions.vaultCreate` slug, check `window.openbot.supports("vault.request")` and call `await window.openbot.vault.request({ slug, mode: "append-binding", destination, permissions, binding: { id, label, fields }, secretLabel, secretField })`. The host renders a native consent dialog with exact destination and permissions, commits atomically without overwriting sibling bindings, and returns only a non-secret receipt.

Root `hooks` can POST to a local page route (`{"event":"user.online","run":"endpoint","endpoint":"/events"}`) or run a script, prompt, both or auto. Verify both page and owner tokens before handling a hook. `user.login/logout` are authentication events; `user.online/offline` track dashboard sockets with 60s disconnect grace. Query `window.openbot.user.presence()` with `permissions.presence:true`. Also available: `desktop.start/stop`, `plugin.enable/disable/configChanged`. Teardown is best effort.

## Dynamic @mentions

A plugin with a page server can add live entries to the chat composer's `@` menu. Declare `dashboard.mentions` (max 4; needs `dashboard.pages`):

```json
{
  "dashboard": {
    "pages": { "entry": "server.ts" },
    "mentions": [{ "section": "stock", "label": "Stock", "path": "/mentions" }]
  }
}
```

`section` is the slug typed after `@` (`@stock/Widget`). It cannot be a reserved section (`personas`, `cron`, `skills`, `projects`, `reports`, `plugins`, or their singulars). `label` (max 32, default the slug) is the menu heading and the word the agent sees in the reference line. `path` (default `/mentions`) is a plugin-server-relative JSON path. If the name is taken, the host assigns a free shortcut. Check `ob-plugin conflicts --all` for the current spelling.

Serve `GET <path>` as `{ "items": [{ "name": "Widget", "description": "12 in stock", "aliases": ["1"], "hint": "how the agent should use this entry" }] }`. Caps: 100 items, name ≤ 80, description and hint ≤ 200, 5 aliases × 40 chars. The composer refetches when the `@` menu opens (about every 30 s); send-time resolution fetches again so the agent gets a "Message references:" line like the built-in sections. If the page server is down the mention degrades to "list is unavailable" — implement `GET /healthz` and keep this handler fast.

Developing a dashboard page (the dev loop):

1. `ob-plugin page <id>` prints the server's status: `{pluginId, enabled, running, starting, alwaysOn, port, pid}` — `starting` while a cold start is under way, `alwaysOn` when the server is kept running — plus a loopback URL hint on stderr. The port is 4740-4759 inside this container — the server runs here next to you.
2. Click-test the real framed UI: after council approval, run `ob-plugin dev ~/plugins-create/<slug>` under `ob-process`, navigate `ob-chrome` to its printed `stageUrl`, and drive the sandboxed opaque-origin iframe with `ob-page --frame` and `ob-chrome --frame` (see `plugin-creator/testing.md`). That runs the real page server, `/api/pages/_frame/<token>/` proxy, `FRAME_STORAGE_SHIM`, `window.openbot` bridge, WebSockets, CORS preflights, and shared disposable SQLite worker together — never test an authenticated app UI against bare `http://127.0.0.1:<port>/` directly. Plain `curl` with `ob-plugin owner-token <id>` remains the post-install server check.
3. Agent local installs serve a reviewed snapshot. Stop hot previews and disable any legacy hot install before editing; repeat `plugin-creator/review.md` and reinstall for each change. Marketplace installs serve the frozen payload. `ob-plugin page <id>` distinguishes starting and idle; use `ob-plugin restart <id>` only after diagnosing a stuck server.
4. For React show an inspected sample-data capture of the reviewed simulator as described in [testing](../../plugin-creator/testing.md). Label what is simulated. A raw entry lacks the compiled UI and dashboard bridge. For standalone previews the relay can inject credentials. Require exact matches and fail closed on missing, empty or placeholder credentials. Never add a `dev-preview` bypass: it fails marketplace review. Restart the preview after updating an older desktop. Preview credentials do not authorize installed database calls.

Owner-route verification without the user's browser: `ob-plugin owner-token <id>` prints `{port, base, header, ownerToken}` for the running server — call owner-only routes directly with `curl -H "x-open-bot-owner-token: <ownerToken>" http://127.0.0.1:<port>/...`. The token is owner-equivalent on this desktop's page server only (never a dashboard session); `ob-plugin owner-token <id> --rotate` revokes it and mints a fresh one.

Record reusable harness checks via `experience`.

## Chat actions, thread context and the synced database

Optional `badge: true` on an action asks the page server for `GET /api/action-badge?action=<id>` before opening the panel. Return `{"count":3}` or zero to hide it. Thread actions receive the conversation id in `x-open-bot-thread`. See the creator's `panels.md`.

Three building blocks for a plugin that works *on the conversation* — each needs a page server (`dashboard.pages`) and an app tab (`kind: "app"`):

- `dashboard.actions[]` (max 8) — buttons in the chat, in a row under the title bar. Each is `{id, label, icon?, tab, path?, context?, width?}`: `tab` names one of this plugin's app tabs (the page the split pane renders), `path` opens another route of that tab, `context: ["thread"]` says the page is told which conversation is open (the button then waits, disabled, until one is), `width` (0.25-0.75) is the share of the window the pane asks for (the person can still drag the divider). In Desktop Mode the action stays bound to the original conversation. In Classic the pane follows the open conversation while it stays open — switching threads in the chat switches what the page is told, without reloading it — and its URL names the page and the conversation, so reload and Back restore it. An action without `context` opens the page for nothing in particular and binds to no conversation.
- `window.openbot` — injected into every plugin frame, ahead of the page's own scripts:
  - `openbot.context` is `{ plugin: {id}, action: {id}, thread: {id, title, persona} | null }`; `openbot.onContext(listener)` returns an unsubscribe function. Read it reactively — the title can arrive a moment after the id.
  - The page's requests to its own page server carry `x-open-bot-thread`, `x-open-bot-thread-title`, `x-open-bot-thread-persona` (title and persona percent-encoded — `decodeURIComponent` them); a header the page set itself is left alone, and requests to another origin carry none. The document request gets the same facts as query params (`obthread`, `obtitle`, `obpersona`, `obaction`, `obplugin`).
  - `openbot.pane.navigate(path)` asks the pane to render another of the plugin's routes (the page reloads there), `openbot.pane.setWidth(share)` resizes a Classic split, `openbot.pane.close()` closes it.
  - `openbot.db` — the synced database, only when the plugin declares one.
- `dashboard.database` — a synced SQLite database for the plugin's own data: `{tables: [{name, columns: [{name, type, primaryKey?, notNull?, unique?, default?}], indexes?: [{name, columns, unique?}]}]}`. 1-32 tables, each with a primary key (text or integer columns — every copy addresses a row by it), columns typed `text`/`integer`/`real`/`blob`/`numeric`. The control plane holds the server copy, every dashboard frame mirrors it in the browser's SQLite, and the page server reads and writes the same data; a write is a transaction on the server copy whose resulting rows are appended to one ordered log each mirror replays — so every copy holds the same rows whoever wrote them.

  ```json
  {
    "dashboard": {
      "pages": { "entry": "server.ts", "ui": "server/index.html" },
      "tabs": [{ "id": "notes", "title": "Notes", "kind": "app" }],
      "actions": [{ "id": "open-notes", "label": "Notes", "icon": "📝", "tab": "notes", "context": ["thread"] }],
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

  In the page: `openbot.db.get(sql, params)` (first row), `.all(sql, params)`, `.run(sql, params, opts?)` → `{changes, lastInsertRowid}`, `.tx(stmts, opts?)` (several statements, one transaction → the results array), `.sync()`, `.onChange(listener)` or `.onChange({ tables?, excludeSource? }, listener)` (a write landed — delivers `(seq, { seq, tables, source? })`), `.status` (`starting` | `ready` | `offline` | `error`). Authorized plugins in a Team Pack with `resources.databases[]` can also use `openbot.packDb` (`.list()`, `.get()`, `.all()`, `.run()`, `.tx()`, `.onChange(packId, dbId, filter?, fn)`) for live cross-user/cross-plugin SQLite sync; page servers use `ctx.db.onChange(...)` and `ctx.packDb` (backed by `/api/plugins/db/events` and `/api/plugins/pack-db/...`). Reads are `SELECT`s answered from the browser's copy; a write goes to the server and resolves once the copy holds it. Feature-check: `window.openbot?.db` is undefined for a plugin without a database and in the `ob-preview` embed (which carries no bridge). From the page server, through the control plane with the page token:

  ```ts
  // The page token is the credential: the control plane maps it to this
  // user's install of this plugin.
  const db = async (route: "query" | "exec", body: unknown) => {
    const base = process.env.OPEN_BOT_CONTROL_URL ?? "http://open-bot:8787"
    const res = await fetch(`${base}/api/plugins/db/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-open-bot-page-token": process.env.OPEN_BOT_PAGE_TOKEN ?? "",
      },
      body: JSON.stringify(body),
    })
    return res.json()  // {columns, rows} | {seq, results} | {error, code}
  }
  const { rows } = await db("query", { sql: "SELECT body FROM notes WHERE thread_id = ?", params: [thread] })
  await db("exec", { stmts: [{ sql: "INSERT INTO notes (id, thread_id, body) VALUES (?, ?, ?)", params: [id, thread, body] }] })
  ```

  Rules, enforced: a read is one `SELECT` (at most 1,000 rows); a write is `INSERT`/`UPDATE`/`DELETE`/`REPLACE` on declared tables only — no `PRAGMA`, `ATTACH`, `CREATE` or `ALTER`; a write takes at most 32 statements, changes at most 2,000 rows, and any statement that fails rolls the whole write back (a constraint refusal is a 400 with `code: "plugin_db_constraint"`); a value is at most 64 KB; the file is capped at 64 MB; a statement that outlives its 5 s budget is stopped (`503 plugin_db_timeout`). With the control plane out of reach a read still answers from the browser's copy and a write fails — never a silent local-only write. Adding a table, column or index in a later version migrates every copy; removing or retyping one does not. Integers past the safe range travel as `{$int: "..."}` and blobs as `{$blob: "<base64>"}` on the wire. Uninstalling the plugin deletes its database (disable keeps it). The thread id arrives opaque — store it, never parse it.

  A desktop backup includes the user's private plugin databases. Shared databases restore with the control database on restart. Legacy backups without an inventory leave existing databases alone.

  Dev loop: run `ob-plugin dev <dir>` to boot the full-stack framed simulator (opaque-origin iframe, real `/api/pages/_frame/<token>/` proxy, and real synced SQLite worker on `/api/plugins/db/{query,exec}`), and inspect it with `ob-chrome` / `ob-page --frame` plus `diagnosticsUrl`. When testing against an already-installed snapshot's server directly over loopback, use the exact owner token from `ob-plugin owner-token <id>` (the desktop's browser cannot open the user's live dashboard).
## File viewers and sharing

The built-in preview works even when multiple apps claim an extension. Do not interrupt the user to resolve a clash. To prefer a viewer for a requested workflow, inspect `ob-plugin conflicts --all` for `file:.csv` and use the observed `name` and a listed `choices` value. For example: `ob-plugin overrides preview file:.csv default stock-dashboard:inventory`, then `ob-plugin overrides set file:.csv default stock-dashboard:inventory`. Check `verified`, retain `undoId` for `ob-plugin overrides undo UNDO_ID`, and leave explicit user choices alone. The preferred viewer is offered first. Only the person can share the file in the dashboard.

`dashboard.fileHandlers` declares Open with and Send to destinations. `dashboard.tabs[].extensions` (1–32 distinct lowercase tokens on `kind: "app"` tabs: `.ext`, `url`/`url:https`, `base64`/`data-url`, `json`/`jwt`, or MIME types like `image/*`/`application/pdf`) advertises compatibility for cross-plugin `openbot.apps.list({ extension?, format? })`, `openbot.apps.open(...)`, `openbot.apps.embed(...)`, and `openbot.apps.render(el, ...)`, delivering JSON `params` via `openbot.context.params` / `?obparams=` on initial open and via `openbot.apps.onOpen(listener)` live without refreshing (returning `status: "already_open"` with `url: null` / `iframe: null`) when a matching Classic split pane or a user-selected Desktop window receives the launch. For live cross-plugin data transfer (`openbot.apps.handle`, `apps.listIntents`, `apps.request`), load the standalone **`intent`** skill (5 strict canonical intents, 11 host-enforced formats, `offers`/`returns` negotiation, and receiver/sender examples). Prefix desktop file paths in `apps.request`/`apps.open`/`apps.embed`/`apps.render` with `filepath:<absolute-filepath>` so the host verifies the file exists before forwarding (otherwise rejecting with `code: "file_not_found"`, `"the file does not exists"`). `dashboard.resources` opts into the workspace file picker, folder path picker or sharing a copy with another app. Test parsers on fixtures; the installed dashboard's picker and drop targets need a user click or drag. Intents work only in the installed dashboard (the receiver must be in the same dashboard tab and account, in Classic split view or a visible Desktop window; the `ob-plugin dev` simulator has no peers and does not advertise them). `openbot.apps.open({ extension, params: { filepath } })` is the "Open with…" path where the user picks; a page server lists the compatible handlers with `GET /api/plugins/file-handlers[?ext=csv]` (page token, like the database routes) → `{ handlers: [{ pluginId, id, label, command, mode, extensions }] }` from the user's enabled installs. See the plugin-creator card **`apps-handoff.md`** for full "Open with…" / embed flows.

## Workspace layout and progress

Read `ob-plugin conflicts --all` and use the current value and one of `choices`. For example, `ob-plugin overrides preview dock default stock-dashboard:notes`, then `ob-plugin overrides set dock default stock-dashboard:notes`; similarly `layout right-40 left-30`. Choose a sensible layout without asking the person to choose technical details. The next split opens the pin; thread actions need a conversation. Workspace offers Undo. A permitted notification can carry `--command inventory --tag sync --progress 50` before its body; the command must be your own and thread-independent. Repeat the tag at 100 for completion.

## Chat sharing and assistant requests

With a thread open, a plugin can offer `message.actions` and `selection.actions` in the message menu. A reviewed share arrives through `openbot.onInput` only once. A thread action declaring `agentRequests: true` can propose an editable prompt with `openbot.agent.request`. The user sends or cancels it. A sent/queued receipt is not a reply. For a requested `plugin-card`, reply with the specified plugin ID and type and the requested fields inside `data`. Example body: `{"plugin":"stock-dashboard","type":"stock-note","data":{"note":"Order twelve boxes"}}`. The renderer's `commands` let the person review and send the result to the app. Do not claim it was shared or saved based on rendering alone.
