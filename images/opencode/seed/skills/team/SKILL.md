---
name: team
description: In Team mode, load this skill before using shared projects, company memory and skills, Team Packs, or admin-managed providers and quotas.
---

# Team mode

Use this guide when AGENTS.md says Team mode is enabled. For delegation to AI personas, follow the council rules in AGENTS.md in either mode. Stay within the active persona's skill scope and the signed-in user's permissions.

## Shared files

Run `ob-project list` and use the exact project path under `~/workspace/shared/<slug>`. Check that the shared folder is mounted before working there. If access is missing or the mount is pending, explain that and ask the workspace admin for help. Never create a local replacement at the same path.

Changes are visible to other members. Confirm the intended destination and what will be shared before publishing private material. Respect viewer and archived projects as read-only. The `project` skill manages personal folder entries. Workspace admins manage shared projects and access from the dashboard.

## Company memory and shared skills

Shared OpenViking is optional, even with shared files. Load `viking` and run `ob-viking status --session SESSION` using the current session ID. When shared memory is active, use `ob-viking projects` to check access and `ob-viking use SLUG --session SESSION` to focus this thread. Clear focus with `ob-viking use none --session SESSION` when leaving the project.

Keep private notes and preferences personal. Save only intended team knowledge to the authorized project or company space. Never share credentials. For shared skills, load `skill` and use `ob-skill list --scope project --project SLUG` or `ob-skill list --scope company`. Check write access before saving.

## Team Packs

Load `pack` for managed personas, plugins, shared databases, groups, access and releases. Use `ob-pack list` for visible packs and `ob-pack status` to verify sync. For creation or changes, follow the pack skill's questions, preview and approval flow before acting. Only admin desktops can apply changes. To query, write, or watch live updates on a pack-level shared SQLite database (`resources.databases`), load `db` and use `ob-db`.

## Providers and limits

The admin manages shared provider keys, model and watchdog locks, quotas and desktop limits under **Admin → Team**. For `team_locked`, explain which setting the admin controls. Never request a shared key or bypass a lock. Voice and language preferences and plugin-specific keys remain personal.
