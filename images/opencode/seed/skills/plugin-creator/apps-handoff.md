# Cross-plugin app handoff, "Open with…", and inline embedding (`openbot.apps`)

Read this when your plugin either:
- **Receives** files, URLs, encodings (`base64`, `data-url`, `jwt`, `json`), or MIME types from other plugins, OR
- **Launches / embeds** another installed plugin app with arguments (OS-style "Open with…" chooser, split-screen launch, or inline `<iframe>` preview).

---

## Choose a destination in Desktop Mode

On `/desk`, the default `target: "split"` in `apps.open` offers a separate window or an eligible existing copy. `target: "current"` requests replacement of the caller. For another tab of your own app, `openbot.window.open` also replaces the caller. See `desktop-mode.md` for dirty guards and recovery.

A live destination must be visible, ready, on the matching route and installation, and free of unsaved edits and thread binding. When offered a choice, the user picks a specific copy or a new destination. Never guess from tab ID or retry against a sibling after cancellation or a changed target. Handle `already_open` through `apps.onOpen` on the receiver. For an inline preview, `forceEmbed: true` requests a separate embed. Treat incoming arguments as transient even when delivered to a default window.

## How the flows work

The split-pane examples below use Classic terminology. In Desktop Mode the same API uses the window selection rules above.

> **File path convention (`filepath:<absolute-filepath>`):** Whenever an intent or app handoff carries a desktop file path (in `file/ref` or `file/refs` intent payloads and returns, `apps.open` / `apps.embed` / `apps.render` `params`, `handle.update`, or `extension`/`format`), prefix it with **`filepath:`** — e.g. `filepath:/home/agent/workspace/report.pdf`. This distinguishes a real file reference from a plain string: before forwarding anything to the destination plugin, the API verifies on the desktop that the file exists (and is a readable, non-sensitive regular file under `/home/agent/`). If it does not exist, the call is rejected immediately with `code: "file_not_found"` and message `"the file does not exists"`.

```text
Caller plugin (e.g. File Manager, Link Inbox, Data Inspector)
  │
  ├─ 1. Discover compatible apps
  │     const fileRef = `filepath:${filePath}` // e.g. "filepath:/home/agent/workspace/report.pdf"
  │     const apps = await openbot.apps.list({ extension: fileRef })
  │     // or { format: "https://example.com" } | { format: "base64" } | { format: "image/*" }
  │     // User's preferred app is sorted first (preferred: true).
  │
  ├─ 2a. Open in split screen (or "Open with…" chooser)
  │     await openbot.apps.open({ extension: fileRef, params: { file: fileRef } })
  │       ├─ API verifies file exists on desktop (missing → rejects "the file does not exists")
  │       └─ Only extension/format given → host opens native "Open with…" dialog
  │     await openbot.apps.open({ app: "pdf-viewer:viewer", path: "/view", params: { file: fileRef } })
  │       ├─ API verifies file exists on desktop (missing → rejects "the file does not exists")
  │       ├─ Target NOT open on that route → opens split pane (status: "opened")
  │       │    └─ Target boots with openbot.context.params (and ?obparams= on initial GET)
  │       └─ Target ALREADY open & ready in split screen on same route
  │            └─ Host delivers params LIVE via openbot.apps.onOpen(ev) — NO reload!
  │            └─ Caller gets { status: "already_open", ... }
  │
  ├─ 2b. Embed inline in an <iframe> (with automatic split-screen reuse)
  │     const handle = await openbot.apps.render(containerEl, { app: "pdf-viewer:viewer", params: { file: fileRef } })
  │       ├─ API verifies file exists on desktop (missing → rejects "the file does not exists")
  │       ├─ Target ALREADY open in split screen (and forceEmbed !== true)
  │       │    └─ Host delivers params LIVE to split pane, skips creating iframe
  │       │    └─ Caller gets { status: "already_open", iframe: null, ... } → hide inline preview!
  │       └─ Otherwise
  │            └─ Host mints single-use /api/pages/_embed/<ticket> (Sec-Fetch-Dest: iframe)
  │            └─ Mounts opaque-origin sandboxed iframe (status: "embedded")
  │            └─ Target boots with openbot.context.embedded === true & openbot.context.params
  │            └─ Later: await handle.update({ params: { file: `filepath:${nextFile}` } })
  │                 └─ Re-verifies file exists, then pushes live without reload
  │            └─ Cleanup: handle.destroy()
  │
  ├─ 2c. Cross-plugin data transfer via strict intents (apps.handle / apps.listIntents / apps.request)
  │     Load the standalone `intent` skill for the 5 canonical intents (`data.open`, `data.import`,
  │     `data.edit`, `data.convert`, `data.pick`), 11 strict formats, `offers`/`returns` negotiation,
  │     and complete receiver & sender examples (`file/ref` paths are verified on desktop before consent).
  │     Intents need a live receiver in Classic split view or another visible Desktop window and
  │     show the user a consent picker; with no such peer `apps.request` answers `apps_unavailable`.
  │     To hand a file to "whichever app can open it", use 2a/2b's `apps.open({ extension, params })` instead.
  │
  └─ 3. Same-plugin tab navigation with arguments
        await openbot.window.open("detail", { path: "/item", params: { id: "42" } })
```

