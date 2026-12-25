import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { refreshInventories } from "./model-inventory-refresh"
import { speechSelection } from "./voice-selection"
import {
  readInventory,
  cachedModels,
  markRetired,
  isRetired,
} from "./model-inventory-service"
import { effectiveSpeech, saveSpeechPolicy, speechPolicy } from "./speech-auto"
import { workersRetired } from "./model-lifecycle"

for (const next of ["page", "schema", "outage"]) {
  test(`a credential rotation stops stale work without setting a cooldown (${next})`, async () => {
    const db = openDatabase(":memory:")
    const original = globalThis.fetch
    const rotate = (apiKey: string) =>
      db.setUserKey("u", "cloudflare", {
        apiKey,
        accountId: "acct",
        baseUrl: "",
        gatewayId: "",
        gatewaySlug: "",
        gatewayToken: "",
      })
    const read = () =>
      readInventory(
        db,
        "u",
        "personal",
        "tts",
        "cloudflare-tts",
        false,
        () => true,
      )
    let calls = 0
    globalThis.fetch = Object.assign(
      async () => {
        calls++
        if (calls === 1) rotate("replacement-key")
        if (calls === 1 && next === "outage")
          return new Response(null, { status: 503 })
        return Response.json({
          success: true,
          result_info: {
            page: 1,
            total_pages: calls === 1 && next === "page" ? 2 : 1,
          },
          result: [
            {
              name: "@cf/test/fixture",
              task: calls === 1 ? "Text-to-Speech" : "Text-to-Image",
            },
          ],
        })
      },
      { preconnect: original.preconnect },
    )
    try {
      db.createUser({
        id: "u",
        email: "u@example.org",
        passwordHash: "test",
        role: "user",
        createdAt: 1,
        mustChangePassword: false,
        disabled: false,
      })
      rotate("original-key")
      expect((await read()).status).toBe("failed")
      expect(calls).toBe(1)
      rotate("original-key")
      expect((await read()).status).toBe("live")
      expect(calls).toBe(2)
    } finally {
      globalThis.fetch = original
      db.close()
    }
  })
}

test("refresh shares Workers pages, isolates users and scopes approved replacements to the exact configuration", async () => {
  const db = openDatabase(":memory:")
  const original = globalThis.fetch
  const primary = "@cf/deepgram/aura-1",
    next = "@cf/deepgram/aura-2-en"
  const provider = "cloudflare-tts"
  const calls: string[] = []
  let enabled = true
  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL) => {
      calls.push(String(url))
      return Response.json({
        success: true,
        result_info: { page: 1, total_pages: 1 },
        result: [
          { name: primary, task: "Text-to-Speech", active: enabled },
          { name: next, task: "Text-to-Speech" },
          { name: "@cf/deepgram/aura-2-es", task: "Text-to-Speech" },
          { name: "@cf/deepgram/nova-3", task: "Automatic Speech Recognition" },
        ],
      })
    },
    { preconnect: original.preconnect },
  )
  try {
    for (const id of ["a", "b", "disabled"]) {
      db.createUser({
        id,
        email: id + "@example.org",
        passwordHash: "test",
        role: "user",
        createdAt: 1,
        mustChangePassword: false,
        disabled: id === "disabled",
        marketplaceApiKey: null,
      })
      db.ensureDesktop({
        userId: id,
        llmToken: "token-" + id,
        opencodePassword: "pw",
        vikingKey: "vk",
        lastActiveAt: 1,
      } as never)
      db.setVoiceConfig(id, {
        ...db.getVoiceConfig(id),
        language: "en",
        ttsVoice: "luna",
        ttsProvider: provider,
        ttsApiKey: "private-key",
        ttsAccountId: "account",
        ttsModel: primary,
        sttProvider: "cloudflare-stt",
        sttApiKey: "private-key",
        sttAccountId: "account",
        sttModel: "@cf/deepgram/nova-3",
      })
    }
    await refreshInventories(db)
    await refreshInventories(db)
    expect(calls.filter((url) => url.includes("/search?"))).toHaveLength(2)
    expect(
      calls.every((url) =>
        url.startsWith(
          "https://api.cloudflare.com/client/v4/accounts/account/ai/models/",
        ),
      ),
    ).toBe(true)
    expect(cachedModels(db, "a", "personal", "stt", "cloudflare-stt")).toEqual([
      { id: "@cf/deepgram/nova-3" },
    ])
    const value = db.getVoiceConfig("a")
    const policy = speechPolicy(db, "a", "personal", "tts", provider)!
    expect(policy.options.map((o) => o.id)).toEqual([next])
    const save = (choices: string[]) =>
      saveSpeechPolicy(db, "a", "personal", "tts", provider, {
        ...policy,
        choices,
      })
    db.setVoiceConfig("a", { ...value, ttsAccountId: "other-account" })
    expect(save([])).toBe(false)
    db.setVoiceConfig("a", value)
    expect(save(["@cf/deepgram/aura-2-es"])).toBe(false)
    expect(save([next])).toBe(true)
    expect(save([])).toBe(false)
    expect(effectiveSpeech(db, "a", "personal", "tts", value)?.ttsModel).toBe(
      primary,
    )
    expect(workersRetired(404, { errors: [{ code: 5028 }] })).toBe(false)
    expect(workersRetired(410, { errors: [{ code: 5028 }] })).toBe(true)
    enabled = false
    await readInventory(db, "a", "personal", "tts", provider, true, () => true)
    expect(
      speechSelection(db, "a", "personal", "tts", {
        model: primary,
        apiKey: value.ttsApiKey,
        accountId: value.ttsAccountId,
      }),
    ).toBeUndefined()
    expect(effectiveSpeech(db, "a", "personal", "tts", value)).toBeNull()
    expect(effectiveSpeech(db, "b", "personal", "tts", value)?.ttsModel).toBe(
      primary,
    )
    markRetired(
      db,
      "a",
      "personal",
      "tts",
      provider,
      primary,
      "private-key",
      "account",
    )
    await refreshInventories(db)
    expect(effectiveSpeech(db, "a", "personal", "tts", value)?.ttsModel).toBe(
      next,
    )
    expect(isRetired(db, "b", "personal", "tts", provider, primary)).toBe(false)
    expect(effectiveSpeech(db, "a", "personal", "tts", value)?.ttsModel).toBe(
      next,
    )
    expect(
      effectiveSpeech(db, "a", "personal", "tts", {
        ...value,
        ttsVoice: "angus",
      }),
    ).toBeNull()
    expect(db.getVoiceConfig("a").ttsModel).toBe(primary)
    const after = speechPolicy(db, "a", "personal", "tts", provider)!
    expect(
      saveSpeechPolicy(db, "a", "personal", "tts", provider, {
        ...after,
        choices: [],
      }),
    ).toBe(true)
    expect(effectiveSpeech(db, "a", "personal", "tts", value)).toBeNull()
    db.setVoiceConfig("a", { ...value, ttsApiKey: "rotated" })
    expect(speechPolicy(db, "a", "personal", "tts", provider)?.choices).toEqual(
      [],
    )
  } finally {
    globalThis.fetch = original
    db.close()
  }
})
