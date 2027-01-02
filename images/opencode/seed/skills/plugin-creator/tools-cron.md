# Tools, cron, hooks, MCP, vault

## Tools

- Write tools in strict TypeScript with a `#!/usr/bin/env bun` shebang. Bun runs `.ts` natively on the desktop.
- One verb per invocation (`<tool> list`, `<tool> add ...`) with `--help` printing usage in one screen — the help text *is* the agent-facing doc, so the skill body does not repeat it.
- Output: exactly one compact JSON line on stdout (`{ok: true, ...}` on success, `{error: "what and why"}` on failure, exit 1). Diagnostics and progress go to stderr. The agent parses stdout; prose there costs re-asks.
- **The tool owns its loops.** Paging, retries with backoff, multi-page extraction, click-next navigation, poll-until-ready: all of it runs inside the tool, bounded (page caps, deadlines), and the agent gets the final result in one call. Never ship a tool that only fetches "one page/item" and expects the agent to call it N times — that spends N agent steps on a `for` loop. If the full result can be large, the tool writes it to a file and prints `{ok: true, file, count}`.
- Validate inputs up front and fail loudly with the fix in the error string ("unknown id X — run `<tool> list`"). Never silently coerce.
- Read settings and vault values fresh from `~/.config/open-bot/plugin-<id>.json` on each run (`vault.<slug>` = `{apiKey, accountId, baseUrl}`) — the control plane regenerates it (key rotations arrive on their own), so never edit it and never cache secrets across runs.
- **Declare companion plugins.** When calling another plugin's CLI (`ob-plugin-<other>-*`), include its ID and compatible version in [the manifest](manifest.md). Use `dependencies` for a required command and `optionalDependencies` only with a working fallback. Check availability first (`command -v` or `Bun.which`). If missing, explain how to install the required provider or use the optional fallback. `Bun.spawnSync` **throws ENOENT** on a missing binary. Test with the companion absent.
- Prefer the desktop's built-in `ob-*` CLIs (`ob-media`, `ob-report`, `ob-system1`, `ob-api-key`, `ob-db` for Team Pack shared SQLite DBs, and `ob-plugin modal|fab|presence|notify`) over bundling equivalent code or keys; handle their error JSON gracefully and never print tokens.

## Owner approval for CLI calls and automations

Use one approval path for a desktop plugin's CLI, scheduled jobs and lifecycle hooks. For example, a command and a nightly job that prepare the same customer reply should produce one review card. Keep installation, configuration, secret access and marketplace release consent separate.

**Check support before submitting.** Default to the shared `actionRequests` API when the installed schema, server SDK and host support the declared action. Desktop API 1.13.0 lacks this capability. Never invent manifest fields, SDK calls or CLI flags.

**Older hosts.** Only when support is known to be absent, keep explicit owner confirmation of the exact draft inside the plugin. A CLI can obtain an owner token, so a token alone cannot prove that decision. If the plugin cannot verify owner confirmation, support is uncertain or permission was denied, keep the draft blocked. Never switch flows after submitting a request.

1. **Prepare once.** Persist a stable operation ID before submission. Route the command or automation through the installed plugin's private server. Bind the request to the exact account, action, targets, revision, full values and any media bytes. Reuse the ID for the same operation across triggers. After a lost response, read status by that ID. If status is unknown, stop without resubmitting.
2. **Return pending.** After registration, a CLI can return `{"ok":true,"status":"pending"}`. Teach the calling skill to point the user to the card and report that approval is pending. Finish the job without polling or waking an agent for approval. Keep unchanged `auto` runs silent. Never expose private inputs, tokens or grants in output.
3. **Execute once.** Only the owner's explicit action on the protected **Notifications → Agent Requests** card can authorize the native flow. A schedule, `--yes`, an owner token, `ob-ask confirm`, a cron `[ob-ask]` answer, chat, voice or UI automation cannot. Only the reserved server handler may atomically verify and consume the matching unexpired grant immediately before execution. Report completion only after verifying the result.
4. **Stop safely.** Invalidate before every edit, even if undone. Refusal or expiry ends the request. If execution may have succeeded, keep the outcome uncertain and reconcile it with the provider before any retry. Require proof the original attempt cannot still take effect and fresh owner approval before trying again.

Test both entry points with a fake provider. Cover duplicate and overlapping runs, a lost registration reply followed by another tick, edit and undo, refusal, expiry, and lost execution receipts. Verify zero effects before approval and exactly one for the approved revision.

## Cron: script over prompt, always

A prompt job pays a full agent turn on every fire — tokens *and* steps, including every "nothing happened" run. The script does the checking, looping, and extracting (curl/jq/CLIs); the agent is woken only for judgment. Declare `{name, everySeconds}` (60–31,536,000) or `{name, cronExpr}` (5-field, **UTC**); `message` is required for `prompt`, `both`, and `auto` (optional when `run: "script"`). Job names are stable identifiers — keep them short and prefixed by purpose.

- Pick the cheapest `run` mode, in this preference order:
  - `run: "script"` — the script (max 16k chars) runs and its output posts to the job thread; the agent never wakes. It posts on every fire, an empty run included ("The script finished with no output"), so a job that is usually quiet wants `auto`. Default for collectors, extractors, and checks with a mechanical outcome.
  - `run: "auto"` — like script, but a line starting with `[cron-agent]` wakes the agent with the output. Default for guards: the script filters and dedupes, the agent only sees the interesting case.
  - `run: "both"` — script output + `message`, agent always wakes. Only when interpretation is genuinely needed every fire (e.g. summarizing fresh content the script gathered).
  - `run: "prompt"` (no script) — the message *is* the job. Last resort: use it only when no part of the job can be decided mechanically. Before choosing it, name what the script could not check — if you cannot, write the script. The message is paid per fire, so keep it tight.
