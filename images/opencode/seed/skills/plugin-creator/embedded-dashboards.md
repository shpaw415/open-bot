# Embedded dashboards & composable modals · API 1.9.0

Use this card when a plugin should adapt cleanly to host-embedded surfaces (Home, Chat drawer, Chat inline blocks, Global Dock, Universal Dashboard Modal), launch a tab inside the Universal Dashboard Modal (`openbot.apps.open({ target: "modal" })`), declare a tab-backed modal (`dashboard.modals[].tab`), or compose multiple plugin dashboards alongside custom React/HTML UI inside a modal (`<open-bot-dashboard>`).

- **One-time multi-dashboard view from an assistant turn** uses the `ui` skill (`ob-ask ui --react` with the injected `PluginDashboard` prop; see `~/.config/opencode/skills/ui/examples/multi-dashboard.tsx`).
- **Reusable plugin dashboards, tab modals & composable plugin modals** use the API 1.9.0 surfaces below. See the installed starter in [examples/embedded-dashboards/open-bot.plugin.json](examples/embedded-dashboards/open-bot.plugin.json), [main.tsx](examples/embedded-dashboards/main.tsx) and [server.ts](examples/embedded-dashboards/server.ts).

## Where users can embed any installed dashboard

Every installed plugin `dashboard.tabs[]` (`kind: "app" | "page" | "iframe"`) can be placed by the user without extra manifest fields:

| Host surface | Placement & limits | Notes |
| --- | --- | --- |
| **Home board** | Customizable grid on `/` (up to 6 pinned dashboards) | User sets width (`half`/`full`), height (`compact`/`medium`/`tall`), order, collapse, or pops out to Modal / Full app. |
| **Chat pinned drawer** | Collapsible per-pane tray in Chat (up to 4 global + 4 per-thread, 20 max) | Collapsed by default; unmounts iframes when hidden. |
| **Chat inline block** | Assistant ```` ```plugin-dashboard ```` fenced JSON block | Never auto-mounts. Requires a trusted click (`e.isTrusted`); max 3 live inline mounts per thread. |
| **Global Dock** | Toggleable bottom/right drawer (`Ctrl/Cmd+Shift+.`, up to 6 pins) | Mounts only the active tab; hidden on protected routes (`/desk`, `/setup`, `/admin`, `/config/*`). |
| **Universal Dashboard Modal** | Single dashboard or multi-tile comparison (up to 4 side-by-side via `+ Add dashboard`) | Always dismissible (`Escape`, backdrop, Close). Sizes: `compact`, `medium`, `large`, and user-only `fullscreen`. Works in Classic and Desktop Mode. |

## Manifest: tab-backed & composable modals

Set `compatibility.minApiVersion` to `"1.9.0"` (keep any higher version) and `permissions.modals: true` when declaring `dashboard.modals[].tab`. Each modal entry must declare **either** `path` **or** `tab` (never both):

- **`tab`** (API 1.9.0): references any declared `dashboard.tabs[].id` (`app`, `page`, or `iframe`). `page` and `iframe` tab modals are display-only, forbid `dismissible: false`, and work even without `dashboard.pages.entry`.
- **`path`**: serves your plugin route inside the modal (requires `dashboard.pages.entry`) and may include `<open-bot-dashboard>` slots to compose multiple dashboards with custom UI.

```json
{
  "compatibility": { "minApiVersion": "1.9.0" },
  "permissions": { "modals": true },
  "dashboard": {
    "tabs": [
      { "id": "overview", "title": "Metrics Overview", "kind": "app" },
      {
        "id": "summary",
        "title": "KPI Summary",
        "kind": "page",
        "dataUrl": "/api/summary",
        "pollSeconds": 30,
        "cards": [
          { "kind": "stat", "label": "Requests / min", "value": "$.rpm" }
        ]
      }
    ],
    "modals": [
      { "id": "quick-summary", "title": "KPI Summary", "tab": "summary" },
      { "id": "compare", "title": "Combined Overview", "path": "/compare", "width": 960, "height": 680 }
    ]
  }
}
```

## Adapt to surface & open the Universal Modal

Read `openbot.context.surface` and `openbot.context.embedSlot` (stamped authoritatively by the host via `window.__openBotBoot` and preserved across `onContext` updates; omitted on normal full-tab frames):

- `surface`: `"modal" | "embed" | "floating"`
- `embedSlot` (when `surface === "embed"`): `"home" | "chat" | "chat-inline" | "dock" | "modal-embed"`

```ts
// Plain TypeScript UI (in React use `const ob = useBridge()` under `PluginProvider`)
const ob = window.openbot
const surface = ob?.context.surface      // "embed" | "modal" | "floating" | undefined
const embedSlot = ob?.context.embedSlot  // "home" | "chat" | "chat-inline" | "dock" | "modal-embed" | undefined

// Compact layout when rendered in Home, Chat, Dock, or inside another modal
if (surface === "embed" || surface === "modal") {
  document.body.dataset.surface = embedSlot ?? surface
}

// Open a kind:"app" tab in the Universal Dashboard Modal (feature-check after system.info())
await ob?.system.info()
if (ob?.supports("apps.open.modal")) {
  await ob.apps.open({
    app: "embedded-dashboards:overview", // or pluginId / tab
    path: "/",
    params: { focus: "q4" },
    target: "modal",
    modalSize: "large", // "compact" | "medium" | "large" ("fullscreen" is user-only)
  })
}
```

`apps.open({ target: "modal" })` targets `kind: "app"` tabs only, rejects `modalSize: "fullscreen"`, rejects combining `width` with `target: "modal"` or `modalSize` with `target: "split"`/`"current"`, and enforces `autoPopupAllowed`, a 5/min rate limit, a 30 s post-dismissal cooldown for self-plugin opens, and a host confirmation dialog for cross-plugin opens.

## Compose multiple dashboards in a path modal (`<open-bot-dashboard>`)

Inside a `dashboard.modals[].path` page, place up to 6 `<open-bot-dashboard>` tags between your custom HTML or React components (KPIs, filters, cross-source charts). In React `react-v1` plugins, render the tag via `createElement("open-bot-dashboard", { plugin, tab, path, height, id })` (see [examples/embedded-dashboards/main.tsx](examples/embedded-dashboards/main.tsx); `OpenBotDashboardTagProps` is also documented in `~/.config/opencode/skills/plugin/sdk.ts`).

```html
<div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap:14px;">
  <open-bot-dashboard id="own-kpi" plugin="embedded-dashboards" tab="summary" height="compact"></open-bot-dashboard>
  <open-bot-dashboard id="peer-stock" plugin="stock-dashboard" tab="stock" path="/" height="medium"></open-bot-dashboard>
</div>
```

- Attributes: `plugin` (required), `tab` (required), optional `path` (plugin-server-relative, e.g. `"/detail"`), `height` (`"compact"` | `"medium"` | `"tall"` | pixel integer), and optional `id`.
- Keep each slot at least `240×180px` without overlapping (overlapping or too-narrow slots fall back into a host stack below).
- **Consent & isolation:** the host renders each slot as an isolated `modal-embed` overlay outside the modal iframe. Same-plugin targets mount passively; cross-plugin targets show a host confirmation card requiring a trusted user click after a 500 ms settling cooldown. Changing `plugin`, `tab`, or `path` at runtime requires fresh consent. Nested `<open-bot-dashboard>` tags inside a `modal-embed` slot are ignored (no recursion).

## Chat inline embed block (for plugin skills & personas)

A plugin skill or persona can suggest an inline dashboard preview in an assistant reply with a fenced `plugin-dashboard` JSON block (`plugin`, `tab`, optional `path` and `height`):

````markdown
```plugin-dashboard
{"plugin":"embedded-dashboards","tab":"overview","height":"medium"}
```
````

Never claim the dashboard is already mounted — the user must click the host card to load it.

## Security & capability contract

All embedded frames (`embed`), Universal Dashboard Modals, and tab-backed declared modals run unconditionally on opaque origins (`sandbox="allow-scripts allow-forms allow-popups"`, `cache-control: no-store`, `referrer-policy: no-referrer`, no thread headers) even when `OPEN_BOT_PAGES_ORIGIN` is configured.

- **Available:** relative `fetch("api/...")` and WebSockets to your own page server, `openbot.db`, `openbot.packDb`, `openbot.storage`, `openbot.theme`, `openbot.system.info`, `openbot.lifecycle`.
- **Blocked (feature-check before showing controls):** `uiControl`, `dashboardActions`, `accounts`, `vault`, `voice`, `agent.request`, `apps.embed`/`render`/`open`, `modal.open`, `fab`, `tours`, `resources`, `images`, `window`/`pane`, and media/clipboard/geo/MIDI bridges.
- **Embed-only restrictions (`surface === "embed"`):** `openbot.ai` is also unavailable, and passive embeds never auto-wake a sleeping desktop (`503 desktop_asleep` until the user wakes it).

## Verify

1. Keep `compatibility.minApiVersion >= "1.9.0"` whenever `dashboard.modals[].tab` is declared, and run `ob-plugin validate DIR` + `ob-plugin doctor DIR`.
2. Verify compact/embed rendering (`openbot.context.surface === "embed"`, no horizontal overflow at 280–360 px width) and confirm blocked controls stay hidden when `supports(...)` is `false`.
3. In the installed dashboard, test pinning to Home, Chat drawer, Global Dock, opening via Universal Modal (`+ Add dashboard` comparison), and both same-plugin and cross-plugin `<open-bot-dashboard>` slots in a composable modal.
