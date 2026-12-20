---
name: plugin
description: "Route OpenBot plugin tasks to one guide. Use when a task needs a capability or involves installs, setup, troubleshooting, updates, Desktop Mode, development, publishing or a [cron: …] plugin guard."
---

# Plugin directory

Open one guide under `~/.config/opencode/skills/plugin/`. Follow its next link only if needed.

| Using plugins | Path |
| --- | --- |
| Need a capability? Check existing tools and compare marketplace options | `find.md` |
| Installed but a tool, app or skill is missing? Check status and warnings | `status.md` |
| Install a release or local build, handle consent or check a pending receipt | `install.md` |
| Install says `human_only` or `unreviewed`? Inspect permissions and request a trust vote | `audit.md` |
| Setup failed, defaults need changing or a vault key is missing | `configure.md` |
| Upgrade or pin an installed version, including one managed by a Team Pack | `update.md` |
| Disable temporarily, re-enable or uninstall and check what data remains | `remove.md` |
| Resolve shortcut conflicts or change a Classic dock, split layout or theme | `workspace.md` |
| File a bug from use or testing, or post a marketplace comment | `report.md` |

| Building or releasing | Path |
| --- | --- |
| Add or use an AI connector | `../plugin-creator/ai-connectors.md` |
| Create a plugin, scaffold a project or edit source code | `../plugin-creator/SKILL.md` |
| Fit large assets into size limits with lazy loading or vendored npm files | `../plugin-creator/payloads.md` |
| Get local council approval before running new or changed code | `../plugin-creator/review.md` |
| Test approved code in isolation, preview the UI and verify the installed build | `../plugin-creator/testing.md` |
| Diagnose a rejected manifest, an unverified check or a doctor failure | `validate.md` |
| Publish a dev tag for staging or a stable version from a GitHub release | `../plugin-creator/publish.md` |
| After publishing, check a pending marketplace review or handle a rejection | `review-status.md` |
| Triage daily publisher guard reports in Attention Center, read-only | `guard.md` |

| Looking up an API | Path |
| --- | --- |
| Check a manifest field, type, permission or limit | `reference/manifest-fields.md` |
| Wire dashboard pages, chat actions, file handlers or synced data | `reference/dashboard-pages.md` |
| Add Desktop Mode window controls, dirty state or per-copy recovery | `../plugin-creator/desktop-mode.md` |
