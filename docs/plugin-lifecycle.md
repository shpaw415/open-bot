# Plugin lifecycle hooks

Declare `hooks` at the manifest root. Example for a plugin with a `dashboard.pages.entry` server:

```json
{
  "hooks": [
    { "event": "user.online", "endpoint": "/lifecycle" },
    { "event": "desktop.start", "run": "script", "script": "printf '%s\n' \"$OPEN_BOT_EVENT\" | ob-plugin-example-refresh" },
    { "event": "plugin.configChanged", "message": "Check the updated configuration without revealing credentials." }
  ]
}
```

| Event | When it fires |
| --- | --- |
| `user.login`, `user.logout` | Session issued (after any second factor), or explicit logout of a valid session. Authentication never waits for a hook. Expiry alone is not logout. |
| `user.online`, `user.offline` | First authenticated dashboard events socket for an account, or 60 seconds after its last socket closes. A reconnect during grace cancels offline without another online. Other devices and tabs count independently. |
| `desktop.start`, `desktop.stop` | After setup on a new or recreated OpenCode container; before a controlled stop of a running desktop, including idle sleep. Crashes have no stop guarantee. |
| `plugin.enable`, `plugin.disable` | First installation or transition to enabled; before turning off an enabled plugin. Only the affected install receives these. |
| `plugin.configChanged` | Changed plugin settings or approved secret writes, scoped to that plugin. Read settings from the plugin's config file; sync may be deferred. |
| `thread.created`, `session.idle` | Desktop session creation and idle events. Known worker and cron sessions are excluded. |

`pluginPresence(userId)` returns a synchronous, process-local snapshot. During grace `online` stays true with zero connections. This reflects dashboard connectivity, not activity or possession of a login cookie. A control restart resets tracking.

Example event (`at` is Unix milliseconds):

```json
{"event":"user.online","at":1797408000000,"pluginId":"example","presence":{"online":true,"connections":1,"graceMs":60000}}
```

Thread events also include `sessionId`. No auth session IDs, cookies, user records, settings, secret values or raw upstream properties enter the JSON.

- `endpoint` implies `run: "endpoint"`. Control POSTs JSON to that local path on the plugin's own page server with page and owner headers. Verify both tokens, especially on public servers. Return 2xx promptly; redirects are not followed.
- `run: "script"` runs Bash as the desktop agent with JSON in `OPEN_BOT_EVENT`. Script and endpoint hooks need no message.
- `prompt` (default) sends `message` and the event to a hidden worker. `both` also supplies completed script output and exit status. `auto` prompts only on success with a `[cron-agent]` marker line, removed from the output. Do not print credentials.

Delivery is best effort, without replay. Only matching login or online hooks can wake a desktop. Logout, offline, disable and stop never start a desktop or page server. Disable and stop wait at most two seconds; use short idempotent cleanup, since an accepted prompt may not finish. Disabled accounts, accounts awaiting password change and disabled installs are skipped. Per account and plugin, control admits 20 hook attempts per rolling day and two simultaneous deliveries per event, in memory.
