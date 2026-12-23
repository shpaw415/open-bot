import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { readInventory } from "./model-inventory-service"
import { providerSecretsFor } from "./provider-secret-store"
import { saveTeamConfig } from "./team"
import { matchSpeechSchema } from "./voice-profile"
import {
  applyVoicePatch,
  parseSttConfig,
  parseTtsConfig,
  resolveVoiceConfig,
  runStt,
  runTts,
  sttStreaming,
  voiceProvidersPublic,
} from "./voice-providers"

const tts = "@cf/new/speaker-3-en"
const stt = "@cf/new/transcriber"
const properties = {
  text: { type: "string", maxLength: 1400 },
  speaker: { type: "string", enum: ["ash", "river"], default: "river" },
  encoding: { type: "string", enum: ["mp3", "linear16"] },
  container: { type: "string", enum: ["none"] },
  sample_rate: { type: "number", enum: [16000] },
}
const speech = {
  input: { type: "object", properties, required: ["text"] },
  output: { type: "string", format: "binary", contentMediaType: "audio/mpeg" },
}
const transcription = {
  input: {
    type: "object",
    required: ["audio"],
    properties: {
      audio: { type: "string", contentEncoding: "base64" },
      vad_filter: { type: "boolean" },
      language: { type: "string" },
    },
  },
  output: { type: "object", properties: { text: { type: "string" } } },
}
test("speech discovery verifies the exact input and output used by each adapter", () => {
  expect(matchSpeechSchema("tts", tts, speech)).toEqual({
    format: "aura-mp3",
    language: "en",
    maxChars: 1400,
    speakers: ["ash", "river"],
    speaker: "river",
  })
  for (const patch of [
    { speaker: { ...properties.speaker, default: "missing" } },
    { encoding: { enum: ["mp3"] } },
    { sample_rate: { type: "number", minimum: 24000 } },
    { text: { type: "string", maxLength: -1 } },
  ]) {
    expect(
      matchSpeechSchema("tts", tts, {
        ...speech,
        input: { ...speech.input, properties: { ...properties, ...patch } },
      }),
    ).toBeUndefined()
  }
  expect(
    matchSpeechSchema("tts", tts, { ...speech, output: { type: "object" } }),
  ).toBeUndefined()
  expect(matchSpeechSchema("stt", stt, transcription)).toEqual({
    format: "whisper-json",
  })
  expect(
    matchSpeechSchema("stt", stt, {
      ...transcription,
      input: { ...transcription.input, required: ["audio", "image"] },
    }),
  ).toBeUndefined()
  expect(matchSpeechSchema("stt", stt, speech)).toBeUndefined()
})