---

## 1. Complete Receiver Plugin Example (handles files, URLs, or formats)

### Manifest (`open-bot.plugin.json`)

Declare `dashboard.tabs[].extensions` on `kind: "app"` tabs (1–32 distinct lowercase tokens; rejected on `page`/`iframe` tabs; wildcards `*` and `*/*` are rejected). Existing `dashboard.fileHandlers` pointing to the tab also merge automatically.

```json
{
  "dashboard": {
    "pages": { "entry": "server.ts", "ui": "server/index.html" },
    "tabs": [
      {
        "id": "viewer",
        "title": "Inspector",
        "icon": "preview",
        "kind": "app",
        "path": "/view",
        "extensions": [
          ".pdf",
          ".md",
          ".json",
          "url:https",
          "url:http",
          "base64",
          "data-url",
          "jwt",
          "image/*"
        ]
      }
    ]
  }
}
```

### Receiver Frontend (`server/app.ts`)

Read `openbot.context.params` synchronously on boot AND subscribe to `openbot.apps.onOpen` early on startup (events delivered before you subscribe are buffered and replayed once). Never use `openbot.db` inside embedded mode — `openbot.db` and privileged host RPCs are withheld when `openbot.context.embedded === true`; call your own page server via relative `fetch("api/...")` instead.

```ts
import { getOpenBot, type AppLaunchParams } from "./sdk"

const ob = getOpenBot()
let currentParams: AppLaunchParams | null = null

async function renderParams(params: AppLaunchParams | null) {
  currentParams = params
  const statusEl = document.getElementById("status")!
  const bodyEl = document.getElementById("content")!

  if (!params) {
    statusEl.textContent = "No item selected."
    bodyEl.textContent = ""
    return
  }

  // Always validate incoming params as untrusted data from another plugin.
  // Strip the `filepath:` prefix (verified by the host before delivery).
  const rawFile = typeof params.file === "string" ? params.file : null
  const file = rawFile
    ? (rawFile.startsWith("filepath:") ? rawFile.slice("filepath:".length) : rawFile)
    : null
  const url = typeof params.url === "string" ? params.url : null
  const ref = typeof params.ref === "string" ? params.ref : null

  if (file) {
    statusEl.textContent = `Loading ${file}…`
    // Relative fetch works in both top-level and embedded opaque-origin iframes.
    const res = await fetch(`api/read?file=${encodeURIComponent(file)}`)
    if (!res.ok) {
      statusEl.textContent = `Could not load file (${res.status})`
      return
    }
    const data = (await res.json()) as { title: string; preview: string }
    statusEl.textContent = data.title
    bodyEl.textContent = data.preview
    return
  }

  if (url) {
    statusEl.textContent = `Inspecting URL`
    bodyEl.textContent = url
    return
  }

  if (ref) {
    const res = await fetch(`api/item?ref=${encodeURIComponent(ref)}`)
    if (res.ok) bodyEl.textContent = await res.text()
  }
}

// 1. Adapt chrome when rendered inline inside another plugin's iframe.
if (ob?.context.embedded) {
  document.body.dataset.embedded = "true" // hide bulky sidebars/headers in CSS
}

// 2. Render initial launch arguments (seeded synchronously from ?obparams=).
if (ob?.context.params) {
  void renderParams(ob.context.params)
}

// 3. Receive live zero-refresh handoffs (split-screen already_open & handle.update()).
const offOpen = ob?.apps.onOpen((ev) => {
  // ev: { from: string | null, tabId: string, path: string, params: AppLaunchParams | null, live: boolean }
  void renderParams(ev.params)
})

// Optional: also react if the URL's ?obparams= changes via dashboard navigation.
const offCtx = ob?.onContext((ctx) => {
  if (JSON.stringify(ctx.params ?? null) !== JSON.stringify(currentParams)) {
    void renderParams(ctx.params ?? null)
  }
})

window.addEventListener("pagehide", () => {
  offOpen?.()
  offCtx?.()
})
```

