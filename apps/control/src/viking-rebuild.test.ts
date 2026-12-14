import { afterAll, beforeEach, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type User } from "@open-bot/db"
import { HttpError } from "./http-error"
import { VIKING_REBUILD_REQUIRED } from "./viking-startup"

const actualDocker = await import("./docker")
const mine = new Set<string>()
let mockDesktopIndex: {
  model: string
  dimension: number
  provider: string
} | null = null
let mockSharedIndex: {
  model: string
  dimension: number
  provider: string
} | null = null
let cleanupCalls: Array<{ volume: string; backupDir: string }> = []
let mockSyncVikingError: Error | null = null
let mockSharedRunning = true

const reindexRequests: Array<{
  url: string
  uri: string
  account: string | null
  role: string | null
}> = []
let mockReindexFailedCount = 0

const stubViking = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/api/v1/admin/accounts" && req.method === "GET") {
      return Response.json({
        status: "ok",
        result: [{ account_id: "company" }, { account_id: "proj_alpha" }],
      })
    }
    if (url.pathname === "/api/v1/content/reindex" && req.method === "POST") {
      const body = (await req.json()) as { uri: string }
      reindexRequests.push({
        url: url.pathname,
        uri: body.uri,
        account: req.headers.get("x-openviking-account"),
        role: req.headers.get("x-openviking-role"),
      })
      if (body.uri === "viking://agent/memories") {
        return Response.json(
          { error: { code: "NOT_FOUND", message: "not found" } },
          { status: 404 },
        )
      }
      return Response.json({
        status: "ok",
        result: {
          status: "completed",
          uri: body.uri,
          scanned_records: 5,
          rebuilt_records: 5 - mockReindexFailedCount,
          failed_records: mockReindexFailedCount,
          warnings: [],
        },
      })
    }
    return new Response("not found", { status: 404 })
  },
})

mock.module("./docker", () => ({
  ...actualDocker,
  sharedVikingRunning: async () => mockSharedRunning,
  readDesktopVikingIndexEmbedding: async (userId: string) =>
    mine.has(userId)
      ? mockDesktopIndex
      : actualDocker.readDesktopVikingIndexEmbedding(userId),
  readSharedVikingIndexEmbedding: async () => mockSharedIndex,
  rotateAndStartDesktopViking: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.rotateAndStartDesktopViking as (
          ...a: unknown[]
        ) => Promise<{
          baseUrl: string
          volume: string
          backupDir: string | null
        }>
      )(userId, ...args)
    }
    mockDesktopIndex = {
      model: "@cf/qwen/qwen3-embedding-0.6b",
      dimension: 1024,
      provider: "openai",
    }
    return {
      baseUrl: `http://127.0.0.1:${stubViking.port}`,
      volume: `ob-viking-${userId}`,
      backupDir: "context.reindex-1",
    }
  },
  rotateAndStartSharedViking: async () => {
    mockSharedIndex = {
      model: "@cf/qwen/qwen3-embedding-0.6b",
      dimension: 1024,
      provider: "openai",
    }
    return {
      baseUrl: `http://127.0.0.1:${stubViking.port}`,
      volume: "ob-viking-team",
      backupDir: "context.reindex-shared",
    }
  },
  cleanupVikingVectorBackup: async (volume: string, backupDir: string) => {
    cleanupCalls.push({ volume, backupDir })
  },
  syncViking: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (actualDocker.syncViking as (...a: unknown[]) => Promise<boolean>)(
        userId,
        ...args,
      )
    }
    if (mockSyncVikingError) throw mockSyncVikingError
    return true
  },
}))

const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")
const { saveTeamConfig } = await import("./team")
const { resetVikingRebuildForTest } = await import("./viking-rebuild")
const { resetSharedVikingRuntimeForTest } = await import("./viking-shared")

const dir = mkdtempSync(join(tmpdir(), "ob-viking-rebuild-"))
const db = openDatabase(join(dir, "bot.sqlite"))
const savedWaitEnv = process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS

function addUser(email: string, role: "admin" | "user"): User {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword("correct horse battery"),
    role,
    disabled: false,
    mustChangePassword: false,
    createdAt: Date.now(),
    marketplaceApiKey: null,
  }
  db.createUser(row)
  mine.add(row.id)
  db.ensureDesktop({
    userId: row.id,
    opencodePassword: "pw",
    vikingKey: `vk-${email}`,
    llmToken: `llm-${email}`,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  })
  return row
}

const admin = addUser("admin@test", "admin")

const server = createServer(
  db,
  {} as never,
  "127.0.0.1",
  { emit() {} } as never,
  { port: 0 },
)
const base = `http://127.0.0.1:${server.port}`

