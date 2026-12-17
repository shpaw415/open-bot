# Dashboard pages and theme

Read this before writing any `dashboard` section. If the user only needs to *see* data, stop at cards — an app page is the most expensive shape to build and test.

## Pick the tab kind

- `kind: "page"` + `dataUrl` + `pollSeconds` — the dashboard polls your JSON route and renders declarative `cards` (stat / table / list / markdown, `$.path` bindings). No HTML at all. Consecutive stats lay out in responsive columns; `span: 1-4` widens a card; `emptyText` shows (muted) when data resolves empty. **Default for simple read-only views.**
- `kind: "app"` — your own UI in a sandboxed iframe; optional `path` is the route on *your* server to open (default `/`). Use for acting (forms, editing) and **live updates (prioritize WebSockets over `setInterval` polling)**.
- `kind: "iframe"` + `url` (https) — embeds an external site; your server is not involved.

## Page server rules

`dashboard.pages: {entry, ui}` — `entry` is a `files[]` name (a Bun TypeScript server), `ui` the `files[]` **source** of the frontend entry (`server/index.html`). The scaffold's `server.ts` already does the required plumbing; keep it and add routes:

- Listen on `OPEN_BOT_PAGE_PORT`, bind all interfaces — **never set `hostname`** in `Bun.serve`, and set **`development: false`** in `Bun.serve` so Bun never injects its `/_bun/hmr` dev WebSocket client (which escapes the dashboard frame prefix and enters an infinite reconnect loop). A loopback pin leaves the process alive while every control-plane health probe fails and the dashboard reports it dead.
- Implement `GET /healthz` (any response counts as healthy once the server is up; answer 503 while it is still loading and the control plane waits up to `dashboard.pages.startTimeoutSeconds`, default 30) and require `x-open-bot-page-token` on everything else. Use the scaffold's `authorized()` exact check. Reject unset and `dev-preview` credentials; the plugin preview relay supplies fresh ones. Owner-only routes additionally require `x-open-bot-owner-token` (`ownerAuthorized()`): only dashboard requests carry it — the public `/hooks` surface never does, though it does get the page token. With `dashboard.pages.public`, list the public paths in `dashboard.pages.publicRoutes` (exact paths or trailing-`/*` prefixes) so the proxy refuses everything else publicly.
- Serve the UI through the scaffold's branch: frozen installs read `OPEN_BOT_PAGE_UI` (the control plane bundles `index.html` + `app.ts` + `styles.css` into one file at install, 8 MB cap); local checkouts import `./index.html` live. The branch must be decided before `Bun.serve` — the HTML import only works as a static `routes` value.
- **Size budget, checked before any build:** every declared `files[]` source is security-reviewed up to 1,000,000 chars per file and 2,000,000 chars in total (CONFIG.md excepted) — the publish is rejected past either — and the built bundle must stay under 8 MB (8,388,608 bytes) at install. `ob-plugin validate` prints the measured budget first and ends with one outcome line — `valid` / `valid with warnings` / `rejected for publish: <reason>` / `unverified: <reason>` (the control plane did not answer, or refused the check — the reason says which); `ob-plugin doctor` prints the same budget and ends `ready:` / `not ready:`. A renderer or font set that cannot fit inline is a second `files[]` payload served from a route and imported lazily — or, when the file is an unmodified file of a published npm package version, declared `vendored: {name, version, path}` and left out of both windows once the npm registry vouches for it: `payloads.md`.
- **Lifecycle:** the server is lazy by default — the first request starts it and five idle minutes stop it — so a slow cold start is paid on a request. When boot takes long enough to hurt, set `dashboard.pages.alwaysOn: true`: the server runs whenever the desktop is up (started at desktop start, install and enable, restarted by itself if it dies, never idle-stopped; it never wakes a sleeping desktop). Give a slow boot its budget with `dashboard.pages.startTimeoutSeconds` (default 30, 1-600), and prefer binding the port first and warming in the background behind a 503 `/healthz`: a start in progress is answered "starting" (503, retryable), never a failure, and in the dashboard an app frame shows "Starting…" and loads by itself. Either way hold no essential in-memory state — the server is restarted on upgrades and settings saves — and persist under `/home/agent/.open-bot/pages-data/<pluginId>/`.
- Settings/vault arrive in `~/.config/open-bot/plugin-<id>.json` — read it fresh; persist changes via `ob-plugin vault`, never by editing the file.

