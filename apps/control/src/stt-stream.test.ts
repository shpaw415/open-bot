import { strict as assert } from "node:assert"
import { expect, test, mock } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { hashPassword } from "./passwords"
import { createServer } from "./server"
import { openDictation } from "./stt-stream"
import { type SttConfig, sttStreaming } from "./voice-catalog"

const xai: SttConfig = { provider: "xai-stt", apiKey: "secret", model: "grok-voice-transcribe-2.0" }
function fixture(config: SttConfig = xai, userId: string = crypto.randomUUID()) {
  const events: unknown[] = []
  const sent: unknown[] = []
  const socket = {
    readyState: 1, bufferedAmount: 0, close: mock(() => {}),
    send(data: unknown) { sent.push(typeof data === "string" ? JSON.parse(data) : data) },
  } as unknown as WebSocket
  const connect = mock((_url: string, _headers: Record<string, string>) => socket)
  const stream = openDictation({ send: data => events.push(JSON.parse(data)), close() {} },
    { kind: "dictation", userId, config, language: "fr-CA" }, connect)
  socket.onopen?.(new Event("open"))
  function emit(type: string, fields = {}) {
    socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type, ...fields }) }))
  }
  return { socket, events, sent, emit, stream, connect }
}

test("OpenAI waits for all commits and replaces deltas in audio order", () => {
  const { events, sent, emit, stream } = fixture({ provider: "openai-stt", model: "gpt-4o-transcribe", apiKey: "key" })
  expect(events).toEqual([])
  expect(sent[0]).toMatchObject({ type: "session.update", session: { audio: { input: { transcription: { language: "fr" } } } } })
  emit("session.updated")
  stream!.message(Buffer.alloc(48000))
  emit("input_audio_buffer.committed", { item_id: "a" })
  const prefix = "conversation.item.input_audio_transcription."
  emit(prefix + "delta", { item_id: "a", delta: "bon" })
  emit(prefix + "delta", { item_id: "a", delta: "jour" })
  expect(events.at(-1)).toEqual({ type: "partial", text: "bonjour" })
  stream!.message(Buffer.alloc(4800))
  stream!.message("finish")
  emit("input_audio_buffer.committed", { item_id: "b" })
  emit(prefix + "completed", { item_id: "b", transcript: "vous" })
  expect(events.at(-1)).toEqual({ type: "partial", text: "bonjour vous" })
  emit(prefix + "completed", { item_id: "a", transcript: "Bonjour à" })
  expect(events.at(-1)).toEqual({ type: "done", text: "Bonjour à vous" })
})

test("OpenAI forwards only the received PCM view from a shared buffer", () => {
  const { emit, sent, stream } = fixture({ provider: "openai-stt", model: "gpt-4o-transcribe", apiKey: "key" })
  assert(stream)
  emit("session.updated")
  const storage = Uint8Array.of(9, 0, 1, 2, 3, 9)
  stream.message(storage.subarray(1, 5))
  expect(sent.at(-1)).toEqual({ type: "input_audio_buffer.append", audio: "AAECAw==" })
  stream.close()
})

test("OpenAI replays early updates per item in commit order after finish", () => {
  const { events, emit, stream } = fixture({ provider: "openai-stt", model: "gpt-4o-transcribe", apiKey: "key" })
  const prefix = "conversation.item.input_audio_transcription."
  emit("session.updated")
  stream!.message(Buffer.alloc(48000))
  stream!.message(Buffer.alloc(4800))
  emit(prefix + "delta", { item_id: "a", delta: "bon" })
  stream!.message("finish")
  emit(prefix + "completed", { item_id: "b", transcript: "tout le monde" })
  emit(prefix + "delta", { item_id: "a", delta: "jour" })
  emit(prefix + "completed", { item_id: "a", transcript: "Bonjour" })
  expect(events).toEqual([{ type: "ready" }])
  emit("input_audio_buffer.committed", { item_id: "a" })
  expect(events.slice(1)).toEqual([
    { type: "partial", text: "bon" },
    { type: "partial", text: "bonjour" },
    { type: "partial", text: "Bonjour" },
  ])
  emit("input_audio_buffer.committed", { item_id: "b" })
  expect(events.at(-1)).toEqual({ type: "done", text: "Bonjour tout le monde" })
})