const loginRes = await fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: admin.email,
    password: "correct horse battery",
  }),
})
const adminCookie =
  (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? ""

beforeEach(() => {
  resetVikingRebuildForTest()
  resetSharedVikingRuntimeForTest()
  cleanupCalls = []
  reindexRequests.length = 0
  mockSyncVikingError = null
  mockReindexFailedCount = 0
  mockSharedRunning = true
  mockDesktopIndex = {
    model: "@cf/baai/bge-base-en-v1.5",
    dimension: 768,
    provider: "openai",
  }
  mockSharedIndex = {
    model: "@cf/baai/bge-base-en-v1.5",
    dimension: 768,
    provider: "openai",
  }
  process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS = "2500"
  saveTeamConfig(db, {
    mode: "personal",
    sharedViking: { enabled: false, deployment: "managed" },
  })
  db.setUserVikingProvider(admin.id, {
    baseURL: "",
    apiKey: "cf-user-key",
    embedProvider: "cloudflare-workers-ai",
    embedAccountId: "cf-acct-1",
    embedModel: "@cf/qwen/qwen3-embedding-0.6b",
    embedDimension: 1024,
    vlmSource: "custom",
    vlmProvider: "",
    vlmModel: "@cf/thinkingmachines/inkling-2-small",
  })
})

afterAll(() => {
  if (savedWaitEnv === undefined)
    delete process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS
  else process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS = savedWaitEnv
  resetVikingRebuildForTest()
  resetSharedVikingRuntimeForTest()
  server.stop(true)
  stubViking.stop(true)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test("GET /api/viking reports index mismatch and PUT surfaces rebuildRequired instead of swallowing it", async () => {
  const getRes = await fetch(`${base}/api/viking`, {
    headers: { cookie: adminCookie },
  })
  expect(getRes.status).toBe(200)
  const getBody = (await getRes.json()) as {
    indexEmbedding?: { dimension: number; model: string } | null
    embeddingMismatch?: {
      kind: string
      existing: { dimension: number }
      expected: { dimension: number }
    } | null
  }
  expect(getBody.indexEmbedding?.dimension).toBe(768)
  expect(getBody.embeddingMismatch?.kind).toBe("dimension")
  expect(getBody.embeddingMismatch?.expected.dimension).toBe(1024)

  mockSyncVikingError = new HttpError(
    503,
    "OpenViking (memory) cannot start: dimension 768 vs 1024",
    VIKING_REBUILD_REQUIRED,
  )
  const putRes = await fetch(`${base}/api/viking`, {
    method: "PUT",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "cf-acct-1",
      embedModel: "@cf/qwen/qwen3-embedding-0.6b",
      embedDimension: 1024,
      vlmSource: "custom",
      vlmModel: "@cf/thinkingmachines/inkling-2-small",
    }),
  })
  expect(putRes.status).toBe(200)
  const putBody = (await putRes.json()) as {
    applied: boolean
    rebuildRequired?: boolean
    warning?: string
  }
  expect(putBody.applied).toBe(false)
  expect(putBody.rebuildRequired).toBe(true)
  expect(putBody.warning).toContain("768 vs 1024")
})

test("POST /api/viking/rebuild rotates index, reindexes viking:// and agent skills, and cleans up backup", async () => {
  const res = await fetch(`${base}/api/viking/rebuild`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    ok: boolean
    rebuilding: boolean
    status: {
      phase: string
      scanned: number
      rebuilt: number
      failed: number
      backupKept: boolean
    }
    embeddingMismatch: unknown
  }
  expect(body.ok).toBe(true)
  expect(body.rebuilding).toBe(false)
  expect(body.status.phase).toBe("done")
  expect(body.status.scanned).toBe(10)
  expect(body.status.rebuilt).toBe(10)
  expect(body.status.failed).toBe(0)
  expect(body.status.backupKept).toBe(false)
  expect(body.embeddingMismatch).toBeNull()
  expect(reindexRequests.map((r) => r.uri)).toEqual([
    "viking://",
    "viking://agent/skills",
    "viking://agent/memories",
  ])
  expect(cleanupCalls).toHaveLength(1)
})

test("POST /api/viking/rebuild keeps vector backup when any record fails to re-embed", async () => {
  mockReindexFailedCount = 2
  const res = await fetch(`${base}/api/viking/rebuild`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    status: { failed: number; backupKept: boolean; warnings: string[] }
  }
  expect(body.status.failed).toBe(4)
  expect(body.status.backupKept).toBe(true)
  expect(body.status.warnings.some((w) => w.includes("backup"))).toBe(true)
  expect(cleanupCalls).toHaveLength(0)
})

test("POST /api/admin/team/viking/rebuild reindexes company and every project account; /api/viking/rebuild rejects when shared", async () => {
  db.setTeamKey("cloudflare", {
    apiKey: "cf-team-key",
    accountId: "cf-acct-1",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    baseUrl: "",
  })
  saveTeamConfig(db, {
    mode: "team",
    sharedViking: { enabled: true, deployment: "managed" },
    providers: {
      viking: {
        embedProvider: "cloudflare-workers-ai",
        embedAccountId: "cf-acct-1",
        embedModel: "@cf/qwen/qwen3-embedding-0.6b",
        embedDimension: "1024",
        vlmSource: "custom",
        vlmModel: "@cf/thinkingmachines/inkling-2-small",
      },
    },
  })

  const personalBlocked = await fetch(`${base}/api/viking/rebuild`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(personalBlocked.status).toBe(409)

  const statusBefore = await fetch(`${base}/api/admin/team/viking/status`, {
    headers: { cookie: adminCookie },
  })
  const beforeBody = (await statusBefore.json()) as {
    embeddingMismatch?: { kind: string } | null
  }
  expect(beforeBody.embeddingMismatch?.kind).toBe("dimension")

  const res = await fetch(`${base}/api/admin/team/viking/rebuild`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    ok: boolean
    rebuilding: boolean
    rebuild: {
      phase: string
      accountsTotal: number
      accountsDone: number
      rebuilt: number
      failed: number
    }
    status: { embeddingMismatch: unknown }
  }
  expect(body.ok).toBe(true)
  expect(body.rebuilding).toBe(false)
  expect(body.rebuild.phase).toBe("done")
  expect(body.rebuild.accountsTotal).toBe(2)
  expect(body.rebuild.accountsDone).toBe(2)
  expect(body.rebuild.rebuilt).toBe(20)
  expect(body.rebuild.failed).toBe(0)
  expect(body.status.embeddingMismatch).toBeNull()
  expect(new Set(reindexRequests.map((r) => r.account))).toEqual(
    new Set(["company", "proj_alpha"]),
  )
  expect(reindexRequests.every((r) => r.role === "admin")).toBe(true)
})