## Path contract (get this wrong and everything 404s)

- The dashboard proxies `/api/pages/<pluginId><path>` and **strips the prefix**: your server sees bare `<path>`. Write plain routes (`/`, `/api/summary`) and never repeat `/api/pages/...` in manifest paths, server routes, or redirects. `tabs[].path`/`dataUrl` are routes on your server.
- **Fetch with relative paths only** (`fetch("api/items")`). A leading `/` escapes the proxy, returns 401/404 from the host, and can trap the page in a retry loop or stuck loading screen. JavaScript is never rewritten; only HTML/CSS asset URLs get the prefix injected.
- **In-dashboard navigation (never break navigation inside the frame):**
  - For multi-view app pages, switch views with client-side state or hash routes (`#overview`, `#settings`) — **never** use root-absolute paths in JS (`location.href = "/..."`, `history.pushState(null, "", "/...")`, or JS-rendered `<a href="/...">`). JavaScript strings are never rewritten by the proxy, so any leading `/` escapes `/api/pages/_frame/<token>/` and breaks navigation or loads the host dashboard inside the iframe.
  - When navigating between separate server routes, use relative links (`./settings`, `settings`) or `openbot.pane.navigate("/settings")`, make sure `server.ts` actually serves every route, and verify relative `fetch(...)` calls still resolve on every route.
  - Wire every sidebar item, tab, sub-view link, back button, and mobile menu/drawer button — never ship dead or placeholder navigation.
- **Responsiveness (enforced on desktop, narrow split-pane, and mobile):**
  - Layouts must fit cleanly at desktop width, narrow split-pane width (`~400px` for `dashboard.actions`), and mobile (`390x844`) with **zero horizontal overflow** (`document.documentElement.scrollWidth <= document.documentElement.clientWidth`).
  - Use wrapping flex/grid layouts (`flex-wrap: wrap`, `min-width: 0`, responsive `@media (max-width: 640px)` rules, and `overflow-x: auto` only inside individual wide tables/code blocks — never overflowing the page). Make sure mobile navigation (wrapping tabs, bottom bar, or toggleable drawer) is visible, unclipped, and clickable without overlapping content.
- **Avoid request and reload loops:** always check `res.ok` before calling `res.json()` and render a clear, friendly error state with a manual Retry button instead of retrying in a tight loop or calling `location.reload()`. Never perform unconditional writes or re-navigations inside `openbot.onContext`, `openbot.db.onChange`, or `openbot.theme.onChange` listeners. Avoid server redirects when a direct 200 response works (if you must redirect, keep targets relative to your server root and verify the redirect chain terminates cleanly).
- `cookie`, `authorization`, and `host` headers are stripped before your server sees a request; `x-open-bot-page-token` is injected. The page token is the only credential.

## Live updates (WebSocket first)

- **Prioritize WebSockets over polling** in `kind: "app"` pages whenever state changes over time — avoid `setInterval` polling loops (use `EventSource` / SSE only when unidirectional HTTP streaming is required; keep polling for declarative `kind: "page"` `pollSeconds` cards).
- **Relative WebSocket URL:** derive the URL from `document.baseURI` so it stays inside `/api/pages/_frame/<token>/` — never hardcode `/api/pages/...` or `ws://127.0.0.1` (note: on multi-segment server paths like `/rooms/42`, `document.baseURI` is document-relative rather than frame-root-relative, so prefer root/single-segment routes or hash routing, or adjust relative depth accordingly):

```ts
const wsUrl = new URL("api/ws", document.baseURI)
wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:"
// For a thread-scoped socket, append ?obthread=<threadId> (validated by the proxy):
// wsUrl.searchParams.set("obthread", threadId)
const ws = new WebSocket(wsUrl)
```

- **Auth & validation on upgrades:** the control-plane proxy injects `x-open-bot-page-token` on all WebSocket upgrades and `x-open-bot-owner-token` on dashboard/frame/preview upgrades only (never on public `/hooks`), and rejects cross-origin `/api/pages/<pluginId>` upgrades. Always check `authorized(req)` on every upgrade, require `ownerAuthorized(req)` on any private/owner socket, keep private sockets off `dashboard.pages.publicRoutes`, never accept auth tokens in query parameters, and validate every incoming WebSocket message's type, schema, and byte length (drop oversized or malformed frames).
- **Lifecycle & resilience:** pause/close sockets while the pane is hidden (`openbot.window.onChange(({ visible }) => ...)` or `visibilitychange`) and reconnect with bounded exponential backoff + jitter (never tight retry loops). Open WebSockets keep a lazy page server alive past the 5-minute idle window and close automatically when the server stops, restarts, or rotates tokens.