function voiceFixture() {
  const path = join(mkdtempSync(join(tmpdir(), "voice-profile-")), "bot.sqlite")
  const db = openDatabase(path)
  const user = "voice-tester"
  db.createUser({
    id: user,
    email: "voice@example.com",
    passwordHash: "hash",
    role: "admin",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
  db.ensureDesktop({
    userId: user,
    llmToken: "t",
    opencodePassword: "p",
    vikingKey: "v",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const vault = {
    apiKey: "private-cloudflare-key",
    accountId: "ab".repeat(16),
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    baseUrl: "",
  }
  db.setUserKey(user, "cloudflare", vault)
  return { path, db, user, vault }
}

test("a lower Aura schema limit survives offline dispatch and stays scoped to the model and key", async () => {
  const { path, db, user, vault } = voiceFixture()
  const model = "@cf/deepgram/aura-2-en"
  const other = "@cf/deepgram/aura-1"
  db.setVoiceConfig(user, {
    ...db.getVoiceConfig(user),
    ttsProvider: "cloudflare-tts",
    ttsModel: model,
  })
  expect(parseTtsConfig(resolveVoiceConfig(db, user).value)).toMatchObject({
    maxChars: 2000,
  })
  const fetchOriginal = globalThis.fetch
  globalThis.fetch = (async (url: string | URL) => {
    const id = new URL(url).searchParams.get("model")
    if (id === model) return Response.json({ success: true, result: speech })
    if (id) return new Response(null, { status: 404 })
    return Response.json({
      success: true,
      result_info: { page: 1, total_pages: 1 },
      result: [model, other].map((name) => ({ name, task: "Text-to-Speech" })),
    })
  }) as typeof fetch
  try {
    const result = await readInventory(
      db,
      user,
      "personal",
      "tts",
      "cloudflare-tts",
      true,
      () => true,
    )
    expect(result.status).toBe("live")
    expect(parseTtsConfig(resolveVoiceConfig(db, user).value)).toMatchObject({
      maxChars: 1400,
    })
  } finally {
    globalThis.fetch = fetchOriginal
  }
  evictInventory(db)
  const cold = openDatabase(path)
  const { value } = resolveVoiceConfig(cold, user)
  const config = parseTtsConfig(value)
  expect(config).toMatchObject({ model, voice: "luna", maxChars: 1400 })
  // An Auto fallback must not inherit its primary's per-call ceiling.
  expect(parseTtsConfig({ ...value, ttsModel: other })).toMatchObject({
    maxChars: 2000,
  })
  const lengths: number[] = []
  if (!config) throw new Error("missing Aura configuration")
  await runTts({
    config,
    language: "en",
    text: "a".repeat(1401),
    fetchImpl: async (_url, init) => {
      lengths.push(JSON.parse(String(init?.body)).text.length)
      return new Response(new Uint8Array([1, 2]), {
        headers: { "content-type": "audio/pcm" },
      })
    },
  })
  expect(lengths).toEqual([1400, 1])
  cold.setUserKey(user, "cloudflare", { ...vault, apiKey: "rotated" })
  expect(parseTtsConfig(resolveVoiceConfig(cold, user).value)).toMatchObject({
    maxChars: 2000,
  })
})

function evictInventory(db: ReturnType<typeof openDatabase>) {
  for (let i = 0; i < 256; i++) {
    const key = `model_inventory_v2:${i.toString(16).padStart(2, "0")}`
    if (db.getSetting(key)) db.setSetting(key, "")
  }
}

test("discovered voice profiles stay scoped to credentials and survive a cold catalog", async () => {
  const { path, db, user, vault } = voiceFixture()
  const fetchOriginal = globalThis.fetch
  globalThis.fetch = (async (url: string | URL) => {
    const model = new URL(url).searchParams.get("model")
    if (model)
      return Response.json({
        success: true,
        result: model === stt ? transcription : speech,
      })
    return Response.json({
      success: true,
      result_info: { page: 1, total_pages: 1 },
      result: [
        { name: tts, task: "Text-to-Speech" },
        { name: stt, task: "Automatic Speech Recognition" },
      ],
    })
  }) as typeof fetch
  try {
    for (const kind of ["stt", "tts"] as const) {
      const inventory = await readInventory(
        db,
        user,
        "personal",
        kind,
        `cloudflare-${kind}`,
        true,
        () => true,
      )
      expect(inventory.models[0]?.speech).toBeDefined()
    }
    const save: Array<() => void> = []
    const patch = {
      tts: { provider: "cloudflare-tts", model: tts },
      stt: { provider: "cloudflare-stt", model: stt },
    }
    const result = applyVoicePatch(db.getVoiceConfig(user), patch, {
      db,
      userId: user,
      save,
    })
    expect(result.error).toBeNull()
    expect(result.next.ttsVoice).toBe("river")
    const providers = providerSecretsFor(db, user, () => true, async () => ({}))
    const choices = providers.voiceModels()
    expect(choices.stt).toContain(`cloudflare-stt/${stt}`)
    expect(choices.tts).toContain(`cloudflare-tts/${tts}`)
    const target = `tts/cloudflare-tts/${tts}`
    const reviewed = providers.reviewModel(target)
    expect(reviewed?.card.configured).toBe(true)
    expect(providers.applyModel(target, reviewed!.revision)).toBe("saved")
    expect(db.getVoiceConfig(user)).toMatchObject({
      ttsVoice: "river",
      ttsModel: tts,
      ttsApiKey: "",
      ttsAccountId: "",
    })
    expect(providers.reviewLanguage("fr")).toBeNull()
    expect(providers.reviewLanguage("en")?.label).toBe("English")
    expect(providers.ttsVoices()?.voices).toEqual(["ash", "river"])
    expect(providers.reviewSpeaker("luna")).toBeNull()
    const speaker = providers.reviewSpeaker("ash")
    expect(providers.applySpeaker("ash", speaker!.revision)).toBe("saved")
    expect(parseTtsConfig(resolveVoiceConfig(db, user).value)?.voice).toBe("ash")
    for (const write of save) write()
    db.setVoiceConfig(user, result.next)
    expect(() =>
      saveTeamConfig(db, {
        providers: { voice: { ttsProvider: "cloudflare-tts", ttsModel: tts } },
      }),
    ).toThrow("unsupported model")
    db.setTeamKey("cloudflare", vault)
    await readInventory(
      db,
      user,
      "team",
      "tts",
      "cloudflare-tts",
      true,
      () => true,
    )
    saveTeamConfig(db, {
      providers: { voice: { ttsProvider: "cloudflare-tts", ttsModel: tts } },
    })
  } finally {
    globalThis.fetch = fetchOriginal
  }
  // Simulate cache eviction without changing the selected profile.
  evictInventory(db)
  const cold = openDatabase(path)
  const { value } = resolveVoiceConfig(cold, user)
  expect(
    voiceProvidersPublic(value)
      .find((spec) => spec.id === "cloudflare-tts")
      ?.models.at(-1)?.id,
  ).toBe(tts)
  const speechConfig = parseTtsConfig(value)
  expect(speechConfig).toMatchObject({
    model: tts,
    maxChars: 1400,
    voice: "river",
  })
  const sttConfig = parseSttConfig(value)
  expect(sttStreaming(sttConfig)).toBe("none")
  expect(sttConfig?.model).toBe(stt)
  if (!speechConfig || !sttConfig)
    throw new Error("missing speech configuration")
  await runTts({
    config: speechConfig,
    language: "en",
    text: "hello",
    fetchImpl: async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        text: "hello",
        speaker: "river",
        encoding: "mp3",
      })
      return new Response("speech", {
        headers: { "content-type": "audio/mpeg" },
      })
    },
  })
  const text = await runStt({
    config: sttConfig,
    language: "en",
    mime: "audio/webm",
    audio: new Uint8Array([1]),
    fetchImpl: async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        audio: "AQ==",
        language: "en",
        vad_filter: true,
      })
      return Response.json({ success: true, result: { text: "transcribed" } })
    },
  })
  expect(text).toBe("transcribed")
  cold.setUserKey(user, "cloudflare", { ...vault, apiKey: "rotated" })
  expect(parseTtsConfig(resolveVoiceConfig(cold, user).value)).toBeNull()
  saveTeamConfig(cold, { mode: "team" })
  expect(parseTtsConfig(resolveVoiceConfig(cold, user).value)).toMatchObject({
    model: tts,
    maxChars: 1400,
  })
})

