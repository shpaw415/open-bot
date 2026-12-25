# Plugin themes and appearance packs · API 1.6.0

Start with `ob-plugin new evening-star --template theme`. The generated plugin contains a manifest, README and configuration guide. It needs no app, page server, scripts or permissions. [Night Garden](../examples/appearance/open-bot.plugin.json) shows a full pack with a palette, pixel artwork, a cat mascot, a chime and optional developer tools.

## Test a theme before installation

After council approval, launch `ob-plugin dev DIR` for a theme-only checkout. For a plugin with a page or server, add `--theme` before the optional `--port N`. This isolates the theme from the app. Use regular `dev` separately for the app. Static `ob-plugin test DIR` still reports `mode: "none"` for a theme with no app.

Read the single JSON line with `mode: "theme"`. Keep its loopback URLs private. Open `url` on the desktop to change presets, try both modes, or select Fit, Mobile (390 px) or Split (400 px). Width is capped by the available space. Open `stageUrl` to give the preview the entire browser viewport. Both pages follow the same simulator settings. Each page keeps its own sample messages, notes and sound opt-in in memory. The studio never runs the plugin, installs a pack or saves to the account.

For an agent session, replace `SESSION`, `DIR` and `FILE` with the screen ID, approved directory and a temporary PNG path. The launcher returns a registry ID in `.id`. Use it for logs and cleanup. The simulator writes the preview URLs to its job log. This example captures one view and stops the job on exit. Add further checks before the subshell ends to keep using the same preview.

```sh
(
  set -eu
  job=$(ob-process start --name review-theme --session SESSION -- ob-plugin dev DIR --theme)
  id=$(printf '%s\n' "$job" | jq -er '.id')
  trap 'ob-process stop "$id"' EXIT
  for attempt in $(seq 1 20); do
    receipt=$(ob-process log "$id" | jq -Rc 'fromjson? | select(.ok and .mode == "theme")' | head -n 1)
    [ -z "$receipt" ] || break
    sleep 1
  done
  [ -n "$receipt" ] || { echo "No theme receipt for $id" >&2; exit 1; }
  stageUrl=$(printf '%s\n' "$receipt" | jq -er '.stageUrl')
  controlUrl=$(printf '%s\n' "$receipt" | jq -er '.controlUrl')
  diagnosticsUrl=$(printf '%s\n' "$receipt" | jq -er '.diagnosticsUrl')
  ob-chrome --session SESSION navigate "$stageUrl"
  curl -fsS -H 'Content-Type: application/json' -d '{"theme":"dark","view":"chat"}' "$controlUrl"
  for attempt in $(seq 1 10); do
    ready=$(ob-chrome --session SESSION eval '!!document.querySelector(".sample[data-view=chat][data-mode=dark][data-overflow=false][data-forced-colors=false]")' --raw)
    [ "$ready" != true ] || break
    sleep 1
  done
  [ "$ready" = true ] || { echo "Check layout, forced colors and the browser console" >&2; exit 1; }
  ob-page --session SESSION read
  ob-vnc --session SESSION capture FILE 2
  curl -fsS "$diagnosticsUrl"
)
```

- Use `ob-page` directly on `stageUrl`. From the studio's `url`, use `--frame` for component interactions. Wait for the requested `data-view`, `data-mode` and `data-overflow="false"` on `.sample`. When `data-forced-colors="true"`, the system overrides the theme. Check accessibility separately and repeat the palette check with forced colors off. Read the captures at desktop and mobile widths in both modes. Check keyboard focus and the browser console.
- In Chat, type a draft, change modes and confirm it survives. Send it locally. In Desktop, type in Notes, minimize, check a task and return to Notes. In Controls, try a field, save the sample and inspect the protected dialog. Check Tools with and without an editor, terminal or chart preset. These are color samples using the dashboard mappings. Colors lists the 16 public tokens.
- `GET stateUrl` returns the current settings. Send JSON to `controlUrl` to change `theme` (light or dark), `view` (chat, desktop, controls, tools or colors), `viewport` (fit, mobile or split), `pack` (local ID), or `selection` (slot to local ID, empty string for built-in). For Night Garden try `{"pack":"garden","selection":{"tools":"forest"}}`. A pack changes its named slots. Individual choices apply last. `{"reset":true}` clears styles. Audio always requires a separate local choice.
- `GET diagnosticsUrl` reports both palettes, minimum text and focus contrast ratios and any replaced tints. Check `ok` and inspect both the fallback and the intended tint. Layout and behavior require a browser check. No active account, page server or plugin permissions are needed in the preview.
- For manual sessions stop with `ob-process stop "$id"`. Edits require a fresh review and launch. Keep installed checks separate, including mixing providers and undo.

## Try a pack

1. Validate and review the plugin like any other plugin. A theme-only plugin has no app to launch. Its CLI test reports mode `none`.
2. Install and enable the reviewed version. Open **Config → Appearance** and choose a pack. Preview both modes, tab to the sample button and try it. Cancel discards the draft. The sample buttons send no messages.
3. Change any individual selection, even one from another plugin. A pack replaces only its named choices and preserves the other edits in your draft. A new sound selection starts muted. Check the sound box separately to hear it and keep notification sounds enabled on this device.
4. Apply, then return to the workspace. The header's light/dark switch changes the mode. **Undo last change** restores the previous saved combination. **Reset to built-in** clears every style and returns to the stock palette. A changed installation or another palette edit can invalidate undo.
5. If you need the built-in UI immediately, load `/config/appearance?safe-ui=1`. This bypass lasts through in-app navigation until reload. Reset the selection to make it permanent.

