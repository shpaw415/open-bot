---
name: plugin-creator
description: Create, extend or publish OpenBot plugins under ~/plugins-create/<slug>. Verify the project and write DIRECTIVE.md before coding. React by default. Navigation, Chat STT/TTS, FABs, widgets, AI, Desktop Mode and media.
---

# Plugin creator

For a new plugin, read [directive.md](directive.md) first, including for Worker plugins. Ask for effort, show the plan and wait for the user to start development before creating files. Reuse what fits and **load ONLY the cards, reference docs, and companion skills for the features the user actually asked for**. Never preload unrelated cards, skills, or the full manifest schema "just in case".

For setup alone, including “help me configure it” after a build, go straight to [plugin configuration](../plugin/configure.md). Skip the build workflow.

For a one-time dialog to gather preferences in the current conversation, load `ui` and use `ob-ask ui`. For a modal that belongs to the installed app, use the shell surfaces guide below.

Card paths are relative to `~/.config/opencode/skills/plugin-creator/<card>`.

## What a plugin can do (capability → load on demand)

Use this map to steer the design and fetch **only** the card or skill matching the requested feature:

| Feature / capability | Load only when needed |
| --- | --- |
| Build a Worker plugin, webhook, durable room or hosted site API. Use the Worker workflow instead of the desktop release steps below | `../worker/SKILL.md` |
| Choose or use an AI model, add a provider or connect a custom protocol | [ai-connectors.md](ai-connectors.md) |
| **Agent skills, personas & standing instructions** (`skills[]`, `personas[]`, `agentsMd`) | `shape.md`, `manifest.md` |
| **Desktop CLI tools, scripts & system setup** (`tools[]`, `files[]`, `setup`) | `tools-cron.md` |
| **Scheduled automations & lifecycle hooks** (`cron[]`, `hooks[]` — script/auto/endpoint) | `tools-cron.md` (+ `cron` / `processes` skill if running live) |
| **External MCP servers & OpenCode extensions** (`opencode.mcp`, `plugin[]`, `agents`, `agentTools`) | `tools-cron.md` (+ `reference/manifest-advanced.md` for `plugin[]`/`agents`/`agentTools`) |
| **Custom AI / media / embedding providers** (`providers[]` — HTTP, adapter, ACP/CLI) | `reference/manifest-advanced.md` |
| **Theme, appearance pack or chat mascot** (`--template theme`, no server) | `pages-theme.md` |
| **Read-only dashboard cards & external embeds** (`kind: "page"` cards, `kind: "iframe"`) | `pages-theme.md` |
| **React plugin UI** (default dashboard, floating action button, widget or combined app) | Read [react.md](react.md) before scaffolding, then `pages-theme.md` and `server.md` |
| **Interactive dashboard app & page server** (`kind: "app"`, `@open-bot/plugin-server`, WS/SSE, theme) | `server.md` + `pages-theme.md` (+ `reference/server-testing-api.md` for extra exports/env/harness) |
| **Webcam, microphone, camera + audio or screen sharing** in an app tab | `media-capture.md` for working `navigator.mediaDevices` examples (+ `server.md` and `pages-theme.md` for a new app) |
| **Desktop Mode** (`/desk`), multiple app windows, `openbot.window`, snap, minimize, dirty edits, titles and recovery | `desktop-mode.md` (+ `apps-handoff.md` for choosing a receiver) |
| **Open dashboard pages, pin actions, add Chat controls, dictate (STT), read replies (TTS), auto-read or append to a draft** | [dashboard-actions.md](dashboard-actions.md) for `permissions.dashboardActions` and `dashboard.nativeCommands` (API 1.7.0) |
| **Embed dashboards in Home/Chat/Dock/Modal, tab-backed modals (`dashboard.modals[].tab`), `apps.open({ target: "modal" })` & composable `<open-bot-dashboard>` modals** | [embedded-dashboards.md](embedded-dashboards.md) (API 1.9.0; for one-time chat multi-dashboard modals load `ui`) |
| **List, create or rename personal projects** | [projects.md](projects.md) for `permissions.projects` and owner routes using `ctx.projects` (API 1.11.0+) |
| **Chat action buttons, badges, thread context & thread images** (`dashboard.actions`, `window.openbot`) | `panels.md` |
| **Synced SQLite DB, Team Pack sharing, pack-level DBs & live listeners** (`dashboard.database`, `resources.databases[]`, `packDb`, `onChange`) | `panels.md` + `reference/databases-sync.md` (+ `db` / `pack` / `team` skill when configuring or querying pack DBs) |
| **Cross-plugin "Open with…", launching & inline iframe embedding** (`dashboard.tabs[].extensions`, `openbot.apps`) | `apps-handoff.md` |
| **Cross-plugin live data transfer via strict intents** (`data.open`/`import`/`edit`/`convert`/`pick`) | load **`intent`** skill |
| **Guided tours (required for `kind: "app"` unless opted out) & discoverable chat controls** (`dashboard.tours[]`, `tour.json`, `dashboard.tourTargets[]`) | `pages-theme.md` + load **`tour`** skill (+ `reference/shell-surfaces.md` for `parseTour` limits) |
| **Floating widgets and buttons** (`dashboard.floating`, `floating.action`, `enabledByDefault`, `enabledWhen`, `openbot.fab.show(id)` / `openbot.fab.hide(id)`) | `reference/shell-surfaces.md` |
| **Optional shell surfaces: modals, tray/dock, themes, voice, UI control, agent draft helpers, file pickers, public webhooks & `@mentions`** | `reference/shell-surfaces.md` (+ load **`ui-control`** skill for `permissions.uiControl` or inspecting an open dashboard tab) |
| **Inline chat renderers** (`chat.renderers`) for Mermaid, OpenUI or other fenced code | `../plugin/chat-renderers.md` |
| **Composer extensions** (`textbox`: custom card renderers, `/commands`, buttons, validators, attachments) | `reference/manifest-advanced.md` |
| **User-held secrets, vault consent cards, private git repos, unattended fetches** (`vaultCreate`, secret configs) | load **`secret`** skill (+ `tools-cron.md`) |
| **Large vendor libraries / payloads near review limits** (`vendored` npm assets, lazy payloads) | `payloads.md` |
| **Marketplace publishing, paid & Team Pack org pricing, privacy check, or multi-plugin stacks** (`pricing.organization`) | `publish.md` + load **`plugin-privacy`** / **`stack`** skill (+ `reference/manifest-advanced.md`) |
| **Operator CLI & full manifest/page reference** (only when a card does not cover your case) | load **`plugin`** skill or read only the needed section of `~/.config/opencode/skills/plugin/reference/manifest-fields.md` / `reference/dashboard-pages.md` |

