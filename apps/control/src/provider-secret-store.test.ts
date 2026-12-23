import { afterEach, expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { keyVault, resolveChatKeys } from "./key-vault"
import { providerSecretsFor } from "./provider-secret-store"
import { SecretRequests } from "./secret-requests"
import { saveTeamConfig } from "./team"
import {
  resolveVoiceConfig,
  voiceProviders,
  voiceReady,
} from "./voice-providers"

const origin = "https://dashboard.test"
const sessionId = "ses_provider"
const token = "synthetic:credential_123456789"
const accountId = "a".repeat(32)
const bucket = new SecretRequests()
const databases: ReturnType<typeof openDatabase>[] = []
afterEach(() => {
  bucket.clear()
  for (const db of databases.splice(0)) db.close()
})

function fixture() {
  const db = openDatabase(":memory:")
  databases.push(db)
  const id = "owner"
  db.createUser({
    id,
    email: "owner@localhost",
    passwordHash: "hash",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
  db.ensureDesktop({
    userId: id,
    llmToken: "t",
    opencodePassword: "p",
    vikingKey: "v",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const notices: string[] = []
  const sync: string[] = []
  const state = { authorized: true, fail: false }
  const providers = providerSecretsFor(
    db,
    id,
    () => state.authorized,
    async (change) => {
      sync.push(change.slug)
      if (state.fail) throw Error(change.key)
      return {}
    },
  )
  async function call(
    path: string,
    data?: object,
    dashboard = false,
    owner = id,
    from = origin,
  ) {
    const url = new URL("/api/secrets/" + path, origin)
    const body = JSON.stringify(data)
    const res = await bucket.handle(
      new Request(url, {
        body,
        method: data ? "POST" : "GET",
        headers: {
          origin: from,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body ?? "")),
        },
      }),
      url,
      {
        userId: owner,
        origin: dashboard ? origin : null,
        providers,
        valid: async (sid) => sid === sessionId,
        changed: () => {},
        wake: (_, text) => notices.push(text),
        plugins: {
          target: () => null,
          apply: async () => {
            throw Error("not a plugin")
          },
        },
      },
    )
    const text = await res.text()
    expect(text + notices.join("")).not.toContain(token)
    expect(text).not.toContain(accountId)
    expect(text).not.toContain("revision")
    expect(res.headers.get("cache-control")).toBe("no-store")
    return { status: res.status, data: JSON.parse(text) }
  }
  async function request(target: string) {
    const result = await call("requests", {
      sessionId,
      operation: "provider.store",
      target,
      source: "",
    })
    expect(result.status).toBe(201)
    const path = "requests/" + result.data.id
    const body = {
      sessionId,
      token,
      providerTarget: target,
      ...(result.data.provider.account && { accountId }),
    }
    return { path, body, submit: () => call(path + "/submit", body, true) }
  }
  return { db, id, call, request, notices, sync, state, providers }
}

test("all voice targets work without exposing the key to the desktop vault", async () => {
  for (const spec of voiceProviders) {
    const { db, id, request, sync, notices, call } = fixture()
    const original = {
      ...db.getVoiceConfig(id),
      language: spec.id === "cloudflare-tts" ? "en-CA" : "fr-CA",
      ttsProvider: "openai-tts",
      ttsVoice: "nova",
      ttsModel: "tts-1",
      ttsApiKey: "previous_credential_123456",
    }
    db.setVoiceConfig(id, original)
    const { submit, path } = await request("voice/" + spec.id)
    expect((await submit()).data.status).toBe("accepted")
    const { value } = resolveVoiceConfig(db, id)
    expect(voiceReady(value, spec.kind)).toBe(true)
    expect(value[`${spec.kind}Provider`]).toBe(spec.id)
    expect(value[`${spec.kind}ApiKey`]).toBe(token)
    expect(value.language).toBe(original.language)
    if (spec.kind === "stt" || spec.id === "openai-tts")
      expect(value.ttsVoice).toBe("nova")
    expect(db.getUserKeys(id)).toHaveLength(0)
    expect(sync).toHaveLength(0)
    expect(notices).toHaveLength(1)
    expect((await call(path)).data.status).toBe("accepted")
    await call("requests?sessionId=" + sessionId)
    await call("providers")
    bucket.clear()
  }
})

test("every Keys entry reaches the usual resolver and sync, without forwarding sync errors", async () => {
  for (const spec of keyVault) {
    const { db, id, request, state, sync, notices } = fixture()
    state.fail = spec.id === "openai"
    const { submit } = await request("keys/" + spec.id)
    expect((await submit()).data.status).toBe("accepted")
    expect(sync).toEqual([spec.id])
    expect(db.getUserKey(id, spec.id)?.apiKey).toBe(token)
    if (spec.chatProvider)
      expect(resolveChatKeys(db, id)).toEqual([{ slug: spec.id, key: token }])
    if (state.fail) expect(notices[0]).toContain("sync incomplete")
    bucket.clear()
  }
})

test("only the same-origin owner can submit once for the reviewed target and chat", async () => {
  const { request, call, db, id, sync } = fixture()
  const { path, body, submit } = await request("keys/cloudflare")
  const url = path + "/submit"
  expect((await call(url, body)).status).toBe(403)
  expect((await call(url, body, true, "other")).status).toBe(404)
  expect((await call(url, body, true, id, "https://other.test")).status).toBe(
    403,
  )
  expect(
    (await call(url, { ...body, sessionId: "ses_other" }, true)).status,
  ).toBe(403)
  for (const changes of [
    { providerTarget: undefined },
    { providerTarget: "keys/xai" },
    { token: "bad\nvalue" },
    { accountId: "invalid" },
    { automation: {} },
  ]) {
    expect((await call(url, { ...body, ...changes }, true)).status).toBe(400)
  }
  expect(db.getUserKeys(id)).toHaveLength(0)
  expect(
    (await Promise.all([submit(), submit()])).map((r) => r.status).sort(),
  ).toEqual([200, 409])
  expect(sync).toEqual(["cloudflare"])
  const gateway = await request("keys/cloudflare/gatewayToken")
  expect(
    (
      await call(
        gateway.path + "/submit",
        { ...gateway.body, token: "gateway-test" },
        true,
      )
    ).data.status,
  ).toBe("accepted")
  expect(db.getUserKey(id, "cloudflare")).toMatchObject({
    accountId,
    apiKey: token,
    gatewayToken: "gateway-test",
  })
})

test("reject arbitrary targets, agent-supplied options, stale settings and revoked access", async () => {
  const { db, id, request, call, state } = fixture()
  const create = {
    sessionId,
    operation: "provider.store",
    target: "keys/openai",
  }
  for (const extra of [
    { target: "keys/plugin-key" },
    { target: "voice/fake" },
    { target: "keys/openai/gatewayToken" },
    { target: "https://example.org/" },
    { source: "api/github/X" },
    { account: "abc" },
    { baseUrl: "https://example.org" },
    { token },
  ]) {
    expect((await call("requests", { ...create, ...extra })).status).toBe(400)
  }
  const first = await request("voice/openai-stt")
  db.setVoiceConfig(id, { ...db.getVoiceConfig(id), sttApiKey: "changed" })
  expect((await first.submit()).data.status).toBe("refused")
  expect(db.getVoiceConfig(id).sttApiKey).toBe("changed")
  const second = await request("keys/openai")
  db.setUserKey(id, "openai", {
    apiKey: "changed",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    accountId: "",
    baseUrl: "",
  })
  expect((await second.submit()).data.status).toBe("refused")
  expect(db.getUserKey(id, "openai")?.apiKey).toBe("changed")
  const third = await request("keys/xai")
  state.authorized = false
  expect((await third.submit()).data.status).toBe("refused")
  state.authorized = true
  const fourth = await request("keys/xai")
  saveTeamConfig(db, { mode: "team" })
  expect((await fourth.submit()).data.status).toBe("refused")
  expect((await call("providers")).data.providers).toEqual([])
  expect((await call("requests", create)).status).toBe(400)
  expect(db.getUserKey(id, "xai")).toBeNull()
})

test("declining or switching to a plugin leaves Voice untouched", async () => {
  const { db, id, request, call, notices } = fixture()
  const declined = await request("voice/groq-stt")
  const result = await call(declined.path + "/decline", { sessionId }, true)
  expect(result.data.status).toBe("declined")
  expect((await declined.submit()).status).toBe(409)
  const pending = await request("voice/groq-stt")
  db.setSetting(`plugin-service:${id}:stt`, JSON.stringify({ id: "gone" }))
  expect((await pending.submit()).data.status).toBe("refused")
  expect(db.getVoiceConfig(id).sttApiKey).toBe("")
  expect(notices).toHaveLength(2)
})

test("a provider card cannot switch a French voice to an English-only default", async () => {
  const { db, id, call } = fixture()
  db.setVoiceConfig(id, { ...db.getVoiceConfig(id), language: "fr-CA" })
  const result = await call("requests", {
    sessionId,
    operation: "provider.store",
    target: "voice/cloudflare-tts",
  })
  expect(result.status).toBe(400)
  expect(db.getVoiceConfig(id).language).toBe("fr-CA")
})

test("speech selection reuses a vault key without copying it, binds the exact model and rejects stale approval", async () => {
  const { db, id, call, sync } = fixture()
  const fields = {
    apiKey: token,
    accountId: "",
    baseUrl: "",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
  }
  db.setUserKey(id, "openai", fields)
  const target = "stt/openai-stt/gpt-4o-mini-transcribe"
  const create = { sessionId, operation: "voice.select", target }
  const body = { sessionId, providerTarget: target, modelKind: "stt" }
  const first = await call("requests", create)
  expect(first.data.provider).toMatchObject({
    configured: true,
    account: false,
    modelKind: "stt",
  })
  const submit = (extra: object) =>
    call("requests/" + first.data.id + "/submit", { ...body, ...extra }, true)
  for (const extra of [
    { token },
    { accountId },
    { modelKind: undefined },
    { providerTarget: "stt/openai-stt/whisper-1" },
  ])
    expect((await submit(extra)).status).toBe(400)
  db.setUserKey(id, "openai", {
    ...fields,
    apiKey: "different_synthetic_api_key",
  })
  expect((await submit({})).data.status).toBe("refused")
  expect(db.getVoiceConfig(id).sttProvider).toBe("")
  const second = await call("requests", create)
  const path = "requests/" + second.data.id + "/submit"
  expect((await call(path, body, true)).data.status).toBe("accepted")
  expect((await call(path, body, true)).status).toBe(409)
  expect(db.getVoiceConfig(id)).toMatchObject({
    sttApiKey: "",
    sttModel: "gpt-4o-mini-transcribe",
  })
  expect(resolveVoiceConfig(db, id).sttSource).toBe("vault")
  expect(sync).toEqual([])
})

test("speech selection filters language, provider and model and checks plugin and team control again", async () => {
  const { db, id, call } = fixture()
  db.setVoiceConfig(id, { ...db.getVoiceConfig(id), language: "es-MX" })
  const target = "tts/cloudflare-tts/@cf/deepgram/aura-2-es"
  const create = { sessionId, operation: "voice.select", target }
  const choices = (await call("providers")).data.voiceModels
  expect(choices.tts).toContain(target.slice(4))
  expect(choices.tts).not.toContain("cloudflare-tts/@cf/deepgram/aura-2-en")
  for (const bad of [
    "tts/cloudflare-tts/@cf/deepgram/aura-2-en",
    "tts/openai-stt/whisper-1",
    "tts/xai-tts/fake",
    "stt/openai-stt/unknown",
    "tts/openai-tts/",
    "stt/cloudflare-stt/@cf/openai/whisper",
    "voice/openai-tts",
    "keys/openai",
  ])
    expect((await call("requests", { ...create, target: bad })).status).toBe(
      400,
    )
  expect((await call("requests", { ...create, token })).status).toBe(400)
  expect(
    (await call("requests", { ...create, operation: "provider.store" })).status,
  ).toBe(400)
  const first = await call("requests", create)
  const body = {
    sessionId,
    providerTarget: target,
    modelKind: "tts",
    token,
    accountId,
  }
  const submit = (card: string, data = body) =>
    call("requests/" + card + "/submit", data, true)
  expect(first.data.provider).toMatchObject({
    account: true,
    configured: false,
  })
  expect(
    (await submit(first.data.id, { ...body, accountId: "invalid" })).status,
  ).toBe(400)
  expect((await submit(first.data.id)).data.status).toBe("accepted")
  expect(db.getVoiceConfig(id)).toMatchObject({
    ttsProvider: "cloudflare-tts",
    ttsModel: "@cf/deepgram/aura-2-es",
    ttsApiKey: token,
    ttsAccountId: accountId,
    language: "es-MX",
  })
  const second = await call("requests", create)
  db.setSetting(`plugin-service:${id}:tts`, JSON.stringify({ id: "gone" }))
  expect((await call("providers")).data.voiceModels.tts).toEqual([])
  expect(
    (
      await call(
        "requests/" + second.data.id + "/submit",
        { sessionId, providerTarget: target, modelKind: "tts" },
        true,
      )
    ).data.status,
  ).toBe("refused")
  const stt = "stt/groq-stt/whisper-large-v3"
  const third = await call("requests", { ...create, target: stt })
  saveTeamConfig(db, { mode: "team" })
  expect((await call("providers")).data.voiceModels).toEqual({
    stt: [],
    tts: [],
  })
  expect(
    (
      await call(
        "requests/" + third.data.id + "/submit",
        { sessionId, providerTarget: stt, modelKind: "stt", token },
        true,
      )
    ).data.status,
  ).toBe("refused")
  expect(db.getVoiceConfig(id).sttProvider).toBe("")
})

test("speaker approval binds the active model, exact voice, account and settings", async () => {
  const { db, id, call, state } = fixture()
  const create = { sessionId, operation: "voice.speaker", target: "angus" }
  expect((await call("providers")).data.ttsVoices).toBeNull()
  expect((await call("requests", create)).status).toBe(400)
  const prior = {
    ...db.getVoiceConfig(id),
    ttsProvider: "cloudflare-tts",
    ttsModel: "@cf/deepgram/aura-1",
    ttsApiKey: token,
    ttsAccountId: accountId,
    ttsVoice: "luna",
    language: "en-CA",
  }
  db.setVoiceConfig(id, prior)
  const catalog = (await call("providers")).data.ttsVoices
  expect(catalog.voices).toContain("angus")
  expect(catalog.voices).not.toContain("juno")
  for (const extra of [
    { target: "juno" },
    { target: "--custom" },
    { token },
    { target: "bogus" },
    { source: "key" },
  ])
    expect((await call("requests", { ...create, ...extra })).status).toBe(400)
  const body = {
    sessionId,
    speaker: "angus",
    providerTarget: "cloudflare-tts/@cf/deepgram/aura-1",
  }
  const request = async () => {
    const result = await call("requests", create)
    expect(result.status).toBe(201)
    return (extra = {}, owner = id) =>
      call(
        "requests/" + result.data.id + "/submit",
        { ...body, ...extra },
        true,
        owner,
      )
  }
  const first = await request()
  expect((await first({}, "other")).status).toBe(404)
  for (const extra of [
    { speaker: undefined },
    { speaker: "luna" },
    { providerTarget: "openai-tts/tts-1" },
    { token },
    { accountId },
    { customVoice: "ash" },
  ])
    expect((await first(extra)).status).toBe(400)
  db.setVoiceConfig(id, { ...prior, ttsVoice: "zeus" })
  expect((await first()).data.status).toBe("refused")
  expect(db.getVoiceConfig(id).ttsVoice).toBe("zeus")
  const second = await request()
  db.setVoiceConfig(id, { ...prior, ttsModel: "@cf/deepgram/aura-2-en" })
  expect((await second()).data.status).toBe("refused")
  db.setVoiceConfig(id, prior)
  const third = await request()
  state.authorized = false
  expect((await third()).data.status).toBe("refused")
  state.authorized = true
  const last = await request()
  db.setSetting(`plugin-service:${id}:tts`, JSON.stringify({ id: "gone" }))
  expect((await last()).data.status).toBe("refused")
  expect((await call("providers")).data.ttsVoices).toBeNull()
  expect(db.getVoiceConfig(id)).toEqual(prior)
})

test("a team member changes only their speaker without copying the shared provider or credentials", async () => {
  const { db, id, call } = fixture()
  const prior = {
    ...db.getVoiceConfig(id),
    ttsProvider: "xai-tts",
    ttsApiKey: "private_personal_credential",
    ttsVoice: "eve",
    language: "fr-CA",
  }
  db.setVoiceConfig(id, prior)
  saveTeamConfig(db, {
    mode: "team",
    providers: {
      voice: { ttsProvider: "openai-tts", ttsModel: "tts-1", ttsApiKey: token },
    },
  })
  const choices = (await call("providers")).data
  expect(choices.voiceModels.tts).toEqual([])
  expect(choices.ttsVoices.voices).toContain("echo")
  const card = await call("requests", {
    sessionId,
    operation: "voice.speaker",
    target: "echo",
  })
  expect(card.status).toBe(201)
  const path = "requests/" + card.data.id + "/submit"
  const body = {
    sessionId,
    speaker: "echo",
    providerTarget: "openai-tts/tts-1",
  }
  expect((await call(path, body, true)).data.status).toBe("accepted")
  expect((await call(path, body, true)).status).toBe(409)
  expect(db.getVoiceConfig(id)).toEqual({ ...prior, ttsVoice: "echo" })
  expect(resolveVoiceConfig(db, id).value).toMatchObject({
    ttsProvider: "openai-tts",
    ttsApiKey: token,
    ttsVoice: "echo",
  })
})

test("xAI custom speaker IDs are supplied privately and never echoed in the catalog or receipt", async () => {
  const { db, id, call, notices } = fixture()
  const customVoice = "private-clone_123"
  db.setVoiceConfig(id, {
    ...db.getVoiceConfig(id),
    ttsProvider: "xai-tts",
    ttsApiKey: token,
    ttsVoice: "eve",
  })
  const create = { sessionId, operation: "voice.speaker", target: "--custom" }
  expect(
    (await call("requests", { ...create, target: customVoice })).status,
  ).toBe(400)
  const card = await call("requests", create)
  expect(card.status).toBe(201)
  const path = "requests/" + card.data.id
  const body = { sessionId, providerTarget: "xai-tts", speaker: "--custom" }
  for (const value of [undefined, "", "invalid\nvoice", "a".repeat(257)])
    expect(
      (await call(path + "/submit", { ...body, customVoice: value }, true))
        .status,
    ).toBe(400)
  const result = await call(path + "/submit", { ...body, customVoice }, true)
  expect(result.data.status).toBe("accepted")
  expect(db.getVoiceConfig(id).ttsVoice).toBe(customVoice)
  const list = await call("providers")
  expect(list.data.ttsVoices).toMatchObject({
    allowCustom: true,
    current: null,
  })
  expect(
    JSON.stringify([notices, result, list, await call(path)]),
  ).not.toContain(customVoice)
})

test("speech language lists compatible choices and refuses stale or modified approvals", async () => {
  const { db, id, call, state } = fixture()
  const prior = {
    ...db.getVoiceConfig(id),
    language: "en",
    ttsProvider: "cloudflare-tts",
    ttsModel: "@cf/deepgram/aura-2-en",
    ttsVoice: "luna",
    ttsApiKey: token,
    ttsAccountId: accountId,
  }
  db.setVoiceConfig(id, prior)
  const languages = async () => (await call("providers")).data.speechLanguages
  expect(await languages()).toMatchObject({
    current: "en",
    languages: [
      { code: "auto", label: "Auto (STT only)" },
      { code: "en", label: "English" },
    ],
  })
  const create = { sessionId, operation: "voice.language", target: "auto" }
  for (const extra of [
    { target: "fr" },
    { target: "unknown" },
    { target: "" },
    { target: "auto/other" },
    { token },
    { source: "elsewhere" },
  ])
    expect((await call("requests", { ...create, ...extra })).status).toBe(400)
  const request = async () => {
    const result = await call("requests", create)
    expect(result.status).toBe(201)
    const path = "requests/" + result.data.id + "/"
    return (extra = {}, action = "submit") =>
      call(path + action, { sessionId, speechLanguage: "auto", ...extra }, true)
  }
  const first = await request()
  for (const extra of [
    { speechLanguage: "en" },
    { speechLanguage: undefined },
    { accountId },
    { token },
    { speaker: "zeus" },
  ])
    expect((await first(extra)).status).toBe(400)
  db.setVoiceConfig(id, { ...prior, ttsVoice: "zeus" })
  expect((await first()).data.status).toBe("refused")
  const second = await request()
  state.authorized = false
  expect((await second()).data.status).toBe("refused")
  state.authorized = true
  const third = await request()
  expect((await third({}, "decline")).data.status).toBe("declined")
  expect(db.getVoiceConfig(id).language).toBe("en")
  const fourth = await request()
  expect((await fourth()).data.status).toBe("accepted")
  expect(db.getVoiceConfig(id)).toEqual({
    ...prior,
    ttsVoice: "zeus",
    language: "auto",
  })
})

test("Team speech language uses shared model restrictions and writes only the member preference", async () => {
  const { db, id, call } = fixture()
  const prior = {
    ...db.getVoiceConfig(id),
    language: "auto",
    ttsProvider: "openai-tts",
    ttsVoice: "ash",
    ttsApiKey: "private_personal_credential",
  }
  db.setVoiceConfig(id, prior)
  const create = { sessionId, operation: "voice.language", target: "es" }
  const first = await call("requests", create)
  saveTeamConfig(db, {
    mode: "team",
    providers: {
      voice: {
        ttsProvider: "cloudflare-tts",
        ttsModel: "@cf/deepgram/aura-2-es",
        ttsApiKey: token,
        ttsAccountId: accountId,
      },
    },
  })
  const submit = (card: string) =>
    call(
      "requests/" + card + "/submit",
      { sessionId, speechLanguage: "es" },
      true,
    )
  expect((await submit(first.data.id)).data.status).toBe("refused")
  expect((await call("requests", { ...create, target: "en" })).status).toBe(400)
  const second = await call("requests", create)
  expect((await submit(second.data.id)).data.status).toBe("accepted")
  expect(db.getVoiceConfig(id)).toEqual({ ...prior, language: "es" })
  expect(resolveVoiceConfig(db, id).value).toMatchObject({
    language: "es",
    ttsProvider: "cloudflare-tts",
    ttsApiKey: token,
  })
})

test("transcription is independent of the team playback language and legacy requests still set both", async () => {
  const { db, id, call } = fixture()
  saveTeamConfig(db, {
    mode: "team",
    providers: {
      voice: {
        ttsProvider: "cloudflare-tts",
        ttsModel: "@cf/deepgram/aura-2-en",
        ttsApiKey: token,
        ttsAccountId: accountId,
      },
    },
  })
  const prior = { ...db.getVoiceConfig(id), language: "en", ttsVoice: "luna" }
  db.setVoiceConfig(id, prior)
  const choices = (await call("providers")).data.speechLanguages
  expect(choices.stt.languages).toContainEqual({ code: "fr", label: "French" })
  expect(choices.tts.languages).toEqual([
    { code: "auto", label: "Provider default" },
    { code: "en", label: "English" },
  ])
  const request = (target: string) =>
    call("requests", { sessionId, operation: "voice.language", target })
  for (const target of ["fr", "tts/fr", "stt/unknown", "stt/tts/en", "chat/fr"])
    expect((await request(target)).status).toBe(400)
  const change = async (target: string) => {
    const result = await request(target)
    expect(result.status).toBe(201)
    const submit = (speechLanguage: string) =>
      call(
        "requests/" + result.data.id + "/submit",
        { sessionId, speechLanguage },
        true,
      )
    expect((await submit("tts/fr")).status).toBe(400)
    expect((await submit(target)).data.status).toBe("accepted")
  }
  await change("stt/fr")
  expect(db.getVoiceConfig(id)).toEqual({ ...prior, sttLanguage: "fr" })
  expect(voiceReady(resolveVoiceConfig(db, id).value, "tts")).toBe(true)
  await change("tts/auto")
  expect(db.getVoiceConfig(id)).toEqual({
    ...prior,
    sttLanguage: "fr",
    language: "auto",
  })
  await change("en")
  expect(db.getVoiceConfig(id)).toEqual(prior)
})

test("speech tests recheck owner access and refuse non-audio or oversized playback", async () => {
  const { db, id, providers, state } = fixture()
  db.setVoiceConfig(id, {
    ...db.getVoiceConfig(id),
    ttsProvider: "xai-tts",
    ttsApiKey: token,
  })
  const { revision } = providers.tests.review("tts")!
  const run = () => providers.tests.run("tts", revision, new AbortController().signal)
  const original = globalThis.fetch
  let calls = 0
  try {
    globalThis.fetch = Object.assign(async () => {
      calls++
      if (calls === 1)
        return new Response("<html>error</html>", {
          headers: { "content-type": "audio/mpeg" },
        })
      return new Response("ID3", {
        headers: { "content-length": String(4 * 1024 * 1024 + 1) },
      })
    }, { preconnect: original.preconnect })
    state.authorized = false
    expect(run()).toBeNull()
    expect(calls).toBe(0)
    state.authorized = true
    await expect(run()!).rejects.toThrow("Invalid audio")
    await expect(run()!).rejects.toThrow("Speech audio too large")
    expect(calls).toBe(2)
  } finally {
    globalThis.fetch = original
  }
})
