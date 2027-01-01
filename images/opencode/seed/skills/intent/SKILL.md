---
name: intent
description: Transfer data between live Desktop Mode windows or Classic split panes via OpenBot intents (openbot.apps.handle, listIntents, request). Covers the 5 canonical intents, 11 strict formats and negotiation.
---

# Cross-Plugin Intents (`openbot.apps`)

OpenBot v2 cross-plugin intents are **strictly constrained on purpose** so independent plugins written years apart stay interoperable:

- **Closed intent set:** only the 5 canonical intents below are accepted (custom intent names are rejected by the bridge with `invalid_request`).
- **Closed format set:** only the 11 canonical formats below are accepted, each with **one host-enforced, closed-key payload shape** (extra unknown fields are rejected with `apps_invalid_payload`).
- **Two-way trusted-click consent:** both outgoing data and returned responses are reviewed by the user in a consent dialog (60 s deadline, 64 KiB total UTF-8 JSON cap, live apps in the same dashboard tab and account).
- **Negotiation when the receiver's format is unknown:** senders either pass multiple canonical representations in `offers` (host matches the receiver's preferred `accepts` entry automatically) or inspect live handlers via `apps.listIntents()` first and convert lazily.

The `apps.intents.v2` capability versions this protocol independently of the platform API. Both peers must use the canonical protocol. Registering a replacement cancels pending exchanges for the old handler. Only `file/ref` and `file/refs` carry verified paths in v2. Use padded standard Base64 for media.

Always check capability support after `await openbot.system.info()`:
- `openbot.supports("apps.intents.v2")`
- `openbot.supports("apps.handle")`
- `openbot.supports("apps.listIntents")`
- `openbot.supports("apps.request")`

---

## 1. Closed Canonical Intents (5)

| Intent | Purpose | Receiver declares | Sender sends | Host-enforced return value |
| --- | --- | --- | --- | --- |
| `"data.open"` | View / display / preview data | `accepts` (required) | `payload` or `offers` | `IntentReceipt` (`{ ok: true, summary? }`) |
| `"data.import"` | Save / ingest / create records | `accepts` (required) | `payload` or `offers` | `IntentReceipt` (`{ ok: true, count?, summary? }`) |
| `"data.edit"` | Edit data and return modified data | `accepts` (required), `produces?` (defaults to `accepts`) | `payload` or `offers`, `returns?` (defaults to sent format) | `IntentPayload` matching `ctx.returns` |
| `"data.convert"` | Convert data to another format | `accepts` (required), `produces` (required) | `payload` or `offers`, `returns` (required) | `IntentPayload` matching `ctx.returns` |
| `"data.pick"` | Pick & return data from receiver | `produces` (required) | `prompt?`, `returns` (required) | `IntentPayload` matching `ctx.returns` |

- Register at most one handler per canonical intent per frame (re-registering replaces the prior handler).
- `IntentReceipt` closed keys: `{ ok: true, count?: number, summary?: string }` (`count`: non-negative integer, `summary` ≤ 200 chars).

---

## 2. Closed Canonical Formats (11)

Every `IntentPayload` is strictly `{ format, data }` with **no extra keys**:

| Format | Exact `data` Shape (Closed Keys) | Notes / Host Enforcement |
| --- | --- | --- |
| `"text/plain"` | `{ text: string, title?: string }` | `title` ≤ 200 chars |
| `"text/markdown"` | `{ markdown: string, title?: string }` | `title` ≤ 200 chars |
| `"text/html"` | `{ html: string, title?: string }` | Receivers **must** sanitize before DOM insertion |
| `"text/csv"` | `{ csv: string, delimiter?: "," \| ";" \| "\t", hasHeader?: boolean, title?: string }` | Validated delimiter enum |
| `"text/code"` | `{ code: string, language?: string, filename?: string }` | `language`: `/^[a-z0-9][a-z0-9+#._-]{0,31}$/` |
| `"data/table"` | `{ columns: string[], rows: (string \| number \| boolean \| null)[][], title?: string }` | 1..64 columns, 0..1,000 rows, every `row.length === columns.length` |
| `"data/json"` | `{ value: JsonValue, title?: string }` | Generic JSON tools (inspectors, formatters, diffs) |
| `"link/url"` | `{ url: string, title?: string, description?: string }` | Only `http:`, `https:`, `mailto:` URLs (≤ 2,048 chars) |
| `"media/data-url"` | `{ dataUrl: string, mime: string, filename?: string, alt?: string }` | Valid `data:<mime>;base64,...` matching `mime`; supports `mimeTypes` |
| `"file/ref"` | `{ path: FilepathRef, mime?: string, filename?: string }` | Verified `filepath:/home/agent/...` on desktop; supports `mimeTypes` |
| `"file/refs"` | `{ files: { path: FilepathRef, mime?: string, filename?: string }[] }` | 1..16 verified desktop files; supports `mimeTypes` |