- **What runs.** Put checks, loops and filters in a strict TypeScript tool. Use `script` only to launch the installed command, for example `ob-plugin-<id>-check`. The command is fed to bash on stdin in `~/workspace`. For tools that read stdin use `< /dev/null` or a non-interactive flag. The scheduler waits 2 minutes and records a timeout without stopping the command. Use `ob-process` for longer work. Output is clipped at 12,000 characters. In `auto` the agent receives every line that does not start with the marker, so print the marker on a line of its own.
- **The silent-guard pattern** (this is how the marketplace `plugin:<id>:guard` job itself works — copy it): the script fetches the current items, diffs them against a seen-state file under `~/.open-bot/` (one line per item, including an `updatedAt`/head-sha so *changed* items re-fire), and:
  - prints **nothing at all** when there is nothing new or changed — `auto` then never wakes the agent and nothing posts to the thread;
  - prints `[cron-agent]` plus only the new/changed items otherwise;
  - updates the seen file only after every fetch succeeded — a failed check exits non-zero *before* the state advances, so items are not swallowed by an outage (the failure itself surfaces as the job's error notice, never as an agent wake).
- Scripts must be idempotent and safe to re-run back-to-back; a double fire must not corrupt state. A cron script has no thread screen of its own — keep it to HTTP/API/CLI/file work; page navigation loops belong in tools (above), and an `auto` wake hands the agent a screen when it truly needs one.

## Hooks

`hooks[]` (max 8; 20 runs/day/plugin, max 2 concurrent; `message` ≤2000 chars, `script` ≤16,000 chars and only allowed with `run: "script" | "both" | "auto"`) react to lifecycle events: `session.idle`, `thread.created`, `user.login`, `user.logout`, `user.online`, `user.offline`, `desktop.start`, `desktop.stop`, `plugin.enable`, `plugin.disable`, and `plugin.configChanged`. Worker threads never re-trigger hooks, so loops are impossible by design.

Pick the cheapest `run` mode:
- **`run: "endpoint"`** (cheapest when you have a page server): declare `"endpoint": "/openbot/hooks"` (required in manifest `hooks[]` — setting `endpoint` implies `run: "endpoint"` and must match `hooksEndpoint`, which defaults to `"/openbot/hooks"` in `definePluginServer`). Dispatches authenticated JSON `{ event, at, pluginId, presence, sessionId?, folder?, project? }` with dual page + owner tokens directly into `definePluginServer({ hooks: { ... } })` (`server.md`).
- **`run: "script"` / `"auto"`** launch a TypeScript tool as for cron. Read the JSON payload from `OPEN_BOT_EVENT` (`{ event, at, pluginId, presence, sessionId?, folder?, project? }`). In `auto`, emit `[cron-agent]` to wake a hidden `worker:` thread.
- **`run: "both"` / `"prompt"`**: runs a short cold instruction in a hidden `worker:` thread (last resort — keep `message` tight). If the handler inspects presence outside the hook payload, declare `permissions.presence: true` and call `ctx.openbot.user.presence()` (or `ob-plugin presence <id>` from CLI scripts).

## MCP

`opencode.mcp` (max 16 servers) maps server names to `{type: "local", command: [...]}` or `{type: "remote", url}` (optional `environment`/`headers`/`enabled`). Install merges the config **and hot-connects** into the running daemon — `connected` in the install output means the `<server>_*` tools work in new threads immediately. Local servers inherit the agent PATH unless the entry sets `environment.PATH`. Never restart OpenCode to activate MCP.

Only ship MCP when a real server is being wrapped — for your own logic, a CLI tool is cheaper (see `shape.md`). Block MCP per persona with the persona's `mcp` allowlist when a plugin's persona should not see every server.

## Vault and settings lifecycle

- **User-held secrets (`vaultCreate` or secret-typed `configs[]`):** load the `secret` skill and teach `CONFIG.md` / plugin skills to request them through the dashboard consent card (`ob-secret request --session SESSION --operation plugin.store --target plugin/<id> --source <slug|config/KEY>`, or `openbot.vault.request` from an app frame) — never ask for keys in chat and never pass user-supplied secrets to `ob-plugin vault`. For hands-free website keys follow the separate `secret` skill approval and stdin flow. Never put a browser key in command arguments.
- **Plugin/agent-generated secrets only:** `ob-plugin vault <id> SLUG=value [--account ACCOUNT] [--url URL]` stores a write-only secret that you generated/obtained yourself (survives disable/reinstall). Only the owner fills `vaultRead` slugs. For an empty slot, open the protected owner card with `ob-plugin configure ID --request vault/SLUG --session SESSION --json`. Legacy builds use Config Keys for shared providers and Plugins → Settings → Vault keys for plugin slots.
- Inspect/set non-secret settings with `ob-plugin settings <id> [key=value | key=]` and read the installed walkthrough with `ob-plugin guide <id>`. The behavior with a key or setting *unset* is a designed state: the tool prints one error line naming the slug and where to set it, and the skill tells the agent to offer the CONFIG.md walkthrough. Test this path (see `testing.md`).
