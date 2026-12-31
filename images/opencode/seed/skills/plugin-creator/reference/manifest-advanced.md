# Advanced Manifest Fields & Limits Reference

Read only when your plugin declares `providers[]`, `textbox`, `opencode` extensions, `pricing.organization`, or needs exact field caps.

## Top-level metadata & structural caps

- `id`: 2–63 chars (`^[a-z0-9][a-z0-9-]{1,62}$`), cannot be reserved `"frame"`.
- `name` / `author`: ≤64 chars; `description`: ≤500 chars; `category`: required (1–32 chars); `tags`: optional, max 8 strings.
- `files[]`: max 128 entries; keep `source` ≤99 chars (max 8 path segments) so the review tar parser matches every file cleanly (`REVIEW_TAR_PATH_MAX`).
- `setup`: `{ commands?: string[], uninstall?: string[] }` — max 16 commands each (1–500 chars).
- `skills[]`: max 32 entries; `description` must be single-line (no `\n`, ≤1024 chars), `body` ≤64 KiB, optional `group` ≤48 chars.
- `configs[]`: max 64 settings; `type: "number"` supports optional `min`/`max` (`min <= max`, `def` inside `[min, max]`); `type: "enum"` takes 1–16 `options[]` (≤100 chars each); `def` ≤2000 chars.
- `personas[]`: max 32 entries; `instruction` ≤2000 chars; `skills` ≤64 and `mcp` ≤16 exact names (no globs). Note: `mcp: []` blocks **all** MCP servers whereas omitted allows all (unlike `skills: []`, which drops to allow all).

## Optional permissions

- `desktopTools: true` / `opencode: true`: opt-in desktop tool / OpenCode runtime access.
- [`permissions.projects`](../projects.md) (API 1.11.0+, `dashboard.pages.entry`) grants independent `read`, `create` and `edit` scopes for personal projects.
- `dashboardActions` (API 1.7.0, page server and app tab) grants individual navigation, speech and draft actions. See [dashboard actions](../dashboard-actions.md).
- `voice: true` (requires `dashboard.pages.entry`): live mic/transcripts with per-session consent (`openbot.voice`).
- `uiControl: "read" | "act"` (requires `dashboard.pages.entry`): dashboard UI control (`openbot.ui`).
- `messages: { read: true, events: [...], modify?, cancel?, stream? }` (requires `dashboard.pages.entry`; `"message.stream"` requires `stream: true`): valid wire events are `message.beforeSend`, `message.beforeQueue`, `message.beforeDispatch`, `message.afterSend`, `message.received`, `message.stream`, `message.beforeRender`, `message.error`, `thread.created`, `thread.idle`, `thread.deleted`.

## `providers[]` (max 8)

See `../ai-connectors.md` for the creator workflow. Consumer scopes in `permissions.ai` are models, chat, embeddings, media, sandbox, desktop and usage. Grant each model in Config → Providers.
For chat API keys add either `header` (x-…-key) or `oauth` (operator profile, unavailable for Anthropic). Discovery accepts one path segment and optional list and id field names. Adapter entries also support ConnectorV1. CLI/ACP can declare `execution:"sandbox"` for an offline runtime or `"desktop"` for full access. The operator must match it.

Registers AI/service providers:
- Required: `id` (`^[a-z0-9][a-z0-9-]{0,31}$`), `name` (1–80 chars, no `{}\`/control/bidi chars), `kind` (`"chat" | "image" | "video" | "model3d" | "tts" | "stt" | "embedding"`), `protocol` (`"openai-compatible" | "anthropic-messages" | "openai-responses" | "adapter" | "acp" | "cli"`), `auth` (`{ type: "none" } | { type: "api-key", vault }`).
- HTTP providers require public HTTPS `baseUrl` (≤512, rejects `.localhost/.local/.internal/.lan/.home/.arpa/.onion`); HTTP SDK chat providers may set `discovery: { path: "/models" }`.
- `protocol: "adapter"` (chat only): requires `entry` (non-vendored `.ts` `files[].name` with `exec: false` default-exporting ConnectorV1 or legacy `{ request, response, stream? }`) and static `models[]` (no `discovery`).
- `protocol: "acp" | "cli"` (chat only): requires lowercase `runtime` slug (not `"constructor"`), `auth: { type: "none" }`, static text-only `models[]` (`capabilities` flags may only be `false`), no `baseUrl`/`entry`/`discovery`.
- Non-chat kinds (`image`, `video`, `model3d`, `tts`, `stt`, `embedding`): require `protocol: "openai-compatible"` and static `models[]` (no `discovery`, `context`, `output`, or `capabilities`). `embedding` requires `models[].dimension` (`1–65536`, forbidden on other kinds).
- `models[]` (max 128): `{ id, name?, context? (1..10M), output? (1..10M, <= context), dimension?, capabilities?: { tools?, vision?, reasoning?, structuredOutput? } }`.

## `textbox` & `opencode`

- `textbox`: `renderers[]` (max 32: `{ type, title, spec, commands? (≤4 thread commands) }`), `commands[]` (max 32: `{ command (/slug ≤32), title, template (≤2000, {input}) }`), `buttons[]` (max 16: `{ id, label, template (≤2000) }`), `validators[]` (max 16: `{ pattern (regex ≤500), message }`), `attachments: { accept: string[] (1–16), maxFiles?: 1..10 }`.
- `opencode`: `mcp` (max 16 servers), `plugin[]` (max 16 npm package specs `^[\w@/.-]+$`), `agents` (max 8, `^[a-z][a-z0-9-]{0,31}$`, ≤8 KiB each — cannot reuse `build`, `plan`, `general`, `title`, `namer`), `agentTools` (max 8 agents × max 16 globs `^[\w*_-]{1,64}$` → boolean).

## `pricing.organization` (Team Pack paid opt-in)

Alongside personal `pricing: { model: "one-time", amount: 99..50000 }`, add `pricing.organization` to allow paid Team Pack distribution:
- `{ model: "unlimited" | "per-seat", amount: 99..50000 }`, or
- `{ model: "tiered", tiers: [{ seats: 1..1000000, amount: 99..50000 }] }` (1–32 strictly increasing seat tiers).
