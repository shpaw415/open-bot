# Plugin dashboard actions

Plugin API 1.7.0 adds reviewed navigation and speech to the dashboard. Try [Voice Tools](../examples/voice-tools/README.md) to dictate into a draft or listen to a reply. The host handles content, permissions and playback. The app receives a receipt. Only the person using Chat can send the draft through this flow.

## Choose an integration

| Goal | API or placement |
| --- | --- |
| Visit a dashboard page | `openbot.navigation.open` or a native navigation command |
| Place a control on a reply, draft or chat header | `dashboard.nativeCommands` and a matching contribution |
| Open your app route or another installed app | Existing `window.open`, `pane.navigate` or `apps.open` |
| Read a reply aloud without receiving its text | `chat.tts.speak` or `chat.message.controls` |
| Receive a selected passage or a copy of a file | Existing reviewed `selection.actions`, `message.actions` or file handoff |
| Start a separate live conversation | [Live voice](../examples/floating-voice/CONFIG.md) with its own approval |
| Add a panel, card, preview or theme | [Plugin UI](../apps/doc/src/pages/docs/plugins.mdx) and [chat renderers](chat-renderers.md) |

### Declare permissions

Use a page server, a `kind: "app"` tab and `compatibility.minApiVersion` of at least `1.7.0`. Declare only the actions you use. This fragment adds a navigation pin candidate and a button to eligible replies.

```json
{
  "permissions": { "dashboardActions": ["open.chat", "chat.readMessage"] },
  "dashboard": {
    "nativeCommands": [
      { "id": "conversation", "action": "open.chat", "shortcut": "Alt+Shift+J" },
      { "id": "listen", "action": "chat.readMessage" }
    ],
    "contributions": [
      { "slot": "nav.item", "command": "conversation" },
      { "slot": "chat.message.controls", "command": "listen" }
    ]
  }
}
```

The [complete manifest](../examples/voice-tools/open-bot.plugin.json) includes the app files. Up to 16 native commands share IDs with ordinary commands in one namespace. Keep IDs distinct. The host labels each action in English or French and identifies the plugin. Adding permissions requires review, including under automatic updates. Team distribution never answers a user's approval prompt.

### Navigate

Each destination needs its own `open.<destination>` permission. After discovery, ask for the action from a button. Never pass a URL, thread ID, path or query. The optional picker runs in the host and rechecks access before opening.

```ts
await openbot.system.info()
if (openbot.navigation && openbot.supports("navigation.open")) {
  const receipt = await openbot.navigation.open({
    destination: "chat", target: "beside", pick: true,
  })
}
```

| Destination | Optional `pick: true` |
| --- | --- |
| `chat` | Conversation |
| `projects` | Project and optionally a file |
| `media` | Album and optionally an item |
| `automations` | Existing job |
| `home`, `apps`, `help`, `voice`, `language` | Omit the picker |

`current` is the default target. `beside` can replace another pane. Keep edits safe with existing dirty-state APIs. Back, Forward and reload restore the route without authorizing another operation. Navigation grants no page content or control. Settings access is limited to opening Voice and Language. Setup, Admin, Linux Desktop, sign-in, security, browser prompts, approvals and the remaining settings pages stay outside these requests. Generic UI automation keeps its existing Chat restrictions.

### Chat operations

Use one visible conversation. Each request binds the chosen action to that Chat instance. The attached app receives no thread metadata through this API. Existing thread panels and opted-in message middleware retain their own contracts. Every operation requires a separate host review except stopping your own operation.

| Grant | Frame methods under `openbot.chat` | Result |
| --- | --- | --- |
| `chat.dictate` | `stt.start()`, `stt.stop(handle)`, `stt.cancel(handle)` | Stop transcribes into the draft. Cancel discards. The browser controls microphone access. |
| `chat.readMessage` | `tts.speak({target: "latestReply"})`, `tts.speak({target: "pick"})`, `tts.stop(handle)` | Play one eligible completed assistant reply. Mixed, partial and protected output is excluded. |
| `chat.autoRead` | `tts.setAutoRead(true)`, `tts.setAutoRead(false)` | Read future replies for up to ten minutes in this conversation. The saved preference stays unchanged. |
| `chat.insertDraft` | `composer.insert({text})` | Review and append up to 4,000 characters of plain text. No draft readback or submission. |

