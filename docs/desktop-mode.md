# Desktop Mode pilot

Desktop Mode is an opt-in workspace for the dashboard. It opens at `/desk`. Classic remains the default. Linux Desktop stays at `/desktop`. The [Phase 1 plan](desktop-mode-phase-1.md) records the design and the longer release checklist.

## Enable or roll back

1. Back up the instance. Deploy the matched control plane, web app and desktop seed with `bun run update`. Migration 0046 gives installed plugins a revision which rotates on replacement or an enablement change. It also covers updates from older writers.
2. Enable **Desktop Mode** in the setup wizard's advanced options or set `OPEN_BOT_DESKTOP_MODE=1` in `deploy/.env` and run `bun run update` to pick up the configuration. This instance-wide setting defaults to `0`. Pilot on a test instance before enabling it for everyday use.
3. Sign in and choose **Apps → Desktop Mode**. The command palette also provides an entry. An unavailable Desktop redirects to Apps. Existing Classic split links remain separate.
4. For rollback, have users save their work, set the flag to `0`, update and reload. Check Classic at `/apps`. Leave the additive column and triggers in place. Active plugin documents lose access when control restarts.

## Use the workspace

- Open Chat and an enabled app tab. Choose **Apps → New window** for a second copy. Up to eight windows fit in the workspace, including one Chat and up to three copies per app tab. Two app windows can start at once.
- Drag a title or resize at an edge. Snap to halves and corners using the title controls. Double-click a title to maximize or restore it. With the title focused, arrow keys move the window, Shift plus an arrow resizes it, and Enter focuses its app frame. Tab past the frame to reach **Return to window controls**.
- Use the taskbar to switch apps. Move among buttons with arrows, Home and End. **Switch windows** searches instance titles and manages pins. **Show desktop** remembers which windows to bring back. A narrow screen shows the selected window full-screen and keeps its desktop placement.
- A dot marks unsaved work reported by an app. Cancel a close to keep editing. A reviewed handoff targets one eligible window. If the destination becomes unavailable, start the handoff again. Leaving for a Classic page uses the dashboard's unsaved-change guard.
- **Reset layout** clears this tab's windows and their checkpoints. **Clear pins** removes the account's pins on this browser. These are independent actions.

## Recovery and limits

Reloading in the same tab leaves windows paused until **Resume**. The shell retains placement, safe app references and a conversation reference. An app can checkpoint a small filter or selection. Contextual launches reopen the default tab without their previous parameters, delivery or private checkpoint. Closing a window clears its partition. Sign-out and account changes clear the previous account's layout and window data. Pins are local to the browser and account.

**Save important work in the app before leaving.** A browser checkpoint cannot preserve arbitrary edits or a plugin's in-memory document. A frame which loses authorization is blocked. Reopening an expired window may require discarding unsaved state, and an installation change can remove the old window entirely. A failed catalog refresh keeps the layout intact. History restoration checks the account, catalog and live grants before resuming. Choose **Reconnect** after a failed check.

Each app gets an opaque sandbox and its own document channel. The control plane binds the grant to the signed-in session and installation revision. While the dashboard is visible, it renews live windows together every 45 seconds. Grants time out after 120 seconds without renewal. Closing one window retires its grant and children. Device access is interrupted on loss of interaction. Classic retains host views, floating surfaces, split sizing and modal commands. Named virtual desktops, cross-device recovery and direct file writeback remain future work.

## Plugin checklist

After `await openbot.system.info()`, check each method with `openbot.supports(...)`. Observe `openbot.window.state` and `onChange`. Pause expensive work when `visible` is false. The host controls app identity, the taskbar and creation of additional copies.

- Use `window.setTitle(text)` for a short subtitle or pass `null` to clear it. Use `window.setDirty(true)` while editing and clear it after a successful save.
- Request `window.minimize()` or `window.snap("left")` only when advertised. The other snap presets are `right`, `nw`, `ne`, `sw` and `se`. Handle refusal or cancellation.
- Use `window.save(value)` and `window.restore()` for non-sensitive JSON up to 16,384 serialized characters per checkpoint. Validate data on read. The Stock Dashboard example saves a per-window filter. Never use restored data to establish permission, route a request or replay an action.

## Verification

Run these from the repository root. The optional browser test needs Playwright and the corresponding browser binaries. It builds the dashboard and injected bridge in a temporary directory, intercepts API traffic and simulates persisted history events. No account or running instance is required.

```sh
bun run typecheck
bun run --cwd apps/web build
bun test apps/web/src/desktop apps/web/src/{routes,split,plugin-window,plugin-storage,plugin-db}.test.ts
bun test apps/control/src/{desk-frames,plugin-pages,plugin-frame-bridge,plugin-db,pack-db}.test.ts packages/db/src/frame-revision.test.ts
bun test scripts/setup-config.test.ts packages/plugin-kit/src/{docs,sdk}.test.ts
for browser in chromium firefox webkit; do node scripts/verify-desktop.cjs "$browser" || exit 1; done
```

For a pilot, repeat the walkthrough with real Stock Dashboard filters and Chat on a disposable upgraded instance. Verify simultaneous sessions, a changed installation, a real permission prompt, a hidden tab past the lease deadline and browser Back and Forward. Exercise touch, screen-reader navigation, zoom, configured pages origin, storage denial, repeated open and close cycles and backup restoration before broader rollout. The fixture test cannot establish those deployment outcomes.