## Workflow cards (read only as you reach each step)

| Step | Card / skill |
| --- | --- |
| 1. Check the user's technical level and search for an existing solution | `directive.md` |
| 2. On new builds, ask for effort, plan the smallest shape and wait for an explicit start | `shape.md` |
| 3. Choose the starter, scaffold once, verify the project, write `DIRECTIVE.md`, strip unused parts, fill manifest & `CONFIG.md` | `manifest.md` + `react.md` for React |
| 4. Read-only review council **before executing code, installing, or publishing** — Security, Good practices, Directive, and UI/UX (for dashboards, textbox buttons/renderers or `chat.renderers`) | `review.md` (+ `council` skill; `watchdog` on watchdog stop) |
| 5. Isolated tests, static checks, live framed simulator & installed checks | `testing.md` (+ `sandbox`, `processes`, `desktop` skills as needed) |
| 6. Install locally, stress-test from user's seat, file defects, iterate | load **`stress-test`** (+ `report` / `improve` skills when filing) |
| 7. **Cleanup** after all reviews and tests pass, including local-only work | `cleanup.md` |
| 8. Publish dev tag (`--dev`) while iterating; semver when green | `publish.md` (+ `plugin-privacy`) |

## Operating loop

1. **Adapt to the user** (`directive.md`): check `viking://~/memories/preferences/open-bot-setup.md` (and `preferences/`). Default to plain everyday language (no manifest/CLI/council jargon); switch to concise technical detail only when memory confirms or they ask.
2. **Search first.** `ob-plugin search <keywords>` (+ `ob-plugin info <id>`). If a maintained plugin fits, offer reuse. Follow [installation](../plugin/install.md) if chosen. Honor an explicit request to create a new plugin.
3. **Clarify & plan** (`directive.md`): for each new plugin use `ob-ask choice` for minimal (economical, 7/10), medium (8.5/10) or high (10/10), explaining that higher effort uses more AI. Wait for the choice. Clarify any open product questions. Present the plan, including dependencies. Ask for edits or an explicit start with `ob-ask question`. Revise and ask again after edits. Wait for an explicit start before scaffolding. Then use `ob-plugin new <slug>` for the default React dashboard or choose another [React starter](react.md) for a widget or FAB. Use `--template theme` for appearance packs or `--template plain` for plain TypeScript or other plugins without a UI, strip unused parts, and write `~/plugins-create/<slug>/DIRECTIVE.md` (NOT in `files[]`, zero secrets/PII) with the agreed effort before coding.
   - **If the plugin needs an AI model**, read [ai-connectors.md](ai-connectors.md) before choosing a provider. Check Open-bot AI first. Use a third-party model only if no available Open-bot AI model fits the task. Honor the user's explicit choice.
   - **Check Projects.** Run the starter before creating the folder. For a manual or cloned checkout, or if the starter did not confirm registration, run `ob-plugin project DIR` as soon as the manifest exists. Use the actual checkout under `~/plugins-create`. This checks the exact folder and adds a missing entry. Never recreate an existing folder to repair its link.
