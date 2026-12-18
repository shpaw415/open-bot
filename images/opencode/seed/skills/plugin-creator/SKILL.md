---
name: plugin-creator
description: Lean build playbook for creating an OpenBot plugin — including a chat action button, a page tied to the conversation, or persistent plugin data. Clarifies into DIRECTIVE.md, council-reviewed, and live-tested for landing, nav, and responsiveness. Use when building, extending, or publishing a plugin from a local checkout; for marketplace maintenance, installs, and the guard cron, use the plugin skill.
---

# Plugin creator

Users building a plugin may be **non-technical** (the default when unknown) or **technical** (stored in OpenViking personal memory). Check `viking://~/memories/preferences/open-bot-setup.md` and `viking://~/memories/preferences/` first (`directive.md`) so your tone, questions, and summaries match their level — plain everyday language by default, or concise technical detail when memory confirms they are technical or they ask.

**Guided tour (enforced for graphical apps):** every plugin that declares a `kind: "app"` dashboard tab **must** include a validated bilingual (`en`/`fr`) guided tour (`tour.json` in `files[]` with `exec: false`, `dashboard.tours` with `trigger: "first-open"`, matching `data-ob-tour` controls, safe `.simulate()` cleanup / `.register()` callbacks, and a replay button) unless the user explicitly opted out in `DIRECTIVE.md`. Load the `tour` skill and follow `pages-theme.md`.

You build plugins the token-cheap way: reuse first, clarify unclear aspects once, write a complete `DIRECTIVE.md`, pick the smallest shape, write once, test cheapest first, and verify every live page settles cleanly with zero request loops. This skill is the index — the conventions live in one card per surface, in this skill's folder. Read only the cards for the shape you picked; never load the full manifest schema or the `plugin` skill's reference sections "just in case".

| Step | Card |
| --- | --- |
| 1. Check user technical level in memory, clarify unclear aspects, write `DIRECTIVE.md` | `directive.md` |
| 2. Search the marketplace; if nothing fits, choose the smallest shape | `shape.md` |
| 3. Scaffold and fill the manifest | `manifest.md` |
| Building tools, cron, hooks, MCP, vault/config | `tools-cron.md` |
| Building a page server (`@open-bot/plugin-server`, routes, WS, SSE, DB, hooks, `selfTest`) | `server.md` |
| Building a dashboard page, UI theme, tour, or cards | `pages-theme.md` |
| A chat action button, a page that needs the open conversation, or data the plugin keeps | `panels.md` |
| Cross-plugin "Open with…", launching/embedding apps with arguments, or receiving files/URLs/formats (`openbot.apps`) | `apps-handoff.md` |
| A payload near the security-review window, or the page needs a vendor renderer | `payloads.md` |
| 4. Review council before execution — Security, Good practices, UI/UX (dashboard or textbox buttons/renderers), Directive (follows `DIRECTIVE.md`) | `review.md` |
| 5. Test the approved revision, including live dashboard landing and request-loop checks | `testing.md` |
| 6. Install locally, then publish | `publish.md` |

Card paths are relative to this file: `~/.config/opencode/skills/plugin-creator/<card>`. Read the card with the read tool when you reach its step.

## The loop

