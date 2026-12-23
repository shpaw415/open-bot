import { expect, test } from "bun:test"
import { RetiredModelError } from "./model-lifecycle"
import { speechChunks } from "./speech-chunks"
import { runTts, type TtsInput } from "./voice-providers"

const config = {
  provider: "cloudflare-tts",
  apiKey: "token",
  accountId: "account",
  model: "@cf/deepgram/aura-2-en",
  voice: "luna",
  maxChars: 2000,
} as const

function speak(
  text: string,
  fetchImpl: NonNullable<TtsInput["fetchImpl"]>,
  signal?: AbortSignal,
  maxChars = 2000,
) {
  return runTts({
    config: { ...config, maxChars },
    text,
    language: "en",
    fetchImpl,
    signal,
  })
}

const pcm = (n: number) =>
  new Response(Uint8Array.of(n, 0), {
    headers: { "content-type": "audio/l16" },
  })

test("speech splits at the model's limit, with no lost final character", () => {
  for (const [count, sizes] of [
    [1999, [1999]],
    [2000, [2000]],
    [2001, [2000, 1]],
    [4000, [2000, 2000]],
    [4001, [2000, 2000, 1]],
  ] as const) {
    const text = "a".repeat(count)
    const chunks = speechChunks(text, 2000, "en")
    expect(chunks.map((s) => s.length)).toEqual([...sizes])
    expect(chunks.join("")).toBe(text)
  }
})

test("sentence and word boundaries take priority over splitting graphemes", () => {
  expect(speechChunks("Salut. Comment ça va ?", 16, "fr")).toEqual([
    "Salut. ",
    "Comment ça va ?",
  ])
  expect(speechChunks("belle journée", 8, "fr")).toEqual(["belle ", "journée"])
  const text = `Déjà e\u0301 👩‍🚀 https://example.org/${"x".repeat(55)}`
  const chunks = speechChunks(text, 6, "fr")
  expect(chunks.join("")).toBe(text)
  expect(chunks.every((s) => Array.from(s).length <= 6)).toBe(true)
  expect(chunks.some((s) => s.includes("👩‍🚀"))).toBe(true)
  expect(chunks.some((s) => s.includes("e\u0301"))).toBe(true)
  expect(speechChunks("🤗🤗", 2, "en")).toEqual(["🤗🤗"])
})

test("short Aura 2 requests still use one MP3 request", async () => {
  const text = "x".repeat(2000)
  let calls = 0
  const audio = await speak(text, async (url, init) => {
    calls++
    expect(decodeURIComponent(String(url))).toEndWith(
      "/ai/run/@cf/deepgram/aura-2-en",
    )
    expect(JSON.parse(String(init?.body))).toEqual({
      text,
      speaker: "luna",
      encoding: "mp3",
    })
    return new Response(Uint8Array.of(1, 2), {
      headers: { "content-type": "audio/mpeg" },
    })
  })
  expect(calls).toBe(1)
  expect(audio.mime).toBe("audio/mpeg")
})

test("long Aura requests return one WAV with every sample in order", async () => {
  const calls: string[] = []
  let busy = false
  const text = `${"x".repeat(4000)}z`
  const audio = await speak(text, async (_, init) => {
    expect(busy).toBe(false)
    busy = true
    const body = JSON.parse(String(init?.body))
    expect(body).toMatchObject({
      speaker: "luna",
      encoding: "linear16",
      sample_rate: 16000,
      container: "none",
    })
    calls.push(body.text)
    await Promise.resolve()
    busy = false
    return pcm(calls.length)
  })
  expect(calls.map((s) => s.length)).toEqual([2000, 2000, 1])
  expect(calls.join("")).toBe(text)
  expect(audio.mime).toBe("audio/wav")
  const wav = Buffer.from(audio.bytes)
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF")
  expect(wav.readUInt32LE(4)).toBe(wav.length - 8)
  expect(wav.readUInt32LE(24)).toBe(16000)
  expect(wav.readUInt32LE(40)).toBe(6)
  expect([...wav.subarray(44)]).toEqual([1, 0, 2, 0, 3, 0])
})

test("unsafe sizes fail before any billable request", async () => {
  let calls = 0
  const fetch = async () => pcm(++calls)
  await expect(speak("x".repeat(16001), fetch)).rejects.toMatchObject({
    status: 413,
  })
  await expect(
    speak("x".repeat(170), fetch, undefined, 10),
  ).rejects.toMatchObject({ status: 413 })
  await expect(speak("👩‍🚀", fetch, undefined, 1)).rejects.toMatchObject({
    status: 413,
  })
  expect(calls).toBe(0)
})

test("no replays, partial success, or extra dispatch after a chunk error", async () => {
  for (const response of [
    new Response("error", { status: 503 }),
    new Response(Uint8Array.of(1)),
    new Response(null),
    new Response(Uint8Array.of(1, 2), {
      headers: { "content-type": "audio/mpeg" },
    }),
  ]) {
    let calls = 0
    await expect(
      speak(
        "123456789",
        async () => (++calls === 2 ? response : pcm(1)),
        undefined,
        3,
      ),
    ).rejects.toThrow("part 2 of 3")
    expect(calls).toBe(2)
  }
})

test("confirmed retirement survives a multi-part failure", async () => {
  await expect(
    speak("x".repeat(4001), async () =>
      Response.json({ errors: [{ code: 5028 }] }, { status: 410 }),
    ),
  ).rejects.toBeInstanceOf(RetiredModelError)
  await expect(
    speak("x".repeat(4001), async () =>
      Response.json({ errors: [{ code: 1 }] }, { status: 410 }),
    ),
  ).rejects.toThrow("part 1 of 3")
})

test("cancelling the client request stops the upstream request and remaining chunks", async () => {
  const controller = new AbortController()
  let calls = 0
  let signal: AbortSignal | undefined
  await expect(
    speak(
      "x".repeat(4001),
      async (_, init) => {
        calls++
        signal = init?.signal ?? undefined
        controller.abort()
        return pcm(1)
      },
      controller.signal,
    ),
  ).rejects.toThrow()
  expect(signal?.aborted).toBe(true)
  expect(calls).toBe(1)
})
