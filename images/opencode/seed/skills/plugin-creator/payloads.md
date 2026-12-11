# Payload size budget and lazy vendor payloads

Read this when a `files[]` file approaches the security-review window, or the page needs a vendor renderer (KaTeX-class math, diagramming, charting) with its fonts. `ob-plugin validate ~/plugins-create/<slug>` prints the budget before any build — read it **before** inlining a vendor bundle, never after.

## The budget (the marketplace review fails the publish closed past it)

| what | window | past it |
| --- | --- | --- |
| one `files[]` source | 1,000,000 chars | publish rejected (the review fails the publish closed) |
| all `files[]` sources together | 2,000,000 chars | publish rejected |
| `open-bot.plugin.json` | 150,000 chars | publish rejected |
| the built dashboard bundle (`dashboard.pages.ui` → one HTML file) | 8,388,608 bytes (8 MB) | install fails (`ui_build_size`) |

- A char is what the review counts: UTF-16 code units of the decoded text. `ob-plugin validate` measures the same way and prints each file, the total, and the headroom; 80% of a window is a warning (`valid with warnings`, exit 0), past it a `rejected for publish: <reason>` line (exit 1). `unverified: <reason>` (exit 1) means only the control-plane manifest check failed — nothing local is wrong, but the manifest was not validated: retry once the control plane answers. CONFIG.md is reviewed separately as the config guide and is not counted.
- The windows are review policy, not a tuning knob: a 2–3 MB file you wrote or changed cannot ship as one file at all — split it, or file the need with `ob-improve` instead of working around the review. One file is the exception: an unmodified file of a published npm package, declared `vendored` (the third way below).

## The shape: a second `files[]` payload, loaded at runtime

Whatever the page does not need on first paint stays out of the bundle. The installer places every declared `files[]` payload next to the tools; the page server serves the sibling from a route, and the page imports it lazily. This is supported end to end today — the dashboard proxy passes JavaScript through untouched with its content type, and the sandboxed app frame can import it — and the example below is exercised by `packages/plugin-kit/src/lazy-payload.test.ts` (the installer's exact build command, then the server in both install layouts).

The rules that make it work:

1. **Declare the vendor file in `files[]`** with `exec: false`. `name` is the installed file name (starts with a lowercase letter or digit; then lowercase letters, digits, dot, hyphen, underscore; at most 64 chars — `FILE_NAME_PATTERN`); `source` is the repo path, a regular file (a symlink is refused). Keep it beside the server source so the checkout layout below holds.
2. **Never import it with a literal specifier.** `import("./vendor-renderer.js")` is resolved and inlined by the installer's bundler — the problem being avoided. Build the URL at runtime and import that: the bundler leaves a computed import alone, and `document.baseURI` already carries the dashboard's `/api/pages/_frame/<token>/` (or `/api/pages/<id>/`) prefix through the injected `<base>`.
3. **Serve it from `fetch()` after `authorized()`**, with an explicit `content-type: text/javascript; charset=utf-8` — module scripts refuse any other MIME type. An entry in Bun's `routes` map runs before `fetch()`, so it would skip the token check.
4. **Locate the sibling for both install modes.** Frozen installs flatten `files[]` into `/usr/local/bin/ob-plugin-<id>-<name>`; local installs, `ob-preview`, and `bun test` run the checkout layout. Probe the frozen path, fall back to the checkout path.
5. **Text payloads only.** The installer reads `files[]` as UTF-8 text, so a `.woff2` font cannot be one: ship fonts as base64 `data:` URLs inside a CSS payload served the same way, and add that stylesheet lazily (`<link rel="stylesheet">` created after the first paint). A single payload still has to fit the per-file window, and all of them the total.

## The third way: a published npm file, declared `vendored`

A vendor renderer that is one published file — KaTeX's `dist/katex.mjs`, a diagram library, a font stylesheet — is none of your code, and the npm registry can say so. Declare the entry `vendored: {name, version, path}` and the file is exempt from both windows once its bytes are proven equal to the published file's:

```json
{
  "name": "katex.mjs",
  "source": "vendor/katex.mjs",
  "exec": false,
  "vendored": { "name": "katex", "version": "0.19.1", "path": "dist/katex.mjs" }
}
```

- `name` is the npm package (lowercase, optionally scoped), `version` one exact version — never a range or a tag — and `path` the file inside the package.
- **The bytes must be exactly the published file.** Copy it out of the package (`npm pack katex@0.19.1`, or `node_modules/`) and never touch it: not a byte stripped, not a header moved, not a minifier run over it. One changed byte and the declaration is false.
- What it buys: the file leaves both windows and the security review does not read it — the reviewer is told what it is and judges how your page loads and uses it. It is installed and runs on the desktop like any other payload, so the wrapper you write around it is reviewed as always.
- A file the registry cannot vouch for is an ordinary payload under the ordinary windows. Nothing you wrote can be declared `vendored`.

**What `ob-plugin validate` reports** — it sends each declared file's sha256 with the manifest check and the control plane proves it against the registry:

| the answer | the budget row | the outcome |
| --- | --- | --- |
| `verified` | `not counted (vendored katex@0.19.1 dist/katex.mjs, sha256 5f0c3749f8b28ce…)` | nothing — the file is out of both windows |
| `mismatch` | an ordinary payload's row, plus the two digests | `rejected for publish`: the bytes differ from the published file — remove `vendored` or restore the published file |
| `unavailable` | an ordinary payload's row | `valid with warnings`: the registry's reason — the publish counts this file |
| no `vendored` in the answer | an ordinary payload's row | `valid with warnings`: this control plane is older than the CLI — update it, then validate again |

`doctor` proves nothing: there a declared file always counts. `--json` carries the answers in `budget.vendored[]`.

**What the publish does**: the marketplace proves each declared file again, on the release tarball. A `verified` file leaves the review windows and the prompt, is named there by its identity, and is kept with the review's findings as a low note (`Vendored file verified against the npm registry — bytes not reviewed`) so the listing shows what was not read. A changed byte, a version the registry does not list, or a path the package lacks fails the review closed with a message naming the file — fix the declaration and publish again. A registry outage is retried by the queue, like a model failure.

## Tested example

`index.html` and `styles.css` are the scaffold's, unchanged. `vendor-renderer.js` stands in for the third-party file, vendored verbatim.

#### open-bot.plugin.json

```json
{
  "$schema": "/home/agent/.config/opencode/skills/plugin/open-bot.plugin.schema.json",
  "id": "lazy-demo",
  "name": "Lazy demo",
  "version": "0.1.0",
  "description": "Example: the page imports a vendor renderer from a second files[] payload.",
  "author": "open-bot agent",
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
  expectedToken === "" ||
  expectedToken === "dev-preview" ||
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
const routes = process.env.OPEN_BOT_PAGE_UI
  ? {
      "/": () =>
        new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI as string), {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    }
  : { "/": await import("./index.html").then((m) => m.default) }

Bun.serve({
  port,
  routes,
  fetch(req) {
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
  },
})
```
