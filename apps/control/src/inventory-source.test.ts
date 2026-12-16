import { afterEach, beforeEach, expect, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import { inventorySource } from "./inventory-source"
import { saveTeamConfig } from "./team"

let db: Db
const key = {
  apiKey: "vault-key",
  accountId: "vault-account",
  gatewayId: "",
  gatewayToken: "",
  gatewaySlug: "",
  baseUrl: "",
}
beforeEach(() => {
  db = openDatabase(":memory:")
  db.createUser({
    id: "u",
    email: "u@localhost",
    passwordHash: "hash",
    role: "admin",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
  db.ensureDesktop({
    userId: "u",
    llmToken: "token",
    opencodePassword: "p",
    vikingKey: "v",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
})
afterEach(() => db.close())

test("vault binding applies only to its key; conflicting saved endpoints fail closed", () => {
  const baseUrl = "https://private.invalid/v1"
  db.setTeamKey("openai", { ...key, baseUrl })
  const read = () => inventorySource(db, "u", "team", "embedding", "openai")
  expect(read()).toMatchObject({ source: "vault", baseUrl })
  saveTeamConfig(db, {
    providers: {
      viking: { embedProvider: "openai", baseURL: "https://api.openai.com/v1" },
    },
  })
  expect(read()).toMatchObject({ source: "none", apiKey: "" })
  saveTeamConfig(db, {
    providers: {
      viking: { apiKey: "own", vlmSource: "opencode", vlmProvider: "openai" },
    },
  })
  expect(read()).toMatchObject({
    source: "saved",
    apiKey: "own",
    baseUrl: "https://api.openai.com/v1",
  })
  expect(inventorySource(db, "u", "team", "vlm", "openai")?.source).toBe("none")
})

test("scope overrides host mode and switching uses only the requested vault", () => {
  db.setImageProvider("u", {
    provider: "openai",
    apiKey: "mine",
    accountId: "",
    model: "m",
  })
  db.setUserKey("u", "openai", key)
  db.setTeamKey("cloudflare", key)
  saveTeamConfig(db, {
    providers: { image: { provider: "openai", apiKey: "shared" } },
  })
  expect(inventorySource(db, "u", "team", "image", "openai")).toMatchObject({
    source: "saved",
    apiKey: "shared",
  })
  expect(inventorySource(db, "u", "team", "image", "xai-gateway")).toEqual({
    hasVaultKey: true,
    source: "vault",
    apiKey: key.apiKey,
    accountId: key.accountId,
    baseUrl: null,
  })
  expect(inventorySource(db, "u", "team", "video", "openai")?.source).toBe(
    "none",
  )
  saveTeamConfig(db, { mode: "team" })
  expect(inventorySource(db, "u", "personal", "image", "openai")?.apiKey).toBe(
    "mine",
  )
  expect(inventorySource(db, "u", "personal", "image", "xai-gateway")).toEqual({
    hasVaultKey: false,
    source: "none",
    apiKey: "",
    accountId: null,
    baseUrl: null,
  })
  expect(inventorySource(db, "u", "personal", "video", "openai")?.apiKey).toBe(
    key.apiKey,
  )
})

test("custom endpoints stay with the saved provider even across shared slugs", () => {
  db.setTeamKey("cloudflare", key)
  saveTeamConfig(db, {
    providers: {
      system1: {
        provider: "cloudflare-jev",
        apiKey: "jev",
        accountId: "old",
        endpoint: "https://jev.invalid",
      },
      watchdog: {
        provider: "custom",
        apiKey: "watch",
        baseUrl: "https://watch.invalid",
      },
      model3d: { provider: "meshy", apiKey: "mesh" },
    },
  })
  expect(
    inventorySource(db, "u", "team", "system1", "cloudflare-jev")?.baseUrl,
  ).toBe("https://jev.invalid")
  expect(
    inventorySource(db, "u", "team", "system1", "cloudflare-clef"),
  ).toMatchObject({
    apiKey: key.apiKey,
    accountId: key.accountId,
    baseUrl: null,
  })
  expect(inventorySource(db, "u", "team", "watchdog", "custom")?.baseUrl).toBe(
    "https://watch.invalid",
  )
  expect(
    inventorySource(db, "u", "team", "watchdog", "workers-ai"),
  ).toMatchObject({ source: "vault", baseUrl: null })
  expect(inventorySource(db, "u", "team", "model3d", "meshy")?.apiKey).toBe(
    "mesh",
  )
})

test("voice sides have separate keys and catalog IDs", () => {
  saveTeamConfig(db, {
    providers: {
      voice: {
        sttProvider: "openai-stt",
        sttApiKey: "speech",
        ttsProvider: "openai-tts",
        ttsApiKey: "read",
      },
    },
  })
  expect(inventorySource(db, "u", "team", "stt", "openai-stt")?.apiKey).toBe(
    "speech",
  )
  expect(inventorySource(db, "u", "team", "tts", "openai-tts")?.apiKey).toBe(
    "read",
  )
  expect(inventorySource(db, "u", "team", "tts", "openai-stt")).toBeNull()
  expect(inventorySource(db, "u", "team", "model3d", "openai")).toBeNull()
  expect(
    inventorySource(db, "u", "team", "invalid" as never, "openai"),
  ).toBeNull()
})

test("Viking custom VLM uses the embed ID, never OpenCode credentials", () => {
  const row = {
    embedProvider: "custom-openai-compatible",
    baseURL: "https://embed.invalid/v1",
    apiKey: "custom",
    vlmSource: "custom",
  } as const
  saveTeamConfig(db, { providers: { viking: row } })
  db.setTeamKey("google", key)
  expect(
    inventorySource(db, "u", "team", "vlm", row.embedProvider),
  ).toMatchObject({ source: "saved", apiKey: row.apiKey, baseUrl: row.baseURL })
  expect(inventorySource(db, "u", "team", "embedding", "gemini")).toMatchObject(
    { source: "vault", apiKey: key.apiKey, baseUrl: null },
  )
  expect(inventorySource(db, "u", "team", "embedding", "google")).toBeNull()
  saveTeamConfig(db, {
    providers: { viking: { vlmSource: "opencode", vlmProvider: "openai" } },
  })
  expect(
    inventorySource(db, "u", "team", "vlm", row.embedProvider)?.source,
  ).toBe("none")
  expect(
    inventorySource(db, "u", "team", "embedding", row.embedProvider)?.apiKey,
  ).toBe(row.apiKey)
  expect(
    inventorySource(db, "u", "personal", "embedding", row.embedProvider)
      ?.source,
  ).toBe("none")
})