## Theme (the convention)

Pages follow the dashboard. Use `prefers-color-scheme` as a fallback until the dashboard sends `openbot.theme.mode` and `.tokens`. `openbot.theme.onChange(listener)` returns an unsubscribe function. No page-level toggle. After the media rule, map the live variables as shown below:

```css
/* Light is the default; dark is an override. Every color goes through a
   variable — a raw hex outside :root is a bug. */
:root {
  --bg: #eef0f4;
  --surface: #ffffff;
  --text: #171a20;
  --muted: #5b6472;
  --border: #d8dde6;
  --accent: #2563eb;
  --accent-text: #ffffff;
  --danger: #b42318;
  --radius: 8px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0e1014;
    --surface: #171b21;
    --text: #f3f4f6;
    --muted: #9aa4b2;
    --border: #2a2f38;
    --accent: #4a6cf7;
    --danger: #f97066;
  }
}
:root[data-ob-theme] {
  --bg: var(--ob-background);
  --surface: var(--ob-surface);
  --text: var(--ob-text);
  --muted: var(--ob-muted);
  --border: var(--ob-border);
  --accent: var(--ob-primary);
}
body {
  font-family: system-ui, sans-serif;
  margin: 0;
  padding: 24px;
  background: var(--bg);
  color: var(--text);
}
```

`system-ui` only (no webfonts — they bloat the bundle, which must stay under the 8 MB cap and the 1,000,000-char per-file review window, and they break offline), muted text via `--muted`, one accent per view, controls `border: 1px solid var(--border)` on `var(--surface)`. Verify **both** schemes before shipping: `ob-chrome` click-testing under each `prefers-color-scheme` (see `testing.md`).

## Dashboard contributions

- `dashboard.fileHandlers` accepts up to 16 entries like `{"command":"inventory","extensions":[".csv"],"mode":"open"}`. Use your own thread-independent command and 1–16 distinct lowercase extensions (`.` plus 1–16 letters or digits). Use `open` for previews and `send` for import workflows. Register `openbot.onInput` on startup: `kind: "resource"` carries `command`, `mode`, empty `threadId` and `resource` (file copy with name, mime, bytes as ArrayBuffer, source and opaque uri). Pending copies expire in 60 s. Validate before rendering; make changes explicit.
- `dashboard.resources` is a list of distinct capabilities. `pickFile` enables `await openbot.resources.pickFile()` for a chosen workspace copy; `pickFolder` enables `await openbot.resources.pickFolder()` for a selected folder path only. `share` enables `await openbot.resources.share({name,mime,bytes})` and `openbot.resources.drag(event,file)` during dragstart. Always offer a button. Max 25 MiB per file, no URL or path as file input. Handle cancellation, expiry (two-minute review), missing bridge and unavailable targets. Test your parser with fixtures; the signed-in dashboard owns the review.

- `home.widget`, `status.tray`, `workspace.dock` slots take up to four command references each. Only the dock accepts thread commands. `openbot.window.status(commandId, label, progress?)` updates your widget/tray from a live frame without polling (100 characters, optional integer 0–100). Use generic summaries, never personal text. For background work, `ob-plugin notify ID TITLE --command COMMAND --tag JOB --progress 100 BODY` needs `permissions.notifications`; use sparse milestones, 30/hour including quiet updates.
- `openbot.window` methods: `open(ownAppTabId)`, `focus()`, `maximize()`, `close()`. `state` and `onChange(listener)` report `visible`, `active`, `split`; pause streams while hidden. `save(value)` / `restore()` checkpoint small UI state (16,384 JSON characters, null to clear, session-only per account/installation/tab/action/thread); catch failures, keep secrets out, use `openbot.db` for durable data. Feature-check when previewing.

