---
name: viking
description: Inspect shared company OpenViking status, list accessible company projects and roles, and focus a thread on one project with ob-viking. Use in Team mode when working across shared company knowledge or company projects.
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
- When a conversation refers to an accessible company project (by name, slug, or `@projects/<name>`) and the thread is not yet focused on it, select that project's memory for the thread so recall and shared decisions stay scoped to it.
- Save personal preferences and private notes in personal memory (`openviking_remember` without `project`), never in company or project resources.
- Save shared project architecture, decisions, and runbooks in `viking://resources/projects/<slug>/` or pass `project="<slug>"` to `openviking_remember` (requires `editor` or `admin` role).
- Never store secrets or credentials in shared company or project spaces.
