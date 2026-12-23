import { expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { hashPassword } from "./passwords"
import { createServer } from "./server"
import * as voice from "./voice-providers"

test("POST /api/tts sends every chunk and rejects oversized jobs before dispatch", async () => {
  const db = openDatabase(":memory:")
  const id = crypto.randomUUID()
  const email = "read-aloud@example.org"
  const password = "a long test password"
  db.createUser({
    id,
    email,
    passwordHash: hashPassword(password),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  })
  db.ensureDesktop({
    userId: id,
    llmToken: "token",
    opencodePassword: "pw",
    vikingKey: "key",
    lastActiveAt: Date.now(),
  } as never)
  db.setVoiceConfig(id, {
    ...db.getVoiceConfig(id),
    language: "en",
    ttsProvider: "cloudflare-tts",
    ttsModel: "@cf/deepgram/aura-2-en",
    ttsApiKey: "k".repeat(40),
    ttsAccountId: "a".repeat(32),
    ttsVoice: "luna",
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0 },
  )
  const calls: string[] = []
  const run = voice.runTts
  const spy = spyOn(voice, "runTts").mockImplementation((input) =>
    run({
      ...input,
      fetchImpl: async (_, init) => {
        calls.push(JSON.parse(String(init?.body)).text)
        return new Response(Uint8Array.of(calls.length, 0), {
          headers: { "content-type": "audio/l16" },
        })
      },
    }),
  )
  try {
    const origin = `http://127.0.0.1:${server.port}`
    const headers = { origin, "content-type": "application/json" }
    const login = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ email, password }),
    })
    const cookie = login.headers.getSetCookie()[0].split(";")[0]
    const say = (text: string) =>
      fetch(`${origin}/api/tts`, {
        method: "POST",
        headers: { ...headers, cookie },
        body: JSON.stringify({ text }),
      })
    const tooLong = await say("a".repeat(16001))
    expect(tooLong.status).toBe(413)
    expect(await tooLong.json()).toMatchObject({ code: "speech_too_long" })
    expect(calls).toHaveLength(0)
    const response = await say(`${"a".repeat(4000)}b`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("audio/wav")
    expect(calls).toEqual(["a".repeat(2000), "a".repeat(2000), "b"])
    expect([
      ...new Uint8Array(await response.arrayBuffer()).subarray(44),
    ]).toEqual([1, 0, 2, 0, 3, 0])
  } finally {
    spy.mockRestore()
    server.stop(true)
    db.close()
  }
})