### Receiver Page Server (`server.ts`)

Validate every path/argument on the server too — never trust a `file` path passed by another plugin without checking containment inside `/home/agent/workspace`.

```ts
import { resolve, sep } from "node:path"
import { definePluginServer, servePlugin } from "@open-bot/plugin-server"

const WORKSPACE = "/home/agent/workspace"

const app = definePluginServer({
  ui: { routes: ["/", "/view"], html: () => import("./server/index.html") },
  routes: {
    "GET /api/read": async (ctx) => {
      const raw = ctx.url.searchParams.get("file") ?? ""
      const full = resolve(raw)
      if (full !== WORKSPACE && !full.startsWith(WORKSPACE + sep)) {
        return Response.json({ error: "path outside workspace" }, { status: 400 })
      }
      const file = Bun.file(full)
      if (!(await file.exists())) return Response.json({ error: "not found" }, { status: 404 })
      const text = (await file.text()).slice(0, 64_000)
      return Response.json({ title: full.slice(WORKSPACE.length + 1), preview: text })
    },
  },
})

export default app
if (import.meta.main) servePlugin(app)
```

---

## 2. Complete Caller Plugin Example (File Manager / Launcher)

This pattern combines:
- **Discovery** (`apps.list`) to see which installed apps handle the selected file/URL/format,
- **Inline preview** (`apps.render`) that automatically collapses if the target app is already open in split screen (`status: "already_open"`),
- **Zero-reload updates** (`handle.update({ params })`) when the user clicks another file of the same type,
- **OS-style "Open with…"** (`apps.open({ extension, params })`) and **direct split launch** (`apps.open({ app, params })`).

