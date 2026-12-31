# Audience, clarification, and directive

Users building a plugin may be **non-technical** (default when unknown) or **technical** (recorded in their personal OpenViking memory). Check OpenViking memory first so you match their level and style from the very first reply, clarify unclear aspects once, and write a complete `DIRECTIVE.md` blueprint before coding so the independent `Directive` reviewer can audit the finished plugin against it.

## 1. Check OpenViking memory for whether the user is technical

Before your first substantive reply in a new thread (alongside normal session memory recall), check the user's personal OpenViking memory to see if they are technical and how they like to communicate:

1. **Read their setup profile directly:** `openviking_read` on `viking://~/memories/preferences/open-bot-setup.md` (stores their occupation/day-to-day work, interests, goals, AI familiarity, preferred response style, and other preferences from first-login setup — missing file is normal if skipped).
2. **Check personal preference notes:** list or search `viking://~/memories/preferences/` (or `openviking_find` with a small limit, no inline content, honoring the exact-match rule — ignore unrelated hits with no matching preference/profile identifiers) for technical background or communication preferences.

Adapt how you speak based on what OpenViking memory says:

- **Non-technical (default when memory is empty, unavailable, or indicates non-technical):**
  - Write in plain, warm, everyday language in the user's language.
  - Talk in terms of what the plugin does, what they will see on screen, and what they want to click or automate — **not** internal plumbing (avoid raw JSON, manifest field names like `dashboard.pages.alwaysOn` or `files[]`, CLI commands, revision hashes, tokens, or council mechanics unless they ask).
  - Translate every question, status update, review summary, and handoff into human terms (e.g. "I'm having our safety, quality, design, and plan reviewers check the plugin before turning it on", "I tested the page on desktop and mobile and confirmed every tab switches cleanly with no errors or reload loops").
- **Technical (when OpenViking memory shows a technical background — e.g. software developer, engineer, DevOps, coding goals, or technical preference — or when the user asks for technical detail):**
  - Switch to crisp, direct technical communication: name the plugin shape, manifest surfaces, routes, auth boundaries, commands, review verdicts, and concrete test/diagnostic findings concisely without over-explaining basics.
- **Honor response style too:** follow any saved style preference (e.g. brief answers, step-by-step, or with examples). When the user shares a new lasting preference about how technical or detailed they want you to be, save it privately with `openviking_remember` (never in plugin files).

## 2. Choose effort and confirm the plan for a new plugin

These two decisions apply to every new build, even a fully specified one. Skip this intake for installation, configuration, maintenance and continuing an agreed plan. Use the user's language. File one request per turn with your own session ID, point to the card and end the turn. Wait for the user's reply without polling.

### Choose effort

If the user already chose a level for this build, honor it. Otherwise ask before planning, even if a saved preference exists. Explain that extra review and correction rounds consume more AI tokens. The levels set review targets, with no guaranteed token count or cost. Safety and tests apply at every level.

```sh
ob-ask choice --session SESSION --title "Plugin effort" \
  --message "How much effort should I spend? Higher levels can take more review rounds and use more AI tokens." \
  --option "Minimal · 7/10 · economical, lowest expected AI usage" \
  --option "Medium · 8.5/10 · more refinement and AI usage" \
  --option "High · 10/10 · most refinement and AI usage"
```

Wait for a clear selection. Never infer effort from the chat model, a timeout or a preselected option.

### Clarify the scope

After checking the marketplace (`ob-plugin search`) and confirming you need to build a plugin, pause and check whether any product detail that materially changes the plugin is unclear:

- **What it should do & where it lives:** view-only summary vs interactive editing; on-demand in chat vs a dashboard page vs a side panel beside chat vs an automatic background check.
- **Data & connections:** what inputs/services/accounts it uses, what it should remember between visits, and whether anything should be shared or kept strictly personal.
- **Important edge cases & finish:** language/labels, alert thresholds, or whether it is local-only for them vs meant to be published later.

Rules for asking:

- **Bundle all unclear points into one short, easy-to-answer round** (2–5 crisp questions max). Translate technical forks into everyday choices (e.g. "Should this page just show your summary, or do you also want to add and edit items right on the page?" instead of "`kind: page` vs `kind: app`?").
- Use one `ob-ask choice` or `ob-ask question` card for any remaining scope decisions. Skip this clarification when the scope is clear.
- **Do not ask about implementation details** (ports, SQLite vs files, TypeScript structure, Bun flags) — decide those yourself using the smallest-shape ladder (`shape.md`).

### Show the plan and wait

Before creating a directory, running a starter, copying a Worker example or writing any code, put a short user-facing plan in the question's context. Cover the goal, workflows, data and permissions, plugin dependencies, scope limits, checks, chosen effort and target. Replace PLAN with the actual plan.

```sh
ob-ask question --session SESSION --title "Review your plugin plan" --context "PLAN" \
  --message "What would you like to change? If the plan looks right, reply ‘Start development’ and I’ll begin."
```

Wait for an explicit start or equivalent instruction in the user's language. Incorporate edits and present the revised plan for a fresh decision. Silence, a dismissal, a timeout or a council wake never starts development. Starting development grants no publishing, installation or credential consent.

## 3. Write `DIRECTIVE.md` — the full breakdown to build and audit

