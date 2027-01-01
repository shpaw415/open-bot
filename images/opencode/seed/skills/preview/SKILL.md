---
name: preview
description: Serve a quick one-off page or mock from this desktop and embed it in the thread (not for OpenBot plugins — use plugin-creator for those). Hot-reloads between edits.
---

If offline Blood is advertised, iterate on self-contained HTML with ob-blood as described in the desktop skill. Always perform the Chrome frame checks below for delivery.

# Preview

For a persistent website or API that stays available while the desktop sleeps, open [worker](../worker/SKILL.md).

Show a page in the thread. Do not paste the HTML as the only deliverable. Do not use the desktop browser as the deliverable for a page you are building (use it only for framed E2E testing below).

SESSION is the screen id in this thread's system instructions.

Put the files under `/home/agent/workspace`. Use relative URLs (`style.css`, `./app.js`), not root-absolute `/style.css`. For plugins, follow [the reviewed simulator and capture workflow](../plugin-creator/testing.md). A raw React server entry lacks the build and dashboard bridge. Keep `ob-preview` for standalone pages.

Write browser logic in strict TypeScript or TSX. For a static preview, keep the source and rebuild the JavaScript after edits, for example `bun build ./src/app.ts --target browser --outfile ./site/app.js`. Serve `site/` and reference `./app.js` from the HTML.

## Site or design

One command starts the dev server. It watches the directory and reloads the page when files change. If it is already serving that directory, it stays up. Do not start it again on every edit.

```sh
ob-preview up --session SESSION /home/agent/workspace/site
```

Edit the files. The embedded page hot-reloads. Run `ob-preview status --session SESSION` if you are unsure it is still up.

## Your own Bun server

Use this when the page is an app, not a static directory. Read `PORT` and `HOST`. Bind `0.0.0.0`, not `127.0.0.1`. Export the server so `bun --hot` can reload it.

```ts
const port = Number(process.env.PORT)
export default {
  port,
  hostname: process.env.HOST || "0.0.0.0",
  fetch() {
    return new Response("<h1>Hi</h1>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  },
}
```

```sh
ob-preview up --session SESSION --entry /home/agent/workspace/app/server.ts
```

`bun --hot` reloads that file between edits. Keep asset URLs relative. If the preview keeps serving old code after a rebuild (generated imports can outlive the hot reload), run `ob-preview restart --session SESSION` — plain `up` on a live preview is a no-op. Static previews resolve Cloudflare-Pages-style clean routes (`/menu` serves `menu.html`), and preview servers appear in `ob-process list` like any managed process.

## A dev server that is already running (frame-master, Next, Vite, any backend)

The static server answers GET and HEAD only. For an app with its own dev server, run that server as a separate job and have the preview proxy to it:

```sh
ob-process start --name dev -- bun run dev          # listens on 127.0.0.1:3000
ob-preview up --session SESSION /home/agent/workspace/app --proxy http://127.0.0.1:3000 --spa
```

| Flag | Meaning |
| --- | --- |
| `--proxy URL` | Forward HTTP requests, streamed bodies and WebSocket upgrades to a local dev server. Use only `http://127.0.0.1:PORT` or `http://localhost:PORT`. Paths, HTTPS, other hosts and preview ports 4700–4719 are refused (exit 2). |
| `--spa` | Serve the app shell for extensionless misses. With a proxy the shell is `DIR/public/index.html`. A static preview uses `DIR/index.html`. |

- Use a trusted dev server. Everything it serves is visible in the preview. On a GET or HEAD 404, the proxy looks only in `DIR/public/` for a fallback. For example, `DIR/public/logo.svg` answers `/logo.svg`. Leave that directory absent to keep upstream 404s. Keep source and secrets outside it. Hidden paths and links escaping the public tree are refused. A plain static preview serves DIR itself, so point it at a dedicated public folder.
- DIR is required and watched for reloads. The local reload script runs on static HTML, including the fallback shell. Proxied HTML relies on the dev server's own hot reload. The desktop proxy negotiates WebSocket subprotocols, but the chat relay drops the offers. HMR that requires a protocol such as `vite-hmr` can fail in the embed. Reload the preview manually after edits in that case.
- Run the backend as a separate job. `ob-preview down` stops the preview only. Use `ob-process stop` for the backend. The preview can start before the backend listens and returns its own `502` (`proxy_upstream_unreachable`) until then. After desktop sleep, start the dev job again if needed.
- `ob-preview status` prints `proxy=<url> upstream=<status>` beside the preview's own `http=`. Both `restart` and a wake of the same DIR restore `--proxy` and `--spa`. To clear a dead registration, run `ob-preview down --session SESSION` before starting another preview. An explicit new target replaces the old one. Use `--proxy` with DIR only, never with `--entry`.
- Bind the dev server so `127.0.0.1` (or `localhost`) reaches it, and keep its asset URLs relative or root-absolute to the preview, never `http://localhost:3000/...`.

## How the chat embed proxies your server

The embed is a control-plane iframe that forwards every request to your port
(4700-4719). The proxy is verbatim: same method, path, query string, headers
(minus cookies/auth) and body, response streamed back untouched — no caching,
no rate limit, no MIME rewriting, and WebSockets upgrade through. What is
different from the direct `127.0.0.1:<port>` URL:

- The frame is an opaque origin (`sandbox="allow-scripts allow-forms allow-popups allow-modals"`, no `allow-same-origin`): the proxy injects an in-memory fallback shim for `localStorage`/`sessionStorage`/`document.cookie` and defaults same-host `fetch`/`XHR`/`EventSource` + local module/stylesheet `crossorigin` loads to include credentials (so edge SSO works), and rewrites root-absolute `Location: /...` redirects into the frame prefix. Still keep browser storage guarded for portability; `window.openbot` does not exist in chat previews, and root-absolute JS `fetch("/api/...")` escapes `/api/preview/frame/<token>/`. The capability token in the path expires after ~10 idle minutes — a stale embed reloads.
- Every asset request is one control-plane → desktop round trip over the
  tunnel. Per-frame `img.src` churn or per-keystroke fetches amplify badly;
  batch or swap sources in-page instead.
- Cache-busting query imports (`import('./mod?cb=…')`) reach your server
  verbatim — if they fail in the embed, suspect your server's module
  resolution (or the opaque origin), not the proxy.

## Framed end-to-end testing (before shipping)

Testing only `http://127.0.0.1:<port>` hides every framing bug (opaque-origin `SecurityError`, credentialed CORS preflights, root-absolute `fetch("/...")` escapes, unrewritten redirects, WebSocket proxy paths). Run the local framed simulator against your live preview instead:

1. Start your preview with `ob-preview up --session SESSION ...`.
2. Launch the framed simulator as a managed background job and capture the returned job ID (`p-<hex>`):
   ```sh
   ob-process start --name preview-frame -- ob-preview frame --session SESSION
   ob-process log <job-id>
   ```
   The first line is JSON with `url`, `stageUrl` (chromeless full-viewport iframe for screenshots), `diagnosticsUrl`, and `controlUrl`.
3. Drive the real sandboxed iframe in Chrome using `--frame` (`--session SESSION` always comes first; never test only the outer shell or bare loopback):
   ```sh
   ob-chrome --session SESSION navigate "<stageUrl>"
   ob-page --session SESSION read --frame
   ob-page --session SESSION click --frame <id>
   ob-chrome --session SESSION console --frame
   ob-chrome --session SESSION network --frame
   ```
4. Check `curl -sS "<diagnosticsUrl>"`: `summary.ok` must be `true` (`escapedRequests`, `unrewrittenRedirects`, `failedResponses`, `upstreamErrors`, and `loopWarnings` all empty). Optionally test desktop sleep/expiry handling via `curl -sS -X POST -H 'Content-Type: application/json' -d '{"powerMode":"asleep"}' "<controlUrl>"` (`"asleep"` / `"expired"` / `"awake"`) or switch routes (`{"path":"/about"}`).
5. Stop the temporary test harness (`ob-process stop <job-id>`) when done — leave the preview server itself running for the user — and run `ob-preview relay --session SESSION` once to verify the real control-plane tunnel before sending `![short title](open-bot://preview)`.

## "It shows 502" — local health is not the user's answer

Two different questions, two commands:

- `ob-preview status --session SESSION [--json]` is **local** server health:
  the process and its HTTP route here (`http.status` is the probe result,
  `null` when nothing answered).
- `ob-preview relay --session SESSION [--path /route]` is what the user's
  browser gets: it mints a frame through the control plane with your agent
  token (allowed only for your own session), fetches that route once, and
  prints `{ok, local, relay:{status, ms, error?}}`. It is verified when
  both sides answer the same status and the answer is the preview's own —
  an answer of the control plane's is known by its header
  `x-open-bot-frame: error`, whatever its status or body — or when only
  the relay answers 2xx: it then relaunched the preview itself
  (`revived:true`). Exit 0 verified, 1 a definite verdict, 3
  waitable (the control plane did not answer in a way that may heal, or is
  still waking a desktop).

Read the pair:

- local `up` + relay `502 preview_upstream_unreachable` — the control plane
  could not reach the preview server. `hop: upstream_connect` on a port
  that answers nothing is a server that stopped with the desktop's sleep:
  `ob-preview restart --session SESSION`. `hop: endpoint` is the desktop's
  own address — for the five seconds the proxy still remembers a
  registration after the desktop slept, a stopped desktop answers this
  hop too, so reload once before blaming the control plane.
- relay `503 preview_desktop_asleep` — the control plane reports the
  desktop asleep: a mismatch while you are running in it. Rerun once, then
  check the control plane. Nothing the relay sends ever wakes a desktop:
  only a click in the user's preview, or its **Wake** button, does.
- relay `401 preview_expired` — the frame token is gone (control-plane
  restart, or idle past its ten-minute life): mint a new embed.
- relay `404 preview_not_running` — the preview is not registered: `up` it.
- `control_plane_older` — this image is newer than the control plane: the
  user deploys it first, then relays again.

A relay status that differs from the local one is a divergence between the
two paths: report both statuses. The edge/tunnel in front of the control
plane is outside this check. Never report "status says up" as proof the
user can see the page.

A preview whose desktop went to sleep is normal, not a bug: the desktop
idles under an open preview, and almost nothing may wake it — not the open
page's own requests, not a tab in the background. A click inside the
preview wakes it, and so does **Wake** on the preview bar (the page then
says "Desktop asleep"); a user who says the page is dead presses that.

## Reply

End the final message with the embed line the command prints:

```markdown
![short title](open-bot://preview)
```

A subpath is `![pricing](open-bot://preview/pricing)`. Do not print the port. Do not stop the server while the user is still looking. `ob-preview down --session SESSION` only when they are done or you are replacing the directory (it stops that session's own server, children included, and nothing else).
