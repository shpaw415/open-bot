---
name: pack
description: Inspect Team Packs, managed personas, shared plugin databases and sync; on admin desktops manage packs, groups, access and releases with ob-pack.
---

## Ask before creating a pack

“I want to create a pack for my team” starts a conversation. Ask in the user's language with `ob-ask question --session SESSION --title 'Team Pack' --message 'What should this pack help your team do, and what would you like to call it?'` Then end the turn and wait. Do not create a placeholder or inspect the desktop to decide for them.

Ask only for missing choices, one question per turn. Ask which personas, plugins or other resources to include, offering an empty draft or suggestions if helpful. Installed items are options, never selections. Never invent a persona, transfer ownership or add a plugin without explicit agreement. If sharing is requested, clarify recipients, installation mode and any shared data scope. Otherwise leave it unassigned. A request for suggestions authorizes a proposal only.

Once clear, summarize the chosen name, exact contents (including any new persona's role and instructions) and what will happen next. Even a fully specified or empty draft requires `ob-ask confirm` via the preview below. Approval creates that draft only. Stop on refusal or expiry. Never use the dashboard to skip a question.

## Commands

Use `ob-pack list`, `ob-pack status` (current version, users and source IDs), `ob-pack info ID` and `ob-pack audit` for read-only discovery. Non-admin desktops are read-only, including dashboard managers. Only show resources available to this user. Never include credentials in pack content.

On admin desktops use `ob-pack apply FILE` (or `-` for stdin) with one JSON object and the current numeric catalog `version` from the reviewed list. Do not replay writes on lost replies; read back. Before access changes, distribution, rollback or deletion, summarize the exact change, dependencies, data scope and audience via `ob-ask confirm` and stop until approved. Recheck version before sending. Use status to distinguish pending wake from success.

Run `ob-pack preview FILE` first. When it returns a context use `ob-ask confirm --session SESSION --title 'Team Packs' --message 'Describe the actual change and recipients here' --context "$context"` with that exact context. End the turn. Only after approval run `ob-pack apply FILE QUESTION_ID` with the ID in the ob-answer marker. A changed request or version requires a new preview. If confirmation is false use `ob-pack apply FILE`.

- `{"op":"create","version":0,"name":"Accounting"}` returns `changed` (pack ID). Every edit op (`create`, `save`, `snapshot`, `assign`, `publish`, `rollback`, `delete`, `group`, `creators`, `transfer`, `import`) requires the current numeric catalog `version` from `ob-pack list` or `ob-pack status`. For `group` supply name and members (user IDs), and id to replace. `creators` replaces the authorized creator list via members.
- `snapshot` with `id`, `version`, and `source` (an installed plugin ID **or** a reviewed checkout path under `/home/agent/plugins-create/<slug>`, or `{"path":"..."}`) freezes a local release or pins a marketplace version while preserving existing `scope`, `groupId`, and valid `settings` on that pack plugin. `transfer` uses a personal persona ID. Both edit the draft. Check auto-publish first.
- `ob-pack export ID` prints an archive with draft and frozen snapshots. Use `import` with both fields and destination IDs to create, `save` with id and complete draft to edit. Keep stable item IDs. Draft contains name, description, priority, essential, allowCopies, allowAdditions, dependencies (IDs), personas (name, instruction, optional skills and mcp), plugins (id, version, optional snapshot, scope personal/group/pack/organization, groupId for group), resources (skills, mcp, agentsMd, cron, tours, documents, projectGrants, databases, defaults). Example resources: `{"documents":[{"name":"Guide.md","mode":"managed","content":"Welcome"}]}`.
- Pack-level shared SQLite databases live under `resources.databases[]` (`id`, optional `name`/`description`, `scope`: `pack` default / `group` with `groupId` / `organization`, optional `plugins` allowlist, and `schema: {tables:[...]}`). Use `ob-db` (`db` skill) to query, write, pull change logs, and watch live updates on published pack databases.
- `assign` with id and full targets (`*`, `user:ID`, `group:ID`, `project:ID`), mode required/recommended/available, optional editors, managers, discoverable, auto and inherit (approved dependency IDs). Add a requested user to targets to approve.
- Plugin `settings` takes non-secret fields like `{"city":{"mode":"default","value":"Paris"}}`. Use `enforced` to lock a value. Omit personal fields.
- To publish a document into shared OpenViking, use `mode:"knowledge"` and a projectId listed in projectGrants. This distributes the document to the entire destination project, including its independent members, on full publication. Organization cron jobs take `scope:"organization"`, executionUserId and optional recipients (assigned member IDs).
- `publish` with id, optional trial (group ID); `promote` with id; `rollback` with id and numeric revision; `delete` with id. `sync` optionally takes userId, otherwise retries everyone.
