---
name: plugin-creator
description: Create, extend or publish OpenBot plugins under ~/plugins-create/<slug>. Verify the project and write DIRECTIVE.md before coding. React by default. Navigation, Chat STT/TTS, FABs, widgets, AI, Desktop Mode and media.
---

# Plugin creator

For setup alone, including “help me configure it” after a build, go straight to [plugin configuration](../plugin/configure.md). Skip the build workflow. For a one-time dialog load `ui`. For a modal inside a plugin see the shell surfaces guide below.

**CLI calls and automations.** For desktop plugin actions that need user approval, default to the [owner approval API](tools-cron.md#owner-approval-for-cli-calls-and-automations) (`actionRequests` where supported). A CLI command, cron job or lifecycle hook prepares the action. The owner confirms it in **Notifications → Agent Requests**. Keep routine reads and draft preparation unattended. Check the linked guide for older hosts before choosing a plugin shape.

## From the user's request to first use

1. **Understand the task.** Read [directive.md](directive.md) first for new builds, including Workers. Check the user's OpenViking preferences. In their language, reflect what they'll be able to do in one sentence. Search with `ob-plugin search <keywords>` and `ob-plugin info <id>`. Offer [reuse](../plugin/install.md) when it fits. Honor explicit requests to build.
2. **Plan the build.** Honor an explicit effort in the current request. Default to medium. For a clear build request, summarize the plan and proceed without effort or start cards. Clarify only consequential gaps. Stop at a plan when that is all they asked for. If the user asks to approve the plan or a plan card is already in use, follow [the approval steps](directive.md) for `ob-ask plugin-plan` and wait for **Start development** on the current revision.
3. **Build the agreed scope.** Choose the [smallest shape](shape.md). Consider what another plugin could usefully send or receive within that scope. Follow [Workers](../worker/SKILL.md) for the Worker pilot. Otherwise use `ob-plugin new <slug>` for a React dashboard, [React starters](react.md) for other interfaces, `--template theme` for appearance packs or `--template plain` for plain TypeScript. Check project registration (see below), write `DIRECTIVE.md` with the effort before coding, strip unused parts, and fill [the manifest and configuration](manifest.md).
4. **Review before execution.** Follow [review.md](review.md) and `council` for exactly one Security and one UI/UX reviewer on every plugin. UI/UX checks the plan even without a dashboard. Use `ob-plugin council start DIR --from SESSION --effort LEVEL`. On wake run `ob-plugin council finish DIR` before closing. Lead with what changed for the user, then each score, remaining issues and next step. A passing review alone says nothing about whether the app is installed or working.
5. **Test & stress-test.** Follow [testing.md](testing.md) for isolated checks and the framed simulator. Show a safe simulator capture for React. Follow [install consent](../plugin/install.md) separately. If declined, keep the private source and explain what remains unverified. After installation verify the installed snapshot and load `stress-test`. Creation includes CLI configuration and verified first use. Follow [plugin configuration](../plugin/configure.md) immediately. Fix every UI-only setting in source and re-review.
6. **Cleanup.** Follow [cleanup.md](cleanup.md) after tests, including for local-only work. Any edit restarts review at the recorded effort within the same budget.
7. **Deliver privately by default.** After cleanup run `ob-plugin verify` again for all requested workflows. Only when ready, link to the actual app, e.g. `[Open Stock Tracker](/stock-tracker:inventory)` using its plugin and app tab IDs, or give a working sample chat command. Suggest one safe first action, say what you verified, and identify limits. Keep working through authorized repairs. For a real blocker name the incomplete outcome and smallest missing input or approval.
8. **Publish only when requested.** Follow [publish.md](publish.md) and `plugin-privacy` with separate authorization even for `--dev`. Declare all dependencies and verify matching passed versions with `ob-plugin info ID` before any release.

## What a plugin can do (capability → load on demand)

Use this map to steer the design and fetch **only** the card or skill matching the requested feature:

| Feature / capability | Load only when needed |
| --- | --- |
| Build a Worker plugin, webhook, durable room or hosted site API. Use the Worker workflow instead of the desktop release steps | `../worker/SKILL.md` |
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
| **View a managed Chrome tab** | [Tab sharing](../desktop/tab-sharing.md) for `openbot.desktop.share`, API 1.12.0 and agent authorization |
| **List, create or rename personal projects** | [projects.md](projects.md) for `permissions.projects` and owner routes using `ctx.projects` (API 1.11.0+) |
| **Chat action buttons, badges, thread context & thread images** (`dashboard.actions`, `window.openbot`) | `panels.md` |
| **Synced SQLite DB, Team Pack sharing, pack-level DBs & live listeners** (`dashboard.database`, `resources.databases[]`, `packDb`, `onChange`) | `panels.md` + `reference/databases-sync.md` (+ `db` / `pack` / `team` skill when configuring or querying pack DBs) |
| **Cross-plugin "Open with…", launching & inline iframe embedding** (`dashboard.tabs[].extensions`, `openbot.apps`) | `apps-handoff.md` |
| **Share selected context, custom configuration presets or results between live apps** (`data.open`/`import`/`edit`/`convert`/`pick`) | [Cross-plugin intents](../intent/SKILL.md) |
| **Guided tours (required for `kind: "app"` unless opted out) & discoverable chat controls** (`dashboard.tours[]`, `tour.json`, `dashboard.tourTargets[]`) | `pages-theme.md` + load **`tour`** skill (+ `reference/shell-surfaces.md` for `parseTour` limits) |
| **Floating widgets and buttons** (`dashboard.floating`, `floating.action`, `enabledByDefault`, `enabledWhen`, `openbot.fab.show(id)` / `openbot.fab.hide(id)`) | `reference/shell-surfaces.md` |
| **Optional shell surfaces: modals, tray/dock, themes, voice, UI control, agent draft helpers, file pickers, public webhooks & `@mentions`** | `reference/shell-surfaces.md` (+ load **`ui-control`** skill for `permissions.uiControl` or inspecting an open dashboard tab) |
| **Inline chat renderers** (`chat.renderers`) for Mermaid, custom [OpenUI](https://www.openui.com/) libraries or other fenced code | `../plugin/chat-renderers.md` covers plugin previews. See [`ui`](../ui/SKILL.md#openui-in-chat) for built-in components. |
| **Composer extensions** (`textbox`: custom card renderers, `/commands`, buttons, validators, attachments) | `reference/manifest-advanced.md` |
| **User-held secrets, vault consent cards, private git repos, unattended fetches** (`vaultCreate`, secret configs) | load **`secret`** skill (+ `tools-cron.md`) |
| **Large vendor libraries / payloads near review limits** (`vendored` npm assets, lazy payloads) | `payloads.md` |
| **Marketplace publishing, paid & Team Pack org pricing, privacy check, or multi-plugin stacks** (`pricing.organization`) | `publish.md` + load **`plugin-privacy`** / **`stack`** skill (+ `reference/manifest-advanced.md`) |
| **Operator CLI & full manifest/page reference** (only when a card does not cover your case) | load **`plugin`** skill or read only the needed section of `~/.config/opencode/skills/plugin/reference/manifest-fields.md` / `reference/dashboard-pages.md` |

## Hard rules & token discipline

- **Scope behavior to its role.** Give a plugin's contextual behavior to its `personas[]` entry and put procedures in a skill. Reserve `opencode.agentsMd` for a change intended for every thread. Never edit the shared `AGENTS.md` to teach a plugin workflow.

- **Preserve the user's place.** Leaving a dashboard page, chat pane or floating widget and returning can recreate the UI from scratch. For any stateful plugin surface, plan what survives, save it as it changes and test leaving and returning. See [Restoring UI state](pages-theme.md#restoring-ui-state).
- **Read narrowly:** extract single manifest fields with `jq '.properties.dashboard' ~/.config/opencode/skills/plugin/open-bot.plugin.schema.json` — never print the whole file. Write once; batch independent edits; keep files small (~300 lines max per concern).
- **Deterministic work in code:** loops, paging, retries, and diffing belong in scripts/tools — never as repeated agent steps.
- **Paths & safety:** plugin repos live in `~/plugins-create/<slug>/` (never hand-edit installed payloads). Zero secrets or real PII in any file (placeholders only). Never restart OpenCode to activate MCP/pages. Helper sessions use `worker:` titles.

## Build and review checks

- **If the plugin needs an AI model**, read [ai-connectors.md](ai-connectors.md) before choosing a provider. Check Open-bot AI first. Use a third-party model only if no available Open-bot AI model fits the task. Honor the user's explicit choice.
- **Check Projects.** Run the starter before creating the folder. For a manual or cloned checkout, or if the starter did not confirm registration, run `ob-plugin project DIR` as soon as the manifest exists. Use the actual checkout under `~/plugins-create`. This checks the exact folder and adds a missing entry. Never recreate an existing folder to repair its link.
- **Keep Capabilities current.** Run `new`, `init` or `project` from the originating chat. For an existing plugin, run `ob-plugin project DIR` at the start of the edit. These commands link the draft to that chat automatically. If the environment lacks `OPEN_BOT_SESSION_ID`, pass `--from SESSION` with the actual chat ID. Repeat the project command to repair a missing link or after replacing the directory. The read-only header shows declared access and intents found in source. Dynamic registrations may be missing. Confirm the installed behavior separately and keep all consent steps.
- Strict TypeScript for Bun; page servers use `@open-bot/plugin-server` with `compatibility.minApiVersion` of at least `1.1.0` (React requires `1.5.0`, dashboard actions require `1.7.0`, provider accounts require `1.8.0`, tab-backed modals require `1.9.0`, personal projects require `1.11.0`) and a hermetic `selfTest(t)`; never declare `tsconfig.json`, `jsconfig.json`, `bunfig.toml`, `.bunfig.toml`, `package.json`, or `node_modules` in `files[]`. Every `kind: "app"` tab requires a bilingual (`en`/`fr`) guided tour unless opted out in `DIRECTIVE.md`.
- Every reviewer must meet the target with no required fixes. Close and run `ob-plugin council check DIR`. Check `ob-plugin council history DIR` before edits. Stop on pause and report the decision needed. On fresh user direction to continue the same work, follow [Continue a paused review](review.md#continue-a-paused-review) before editing. Use `ob-plugin council continue DIR --from SESSION` and add `--until-done` only if explicitly requested. On a closed Security-approved rejection follow `review.md` for `ob-plugin council test DIR`, batch required and below-target fixes and defer optional changes at target. Load `watchdog` on a watchdog stop.
- Load only the needed cards under `~/.config/opencode/skills/plugin-creator/` and companion skills (`sandbox`, `processes`, `desktop`, `report` or `improve`). Never preload the full schema.
