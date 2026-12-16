import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import floating from "../../../examples/floating-voice/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import { needsMessageConsent, pluginPermissionSummary, validatePluginManifest } from "./manifest"
import { createMessageHandler } from "@open-bot/plugin-kit/sdk"

const read = { read: true, events: ["message.beforeSend"] }
test("live voice is a strict page grant reviewed on install and escalation", () => {
  expect(schema.properties.permissions.properties.voice.type).toBe("boolean")
  for (const voice of [1, "true", null, {}]) {
    expect(validatePluginManifest({ ...floating, permissions: { modals: true, voice } }).ok).toBe(false)
  }
  expect(validatePluginManifest({ ...floating, dashboard: undefined }).ok).toBe(false)
  const result = validatePluginManifest(floating)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const next = result.manifest
  const previous = { ...next, permissions: { ...next.permissions, voice: false } }
  expect(next.permissions?.voice).toBe(true)
  expect(needsMessageConsent(undefined, next)).toBe(true)
  expect(needsMessageConsent(previous, next)).toBe(true)
  expect(needsMessageConsent(next, next)).toBe(false)
  expect(needsMessageConsent(next, previous)).toBe(false)
  expect(pluginPermissionSummary(next).join(" ")).toMatch(/microphone.*transcripts.*credits/)
})
const input = (messages: unknown) => ({ ...stock, permissions: { messages } })
function manifest(messages: unknown) {
  const result = validatePluginManifest(input(messages))
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  return result.manifest
}

test("automatic message access requires a page, strict grants and supported subscriptions", () => {
  expect(validatePluginManifest({ ...input(read), dashboard: undefined }).ok).toBe(false)
  for (const messages of [null, {}, { events: read.events }, { ...read, read: false },
    { ...read, modify: 1 }, { ...read, cancel: "true" }, { ...read, stream: null },
    { ...read, path: "/other" }, { ...read, events: [] }, { ...read, events: ["constructor"] },
    { ...read, events: [...read.events, ...read.events] }, { ...read, events: ["message.stream"] }])
    expect(validatePluginManifest(input(messages)).ok).toBe(false)
  const events = schema.properties.permissions.properties.messages.properties.events.items.enum
  const all = { ...read, events, modify: true, cancel: true, stream: true }
  const result = manifest(all)
  expect<unknown>(result.permissions?.messages).toEqual(all)
  const summary = pluginPermissionSummary(result).join(" ")
  for (const word of ["automatically", "modify", "cancel", "streaming", ...events])
    expect(summary).toContain(word)
})

test("consent tracks new grants and subscriptions, ignoring order and reductions", () => {
  const first = manifest(read)
  expect(needsMessageConsent(undefined, first)).toBe(true)
  for (const flag of ["modify", "cancel", "stream"])
    expect(needsMessageConsent(first, manifest({ ...read, [flag]: true }))).toBe(true)
  const events = [...read.events, "thread.deleted"]
  const more = manifest({ ...read, events })
  expect(needsMessageConsent(first, more)).toBe(true)
  expect(needsMessageConsent(more, first)).toBe(false)
  expect(needsMessageConsent(more, manifest({ ...read, events: events.reverse() }))).toBe(false)
})

test("page middleware authenticates before dispatch and returns only decisions", async () => {
  const old = Bun.env.OPEN_BOT_PAGE_TOKEN
  const url = "http://plugin/openbot/messages"
  const headers = { "x-open-bot-page-token": "test", "x-open-bot-middleware": "1" }
  const data = { event: "message.beforeSend", threadId: "t", text: "hello" }
  const post = (body = JSON.stringify(data), auth: HeadersInit = headers) =>
    new Request(url, { method: "POST", headers: auth, body })
  try {
    delete Bun.env.OPEN_BOT_PAGE_TOKEN
    expect((await createMessageHandler({})(post())).status).toBe(403)
    Bun.env.OPEN_BOT_PAGE_TOKEN = "test"
    let calls = 0
    const handle = createMessageHandler({
      async beforeSend({ text }) {
        calls++
        return { action: "modify", text: text.toUpperCase() }
      },
      onReceived({ messageId }) { return { action: "confirm", reason: messageId } },
      onThreadIdle() { return { action: "cancel" } },
    })
    for (const name of Object.keys(headers)) {
      const auth = new Headers(headers)
      auth.delete(name)
      expect((await handle(post(undefined, auth))).status).toBe(403)
      auth.set(name, "bad")
      expect((await handle(post(undefined, auth))).status).toBe(403)
    }
    expect((await handle(new Request(url))).status).toBe(405)
    expect((await handle(new Request(url + "/other", post()))).status).toBe(404)
    for (const body of ["{", "null", ...[{ event: "toString" }, { text: 1 }, { threadId: "" }, { messageId: null }]
      .map(patch => JSON.stringify({ ...data, ...patch }))])
      expect((await handle(post(body))).status).toBe(400)
    expect(calls).toBe(0)
    const send = async (event: string) => (await handle(post(JSON.stringify({ ...data, event, messageId: "m" })))).json()
    expect(await send(data.event)).toEqual({ action: "modify", text: "HELLO" })
    expect(await send("message.received")).toEqual({ action: "confirm", reason: "m" })
    expect(await send("thread.idle")).toEqual({ action: "cancel" })
    expect(await send("message.error")).toEqual({ action: "allow" })
  } finally {
    if (old === undefined) delete Bun.env.OPEN_BOT_PAGE_TOKEN
    else Bun.env.OPEN_BOT_PAGE_TOKEN = old
  }
})