test("Auto can compare a retired discovered primary with a verified alternative", async () => {
  const { db, user, vault } = voiceFixture()
  const { effectiveSpeech, speechPolicy, saveSpeechPolicy } = await import(
    "./speech-auto"
  )
  const { markRetired } = await import("./model-inventory-service")
  const replacement = "@cf/new/replacement-en"
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string | URL) =>
    new URL(url).searchParams.has("model")
      ? Response.json({ success: true, result: speech })
      : Response.json({
          success: true,
          result_info: { page: 1, total_pages: 1 },
          result: [tts, replacement].map((name) => ({
            name,
            task: "Text-to-Speech",
          })),
        })) as typeof fetch
  try {
    const provider = "cloudflare-tts"
    const pending: Array<() => void> = []
    const refresh = () =>
      readInventory(db, user, "personal", "tts", provider, true, () => true)
    await refresh()
    const patch = applyVoicePatch(
      db.getVoiceConfig(user),
      { tts: { provider, model: tts, voice: "river" }, language: "en" },
      { db, userId: user, save: pending },
    )
    if (!patch.next) throw Error("setup failed")
    for (const write of pending) write()
    db.setVoiceConfig(user, patch.next)
    const policy = speechPolicy(db, user, "personal", "tts", provider)!
    expect(policy.options.map((o) => o.id)).toEqual([replacement])
    expect(
      saveSpeechPolicy(db, user, "personal", "tts", provider, {
        ...policy,
        choices: [replacement],
      }),
    ).toBe(true)
    markRetired(
      db,
      user,
      "personal",
      "tts",
      provider,
      tts,
      vault.apiKey,
      vault.accountId,
    )
    await refresh()
    const next = effectiveSpeech(
      db,
      user,
      "personal",
      "tts",
      resolveVoiceConfig(db, user).value,
    )
    expect(next && parseTtsConfig(next)).toMatchObject({
      model: replacement,
      voice: "river",
      maxChars: 1400,
    })
  } finally {
    globalThis.fetch = original
    db.close()
  }
})
