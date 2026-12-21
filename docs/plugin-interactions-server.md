# Plugin interactions from a Bun page server

> **Recommended (API `1.1.0+`):** Import `{ definePluginServer, servePlugin }` from the host-provided `@open-bot/plugin-server` package (declare `"compatibility": { "minApiVersion": "1.1.0" }` in `open-bot.plugin.json`). It provides `ctx.openbot` (`modal`, `fab`, `user.presence`), `hooks`, `messages`, `db`, `mentions`, `actionBadges`, owner-default auth, CORS, `/healthz`, and `selfTest(t)` with zero copy-pasted boilerplate.
>
> **Legacy (`1.0.0`):** Copy [openbot-server.ts](../scripts/openbot-server.ts) beside your server source. For a published install bundle it into the **server** entry (`bun build server/main.ts --target=bun --outfile=server/bundle.js` and use that output as the page entry's `files[].source`). Alternatively paste the module into your single server entry. Keep credentials and the helper out of the browser bundle. The installed server supplies `OPEN_BOT_PLUGIN_ID`, `OPEN_BOT_CONTROL_URL`, `OPEN_BOT_PAGE_TOKEN` and `OPEN_BOT_PAGE_OWNER_TOKEN`.

```ts
import { openbot } from './openbot-server'
openbot.onUserLogin(async () => {
  await openbot.fab.update('inbox', { badge: 3, pulse: true })
})
Bun.serve({ port: Number(process.env.OPEN_BOT_PAGE_PORT), routes: {
  '/events': openbot.handleHook,
  '/healthz': () => new Response('ok'),
}})
```

Declare each event as a root hook, e.g. `{"event":"user.login","run":"endpoint","endpoint":"/events"}` in `hooks[]`. Register `onUserLogin`, `onUserLogout`, `onUserOnline`, `onUserOffline`, `onDesktopStart`, `onDesktopStop`, `onPluginEnable`, `onPluginDisable` at startup. Each returns an unsubscribe function. `handleHook` checks both tokens before dispatching; public webhook callers lack the owner token. Treat delivery as best effort, not proof of identity or authorization. Return promptly: the hook deadline is five seconds. Never wait on human input inside the hook.

```ts
const { online } = await openbot.user.presence()
const { requestId } = await openbot.modal.request('review', { deferred: !online, data: { item: 42 } })
// Save requestId; check later, even after page server restart:
const result = await openbot.modal.result(requestId)
// For a short-lived background task that can wait, instead use:
// const result = await openbot.modal.open('review', { timeout: 30000 })
```

The same endpoint can also register `onPluginConfigChanged`, `onThreadCreated` and `onSessionIdle` for the corresponding declared hooks.

## CLI

```sh
ob-plugin presence notes
ob-plugin modal open notes review --data '{"item":42}' --timeout 30000 --wait
ob-plugin modal open notes review --deferred
ob-plugin modal status notes REQUEST_ID --wait
ob-plugin fab update notes inbox '{"progress":50,"loading":true}'
ob-plugin fab hide notes inbox
ob-plugin fab show notes inbox
ob-plugin fab reset notes inbox
```

Without `--wait`, open returns a request ID and status reads once. Wait polls once a second; interrupted waits can resume by ID. Avoid replaying an unconfirmed open.

## Floating controls in Classic

Both `dashboard.floating[]` and `dashboard.contributions[]` with `slot: "floating.action"` start enabled unless the manifest says otherwise. There are two ways to opt in.

- **User setting.** Declare a non-secret `bool` config such as `{"key":"show_orb","label":"Show assistant","type":"bool","def":"false"}`. Add `"enabledWhen":{"setting":"show_orb","equals":true}` to the widget or action. The saved setting takes priority over the config default. Clearing the setting restores that default. A condition takes priority over `enabledByDefault`. A mismatch or empty value removes the control and its frame.
- **Runtime.** Without a condition, `"enabledByDefault":false` keeps the control dormant until `await ctx.openbot.fab.show(id)`. Use `await ctx.openbot.fab.hide(id)` to hide it and `await ctx.openbot.fab.reset(id)` to clear all overrides. An active Classic frame can use `openbot.fab.show(id)` and `openbot.fab.hide(id)` too.

A runtime hide remains in effect across setting changes until shown or reset. A show cannot bypass the setting, page/thread restrictions or a user's local hide. The separate `openbot.floating.hide()` saves a local hide under Plugins → Installed → Floating controls & pop-ups. See the [creator guide](../images/opencode/seed/skills/plugin-creator/reference/shell-surfaces.md#opt-in-and-runtime-visibility-in-classic) for a manifest fragment.

## Wire contract

`POST /api/plugins/interactions` with `application/json`, using the dashboard cookie, desktop agent bearer or `x-open-bot-page-token` scoped to the enabled installation. Operations:

- `{op:'open',pluginId,id,data?,timeout?,deferred?}` → `{requestId}`. Requires `permissions.modals:true` and `dashboard.modals[].id`. Timeout in ms, 1–86400000; defaults to five minutes, or one day for deferred delivery. Pending requests survive disconnects until their deadline.
- `{op:'result',pluginId,requestId}` → `{status:'pending'|'submitted'|'dismissed'|'expired',data?}`. Validate returned data before use. Never use these messages to collect secrets.
- `{op:'settle',requestId,status:'submitted'|'dismissed',data?}` → `{ok:true}`. Dashboard cookie only. First settlement wins; closed requests return 409.
- `{op:'presence',pluginId}` → `{online,connections,graceMs}`. Requires `permissions.presence:true`. Online may remain true during disconnect grace.
- `{op:'update',pluginId,id,patch}` → `{ok:true}`. Target `dashboard.floating[].id` or the `command` of a `floating.action` contribution. `openbot.fab.update(id, patch)` merges `badge` (integer/string/null), `label`, `icon`, `tooltip`, `color`, `progress` (0–100/null), boolean `active`, `pulse`, `visible`, `disabled`, `loading`. `reset:true` clears overrides first. `fab.hide(id)`, `fab.show(id)` and `fab.reset(id)` are shortcuts.

Dashboard cookie only: `GET /api/plugins/interactions` → `{requests:[{requestId,pluginId,id,data?,expiresAt,deferred?}],widgets:[{pluginId,id,patch}]}`. Refetch on `plugin.interactions` and reconnect; observe `expiresAt` locally (Unix ms). No payloads in events.

16 KiB per POST. At most four pending per install, 16 per account; 128 widget overrides and 64 total modal records per account. Closed records are evicted first and become unavailable at most one day after the original deadline; pruning on writes. Per minute: 10 opens and 120 updates per install, 600 requests per account per auth class (token or cookie). Limits return 429.