```ts
import {
  getOpenBot,
  isOpenBotError,
  type AppDescriptor,
  type EmbeddedAppHandle,
} from "./sdk"

const ob = getOpenBot()
const previewBox = document.getElementById("inline-preview")!
const previewNote = document.getElementById("preview-note")!
let activeEmbed: EmbeddedAppHandle | null = null

async function init() {
  if (!ob) return
  await ob.system.info() // wait for host capability discovery
  // Note: modal surfaces omit apps.embed / apps.render; check supports() first.
  document.getElementById("btn-open-with")!.toggleAttribute("hidden", !ob.supports("apps.open"))
}

/** Flow A: Inline preview with automatic split-screen reuse + live updates. */
async function previewFile(filePath: string) {
  if (!ob?.supports("apps.list") || !ob.supports("apps.render")) return

  // Tag desktop files with `filepath:<absolute-filepath>` so the API verifies
  // existence before forwarding (mitigating plain strings vs real file paths).
  const fileRef = `filepath:${filePath}`

  // 1. Find compatible apps (preferred app is sorted first).
  const apps: AppDescriptor[] = await ob.apps.list({ extension: fileRef })
  const best = apps[0]
  if (!best) {
    activeEmbed?.destroy()
    activeEmbed = null
    previewBox.hidden = true
    previewNote.textContent = "No compatible viewer plugin installed."
    return
  }

  try {
    // 2. If the same app is already embedded inline, push new params live without reloading.
    //    `handle.update` also verifies `filepath:` existence before notifying the iframe.
    if (activeEmbed && activeEmbed.app === best.app && activeEmbed.status === "embedded") {
      await activeEmbed.update({ params: { file: fileRef } })
      return
    }

    // 3. Otherwise render (or reuse split pane if already open!).
    activeEmbed?.destroy()
    activeEmbed = await ob.apps.render(previewBox, {
      app: best.app,
      params: { file: fileRef },
      // Pass forceEmbed: true ONLY if you must render a duplicate inline iframe
      // even when the app is already open in split screen.
    })

    if (activeEmbed.status === "already_open") {
      // Target app is already open in split screen and received { file } live
      // via openbot.apps.onOpen without refreshing. Do not show a duplicate box.
      previewBox.hidden = true
      previewNote.textContent = `Updated in the open ${best.title} view.`
    } else {
      previewBox.hidden = false
      previewNote.textContent = `Previewing with ${best.pluginName} · ${best.title}`
    }
  } catch (err) {
    if (isOpenBotError(err) && err.code === "file_not_found") {
      previewNote.textContent = err.message // "the file does not exists"
    } else if (isOpenBotError(err) && err.code === "rate_limited") {
      previewNote.textContent = "Too many preview switches — wait a moment and retry."
    } else {
      previewNote.textContent = "Inline preview unavailable."
    }
  }
}

/** Flow B: OS-style "Open with…" native chooser dialog. */
async function openWithChooser(filePath: string) {
  if (!ob?.supports("apps.open")) return
  const fileRef = `filepath:${filePath}`
  try {
    const res = await ob.apps.open({
      extension: fileRef, // omitting app/pluginId/tab opens the host chooser
      params: { file: fileRef },
      target: "split",
      width: 0.5,
    })
    // res.status is "opened" (new split pane) or "already_open" (delivered live)
    previewNote.textContent =
      res.status === "already_open"
        ? `Sent to open ${res.title} pane.`
        : `Opened in ${res.title}.`
  } catch (err) {
    if (!isOpenBotError(err)) return
    if (err.code === "cancelled") return // user dismissed chooser
    if (err.code === "file_not_found") previewNote.textContent = err.message // "the file does not exists"
    else if (err.code === "apps_unavailable") previewNote.textContent = "No app handles this file type."
    else if (err.code === "apps_busy") previewNote.textContent = "Close the current app chooser first."
    else if (err.code === "pane_refused") previewNote.textContent = "Could not open the app."
  }
}

/** Flow C: Cross-plugin strict intent (`apps.request`) — load the `intent` skill for full receiver/sender examples. */
async function openPdfViaIntent(filePath: string) {
  if (!ob) return null
  await ob.system.info()
  if (!ob.supports("apps.intents.v2")) return null
  try {
    // Host checks `filepath:/home/agent/workspace/...` exists before prompting or forwarding.
    return await ob.apps.request({
      intent: "data.open",
      payload: { format: "file/ref", data: { path: `filepath:${filePath}`, mime: "application/pdf" } },
    })
  } catch (err) {
    if (isOpenBotError(err) && err.code === "file_not_found") {
      previewNote.textContent = err.message // "the file does not exists"
    }
    return null
  }
}

/** Flow D: Open a specific known app, launch in the Universal Modal (API 1.9.0), or open another tab of your own plugin. */
async function openSpecific(filePath: string) {
  if (!ob?.supports("apps.open")) return
  await ob.apps.open({
    app: "pdf-viewer:viewer",
    path: "/view",
    params: { file: `filepath:${filePath}`, page: 1 },
    target: "split", // "split" | "current" | "modal" (API 1.9.0; pair with modalSize?: "compact"|"medium"|"large")
  })
}

async function openInUniversalModal() {
  // Feature-check "apps.open.modal" (API 1.9.0); see embedded-dashboards.md for rate limits, cooldowns & cross-plugin consent.
  if (!ob?.supports("apps.open.modal")) return
  await ob.apps.open({
    app: "pdf-viewer:viewer",
    target: "modal",
    modalSize: "large",
  })
}

async function openOwnDetailTab(itemId: string) {
  if (!ob?.supports("window.open")) return
  await ob.window.open("detail", { path: "/item", params: { id: itemId } })
}

window.addEventListener("pagehide", () => {
  activeEmbed?.destroy()
  activeEmbed = null
})

void init()
```

