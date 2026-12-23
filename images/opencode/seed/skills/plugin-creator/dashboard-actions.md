# Dashboard navigation and Chat controls · API 1.7.0

Use this card when a plugin should open a dashboard page, add a pin or page action, dictate into Chat (STT), read a reply aloud (TTS) or append text to a draft.

- **A control in the dashboard** uses a native command. The host knows which reply or composer the person clicked. The plugin app can stay closed.
- **A button inside the app** calls the SDK. Use this for a picker, opening Chat beside the app or reviewing text supplied by the app.
- For a button that opens the plugin beside a thread, see [panels](panels.md). For a separate live voice session use `openbot.voice` in [shell surfaces](reference/shell-surfaces.md). For raw media inside the app see [media capture](media-capture.md). Dashboard speech alone requires none of those permissions, message access or UI automation.

## Add native controls

Start with a page server and a `kind: "app"` tab. Merge these fields into the scaffold, keeping its pages, tabs, files, runtime and tours. Keep any higher minimum API version. Remove unused grants and their commands and placements together.

```json
{
  "compatibility": { "minApiVersion": "1.7.0" },
  "permissions": { "dashboardActions": ["open.chat", "chat.dictate", "chat.readMessage"] },
  "dashboard": {
    "nativeCommands": [
      { "id": "show-chat", "action": "open.chat" },
      { "id": "dictate", "action": "chat.dictate" },
      { "id": "listen", "action": "chat.readMessage" }
    ],
    "contributions": [
      { "command": "show-chat", "slot": "nav.item" },
      { "command": "show-chat", "slot": "page.actions", "page": "home" },
      { "command": "dictate", "slot": "chat.composer.actions" },
      { "command": "listen", "slot": "chat.message.controls" }
    ]
  }
}
```

Each command needs its exact grant. Up to 16 native commands share the ID namespace with ordinary commands. The host supplies labels and approval prompts. The user chooses which navigation items to pin.

| Action | Native placements |
| --- | --- |
| `open.<destination>` | `nav.item`, `page.actions`, `home.widget`, `status.tray`, `workspace.dock`, `chat.toolbar`, `chat.header.actions`, `thread.contextMenu` |
| `chat.dictate` | `chat.composer.actions` |
| `chat.readMessage` | `chat.message.controls` on a completed assistant reply |
| `chat.autoRead` | `chat.header.actions`, `chat.composer.actions`, `chat.toolbar` |
| `chat.insertDraft` | SDK only |

Only navigation commands accept a shortcut such as `"Alt+Shift+J"`. Only `page.actions` takes a `page`. Choose the page **where the control appears** from `home`, `apps`, `help`, `chat`, `projects`, `media` or `automations`.

## Call from the app

For SDK-only actions declare the grant in `permissions.dashboardActions` and omit the native command and placement. The installed [Voice Tools manifest](examples/voice-tools/open-bot.plugin.json) and [React source](examples/voice-tools/main.tsx) show the complete flow. React uses `useBridge()` under `PluginProvider`. In plain TypeScript await `openbot.system.info()` during setup. Check the optional namespace and `supports` for each method before enabling its button.

For a Chat picker, request `open.chat` and call this from a button handler. Handle denial or unavailability in the app.

```ts
if (openbot.navigation && openbot.supports("navigation.open")) {
  const receipt = await openbot.navigation.open({
    destination: "chat", target: "beside", pick: true,
  })
}
```

Grant each destination separately. The seven page names above plus `voice` and `language` settings are valid destinations. The default target is `"current"`. Use `pick: true` only for Chat conversations, Projects and files, Media albums and items, or Automations jobs. The host selects the resource. Never pass URLs, paths or IDs. Opening a page grants no access to its data. Admin, sign-in and approval screens stay protected.

| Grant | Call on `openbot.chat` | Behavior |
| --- | --- | --- |
| `chat.dictate` | `stt.start()`, `stt.stop(handle)`, `stt.cancel(handle)` | Stop transcribes into the draft. Cancel discards the take. |
| `chat.readMessage` | `tts.speak({target: "pick"})` or `tts.speak({target: "latestReply"})`, then `tts.stop(handle)` if needed | Plays one eligible reply. |
| `chat.autoRead` | `tts.setAutoRead(true)` or `tts.setAutoRead(false)` | Reads future replies in this conversation for up to ten minutes. The saved preference stays unchanged. |
| `chat.insertDraft` | `composer.insert({text})` | Review and append up to 4,000 characters of plain text. Only the user sends. |

Use the full capability name, e.g. `openbot.supports("chat.stt.start")`. Request each action from a visible app on a user gesture. Keep returned handles in that document only. Leave Stop and Cancel available during pending work. Never persist handles, repeat actions on mount or retry a timeout automatically.

The host reviews requests. Speech may cost money and sends audio or text to the approved provider. The requesting app receives a receipt without conversation content, audio or transcripts. Show `accepted` as started and `completed` as finished. A page change can close the calling frame before a receipt arrives. If the app becomes hidden on mobile or Desktop Mode, offer a fresh native action in Chat.

## Verify

After [review](review.md), use `ob-plugin dev DIR` and exercise **Dashboard actions → Deny** and **Mock receipts only**. These simulate outcomes without recording, navigating or billing. In the installed build check the requested placement, approval and refusal, Back, narrow screens and an unsupported feature. For speech, verify Stop, Cancel, switching threads or providers and disabling the plugin mid-operation. Confirm the draft remains unsent and no action repeats on return.
