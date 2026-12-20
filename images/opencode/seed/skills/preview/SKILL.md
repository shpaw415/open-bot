---
name: preview
description: Serve a quick one-off page or mock from this desktop and embed it in the thread (not for OpenBot plugins — use plugin-creator for those). Hot-reloads between edits.
---

# Preview

Show a page in the thread. Do not paste the HTML as the only deliverable. Do not use the desktop browser as the deliverable for a page you are building (use it only for framed E2E testing below).

SESSION is the screen id in this thread's system instructions.

Put the files under `/home/agent/workspace`. Use relative URLs (`style.css`, `./app.js`), not root-absolute `/style.css`. Plugin dashboard pages can also preview straight from their checkout: `--entry ~/plugins-create/<slug>/server/server.ts` runs the plugin's own `server.ts` unchanged. The preview port arrives as `OPEN_BOT_PAGE_PORT`; the relay injects fresh page and owner tokens. See the `plugin` skill for the full page dev loop.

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
| `--proxy URL` | Pass every request to the dev server (any method, streamed bodies, WebSockets; HMR works). Only `http://127.0.0.1:PORT` or `http://localhost:PORT` — no path, no other host, no https, and not a preview port (4700-4719); anything else is refused (exit 2). The preview keeps its own port, so the embed needs nothing more. |
| `--spa` | An extensionless path the dev server does not know (404) answers with `index.html` of DIR, for a client-side router. Also works on a plain static folder. |

- A path the dev server answers 404 for falls back to the file of the same name in DIR; otherwise the dev server's own 404 stands. The folder never shadows a route the dev server answers.
- DIR is still required (it holds the fallback files and is watched for the reload socket); `--proxy` does not combine with `--entry`.
- The dev server is **not** the preview's process: `ob-preview down` stops the preview only, and `ob-process stop` stops the dev server. Start the dev server first, or the preview answers `502` (`proxy_upstream_unreachable`, the preview's own answer — not the control plane's `preview_upstream_unreachable`) until it listens; `up` says so on stderr.
- `ob-preview status` prints `proxy=<url> upstream=<status>` beside the preview's own `http=`; `restart` replays `--proxy` and `--spa`, and a second `up` with a different target replaces the preview.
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
