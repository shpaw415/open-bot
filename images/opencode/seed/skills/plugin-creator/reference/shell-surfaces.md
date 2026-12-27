# Shell Surfaces, Modals, FAB, Voice, UI Control & Tours Reference

Read only when using `permissions.dashboardActions`, `dashboard.nativeCommands`, `dashboard.modals[]`, `dashboard.floating[]`, `openbot.voice`, `openbot.ui`, `openbot.agent.*`, `openbot.images`, `openbot.vault`, `dashboard.tours[]` constraints, or public webhook/mention rules.

For native navigation, pins, page actions, Chat STT/TTS and draft insertion read [dashboard actions](../dashboard-actions.md) (API 1.7.0). For embedded dashboards (Home/Chat/Dock/Modal), `dashboard.modals[].tab`, `apps.open({ target: "modal" })` and composable `<open-bot-dashboard>` modals read [embedded dashboards](../embedded-dashboards.md) (API 1.9.0).

## Desktop Mode

On `/desk`, use the host window controls in `../desktop-mode.md`. Plugin frames there lack `modal.open`, floating and FAB controls, `user.presence` and `ui.*`. Check each feature after discovery. Keep essential actions reachable inside the app. Offer Classic for features that require it. Host consent dialogs remain user-controlled.

## Modals (`dashboard.modals[]`, max 8)

Requires `permissions.modals: true` (and `dashboard.pages.entry` when using `path`).
- Manifest entry: `{ id, title (≤48), path | tab, dismissible?: boolean, width?: 1..4096, height?: 1..4096 }`.
- **`path`** serves your modal route and may include up to 6 `<open-bot-dashboard>` tags to compose multiple plugin dashboards with custom UI (see [embedded dashboards](../embedded-dashboards.md)).
- **`tab`** (API 1.9.0, mutually exclusive with `path`) mounts any declared `dashboard.tabs[].id` (`app`, `page`, or `iframe`) in the modal. `page` and `iframe` tab modals are display-only, forbid `dismissible: false`, and work without `dashboard.pages.entry`.
- Open from server (`ctx.openbot.modal.open(id, { data?, timeout?, deferred?, signal? })` / `.request` → `{ requestId }` / `.result(requestId)` → `{ status: "pending"|"submitted"|"dismissed"|"expired", data? }`), CLI (`ob-plugin modal open|status`), or frame (`openbot.modal.open({ id, data?, deferred?, timeout? })`).
- Inside a `path` modal's own iframe: `await openbot.modal.getData()`, `await openbot.modal.submit(data)`, `await openbot.modal.close()`.

## Floating widgets & FAB (`dashboard.floating[]`, max 8)

Requires at least one of `path`, `command`, or `menu`.
- Manifest entry: `{ id, title (≤48), path?, command?, menu?: [{ command, icon? }] (1–16), icon? (≤48), color? (#RRGGBB), width?, height?, expanded?: { width, height }, position?: "top-left"|"top-right"|"bottom-left"|"bottom-right", transparent?, draggable?, enabledByDefault?: boolean, enabledWhen?: { setting, equals: boolean }, loading?: "awake"|"lazy"|"on-demand", visibility?: "global" | { include?: string[], exclude?: string[], requiresThread?: boolean } }`.
- `dashboard.contributions[]` with `slot: "floating.action"` accepts optional `{ icon, color, position, draggable, enabledByDefault, enabledWhen, visibility }` (rejected on all other slots).
- Update via `ctx.openbot.fab.{update,hide,show,reset}`, `openbot.fab.*` from frames, or `ob-plugin fab update|hide|show|reset`. `FabPatch`: `{ badge?, label?, tooltip?, color?, icon?, progress?, active?, pulse?, visible?, disabled?, loading?, reset? }`.
- Inside a floating iframe: `openbot.floating.{expand,collapse,hide,resize,onExpand,onCollapse,onVisibilityChange}`.

### Opt-in and runtime visibility in Classic

For a user preference, add a public `bool` to root `configs` and reference its key from the control. Merge this fragment into a plugin that serves `/floating`.

```json
{
  "configs": [
    { "key": "show_orb", "type": "bool", "label": "Show voice assistant", "def": "false" }
  ],
  "dashboard": {
    "floating": [
      { "id": "orb", "title": "Voice assistant", "path": "/floating",
        "enabledByDefault": false, "enabledWhen": { "setting": "show_orb", "equals": true } }
    ]
  }
}
```

- `enabledWhen` uses the saved value or the config's string `def`. Use a JSON boolean for `equals`. A match enables the control even with `enabledByDefault: false`. A mismatch or empty value keeps it unmounted. No lifecycle hook is needed.
- For runtime-only activation, omit `enabledWhen` and set `enabledByDefault: false`. Call `await openbot.fab.show(id)` or `await openbot.fab.hide(id)` from another active Classic frame, or use `ctx.openbot.fab.show(id)` / `ctx.openbot.fab.hide(id)` on the server. Use the widget ID or the `floating.action` command ID. A dormant widget cannot start itself.
- `openbot.fab.reset(id)` clears all runtime overrides. `openbot.fab.update(id, { disabled: true })` leaves a visible control inert. Showing a control respects the setting, page and thread filters, and the user's device-level hide. `openbot.floating.hide()` saves that device preference. Use `openbot.fab.hide(id)` for a reversible runtime hide.

## Presence, voice, UI control, agent helpers, images & native vault

