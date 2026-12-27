# Embedded Plugin Dashboards (Plugin API 1.9.0)

Open-bot exposes installed plugin dashboards (`dashboard.tabs[]` of `kind: "app" | "page" | "iframe"`) across the dashboard so users can view and customize them wherever they work — on Home, inside Chat, in the Global Dock Drawer, and in the Universal Dashboard Modal — while preserving strict sandboxing and least-privilege isolation.

## User-facing surfaces

| Surface | Placement | Capabilities & behavior |
| --- | --- | --- |
| **Universal Dashboard Modal** | Accessible from Home, Chat, Apps launcher, Global Search, Global Dock, embedded card headers, Desktop Mode launcher, and reviewed `openbot.apps.open({ target: "modal" })` | Always dismissible (`Escape`, backdrop, host Close button). Supports `compact`, `medium`, `large`, and user-only `fullscreen` sizes (full-viewport sheet on mobile). Works in Classic and Desktop Mode. |
| **Home Dashboard Board** | Customizable grid on Home (`/`), up to 6 pinned dashboards | Width (`half` / `full`), height (`compact` / `medium` / `tall`), reorder, collapse/expand, lazy viewport mounting, pop-out to Modal / Full app. |
| **Chat Pinned Drawer** | Per-pane collapsible tray in Chat (`tab === "chat"`), up to 4 global + 4 per-thread (20 total with LRU eviction) | Collapsed by default; unmounts iframes when hidden; automatically prunes pins when a thread is deleted. |
| **Chat Inline Embeds** | Assistant ```` ```plugin-dashboard ```` fenced JSON blocks (`{ plugin, tab, path?, height? }`) | Never auto-mounts. Parsed via markdown AST on eligible assistant bubbles only; drops untrusted titles; disables buttons while streaming; requires trusted click (`e.isTrusted`); caps live inline mounts at 3 per thread. |
| **Global Dock Drawer** | Toggleable drawer from header `.ob-header-left`, Global Search, or `Ctrl/Cmd+Shift+.` (up to 6 pinned dashboards, mounting only the active tab) | Supports `bottom` or `right` edge on desktop (modal bottom sheet on mobile). Hidden on `/desk`, `/setup`, `/admin`, `/config/*`, and legacy protected routes (checked across both split panes). |

## Security model

- **Unconditional opaque-origin isolation:** All host-mounted embeds (`embed`), Universal Modals (`dashboard-modal`), and tab-backed declared modals (`declared-modal`) enforce server-side `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups`, `cache-control: no-store`, `referrer-policy: no-referrer`, `Sec-Fetch-Dest: iframe` navigation enforcement, and client-side `sandbox="allow-scripts allow-forms allow-popups"` (never `allow-same-origin`, even when `OPEN_BOT_PAGES_ORIGIN` is configured).
- **Least-privilege capability matrix:** Embedded and modal surfaces preserve each plugin's own page server, `openbot.db`, `openbot.packDb`, `openbot.storage`, `openbot.theme`, `system.info`, and `lifecycle`, while blocking `uiControl`, `dashboardActions`, `accounts`, `vault`, `voice`, `agent.request`, `apps.embed`/`render`/`open`, `modal.open`, `fab`, `tours`, `resources`, `images`, `window`/`pane`, media/clipboard/geo/MIDI, and thread context headers (server-side WS + HTTP + client-side). `embed` surfaces also block `openbot.ai` and never auto-wake a sleeping desktop (`passive: true` + `503 desktop_asleep` pre-mint / `x-open-bot-passive: 1` for `PageTab`).
- **Persistence:** Stored per-account under `plugin_embed_layout:<userId>` via cookie-only, CSRF-protected, rate-limited `GET/PUT /api/plugins/embed-layout` with atomic revision conflict detection (`409`) and minimal `{ revision }` SSE sync (`plugin-embed-layout.changed`). Cleaned up automatically on `resetDesktopState` and `deleteUser`. No database migration.

## Plugin API 1.9.0 extensions

- **`openbot.apps.open({ ..., target: "modal", modalSize?: "compact" | "medium" | "large" })`** (advertised via `"apps.open.modal"`): targets `kind: "app"` tabs, rejects `"fullscreen"` from plugin frames, enforces `autoPopupAllowed`, 5/min rate limit, 30s post-dismissal cooldown for self-plugin opens, and a `uiProtected` host confirmation dialog for cross-plugin opens.
- **`dashboard.modals[].tab`**: optional alternative to `path` (requires `compatibility.minApiVersion >= "1.9.0"` and `permissions.modals: true`), referencing any own `dashboard.tabs[].id` (`app`, `page`, or `iframe`). `page` and `iframe` tab modals are display-only and forbid `dismissible: false`.
- **`openbot.context.surface` & `embedSlot`**: optional read-only fields (`"modal" | "embed" | "floating"` and `"home" | "chat" | "chat-inline" | "dock" | "modal-embed"`) stamped authoritatively via `window.__openBotBoot` and preserved across context updates (omitted on default full-tab frames).

## Composable multi-dashboard modals

In addition to single-dashboard modals, Open-bot supports composing multiple plugin dashboards inside one modal across three surfaces without weakening iframe isolation:

- **Agent Dialogs (`ob-ask ui --react` / `--html`):** Place `<PluginDashboard plugin="..." tab="..." path="..." height="compact|medium|tall|px" />` (React) or `<open-bot-dashboard ...>` (HTML) between custom React components, KPIs, and cross-source charts. Up to 6 slots per modal; all slots are rendered as host-owned `modal-embed` overlays (keeping `frame-src 'none'` on the dialog iframe) and require trusted user consent before mounting. See `examples/agent-dialogs/multi-dashboard.tsx`.
- **Plugin Path Modals (`dashboard.modals[].path`):** Plugin-authored modal pages can include `<open-bot-dashboard>` tags to embed multiple dashboards inside a custom layout. Same-plugin targets mount passively (no auto-wake of a sleeping desktop); cross-plugin targets require trusted user consent and follow the same cooldown and path-validation rules.
- **Universal Dashboard Modal multi-tile view:** Users can add up to 4 installed dashboards side-by-side in one Universal Dashboard Modal via the inline `+ Add dashboard` picker (or programmatic `extraTabs` from trusted host surfaces; plugin-initiated `apps.open({ target: "modal" })` strips `extraTabs`). The modal auto-promotes to `large`, renders a responsive 2-column grid (1-column on mobile), lets users focus or remove individual tiles, and promotes the next live tile if a plugin is disabled or uninstalled.
