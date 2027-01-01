# Inline chat renderers

Use `chat.renderers` (plugin API 1.2.0+) to turn a fenced code block in an assistant reply into a diagram or widget. For a declarative `plugin-card`, use `textbox.renderers` instead.

## Show a preview

For [OpenUI](https://www.openui.com/) checklists, tables, cards and bar charts, use the [built-in chat components](../ui/SKILL.md#openui-in-chat) in the `ui` skill. No plugin is required. A plugin the person selects for that language takes over until sharing ends. **Stop sharing** restores the built-in preview or source.

For Mermaid or a custom component library, run `ob-plugin list` and check the candidate with `ob-plugin inspect <id> | jq '{enabled, permissions}'`. The permission summary names the supported languages. If nothing matches, [find a plugin](find.md).

Write the block directly in the assistant reply. Use the language the plugin declares. For OpenUI, use components from that plugin's library. The local Chat Previews plugin supports both examples below. Its OpenUI library exposes `Checklist(title, items)`.

```mermaid
flowchart LR
  Draft --> Review --> Ship
```

```openui
root = Checklist("Release", ["Run tests", "Review changes", "Publish"])
```

Let the user choose a trusted plugin above the block. Never click consent for them. The choice shares matching assistant blocks in this chat, including earlier blocks as they come into view and future replies. **Source** shows the code. **Stop sharing** removes plugin previews for that language. A conversation switch, page exit, disconnect or plugin replacement clears the choice.

If only code appears, check the [install status](status.md), language and host version. User messages, file previews, promoted cron results, mixed-role bubbles and blocks over 65,536 UTF-16 code units stay unshared. If a preview fails, keep the source available and check the plugin's syntax and supported components.

## Build a renderer

Follow the [plugin creator workflow](../plugin-creator/SKILL.md). For a minimal `lines` preview, merge these fields into the manifest.

```json
{
  "compatibility": { "minApiVersion": "1.2.0" },
  "files": [{ "name": "lines.html", "source": "view/lines.html", "exec": false }],
  "chat": {
    "renderers": [{ "id": "lines", "languages": ["lines"], "entry": "view/lines.html" }]
  }
}
```

Write the renderer in strict TypeScript with the [plugin SDK](../plugin-creator/panels.md) types. In `view/lines.html`, put `<ol></ol>` before the inline script containing the compiled JavaScript. Follow [source review](../plugin-creator/review.md) before building and review the final HTML again after generation. Register before `DOMContentLoaded`. Each call replaces the full block. Treat source as untrusted text.

```ts
window.openbotRenderer?.onRender(({ source, streaming }) => {
  const list = document.querySelector("ol")
  if (!list) throw new Error("Missing list")
  list.setAttribute("aria-busy", String(streaming))
  list.replaceChildren(...source.split("\n").map(line => {
    const item = document.createElement("li")
    item.textContent = line
    return item
  }))
})
```

- Declare up to eight renderers with unique IDs and up to eight lowercase languages each. Each language belongs to one renderer per plugin. `plugin-card` is reserved.
- Use a non-vendored HTML `entry`. Optional `scripts` run up to eight local browser JS bundles in order before the HTML. All paths are `files[].source` with `exec: false`. Keep unique renderer files within 8 MiB total. See [vendored libraries](../plugin-creator/payloads.md).
- Set `interactive: true` for keyboard and pointer input. Height adjusts automatically unless `autoHeight: false` fixes it at 240 px. Keep interactions inside the sandbox. It receives no dashboard bridge, credentials or surrounding chat. No page server or `permissions.messages` grant is needed.
- Allow incomplete input while streaming. If the callback throws while streaming, the host retries on the next update. A final error, missing callback or 12-second timeout falls back to source.
- Include UI/UX in [source review](../plugin-creator/review.md), even for a renderer-only plugin. After approval, [install](install.md) and check a real assistant reply, partial input, invalid syntax, mobile width and revocation. Reinstall after edits because the host snapshots the files at install.