---

## 3. Matching Rules & Multi-Format Examples

`extension` and `format` are aliases on `apps.list`, `apps.open`, and `apps.embed` (max **2,048 chars**). `params` must be a plain JSON object up to **4,096 UTF-8 bytes** (max depth 16; no `undefined`, functions, `NaN`, or `Infinity`).

| Content type | Query passed to `apps.list` / `open` / `embed` | Matches `tabs[].extensions` declaring |
| --- | --- | --- |
| Verified file | `"filepath:/home/agent/workspace/q4.pdf"` | `".pdf"`, `"application/pdf"`, `"pdf"` (and verified on desktop before forwarding!) |
| File path / ext | `"/home/agent/workspace/q4.PDF"` or `".pdf"` | `".pdf"`, `"application/pdf"`, `"pdf"` |
| Image file | `".png"` | `".png"`, `"image/png"`, `"image/*"` (never `".jpg"` or `".svg"`) |
| Wildcard MIME | `"image/*"` or `"text/*"` | `"image/*"`, `"image/png"`, `".png"`, `".jpg"`, `"svg"` / `"markdown"`, `"csv"` |
| Exact MIME | `"application/json"` | `"application/json"`, `".json"`, `"json"` |
| URL / URI | `"https://example.com/a"` or `"url:https"` | `"url:https"`, `"url"` |
| Opaque URI | `"mailto:ops@example.com"` or `"url:mailto"` | `"url:mailto"`, `"url"` |
| Data URI | `"data:image/png;base64,"` | `"data-url"`, `"base64"`, `"base64:image"`, `"image/png"`, `"image/*"`, `".png"` |
| Encoding / custom | `"base64"`, `"jwt"`, `"hex"`, `"yaml"` | `"base64"` (+ `"base64:*"`), `"jwt"`, `"hex"`, `"yaml"` |

**Large base64 / binary payloads:** never stuff megabytes of base64 into `format` (2,048-char cap) or `params` (4,096-byte cap). Pass `"base64"` or the `"data:image/png;base64,"` prefix as `format`, and pass a workspace path or reference ID in `params`:

```ts
// Inspect a URL in whatever browser/preview plugin is installed
await ob.apps.open({
  format: "https://example.com/spec",
  params: { url: "https://example.com/spec" },
})

// Embed a base64/JWT inspector for a short token or verified workspace file reference
// (apps.render also accepts an existing <iframe> element directly, not only a container;
//  handle.update({ params: null }) clears params or retargets app/path/extension/format/forceEmbed;
//  handle.reload() remints and reloads the embedded iframe;
//  apps.embed(...) returns { url, sandbox, referrerPolicy, expiresAt, status, app, pluginId, tabId, title, path, params }.)
const handle = await ob.apps.render(slotEl, {
  format: "data:image/png;base64,",
  params: { file: "filepath:/home/agent/workspace/diagram.b64", encoding: "base64" },
})
```

---

## 4. Security, Guardrails & Testing