- `dashboard.commands[]` (max 16): unique `id`, `title` (≤48), exactly one `action` (your action id, inherits its context) or `tab` (your app tab id, no thread). Optional `keywords` (8 × 32), `shortcut` (`Alt+Shift+N`, uppercase letter or digit). All commands are searchable. The host resolves collisions; never hardcode the effective key in the page.
- `dashboard.contributions[]` (max 32): `{slot: "thread.contextMenu" | "chat.toolbar" | "message.actions" | "selection.actions", command: "your-command-id"}`. Reuse a command across slots. The thread menu is available via right-click or the thread's overflow button.
- Message/selection slots require a command targeting a `context: ["thread"]` action. Subscribe early with `openbot.onInput(listener)` (returns unsubscribe). A person shares one reviewed `{threadId,command,kind:"selection"|"message",text}` or `{threadId,command,kind:"card",type,data}` at a time (16,000 characters, 60 s to collect). Validate inputs, show an editable draft, preserve unsaved edits by thread. Don't assume every launch carries input.
- An action with thread context and `agentRequests:true` may propose `openbot.agent.request(text, {resultType:"stock-note"})` on a click. Limit text to 8,000 characters. The host offers edit/send/cancel for two minutes. Resolve `{status:"sent"|"queued"}` as a receipt only. Never retry uncertain sends. `resultType` is optional and must be a declared `textbox.renderers[].type` with `commands` (up to four distinct own thread command IDs). Tell the agent which fields to fill. The requested `plugin-card` reply names `plugin`, `type`, `data`; the person's review sends the fields to `onInput`. Test with a mock host and the installed pane as described in `panels.md`.
- Owner-only native vault form: when a plugin declares `permissions.vaultCreate` and `openbot.supports("vault.request")` is true, its dashboard can call `await openbot.vault.request({ slug, mode: "append-binding", destination, permissions, binding: { id, label, fields }, secretLabel, secretField, reason })`. The host renders a write-only consent dialog showing the plugin identity, exact destination, exact permissions, and non-secret template fields; the owner enters the secret directly into the host dialog, the server atomically appends one binding without overwriting sibling entries (refusing duplicate IDs or format collisions with 409), and returns only a non-secret receipt `{ ok, slug, mode, bindingId, bindingCount, destination, permissions, savedAt }`. Never ask for secrets inside the plugin iframe itself.
- `dashboard.themes[]` (max 4): `{id, name, light, dark}`. Each variant requires `background`, `surface`, `border`, `text`, `muted`, `accent` (links), `primary` (buttons), each `#RRGGBB`. Text, muted and links on both backgrounds and white on primary require 4.5:1 contrast. Themes are optional, selected in Config → Plugins.

## Guided tour (enforced for every `kind: "app"` tab)

Every plugin with a `kind: "app"` dashboard tab **must** ship a bilingual (`en`/`fr`) interactive guided tour (unless the user explicitly opted out in `DIRECTIVE.md`). Load the `tour` skill and follow this contract:

- **Package & declare it:** add `tour.json` to `files[]` with `"exec": false` (placeholders only — zero secrets or real user PII) and declare `dashboard.tours: [{ "id": "<slug>", "title": "English · Français", "source": "tour.json", "trigger": "first-open" }]`.
- **Bilingual & grounded on real targets:** give the tour and every step bilingual `{ "en": "...", "fr": "..." }` `title` and `description`, use `page: "app:<tab-id>"` (or `"app:<tab-id>/path"`), and put stable `data-ob-tour="<name>"` attributes directly on the actual controls in `index.html`/`app.ts` so every tour `target` matches exactly one visible element. Pair with `dashboard.tourTargets[]` using the same `data-ob-tour` names when controls should also be discoverable from chat.
- **Safe demos & write steps:** register `window.openbot?.tours?.simulate(name, ({ sample, signal }) => cleanup)` to show temporary fictional demo content and restore the original DOM/draft on cleanup (never call real services or persist demo data). For live write steps, register `window.openbot?.tours?.register(name, ({ signal }) => ...)` with `advance: "event"`, explain the real effect, and let the user skip.
- **Replay button:** add a visible Help / Guided Tour button in the app UI that calls `window.openbot?.tours?.offer("<tour-id>")` (feature-checked so it degrades cleanly when `window.openbot?.tours` is absent).

## Discoverable controls (optional)

Use `dashboard.tourTargets[]` to make up to 64 app controls discoverable without shipping `dashboard.tours`. Put a stable `data-ob-tour="stock.name"` on the actual control and use the exact value in `target`. Choose a lowercase slug or dotted slugs, unique across the plugin. Keep it through redesigns and translations. No CSS selectors, row IDs or reserved `page`.

