# Review council: security, UI/UX, and good practices

Convene a review council for every plugin you **build or modify** in `~/plugins-create/<slug>/` — **before installing it onto the desktop for use (`ob-plugin install --path`) and before any publish (`ob-plugin publish`, dev or stable)**, even for local-only plugins that will never be published. A plugin runs tools, setup commands, cron scripts, page servers, and prompts on the user's desktop, so it must earn an independent review before anyone uses or ships it.

Installing an existing maintained plugin from the marketplace (step 1 of `SKILL.md`) skips this card. Run the cheap checkout checks first (`testing.md` rungs 1–3: `bun test`, direct tool/throwaway-server smoke, `ob-plugin validate`) so reviewers never burn turns on syntax errors or an invalid manifest.

## Who sits on the council

| Member | `--role` | When |
| --- | --- | --- |
| **Security** | `Security` | **Always** |
| **Good practices** | `Good practices` | **Always** |
| **UI/UX** | `UI/UX` | **Whenever the plugin has a dashboard** (`dashboard.tabs`, `dashboard.pages`, `dashboard.actions`, or `dashboard.mentions` — plus `textbox` renderers/buttons when present) |

Skip the UI/UX member only when the manifest declares no `dashboard` section (and no `textbox` UI).

## What each member audits

### 1. Security (`--role "Security"`)

Inspect `open-bot.plugin.json`, `tools[]`, `files[]`, `setup`, `cron[]`, `hooks[]`, `skills[]`, `personas[]`, `opencode.agentsMd`, `CONFIG.md`, `README.md`, and `*.test.ts`:

- **Auth and endpoints:** every route except `/healthz` (and declared `dashboard.pages.publicRoutes`) checks `x-open-bot-page-token` strictly against `OPEN_BOT_PAGE_TOKEN` (never accepting `"dev-preview"` while a real token is configured); owner-only routes additionally require `x-open-bot-owner-token` (`ownerAuthorized()`), and any route accepting the owner token *instead of* `authorized(req)` (such as a server-side DB route per `panels.md`) requires `expectedOwner !== "" && req.headers.get("x-open-bot-owner-token") === expectedOwner` so it is never open when unset; `dashboard.pages.public` lists exact `publicRoutes`, uses `X-Open-Bot-Webhook-Secret` header-first when secured, and prevents unauthenticated state changes, SSRF, or header injection.
- **Secrets and privacy (`plugin-privacy`):** zero hardcoded keys, tokens, or real user PII in any manifest field, code file, skill, persona, cron text, README, CONFIG.md, or test fixture; vault keys read fresh from `~/.config/open-bot/plugin-<id>.json` and never printed, logged, or sent to unrequested hosts.
- **Execution and injection:** `setup.commands` / `setup.uninstall` run as root at install and on every desktop boot (must be idempotent, minimal, no `curl|bash`, no untrusted remote code); no shell, SQL, or path-traversal injection; no prompt injection in `skills[]`, `personas[]`, `opencode.agentsMd`, or `CONFIG.md`; least-privilege `permissions` and clean `personas[].skills`/`mcp` allowlists (no globs, no unexpected admin-skill steering).
- **Synced database, thread context, and vendored wrappers:** `dashboard.database` uses positional `?` parameters only, never exfiltrates rows or `x-open-bot-thread*` metadata to third parties, and never stores conversation title/persona in the database; code loading any `vendored` asset is scrutinized.
- **Test data safety:** tests use throwaway ports outside `4740–4759` and fresh temp `DATA_DIR` paths, asserting the temp path before any delete or cleanup.

### 2. Good practices (`--role "Good practices"`)

Inspect the whole plugin against `shape.md`, `manifest.md`, `tools-cron.md`, `payloads.md`, and `testing.md`:

- **Smallest shape and runtime token cost:** no unused scaffold (`server/`, `dashboard`, unused `files[]`); lean procedural skills (<~120 lines); tools print one compact JSON line on stdout (diagnostics to stderr) and own their loops (paging, retries, extraction in one call — never repeated agent steps); cron is script-first (`script`/`auto` silent-guard pattern with `< /dev/null` for stdin-reading commands and seen-state updated only after fetch succeeds); minimal `agentsMd`.
- **Code and runtime hygiene:** TypeScript for Bun, zero unjustified dependencies, actionable `{error}` messages, optional companion plugins checked via `Bun.which`/`command -v` (never unguarded `Bun.spawnSync` throwing ENOENT), no `hostname` pin in `Bun.serve`, durable state under `~/.open-bot/pages-data/<id>/` (not memory-only), `alwaysOn`/`startTimeoutSeconds` only when justified plus `503` `/healthz` while warming, never restarts OpenCode.
- **Manifest, docs, and tests:** typed `configs[]` with sensible defaults and a tested missing-config path, real `CONFIG.md` (when configs or vault exist), clear `README.md`, hermetic `*.test.ts` covering pure logic, bad input, throwaway server, and guard silence tests, and comfortable payload size-budget headroom.

### 3. UI/UX (`--role "UI/UX"`, whenever the plugin has a dashboard)

Inspect `dashboard` in the manifest and all frontend/server UI files against `pages-theme.md` and `panels.md`:

- **Right surface and real files:** declarative `kind: "page"` cards chosen over `kind: "app"` when view-only (clean `span` and `emptyText`); `kind: "app"` uses real `index.html`, `app.ts`, and `styles.css` files (never HTML template strings in `server.ts`).
- **Theme and visual polish:** CSS variables in `:root` with `@media (prefers-color-scheme: dark)` override, no hardcoded palette colors outside `:root`, no theme toggle, `system-ui` only (no webfonts), clear hierarchy, readable contrast, and clean spacing.
- **Responsive and split-pane fit:** works cleanly at desktop width, narrow split-pane widths (especially `dashboard.actions` panes at 0.25–0.75 share), and mobile viewports with no horizontal overflow or clipped controls.
- **Frame sandbox and UX states:** relative `fetch(...)` paths (no leading `/`), guarded `localStorage`/`sessionStorage` (`try/catch`, never relied on), in-page dialogs instead of `window.confirm`/`prompt`/`alert`, language follows `?lang=` / `x-open-bot-language` / `plugin-<id>.json` (no custom language selector), feature-checked `window.openbot` / `openbot.db` / `mediaDevices`, clear loading, empty, error, and offline states, accessible labels and keyboard navigation.
- **Live visual check for `kind: "app"` pages:** start a throwaway server from the plugin root on a free port outside `4740–4759` with a fresh temp `DATA_DIR` (`(cd ~/plugins-create/<slug> && ob-process start --name review-ui --session <member-session-id> -- env OPEN_BOT_PAGE_PORT=4891 OPEN_BOT_PAGE_TOKEN=dev-preview DATA_DIR=<tmp-dir> bun server/server.ts)`, `--name` ≤64 chars), open `http://127.0.0.1:4891/` in this member's own thread screen with `ob-chrome --session <member-session-id> navigate ...`, inspect desktop and mobile viewports (`ob-chrome --session <member-session-id> viewport mobile` then `viewport off`, `ob-page --session <member-session-id> read`, `ob-vnc --session <member-session-id> capture /tmp/review-ui.png 2` — never write screenshots inside the plugin checkout) plus both light and dark `prefers-color-scheme` styles, and stop it with `ob-process stop <id>` before finishing. For `window.openbot` chat-action pages, the desktop browser cannot open the signed-in dashboard — inspect the static layout, no-bridge fallback, and `panels.md` stub tests, and list the dashboard button/pane under `unverified`.

## How to run and close the council

1. Load the `council` skill. Optionally run `ob-persona list` if you want to pair a role with an existing teammate persona whose skill scope covers the review; otherwise omit `--persona` so the reviewer runs unrestricted with your standalone brief.
2. **All reviewers are read-only:** instruct every member to inspect `~/plugins-create/<slug>/` without modifying or creating files inside the checkout (prevents parallel write conflicts and stray files in release tarballs) and return this short structured report directly in its reply:

   ```
   verdict: approve | changes-requested
   findings:
   - [blocker|should-fix|nit] <file:line or manifest path> — <what is wrong> → <concrete fix>
   checked: <surfaces/files verified; for UI/UX, viewports and light/dark checks run>
   unverified: <anything out of reach, e.g. dashboard chat-action button>
   ```

   Write each `--message` brief standalone (members cannot see this chat): name `~/plugins-create/<slug>/`, the plugin's purpose and shape, the relevant cards/skills to check against (`~/.config/opencode/skills/plugin-creator/...`, `plugin-privacy`, `desktop`), the read-only rule, and the report format above.
3. Start the council under one short lowercase-kebab name (≤48 chars, e.g. `<slug>-review`, shortened if `<slug>` is long) with `--from <YOUR_SESSION_ID>` (the screen id in your system line) so the control plane wakes this thread automatically when everyone finishes; add `--steps unlimited` for large plugins:

   ```sh
   ob-thread start --council <review-name> --from <YOUR_SESSION_ID> --role "Security" --title "<slug> security review" --message "<standalone read-only brief>"
   ob-thread start --council <review-name> --from <YOUR_SESSION_ID> --role "Good practices" --title "<slug> good practices review" --message "<standalone read-only brief>"
   # Add whenever the manifest declares a dashboard (or textbox UI):
   ob-thread start --council <review-name> --from <YOUR_SESSION_ID> --role "UI/UX" --title "<slug> UI/UX review" --message "<standalone read-only brief>"
   ```

   Mind desktop RAM (`ob-memory`): only the UI/UX member opens a browser; Security and Good practices stay source- and CLI-only.
4. End your reply with the council marker so the user can watch live in the split pane, then wait for the `[council: <review-name>]` wake-up:

   ```
   ![council: <review-name>](open-bot://council/<review-name>)
   ```

5. When the wake arrives, inspect every member (`ob-thread council status <review-name>`, `ob-thread read <id>`).
   - If any member is `STALLED`, `STEP CAP`, or ended without an explicit `verdict:`, the review has **not** passed — relaunch that member (`ob-thread post <id> ...`, `--steps unlimited` if cut, or `--at <time>` on a provider usage limit; never retry or evade a watchdog stop — follow the `watchdog` skill).
   - Fix every `blocker` and valid `should-fix` in `~/plugins-create/<slug>/`, re-run `bun test` and `ob-plugin validate`, then post the fix summary to the affected member(s) (`ob-thread post <id> "..."`) to confirm `verdict: approve`. Cap fix-and-recheck rounds at 2; if blockers remain after round 2, stop and report them to the user.
6. Close the council once every required member approves: `ob-thread council close <review-name>`.

## Pass gate and exceptions (fail-closed)

- **Pass condition:** every required member finished cleanly, returned `verdict: approve`, and left zero unresolved `blocker` findings. Self-review never substitutes for the council.
- **Hard gate:** **never** install the plugin for use (`ob-plugin install --path`), tell the user it is ready to use, or publish it (`ob-plugin publish`, dev or stable) while the council has not passed.
- **Disagreements:** if you believe a blocker is a false positive, reply to that reviewer once with your evidence; if it stands, never override it silently — show the blocker to the user and proceed only if the user explicitly waives it.
- **Post-review edits:** if local click-testing or `stress-test` later changes security, UI, or behavior, run a focused follow-up review council (with the affected role(s)) before handing the plugin over for use or publishing.