test("OpenAI never returns a truncated final when a buffered item lacks a matching commit", () => {
  const { events, emit, stream, socket } = fixture({ provider: "openai-stt", model: "whisper-1", apiKey: "key" })
  emit("session.updated")
  stream!.message(Buffer.alloc(4800))
  stream!.message("finish")
  const completed = "conversation.item.input_audio_transcription.completed"
  emit(completed, { item_id: "b", transcript: "deux" })
  emit("input_audio_buffer.committed", { item_id: "a" })
  emit(completed, { item_id: "a", transcript: "un" })
  socket.onclose?.(new CloseEvent("close"))
  expect(events).toEqual([{ type: "ready" }, { type: "partial", text: "un" }, { type: "error" }])
})

test("OpenAI fails safely on excessive unacknowledged updates", () => {
  for (const distinct of [true, false]) {
    const { events, emit, stream } = fixture({ provider: "openai-stt", model: "gpt-4o-transcribe", apiKey: "key" })
    emit("session.updated")
    stream!.message(Buffer.alloc(48000))
    const delta = "conversation.item.input_audio_transcription.delta"
    const limit = distinct ? 32 : 1024
    for (let i = 0; i < limit; i++) emit(delta, { item_id: distinct ? String(i) : "a", delta: "" })
    expect(events).toEqual([{ type: "ready" }])
    emit(delta, { item_id: "a", delta: "" })
    expect(events.at(-1)).toEqual({ type: "error" })
  }
})

test("OpenAI counts untrimmed deltas across turns, including updates before commit acknowledgements", () => {
  const delta = "conversation.item.input_audio_transcription.delta"
  for (const early of [false, true]) {
    const { events, emit, stream, socket } = fixture({ provider: "openai-stt", model: "gpt-4o-transcribe", apiKey: "key" })
    assert(stream)
    emit("session.updated")
    stream.message(Buffer.alloc(48000))
    stream.message(Buffer.alloc(48000))
    emit("input_audio_buffer.committed", { item_id: "first" })
    emit(delta, { item_id: "first", delta: " ".repeat(32768) })
    if (!early) emit("input_audio_buffer.committed", { item_id: "next" })
    emit(delta, { item_id: "next", delta: " ".repeat(32768) })
    if (early) emit("input_audio_buffer.committed", { item_id: "next" })
    expect(socket.close).not.toHaveBeenCalled()
    emit(delta, { item_id: "next", delta: "x" })
    expect(events.at(-1)).toEqual({ type: "error" })
    expect(socket.close).toHaveBeenCalledTimes(1)
  }
})

test("Whisper replacements free their previous text and duplicate partials never suppress the final", () => {
  const { events, emit, stream } = fixture({ provider: "openai-stt", model: "whisper-1", apiKey: "key" })
  assert(stream)
  emit("session.updated")
  stream.message(Buffer.alloc(48000))
  emit("input_audio_buffer.committed", { item_id: "a" })
  const prefix = "conversation.item.input_audio_transcription."
  for (let i = 0; i < 4; i++) emit(`${prefix}delta`, { item_id: "a", delta: "hello".padEnd(65536) })
  stream.message("finish")
  emit(`${prefix}completed`, { item_id: "a", transcript: "hello" })
  expect(events).toEqual([{ type: "ready" }, { type: "partial", text: "hello" }, { type: "done", text: "hello" }])
})

test("xAI stitches utterances without repeating chunk finals", () => {
  const { events, sent, emit, stream, connect } = fixture()
  expect(events).toEqual([])
  expect(connect).toHaveBeenCalledWith(expect.stringContaining("sample_rate=24000"), { Authorization: "Bearer secret" })
  emit("transcript.created")
  stream!.message(Buffer.alloc(4800))
  emit("transcript.partial", { text: "un", is_final: true })
  emit("transcript.partial", { text: "Un deux.", is_final: true, speech_final: true })
  emit("transcript.partial", { text: "très", is_final: false })
  emit("transcript.partial", { text: "trois", is_final: false })
  expect(events.at(-1)).toEqual({ type: "partial", text: "Un deux. trois" })
  stream!.message("finish")
  expect(sent.at(-1)).toEqual({ type: "audio.done" })
  emit("transcript.done", { text: "Un deux. Trois." })
  expect(events.at(-1)).toEqual({ type: "done", text: "Un deux. Trois." })
})