```json
{"page":"app:stock","target":"stock.name","purpose":"Name a new item.","behavior":"Typing edits the draft until submission.","action":"input","risk":"none","keywords":["product","article"],"example":"Café"}
```

- `page` is `app:tab` or `app:tab/simple/path` on your own `kind: "app"` tab. Describe the goal in `purpose` and the visible result and side effects in `behavior`. Optional `requires` lists prerequisite target names in this plugin, without cycles.
- `action` describes the user's gesture (`click`, `input`, `observe`, `select`, `toggle`). Set `risk` to `none`, `write`, `sensitive` or `destructive`. For example, Add is `click` + `write`. Never automate writes; let the user review and submit. Simulate demos with disposable data only.
- All metadata is public. Use fictional examples, never secrets, personal data or live field values. Check that each name matches exactly one element on its declared page.

## Frame rules (the sandbox decides these, not you)

- The frame is an opaque origin (`Origin: null`): `localStorage`/`sessionStorage` throw on touch — guard every read in try/catch and never rely on storage persisting. An unguarded top-level read kills the whole script, every `fetch` with it.
- Because the opaque frame makes every `api/*` fetch cross-origin, keep the scaffold's `withCors()` wrapper (`Access-Control-Allow-Origin: *` on all responses including `401` and `/healthz`) and answer `OPTIONS` preflights with `204` before `authorized(req)`. Never switch `withCors()` to reflect arbitrary `Origin` with `Access-Control-Allow-Credentials: true` — the dashboard frame proxy owns credentialed origin reflection. In live `HTMLBundle` mode (`OPEN_BOT_PAGE_UI` unset), Bun serves static assets outside `withCors()`, so test live opaque frames through `ob-plugin dev`, `ob-preview`, or the dashboard tab.
- `window.confirm`/`prompt`/`alert` return `false`/`null` **silently** — a confirm-gated delete just does nothing. Build in-page dialogs (inline form or small overlay).
- Microphone/camera/screen (`navigator.mediaDevices`), `geolocation`, MIDI, and `clipboard.writeText` go through the dashboard consent bridge: call the standard APIs, feature-check first, and always render a fallback notice on rejection. `enumerateDevices` returns `[]` and clipboard *reads* are unavailable in same-host frames — never assume them.
- **Language follows the dashboard** — never ship your own selector. Read it three ways: `language` in `plugin-<id>.json`, `x-open-bot-language` on every proxied request (live switch, no restart), `?lang=` in `location.search` client-side.
- **Per-tab identity (`obtab`)** — the framed document URL also carries `?obtab=<id>`: a stable, NON-SECRET id the shell generates once per mounted dashboard tab and re-sends on every frame mint (first load, keep-alive remint, retry). Read it from `location.search` client-side; it is also forwarded to your server with the document request. Use it to key per-tab client state (e.g. reset a draft when the iframe remounts in the same tab vs. a different tab opening). It is NEVER an auth credential — never authorize anything by it; a dashboard reload mints a fresh id.
- Frame tokens slide and are reminted by the dashboard on 401 — never hardcode, persist, or share a frame URL.
- **`window.openbot`** is injected into every plugin frame: `openbot.context` (the action that opened the page and the conversation it follows), requests carrying `x-open-bot-thread*`, `openbot.pane.*`, and `openbot.db` when the plugin declares a database — `panels.md`.

## Public endpoints and @mentions (only when asked)

- `dashboard.pages.public: true` exposes `/hooks/<userId>/<pluginId>/<path>` to the internet: any method, streaming, WebSockets. Treat every request as unauthenticated hostile input — validate payloads, trust no headers, keep owner-only mutations behind `x-open-bot-owner-token` (`ownerAuthorized(req)`) and off `dashboard.pages.publicRoutes`, or require the optional install secret (`X-Open-Bot-Webhook-Secret`) on public mutations. `?ob_async=1` accepts 202 for senders with strict timeouts.
- `dashboard.mentions` (max 4, needs a page server) adds `@section/name` composer entries. `section` cannot shadow built-ins (`personas`, `cron`, `skills`, `projects`, `reports`, `plugins`, or singulars). Answer `GET <path>` with `{items: [{name, description?, aliases?, hint?}]}` (≤100 items, name ≤80, description/hint ≤200) and keep it fast — a down server degrades the mention to "list is unavailable".
