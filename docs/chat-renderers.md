# Inline chat renderers

## Built-in OpenUI

The dashboard renders [OpenUI](https://www.openui.com/) in completed assistant replies. Ask for an OpenUI checklist or a table and chart comparing two options. The [desktop agent's UI skill](../images/opencode/seed/skills/ui/SKILL.md#openui-in-chat) has ready-to-use examples and limits. No plugin, gateway or extra model credentials are required.

````markdown
```openui
root = Stack([results, next])
results = BarChart("Tests by suite", ["Web", "Server"], [18, 26])
next = Checklist("Release", ["Check the changelog", "Verify the build"])
```
````

The built-in library accepts `Card(title, text)`, `Checklist(title, items)`, `Table(title, columns, rows)` and `BarChart(title, labels, values)`. Use one as `root` or group up to six named components with `Stack`. Use one assignment per line and JSON literals for arguments. Quote IDs and exact display values in tables. Unsafe integers and numbers that lose precision fall back to source. Both `openui` and `openui-lang` fences work, regardless of case.

Chat loads the [OpenUI Lang](https://www.openui.com/docs/openui-lang) parser on demand. It checks the source before resolving references, validates the resulting components and renders plain text and local controls. Blocks still streaming, unclosed fences, invalid programs and blocks over 16,384 UTF-16 code units stay as copyable code. **Source** reveals the original code below a preview. Checkmarks are temporary and disappear when the preview unmounts. They never submit an answer, grant permission or update the message.

## Plugin previews

Plugin API 1.2.0 lets a plugin display an assistant's fenced code block in the conversation. A user can choose a renderer for each language, inspect and copy the original source, or stop sharing. The [Chat Previews example](../examples/chat-renderers/README.md) includes a Mermaid diagram and a small interactive OpenUI library.

## What the user shares

The dashboard offers enabled plugins above the built-in preview or ordinary code block. Clicking a plugin shares matching assistant blocks in the open conversation, including matching history as it comes into view and subsequent replies. If two plugins claim the same language, the user chooses one. The chosen plugin takes over for that language, with its own syntax, streaming and size rules. **Stop sharing** restores the built-in preview or code. Switching conversations, leaving the page, losing the event socket or replacing the installation clears the choice. No grant is stored on disk.

The renderer receives the language, the full source of one block and a streaming flag. A separate message carries the current public color palette and mode. It gets no thread identifier, surrounding messages, credentials or dashboard bridge. User messages, promoted cron results, mixed-role bubbles, files and separate transcript views are excluded. Existing `plugin-card` blocks still use `textbox.renderers`.

Only share blocks with plugins you trust. Each renderer executes its own JavaScript in a sandboxed frame. The content security policy blocks external scripts, network requests via fetch and remote subresources. A sandboxed frame can still attempt to navigate itself, so treat the selected plugin as a recipient of the block. The host sends updates over a private message port bound to the original document and retires the preview on a second load.

## Follow the dashboard palette

The host delivers the current palette on the existing private port before the first draw. CSS variables, the root `data-ob-theme` attribute and the native color scheme update in place. A palette switch preserves local input and never replays a block or acknowledges a pending draw. Provide fallbacks for older dashboards.

```css
body {
  color: var(--ob-text, CanvasText);
  background: var(--ob-message, Canvas);
}
```

For a canvas, register `window.openbotRenderer.onTheme?.(({ mode, tokens }) => { ... })` before `DOMContentLoaded`. It returns an unsubscribe function. Keep the latest snapshot for subsequent draws and repaint any existing canvas from local state. A change may arrive while an asynchronous draw is pending. The callback receives only the mode and public colors, without the theme provider, conversation or source. This renderer API remains separate from the ordinary app SDK.

## Add a renderer

Add these fields to the manifest and ship the HTML file alongside it.

```json
{
  "compatibility": { "minApiVersion": "1.2.0" },
  "files": [
    { "name": "lines.html", "source": "renderers/lines.html", "exec": false }
  ],
  "chat": {
    "renderers": [
      {
        "id": "lines",
        "languages": ["lines"],
        "entry": "renderers/lines.html",
        "interactive": false,
        "autoHeight": true
      }
    ]
  }
}
```

In `renderers/lines.html`, register a callback before `DOMContentLoaded`. This example displays an ordered list. Treat the source as untrusted data.

```html
<ol></ol>
<script>
  window.openbotRenderer.onRender(({ source }) => {
    const items = source.split("\n").map(line => {
      const item = document.createElement("li")
      item.textContent = line
      return item
    })
    document.querySelector("ol").replaceChildren(...items)
  })
</script>
```

A reply with this Markdown will offer the renderer.

````markdown
```lines
Build
Test
Ship
```
````

- Declare 1–8 renderers, each with a unique slug and 1–8 lowercase languages. A language can appear once per plugin. Matching is case-insensitive. The name `plugin-card` is reserved.
- `entry` is a non-vendored HTML fragment. Optional `scripts` lists up to eight classic browser JavaScript bundles in execution order. Scripts run before the fragment. All paths reference `files[].source` with `exec: false`. Bundle dependencies locally. An unchanged npm file may use the existing `vendored` declaration. The combined limit is 8 MiB of unique UTF-8 payload.
- A renderer needs neither a page server nor message middleware. The iframe runs with `sandbox="allow-scripts"`. Forms, popups, parent access and the ordinary plugin SDK are unavailable. Set `interactive: true` to allow local pointer and keyboard input. Keep controls within the frame.
- `autoHeight` defaults to true. The host sizes the frame from the body, within 48–4096 px, and scrolls previews taller than 800 px. Setting it to false gives a fixed 240 px frame.
- `onRender` takes a synchronous or asynchronous callback receiving `{language, source, streaming}`. See `ChatRenderInput` and `ChatRendererApi` in the [SDK](../packages/plugin-kit/src/sdk.ts). Updates replace the complete source, with intermediate updates coalesced during a draw. A throw while streaming lets the next partial or final update retry. A final error, missing callback, or 12-second startup or draw timeout falls back to code. Blocks longer than 65,536 UTF-16 code units stay as code.

## Rollout and verification

For built-in OpenUI, ship the dashboard and rebuild the desktop seed with `bun run images && bun run update` so agents receive the new instructions. No migration, provider configuration or marketplace update is needed. Run `bun test apps/web/src/openui.test.ts`, `bun test images/opencode/seed-agents.test.ts`, `bun test packages/plugin-kit/src/docs.test.ts`, `bun run gen:agents --check` and the Chrome verification below. Check the web and docs builds and run `bun run typecheck`.

### Plugin renderer API

Ship control, plugin-kit and the dashboard together with `bun run update`. Migration 0047 stores the declared renderer files separately from frequently read install records. The install transaction captures immutable payloads. Replacement and deletion triggers clear previous files. Keep the table and triggers on rollback. Rebuild the desktop image for the seed guide, schema and SDK with `bun run images && bun run update`. Deploy the marketplace and review worker together for disclosure and review rules. Plugins that cap their host API below 1.2.0 will fail compatibility validation on the new host.

The dashboard fetches a bundle as private, non-cacheable JSON from `GET /api/plugins/installed/:plugin/chat-renderers/:renderer?revision=...`. Agent requests, disabled or released installations and stale revisions are refused. The route never reads a path supplied by a chat message.

Run `bun test packages/plugin-kit/src/chat-renderers.test.ts apps/web/src/chat-renderer-frame.test.ts apps/control/src/plugins.test.ts apps/control/src/pack-plugin-release.test.ts packages/db/src/frame-revision.test.ts`. For real rendering in Chrome, follow the [example verification steps](../examples/chat-renderers/README.md).
