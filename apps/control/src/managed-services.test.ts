import { afterEach, expect, test } from "bun:test"
import { openDatabase, vikingProviderReady } from "@open-bot/db"
import { managedCatalog, managedModels, managedSettings, suiteKey } from "./managed-ai"
import { serviceBroker, serviceAccess } from "./managed-services"
import { resolveSystem1, resolveVikingProvider } from "./key-vault"
import { resolveWatchdogConfig } from "./watchdog"
import { voiceService, serviceSpeech, serviceTranscription } from "./voice-service"
import { pluginMedia } from "./plugin-media"

const original = globalThis.fetch
afterEach(() => { globalThis.fetch = original })
const key = "obai_" + "a".repeat(43)
function fixture() {
  const db = openDatabase(":memory:")
  const id = "u1"
  db.createUser({ id, email: "alice@test.local", role: "user", disabled: false, passwordHash: "pw",
    mustChangePassword: false, createdAt: Date.now(), marketplaceApiKey: null })
  const user = db.userById(id)!
  db.ensureDesktop({ userId: id, llmToken: "token", opencodePassword: "pw", vikingKey: "key", lastActiveAt: Date.now() } as never)
  const calls: { url: string; body: Record<string, unknown>; member: string | null }[] = []
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer " + key)
    if (url.endsWith("/capabilities")) return Response.json({ plan: "plus", credits: 100,
      chat: [{ id: "mistral" }, { id: "gpt-new" }], stt: true, tts: true, video: false })
    calls.push({ url, body: JSON.parse(String(init?.body)), member: headers.get("x-open-bot-member") })
    if (url.endsWith("/speech")) return new Response("ID3")
    if (url.endsWith("/transcriptions")) return Response.json({ text: "bonjour" })
    if (url.includes("/images/")) return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }] })
    return Response.json({ ok: true })
  }) as typeof fetch
  db.setSetting("managed_ai:" + id, key)
  function settings(body: object, method = "PUT") {
    return managedSettings(new Request("http://test/api/managed-ai", {
      method, body: JSON.stringify({ team: false, ...body }),
    }), db, user)
  }
  return { user, id, db, calls, settings }
}

test("existing keys stay chat-only until enabled and live catalogs expose image inputs", async () => {
  const { db, id, settings } = fixture()
  expect(suiteKey(db, id)).toBeNull()
  const ids = await managedModels(db, id)
  expect(ids).toEqual(["obai-auto", "obai-mistral", "obai-gpt-new"])
  expect(managedCatalog(ids).models["obai-auto"].attachment).toBeTrue()
  const result = await settings({ action: "services", suite: true })
  expect(await result.json()).toMatchObject({ suite: true, features: ["stt","tts"] })
  expect(suiteKey(db, id)).toBe(key)
  expect(suiteKey(db, "other")).toBeNull()
  db.setSetting("team_config", JSON.stringify({ mode: "team", providers: {} }))
  expect(suiteKey(db,id)).toBeNull()
  expect((await settings({ action: "services", suite: true, team: true })).status).toBe(403)
})

test("scoped memory, watchdog and navigation calls cannot swap endpoints or outlive pairing", async () => {
  const { db, id, settings, calls } = fixture()
  await settings({ action: "services", suite: true })
  const memory = resolveVikingProvider(db,id)!.value
  const nav = resolveSystem1(db,id)!.value
  const watchdog = resolveWatchdogConfig(db,id).value
  expect(vikingProviderReady(memory)).toBeTrue()
  expect(memory.embedDimension).toBe(1024)
  expect(JSON.stringify([memory, nav, watchdog])).not.toContain(key)
  async function post(endpoint: string, token: string) {
    const req = new Request(endpoint, { method: "POST", headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ model: "foreign", messages: [] }) })
    return (await serviceBroker(req, db, new URL(endpoint))).status
  }
  expect(await post(nav.endpoint, memory.apiKey)).toBe(401)
  expect(await post(nav.endpoint, nav.apiKey)).toBe(200)
  expect(await post(memory.baseURL + "/embeddings", memory.apiKey)).toBe(200)
  expect(await post(memory.baseURL + "/chat/completions", memory.apiKey)).toBe(200)
  expect(await post(watchdog.baseUrl + "/embeddings", watchdog.apiKey)).toBe(403)
  expect(await post(watchdog.baseUrl + "/chat/completions", watchdog.apiKey)).toBe(200)
  expect(calls[2].body.model).toBe("mistral")
  expect(calls[3].body.model).toBe("inkling")
  expect(calls.every(c => c.member === id)).toBeTrue()
  await settings({}, "DELETE")
  expect(serviceAccess(db, id, "navigation")).toBeNull()
  expect(await post(nav.endpoint, nav.apiKey)).toBe(401)
})

test("managed media and voice honor saved providers and send only selected inputs", async () => {
  const { db, user, id, calls, settings } = fixture()
  await settings({ action: "services", suite: true })
  const signal = new AbortController().signal
  const stt = voiceService(db, id, "stt")
  const tts = voiceService(db, id, "tts")
  if (!tts || !stt || tts === "stale" || stt === "stale") throw Error("missing service")
  expect(await serviceTranscription(stt,new File(["abc"],"test.wav"),"fr-CA",signal)).toBe("bonjour")
  expect(calls[0].body).toEqual({ audio: "YWJj", language: "fr" })
  expect(await (await serviceSpeech(tts, "hi", signal)).text()).toBe("ID3")
  db.setVoiceConfig(id, { ...db.getVoiceConfig(id), sttProvider: "openai-stt" })
  expect(voiceService(db, id, "stt")).toBeNull()
  const image = (args: object) => pluginMedia(new Request("http://test/", {
    method: "POST", body: JSON.stringify({ prompt: "sky", ...args }),
  }),db,user,"image")
  expect((await image({})).status).toBe(200)
  expect((await image({image: "source", mask: "mask"})).status).toBe(200)
  expect(calls[3].url.endsWith("/images/edits")).toBeTrue()
  db.setImageProvider(id,{provider:"openai",model:"image",apiKey:"own",accountId:""})
  expect((await image({})).status).toBe(204)
  expect((await image({image:"source"})).status).toBe(409)
  expect(calls).toHaveLength(4)
})

test("Meshy broker requires suite opt-in and scopes calls to the current desktop", async () => {
  const { id, db, settings, calls } = fixture()
  const { handleLlm } = await import("./llm")
  const url = new URL("http://open-bot:8787/llm/v1/meshy")
  const send = (token: string, requestId = "stable-1") => handleLlm(new Request(url, {
    method: "POST", headers: { authorization: "Bearer " + token, "idempotency-key": requestId },
    body: JSON.stringify({ action: "list" }),
  }), url, {} as never, db)
  expect((await send("invalid")).status).toBe(401)
  expect((await send("token")).status).toBe(409)
  await settings({ action: "services", suite: true })
  expect((await send("token", "bad key")).status).toBe(400)
  expect((await send("token")).status).toBe(200)
  expect(calls.at(-1)).toEqual({ url: "https://ai.m2-tech.cloud/v1/models3d/tasks", member: id, body: { action: "list" } })
  db.setSetting("managed_ai:" + id, "")
  expect((await send("token")).status).toBe(409)
})
