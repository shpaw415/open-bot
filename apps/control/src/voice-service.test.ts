import { expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import * as providers from "./plugin-providers"
import { hashPassword } from "./passwords"
import { createServer } from "./server"

test("speech routes honor personal selections and refuse stale models even with saved voice", async () => {
  const db = openDatabase(":memory:")
  const id = crypto.randomUUID(), email = "voice@example.org", password = "test password here"
  db.createUser({ id, email, passwordHash: hashPassword(password), role: "user", createdAt: Date.now(), mustChangePassword: false, disabled: false, marketplaceApiKey: null })
  db.ensureDesktop({ userId: id, llmToken: "token", opencodePassword: "pw", vikingKey: "key", lastActiveAt: Date.now() } as never)
  db.setVoiceConfig(id, { ...db.getVoiceConfig(id), language: "fr-CA", sttProvider: "openai-stt", sttApiKey: "private-key" })
  const server = createServer(db, {} as never, "127.0.0.1", { emit() {} } as never, { port: 0 })
  const bodies: (FormData | Record<string, unknown>)[] = []
  let stale = false
  const select = spyOn(providers, "selectedService").mockImplementation((_, uid, kind) => {
    if (uid !== id || stale) throw new Error("private-key")
    return {
      id: `service-${kind}`, dimension: undefined, model: `my-${kind}`,
      request: async (body, signal) => {
        signal.throwIfAborted()
        bodies.push(body)
        return new Response(kind === "stt" ? '{"text":" salut "}' : "ID3").body!
      },
    }
  })
  try {
    const origin = `http://127.0.0.1:${server.port}`
    const login = await fetch(origin + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })
    const cookie = login.headers.getSetCookie()[0].split(";")[0]
    const voice = () => fetch(origin + "/api/voice", { headers: { cookie } }).then(r => r.json())
    const form = new FormData()
    form.set("audio", new File(["recording"], "mic.webm", { type: "audio/webm" }))
    form.set("model", "ignored")
    const stt = () => fetch(origin + "/api/stt", { method: "POST", headers: { cookie, origin }, body: form })
    const tts = () => fetch(origin + "/api/tts", { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ text: "a".repeat(4001) }) })
    expect(await voice()).toMatchObject({ sttStreaming: "none", stt: { ready: true }, tts: { ready: true, override: { model: "my-tts" } } })
    expect(await (await fetch(origin + "/api/stt/stream", { headers: { cookie, origin } })).json()).toEqual({ error: "streaming unavailable" })
    expect(await (await stt()).json()).toEqual({ text: "salut" })
    const sent = bodies[0] as FormData
    expect(sent.get("model")).toBe("my-stt")
    expect(sent.get("language")).toBe("fr")
    expect(await (sent.get("file") as File).text()).toBe("recording")
    const audio = await tts()
    expect(audio.headers.get("content-type")).toBe("audio/mpeg")
    expect(await audio.text()).toBe("ID3")
    expect(bodies[1]).toEqual({ model: "my-tts", input: "a".repeat(4000), voice: "alloy", response_format: "mp3" })
    stale = true
    expect(await voice()).toMatchObject({ sttStreaming: "none", stt: { ready: false }, tts: { ready: false } })
    expect((await stt()).status).toBe(409)
    expect((await tts()).status).toBe(409)
    expect(bodies).toHaveLength(2)
  } finally {
    select.mockRestore()
    server.stop(true)
  }
})
