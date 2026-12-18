import { afterAll, beforeEach, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type User, type VikingProvider } from "@open-bot/db"
import { resolveDesktopProviders } from "./key-vault"

// Bun replaces live module exports when installing a mock. Capture the
// original functions by value so other suites don't recurse on delegation.
const actualDocker = { ...(await import("./docker")) }
const mine = new Set<string>()
const syncedViking: { userId: string; viking: VikingProvider | null }[] = []
const instructionModes = new Map<string, string>()
const brokerConfigCalls: { userId: string; active: boolean }[] = []
const opencodeAuthCalls: {
  userId: string
  entries: Record<string, unknown>
}[] = []
const removedBrokerAuth: string[] = []
let mockAdminCapturedAuth: Record<string, unknown> | null = null
const sleepingCaptures: string[] = []

mock.module("./docker", () => ({
  ...actualDocker,
  desktopPhase: async (userId: string) =>
    mine.has(userId) ? "running" : actualDocker.desktopPhase(userId),
  desktopUsesSharedViking: async () => false,
  desktopSharedProjectMounts: async () => [],
  syncAgentInstructions: async (userId: string, mode: "personal" | "team") => {
    if (!mine.has(userId)) return actualDocker.syncAgentInstructions(userId, mode)
    instructionModes.set(userId, mode)
    return true
  },
  captureOpencodeAuth: async (userId: string, options?: { allowSleeping?: boolean }) => {
    if (!mine.has(userId)) return actualDocker.captureOpencodeAuth(userId, options)
    if (!options?.allowSleeping) return null
    sleepingCaptures.push(userId)
    return mockAdminCapturedAuth
  },
  syncOpenAiBrokerConfig: async (userId: string, active: boolean) => {
    if (!mine.has(userId)) {
      return actualDocker.syncOpenAiBrokerConfig(userId, active)
    }
    brokerConfigCalls.push({ userId, active })
    return true
  },
  removeBrokerOpenAiAuth: async (userId: string, token: string) => {
    if (!mine.has(userId)) {
      return actualDocker.removeBrokerOpenAiAuth(userId, token)
    }
    removedBrokerAuth.push(userId)
    return true
  },
  restoreOpenAiOauthAuth: async (
    userId: string,
    oauth: {
      refresh: string
      access: string
      expires: number
      accountId?: string
    },
    token: string,
  ) =>
    mine.has(userId)
      ? false
      : actualDocker.restoreOpenAiOauthAuth(userId, oauth, token),
  restartOpencode: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? undefined
      : (actualDocker.restartOpencode as (...a: unknown[]) => Promise<void>)(
          userId,
          ...args,
        ),
  syncImageAuth: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? false
      : (actualDocker.syncImageAuth as (...a: unknown[]) => Promise<boolean>)(
          userId,
          ...args,
        ),
  syncVideoAuth: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? false
      : (actualDocker.syncVideoAuth as (...a: unknown[]) => Promise<boolean>)(
          userId,
          ...args,
        ),
  syncModel3dAuth: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? false
      : (actualDocker.syncModel3dAuth as (...a: unknown[]) => Promise<boolean>)(
          userId,
          ...args,
        ),
  syncSystem1: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? false
      : (actualDocker.syncSystem1 as (...a: unknown[]) => Promise<boolean>)(
          userId,
          ...args,
        ),
  syncWatchdogConfig: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? false
      : (
          actualDocker.syncWatchdogConfig as (
            ...a: unknown[]
          ) => Promise<boolean>
        )(userId, ...args),
  syncChatAuth: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? { applied: false }
      : (actualDocker.syncChatAuth as (...a: unknown[]) => Promise<unknown>)(
          userId,
          ...args,
        ),
  syncOpencodeAuth: async (
    userId: string,
    entries: Record<string, unknown>,
  ) => {
    if (!mine.has(userId)) {
      return actualDocker.syncOpencodeAuth(userId, entries)
    }
    opencodeAuthCalls.push({ userId, entries })
    return { changed: Object.keys(entries) }
  },
  syncViking: async (
    userId: string,
    desktop: unknown,
    viking: VikingProvider | null,
    ...rest: unknown[]
  ) => {
    if (!mine.has(userId)) {
      return (actualDocker.syncViking as (...a: unknown[]) => Promise<boolean>)(
        userId,
        desktop,
        viking,
        ...rest,
      )
    }
    syncedViking.push({ userId, viking })
    return true
  },
}))

