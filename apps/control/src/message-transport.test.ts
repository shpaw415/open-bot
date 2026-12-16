import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { Db } from "@open-bot/db"
import * as docker from "./docker"
import { postMiddleware } from "./message-transport"
import {
  clearPluginPageState,
  registerPageTokenForTests,
  strippedHeaders,
} from "./plugin-pages"
import { webhookHeaders } from "./plugin-webhooks"

const payload = { event: "beforeSend", threadId: "t", text: "hi", messageId: "m" }
const messages = { read: true, events: [payload.event] }
const row = {
  userId: "u", pluginId: "p", id: "install", enabled: true,
  manifest: { permissions: { messages } },
}
const db = { installedPlugin: () => row } as unknown as Db
const send = (signal = new AbortController().signal) =>
  postMiddleware(db, "u", "p", "install", payload, signal)
const original = globalThis.fetch
const posts: Request[] = []
let reply: () => Response
let onHealth: () => void
const phase = spyOn(docker, "desktopPhase")
const endpoint = spyOn(docker, "endpoint")

afterAll(() => {
  phase.mockRestore()
  endpoint.mockRestore()
})

beforeEach(() => {
  row.enabled = messages.read = true
  row.id = "install"
  messages.events = [payload.event]
  posts.length = 0
  registerPageTokenForTests("u", "p", "page")
  phase.mockResolvedValue("running")
  endpoint.mockResolvedValue("http://desktop:4741")
  reply = () => Response.json({ ok: true })
  onHealth = () => {}
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith("/healthz")) {
      onHealth()
      return new Response("ok")
    }
    posts.push(new Request(input, init))
    return reply()
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = original
  clearPluginPageState()
  endpoint.mockClear()
})

test("supervised page receives a single authenticated POST without a frame", async () => {
  expect(await send()).toEqual({ ok: true })
  expect(posts).toHaveLength(1)
  const request = posts[0]!
  expect(request.url).toBe("http://desktop:4741/openbot/messages")
  expect(request.method).toBe("POST")
  expect(request.redirect).toBe("manual")
  expect(request.headers.get("x-open-bot-page-token")).toBe("page")
  expect(request.headers.get("x-open-bot-middleware")).toBe("1")
  expect(request.headers.has("x-open-bot-owner-token")).toBe(false)
  expect(await request.json()).toEqual(payload)
})

test("asleep, disabled, replaced and unpermitted installs never reach the page", async () => {
  phase.mockResolvedValueOnce("sleeping")
  await expect(send()).rejects.toThrow("Desktop")
  row.enabled = false
  await expect(send()).rejects.toThrow("authorized")
  row.enabled = true
  row.id = "new"
  await expect(send()).rejects.toThrow("authorized")
  row.id = "install"
  messages.read = false
  await expect(send()).rejects.toThrow("authorized")
  messages.read = true
  messages.events = ["other"]
  await expect(send()).rejects.toThrow("authorized")
  expect(endpoint).not.toHaveBeenCalled()
  expect(posts).toHaveLength(0)
})

test("rechecks during supervisor health and while receiving the reply", async () => {
  onHealth = () => { row.id = "replacement" }
  await expect(send()).rejects.toThrow("authorized")
  expect(posts).toHaveLength(0)
  row.id = "install"
  onHealth = () => {}
  reply = () => {
    messages.read = false
    return Response.json({ ok: true })
  }
  await expect(send()).rejects.toThrow("authorized")
  expect(posts).toHaveLength(1)
})

test("rejects redirects, malformed JSON and oversized multibyte replies", async () => {
  reply = () => Response.redirect("https://example.org", 307)
  await expect(send()).rejects.toThrow("failed")
  reply = () => new Response("{")
  await expect(send()).rejects.toThrow()
  reply = () => Response.json("é".repeat(32768))
  await expect(send()).rejects.toThrow("too large")
})

test("aborting a stalled body cancels its reader", async () => {
  let cancelled = false
  reply = () => new Response(new ReadableStream({
    cancel() { cancelled = true },
  }))
  await expect(send(AbortSignal.timeout(50))).rejects.toThrow()
  expect(cancelled).toBe(true)
})

test("dashboard, frame and webhook callers cannot forge middleware", () => {
  const headers = new Headers({ "X-Open-Bot-Middleware": "1" })
  for (const strip of [strippedHeaders, webhookHeaders])
    expect(strip(headers, "page").has("x-open-bot-middleware")).toBe(false)
})