### `mimeTypes` filtering (only for `media/data-url`, `file/ref`, `file/refs`)
- Declare either a bare format string (`"file/ref"` = any MIME) or `{ format: "file/ref", mimeTypes: ["application/pdf"] }` (1..16 lowercase `type/subtype` or `type/*` patterns; `*/*` is rejected).
- For `file/ref` / `file/refs`, if `mime` is omitted by the sender, the host infers MIME from the file extension (e.g. `.pdf` → `application/pdf`, `.md` → `text/markdown`, `.png` → `image/png`).
- **Inline vs file separation:** `"text/markdown"` never matches `{ format: "file/ref", mimeTypes: ["text/markdown"] }`.

---

## Share a custom configuration preset

Prefer a standard representation such as `data/table` when another app can use the data directly. For a domain-specific preset, define a shared schema inside the `data.value` of a `data/json` payload. Use a canonical verb. The bridge rejects custom names such as `config.apply` and extra envelope fields.

For example, a stock app can offer **Preview in another app** for the selected low-stock filter. The receiving app previews its own rows with units **at or below** `maxUnits`. Version 1 has exactly three keys, for example `{"schema":"inventory.low-stock","version":1,"maxUnits":10}`. The limit must be an integer from 0 through 10000. The request carries no rows or saved configuration. The result is a receipt. Publish these details and an example in the plugin README. Reject unknown versions and extra fields before any effect, including on payloads returned to the sender.

Copy [low-stock.ts](low-stock.ts) into the frontend and use the relevant half below in each app. Declare frontend sources in `files[]` with `exec: false`.

- In the [React starter](../plugin-creator/react.md), import the `OpenBot` type from `@open-bot/plugin-kit/sdk` in place of `./sdk`. Use `const ob = useBridge()` under `PluginProvider` and register with `useEffect(() => receivePreset(ob, showPreview), [ob, showPreview])`. Keep the callback stable to avoid replacing a pending handler.
- In plain TypeScript, copy `~/.config/opencode/skills/plugin/sdk.ts`, call `getOpenBot()` and await `ob.system.info()` if present. Disable sharing if discovery or registration fails. Register while mounted and call the returned cleanup on unmount.
- If the app already handles `data.open`, dispatch by format and schema inside that handler.

```ts
import type { OpenBot } from "./sdk"
import { lowStockRequest, lowStockSpec, previewLowStock } from "./low-stock"

export function receivePreset(ob: OpenBot | undefined, showPreview: (limit: number) => void | Promise<void>) {
  if (!ob?.supports("apps.intents.v2") || !ob.supports("apps.handle")) return () => {}
  return ob.apps.handle("data.open", lowStockSpec, payload =>
    previewLowStock(payload.data.value, showPreview))
}

// Call only from the user's Share action. Show the selected limit first.
export async function sharePreset(ob: OpenBot | undefined, maxUnits: number) {
  if (!ob?.supports("apps.intents.v2") || !ob.supports("apps.listIntents") ||
      !ob.supports("apps.request")) return "unavailable"
  try {
    const request = lowStockRequest(maxUnits)
    const peers = await ob.apps.listIntents({ intent: "data.open", accepts: "data/json" })
    if (!peers.length) return "unavailable"
    await ob.apps.request(request)
    return "acknowledged"
  } catch {
    return "unconfirmed"
  }
}
```

