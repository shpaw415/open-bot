# Embedded Dashboards (Plugin API 1.9.0)

Reference React plugin demonstrating:

1. **Surface-aware layout** using `openbot.context.surface` (`"embed" | "modal" | "floating"`) and `openbot.context.embedSlot` (`"home" | "chat" | "chat-inline" | "dock" | "modal-embed"`).
2. **Universal Dashboard Modal launch** via `openbot.supports("apps.open.modal")` and `openbot.apps.open({ tab: "overview", target: "modal", modalSize: "large" })`.
3. **Tab-backed declared modal** via `dashboard.modals[].tab` (`id: "quick-summary"`, `tab: "summary"`).
4. **Composable multi-dashboard modal** via `dashboard.modals[].path` (`/compare`) rendering `<open-bot-dashboard>` slots alongside custom React controls and stats.

The comparison can also display [Stock Dashboard](../stock-dashboard). The manifest declares this peer in `optionalDependencies`. To publish the example with this integration, first verify that a compatible Stock Dashboard release has passed marketplace review.

See [docs/plugin-embedded-dashboards.md](../../docs/plugin-embedded-dashboards.md) and the creator card [images/opencode/seed/skills/plugin-creator/embedded-dashboards.md](../../images/opencode/seed/skills/plugin-creator/embedded-dashboards.md).
