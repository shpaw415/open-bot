# Manifest: fill only what your shape uses

The scaffold writes `open-bot.plugin.json` for you; edit it in place. Unknown fields are rejected, so when a field is unsure, check in this order — each step is cheaper than the next:

1. The **scaffold README** in your plugin root has a one-line reference for every section. Read that section's line first.
2. Extract just the field from the schema:
   `jq '.properties.<section>' ~/.config/opencode/skills/plugin/open-bot.plugin.schema.json`
   Field `description`s in the schema carry the real contract (prefix stripping, caps, formats).
3. Only then read that section of the `plugin` skill's reference: `~/.config/opencode/skills/plugin/reference/manifest-fields.md`.

## Field discipline

- **`id` / `name` / `description`**: `id` is the permanent slug (matches the folder and repo name). The description is written for the person picking the plugin in search results — what it does, one sentence.
- **`version`**: semver (`1.0.0`) for stable, a short tag (`beta-1`) while iterating on the dev channel. The git release tag is `v<version>` and must match at publish time.
- **`skills[]`**: `{name, description, body, group?}`. `description` is the load trigger — write *when to load this*, because the agent picks skills by it. Keep `body` a lean procedure (see `shape.md`).
- **`tools[]`** vs **`files[]`**: small scripts inline in `tools[]` `{name, content, exec}` install as `/usr/local/bin/ob-plugin-<id>-<name>`. Anything larger, or any file the page server needs, goes in `files[]` `{name, source, exec}` as a real repo file (installed under the same `ob-plugin-<id>-<name>` name). Every file your server or frontend references must be declared — an undeclared file simply does not ship. A file that is an **unmodified file of a published npm package version** (a vendor renderer) may add `vendored: {name, version, path}` — the npm package, one exact version, the file inside it; proven against the npm registry, it leaves the review windows (`payloads.md`).
- **`configs[]`**: give every setting a `type` (`string` default, `bool`, `number`, `enum` + `options[]`, `secret`) so the dashboard renders a proper input and validates. A setting the plugin can default sensibly *must* have a default — the missing-config path is a test case, not an error state.
- **`permissions`**: request the minimum. `vaultCreate` for slugs the plugin owns (fill with `ob-plugin vault <id> SLUG=value`), `vaultRead` for the user's existing keys (only the user fills those). `notifications: true` only if something must reach the dashboard unprompted. Every permission shows in the install consent — each extra one costs trust and review scrutiny.
- **`personas[]`**: `{name, instruction, skills?, mcp?}`. Scope the persona to what it should use (`skills`/`mcp` allowlists) — a scoped persona is cheaper per thread than an unrestricted one. Keep the instruction one or two sentences; the persona's *procedure* belongs in a skill.
- **`textbox` / `opencode.agents` / `agentTools`**: reach for these only when the ask names them. New agent names cannot reuse built-ins. `agentsMd` is standing prompt text paid by every thread — see `shape.md`.
- **`dashboard`**: see `pages-theme.md`. If there is no dashboard, the whole section stays out. Two knobs live on `dashboard.pages`: `alwaysOn: true` keeps the server running whenever the desktop is up (a slow boot, or a public endpoint that must answer at once) and `startTimeoutSeconds` (default 30) is how long a boot may take. Without them the server is lazy — the first request starts it and five idle minutes stop it. `dashboard.actions` (chat buttons that open a page beside the conversation), the `window.openbot` context they give the page, and `dashboard.database` (the plugin's synced SQLite) are in `panels.md`.

## CONFIG.md

Whenever you declare `configs[]` or vault keys, replace the scaffold's placeholder CONFIG.md with the real walkthrough: what the plugin needs, each setting and what to ask the user, each vault slug and where the user gets the key, the ask → fill → verify order, and how to prove it works. `ob-plugin doctor` warns while the placeholder text is still there. Never write a real secret value or real personal data into it — it ships publicly and the security reviewer reads it.

## Validate early, once

Run `ob-plugin validate ~/plugins-create/<slug>` right after the manifest edit, before writing payloads (adjust `files[]` as files land). When it lists several issues, fix all of them in one edit pass, then re-run — never fix one, re-run, fix one. It also prints the size budget first (each declared file against the 1,000,000-char per-file and 2,000,000-char total review windows, the 8 MB bundle cap), before any build: read it before inlining a vendor bundle (`payloads.md`).
