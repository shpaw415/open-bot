# Adjust dashboard bindings

1. Check `ob-plugin conflicts` for adjusted claims or `ob-plugin conflicts --all` for all active bindings. The host disambiguates overlapping mentions and slash commands. Use the current `name` without the prefix. Respect user choices.
2. If a change is needed, run `ob-plugin overrides preview KEY CURRENT NAME`. Pick a free name. Keep existing working shortcuts intact.
3. Apply the same arguments with `ob-plugin overrides set KEY CURRENT NAME`. Check `verified` or read back with `conflicts --all` if delivery is uncertain. Explain the shortcut the user can now use.
4. To undo a change, use `ob-plugin overrides undo UNDO_ID` with its `undoId`. To restore automatic naming, use `ob-plugin overrides reset KEY CURRENT`.

## Choose a binding

- **Keyboard.** Check `keyboard` for each `commandId` and actual Alt+Shift+letter/digit combination. An empty binding means search only. Thread actions need an open conversation.
- **Theme.** Only apply a requested choice listed under `theme.choices`. For example, preview `ob-plugin overrides preview theme default stock-dashboard:forest` before setting it.
- **Classic workspace.** For “keep notes beside chat”, look up `dock` and `layout`. Explain what opens on the next split. See [dashboard examples](reference/dashboard-pages.md).
- **Desktop Mode.** For independent windows and taskbar pins, see [Desktop Mode](../plugin-creator/desktop-mode.md).