Check the full capability name for every method, such as `openbot.supports("chat.stt.start")`. Keep returned handles in memory in the requesting document. An `accepted` receipt means work started or navigation was dispatched. Only a `completed` receipt reports completion. A request that replaces its frame may never deliver a receipt. A timeout is inconclusive. Do not retry automatically. On denial, stale context, busy or unavailable, show a short explanation and keep the native controls reachable. No audio, transcript or reply text is returned. Speech can incur charges. The effective speech provider, including a separately selected plugin provider, receives the recording or reply text. Switching providers invalidates approval.

### Placement and host support

| Placement | Eligible targets |
| --- | --- |
| `nav.item` | Navigation or ordinary non-thread command. The user chooses which actions to pin. |
| `page.actions` | Same, with `page` set to home, apps, help, chat, projects, media or automations |
| `chat.header.actions` | Navigation, auto-read or ordinary app command |
| `chat.composer.actions` | Dictation or auto-read |
| `chat.message.controls` | Read this reply |
| `chat.toolbar`, `thread.contextMenu` | Navigation in either, auto-read in the toolbar |
| `home.widget`, `status.tray`, `workspace.dock` | Navigation in addition to existing targets |
| `message.actions`, `selection.actions`, `floating.action` | Existing sharing or floating commands only |

Navigation can appear in global search and supports Alt+Shift plus a letter or digit. Use the resolved shortcut shown in search. Notifications and page-server events cannot invoke privileged native actions.

| Environment | Availability |
| --- | --- |
| Classic | Active app frames use a private reply port for each request. Chat controls can also run directly from a native slot. |
| Narrow screen | Use Back to return to the app when only the conversation is visible. Use a fresh native command in Chat if the requesting app becomes hidden. |
| Desktop Mode | Requires `OPEN_BOT_DESKTOP_MODE` and the normal private window lease. Start from the active app window. Chat uses its own window. Other pages can switch to Classic after review. |
| Passive, nested or retired frame | No dashboard action authority |
| Simulator | Select **Dashboard actions → Mock receipts only** for a simulated acceptance. Denial is the default. No microphone, model billing or real navigation. |

### Verification and release

Use Bun 1.5.0. Run each test file separately, including the [contract](../packages/plugin-kit/src/dashboard-actions.test.ts), [provider approval](../apps/control/src/dashboard-approval.test.ts), [dispatcher](../apps/web/src/dashboard-host.render.test.tsx), [placements](../apps/web/src/dashboard-placements.render.test.tsx), [navigation](../apps/web/src/dashboard-navigation.test.ts), [speech projection](../apps/web/src/dashboard-chat.test.ts) and [composer](../apps/web/src/composer-voice.render.test.tsx). Check the SDK, frame bridge, install, marketplace, CLI and simulator suites as well. Run `bun run typecheck` and `bun run build:doc`.

With Playwright on `NODE_PATH` and Chrome installed, run `node scripts/verify-dashboard-actions.cjs`, `node scripts/verify-plugin-media.cjs` and `node scripts/verify-desktop.cjs`. The first uses compiled Voice Tools and the dashboard with intercepted control requests and fake devices. Validate a real provider and hardware separately on staging. Check microphone denial, interruption, Back and playback on mobile, keyboard and screen reader access, both languages and two Desktop copies. Verify that disabling the plugin while recording ends the take and switching recipients stops delivery.

Ship marketplace readers and review worker first. Release control, dashboard, plugin-kit, CLI, schema and rebuilt desktop creator seed together. Keep the existing React runtime digest. No migration. Check the deployed capabilities before publishing a plugin requiring 1.7.0. To roll back, disable affected plugins, stop recordings and leases and close their app windows. Keep compatible readers until the affected plugins have been downgraded. Restarting control invalidates outstanding approvals. Pins are account-local preferences and carry no permissions.