- **Discovery matches only the verb and format here.** Describe the schema and version to help the user choose. Leave `target` unset for the host chooser. Never assume the first match understands the preset or trust a description as proof. Keep local work available if there is no peer.
- **Approval is per exchange.** Declining the send prevents delivery. Declining the return can leave the preview visible. On refusal, timeout or failure, report the unconfirmed result and stop. Never retry automatically or bypass review through launch params, shared storage or direct frame messages.
- **Send only selected fields.** Build a fresh value. Never spread settings, vault data, credentials, thread context, identifiers or private records into presets, descriptions or receipts. Keep paths in the verified file formats. Render untrusted values safely.
- **Separate preview from persistence.** Use `data.pick` for a user selection, `data.edit` or `data.convert` for returned data and `data.import` for an explicit import. Keep a saved default such as `threshold` in the receiving plugin’s own `configs[]` and [CLI setup and verification](../plugin/configure.md). No intent silently applies settings or grants future access. For background calls use [versioned services](../plugin-creator/manifest.md) with an operator pin and owner-approved methods.

## 3. Receiver Examples

Copy `~/.config/opencode/skills/plugin/sdk.ts` into your plugin frontend and import from `./sdk`.

### Receiver A: Multi-format `data.import` (with `file/ref` + inline fallbacks)

```ts
import { getOpenBot, type IntentReceipt } from "./sdk"

const ob = getOpenBot()

function registerImportReceiver() {
  if (!ob?.supports("apps.intents.v2")) return () => {}

  // Order `accepts` by your preference (highest fidelity first).
  return ob.apps.handle(
    "data.import",
    {
      description: "Import a note as Markdown, plain text, or a .md/.txt file",
      accepts: [
        "text/markdown",
        "text/plain",
        { format: "file/ref", mimeTypes: ["text/markdown", "text/plain"] },
      ],
    },
    async (payload, ctx): Promise<IntentReceipt> => {
      // TypeScript narrows `payload.data` automatically from `accepts`.
      if (payload.format === "text/markdown") {
        await saveNote(payload.data.title ?? `From ${ctx.fromPluginId}`, payload.data.markdown)
        return { ok: true, count: 1, summary: "Imported Markdown note" }
      }
      if (payload.format === "text/plain") {
        await saveNote(payload.data.title ?? `From ${ctx.fromPluginId}`, payload.data.text)
        return { ok: true, count: 1, summary: "Imported plain text note" }
      }
      // payload.format === "file/ref"
      const rawPath = payload.data.path.slice("filepath:".length)
      // Always validate workspace boundaries on your own page server.
      const res = await fetch(`api/import-file?path=${encodeURIComponent(rawPath)}`, {
        method: "POST",
      })
      if (!res.ok) throw new Error("import_failed")
      return { ok: true, count: 1, summary: `Imported ${payload.data.filename ?? "file"}` }
    },
  )
}

let offImport: (() => void) | null = null
void ob?.system.info().then(() => {
  offImport = registerImportReceiver()
})
window.addEventListener("pagehide", () => offImport?.())
```

### Receiver B: Bidirectional `data.convert` and `data.pick` (respecting `ctx.returns`)

```ts
import { getOpenBot, type IntentPayload } from "./sdk"

const ob = getOpenBot()

function registerConverterAndPicker() {
  if (!ob?.supports("apps.intents.v2")) return () => {}

  const offConvert = ob.apps.handle(
    "data.convert",
    {
      description: "Convert tabular data between data/table, text/csv, and text/markdown",
      accepts: ["data/table", "text/csv"],
      produces: ["data/table", "text/csv", "text/markdown"],
    },
    async (payload, ctx) => {
      const table =
        payload.format === "data/table"
          ? payload.data
          : parseCsvToTable(payload.data.csv, payload.data.delimiter ?? ",", payload.data.title)

      // `ctx.returns` holds the intersection of caller's `returns` and your `produces`,
      // ordered by caller preference. Pick the first one you can produce.
      const wanted = ctx.returns[0]!.format
      if (wanted === "data/table") {
        return { format: "data/table", data: table }
      }
      if (wanted === "text/csv") {
        return {
          format: "text/csv",
          data: { csv: tableToCsv(table), hasHeader: true, ...(table.title !== undefined ? { title: table.title } : {}) },
        }
      }
      return {
        format: "text/markdown",
        data: { markdown: tableToMarkdown(table), ...(table.title !== undefined ? { title: table.title } : {}) },
      }
    },
  )

  const offPick = ob.apps.handle(
    "data.pick",
    {
      description: "Pick an existing note to share as Markdown or plain text",
      produces: ["text/markdown", "text/plain"],
    },
    async (input, ctx): Promise<IntentPayload<"text/markdown" | "text/plain">> => {
      const note = await openInAppNotePicker(input.prompt ?? "Choose a note")
      const preferred = ctx.returns[0]!.format
      if (preferred === "text/plain") {
        return { format: "text/plain", data: { text: stripMarkdown(note.body), title: note.title } }
      }
      return { format: "text/markdown", data: { markdown: note.body, title: note.title } }
    },
  )

  return () => {
    offConvert()
    offPick()
  }
}
```

