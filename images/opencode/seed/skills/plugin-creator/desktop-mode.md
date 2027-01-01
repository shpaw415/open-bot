# Desktop Mode for plugin app tabs

Use this card for multiple copies, window controls, live handoffs or recovery. Users enter the optional dashboard workspace from **Apps → Desktop Mode** (`/desk`). Classic is the default. Linux Desktop (`/desktop`) runs native programs separately.

## Choose the right surface

Use a regular `kind: "app"` tab (`pages-theme.md`). Desktop Mode needs no additional manifest permission. Declarative pages and external iframe tabs open in Classic. The host owns **New window**, taskbar pins, switching and restoring. It allows eight windows total, including one Chat, and at most three copies of each app tab. A narrow screen shows one at a time.

Use the injected `window.openbot` in the app page. For exact types read `~/.config/opencode/skills/plugin/sdk.ts` (`OpenBot["window"]`, `WindowState`, `SnapPlacement`). Leave frame URLs, document channels, session handles and `/api/desk-frames/*` to the host. Never mint or renew a frame yourself.

## Discover capabilities at runtime

Await `openbot.system.info()` before calling `openbot.supports("window.snap")` or checking another action by its full name. A method can exist when a host refuses it. A standalone preview can lack the entire bridge. Keep the app usable without window controls.

Read `openbot.window.state` initially (it can be `null`), then subscribe with `openbot.window.onChange(listener)`. Call the returned unsubscribe function on teardown.

- `mode === "desktop"` identifies the workspace. Older hosts can omit `mode`. Desktop reports `split: false` even when two windows are snapped side by side.
- `active` identifies the focused window. Another copy can still be `visible`. Pause polling and live connections when hidden, minimized or covered. Reconnect once on return. Document visibility alone misses changes inside the dashboard.
- `minimized` and `placement` are optional. Placement can be `free`, `maximized` or a snap preset.

| Request on `openbot.window` | Use |
| --- | --- |
| `minimize()` | Minimize this window. The user restores it from the taskbar. |
| `snap(placement)` | Request `left`, `right`, `nw`, `ne`, `sw` or `se`. A preset may not fit. Hide snap and maximize on mobile when absent. |
| `setTitle(text)` | Set a plain subtitle up to 80 characters. Omit secrets, control characters and bidi overrides. Pass `null` to clear. The host keeps the app identity and copy number. |
| `setDirty(boolean)` | Mark a changed draft immediately. Clear only after a successful durable save of the latest edit or explicit discard. A failed save leaves the warning in place. |
| `open(tabId, { path, params })`, `focus()`, `maximize()`, `close()` | These affect the caller. Use a bare own-app tab ID for replacement. A background copy cannot take focus. `openbot.pane.navigate(path)` also replaces the current document. `pane.setWidth` is for Classic splits. |
| `save(value)`, `restore()`, `status(command, label, progress?)` | Checkpoint UI state as described below. Status belongs to a declared widget or tray command and can be updated by multiple copies. |

Layout requests return `Promise<true>` on acceptance. Initiate layout and navigation from a user action in the active, visible window. Handle cancellation, `pane_refused`, timeout and lost access without retrying or dropping edits. A dialog or drag can interrupt device access. Offer a fresh user action when needed.

### Example for an optional snap button

Copy the [SDK types](panels.md) beside this TypeScript module. Call `const dispose = await bindSnap(window.openbot, button, message)` after rendering a button and a status element. Call `dispose()` when removing them. The rest of the UI should work independently.

```ts
import type { OpenBot, WindowState } from "./sdk"

async function bindSnap(ob: OpenBot | undefined, button: HTMLButtonElement, message: HTMLElement) {
  button.hidden = true
  if (!ob?.window) return () => {}
  try {
    await ob.system.info()
  } catch {
    return () => {}
  }
  const render = (state: WindowState | null) => {
    button.hidden = !ob.supports("window.snap")
    button.disabled = !state?.active || !state.visible
  }
  const snap = async () => {
    try {
      await ob.window.snap("right")
      message.textContent = ""
    } catch {
      message.textContent = "Could not snap this window."
    }
  }
  const unsubscribe = ob.window.onChange(render)
  render(ob.window.state)
  button.addEventListener("click", snap)
  return () => {
    unsubscribe()
    button.removeEventListener("click", snap)
  }
}
```

## Keep copies independent

- For a default tab, `await openbot.window.save({ filter })` stores up to 16,384 serialized JSON characters. Use `save(null)` to clear. Validate `await openbot.window.restore()` as untrusted input. Ignore a late restore if the person has already edited the filter. Handle unavailable storage.
- Use `openbot.storage.set("filter", filter, "window")` and the same scope for reads if you need separate keys. The omitted scope defaults to `"user"` and can mix copies. Keep documents in durable storage such as `openbot.db`. Neither a checkpoint nor `setDirty` saves a document.
- A same-tab reload parks windows until **Resume**. The host can recover a default copy's checkpoint. A contextual launch, including arguments delivered live, can resume as a fresh default view. Never replay a file, command or consent. Closing, replacement, sign-out or a changed installation can invalidate a copy's state. An expired frame can lose unsaved edits.
- A thread action stays bound to the original conversation. Switching Chat away suspends interaction with that view. Return to the original conversation or launch a new action. Use `apps-handoff.md` for choosing a receiver and the `intent` skill for live exchanges.

## Check the installed result

`ob-plugin dev` covers the fallback. Verify Desktop behavior in the signed-in dashboard when available. Use two copies with distinct filters, snap both, minimize one and cancel a dirty close in the other. Verify the correct copy receives a reviewed handoff. Save edits, reload, then resume each default copy separately. Check narrow-screen switching and Classic without Desktop capabilities. Report any checks that still require the user's dashboard.
