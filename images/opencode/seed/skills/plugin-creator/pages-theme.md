# Dashboard pages and theme

Read this before writing any `dashboard` section. If the user only needs to *see* data, stop at cards — an app page is the most expensive shape to build and test.

For a plugin that opens dashboard pages or adds pins, page actions or Chat controls, see [dashboard actions](dashboard-actions.md).

For new interactive apps (React, API 1.5.0) read [the React starter card](react.md). Its frozen browser build replaces the plain app.ts setup below.

## Create a theme without a page

Use `ob-plugin new evening-star --template theme` or `ob-plugin init evening-star --template theme` for an appearance plugin. Keep `compatibility.minApiVersion` at `1.6.0` or later. The starter has only a manifest, README and CONFIG guide. It needs no page, runtime, permissions or files.

- Supply up to four `dashboard.themes` palettes. Each needs an ID, a name and both `light` and `dark`. Use seven opaque `#RRGGBB` values in each mode. Check `text`, `muted` and `accent` against `background` and `surface`, plus white against `primary`, at 4.5:1 or better. Use `border` for decorative dividers.
- Put optional tints in `dashboard.appearance.tokens[].colors.light` and `.dark` using `elevated`, `message` and `nav`. The host checks each tint against the current palette, including palettes from other plugins. Failed tints revert to the safe default.
- The Nightfall pack combines `theme`, `tokens`, `chrome`, `chat` and `brand`. Each value is an ID in the corresponding local list. Keep references in sync. A brand or desktop `art` value contains exactly 64 cells in row order from the top left. Use `.` for transparent, `a` for accent, `p` for primary, `s` for surface and `t` for text. Use the schema's named presets for effects and sound. Never send CSS, scripts or asset URLs into the shell.
- Follow the normal source review. Run `ob-plugin validate DIR`, `ob-plugin test DIR` and `ob-plugin doctor DIR`. Expect `mode: "none"` from the test. Run the [theme studio check](testing.md#test-a-theme-before-installation) before installation. Check the installed pack in **Config → Appearance**. Preview both modes, check keyboard focus and label contrast, mix a second palette and verify Undo. The user decides whether to apply it.

## Pick the tab kind

- `kind: "page"` + `dataUrl` + `pollSeconds` (`5–3600`, requires `dataUrl`) — the dashboard polls your JSON route and renders declarative `cards` (`stat` / `table` with up to 32 `columns` / `list` / `markdown` / `link` / `iframe` with `http(s)://` `url`, `$.path` bindings, optional `height`/`hint`). No HTML at all. Consecutive stats lay out in responsive columns; `span: 1-4` widens a card; `emptyText` shows (muted) when data resolves empty. **Default for simple read-only views.**
- `kind: "app"` — your own UI in a sandboxed iframe; optional `path` is the route on *your* server to open (default `/`), optional `icon` (emoji or material icon name, ≤32 chars). Use for acting (forms, editing) and **live updates (prioritize WebSockets over `setInterval` polling)**.
- `kind: "iframe"` + `url` (`http(s)://`, prefer `https://`) — embeds an external site; your server is not involved.

## Page server rules

`dashboard.pages: {entry, ui}` — `entry` is a `files[]` name (a Bun TypeScript server), `ui` the `files[]` **source** of the frontend entry (`server/index.html` for plain apps or `ui/index.html` for the React templates). New plugins use `@open-bot/plugin-server` (`definePluginServer` + `servePlugin` + `selfTest` — full API in **`server.md`**), which handles auth, CORS, `/healthz`, frozen/live UI branching, `development: false`, all-interface binding, `ctx.db`, `ctx.openbot`, `hooks`, `messages`, `mentions`, `actionBadges`, and `ws` automatically:

- **Networking & readiness (`server.md`):** `servePlugin(app)` listens on `OPEN_BOT_PAGE_PORT`, binds all interfaces (never sets `hostname`), sets `development: false` (preventing `/_bun/hmr` WebSocket reconnect loops behind the frame proxy), and serves `GET /healthz` as `503` while async `onStart` runs or `healthCheck` returns `false`, then `200 ok`.
- **Auth & public routes:** all `routes`, `ws`, `mentions`, `actionBadges`, and `fallback` default to `auth: "owner"` (exact `x-open-bot-owner-token`, refusing `""` and `"dev-preview"`, returning `401`/`403` before routing). Opt into `auth: "page"` only on public `/hooks` paths listed in `dashboard.pages.publicRoutes` (exact paths or trailing-`/*` prefixes) so the proxy refuses everything else publicly. *(Legacy `1.0.0` raw `Bun.serve` servers must enforce these exact checks manually via `authorized()` and `ownerAuthorized()`.)*
- **UI serving:** a plain single-route app declares `ui: { routes: ["/"], html: () => import("./index.html") }` in `definePluginServer`. React templates keep `import("../ui/index.html")` and all selected routes. The framework serves the frozen `OPEN_BOT_PAGE_UI` when provided (`Bun.file`, 32 MB bundle cap at install, headers-only `HEAD`).
- **Size budget, checked before any build:**
  - Every declared `files[]` source is automated-AI security-reviewed up to 250,000 chars per file and 500,000 chars in total (CONFIG.md excepted) — larger plugins publish as `unreviewed` with a risk warning and community trust ratings — and the built UI bundle must stay under 32 MB (33,554,432 bytes) at install.
  - `ob-plugin validate` prints the measured budget first and ends with one outcome line — `valid` / `valid with warnings` / `rejected for publish: <reason>` / `unverified: <reason>` (the control plane did not answer, or refused the check — the reason says which); `ob-plugin doctor` prints the same budget and ends `ready:` / `not ready:`.
  - A renderer or font set that cannot fit inline goes in a second `files[]` payload served from a route and imported lazily — or, when unmodified from a published npm package version, declared `vendored: {name, version, path}` and left out of both windows once the npm registry vouches for it (`payloads.md`).
- **Lifecycle:**
  - Lazy by default: the first request starts the server and five idle minutes stop it.
  - Set `dashboard.pages.alwaysOn: true` when boot takes long enough to hurt or a public endpoint must answer immediately — runs whenever the desktop is up, restarts if it dies, never idle-stops, and never wakes a sleeping desktop.
  - Set `dashboard.pages.startTimeoutSeconds` (default 30, 1–600) for slow boots and use async `onStart` / `healthCheck` so `/healthz` answers 503 while warming (retryable "Starting…" in the dashboard, never a failure).
  - Hold no essential in-memory state (restarted on upgrades and settings saves); persist durable files under `ctx.dataDir(true)` (`/home/agent/.open-bot/pages-data/<pluginId>/`).
- **Config & vault:** read `~/.config/open-bot/plugin-<id>.json` fresh via `ctx.config.read()` / `ctx.config.vault(slug)` — never cache secrets; persist changes via `ob-plugin vault`, never by editing the file.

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

## Restoring UI state

Switching to another OpenBot page can destroy the frame. Component state, DOM values and the URL hash can all disappear. Save meaningful changes while the UI is active. An unload callback may never run.

- **Remember the view.** Where supported, call `await openbot.window.save({ view, filter, selectedId, scrollTop })` with a small, non-sensitive snapshot. On mount, read `await openbot.window.restore()` before saving defaults. Validate the view and selection against current data, then restore scroll after the list renders. Use safe defaults on missing, invalid or unavailable storage. Ignore late results once the user has interacted.
- **Protect work in progress.** Save drafts in durable, private storage keyed by document and, where relevant, conversation. Check the scope before using a plugin database because Team Packs can share it. Show failed saves and clear a draft only after a successful save of that revision or explicit discard. The host can clear checkpoints, and direct access to `localStorage` or `sessionStorage` can throw in the sandbox.
- **Respect the current context.** Give a fresh launch or handoff priority. Keep accounts, threads and window copies independent (see `desktop-mode.md`). Never checkpoint secrets, frame URLs or grants, replay a submission or assume prior consent.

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

- **Auth & validation on upgrades:** declare WebSocket endpoints under `ws: { "/api/ws": { auth: "owner", maxPayloadLength: 16_384, open, message, close } }` in `definePluginServer` (`server.md`), using `rt.hub` for broadcasts. The control-plane proxy injects `x-open-bot-page-token` on all WebSocket upgrades and `x-open-bot-owner-token` on dashboard/frame/preview upgrades only (never on public `/hooks`), and rejects cross-origin `/api/pages/<pluginId>` upgrades. Keep private sockets on default `auth: "owner"` and off `dashboard.pages.publicRoutes`, never accept auth tokens in query parameters, and validate every incoming WebSocket message's type and schema (oversized frames past `maxPayloadLength` are closed `1009` automatically). *(Legacy `1.0.0` raw `Bun.serve` servers must check `authorized(req)` and `ownerAuthorized(req)` manually on every upgrade.)*
- **Lifecycle & resilience:** pause/close sockets while the pane is hidden (`openbot.window.onChange(({ visible }) => ...)` and `visibilitychange`) and reconnect with bounded exponential backoff + jitter (never tight retry loops). Open WebSockets keep a lazy page server alive past the 5-minute idle window and close automatically when the server stops, restarts, or rotates tokens.

## Theme (the convention)

In React, pass `useTheme()` to the generated `App`. It maps host tokens to `--ob-*` on `.ob-app` and sets `data-mode`. The following manual wiring is for plain apps.

Pages follow the dashboard. A mode hint can arrive before any tokens, especially for embedded apps. Keep fallbacks even when `data-ob-theme` is present. Use `prefers-color-scheme` or system colors for the initial view and avoid page-level toggles. For canvas, read `openbot.theme.tokens` initially and subscribe with `openbot.theme.onChange(listener)`. Unsubscribe on teardown. Repaint when any color changes, including a new palette in the same mode.

The seven author colors and `nav`, `elevated`, `message`, `secondary`, `on-primary`, `focus`, `success`, `warning` and `danger` are available as `--ob-<name>`. Older hosts may only send the seven base colors. Keep a status label or icon alongside each status color.

```css
:root { color-scheme: light dark; }
body {
  background: var(--ob-background, Canvas);
  color: var(--ob-text, CanvasText);
  font-family: system-ui, sans-serif;
}
.panel { background: var(--ob-elevated, var(--ob-surface, Canvas)); }
.save {
  background: var(--ob-primary, Highlight);
  color: var(--ob-on-primary, HighlightText);
}
:focus-visible {
  outline: 3px solid var(--ob-focus, var(--ob-accent, Highlight));
  outline-offset: 2px;
}
```

For a plugin with an app and declared themes, switch the simulator's **Palette** control while editing a form. Check that drafts and focus survive. The fullstack simulator also accepts `POST <controlUrl>` with `{"palette":"forest"}` for an app offering that ID, or `{"palette":""}` to restore the built-in palette. Test both modes using `{"theme":"light"}` and `{"theme":"dark"}` as described in [testing.md](testing.md).

## Dashboard contributions

### Files and resources
- **`dashboard.tabs[].extensions`** (app tabs, 1–32 distinct lowercase tokens): advertises what this app can manage for other plugins — file extensions (`".pdf"`, `".md"`), URLs/schemes (`"url"`, `"url:https"`, `"url:mailto"`), encodings/formats (`"base64"`, `"base64:image"`, `"data-url"`, `"json"`, `"jwt"`, `"hex"`, …), or MIME types (`"image/*"`, `"application/pdf"`). Existing `dashboard.fileHandlers` targeting an app tab also contribute. Other plugins discover handlers with `openbot.apps.list({ extension })` (or `{ format }`, matching file paths, URLs, `data:...;base64,...`, MIME types, and formats automatically), launch them with `openbot.apps.open({ app, path?, params?, target?, width? })` (or pass only `extension`/`format` + `params` for a host "Open with…" chooser), or render them inline in a sandboxed iframe via `openbot.apps.embed(...)` / `openbot.apps.render(el, { app, params })`. When the host reuses a Classic split pane or the user selects a matching Desktop window (without `forceEmbed`), the host delivers `params` live without reloading it and returns `status: "already_open"` (with `url: null` / `iframe: null`) so callers skip rendering a duplicate iframe. Receiving apps read initial arguments from `openbot.context.params` (seeded from `?obparams=`), subscribe to zero-refresh handoffs with `openbot.apps.onOpen(listener)` (plus `openbot.onContext`), and detect embedded mode via `openbot.context.embedded === true`.
  ```ts
  // Caller (use `filepath:<absolute-filepath>` so the API verifies the file exists before forwarding):
  const fileRef = `filepath:${filePath}`
  const apps = await openbot.apps.list({ extension: fileRef })
  const view = await openbot.apps.render(previewEl, { app: apps[0].app, params: { file: fileRef } })
  if (view.status === "already_open") hideInlinePreview() // delivered to the selected live view without refresh

  // Receiver (viewer/editor app declaring dashboard.tabs[].extensions):
  const pathOf = (v: unknown) => typeof v === "string" ? (v.startsWith("filepath:") ? v.slice(9) : v) : ""
  if (openbot.context.params?.file) loadFile(pathOf(openbot.context.params.file))
  openbot.apps.onOpen((ev) => { if (ev.params?.file) loadFile(pathOf(ev.params.file)) })
  ```
  See **`apps-handoff.md`** for full caller/receiver plugin examples, multi-format matching (files, URLs, `base64`/`data-url`, MIME types), `already_open` in either workspace, error handling, and testing.
- **`dashboard.fileHandlers`** (up to 16): `{"command":"inventory","extensions":[".csv"],"mode":"open"}` (own thread-independent command; 1–16 distinct lowercase `.ext` entries; `open` for previews, `send` for imports). Register `openbot.onInput` on startup for `kind: "resource"` copies (`FileResource`: name, mime, bytes `ArrayBuffer`, source, opaque uri; or `FolderResource`: `{ kind: "folder", path, uri, name, source }`; 60 s expiry); validate before rendering and make changes explicit.
- **`dashboard.resources`** (requires at least one `kind: "app"` tab): distinct capabilities — `pickFile` (`await openbot.resources.pickFile()`), `pickFolder` (`await openbot.resources.pickFolder()`, path only), and `share` (`await openbot.resources.share({name,mime,bytes})` + `openbot.resources.drag(event,file)` during dragstart). Always offer a button; max 25 MiB per file, no URL or path as file input; handle cancellation, 2-minute review expiry, missing bridge, and unavailable targets.

### Widgets, tray, dock and window state

For **Desktop Mode** (`/desk`), read `desktop-mode.md` when adding `openbot.window.minimize()`, `snap()`, `setDirty()`, `setTitle()` or per-copy recovery. After `await openbot.system.info()`, check each capability with `openbot.supports(...)`. Use `visible` to pause background work even if the browser tab stays visible. Use `active` for interactive controls. A snapped Desktop window still reports `split: false`.

- **Slots & status:** `home.widget`, `status.tray`, and `workspace.dock` take up to four command references each (only dock accepts thread commands). Update widget/tray live via `openbot.window.status(commandId, label, progress?)` (100 chars, optional int 0–100, generic non-personal text). For background work, use `ob-plugin notify ID TITLE --command COMMAND --tag JOB --progress 100 BODY` (`permissions.notifications`, sparse milestones, 30/hour including quiet updates).
- **`openbot.window`:** `open(ownAppTabId, { path?, params? }?)`, `focus()`, `maximize()`, `close()`; `state` and `onChange(listener)` report `visible`, `active`, `split` (pause streams while hidden). `save(value)` / `restore()` checkpoint small session-only UI state (16,384 JSON chars, `null` to clear, never secrets — use `openbot.db` for durable data); feature-check when previewing.

### Commands, contributions and agent requests
- **`dashboard.commands[]`** (max 16): unique `id`, `title` (≤48), and exactly one target — `action` (inherits its context), `tab` (app tab id, no thread), `modal` (`dashboard.modals[]` id), or `endpoint` (local `/...` server path). Optional `keywords` (8 × 32) and `shortcut` (`Alt+Shift+N`); the host resolves collisions, so never hardcode the effective key.
- **`dashboard.contributions[]`** (max 32): `{slot, command}` across all 8 shell slots (`thread.contextMenu`, `chat.toolbar`, `message.actions`, `selection.actions`, `home.widget`, `status.tray`, `workspace.dock`, `floating.action`). Reuse a command across slots (`floating.action` options in `reference/shell-surfaces.md`).
- **Message/selection input:** requires a command targeting a `context: ["thread"]` action. Subscribe early with `openbot.onInput(listener)` (returns unsubscribe) for one reviewed `{threadId,command,kind:"selection"|"message",text}` or `{threadId,command,kind:"card",type,data}` at a time (16,000 chars, 60 s expiry). Validate inputs, show an editable draft, preserve unsaved edits by thread, and never assume every launch carries input.
- **Agent requests:** a thread-context action with `agentRequests:true` may propose `openbot.agent.request(text, {resultType:"stock-note"})` (plus `summarize`/`extract`/`classify`/`generate`/`translate` helpers — `reference/shell-surfaces.md`) on click (≤8,000 chars; 2-minute user edit/send/cancel; `{status:"sent"|"queued"}` is a receipt only — never retry uncertain sends). Optional `resultType` must match a declared `textbox.renderers[].type` with `commands` (up to 4 own thread commands); reviewed `plugin-card` replies arrive in `onInput` (test per `panels.md`).

### Native vault, themes, modals, FAB, voice, UI control and presence
- **Owner-only native vault form:** after awaiting `openbot.system.info()`, when a plugin declares `permissions.vaultCreate` and `openbot.vault && openbot.supports("vault.request")` is true, call `await openbot.vault.request({ slug, mode?: "set" | "append-binding", ... })`. Never ask for secrets inside the plugin iframe (`reference/shell-surfaces.md` for all fields & receipt).
- **`dashboard.themes[]`** (max 4): `{id, name, light, dark}` with `#RRGGBB` tokens (`background`, `surface`, `border`, `text`, `muted`, `accent`, `primary`) meeting 4.5:1 contrast.
- **Modals, floating/FAB, presence, voice & UI control:** full manifest schemas and frame/server/CLI APIs (`dashboard.modals[]` + `openbot.modal.*`, `dashboard.floating[]` + `openbot.floating.*`/`fab.*`, `openbot.user.presence()`, `openbot.voice.*`, `openbot.ui.*`) live in **`reference/shell-surfaces.md`** — read it only when using those surfaces.

## Guided tour (enforced for every `kind: "app"` tab)

Every plugin with a `kind: "app"` dashboard tab **must** ship a bilingual (`en`/`fr`) interactive guided tour (unless the user explicitly opted out in `DIRECTIVE.md`). Load the `tour` skill and follow this contract (full `parseTour` field/target rules in `reference/shell-surfaces.md`):

- **Package & declare it:** add `tour.json` to `files[]` with `"exec": false` (placeholders only — zero secrets or real user PII) and declare `dashboard.tours: [{ "id": "<slug>", "title": "English · Français", "source": "tour.json", "trigger": "first-open" }]`.
- **Bilingual & grounded on real targets:** give the tour and every step bilingual `{ "en": "...", "fr": "..." }` `title` and `description`, use `page: "app:<tab-id>"` (or `"app:<tab-id>/path"`), and put stable `data-ob-tour="<name>"` attributes directly on the actual controls in HTML, TypeScript or TSX so every tour `target` matches exactly one visible element. Pair with `dashboard.tourTargets[]` using the same `data-ob-tour` names when controls should also be discoverable from chat.
- **Safe demos & write steps:** register `window.openbot?.tours?.simulate(name, ({ step, sample, signal }) => cleanup)` to show temporary fictional demo content and restore the original DOM/draft on cleanup (never call real services or persist demo data). For live write steps, register `window.openbot?.tours?.register(name, ({ step, signal }) => ...)` with `advance: "event"`, explain the real effect, and let the user skip.
- **Replay & feature offers:** add a visible Help / Guided Tour button in the app UI that calls `window.openbot?.tours?.offer("<tour-id>")` (or `.feature("<tour-id>")`; feature-check so it degrades cleanly when `window.openbot?.tours` is absent).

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
- Because the opaque frame makes every `api/*` fetch cross-origin, `@open-bot/plugin-server` applies non-credentialed wildcard CORS (`Access-Control-Allow-Origin: *` on all responses including `401` and `/healthz`) and answers `OPTIONS` preflights with `204` before auth automatically — never reflecting arbitrary `Origin` with `Access-Control-Allow-Credentials: true` (the dashboard frame proxy owns credentialed origin reflection). *(Legacy `1.0.0` raw `Bun.serve` servers must keep their `withCors()` wrapper and pre-auth `204` `OPTIONS` branch.)* In live `HTMLBundle` mode (`OPEN_BOT_PAGE_UI` unset), Bun serves static assets outside the fetch handler, so test live opaque frames through `ob-plugin dev`, `ob-preview`, or the dashboard tab.
- `window.confirm`/`prompt`/`alert` return `false`/`null` **silently** — a confirm-gated delete just does nothing. Build in-page dialogs (inline form or small overlay).
- For webcam, microphone or screen sharing, read [Media capture](media-capture.md) for runnable `navigator.mediaDevices` examples. The same-host bridge returns `[]` from `enumerateDevices()`.
- The dashboard also bridges `geolocation`, MIDI and `clipboard.writeText`. Clipboard reads are unavailable in same-host frames. Feature-check each API and show a fallback notice on rejection.
- **Language & theme hints follow the dashboard** — never ship your own selector. Read language three ways: `language` in `plugin-<id>.json`, `x-open-bot-language` on every proxied request (live switch, no restart), `?lang=` in `location.search` client-side. Embedded frames also receive `?obtheme=light|dark` as an initial theme hint, and proxied requests carry `x-open-bot-context` (`ctx.contextId`).
- **Per-tab identity (`obtab`)** — the framed document URL also carries `?obtab=<id>`: a stable, NON-SECRET id the shell generates once per mounted dashboard tab and re-sends on every frame mint (first load, keep-alive remint, retry). Read it from `location.search` client-side; it is also forwarded to your server with the document request. Use it to key per-tab client state (e.g. reset a draft when the iframe remounts in the same tab vs. a different tab opening). It is NEVER an auth credential — never authorize anything by it; a dashboard reload mints a fresh id.
- Frame tokens slide and are reminted by the dashboard on 401 — never hardcode, persist, or share a frame URL.
- **`window.openbot`** is injected into every plugin frame: `openbot.context` (the action and its conversation), requests carrying `x-open-bot-thread*`, `openbot.pane.*`, and `openbot.db` when the plugin declares a database — `panels.md`.

## Public endpoints and @mentions (only when asked)

- `dashboard.pages.public: true` exposes `/hooks/<userId>/<pluginId>/<path>` to the internet: any method, streaming, WebSockets. Treat every request as unauthenticated hostile input — validate payloads, trust no headers, keep owner-only mutations on default `auth: "owner"` (or `ownerAuthorized(req)` in legacy `1.0.0` servers) and off `dashboard.pages.publicRoutes`, opt only the public endpoints into `auth: "page"`, or require the optional install secret (`X-Open-Bot-Webhook-Secret`, managed via `ob-plugin endpoint <id> [show|url|secret [VALUE|--generate|clear]|clear]`) on public mutations. `?ob_async=1` accepts 202 for senders with strict timeouts.
- `dashboard.mentions` (max 4, needs a page server) adds `@section/name` composer entries. `section` cannot shadow built-ins (`persona(s)`, `automatisation(s)`, `skill(s)`, `project(s)`, `report(s)`, `plugin(s)`, `pack(s)`, `doc(s)`, `document(s)`, `mcp`, `tour(s)`). Register `mentions` in `definePluginServer` (`server.md` — single handler at `/mentions` or `{ "/path": fn }`, owner-only, automatically wrapped in `{ items }`) returning `[{name, description?, aliases?, hint?}]` (≤100 items, name ≤80, description/hint ≤200) and keep it fast — a down server degrades the mention to "list is unavailable".
