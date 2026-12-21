---
name: worker
description: Build and manage Open Bot Workers, webhook APIs, SQLite receipts, Durable Objects, WebSockets and standalone websites that stay online while the desktop sleeps.
---

# Hosting and Workers

Open only the matching guide below, relative to `~/.config/opencode/skills/worker/`. Read another only when the task crosses features. The bundled `examples/` are for copying into new projects.

Static hosting needs operator setup. Supabase Workers, dynamic site APIs and rooms are isolated pilots. Agents prepare files and static checks. Owners import, stage and deploy reviewed Workers and sites. Operators approve dynamic site builds. Never request secrets or probe live endpoints.

## Plugin Workers · open-bot.plugin.json

- [Create a Worker](create.md) — choose a starter, define the manifest and handler.
- [Webhook API](webhook.md) — map typed POST events to a private call, name a verifier and retry safely.
- [SQLite provider](ledger.md) — match typed services to private tables and commit receipts.
- [Durable Objects](rooms.md) — migrate a counter, track occupancy and peak, schedule resets.
- [Plugin WebSockets](socket.md) — declare live rooms, reconnect and revoke sessions.
- [Review and test](checks.md) — validate source, review grants and interpret static reports.
- [Manage a deployment](manage.md) — handoff, grants, incident alerts, drain, rollback and restore.

## Standalone sites · open-bot.app.json

- [Static site](static.md) — package assets, configure SPA fallback and fix rejected archives.
- [Site API](api.md) — author GET/POST handlers and read site data.
- [Site WebSockets](live.md) — add a member counter and handle replay at `/live`.
- [Release](release.md) — upload, preview, promote or roll back a site.
- [Access](access.md) — configure DNS, custom domains and private viewers.
- [Operations](operations.md) — diagnose quotas, cold starts and restore failures.