- **Presence (`permissions.presence: true`):** `ctx.openbot.user.presence()`, `openbot.user.presence()`, or `ob-plugin presence <id>` → `{ online, connections, graceMs }`.
- **Voice (`permissions.voice: true` + page server):** `openbot.voice.availability()`, `openbot.voice.start({ personality: "user", language: "auto", instructions })` → `{ on("listening"|"speaking"|"thinking"|"interrupted"|"audioLevel"|"transcript"|"ended"|"error", fn), mute(), unmute(), interrupt(), stop() }`. Show the price and maximum duration from the current offer. Request host approval only on an explicit user action. Omit `maxDurationSeconds` from `start()` by default so the user chooses the time limit in Open-bot. A hardcoded cap ends the stream even while the user is speaking. Keep `instructions` within 2,000 characters. Stop a session that arrives after cancellation, hide or teardown. Test with a simulated provider.
- **Dashboard UI control (`permissions.uiControl: "read" | "act"` + page server):** `openbot.ui.{state,read,navigate,click,type,select,scroll,key,wait,release}` (`pane: "primary"|"secondary"|"auto"`, `selector`, `name`, `includeText`, `replaceSelf`, `route`, `timeoutMs`). Load `ui-control` for conventions.
- **Agent draft helpers (`agentRequests: true`):** alongside `openbot.agent.request(text, opts?)`, frames get `agent.summarize(text, opts?)`, `agent.extract(text, fields, opts?)`, `agent.classify(text, labels, opts?)`, `agent.generate(prompt, opts?)`, and `agent.translate(text, to, opts?)`.
- **Thread images (`dashboard.actions[].threadImages: true`, requires `context: ["thread"]`):** `openbot.images.list()` → `{ id, name, mime, bytes, createdAt }[]`, `openbot.images.read(item)` → `Blob`, `openbot.images.onChange(listener)`.
- **File/folder inputs (`dashboard.fileHandlers` / `dashboard.resources`):** `dashboard.resources` requires at least one `kind: "app"` tab; `onInput` delivers `FileResource` (`kind: "resource"`) or `FolderResource` (`{ kind: "folder", path, uri, name, source }`).
- **Native vault (`permissions.vaultCreate`):** `openbot.vault.request({ slug, mode?: "set" | "append-binding", title?, destination, permissions, binding?, accountId?, baseUrl?, secretLabel, secretField, reason })` (`mode: "set"` is default when `binding` is omitted; receipt includes optional `configSync`).
- **Frame metadata:** `openbot.apiVersion`, `openbot.system.info()` → `{ apiVersion, language, theme, capabilities }`, `openbot.context.surface` (`"modal"|"embed"|"floating"`, API 1.9.0), `openbot.context.embedSlot` (`"home"|"chat"|"chat-inline"|"dock"|"modal-embed"`, API 1.9.0), `isOpenBotError(err)`, `openbot.lifecycle.state` (`"running"|"suspended"|"closing"`), `openbot.storage.{get,set,remove,keys}`, `?obtheme=light|dark`, and `x-open-bot-context` (`ctx.contextId`).

## Plugin `dashboard.tours[]` & `tour.json` (`parseTour`) rules

- `dashboard.tours[]`: max 12 unique entries; `id` `^[a-z][a-z0-9-]{0,47}$`; manifest `title` must be a plain string (≤100 chars, not `{en, fr}`); `trigger` enum: `"install" | "update" | "first-open" | "feature" | "manual"`.
- `tour.json`: 1–60 steps, total JSON ≤48,000 chars; optional `finish` restricted to `"/apps"` or `"/chat"`.
- Required step fields: `id` (a lowercase slug `^[a-z][a-z0-9-]{0,47}$`, unique in the tour — the key is `id`; there is no `slug` field), `title`, `description` (text or `{en, fr}`) and `page`. A refusal names the step, its `id`, the field and the rule (`Invalid tour step 2 (id "intro"): page …`); a key that is not a step field is refused by name.
- Optional step fields: `targets[]` (≤5), `highlight` (`circle|pulse|underline|cursor|spotlight|arrow`), `arrow`, `advance` (`next|click|input|ready|timer|event`), `ms` (`500–120000`), `callback` (only on `app:` steps), `optional`, `restrict`, `when` (`mobile|desktop|admin|team|personal`), `next`/`alternate`, `action`, `image`/`video` (`https://`), `code`, `sample`, `navigate` (`auto|manual`).
- **Rejected in plugin tours:** `open`, `split`, and `thread`. Host-page targets are limited to `"page"`, `"chat.write"`, and `"plugin.settings"` on `/apps`, `/chat`, `/config/plugins`.
- Frame API: `openbot.tours.offer(id)`, `openbot.tours.feature(id)` (automatic offer), `simulate(name, ({ step, sample, signal }) => cleanup)`, `register(name, ({ step, signal }) => ...)`.

## Cards, public webhooks & mentions

- Declarative `kind: "page"` cards: `stat`, `table` (≤32 `columns`), `list`, `markdown`, `link`, `iframe` (`http(s)://` `url`), optional `height`/`hint`; `pollSeconds` `5–3600` (requires `dataUrl`). `dashboard.tabs[].icon` takes emoji or material icon name (≤32 chars).
- Public endpoints (`dashboard.pages.public: true`): manage webhook secret/URL with `ob-plugin endpoint <id> [show|url|secret [VALUE|--generate|clear]|clear]`.
- `dashboard.mentions[].section` reserved names: `persona(s)`, `automatisation(s)`, `skill(s)`, `project(s)`, `report(s)`, `plugin(s)`, `pack(s)`, `doc(s)`, `document(s)`, `mcp`, `tour(s)`.