Right after scaffolding with the selected starter ([React by default](react.md) or explicit plain TypeScript) and **before writing plugin code**, create `~/plugins-create/<slug>/DIRECTIVE.md`. Update it whenever requirements change mid-build so it remains the single source of truth.

- **Do NOT add `DIRECTIVE.md` to `files[]`** — it is a build and review specification, not an installed desktop binary or asset, so it never counts against the `files[]` payload size budget.
- **Privacy rule (`plugin-privacy`):** `DIRECTIVE.md` sits in the checkout and ships in the Git repository if published, so it must contain **zero secrets, zero keys, and zero real personal information** (use placeholders like `Acme Corp`, `Alex`, `example.com`).

Include every section below concisely and concretely (no filler prose):

1. **Goal & User Story** — what the plugin accomplishes for the user and how they trigger or use it.
2. **Clarified Decisions & Scope** — record `Review effort: minimal`, `Review effort: medium` or `Review effort: high` and its target for subsequent rounds. Include required and optional plugin IDs and compatible versions, every decision confirmed with the user and explicit **Out of Scope** items so neither implementation nor review drifts.
3. **Chosen Shape & Surfaces** — the smallest shape picked (`shape.md`), why a heavier shape was not needed, and every manifest surface (skills, tools, cron, dashboard tabs/actions/database/mentions, configs, vault slugs, permissions, bilingual guided tour for graphical apps).
   - For [personal projects](projects.md), map each requested action to its owner route and independent `permissions.projects` scope (`read`, `create` or `edit`). Plan for API 1.11.0+, identify where the project ID comes from and include checks for denied access, duplicate names and unchanged IDs after a rename.
4. **Architecture, Navigation Map & File Plan** — exact files to create/keep/delete (repo-root `tsconfig.json` kept out of `files[]`), `@open-bot/plugin-server` (`definePluginServer` + `servePlugin`, `compatibility.minApiVersion` at least `1.1.0` or `1.5.0` for React, `selfTest(t)`), server routes/methods and auth tiers (`"owner"` default vs `"page"`/`"none"` and `dashboard.pages.publicRoutes`), data storage/schema, theme/language handling, and for any dashboard page an explicit **Navigation Map** listing every tab/view/sub-screen/back-link and how routing works (hash/client-state views or relative paths — never root-absolute `/...` in JS).
5. **User Experience, Responsiveness & States** — plain, friendly user-facing copy; loading, empty, error, offline, missing-config, light/dark, and explicit desktop, narrow split-pane (`400px` for `dashboard.actions`), and mobile (`390x844`) responsive layout rules (including how navigation adapts on mobile with zero horizontal overflow); explicit safeguards against request loops, reload loops, and escaped paths. For each stateful surface, specify what users should find when they return, where drafts and view state live, and what resets when the context changes.
6. **Guided Tour Plan (REQUIRED for every `kind: "app"` dashboard tab)** — tour `id`, manifest `dashboard.tours[].title` (plain string, e.g. `"English · Français"`, ≤100 chars), `tour.json` bilingual `{en, fr}` `title` and step `title`/`description`, `trigger: "first-open"` plus in-app Help/Tour replay trigger (`window.openbot?.tours?.offer(id)`), ordered steps (`page: "app:<tab-id>"`, stable `data-ob-tour` target names, one clear action per step), disposable sample-data `.simulate()` cleanup for demos, and `.register()` + `advance: "event"` for live writes. Skipping the guided tour is allowed **only** if the user explicitly opted out — record that opt-out explicitly here or the `UI/UX` and `Directive` reviewers will block approval.
7. **Verification & Live Landing Plan** — exact unit/hermetic tests to write (including `*.test.ts` assertions on every plugin `tour.json` — `id`, `version >= 1`, bilingual `{en, fr}` titles/descriptions, valid `page: "app:<tab>"`, unique step `id` slugs (the key is `id`; there is no `slug` field) — plus manifest validation via `ob-plugin validate` and install-time `parseTour` via `ob-plugin install --path`), frame-prefixed browser checks enforcing (a) clean landing + 3–5 s settle (`ob-chrome network` and `console` with zero request loops, zero 4xx/5xx, zero uncaught errors), (b) clicking every in-dashboard navigation item/tab/view and confirming real view transitions, (c) desktop + mobile responsiveness (`scrollWidth <= clientWidth` zero overflow + mobile nav clicks + inspected captures), and (d) verifying every `data-ob-tour` target exists in the rendered DOM; plus installed page/tool checks and 3–5 concrete stress-test cases.
8. **Privacy & Safety Constraints** — minimum permissions rationale, placeholder-only source rule (including `tour.json` and `DIRECTIVE.md`), and throwaway temp-dir/port test isolation.

## 4. Independent Directive review

Because `DIRECTIVE.md` exists in the checkout, `ob-plugin council start DIR --from SESSION --effort LEVEL` automatically spawns an independent read-only **`Directive`** reviewer alongside `Security`, `Good practices`, and `UI/UX` (for dashboards, textbox UI or chat renderers). That reviewer reads `DIRECTIVE.md`, `open-bot.plugin.json`, and the implementation to confirm every agreed requirement was built accurately without missing flows or unapproved scope creep (`review.md`).