---

## 4. Sender Examples (When Receiver Format Is Unknown)

### Sender Pattern A: Automatic Negotiation via `offers` (preferred for small data ≤ 64 KiB)

Use `offers` when you do not know which format the receiver plugin supports. The host matches each live receiver's `accepts` preference order, shows the exact negotiated payload in the user consent dialog, and delivers only the winning format.

```ts
import { getOpenBot, isOpenBotError } from "./sdk"

const ob = getOpenBot()

async function exportTableToAnyPlugin(
  title: string,
  columns: string[],
  rows: (string | number | boolean | null)[][],
) {
  if (!ob?.supports("apps.intents.v2")) return "Intents unavailable in this surface."

  try {
    const receipt = await ob.apps.request({
      intent: "data.import",
      offers: [
        { format: "data/table", data: { columns, rows, title } },
        { format: "text/csv", data: { csv: toCsv(columns, rows), hasHeader: true, title } },
        { format: "text/markdown", data: { markdown: toMarkdownTable(columns, rows), title } },
        { format: "text/plain", data: { text: toPlainSummary(columns, rows), title } },
      ],
    })
    return receipt.summary ?? `Imported (${receipt.count ?? 1})`
  } catch (err) {
    if (!isOpenBotError(err)) return "Transfer failed."
    switch (err.code) {
      case "apps_unavailable":
        return "Show a compatible receiver beside this app in Desktop Mode or Classic split view."
      case "apps_unsupported_format":
        return `Open receiver does not accept tabular/text formats: ${err.message}`
      case "apps_cancelled":
        return "Transfer cancelled."
      case "apps_timeout":
        return "Transfer timed out (60 s limit)."
      case "apps_busy":
        return "Finish the active transfer dialog first."
      case "apps_invalid_payload":
        return `Invalid payload: ${err.message}`
      case "file_not_found":
        return err.message // "the file does not exists"
      default:
        return `Transfer failed (${err.code}).`
    }
  }
}
```

### Sender Pattern B: Discovery-First (`apps.listIntents`) + Lazy Export (for large data or files)

Use `apps.listIntents()` when serializing multiple formats up front would exceed the 64 KiB cap, when exporting a file to `/home/agent/workspace/` is only needed if the receiver accepts `file/ref`, or when you want to show a list of live compatible destinations in your own UI.

```ts
import { getOpenBot, type IntentDescriptor } from "./sdk"

const ob = getOpenBot()

async function sendDocumentSmart(doc: { title: string; markdown: string; id: string }) {
  if (!ob?.supports("apps.intents.v2")) return null

  // 1. Discover live receivers for `data.import`.
  const receivers: IntentDescriptor[] = await ob.apps.listIntents({ intent: "data.import" })
  if (!receivers.length) {
    throw new Error("Show a compatible receiver beside this app in Desktop Mode or Classic split view.")
  }

  // 2. Pick a receiver and choose the highest-priority format both sides support.
  for (const receiver of receivers) {
    for (const spec of receiver.accepts) {
      if (spec.format === "text/markdown") {
        return ob.apps.request({
          intent: "data.import",
          target: receiver.app,
          payload: { format: "text/markdown", data: { markdown: doc.markdown, title: doc.title } },
        })
      }
      if (
        spec.format === "file/ref" &&
        (!spec.mimeTypes || spec.mimeTypes.includes("text/markdown") || spec.mimeTypes.includes("text/*"))
      ) {
        // Lazily export to desktop workspace only when receiver prefers/needs a file reference.
        const res = await fetch(`api/export-md?id=${encodeURIComponent(doc.id)}`, { method: "POST" })
        const { path, filename } = (await res.json()) as { path: string; filename: string }
        return ob.apps.request({
          intent: "data.import",
          target: receiver.app,
          payload: {
            format: "file/ref",
            data: { path: `filepath:${path}`, mime: "text/markdown", filename },
          },
        })
      }
      if (spec.format === "text/plain") {
        return ob.apps.request({
          intent: "data.import",
          target: receiver.app,
          payload: { format: "text/plain", data: { text: stripMarkdown(doc.markdown), title: doc.title } },
        })
      }
    }
  }

  throw new Error("No open receiver supports Markdown, plain text, or .md files.")
}
```

