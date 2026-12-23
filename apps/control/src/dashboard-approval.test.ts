import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { dashboardApproval, checkSpeechApproval } from "./dashboard-approval"
import manifest from "../../../examples/voice-tools/open-bot.plugin.json"
import { validatePluginManifest } from "../../../packages/plugin-kit/src/manifest"

function setup() {
  const db = openDatabase(":memory:")
  const uid = crypto.randomUUID()
  db.createUser({
    id: uid,
    email: "voice@example.org",
    passwordHash: "_",
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  })
  db.ensureDesktop({
    userId: uid,
    llmToken: "token",
    opencodePassword: "pw",
    vikingKey: "key",
    lastActiveAt: Date.now(),
  } as never)
  db.createInstalledPlugin({
    id: crypto.randomUUID(),
    userId: uid,
    pluginId: manifest.id,
    enabled: true,
    version: "1.0.0",
    manifest: JSON.stringify(manifest),
    readme: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const row = db.installedPlugin(uid, manifest.id)!
  db.setVoiceConfig(uid, {
    ...db.getVoiceConfig(uid),
    language: "en",
    sttProvider: "openai-stt",
    sttApiKey: "private-key",
    ttsProvider: "openai-tts",
    ttsApiKey: "test-key",
  })
  const request = {
    op: "review",
    pluginId: manifest.id,
    installId: row.id,
    revision: row.frameRevision,
    action: "chat.dictate",
  }
  function token(action = request.action) {
    const result = dashboardApproval(db, uid, { ...request, action })
    expect(JSON.stringify(result)).not.toContain("private-key")
    if (!result || !("token" in result) || !result.token)
      throw Error("No approval")
    return result.token
  }
  return { db, uid, request, token }
}

test("Voice Tools requires explicit current grants, including on updates and disable", () => {
  expect(validatePluginManifest(manifest).ok).toBe(true)
  const { db, uid, request, token } = setup()
  const id = token()
  for (const patch of [
    { action: "open.projects" },
    { installId: "missing" },
    { revision: "old" },
  ])
    expect(dashboardApproval(db, uid, { ...request, ...patch })).toBeNull()
  expect(checkSpeechApproval(db, uid + "x", id, "stt", "post")).toBe(false)
  expect(checkSpeechApproval(db, uid, id, "tts", "post")).toBe(false)
  expect(checkSpeechApproval(db, uid, token("open.chat"), "stt", "post")).toBe(
    false,
  )
  db.setInstalledPluginEnabled(uid, manifest.id, false)
  db.setInstalledPluginEnabled(uid, manifest.id, true)
  expect(checkSpeechApproval(db, uid, id, "stt", "post")).toBe(false)
})

test("authenticate each leg of one take and refuse credential or provider changes before fallback", () => {
  const { db, uid, token } = setup()
  const id = token()
  expect(checkSpeechApproval(db, uid, id, "stt", "stream")).toBe(true)
  expect(checkSpeechApproval(db, uid, id, "stt", "stream")).toBe(false)
  expect(checkSpeechApproval(db, uid, id, "stt", "post")).toBe(true)
  expect(checkSpeechApproval(db, uid, id, "stt", "post")).toBe(false)
  const next = token()
  expect(checkSpeechApproval(db, uid, next, "stt", "stream")).toBe(true)
  db.setVoiceConfig(uid, { ...db.getVoiceConfig(uid), sttApiKey: "different" })
  expect(checkSpeechApproval(db, uid, next, "stt", "post")).toBe(false)
  const playback = token("chat.readMessage")
  expect(checkSpeechApproval(db, uid, playback, "tts", "post")).toBe(true)
  expect(checkSpeechApproval(db, uid, playback, "tts", "post")).toBe(false)
  const lease = token("chat.autoRead")
  expect(checkSpeechApproval(db, uid, lease, "tts", "post")).toBe(true)
  expect(checkSpeechApproval(db, uid, lease, "tts", "post")).toBe(true)
  db.setVoiceConfig(uid, { ...db.getVoiceConfig(uid), ttsProvider: "xai-tts" })
  expect(checkSpeechApproval(db, uid, lease, "tts", "post")).toBe(false)
  expect(
    dashboardApproval(db, uid, { op: "verify", token: playback }),
  ).toBeNull()
  expect(checkSpeechApproval(db, uid, null, "tts", "post")).toBe(true)
})

test("stream checks stop on release, provider switch or installation revocation", () => {
  const { db, uid, token } = setup()
  for (const reason of ["release", "provider", "disable"]) {
    const id = token()
    expect(checkSpeechApproval(db, uid, id, "stt", "stream")).toBe(true)
    expect(checkSpeechApproval(db, uid, id, "stt", "check")).toBe(true)
    if (reason === "release")
      dashboardApproval(db, uid, { op: "release", token: id })
    if (reason === "provider")
      db.setVoiceConfig(uid, {
        ...db.getVoiceConfig(uid),
        sttProvider: "groq-stt",
      })
    if (reason === "disable")
      db.setInstalledPluginEnabled(uid, manifest.id, false)
    expect(checkSpeechApproval(db, uid, id, "stt", "check")).toBe(false)
    expect(checkSpeechApproval(db, uid, id, "stt", "post")).toBe(false)
  }
})