- **Embedded iframe sandbox:** embedded apps run in an opaque origin (`Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups` on every response). Inside an embedded iframe, `openbot.context.embedded === true`, `openbot.context.thread === null`, `openbot.db` is undefined, clipboard/media/geolocation/MIDI bridges are omitted, and privileged host RPCs reject with `code: "unavailable"`. Always degrade cleanly to your own server's relative `fetch("api/...")` routes.
- **Untrusted `params`:** treat `openbot.context.params` and `ev.params` in `apps.onOpen` as untrusted cross-plugin input. Validate types, escape before inserting into DOM (`textContent`, never `innerHTML`), and enforce workspace path boundaries on the server.
- **No loops:** never call `apps.open`, `apps.embed`, `handle.update`, or `location.reload()` unconditionally inside `apps.onOpen` or `onContext`.
- **Unit testing (`bun test`):** test both initial boot (`context.params`) and live zero-refresh handoffs (`apps.onOpen`) plus embedded mode (`context.embedded: true`, `db: undefined`) against a small stub in `test/` (never in `files[]`):

```ts
// test/handoff.test.ts
import { expect, test } from "bun:test"

test("receiver handles boot params, live onOpen handoffs, and embedded mode", () => {
  const listeners = new Set<(ev: { params: Record<string, unknown> | null; live: boolean }) => void>()
  const opened: string[] = []
  const openbot = {
    context: { plugin: { id: "viewer" }, action: { id: null }, thread: null, embedded: true, params: { file: "/a.pdf" } },
    apps: {
      onOpen(fn: (ev: { params: Record<string, unknown> | null; live: boolean }) => void) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  }
  if (typeof openbot.context.params?.file === "string") opened.push(openbot.context.params.file)
  openbot.apps.onOpen((ev) => {
    if (typeof ev.params?.file === "string") opened.push(ev.params.file)
  })
  for (const fn of listeners) fn({ params: { file: "/b.pdf" }, live: true })
  expect(opened).toEqual(["/a.pdf", "/b.pdf"])
})
```

- **Live simulator (`ob-plugin dev`):** `ob-plugin dev DIR` simulates `apps.list`, `apps.open`, and `apps.embed` / `apps.render` (passing `?obembed=1&obtheme=...&obparams=...` to your own routes) so you can verify your UI in both standalone and embedded layouts before installing. Cross-plugin window or split-pane reuse (`already_open`) and the host "Open with…" chooser run in the live dashboard — note that clearly in your final summary when asking the user to verify cross-plugin handoffs.
- **Intents and the simulator:** strict intents (`apps.request`, `apps.handle`, `apps.listIntents`) need a live peer in the installed dashboard. Use a Classic split view of the same account or show both windows together in Desktop Mode. The simulator hosts one app and has no peers by design: it does not advertise `apps.request`, `apps.handle`, `apps.listIntents` or `apps.intents.v2` (`openbot.supports(...)` is `false`). `apps.handle` registers a local callback synchronously and returns an unsubscribe function. Only `apps.request` and `apps.listIntents` answer `apps_unavailable` — "The local simulator has no peer app; open a second app in a split view in the installed dashboard". Verify intents there, not in `ob-plugin dev`.
- **"Open with…" from a file:** `openbot.apps.open({ extension: ".csv", params: { filepath: "filepath:/home/agent/workspace/data.csv" } })` opens the host chooser and **the user picks** the app; it needs no peer and no listing. It answers `apps_unavailable` when no enabled app declares the extension. A page cannot choose for the user, and cannot change which app is the default (`POST /api/plugins/overrides` and `GET /api/plugins/conflicts` are the user's and the agent's, never a page's).
- **Listing the compatible file handlers from a page server:** `GET /api/plugins/file-handlers[?ext=csv]` on the control plane, with the page token (`x-open-bot-page-token: $OPEN_BOT_PAGE_TOKEN`, base `$OPEN_BOT_CONTROL_URL`, like `/api/plugins/db/query`). `ext` matches with or without the dot, in any case. It answers `{ "handlers": [{ "pluginId": "sheets", "id": "sheets:edit", "label": "Tableur", "command": "edit", "mode": "open", "extensions": [".csv", ".tsv"] }] }` — only the `dashboard.fileHandlers` the manifests of that user's **enabled** installs declare (`label` is the command's title, `mode` is `open` or `send`); an unknown extension answers `{ "handlers": [] }`; a session cookie or the agent token answers 401 and it is read-only (405 otherwise). Use it to show or filter choices; to actually hand the file over, call `apps.open({ extension, params })` from the page.