The original **Config → Plugins → Dashboard theme** picker and agent palette commands still work. Changing the palette there leaves the other styles alone. Only a signed-in dashboard user can select the new style groups.

## Read live colors

Themes still declare seven `#RRGGBB` values in both `light` and `dark`. The host resolves the following public values for app frames. Use the key directly in `openbot.theme.tokens` or prefix it with `--ob-` for CSS.

| Use | Keys |
| --- | --- |
| Original palette | `background`, `surface`, `text`, `muted`, `border`, `accent`, `primary` |
| Panels and messages | `nav`, `elevated`, `message`, `secondary` |
| Actions | `on-primary`, `focus` |
| Status | `success`, `warning`, `danger` |

Use `accent` for links and `primary` for fills. Keep a label or icon with each status. The [resolver](../packages/plugin-kit/src/theme.ts) checks each tint with the active text, secondary text, muted text and link colors. A failing tint reverts independently. The preview identifies rejected tints.

```css
.panel { background: var(--ob-elevated, var(--ob-surface, Canvas)); }
.save { background: var(--ob-primary, Highlight); color: var(--ob-on-primary, HighlightText); }
.save:focus-visible { outline: 3px solid var(--ob-focus, var(--ob-accent, Highlight)); outline-offset: 2px; }
```

An embedded app may have a mode before it receives colors. Keep fallbacks for that case and for older hosts. Subscribe with `openbot.theme.onChange` for canvas repainting, including changes within the same mode. React's `useTheme()` and `App` expose the same keys. [Inline renderers](chat-renderers.md) get a separate `openbotRenderer.onTheme` callback on their existing private port. Arbitrary external URLs receive no SDK.

## Offer presets

Set `compatibility.minApiVersion` to `1.6.0` for `dashboard.appearance`. Each optional list holds one to four named presets with unique local IDs and at least one setting. Use the [schema](../packages/plugin-kit/schema/open-bot.plugin.schema.json) and [allowed values](../packages/plugin-kit/src/appearance.ts) when authoring. Each pack references IDs from the same manifest.

| Manifest list | Pack key | Options |
| --- | --- | --- |
| `dashboard.themes` | `theme` | Existing seven-color pairs |
| `appearance.tokens` | `tokens` | Radius, density, border and shadow styles, motion, system/serif/mono/rounded fonts, weight, spacing and optional per-mode tints for navigation, messages and raised surfaces |
| `appearance.chromes` | `chrome` | Navigation surfaces, indicator and scrollbars |
| `appearance.desktops` | `desktop` | Wallpaper preset, artwork, dock and active title |
| `appearance.chats` | `chat` | Message shape, composer, code/quote/diff treatment, thinking indicator and animated mascot |
| `appearance.brands` | `brand` | Logo mark, artwork and a short badge |
| `appearance.cursors` | `cursor` | Pointer decoration and click or trail effects. The native cursor remains visible |
| `appearance.sounds` | `sounds` | Soft, arcade or bell cues. Volume from 0 to 0.5. Events are `navigation` by default, `notifications` or `both` |
| `appearance.tools` | `tools` | Set `editor`, `terminal` or `charts` to `palette` or `default` independently |
| `appearance.packs` | — | Combine any of the above by ID |

The `appearance` lists are inside `dashboard`. For custom logo or wallpaper artwork, supply `art` as 64 characters in row order for an 8×8 tile. Each cell is transparent (`.`), accent (`a`), primary (`p`), surface (`s`) or text (`t`). The host draws the tile, animates presets and synthesizes chimes. It accepts no plugin CSS, external asset URLs, arbitrary font files, scripts or callbacks in these settings. Modern CSS scope support is needed for component styles. The palette works independently.

Protected routes in either split pane use the built-in UI. Dialogs and protected controls keep built-in colors. Ongoing app frames receive the public palette regardless of other panes. Themed notification cues follow delivery policy, device mute and cross-tab ownership. Security and approval alerts retain the host signal. Reduced motion disables decorative animations and pointer effects. Forced colors suspends appearance overrides.

## Operator checks

`GET /api/plugins/installed` includes the active selection, audio preference, version and optional undo ID. `POST /api/plugins/appearance` accepts `apply`, `set`, `undo` or `reset` with the observed version in `expected`. The control plane resolves choices against current enabled revisions and atomically commits the palette and styles. Stale requests return 409. A provider update invalidates its new style bindings. The legacy palette follows the existing name-based selection rules. Desktop reset and account deletion clear saved choices, sound consent and undo history for that account.

Run the isolated checks in [the plugin workflow](../.github/workflows/plugin-react.yml) with Bun 1.5.0. For local Chrome verification put Playwright on NODE_PATH, set CHROME_PATH and CHROMIUM_EXECUTABLE_PATH to Chrome, build the [chat examples](../examples/chat-renderers/README.md) and run each script separately.

```sh
node scripts/verify-plugin-theme-studio.cjs
node scripts/verify-appearance-settings.cjs
node scripts/verify-appearance-stage.cjs
node scripts/verify-chat-renderers.cjs
node scripts/verify-plugin-react.cjs
node scripts/verify-desktop.cjs
```

Release marketplace and review readers first. Ship control with the updated DB package, dashboard, plugin-kit, CLI and rebuilt desktop seed together. Review installed plugins that cap `maxApiVersion` below 1.6.0 before upgrading. No schema migration or compiler catalog change is required. On downgrade, reset the choices and disable plugins requiring 1.6.0 before replacing the readers.