const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")

const dir = mkdtempSync(join(tmpdir(), "ob-team-viking-server-"))
const db = openDatabase(join(dir, "bot.sqlite"))

function addUser(email: string, role: "admin" | "user"): User {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword("correct horse battery"),
    role,
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(row)
  mine.add(row.id)
  db.ensureDesktop({
    userId: row.id,
    llmToken: `llm-${email}`,
    opencodePassword: "pw",
    vikingKey: `vk-${email}`,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  })
  return row
}

const admin = addUser("admin@test", "admin")
const member = addUser("member@test", "user")

const server = createServer(
  db,
  {} as never,
  "127.0.0.1",
  { emit() {} } as never,
  {
    port: 0,
  },
)
const base = `http://127.0.0.1:${server.port}`

async function login(email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" }),
  })
  expect(res.status).toBe(200)
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}

const adminCookie = await login(admin.email)
const memberCookie = await login(member.email)

beforeEach(() => {
  instructionModes.clear()
  syncedViking.length = 0
  brokerConfigCalls.length = 0
  opencodeAuthCalls.length = 0
  removedBrokerAuth.length = 0
  mockAdminCapturedAuth = null
  sleepingCaptures.length = 0
})

afterAll(() => {
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

test("a mode-only switch refreshes desktop instructions for admins and members", async () => {
  for (const mode of ["team", "personal"] as const) {
    const response = await fetch(`${base}/api/admin/team`, {
      method: "PUT",
      headers: { cookie: adminCookie, "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    })
    expect(response.status).toBe(200)
    expect(resolveDesktopProviders(db, member.id).mode).toBe(mode)
    expect(instructionModes.get(admin.id)).toBe(mode)
    expect(instructionModes.get(member.id)).toBe(mode)
  }
})

test("personal PUT keeps same-provider secrets and leaves switched keys vault-backed", async () => {
  const put = async (route: string, body: object) => {
    const res = await fetch(`${base}/api/${route}`, {
      method: "PUT",
      headers: { cookie: memberCookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`${route}: ${await res.text()}`)
    return res.json()
  }
  db.setUserKey(member.id, "openai", {
    apiKey: "vault-openai-key-for-testing-only",
    accountId: "",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    baseUrl: "",
  })
  await put("video", { provider: "xai", apiKey: "saved-video-key" })
  await put("video", { provider: "xai" })
  expect(db.getRawVideoProvider(member.id)?.apiKey).toBe("saved-video-key")
  expect(await put("video", { provider: "openai" })).toMatchObject({
    keySource: "vault",
  })
  expect(db.getRawVideoProvider(member.id)?.apiKey).toBe("")
  await put("watchdog/config", { provider: "openai", model: "gpt-4o-mini" })
  expect(db.getWatchdogConfig(member.id).apiKey).toBe("")
})

test("personal PUT /api/viking accepts vault key and syncs running viking", async () => {
  db.setUserKey(admin.id, "cloudflare", {
    apiKey: "cf-live-key",
    accountId: "cf-acct-1",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    baseUrl: "",
  })
  const put = await fetch(`${base}/api/viking`, {
    method: "PUT",
    headers: {
      cookie: adminCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      baseURL: "https://stale.example/v1",
      apiKey: "",
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "",
      embedModel: "@cf/qwen/qwen3-embedding-0.6b",
      embedDimension: 1024,
      vlmSource: "custom",
      vlmProvider: "",
      vlmModel: "@cf/thinkingmachines/inkling-2-small",
    }),
  })
  expect(put.status).toBe(200)
  const body = (await put.json()) as {
    ok: boolean
    applied: boolean
    keySource: string | null
  }
  expect(body).toEqual({ ok: true, applied: true, keySource: "vault" })
  expect(syncedViking).toHaveLength(1)
  expect(syncedViking[0]?.userId).toBe(admin.id)
  expect(syncedViking[0]?.viking?.apiKey).toBe("cf-live-key")
  expect(syncedViking[0]?.viking?.embedAccountId).toBe("cf-acct-1")
  expect(syncedViking[0]?.viking?.baseURL).toBe("")
})

test("team import shares admin OpenViking config, locks /api/viking, and fans out syncViking on key rotation", async () => {
  db.setVikingProvider({
    baseURL: "https://api.cloudflare.com/client/v4/accounts/stale/ai/v1",
    apiKey: "revoked-legacy-key",
    embedProvider: "cloudflare-workers-ai",
    embedAccountId: "stale",
    embedModel: "@cf/qwen/qwen3-embedding-0.6b",
    embedDimension: 1024,
    vlmModel: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    vlmSource: "custom",
    vlmProvider: "",
  })
  db.setUserVikingProvider(admin.id, {
    baseURL: "https://api.cloudflare.com/client/v4/accounts/cf-acct-1/ai/v1",
    apiKey: "cf-live-key",
    embedProvider: "cloudflare-workers-ai",
    embedAccountId: "cf-acct-1",
    embedModel: "@cf/qwen/qwen3-embedding-0.6b",
    embedDimension: 1024,
    vlmModel: "@cf/thinkingmachines/inkling-2-small",
    vlmSource: "custom",
    vlmProvider: "",
  })

  const imported = await fetch(`${base}/api/admin/team/import`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(imported.status).toBe(200)
  expect(sleepingCaptures).toEqual([admin.id])
  const importBody = (await imported.json()) as {
    config: { providers: { viking?: Record<string, unknown> } }
  }
  expect(importBody.config.providers.viking).toEqual({
    embedProvider: "cloudflare-workers-ai",
    embedAccountId: null,
    baseURL: null,
    apiKey: null,
    embedModel: "@cf/qwen/qwen3-embedding-0.6b",
    embedDimension: "1024",
    vlmSource: "custom",
    vlmProvider: null,
    vlmModel: "@cf/thinkingmachines/inkling-2-small",
  })
  expect(syncedViking.map((entry) => entry.userId).sort()).toEqual(
    [admin.id, member.id].sort(),
  )
  for (const entry of syncedViking) {
    expect(entry.viking?.apiKey).toBe("cf-live-key")
    expect(entry.viking?.vlmModel).toBe("@cf/thinkingmachines/inkling-2-small")
  }

  const teamGet = await fetch(`${base}/api/admin/team`, {
    headers: { cookie: adminCookie },
  })
  expect(teamGet.status).toBe(200)
  const teamBody = (await teamGet.json()) as {
    vikingEmbedProviders?: { id: string }[]
    vikingVlmProviders?: string[]
  }
  expect(
    teamBody.vikingEmbedProviders?.some(
      (entry) => entry.id === "cloudflare-workers-ai",
    ),
  ).toBe(true)
  expect(teamBody.vikingVlmProviders).toContain("openai")

  const memberViking = await fetch(`${base}/api/viking`, {
    headers: { cookie: memberCookie },
  })
  expect(memberViking.status).toBe(200)
  const memberVikingBody = (await memberViking.json()) as Record<
    string,
    unknown
  >
  expect(memberVikingBody.embedProvider).toBe("cloudflare-workers-ai")
  expect(memberVikingBody.embedAccountId).toBe("cf-acct-1")
  expect(memberVikingBody.vlmModel).toBe("@cf/thinkingmachines/inkling-2-small")
  expect(memberVikingBody.hasKey).toBe(true)
  expect(memberVikingBody.keySource).toBe("vault")

  const memberHealth = await fetch(`${base}/api/viking/health`, {
    headers: { cookie: memberCookie },
  })
  expect(memberHealth.status).toBe(200)
  const healthBody = (await memberHealth.json()) as Record<string, unknown>
  expect(healthBody.embeddingProvider).toBe("cloudflare-workers-ai")
  expect(healthBody.vlmModel).toBe("@cf/thinkingmachines/inkling-2-small")

  for (const cookie of [memberCookie, adminCookie]) {
    const locked = await fetch(`${base}/api/viking`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        embedProvider: "local",
        embedModel: "bge-small-zh-v1.5-f16",
        embedDimension: 512,
        vlmSource: "opencode",
        vlmProvider: "openai",
        vlmModel: "gpt-5",
      }),
    })
    expect(locked.status).toBe(403)
    expect(await locked.json()).toEqual({ error: "team_locked" })
  }

  syncedViking.length = 0
  const rotated = await fetch(`${base}/api/admin/team/keys`, {
    method: "PUT",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({
      slug: "cloudflare",
      apiKey: "cf-rotated-key",
      accountId: "cf-acct-1",
    }),
  })
  expect(rotated.status).toBe(200)
  expect(syncedViking.map((entry) => entry.userId).sort()).toEqual(
    [admin.id, member.id].sort(),
  )
  for (const entry of syncedViking) {
    expect(entry.viking?.apiKey).toBe("cf-rotated-key")
  }
})

test("admin OpenCode sync brokers OpenAI OAuth to every desktop and DELETE disconnects it", async () => {
  mockAdminCapturedAuth = {
    openai: {
      type: "oauth",
      refresh: "rt-admin",
      access: "at-admin",
      expires: Date.now() + 3_600_000,
      accountId: "acct-openai-1",
    },
    "zai-coding-plan": { type: "api", key: "zai-key" },
  }
  const synced = await fetch(`${base}/api/admin/team/opencode-auth/sync`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(synced.status).toBe(200)
  const syncBody = (await synced.json()) as {
    opencodeAuth: { providers: string[] }
    openaiOauth: { connected: boolean; accountId: string | null }
  }
  expect(syncBody.opencodeAuth.providers).toEqual(["zai-coding-plan"])
  expect(syncBody.openaiOauth.connected).toBe(true)
  expect(syncBody.openaiOauth.accountId).toBe("acct-openai-1")
  expect(
    brokerConfigCalls
      .filter((c) => c.active)
      .map((c) => c.userId)
      .sort(),
  ).toEqual([admin.id, member.id].sort())
  const memberPush = opencodeAuthCalls.find((c) => c.userId === member.id)
  expect(memberPush?.entries.openai).toEqual({
    type: "api",
    key: "llm-member@test",
  })
  const adminPush = opencodeAuthCalls.find((c) => c.userId === admin.id)
  expect(adminPush?.entries.openai).toEqual({
    type: "api",
    key: "llm-admin@test",
  })

  brokerConfigCalls.length = 0
  removedBrokerAuth.length = 0
  const disconnected = await fetch(`${base}/api/admin/team/openai-oauth`, {
    method: "DELETE",
    headers: { cookie: adminCookie },
  })
  expect(disconnected.status).toBe(200)
  const discBody = (await disconnected.json()) as {
    openaiOauth: { connected: boolean }
  }
  expect(discBody.openaiOauth.connected).toBe(false)
  expect(
    brokerConfigCalls
      .filter((c) => !c.active)
      .map((c) => c.userId)
      .sort(),
  ).toEqual([admin.id, member.id].sort())
  expect(removedBrokerAuth.sort()).toEqual([admin.id, member.id].sort())
})
