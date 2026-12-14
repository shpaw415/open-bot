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
- `dashboard.actions[]` — a **Notes** button in the chat. It opens the same
  bundle on `/notes` in the split screen beside the conversation
  (`tab: "stock"`, `path: "/notes"`), asks for `context: ["thread"]` — the
  button waits until a conversation is open, and the pane follows it — and
  for 40 % of the window. `app.ts` reads `window.openbot.context` (the
  conversation's id and title) and re-renders on `openbot.onContext`.
- `dashboard.database` — the plugin's synced SQLite: one `notes` table keyed
  by `id` with an index on `thread_id`. The page reads and writes it through
  `window.openbot.db` (`all`, `run`, `onChange`) — reads come from the
  browser's copy, a write goes to the server and resolves once that copy
  holds it. The page server reads the same data through the control plane
  (`db()` in `server.ts` → `POST $OPEN_BOT_CONTROL_URL/api/plugins/db/query`
  with the page token) on `GET /api/notes`, taking the conversation from the
  `x-open-bot-thread` header the dashboard puts on a frame's requests.

## Try a CSV in the installed app

Save `inventory.csv` in your desktop workspace:

```csv
name,qty
Gear,12
"Bolt, small",7
```

Choose **Preview CSV** in Stock, or use **Open with / Send to** in a chat file preview and choose Stock Dashboard. Select a row to fill the form; only **Add** changes stock. Both routes accept UTF-8 CSVs with a `name,qty` header, one item per line, nonnegative integer quantities, up to 500 rows and 1 MiB. Use **Share inventory** or drag that button to offer a fresh CSV to another installed CSV handler. The dashboard asks before sending the copy.

## Try it

```sh
ob-plugin validate examples/stock-dashboard
ob-plugin install --path examples/stock-dashboard
```

Then open Apps → Stock Dashboard. Add/remove items in the Stock tab and watch
the Summary tab update on its poll. The server starts on that first visit and
stops again after five idle minutes.

Open a conversation: a **Notes** button sits under the chat's title bar. It
opens the notes page beside the conversation — add a note, switch threads in
the chat (the page follows), open the same thread in another tab (the note is
already there: every copy holds the server's rows). The notes live in the
plugin's database until the plugin is uninstalled.
