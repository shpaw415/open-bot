# Chat Previews

This local example uses the [chat renderer API](../../docs/chat-renderers.md) to draw Mermaid diagrams and render an OpenUI `Checklist(title, items)`. The checkboxes are local to the preview. They do not send a message or save state after the frame closes.

Chat also has a [built-in OpenUI library](../../docs/chat-renderers.md#built-in-openui). Installing this example lets you test an alternative renderer. Choosing **chat-previews** for `openui` switches to the plugin's checklist-only library. **Stop sharing** restores the built-in preview or code.

## Build

From this directory with npm and Bun installed, run

```sh
npm ci --workspaces=false --ignore-scripts
bun run build
```

The build stages the manifest and four payload files in `dist/chat-previews/`. Copy that folder to `~/plugins-create/chat-previews` in an updated Open Bot desktop. For an agent installation, complete the normal plugin council review on that exact folder. Then run `ob-plugin install --path ~/plugins-create/chat-previews` and review the requested capabilities.

The generated JavaScript stays out of Git. This example targets local installs. The OpenUI bundle exceeds the marketplace's 250,000-character single-file review window. A published plugin needs its own repository and tagged payloads. Split the bundle or use verified vendor files for full automated review.

## Try it

Ask for a Mermaid flowchart in a fenced `mermaid` block, or an OpenUI checklist in a fenced `openui` block using this syntax.

````markdown
```mermaid
flowchart LR
  Draft --> Review --> Ship
```

```openui
root = Checklist("Release", ["Run tests", "Review changes", "Publish"])
```
````

Click **chat-previews** above each block to share that language in the conversation. The diagram uses Mermaid's strict mode and refuses configuration and click directives. The OpenUI library exposes only the checklist component. Extend `openui.tsx` to support additional components.

## Browser verification

After the build, run `node scripts/verify-chat-renderers.cjs` from the repository root with `playwright-core` available on `NODE_PATH` and `CHROME_PATH` set to a Chrome executable. The script intercepts the plugin list, bundle requests and event socket. It uses the dashboard Markdown components, CSS and real example bundles to check consent, interaction, streaming, mobile layout, revocation and invalid-source fallback.
