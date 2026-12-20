---
name: viking
description: Import local files or repositories into OpenViking, manage shared company projects with ob-viking, and diagnose memory/search failures via /api/viking/health. Use to add a file, directory or repo to memory, in Team mode for company/project memory, or when memory search fails.
---

# Shared company OpenViking

When an admin enables Shared OpenViking in Team mode, this desktop shares one
OpenViking instance with the company while keeping your personal memory private:

- Personal memory & sessions: `viking://~/memories/` (private to you; `openviking_remember` without `project` saves here).
- Company-wide shared resources: `viking://resources/company/` (readable by all employees; writable by admins or per company policy).
- Company projects: `viking://resources/projects/<slug>/` (isolated per project; access depends on your project role: `viewer`, `editor`, or `admin`).
- Shared skills: `viking://agent/skills/` (company) and per-project skills, managed with `ob-skill <list|get|save|rename|delete> ... --scope company|project --project SLUG`.

Inspect shared status and accessible projects:

```sh
ob-viking status --session <your-session-id>
ob-viking projects
```

Focus the current thread on one company project whenever the conversation refers to that project (biases recall and prompt guidance toward that project; you can use either the `openviking_select_project` MCP tool or `ob-viking`):

```sh
ob-viking use <slug> --session <your-session-id>
ob-viking use none --session <your-session-id>
```

Or via MCP:
- `openviking_list_projects()` to list accessible projects and slugs
- `openviking_select_project(session_id="<your-session-id>", project="<slug>")` (or `project="none"` to clear)
- `openviking_recall(query="...", project="<slug>")` to bias an immediate recall toward a specific project

Rules:
- When a conversation refers to an accessible company project (by name, slug, or `@projects/<name>`) and the thread is not yet focused on it, select that project's memory for the thread so recall and shared decisions stay scoped to it. Clear project focus (`ob-viking use none --session <id>` or `openviking_select_project(..., project="none")`) whenever the conversation clearly moves away from that project back to personal or unrelated topics.
- Save personal preferences and private notes in personal memory (`openviking_remember` without `project`), never in company or project resources.
- Save shared project architecture, decisions, and runbooks in `viking://resources/projects/<slug>/` or pass `project="<slug>"` to `openviking_remember` (requires `editor` or `admin` role). Never silently publish tentative or personal remarks into team-visible spaces unless clearly intended for the team. If the user asks to save to a project where their role is `viewer` (read-only), explain plainly that they have read-only access to that shared project and offer to save the note in their private memory instead.
- Never store secrets or credentials in shared company or project spaces.

## Importing files, directories and repositories

On the shared OpenViking gateway, import a local file with `openviking_add_resource` in three steps. Personal desktops connect directly to OpenViking and may have different limits.

1. Call `openviking_add_resource(path="/abs/file.pdf")` with the local `path` alone (optionally `to=` a `viking://` target, e.g. under `viking://resources/projects/<slug>/`). It answers an upload URL, it does not ingest anything yet.
2. POST the bytes there: `curl -sS -F file=@/abs/file.pdf "<upload URL>"`. The file is ingested automatically; there is no second call. The URL expires after 10 minutes. The entire multipart request must fit within 140 MiB, including form headers. On HTTP 413, split or compress the file.
3. Read it back with `openviking_read` (or `openviking_find`) to confirm.

A directory or repository cannot be uploaded as is. Archive it first and import the archive (`tar czf /tmp/docs.tgz -C /path/to dir`), or add its files one by one. For a Git repository, clone it locally (`git clone --depth 1 <url> /tmp/repo`), export the tracked files with `git -C /tmp/repo archive --format=tar.gz -o /tmp/repo.tgz HEAD`, and import that archive. This excludes the Git history and untracked files.

Never pass `add_type` (`git`, `local`, `url`) to `openviking_add_resource`: it is only for Connector sources and fails with "requires the Connector integration" when that integration is disabled. A plain http(s) URL as `path` needs no `add_type`.

## Diagnosing search or memory errors

When `openviking_find`, `openviking_search`, `openviking_remember`, or `openviking_forget` fails (e.g. `401` or `-32001` timeout) while `ob-skill get` still works, query the health endpoint **once** instead of retrying in a loop:

```sh
curl -s --max-time 30 -H "Authorization: Bearer $OPEN_BOT_LLM_TOKEN" \
  "${OPEN_BOT_CONTROL_URL:-http://open-bot:8787}/api/viking/health"
```

This returns one JSON line of verdicts and backend names (repeating within 15 s returns `cached: true`). `embeddingProvider` and `vlmBackend` show which credentials search needs (`ob-skill` needs neither, which is why it keeps working). Note that an `ok` on an empty collection only proves the search path, not the upstream credential.

Translate `semantic.state` into plain language for the user (never retry credential/auth failures in a loop, and never expose internal terms like "OpenViking" or "embedding credential" to everyday users):
- `auth` — Tell the user plainly once in the conversation (don't repeat on every turn unless they ask) that their memory service lost its connection and ask them to put their desktop to sleep and start it again — **Sleep (Mettre en veille)** → **Start desktop (Démarrer l’environnement)** (or **Démarrer** on the Desktop tab / mobile drawer; use exact French labels directly in French; you cannot restart it yourself).
- `upstream_credential` — Tell the user plainly once in the conversation (don't repeat on every turn unless they ask) that their memory search key isn't working: in personal mode, ask them to update it under **Settings (Paramètres) → Memory (Mémoire)** (use **Paramètres → Mémoire** directly in French; mention **API Keys (Clés API)** fallback only if they ask); in shared Team mode, ask them to have their workspace administrator update the shared memory search key.
- `upstream` / `slow` / `unavailable` (or if the health check itself fails, times out, or returns `ok` on an empty collection despite a live search error) — Proceed without memory if you can answer completely without it (keep transient hiccups silent when the answer is unaffected); mention plainly that past memory is temporarily unavailable only if the request actually depended on it. If the user explicitly asked to remember or forget something and the call failed, never pretend it succeeded — tell them plainly it couldn't be saved or removed right now.