test("Nova-3 waits for trailing metadata after final results", () => {
  const { stream, emit, events, sent } = fixture({ provider: "cloudflare-stt", accountId: "acc", apiKey: "key", model: "@cf/deepgram/nova-3" })
  expect(events).toEqual([{ type: "ready" }])
  stream!.message(Buffer.alloc(4800))
  const result = (transcript: string, is_final: boolean) => emit("Results", { is_final, channel: { alternatives: [{ transcript }] } })
  result("Bonjour", true)
  result("tout", false)
  stream!.message("finish")
  expect(sent.at(-1)).toEqual({ type: "CloseStream" })
  result("tous", true)
  expect(events.at(-1)).toEqual({ type: "partial", text: "Bonjour tous" })
  emit("Metadata")
  expect(events.at(-1)).toEqual({ type: "done", text: "Bonjour tous" })
})

test("rejects overlap, malformed PCM and premature completion; releases on disconnect", () => {
  const a = fixture(xai, "shared")
  expect(fixture(xai, "shared").events).toEqual([{ type: "error" }])
  a.stream!.close()
  expect(a.socket.close).toHaveBeenCalledTimes(1)
  for (const data of [Buffer.alloc(1), Buffer.alloc(65538), "invalid", "finish"]) {
    const b = fixture(xai, "shared")
    b.emit("transcript.created")
    b.stream!.message(data)
    expect(b.events).toEqual([{ type: "ready" }, { type: "error" }])
  }
  const c = fixture()
  c.emit("transcript.done", { text: "secret" })
  expect(c.events).toEqual([{ type: "error" }])
  expect(sttStreaming({ provider: "groq-stt", model: "whisper-large-v3", apiKey: "key" })).toBe("none")
})

test("real listener checks session and origin and exposes effective capability", async () => {
  const db = openDatabase(":memory:")
  const id = crypto.randomUUID(), email = "stream@example.org", password = "test password here"
  db.createUser({ id, email, passwordHash: hashPassword(password), role: "user", createdAt: Date.now(), mustChangePassword: false, disabled: false, marketplaceApiKey: null })
  db.ensureDesktop({ userId: id, llmToken: "token", opencodePassword: "pw", vikingKey: "key", lastActiveAt: Date.now() } as never)
  const server = createServer(db, {} as never, "127.0.0.1", { emit() {} } as never, { port: 0 })
  try {
    const origin = `http://127.0.0.1:${server.port}`
    const url = origin + "/api/stt/stream"
    expect((await fetch(url)).status).toBe(401)
    const login = await fetch(origin + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })
    const cookie = login.headers.getSetCookie()[0].split(";")[0]
    const voice = async () => (await fetch(origin + "/api/voice", { headers: { cookie } })).json()
    expect(await voice()).toMatchObject({ sttStreaming: "none" })
    db.setVoiceConfig(id, { ...db.getVoiceConfig(id), sttProvider: "openai-stt", sttApiKey: "private-key" })
    const answer = await voice()
    expect(answer).toMatchObject({ sttStreaming: "segments" })
    expect(JSON.stringify(answer)).not.toContain("private-key")
    expect((await fetch(url, { headers: { cookie } })).status).toBe(403)
    expect((await fetch(url, { headers: { cookie, origin: "https://other.example" } })).status).toBe(403)
    expect((await fetch(url, { headers: { cookie, origin } })).status).toBe(400)
    // Occupy this user's slot locally: exercise the actual upgrade and error
    // frame without opening a paid provider connection.
    const occupied = fixture(xai, id)
    const Socket = WebSocket as typeof WebSocket & {
      new (url: string, options: { headers: Record<string, string> }): WebSocket
    }
    const ws = new Socket(url.replace(/^http/, "ws"), { headers: { cookie, origin } })
    try {
      const messages: string[] = []
      await new Promise<void>((resolve, reject) => {
        ws.onmessage = event => messages.push(event.data)
        ws.onerror = () => reject(new Error("upgrade failed"))
        ws.onclose = () => resolve()
      })
      expect(messages).toEqual(['{"type":"error"}'])
    } finally {
      ws.close()
      occupied.stream!.close()
    }
  } finally { server.stop(true) }
})
