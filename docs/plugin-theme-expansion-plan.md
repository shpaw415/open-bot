# Expanding Open-bot plugin themes

Original design · 2026-12-22 · plugin API 1.5.0 baseline · checked against main at `81e1c291`

See the [API 1.6.0 implementation guide](plugin-appearance.md) for the current contract and verification.

**Start by letting plugin apps read 16 colors while theme authors still supply seven.** Then let users combine a palette with optional styles for the shell, chat and Desktop. A plugin should be able to offer a complete theme without a page server, scripts or permissions.

For example, selecting Forest could update the dashboard, an open Stock form, a floating voice control and an inline diagram without losing the form draft or replaying a chat message. The user could keep Forest's colors and independently choose compact navigation, rounded windows and flat chat messages.

The [existing appearance proposal](plugin-appearance-spec.md) covers tokens, cursors, branding, shell chrome, chat, agent cues, sounds and packs. Its API 1.2.0 target predates the [current contract](../packages/plugin-kit/src/manifest.ts#L46). This plan brings forward the parts that work without new assets or privileged runtime calls. All additions below are proposed.

## What works today

- **Providing a theme.** A plugin can declare up to four [dashboard themes](../packages/plugin-kit/src/shell.ts#L406). Each supplies seven opaque hex colors for both light and dark modes. The [validator](../packages/plugin-kit/src/shell.ts#L104) checks text, muted text and links on the background and surface, plus white on primary. A stripped-down Stock manifest containing only metadata and its Forest theme passes validation.
- **Selecting a theme.** Config → Plugins offers a [picker and undo](../apps/web/src/Plugins.tsx#L2611). Install does not activate a theme. Disabling the provider restores the built-in palette. An agent can change an automatic selection and cannot overwrite the user's manual choice. [Selection tests](../apps/control/src/plugin-names.test.ts#L247) cover this distinction.
- **Consuming a theme.** App frames receive live [mode, tokens and change events](../packages/plugin-kit/src/sdk.ts#L525) plus CSS variables. [Classic and Desktop share AppTab](../apps/web/src/plugin-tabs.tsx#L1586), including the app content of panels, modals and floating widgets. Host-rendered cards inherit host styles. Sandboxed [inline chat renderers](../apps/web/src/chat-renderer-frame.ts#L16) have their own drawing protocol. Arbitrary external iframe URLs are outside the bridge.
- **Current limit.** The [closed schema](../packages/plugin-kit/schema/open-bot.plugin.schema.json#L1468) rejects both `dashboard.themes[0].light.elevated` and `dashboard.appearance`. The [shell mapper](../apps/web/src/plugin-theme.ts#L35) collapses navigation onto the background, elevated cards and messages onto the surface, and secondary text onto muted. The [built-in theme](../apps/web/src/app.css#L14) distinguishes these roles.

## 1. Fix the gaps and expose more colors

Use one pure resolver for built-ins, selected themes, the shell, mui-lite, frame snapshots and the [local simulator](../scripts/plugin-dev-shell.ts#L279). Keep the existing required palette keys and their meanings. Derive nine optional values after resolving the active mode. The host controls the mapping to CSS, including any private shell aliases.

| Proposed public token | What an author can use it for | Safe starting value |
| --- | --- | --- |
| `nav` | Sidebar or tab strip | Background |
| `elevated` | Menus, hover surfaces and raised cards | Surface |
| `message` | Chat and conversation cards | Surface |
| `secondary` | Supporting text distinct from fine print | Muted |
| `on-primary` | Button labels and icons | White under the existing palette rules |
| `focus` | Keyboard focus ring | Accent checked against adjacent surfaces |
| `success`, `warning`, `danger` | Status labels and indicators | Host-chosen readable colors with text or icons to convey meaning |

Preserve `background`, `surface`, `text`, `muted`, `border`, `accent` and `primary`. Use the same spelling in JS and `--ob-<token>` variables. Keep the seven-key manifest type separate from the expanded read-only SDK type. An app can adopt the new CSS incrementally.

```css
.panel { background: var(--ob-elevated, var(--ob-surface, Canvas)); }
.save {
  background: var(--ob-primary, Highlight);
  color: var(--ob-on-primary, HighlightText);
}
.save:focus-visible { outline: 3px solid var(--ob-focus, var(--ob-accent, Highlight)); outline-offset: 2px; }
```

- Validate the final foreground/background pairs in both modes, including cross-plugin combinations. Target 4.5:1 for ordinary text and 3:1 for focus against adjacent surfaces. If a tint fails, reuse the validated surface. Recheck derived colors too. A fixed 6% blend of black into white turns a passing `#767676` label into a failing one. Use a two-tone focus ring where a single color cannot work.
- Keep the [existing frame message](../apps/control/src/plugin-frame-bridge.ts#L796) for public colors. Allowlist keys and hex values, preserve seven-key senders, compare all resolved keys, and clear removed overrides. Update once per changed snapshot even when mode stays the same. Never send provider IDs, asset URLs, protected-screen state or account information.
- Use the current [React hook](../packages/plugin-react/src/index.tsx#L61) and [App mapping](../packages/plugin-ui/src/index.tsx#L38). Both copy token keys. CSS adoption can start in examples without changing the pinned UI libraries. Fix [Floating Voice](../examples/floating-voice/styles.css#L4), which references shell-only button variables. Use the public names above.
- Distinguish mode hints from token readiness. A manual embed may have `data-ob-theme` before any colors arrive. Keep CSS defaults valid indefinitely. [Managed embeds](../apps/control/src/plugin-frame-bridge.ts#L1564) should forward snapshots on load, ready and change, then detach on destroy. Keep [Desktop's private transport](../apps/web/src/desktop/frame-transport.ts#L33) closed after retirement.
- Give the simulator the same palettes, plus a custom selection and same-mode switch. Test an explicit user mode choice followed by an OS change. The current [OS listener](../apps/web/src/theme.tsx#L175) checks storage only on mount.

## 2. Reach inline chat content

Add a distinct theme message to the [renderer port](../apps/web/src/chat-renderer-frame.ts#L31). Deliver the latest snapshot before the first draw, then update root CSS independently. Offer a renderer-only callback for canvas diagrams that need repainting. A theme change must never call the content handler, resend source, acknowledge a draw, restart a stream or change a conversation grant. Preserve proof checks, disposal and the renderer's isolated SDK. Test a theme switch during an asynchronous draw and after revocation.

## 3. Let plugins offer more than a palette

Introduce a narrow subset of `dashboard.appearance.tokens[]` at the next available plugin API minor, tentatively 1.6.0. The following is a proposed manifest fragment for a style that can be paired with any palette.

```json
{
  "compatibility": { "minApiVersion": "1.6.0" },
  "dashboard": {
    "appearance": {
      "tokens": [{
        "id": "quiet",
        "name": "Quiet",
        "density": "comfortable",
        "radius": "rounded",
        "shadowStyle": "soft",
        "colors": {
          "light": { "elevated": "#f4f7f5", "message": "#ebf4ed" },
          "dark": { "elevated": "#1c3029", "message": "#21372e" }
        }
      }]
    }
  }
}
```

Use closed enums and per-mode hex overrides. Start with elevated and message surfaces, density, corner radius, borders, shadows and motion presets. Respect reduced motion, forced colors and minimum control sizes. Keep critical status, consent, sign-in, vault, recovery and destructive controls under host styling. Exclude arbitrary host CSS, executable callbacks and DOM selectors.

Add a preview in Appearance settings with both modes, actual buttons, keyboard focus, a message, a status label and a Desktop window. Preview locally, then apply explicitly. Show fallback reasons, undo and reset. Preserve a built-in recovery view even if a style fails. Restore defaults on disable, removal or missing revisions. Keep new slots user-only and retain the current agent rules for legacy palettes unless separately changed. Test protected dialogs, either split pane, sign-out and account switching.

## 4. Expand by surface

| Priority | Where | User-visible options |
| --- | --- | --- |
| Next | Classic and Desktop | Header, navigation indicator, dock, active window title, window corners and shadow presets |
| Next | Chat | Flat, card or bubble messages, composer shape, code blocks, quotes, diff colors and thinking indicators |
| Next | Packs | Combine independently selectable styles, preview the result, apply together and undo only when affected choices still match |
| Separate opt-in | [IDE](../apps/web/src/ide/theme.ts#L45), terminal and charts | Editor chrome, syntax, terminal ANSI and chart series palettes with their own readability tests |
| Later | Assets and reactions | Reviewed fonts, marks, wallpapers, mascots, cursors and muted-by-default sounds. Keep reactions host-rendered. Review asset limits, accessibility and any new runtime authority separately |

## Verification and rollout

Reproduce these cases before expanding the manifest. The figures below come from source colors and the plugin-kit luminance calculation, without browser rendering.

- [Forest dark](../examples/stock-dashboard/open-bot.plugin.json#L78) passes validation. The [React focus outline](../packages/plugin-ui/src/style.css#L65) uses primary, which has **2.10:1** contrast against Forest's surface. Accent yields **9.27:1**.
- The simulator's dark primary `#93c5fd` has **1.80:1** against white and fails the current palette rule.
- A valid dark palette can set both surfaces to `#f0857d` with dark text and links. The built-in danger foreground then has **1.00:1** contrast. Verify a readable status fallback after composition.

Run plugin-kit schema and shell checks, plugin-names, plugin-frame-bridge, plugin-commands, plugin-tabs bridge, Desktop frame and peer, chat-renderer-frame, plugin-react and plugin-dev-shell suites separately. Exercise Stock and Floating Voice in plain and React versions, two Desktop copies, a nested embed and a streaming renderer. Verify theme changes preserve focus, drafts, scroll and frame identity.

Ship read-only colors with control, web, SDK, simulator and seed guides. No new grant or database table is needed for this step. For manifest additions, update schema, normalization, compatibility checks, marketplace review and disclosure before publishing producers. Audit existing `maxApiVersion` caps before bumping the host. Roll out readers first, then control, dashboard, CLI and the rebuilt desktop together. If [pinned React sources](../packages/plugin-build/src/runtime.ts) change, publish a new compiler catalog and retain prior builders for recovery. On rollback, restore built-in styles and preserve user choices for a compatible host.
