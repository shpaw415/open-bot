# Payload size budget and lazy vendor payloads

Read this when a `files[]` file approaches the security-review window, or the page needs a vendor renderer (KaTeX-class math, diagramming, charting) with its fonts. `ob-plugin validate ~/plugins-create/<slug>` prints the budget before any build — read it **before** inlining a vendor bundle, never after.

## The budget (payloads past the window publish as `unreviewed`; manifest & UI caps fail closed)

| what | window | past it |
| --- | --- | --- |
| one `files[]` source | 250,000 chars | published as `unreviewed` (users warned & install at their own risk) |
| all `files[]` sources together | 500,000 chars | published as `unreviewed` (users warned & install at their own risk) |
| `open-bot.plugin.json` | 250,000 chars | publish rejected |
| the built dashboard bundle (`dashboard.pages.ui` → one HTML file) | 33,554,432 bytes (32 MB) | install fails (`ui_build_size`) |
| declared text `files[]` at extraction | 32 MiB/file, 128 MiB total | install fails (`artifact_size`) |
| Marketplace R2 archive vs direct GitHub Release asset | `<= 64 MiB` in R2; `> 64 MiB` up to **1 GiB** on public GitHub Release | `> 64 MiB` auto-uploads `<id>-<version>.tar.gz` (`--attach-asset`), publishes as `unreviewed` with SHA-256 + `CONFIG.md` pinning and HTTP Range resume; `> 1 GiB` rejected |
| local review snapshot (`council` / `install --path`) | 1 GiB total, 4,096 files | snapshot rejected |

- A char is what the review counts: UTF-16 code units of the decoded text. `ob-plugin validate` measures the same way and prints each file, the total, and the headroom; 80% of a window is a warning (`valid with warnings`, exit 0), and a payload past the 250,000/500,000-char review window also warns (`valid with warnings`, exit 0 — publish lists the version as `unreviewed`, where users see a risk warning and install manually from the dashboard at their own risk), while `open-bot.plugin.json` past 250,000 chars or a UI bundle past 32 MB is a `rejected for publish: <reason>` line (exit 1). `unverified: <reason>` (exit 1) means the control-plane manifest check reached no verdict — nothing local is proven wrong, but the manifest was not validated: the reason says whether the control plane did not answer (retry when it is reachable) or refused the check, naming what it said (fix that cause, then retry). CONFIG.md is reviewed separately as the config guide and is not counted.
- To earn a full `pass` review (and allow autonomous CLI/auto-update/Team Pack installs), keep non-vendored payloads inside the windows — split large modules or declare unmodified published npm files as `vendored` (below). Oversized plugins that cannot fit still publish as `unreviewed` after manifest, setup, cron, agentsMd, CONFIG.md, and streaming static security checks pass.

## The shape: a second `files[]` payload, loaded at runtime

