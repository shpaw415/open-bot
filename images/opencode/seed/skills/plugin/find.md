# Find a capability

For a task other than a direct plugin request, check `ob-persona list --verbose` first. If a teammate has the expertise and the required skill and MCP access, delegate to that persona as a council member instead of installing anything.

1. Check [installed plugins](status.md) for a match. A disabled or unconfigured plugin may already do the job.
2. Run `ob-plugin search KEYWORDS`, then `ob-plugin info <id>` for versions, repository, price and review status. Prefer a maintained plugin that fits the task.
3. If it fits, follow [installation and consent](install.md). If search is unavailable or candidates fall short, explain the gap before building.

If nothing fits or the user wants a new plugin, build it with the **`plugin-creator`** skill. Start with [its index](../plugin-creator/SKILL.md) and follow its build plan, including any requested approval or existing plan card, before scaffolding under `~/plugins-create/<slug>`. Before running any plugin code, follow [review.md](../plugin-creator/review.md) for Security, Good practices, UI/UX for dashboards, textbox UI or chat renderers, and Directive when present. Each edit needs fresh approval before [testing](../plugin-creator/testing.md).
