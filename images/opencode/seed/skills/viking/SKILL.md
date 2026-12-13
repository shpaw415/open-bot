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

Focus the current thread on one company project (biases recall and prompt guidance toward that project):

```sh
ob-viking use <slug> --session <your-session-id>
ob-viking use none --session <your-session-id>
```

Rules:
- Save personal preferences and private notes in personal memory (`openviking_remember` without `project`), never in company or project resources.
- Save shared project architecture, decisions, and runbooks in `viking://resources/projects/<slug>/` or pass `project="<slug>"` to `openviking_remember` (requires `editor` or `admin` role).
- Never store secrets or credentials in shared company or project spaces.