4. **Implement** strictly from `DIRECTIVE.md` + only the surface card(s) from the table above. Strict TypeScript for Bun; page servers use `@open-bot/plugin-server` with `compatibility.minApiVersion` of at least `1.1.0` (React requires `1.5.0`, dashboard actions require `1.7.0`, provider accounts require `1.8.0`, tab-backed modals require `1.9.0`, personal projects require `1.11.0`) and a hermetic `selfTest(t)`; never declare `tsconfig.json`, `jsconfig.json`, `bunfig.toml`, `.bunfig.toml`, `package.json`, or `node_modules` in `files[]`. Every `kind: "app"` tab requires a bilingual (`en`/`fr`) guided tour unless opted out in `DIRECTIVE.md`.
5. **Review before execution** (`review.md`): `ob-plugin council start DIR --from SESSION --effort LEVEL` with the agreed level. On wake run `ob-plugin council finish DIR` before closing. Explain each score and concrete changes. Every reviewer must meet the target with no required fixes. Close and run `ob-plugin council check DIR`. Check `ob-plugin council history DIR` before editing. Stop on pause and report the decision needed. Otherwise run `ob-plugin council test DIR` on a closed Security-approved rejection, batch required and below-target fixes, and defer optional changes at target. Any edit returns here at the same effort within the same request budget.
6. **Test & stress-test** (`testing.md` → `stress-test`): sandboxed `tsc` + `bun test`, `ob-plugin compat-test` / `test` / `validate` / `doctor`, `ob-plugin dev` (4 live browser gates for dashboards), `ob-plugin install --path`, installed checks, then stress-test.
7. **Cleanup** (`cleanup.md`) — remove mock and fake data from normal use and verify the installed plugin before handoff or release. Any checkout edit restarts review at step 5.
8. **Publish** (`publish.md`): declare all plugin dependencies and verify matching passed versions with `ob-plugin info ID` before any release. Use `--dev` while iterating, semver when green.

**Final reply after creation.** For both local and published plugins, briefly offer in the user's language, “I can help configure it too. Just ask.” Leave setup to a follow-up unless already requested. If they asked for both, [configure it](../plugin/configure.md) and report what you verified instead of asking again.

## Hard rules & token discipline

- **Scope behavior to its role.** Give a plugin's contextual behavior to its `personas[]` entry and put procedures in a skill. Reserve `opencode.agentsMd` for a change intended for every thread. Never edit the shared `AGENTS.md` to teach a plugin workflow.

- **Preserve the user's place.** Leaving a dashboard page, chat pane or floating widget and returning can recreate the UI from scratch. For any stateful plugin surface, plan what survives, save it as it changes and test leaving and returning. See [Restoring UI state](pages-theme.md#restoring-ui-state).
- **Read narrowly:** extract single manifest fields with `jq '.properties.dashboard' ~/.config/opencode/skills/plugin/open-bot.plugin.schema.json` — never print the whole file. Write once; batch independent edits; keep files small (~300 lines max per concern).
- **Deterministic work in code:** loops, paging, retries, and diffing belong in scripts/tools — never as repeated agent steps.
- **Paths & safety:** plugin repos live in `~/plugins-create/<slug>/` (never hand-edit installed payloads). Zero secrets or real PII in any file (placeholders only). Never restart OpenCode to activate MCP/pages. Helper sessions use `worker:` titles.