Whatever the page does not need on first paint stays out of the bundle. The installer places every declared `files[]` payload next to the tools; the page server serves the sibling from a route, and the page imports it lazily. This is supported end to end today — the dashboard proxy passes JavaScript through untouched with its content type, and the sandboxed app frame can import it — and the example below is exercised by `packages/plugin-kit/src/lazy-payload.test.ts` (the installer's exact build command, then the server in both install layouts).

The rules that make it work:

1. **Declare the vendor file in `files[]`** with `exec: false`. `name` is the installed file name (starts with a lowercase letter or digit; then lowercase letters, digits, dot, hyphen, underscore; at most 64 chars — `FILE_NAME_PATTERN`); `source` is the repo path, a regular file (a symlink is refused; keep `source` ≤99 chars so the review tar parser matches it cleanly, max 128 files total). Keep it beside the server source so the checkout layout below holds.
2. **Never import it with a literal specifier.** `import("./vendor-renderer.js")` is resolved and inlined by the installer's bundler — the problem being avoided. Build the URL at runtime and import that: the bundler leaves a computed import alone, and `document.baseURI` already carries the dashboard's `/api/pages/_frame/<token>/` (or `/api/pages/<id>/`) prefix through the injected `<base>`.
3. **Serve it from an authenticated route** (`definePluginServer({ routes: { "GET /vendor-renderer.js": ... } })` enforces `"owner"` auth before routing; legacy raw `Bun.serve` servers must serve it from `fetch()` after `authorized()` because Bun's static `routes` map skips `fetch()`), with an explicit `content-type: text/javascript; charset=utf-8` — module scripts refuse any other MIME type.
4. **Locate the sibling for both install modes.** Frozen installs flatten `files[]` into `/usr/local/bin/ob-plugin-<id>-<name>`; local installs, `ob-preview`, and `bun test` run the checkout layout. Probe the frozen path, fall back to the checkout path.
5. **Text payloads only.** The installer reads `files[]` as UTF-8 text, so a `.woff2` font cannot be one: ship fonts as base64 `data:` URLs inside a CSS payload served the same way, and add that stylesheet lazily (`<link rel="stylesheet">` created after the first paint). A single payload still has to fit the per-file window, and all of them the total.

## The third way: a published npm file, declared `vendored`

Registry proof alone no longer grants an exemption. `ob-plugin vendored find TEXT` / `ob-plugin vendored list [--status approved|pending|blocked]` search existing shared approvals; `ob-plugin vendored request NAME@VERSION [--path FILE]` requests the shared review of one published file (`--path` is auto-inferred from `open-bot.plugin.json` when unique). Nonempty UTF-8 text only, up to 16,000,000 bytes; both review passes read every overlapping chunk. `ob-plugin vendored info NAME@VERSION` reports the digest, status and reason. A pending entry delays publication, a blocked entry prevents it, and approval is reused for that exact path and digest only. A new request requires a marketplace account key (default 10 distinct new versions per UTC month).

Once approved in the shared vendored review AND proven against the npm registry, a vendor renderer that is one published file — KaTeX's `dist/katex.mjs`, a diagram library, a font stylesheet — is none of your code, and the npm registry can say so. Declare the entry `vendored: {name, version, path}` and the file leaves both windows once its bytes are proven equal to the published file's:

```json
{
  "name": "katex.mjs",
  "source": "vendor/katex.mjs",
  "exec": false,
  "vendored": { "name": "katex", "version": "0.19.1", "path": "dist/katex.mjs" }
}
```

- `name` is the npm package (lowercase, optionally scoped), `version` one exact version — never a range or a tag — and `path` the file inside the package.
- **The version must be at least 14 days old.** A package published yesterday can be your own upload, arranged so that its bytes are "a published package's". The review reads the version's publication date from the npm registry; a younger one is not exempt, and the answer names its age and the minimum.
- **Only a plain payload asset may be declared.** The entry must have `exec: false` — an omitted flag is executable. The page server (the `files[]` entry whose name `dashboard.pages.entry` names), the dashboard UI entry (`dashboard.pages.ui`'s source) and `CONFIG.md` are reviewed whatever their bytes say; and each `source` is declared once in `files[]`. The validator refuses the rest.
- **The bytes must be exactly the published file.** Copy it out of the package (`npm pack katex@0.19.1`, or `node_modules/`) and never touch it: not a byte stripped, not a header moved, not a minifier run over it. One changed byte and the declaration is false.
- What it buys: the file leaves both windows and the security review does not read it — the reviewer is told what it is (the file, the npm package, version, path, digest and publication date) and judges how your page loads and uses it. Provenance says the bytes are a published version's; it says nothing about whether that code is harmless, so the wrapper you write around it is reviewed as always. It is installed and runs on the desktop like any other payload.
- Nothing you wrote can be declared `vendored`: a file the registry does not vouch for is an ordinary payload under the ordinary windows.

**What `ob-plugin validate` reports** — it sends each declared file's sha256 with the manifest check and the control plane proves it against the registry:

| the answer | the budget row | the outcome |
| --- | --- | --- |
| `verified` | `not counted (vendored katex@0.19.1 dist/katex.mjs, sha256 5f0c3749f8b28ce…)` | nothing — the file is out of both windows |
| `mismatch` | an ordinary payload's row, plus the two digests | `rejected for publish`: the bytes differ from the published file — remove `vendored` or restore the published file |
| `unavailable` | an ordinary payload's row | `valid with warnings`: the registry's reason (too young, not listed, past a cap…) — the publish counts this file, and if it pushes payloads past the review window the version publishes as `unreviewed` (with that reason noted) |
| no `vendored` in the answer | an ordinary payload's row | `valid with warnings`: this control plane is older than the CLI — update it, then validate again |

A verdict is honoured only from an answer whose manifest check passed. When the shared vendored review gate is active, `validate` also reports `approval` status (`approved`, `pending`, `unreviewed`, `blocked`, `mismatch`, `unknown`, or `error`; `blocked`/`mismatch` or `permanent: true` errors fail validation until resolved via `ob-plugin vendored request` or removing `vendored`). A `sha256sum` failure and a malformed declaration are errors that name the entry. `doctor` proves nothing: there a declared file always counts. `--json` carries the answers in `budget.vendored[]`.

**What the publish does**: the marketplace proves each declared file again, on the release tarball, once per package version (and when the shared vendored review gate is active, requires an `approved` shared review for that exact path and digest — unapproved, pending, blocked, or unvouched vendored declarations fail publish until approved or removed). Three registry outcomes can happen, and the review's record says which:

- **Verified** — the file leaves the review windows and the prompt. The listing keeps a note for it (`Vendored file not read: verified against the npm registry`) with the package, version, path, publication date and digest, so a reader sees what the model was not shown.
- **Not vouched for** — a version too young, a version or path the registry does not list, a tarball past its cap: the file is an **ordinary payload**. If it fits the windows the publish goes on, the file is read and reviewed like any other, and the listing keeps a note saying why it was not exempt (`Vendored file not exempt: reviewed as an ordinary payload`). If it exceeds the payload windows (and passes manifest, setup, CONFIG.md, and streaming static checks), the version publishes as `unreviewed` with a note naming the file and why it was not exempt.
- **A changed byte** — the review fails with both digests: the declaration claims unmodified bytes. Restore the published file or remove the declaration, then publish again.

A registry that cannot be reached is retried by the queue, like a model failure. A vendored file that fits under the per-file window anyway needs none of this: ship it as an ordinary payload.

## Serving the lazy payload with `@open-bot/plugin-server` (recommended `1.1.0`)

In an `@open-bot/plugin-server` plugin (`server.md`), import `existsSync` from `"node:fs"` and `join` from `"node:path"`, and add one owner-authenticated route that locates the sibling in frozen or checkout layout:

```ts
"GET /vendor-renderer.js": (ctx) => {
  const pluginId = ctx.pluginId ?? "dev"
  const frozen = join(import.meta.dir, `ob-plugin-${pluginId}-vendor-renderer.js`)
  const path = existsSync(frozen) ? frozen : join(import.meta.dir, "vendor-renderer.js")
  return new Response(Bun.file(path), {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}
```

## Tested example (legacy `1.0.0` raw `Bun.serve` layout)

`index.html` and `styles.css` are the scaffold's, unchanged. `vendor-renderer.js` stands in for the third-party file, vendored verbatim.

#### open-bot.plugin.json

```json
{
  "$schema": "/home/agent/.config/opencode/skills/plugin/open-bot.plugin.schema.json",
  "id": "lazy-demo",
  "name": "Lazy demo",
  "version": "0.1.0",
  "description": "Example: the page imports a vendor renderer from a second files[] payload.",
  "author": "OWNER",
  "repo": "OWNER/lazy-demo",
  "category": "utilities",
  "tags": [],
  "files": [
    { "name": "server.ts", "source": "server/server.ts", "exec": true },
    { "name": "index.html", "source": "server/index.html", "exec": false },
    { "name": "app.ts", "source": "server/app.ts", "exec": false },
    { "name": "styles.css", "source": "server/styles.css", "exec": false },
    { "name": "vendor-renderer.js", "source": "server/vendor-renderer.js", "exec": false }
  ],
  "dashboard": { "pages": { "entry": "server.ts", "ui": "server/index.html" } }
}
```

#### server/vendor-renderer.js

```js
export function render(source) {
  return "rendered:" + source
}
```

#### server/app.ts

```ts
const status = document.getElementById("status") as HTMLElement | null
// Computed at runtime on purpose: a literal import("./vendor-renderer.js")
// is resolved and inlined by the installer's bundler.
const vendorUrl = new URL("vendor-renderer.js", document.baseURI).href
const vendor = await import(vendorUrl)
if (status) status.textContent = vendor.render("hello")
```

#### server/server.ts

```ts
import { existsSync } from "node:fs"

const port = Number(process.env.OPEN_BOT_PAGE_PORT ?? 4740)
const expectedToken = process.env.OPEN_BOT_PAGE_TOKEN ?? ""
const authorized = (req: Request) =>
  expectedToken !== "" && expectedToken !== "dev-preview" &&
  req.headers.get("x-open-bot-page-token") === expectedToken

// A declared files[] payload sits next to this server in both install modes:
// frozen installs flatten files[] into /usr/local/bin/ob-plugin-<id>-<name>;
// local checkouts and previews keep the repo layout (server/ beside this file).
const pluginId = process.env.OPEN_BOT_PLUGIN_ID ?? "dev"
const frozen = new URL(`./ob-plugin-${pluginId}-vendor-renderer.js`, import.meta.url)
const checkout = new URL("./vendor-renderer.js", import.meta.url)
const vendorFile = existsSync(frozen) ? frozen : checkout

// The HTML import only works as a static routes value — branch on the mode
// before Bun.serve. Frozen installs get OPEN_BOT_PAGE_UI; local checkouts
// and previews import the file live (bun --hot reloads edits).
const withCors = (res: Response, req?: Request) => {
  const headers = new Headers(res.headers)
  headers.set("access-control-allow-origin", "*")
  if (req?.method === "OPTIONS") {
    headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
    headers.set("access-control-allow-headers", "content-type")
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
const routes = process.env.OPEN_BOT_PAGE_UI
  ? {
      "/": {
        GET: (req: Request) =>
          withCors(
            new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI as string), {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
            req,
          ),
      },
    }
  : { "/": await import("./index.html").then((m) => m.default) }

function handleRequest(req: Request): Response {
  const url = new URL(req.url)
  if (url.pathname === "/healthz") return new Response("ok")
  if (!authorized(req)) return new Response("unauthorized", { status: 401 })
  // Served from fetch() on purpose: a routes entry would run before the
  // token check. The explicit type is what lets a module script load it.
  if (url.pathname === "/vendor-renderer.js") {
    return new Response(Bun.file(vendorFile), {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-cache",
      },
    })
  }
  if (url.pathname === "/api/ping") return Response.json({ pong: Date.now() })
  return new Response("not found", { status: 404 })
}

Bun.serve({
  port,
  development: false,
  routes,
  fetch(req) {
    if (req.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), req)
    try {
      return withCors(handleRequest(req), req)
    } catch {
      return withCors(new Response("internal error", { status: 500 }), req)
    }
  },
})
```
