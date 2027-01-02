# Testing: cheapest first, never ship untested

Run the ladder in order and stop at the first failure. Each rung is an order of magnitude more expensive than the one before — a manifest typo caught by rung 1 must never reach the browser rung. Never tell the user a plugin is ready until every rung for its surfaces passes — especially the live dashboard landing and request-loop check.

## Worker pilot

For a Worker checkout, follow [Worker checks](../worker/checks.md) and stop before the desktop release steps. Use the [Worker directory](../worker/SKILL.md) for contracts, room examples and owner actions.

## The ladder

Keep test writes isolated. For any installed checks that create temporary data, track the exact IDs or paths outside the checkout for [Cleanup](cleanup.md).

1. **Source review first** (`review.md`): Security, Good practices, UI/UX for dashboards, textbox buttons/renderers or `chat.renderers`, and Directive (against `DIRECTIVE.md`). Require `ob-plugin council check DIR` to pass for the ladder below. Only `ob-plugin council test DIR` may run earlier under the Security-approved offline exception in `review.md`. Run those offline diagnostics before batching corrections to a rejected revision, even at a correction pause. Check the remaining review budget before editing. Follow [review continuation](review.md#continue-a-paused-review) only on explicit user direction. Repeat from here after **every** edit.
2. **Typecheck & test in isolation.** From the approved plugin root, follow the `sandbox` skill: `ob-sandbox check`, then:
   - `ob-sandbox run --copy -- tsc --noEmit -p tsconfig.json` (when `tsconfig.json` is present — must pass with zero strict-TS errors).
   - `ob-sandbox run --copy -- bun test` for hermetic zero-port tests including `smoke.test.ts` (`verifyPluginServer(app)` and `createPluginTestHarness(app)` run with zero ports and no `--loopback`).
   - Create temporary test state with `mkdtempSync(join(tmpdir(), "auth-"))`. The sandbox gives each run a private `/tmp/opencode` too. Keep fixtures in the checkout because `ob-plugin doctor` cannot see files left in the desktop’s `/tmp`.
   - `ob-plugin compat-test ~/plugins-create/<slug>` (for `@open-bot/plugin-server` plugins — runs `verifyPluginServer(app)` + `selfTest(t)` inside `ob-sandbox` against the host runtime).
   Use stubs for external services, tools and cron side effects; no real keys or live state. If confinement is unverified, stay source-only and report the block. Only use the ephemeral-port fallback below when testing something that truly requires loopback. Never run hostile code on the desktop.
3. **Static build, manifest, doctor & tour checks:**
   - `ob-plugin test ~/plugins-create/<slug>` — verifies static manifest, UI/server builds, DB schema and declared guided tours (each parsed as the installer parses it) without executing `server.ts` — it never runs `bun test`. A plugin with no `dashboard.pages.ui` or `dashboard.pages.entry` has nothing to build: it answers `{ok: true, mode: "none", skipped}` and exits 0 (appearance plugins still have a visual preview).
   - `ob-plugin validate ~/plugins-create/<slug>` — prints the size budget first (before any build) and ends with one verdict: `valid`, `valid with warnings` (advisory), `rejected for publish: <reason>` (exit 1), or `unverified: <reason>` (exit 1 — control plane did not answer or refused the check; fix and retry). Fix every rejection in one pass.
   - `ob-plugin doctor ~/plugins-create/<slug>` — remote `repo` / `release tag` checks are expected to fail until pushed to GitHub, while every local gate and warning (manifest, budget, UI build, forbidden files, `minApiVersion`, `tsc`, `compat-test`, `*.test.ts`, tours, privacy) must be clean.
   - **Plugin guided tours (`dashboard.tours[]`):** run `ob-tour validate FILE --plugin DIR` (a bare `ob-tour validate FILE` checks a *personal* tour and rejects `page: "app:<tab>"` and `callback`; `--plugin DIR` reads the plugin's id and `kind: "app"` tabs from `DIR/open-bot.plugin.json` and checks the file the way the installer does). `ob-plugin test` runs the same check on every declared tour. Validate plugin tours with `ob-plugin validate` (manifest refs), `ob-plugin doctor` (JSON + non-empty `steps[]`), a `*.test.ts` test asserting `id`, `version >= 1`, bilingual `{en, fr}` `title`/`description`, `page: "app:<tab>"`, and unique step `id` slugs (the key is `id`; there is no `slug` field), plus `ob-plugin install --path` in Rung 5 (which runs the control plane's plugin `parseTour` validator).
   - **Themes and appearance presets** — run the [theme studio check](#test-a-theme-before-installation) before installation, including for manifest-only plugins. For a plugin with both surfaces, also check the app below.
4. **Coordinator UI check — enforced live landing, auth/framing, request-loop, navigation, and responsiveness verification** for dashboard pages (`kind: "app"` and `kind: "page"`). **Do not skip any of the four gates below**; a failure in any gate blocks install/handover until fixed in the checkout and re-reviewed:
   - **Never hand-roll a reverse proxy or open bare `http://127.0.0.1:<port>/`.** Start the full-stack framed simulator with `ob-process start --name review-ui --session SESSION -- ob-plugin dev ~/plugins-create/<slug>` (optional `--port N`; requires council approval; edits invalidate approval and require a fresh review + launch). Wait for the single-line JSON receipt on stdout (or nonzero exit with `{ok:false, error, stderrTail}`), and extract `url`, `stageUrl`, `framePrefix`, `diagnosticsUrl`, `controlUrl`, and `probeUrl` (plus `GET <base>state` for `{ state, routes }`).
     - `ob-plugin dev` compiles the frozen UI (`OPEN_BOT_PAGE_UI`) and server bundle, stages all declared `files[]` using production flat names (`ob-plugin-<id>-<name>`), runs your page server in a disposable `HOME`/`DATA_DIR` with `NODE_ENV=production` and fresh `OPEN_BOT_PAGE_TOKEN`/`OPEN_BOT_PAGE_OWNER_TOKEN`, backs `/api/plugins/db/{query,exec}` and `window.openbot.db` with one shared killable SQLite worker, and mounts the UI inside a real opaque-origin `<iframe sandbox="allow-scripts allow-forms allow-popups">` behind `/api/pages/_frame/<token>/` with production `FRAME_STORAGE_SHIM`, `window.openbot`, `OPTIONS` CORS preflights, header stripping/injection, and WebSocket proxying.
     - Check `warnings` in the startup receipt (e.g., fix any loopback `hostname` bind warning immediately).
   - Load `desktop`; clear prior DevTools buffers (`ob-chrome --session SESSION network --clear` and `console --clear`), then navigate to `stageUrl` (`ob-chrome --session SESSION navigate "<stageUrl>"`). `stageUrl` (`?stage=1`) hides simulator chrome without mutating server state so the sandboxed iframe fills the full viewport while keeping `window.openbot`, SSE `db-changed`, and `/control` live. Use `--frame` on `ob-page` and `ob-chrome` commands to inspect and drive the opaque iframe directly (`ob-page read --frame`, `click --frame ID`, `type --frame ID TEXT`, `ob-chrome eval --frame '...'`, `url --frame`, `reload --frame`, `console --frame`, `network --frame`).
   - **Gate A — Real landing, framing & request-loop check (mandatory):**
     - Confirm `navigation.outcome` is `"ready"`, read the framed UI with `ob-page --session SESSION read --frame` (confirm actual content rendered — not blank, not stuck on "Loading…", "connecting…", "Starting…", or an error banner), and exercise the primary workflow (`ob-page --session SESSION click --frame ID` / `type --frame ID TEXT`).
     - Stay on the landed page for **3–5 seconds** without touching it, then check:
       - `ob-chrome --session SESSION console --frame --level error` (and `console --frame`): must show **zero** uncaught JS errors, zero failed resource loads, and zero HMR/WebSocket reconnect errors (`/_bun/hmr`).
       - `ob-chrome --session SESSION network --frame`: confirm **zero unexpected 401/403/404/5xx responses** and **zero CORS/preflight failures**.
       - `curl -fsS "<diagnosticsUrl>"`: inspect `summary`, `escapedRequests`, `loopWarnings`, `websockets`, `dbCalls`, and `serverLogs`. Confirm `summary.ok === true`, `summary.escapedCount === 0` (zero leading-slash `fetch("/api/...")` escapes), `summary.failedStatusCount === 0`, `summary.loopWarningCount === 0`, and `summary.bridgeReady === true`.
   - **Gate B — In-dashboard navigation, auth-mode & permission check (mandatory):**
     - Switch through every declared app tab and chat-action route via `POST <controlUrl>` (`{"tab":"<id>"}` or `{"path":"<route>","actionId":"<id>","reload":true}`), and click **every** in-dashboard navigation item — sidebar links, tabs, sub-views, detail/back buttons, and mobile menu/drawer toggles — using `ob-page --session SESSION click --frame ID`.
     - After each click, verify with `ob-page --session SESSION read --frame` and `ob-chrome --session SESSION url --frame` that: (1) the click was not refused or `covered`, (2) the visible heading/view/content actually changed, (3) the iframe URL stayed inside `framePrefix` (never escaped to host root or 404'd), and (4) after settling 2–3 s, `ob-chrome --session SESSION console --frame --level error` stays empty and `GET <diagnosticsUrl>` shows zero escaped requests, 4xx/5xx, or loop warnings.
     - **Leave and return.** For each stateful surface, set a distinctive filter or selection and start a sample draft where applicable. Switch to another page and back. Verify the planned view and edits survive without repeated actions. Check a different thread or window for leaked state where applicable.
     - Reload the child frame once (`ob-chrome --session SESSION reload --frame`), settle 2–3 s, and confirm the page still lands cleanly without errors. Repeat the state checks after this fresh mount.
     - **Negative auth & permission checks via `POST <controlUrl>` (`-H "Content-Type: application/json"`):**
       - `{"authMode":"public"}` (page token only, no owner/thread headers, enforces `publicRoutes`): confirm owner-only routes/WebSockets answer `403` and private paths outside `publicRoutes` answer `404` cleanly (no infinite retry loop).
       - `{"authMode":"expired"}` (returns `401` and revokes active WS with `1008`): confirm the UI shows a calm error/retry state instead of a tight 401 retry loop.
       - `{"language":"fr","reload":true}` (and back to `"en"`): confirm dashboard language propagates cleanly via `?lang=`, `x-open-bot-language`, and `plugin-<id>.json`.
       - Denied bridge permissions (`{"permissions":{"storage":"deny","database":"deny","agent":"deny"}}`; full `POST <controlUrl>` & `GET <base>state` options in `reference/server-testing-api.md`): confirm graceful degradation with no uncaught exceptions.
       - After negative checks, restore `{"authMode":"owner","language":"en","permissions":{"storage":"allow","database":"allow"},"reload":true}`, wait 2–3 s for the restored iframe reload to settle, then clear buffers (`curl -fsS -X POST -H "Content-Type: application/json" -d '{}' "<diagnosticsUrl>/clear"` — preserves `bridgeReady` — plus `ob-chrome --session SESSION console --clear` and `network --clear`) and confirm a clean settled pass (`GET <diagnosticsUrl>` → `summary.ok === true`).
   - **Gate C — Desktop, mobile, and split-pane responsiveness + theme check (mandatory):**
     - Stay on `stageUrl` (chromeless full-bleed stage) and run on **desktop** (`ob-chrome --session SESSION viewport off`), **mobile** (`ob-chrome --session SESSION viewport mobile` — `390x844`), and **narrow split-pane** (`ob-chrome --session SESSION viewport 400x800` whenever `dashboard.actions` exist):
       - Programmatic overflow check inside the iframe:
         `ob-chrome --session SESSION eval --frame '({w:document.documentElement.clientWidth,sw:document.documentElement.scrollWidth,overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth})' --raw`
         — **`overflow` MUST be `false`** at every tested viewport! Any horizontal overflow is a failure.
       - At **mobile** width (`viewport mobile`), click through mobile navigation (menu/drawer/tabs) and primary buttons with `ob-page --session SESSION read --frame` + `click --frame ID` to confirm nothing is `covered`, clipped, or unreachable.
       - Pair `POST <controlUrl>` (`{"theme":"light"}` then `{"theme":"dark"}`) with `ob-chrome --session SESSION emulate color-scheme light`, then `dark`, then restore `auto` + `{"theme":"light"}`. Capture screenshots with `ob-vnc --session SESSION capture FILE 2` on **both** desktop and mobile (light and dark), and **inspect each capture with `read`** to confirm layout, alignment, and contrast. Always restore `ob-chrome --session SESSION viewport off` afterwards.
   - **Gate D — Guided tour DOM targets & non-iframe surface probe (mandatory):**
     - On each view referenced by `tour.json` (`page: "app:<tab>"`), verify via `ob-chrome --session SESSION eval --frame` that every `data-ob-tour` target name (or local selector) in `tour.json` matches **exactly one** visible element (`document.querySelectorAll('[data-ob-tour="..."]').length === 1` and `getClientRects().length > 0`).
     - Click the in-app Help / Guided Tour replay button (`ob-page --session SESSION click --frame ID`) and confirm zero console errors (note: `ob-page click --frame` fires synthetic DOM clicks with `isTrusted: false`, so do not expect `isTrusted`-gated tour steps to advance automatically).
     - Probe all declared non-iframe server surfaces (`kind: "page"` `dataUrl` + `cards` `$.path` bindings, `actions[].badge`, and `mentions`) with `curl -fsS "<probeUrl>"` and confirm `ok === true` with zero issues.
   - **Show the reviewed simulator safely.** For React (`react-v1`), stay on `stageUrl` with sample data. Exercise a real interaction and verify its outcome, such as cancelling an import without changing stock. A running process or HTTP 200 alone proves no interaction. A raw server entry lacks the React build and dashboard bridge. Never send that preview, a simulator URL or any token to the user.
   - Before stopping, capture **only** the clean app viewport with `ob-vnc --session SESSION capture --content /home/agent/workspace/stock-preview-UNIQUE.png`. Use a fresh filename. Inspect it with `read`. Share only a checked image free of secrets, personal data and unrelated content, e.g. `![Stock tracker simulation with sample data](/home/agent/workspace/stock-preview-UNIQUE.png)`. Label it as a simulator capture, describe what was tested and what is simulated. If unsafe or unavailable, omit the image and explain the limit.
   - Stop the simulator with `ob-process stop ID` even on failure. Let the user try the real app after a separately authorized installation. If installation is refused, stop before installed checks and release. Report the private build and its verified limits.
5. Follow [install consent and receipt checks](../plugin/install.md) for **`ob-plugin install --path ~/plugins-create/<slug>`** and test the *installed* payload, never the draft: run the `ob-plugin-<id>-*` binaries, test `ob-plugin settings <slug>` / `guide <slug>` / `setup <slug>` (when `setup.commands` exist) / `endpoint <slug>` (for `public: true`), read the installed skill copy (`ob-skill get <name>`) and follow it literally.
6. **Installed UI & page-server health check:**
   - For `react-v1`, verify the [selected template’s routes and fallback](react.md#verify-the-selected-surfaces) on the installed snapshot. After source edits repeat review and testing, then reinstall the approved checkout with `ob-plugin install --path ~/plugins-create/<slug>`.
   - When the signed-in dashboard is available, repeat the leave-and-return check through host navigation, including any chat panes or floating widgets the simulator could not exercise. Report unverified surfaces.
   - If the server is lazy and not running yet, boot it with `ob-plugin restart <slug>` and confirm `ob-plugin page <slug>` reports `running: true` and `starting: false` (never leave an unbooted or warming server untested).
   - Read `~/.open-bot/pages/<slug>.log` — confirm **zero** startup crashes, unhandled rejections, or repeating request errors.
   - Using the installed port and owner token (`ob-plugin owner-token <slug>` inside the command — never print the credential; note it returns only `ownerToken`, not `pageToken`), verify:
     - `GET /healthz` returns HTTP **200** (not 503).
     - Each declared `dashboard.tabs[]` `path` (for `kind: "app"`) returns HTTP **200** HTML with **no** `/_bun/hmr` or `data-bun-dev-server-script`, and no unexpected 3xx redirect loop; and each `dataUrl` (for `kind: "page"`) returns HTTP **200** valid JSON whose keys satisfy every `$.path` binding in `cards`.
     - Protected API routes return HTTP **401** without credentials (or with an invalid token) and HTTP **200** with `x-open-bot-owner-token`. (The `403` page-token-only boundary on owner routes is verified by `ob-plugin compat-test <slug>` below, `verifyPluginServer` in Rung 2, and `ob-plugin dev` `{"authMode":"public"}` in Rung 4.)
   - For `@open-bot/plugin-server` plugins, run `ob-plugin compat-test <slug>` to verify the installed payload (frozen or reviewed snapshot) passes `verifyPluginServer` + `selfTest(t)` inside `ob-sandbox`.
   - Keep Rung 6 mandatory even after Rung 4 passes: `ob-plugin dev` runs on loopback, so the installed server check is what proves container-network binding (catching accidental `hostname: "127.0.0.1"` binds). This desktop's browser cannot open the signed-in dashboard: use `ob-plugin dev` (Rung 4) for full framed UI/auth/bridge/DB testing and the installed server checks above (or load `ui-control` / `ob-ui` only when the user already has an active dashboard tab open), then leave any unverified signed-in dashboard/pane click to the user and state clearly (in plain non-technical language by default) what they should click to confirm. A reviewed install uses a snapshot; edits require new approval and reinstall.
7. **Stress-test** with the `stress-test` skill before any publish (and after any behavior change): 3–5 cases from the user's seat — happy path end-to-end, missing/default config, hostile input (empty / very long / unicode / nonsense), dependency-down failure path, and a repeat run that must not corrupt state. File defects with `ob-report`, iterate, cap at 3 rounds. Personas and cron jobs are exercised via one-shot `ob-cron` runs (`--persona`, `ob-cron run`) since the current thread cannot switch. If fixes change security, UI, or behavior, run a follow-up `review.md` pass before handing over for use or publishing.

8. **[Cleanup](cleanup.md)** — after all reviews and tests pass, remove test leftovers and verify the installed result, even for local-only plugins.

## Test a theme before installation

After council approval, launch `ob-plugin dev DIR` for a theme-only checkout. For a plugin with a page or server, add `--theme` before the optional `--port N`. This isolates the theme from the app. Use regular `dev` separately for the app. Static `ob-plugin test DIR` still reports `mode: "none"` for a theme with no app.

Read the single JSON line with `mode: "theme"`. Keep its loopback URLs private. Open `url` on the desktop to change presets, try both modes, or select Fit, Mobile (390 px) or Split (400 px). Width is capped by the available space. Open `stageUrl` to give the preview the entire browser viewport. Both pages follow the same simulator settings. Each page keeps its own sample messages, notes and sound opt-in in memory. The studio never runs the plugin, installs a pack or saves to the account.

For an agent session, replace `SESSION`, `DIR` and `FILE` with the screen ID, approved directory and a temporary PNG path. The launcher returns a registry ID in `.id`. Use it for logs and cleanup. The simulator writes the preview URLs to its job log. This example captures one view and stops the job on exit. Add further checks before the subshell ends to keep using the same preview.

```sh
(
  set -eu
  job=$(ob-process start --name review-theme --session SESSION -- ob-plugin dev DIR --theme)
  id=$(printf '%s\n' "$job" | jq -er '.id')
  trap 'ob-process stop "$id"' EXIT
  for attempt in $(seq 1 20); do
    receipt=$(ob-process log "$id" | jq -Rc 'fromjson? | select(.ok and .mode == "theme")' | head -n 1)
    [ -z "$receipt" ] || break
    sleep 1
  done
  [ -n "$receipt" ] || { echo "No theme receipt for $id" >&2; exit 1; }
  stageUrl=$(printf '%s\n' "$receipt" | jq -er '.stageUrl')
  controlUrl=$(printf '%s\n' "$receipt" | jq -er '.controlUrl')
  diagnosticsUrl=$(printf '%s\n' "$receipt" | jq -er '.diagnosticsUrl')
  ob-chrome --session SESSION navigate "$stageUrl"
  curl -fsS -H 'Content-Type: application/json' -d '{"theme":"dark","view":"chat"}' "$controlUrl"
  for attempt in $(seq 1 10); do
    ready=$(ob-chrome --session SESSION eval '!!document.querySelector(".sample[data-view=chat][data-mode=dark][data-overflow=false][data-forced-colors=false]")' --raw)
    [ "$ready" != true ] || break
    sleep 1
  done
  [ "$ready" = true ] || { echo "Check layout, forced colors and the browser console" >&2; exit 1; }
  ob-page --session SESSION read
  ob-vnc --session SESSION capture FILE 2
  curl -fsS "$diagnosticsUrl"
)
```

- Use `ob-page` directly on `stageUrl`. From the studio's `url`, use `--frame` for component interactions. Wait for the requested `data-view`, `data-mode` and `data-overflow="false"` on `.sample`. When `data-forced-colors="true"`, the system overrides the theme. Check accessibility separately and repeat the palette check with forced colors off. Read the captures at desktop and mobile widths in both modes. Check keyboard focus and the browser console.
- In Chat, type a draft, change modes and confirm it survives. Send it locally. In Desktop, type in Notes, minimize, check a task and return to Notes. In Controls, try a field, save the sample and inspect the protected dialog. Check Tools with and without an editor, terminal or chart preset. These are color samples using the dashboard mappings. Colors lists the 16 public tokens.
- `GET stateUrl` returns the current settings. Send JSON to `controlUrl` to change `theme` (light or dark), `view` (chat, desktop, controls, tools or colors), `viewport` (fit, mobile or split), `pack` (local ID), or `selection` (slot to local ID, empty string for built-in). For Night Garden try `{"pack":"garden","selection":{"tools":"forest"}}`. A pack changes its named slots. Individual choices apply last. `{"reset":true}` clears styles. Audio always requires a separate local choice.
- `GET diagnosticsUrl` reports both palettes, minimum text and focus contrast ratios and any replaced tints. Check `ok` and inspect both the fallback and the intended tint. Layout and behavior require a browser check. No active account, page server or plugin permissions are needed in the preview.
- For manual sessions stop with `ob-process stop "$id"`. Edits require a fresh review and launch. Keep installed checks separate, including mixing providers and undo.
## Dashboard actions

For navigation, native controls, STT, TTS or draft insertion, run the [dashboard action checks](dashboard-actions.md#verify). Simulator receipts cover the app response. Verify real effects separately in the installed dashboard.

## Media capture checks

For camera, microphone and screen sharing, `ob-plugin dev` simulates denial. Follow the [media checklist](media-capture.md#verify-capture) for the success path and track cleanup.

## Cross-plugin intents

Test [both sides](../intent/SKILL.md) with synthetic data. Cover unavailable support, no peer, malformed or unsupported values, cleanup and refusal without retries. Verify the exact outbound fields. Check that a temporary preview leaves saved settings unchanged.

When sharing is a requested outcome, include it in `configuration.workflows`. After authorized installation, test with two visible apps in one account and tab (Classic split or Desktop Mode). For a low-stock limit of 10, check that 10 appears and 11 does not. Decline the send and confirm no delivery. Separately decline the return after approving the send. The preview may already be visible. Keep both approvals with the user. A simulator pass or receipt alone cannot prove the result. Use [installed verification](../plugin/configure.md), reserving an owner check for an outcome only the user can judge.

## Desktop Mode checks for window-aware apps

Use the installed checklist in `desktop-mode.md` for multiple copies, cancellation, visibility and same-tab recovery. The single-app `ob-plugin dev` simulator lacks Desktop-only capabilities. Exercise the Classic fallback there. Stub the supported and refused window requests in unit tests. A simulator pass alone cannot verify host window behavior.

## The test convention

- Tests are `*.test.ts` at the plugin root, run with `bun test`, written with `bun:test`. They are **not** declared in `files[]`, so they never ship — but they are committed to the repo and the doctor runs them on every pre-publish check.
- Keep `smoke.test.ts` and add one `describe` per surface you ship. For `@open-bot/plugin-server` plugins, also define `selfTest(t)` inside `definePluginServer(...)` (so `verifyPluginServer(app)` in `smoke.test.ts`, `ob-plugin compat-test`, and post-update compatibility sweeps exercise your routes with zero ports) — keep `selfTest(t)` pure and hermetic (no network, no subprocesses, no reads outside its temp harness). Priorities, in order:
  1. Pure logic (parsing, shaping, guards) — export it from the module and assert on it directly. Free to run, no ports.
  2. Tool entry behavior with bad input: exit code and the single `{error}` JSON line.
  3. Server routes: test zero-port with `verifyPluginServer(app)` and `createPluginTestHarness(app)` (below; full harness/mock options in `reference/server-testing-api.md`) — works offline in `ob-sandbox` without loopback — covering `/healthz`, happy paths, auth boundaries (`401` anonymous, `403` page-only on owner routes), `t.mockDb`, `t.mockInteractions`, `t.seedConfig`, and hostile inputs.
- Tests are **hermetic**: no network beyond loopback, no reliance on another plugin being installed, no clock-dependent assertions. A test that needs a key tests the *key-missing* path instead — that path is a feature.
- **Guard/auto scripts get the silence test:** stub the CLIs they call (fixture files + PATH stubs in a temp `HOME`), then assert the contract — first run emits `[cron-agent]` with the items, an immediate second run prints *nothing*, a new/changed fixture line emits only that line, and a failing fetch exits non-zero without advancing the seen state (the next good run still emits the item). The same shape tests any loop-batching tool: one call over a multi-page fixture returns the complete result.

## The data-safety rule (non-negotiable)

A harness that hits a live server must never be able to touch real user data — a real plugin's cleanup once deleted every live vault account because it ran against the default port. Always:

- Spawn **your own** server instance on a throwaway port (env `OPEN_BOT_PAGE_PORT=0` picks an ephemeral one — read the actual port from the server handle or stdout, never assume).
- Point every data/config env (`DATA_DIR`, config paths, sqlite paths, `OPEN_BOT_PAGE_TOKEN`) at a **fresh temp directory / test value**.
- Before any cleanup or delete, assert the target is that temp directory. Refuse to run against a default port, default path, or missing env.

Primary zero-port server test skeleton (`smoke.test.ts` — works offline inside `ob-sandbox`, no ports required):

```ts
import { expect, test } from "bun:test"
import { createPluginTestHarness, verifyPluginServer } from "@open-bot/plugin-server"
import { app } from "./server/server.ts"

test("server passes framework contract and selfTest", async () => {
  const result = await verifyPluginServer(app)
  expect(result.ok, JSON.stringify(result.checks)).toBe(true)
})

test("routes enforce owner auth and handle happy path", async () => {
  const t = await createPluginTestHarness(app)
  try {
    t.seedConfig({ settings: { mode: "demo" } })
    expect((await t.fetch("/api/ping")).status).toBe(401)
    expect((await t.fetch("/api/ping", { auth: "page" })).status).toBe(403)
    const ok = await t.fetch("/api/ping", { auth: "owner" })
    expect(ok.status).toBe(200)
  } finally {
    await t.close()
  }
})
```

Ephemeral-port fallback (only when a test truly needs a real TCP socket / WebSocket client):

```ts
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { servePlugin } from "@open-bot/plugin-server"
import { app } from "./server/server.ts"

test("server binds an ephemeral port and enforces owner auth", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-plugin-test-"))
  const pageToken = crypto.randomUUID()
  const ownerToken = crypto.randomUUID()
  const handle = await servePlugin(app, {
    env: {
      HOME: dataDir,
      DATA_DIR: dataDir,
      OPEN_BOT_PLUGIN_ID: "test-plugin",
      OPEN_BOT_PAGE_PORT: "0", // ephemeral, never the 4740-4759 live range
      OPEN_BOT_PAGE_TOKEN: pageToken,
      OPEN_BOT_PAGE_OWNER_TOKEN: ownerToken,
    },
  })
  try {
    await handle.ready
    const base = `http://127.0.0.1:${handle.port}`
    expect((await fetch(`${base}/healthz`)).status).toBe(200)
    expect((await fetch(`${base}/api/ping`)).status).toBe(401)
    expect(
      (await fetch(`${base}/api/ping`, { headers: { "x-open-bot-page-token": pageToken } })).status,
    ).toBe(403)
    const ok = await fetch(`${base}/api/ping`, {
      headers: { "x-open-bot-owner-token": ownerToken },
    })
    expect(ok.status).toBe(200)
  } finally {
    await handle.stop()
    if (dataDir.startsWith(tmpdir())) {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
})
```

## When something fails

- A real plugin bug: fix in the checkout, re-run the ladder from rung 1 for that surface. Never patch the installed payload — it hides the bug and the next install resurrects it.
- Work left after this thread: `ob-report add --plugin <slug> --kind bug --title "..." --detail "Expected: ... Actual: ... Repeat: ..."`. A defect in open-bot itself surfaced by the test: `ob-improve add`. No secrets in any report.
- Record reusable harness checks via `experience`.

From a clean account with no plugin UI or TTY, follow [CLI configuration](../plugin/configure.md). Demonstrate default, change, clear, repeat and restart. Prove every workflow with real installed observations. An install receipt or generic health response cannot pass a functional case.