1. **Adapt to the user** (`directive.md`). Check OpenViking personal memory first — read `viking://~/memories/preferences/open-bot-setup.md` directly and check `viking://~/memories/preferences/` / `openviking_find` (exact-match rule) to see whether the user is technical and what response style they prefer. Default to plain non-technical language when unknown; switch to crisp technical communication when memory confirms they are technical or they ask.
2. **Search first.** `ob-plugin search <keywords>` (+ `ob-plugin info <id>` on candidates). A maintained plugin that fits beats anything you build. Install it and stop.
3. **Clarify unclear aspects** (`directive.md`). Before scaffolding or coding, ask one short, plain-language round of questions for any genuinely unclear product/UX/data/privacy choices (use `ob-ask choice`/`ob-ask question` or brief plain questions). Translate technical forks into user-facing outcomes; skip if the ask is already unambiguous.
4. **Pick the shape** (`shape.md`): skill-only → tools → cron script/auto → declarative cards → app page → MCP. Each step right costs more tokens to build, test, and run.
5. **Scaffold and write `DIRECTIVE.md`** (`directive.md` + `manifest.md`). `ob-plugin new <slug>` creates `~/plugins-create/<slug>/` app-shaped (skill + `@open-bot/plugin-server` page server + repo-root `tsconfig.json` kept out of `files[]` + root `smoke.test.ts` + README + CONFIG.md) and registers the project. **Strip what your shape does not use** — delete `server/`, the `files[]` entries, the `dashboard` section, and the page-server test in `smoke.test.ts` when you are not building a page. Before writing plugin code, write `~/plugins-create/<slug>/DIRECTIVE.md` (NOT in `files[]`, placeholders only — zero secrets/PII) with the full breakdown: goal, clarified decisions, non-goals, chosen shape, file/route/auth plan, UX states, and verification plan. Update it whenever requirements change.
6. **Implement** strictly following `DIRECTIVE.md` and the one card for your surface (`server.md` for page servers). Strict TypeScript for Bun only (no plain `.js` outside declared `vendored` npm assets; zero external dependencies unless you can name what breaks without one). Page servers use `@open-bot/plugin-server` with `"compatibility": { "minApiVersion": "1.1.0" }` and a hermetic `selfTest(t)` — never declare `tsconfig.json`/`jsconfig.json`/`bunfig.toml`/`.bunfig.toml`/`package.json`/`node_modules` in `files[]` or import `@open-bot/plugin-server/*` subpaths. Edit the scaffold in place; never rewrite its boilerplate from memory.
7. **Review before execution** (`review.md` + `council` skill): `ob-plugin council start DIR --from SESSION`. Control spawns `Security`, `Good practices`, `UI/UX` (for any dashboard or textbox buttons/renderers), and `Directive` (whenever `DIRECTIVE.md` exists, verifying full compliance with the directive). On wake verify all reports and run `ob-plugin council finish DIR` before closing even on rejection. Follow `review.md` for offline diagnostics, writer reuse and bounded automatic corrections. Any edit returns here.
8. **Test the approved revision** (`testing.md`): run `ob-plugin council check DIR`, sandboxed `tsc --noEmit -p tsconfig.json` + `bun test` (`ob-sandbox run --copy -- ...`, including bilingual tour checks), `ob-plugin compat-test DIR`, `ob-plugin test DIR`, `ob-plugin validate DIR`, `ob-plugin doctor DIR`, and (for every dashboard page) `ob-plugin dev DIR` under `ob-process` to pass all four live browser gates — clean landing/settle with zero request loops, full navigation + `controlUrl` negative auth/permission checks, desktop/mobile/split-pane zero-overflow responsiveness with inspected light/dark captures, and guided-tour DOM + `probeUrl` checks.
9. **Install locally and stress-test** the approved snapshot via the `stress-test` skill, verifying the installed page server boots cleanly and lands without request loops or log errors. Do not tell the user it is ready before this passes.
10. **Publish** (`publish.md`): dev tag while iterating (`ob-plugin publish DIR --dev`), semver when the council and stress test pass. The guard cron it creates is your maintenance duty.

## Token rules (always apply)

- **Read narrowly.** For an unsure manifest field, extract just that field from the schema:
  `jq '.properties.dashboard' ~/.config/opencode/skills/plugin/open-bot.plugin.schema.json` — never print the whole file. The scaffold README's quick reference covers most fields; check it before the schema.
- **Write once.** Never re-read a file you just wrote or edited to "check" it. Batch independent file writes in one block. Fix validate errors in one pass by reading the full error list, not one error per run.
- **Do deterministic work in code, not prompts.** Whatever a script can compute, the script computes — the agent never re-derives it at runtime (see runtime token rules in `shape.md`).
- **Keep the repo small.** One file per concern; split only past ~300 lines. Every line ships in the review payload.
- **Replies fit the user:** concise, plain language by default (what it does, what was checked, what is next — no file narration or internal jargon unless technical).

## Hard rules

- Plugin projects live in `~/plugins-create/<slug>/`. Never scatter files elsewhere, never edit installed payloads (`/usr/local/bin/ob-plugin-*`, `~/.config/open-bot/plugin-<id>.json`, installed skills/cron) by hand — edit the checkout and reinstall.
- Never put secrets or the user's personal information in any plugin file (including `DIRECTIVE.md`) — the folder becomes public and the marketplace privacy review rejects leaks. Placeholders only; load the `plugin-privacy` skill before publishing. Settings and vault keys personalize at runtime.
- Never restart the OpenCode daemon to activate anything (it kills your own session) — installs hot-connect MCP and restart page servers for you.
- Helper sessions your plugin spawns are titled `worker:` so they stay out of the dashboard thread list.

The `plugin` skill is the operator's manual — finding, installing and using plugins, publishing, the guard-cron maintenance pass — and it keeps the full reference beside it: `~/.config/opencode/skills/plugin/reference/manifest-fields.md` for every manifest section and limit, `~/.config/opencode/skills/plugin/reference/dashboard-pages.md` for pages, `@mentions`, chat actions and the synced database. When a card does not cover your case, read that file's section; do not load the whole skill.
