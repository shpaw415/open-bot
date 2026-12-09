# Stock Dashboard (example plugin)

Reference implementation of a **plugin dashboard page**: the dashboard's Apps
view (`/apps`) lists this plugin's tabs and the user interacts with live data.
It models the rules the `plugin` skill holds a page server to — the page token
on every route beyond `/healthz`, no `hostname` in `Bun.serve`, the UI as real
files, and state that may be lost on restart.

- `dashboard.pages.entry` → `server/server.ts`, a Bun HTTP server written in
  TypeScript (Bun runs `.ts` natively — no build step) that the control
  plane starts on the desktop (env `OPEN_BOT_PAGE_PORT`, `OPEN_BOT_PAGE_TOKEN`,
  `OPEN_BOT_PLUGIN_ID`; config via `~/.config/open-bot/plugin-<id>.json`).
- `dashboard.pages.ui` → `server/index.html` — the UI is real files
  (`index.html` + `app.ts` + `styles.css`, all declared in `files[]`).
  Frozen installs get a control-plane-built standalone bundle via
  `OPEN_BOT_PAGE_UI`; local installs import the HTML live (`bun --hot`).
- `stock` tab (`kind: "app"`) — the server's own UI, proxied same-origin under
  `/api/pages/stock-dashboard/`; uses fetch + Server-Sent Events.
- `summary` tab (`kind: "page"` + `dataUrl` + `pollSeconds`) — declarative
  cards fed by `GET /api/summary` JSON, no plugin HTML involved.

## Try it

```sh
ob-plugin validate examples/stock-dashboard
ob-plugin install --path examples/stock-dashboard
```

Then open Apps → Stock Dashboard. Add/remove items in the Stock tab and watch
the Summary tab update on its poll. The server starts on that first visit and
stops again after five idle minutes.
