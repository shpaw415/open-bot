# Shape: the smallest plugin that covers the ask

Cost rises at every step: more manifest, more code, more tests, more runtime tokens. Stop at the first shape that fully covers the ask. Say which one you picked and why in one line before scaffolding.

## The ladder

1. **Skill-only.** The agent already has the tools; it needs instructions, a procedure, or domain text. One `skills[]` entry, no code. Cheapest to build — its whole runtime cost is the skill body, so keep the body lean (see below).
2. **Tools.** Deterministic work the agent should not re-derive each time: an API call, a parse, a calculation. `tools[]` scripts (or `files[]` payloads) the agent calls; one command per verb.
3. **Cron & hooks.** Time-based work or a standing guard uses `cron[]` — prefer `run: "script"` (no agent wake) or `run: "auto"` (wakes only when a `[cron-agent]` line appears); `run: "prompt"` is the last resort. Event-driven reactions (session/thread/user/desktop/plugin lifecycle events) use `hooks[]` — prefer `run: "endpoint"` (into `definePluginServer({ hooks })`) or `run: "script"`/`"auto"` over `run: "prompt"`, never polling loops (`tools-cron.md`).
4. **Declarative cards** (`dashboard.tabs` `kind: "page"`). The user needs to *see* data: stats, tables, lists. One JSON route + `cards` — no HTML, no frontend code.
5. **App page** (`kind: "app"`). The user needs to *act* or watch live updates: forms, editing, real-time state. For a plain app use `index.html` + `app.ts` + `styles.css`. For new interactive UI or an existing `react-v1` app, follow [react.md](react.md) for the UI and its build limits. For server events **prioritize authenticated WebSockets over `setInterval` polling** for live updates (`pages-theme.md`). For plain apps, keep the entry small: every declared file is automated-AI security-reviewed up to 250,000 chars (500,000 chars for the whole plugin; larger plugins publish as `unreviewed` with an install-at-your-own-risk warning), so a vendor renderer goes in a second `files[]` payload the page imports lazily, or — when the file is an unmodified file of a published npm package version — is declared `vendored: {name, version, path}` and leaves both windows once the npm registry vouches for it (`payloads.md`) — the shape is chosen before the bundle exists, not discovered after it.
6. **MCP** (`opencode.mcp`). Only when a real MCP server exists to wrap, or the capability must appear as typed tools across threads. A CLI the agent shells out to is almost always cheaper to build and test.

A Classic floating action button (FAB) can dispatch a declared command with the app closed. Use [shell surfaces](reference/shell-surfaces.md) for a command alone. Use the matching [React starter](react.md) by default for a custom widget or a FAB that opens a dialog.

Mixed plugins are common (tools + a card tab; a skill + a cron guard) — compose from the cheapest rungs instead of jumping to a higher one. `@mentions` (`dashboard.mentions`) only when users will reference live items in chat; `dashboard.pages.public` only when an external system must call in; `dashboard.pages.alwaysOn` only when the server must answer before any request (a slow boot, a public endpoint) — it then holds its memory for as long as the desktop is awake, where the lazy default starts on the first request and stops after five idle minutes. A chat action button (`dashboard.actions`) and the plugin's synced database (`dashboard.database`) are additions to an app page, not a rung of their own — `panels.md`.

For themes and appearance packs use `--template theme` and [the appearance guide](pages-theme.md#create-a-theme-without-a-page). For other shapes without a page server, start with `--template plain` and delete the scaffold's `server/` folder, its `files[]` entries, the `dashboard` section, and the page-server test in `smoke.test.ts` (keep repo-root `tsconfig.json` out of `files[]`). A shipped-but-unused server still costs review tokens and can fail health probes.

## What can another plugin reuse?

Look at the task from both sides. A stock app could receive a filter for a temporary preview and offer selected rows to a chart app. Prefer discovery over hardcoding a particular peer unless the task requires it. Choose the directions that serve the user. Keep the standalone path working when sharing is optional. Skip integrations that add unrelated UI, dependencies or permissions.

- For live apps use [intents](../intent/SKILL.md). Prefer a standard format such as `data/table` for rows. For a custom preset, put a small versioned contract inside `data/json`. Document the verb, format, example, field meanings, supported versions, effect and return in the plugin README so a second author can implement it without reading the source.
- For “Open with…” declare [file or URL extensions](apps-handoff.md). For background operations use [versioned services](manifest.md) with an operator-pinned provider and explicit owner grants for the exact methods. Installation alone grants no access.
- Keep saved defaults in [CLI configuration](manifest.md#cli-configuration-desktop-api-1130). Sharing one preset never authorizes reading another plugin’s settings or future transfers.

## Runtime token rules (what the plugin costs after install)

The plugin you ship is paid for on every future use. Design for that:

- **Skills are loaded whole.** Write the body like a procedure the agent executes: short steps, exact commands, no background essays. Move reference detail into a tool's `--help` or the README — the agent reads those only when needed. Target under ~120 lines; if it grows past that, the overflow is probably deterministic work that belongs in a tool.
- **Tools print one compact JSON line** (`{ok: true, ...}` / `{error: "..."}`), never prose, never pretty-printed arrays. Truncate lists with a `truncated: true` flag instead of dumping thousands of rows into context.
- **Cron scripts filter before the agent sees anything.** The script decides "nothing to do" silently; only the interesting case emits `[cron-agent]`. A guard that wakes the agent to say "all clear" burns a full turn per fire. "Nothing new" includes *already-seen* items: keep a seen-state file and emit only new or changed lines (the canonical pattern is in `tools-cron.md`).
- **Loops live in scripts, not in agent steps.** If using the plugin means repeating the same move — paging an API to the end, scraping N pages, click-next-until-done navigation, extracting a table row by row, polling until ready — that loop runs *inside* one tool or script call that returns the finished result. The agent issues one call and reads one JSON line. A skill body that instructs the agent to repeat a step per item is a design bug: each repetition costs a model step and can hit the turn's step cap mid-job. Browser loops belong in the tool (it drives `ob-chrome`/`ob-page`/CDP primitives in one invocation). Cron launches a TypeScript tool in `~/workspace` with no thread screen of its own. Keep it to HTTP/API/CLI/file work.
- **Prefer the persona for contextual behavior.** For example, give a stock manager's reorder policy to its `personas[].instruction`. Put the steps for importing a CSV in a skill. Neither belongs in `AGENTS.md`.
- **`opencode.agentsMd` is paid on every prompt** of every thread while installed. Omit it unless the user wants the behavior across all roles and unrelated conversations. Keep any genuinely global rule short (4000 characters maximum).
- **Mention `hint` fields and persona instructions** are prompt text too: one line each, telling the agent how to use the entry — not documentation.
- **Reuse built-in CLIs** such as `ob-media`, `ob-report` and, for quick picks, vision or scoring, `ob-system1`. When choosing a model, [check Open-bot AI first](ai-connectors.md). The AI gateway needs no `ob-api-key` lookup.

## Dependencies

Default: **zero** external packages. The host-provided `@open-bot/plugin-server` framework (`server.md`) and Bun built-ins (`Bun.file`, `fetch`, `bun:sqlite`) cover page servers, files, HTTP, and storage. Add a third-party dependency only when you can name the concrete failure without it; say so when you add one. `setup.commands` are reserved for apt-level needs — idempotent, minimal, paired with `setup.uninstall` when destructive.