### Sender Pattern C: Pulling or Converting Data (`data.pick` & `data.convert`)

```ts
import { getOpenBot } from "./sdk"

const ob = getOpenBot()

async function insertImageFromAnotherPlugin() {
  if (!ob?.supports("apps.intents.v2")) return null

  // Narrowed return type: IntentPayload<"file/ref" | "media/data-url">
  const picked = await ob.apps.request({
    intent: "data.pick",
    prompt: "Pick an image to insert",
    returns: [
      { format: "file/ref", mimeTypes: ["image/png", "image/jpeg", "image/webp"] },
      { format: "media/data-url", mimeTypes: ["image/png", "image/jpeg", "image/webp"] },
    ],
  })

  if (picked.format === "file/ref") {
    return { kind: "file", path: picked.data.path.slice("filepath:".length), mime: picked.data.mime }
  }
  return { kind: "inline", dataUrl: picked.data.dataUrl, alt: picked.data.alt }
}
```

---

## 5. Security, Limits & Testing

- **Live peers only.** Use Classic split view or two visible Desktop Mode windows on `/desk`. Keep the sender active. Snap windows side by side so neither is covered. Even snapped Desktop windows report `split: false`. Discover handlers with `apps.listIntents()` and let the user choose the recipient. Minimizing, closing or replacing it can cancel the exchange. Preserve the input and wait for a new user action. Embedded iframes and the single-app `ob-plugin dev` simulator cannot exchange intents. To launch an unopened app instead, use `openbot.apps.list` / `openbot.apps.open` (see `plugin-creator/apps-handoff.md`).
- **Untrusted payloads:** even though the host enforces strict keys, types, URL schemes, and desktop file existence, always escape/sanitize text and `text/html` before rendering (`textContent`, never raw `innerHTML`) and enforce `/home/agent/workspace` path containment in your page server for `file/ref` / `file/refs`.
- **Never invent custom intents or extra keys:** unknown intent names, unknown formats, or extra keys on `data` / `IntentReceipt` are rejected immediately.
- **Unit testing (`bun test`):** test both receiver handlers and sender negotiation against a lightweight stub in `test/` (never in `files[]`):

```ts
// test/intent.test.ts
import { expect, test } from "bun:test"
import type { IntentDescriptor, IntentPayload, IntentReceipt } from "../server/sdk"

test("sender negotiates markdown when receiver accepts text/markdown", async () => {
  const sent: { target?: string; payload?: IntentPayload }[] = []
  const stub = {
    supports: () => true,
    apps: {
      async listIntents(): Promise<IntentDescriptor[]> {
        return [
          {
            intent: "data.import",
            app: "notes:main",
            pluginId: "notes",
            tabId: "main",
            title: "Notes",
            accepts: [{ format: "text/markdown" }, { format: "text/plain" }],
            produces: [],
          },
        ]
      },
      async request(req: { target?: string; payload?: IntentPayload }): Promise<IntentReceipt> {
        sent.push(req)
        return { ok: true, count: 1 }
      },
    },
  }
  const receivers = await stub.apps.listIntents()
  expect(receivers[0]!.accepts[0]!.format).toBe("text/markdown")
  const receipt = await stub.apps.request({
    target: receivers[0]!.app,
    payload: { format: "text/markdown", data: { markdown: "# Hello", title: "Note" } },
  })
  expect(receipt).toEqual({ ok: true, count: 1 })
  expect(sent).toHaveLength(1)
})
```
