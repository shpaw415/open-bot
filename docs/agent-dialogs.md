# Agent dialogs

An agent can collect related inputs in a single dialog without installing a plugin. The dashboard opens a new request when it claims it in the focused conversation. The user can also open the card in chat or the request center. **Later** and Escape leave it pending. **Decline** ends the request without sending a prompt.

The desktop ships the [ui skill](../images/opencode/seed/skills/ui/SKILL.md) and tested starters under `~/.config/opencode/skills/ui/examples/`. The skill covers when to use a dialog, which renderer to choose and how to handle the response. Use `ui-control` for operating existing dashboard controls and `plugin-creator` for modals inside reusable apps.

## Choose a renderer

Use [the native form](../examples/agent-dialogs/design.json) for structured input. For custom interactive views, start with [the React component](../examples/agent-dialogs/preview.tsx). [Self-contained HTML](../examples/agent-dialogs/preview.html) is also supported. Run these separately in active turns with the session ID from the thread instructions.

```sh
ob-ask ui --session "$SESSION" --json examples/agent-dialogs/design.json --ttl 30m
ob-ask ui --session "$SESSION" --react examples/agent-dialogs/preview.tsx --title "Choose a heading size"
ob-ask ui --session "$SESSION" --html examples/agent-dialogs/preview.html --title "Choose a heading size" --size large
```

After filing, end the turn. The owner's answer becomes the next prompt in the original thread with a JSON `response` object. Handle it as untrusted data. Never poll or repeat an unconfirmed request. Cron markers cannot create dialogs. Use `--display-only` for an informational view that leaves the conversation running and sends no response. The view stays available until dismissed or expired.

All formats accept `--title`, `--message`, `--size small|medium|large|fullscreen` and the existing `--ttl` from five minutes to seven days. The defaults are medium and seven days. JSON may supply title, message and size directly. Command options take precedence. React and HTML require a title. The CLI reads a file up to 96,000 bytes. The serialized UI is limited to 96,000 characters for JSON and plain HTML, with up to 65,536 characters of HTML. Compiled React includes its own runtime and allows 320,000 characters of HTML and 400,000 serialized. All answers are limited to 8,192 serialized characters. An account can have 16 pending dialogs.

## Native fields

Use a `components` array with 1 to 48 entries. A field needs a unique `id` starting with an ASCII letter, a `label` and a `type`. Optional `default` values use the response type. Mark mandatory fields with `required: true`. Set `submitLabel` to customize the button.

| Type | Response | Options |
| --- | --- | --- |
| text, textarea | String | Up to 2,000 characters |
| select, radio | String | 1 to 50 strings in `options` that remain distinct after whitespace normalization |
| date, color | String | YYYY-MM-DD or #RRGGBB |
| number, slider | Number | Optional `min` and `max`. Sliders default to 0–100 |
| checkbox, switch | Boolean | A required box must be checked |
| heading, paragraph | None | Supply `text` instead of a field ID and label |

The dashboard returns one object keyed by field ID. An empty optional input can be an empty string. Control checks each field against the stored definition. Use the vault for credentials and the separate confirmation flow for approval.

## Custom views in React

Export a default component from one TSX file. The desktop compiler provides React, the mount and the `App` wrapper from `@open-bot/plugin-ui`. Your component receives `language` (`en` or `fr`) and `dialog` with the methods below. Use static imports from `react` and `@open-bot/plugin-ui`. Avoid local imports, package installation and plugin-specific hooks. The pinned compiler builds a self-contained document on the desktop. The dashboard treats it as untrusted and uses the same sandbox and review step as plain HTML.

## Shared sandbox bridge

Only open a generated document you trust. The user explicitly starts its code. A sandboxed iframe has an opaque origin and no dashboard SDK. CSP blocks fetch, remote scripts, external assets, forms and nested frames. A frame can still attempt to navigate itself. A second load retires its private message port. Never include sensitive information or run downloaded HTML.

- `openbot.dialog.getData()` returns the saved draft at startup, initially an empty object.
- `setDraft(object)` stores a small non-secret draft for the current tab. Native fields save automatically. Storage is best effort across reloads.
- `resize(height)` requests a height in pixels, clamped to the viewport.
- `submit(object)` opens a dashboard review of the proposed JSON. Only the owner's Send button posts the answer. Going back reloads the view with its last draft.
- `cancel()` closes the view and leaves the request available.

Control retains the request and answer. The dashboard history receives a receipt without the generated document or field definitions. Dismissing a display-only view records a dismissal and sends no answer. Only the title, message and response go into the continuation. No generated dialog can authorize an action. The one-use approval and protected sign-in paths remain separate.

## Verification and rollout

Use Bun 1.4.5 and run the following suites separately. The Chrome check bundles the real dialog in a local fixture with intercepted requests. Set NODE_PATH for Playwright and CHROME_PATH if Chrome is outside /usr/bin/google-chrome.

```sh
bun test packages/agent-ui
bun test scripts/ob-ask.test.ts
bun test apps/control/src/agent-questions.test.ts
bun test apps/control/src/thread-questions.test.ts
bun test apps/web/src/agent-questions.render.test.tsx
node scripts/verify-agent-dialogs.cjs
bun run typecheck
```

Ship control and dashboard together and refresh the desktop image for the CLI and seed instructions. Use `bun run images && bun run update`. No schema migration. Before rolling back, resolve pending dialogs and reload dashboard tabs.
