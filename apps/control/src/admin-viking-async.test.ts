import { afterAll, beforeEach, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type User } from "@open-bot/db"
import { HttpError } from "./http-error"

const actualDocker = await import("./docker")
const mine = new Set<string>()
let mockSharedRunning = false
let syncCalls = 0
let ensureCalls = 0
let stopSharedCalls = 0
let stopDesktopCalls = 0
let nonVikingSyncCalls = 0
let syncHandler: () => Promise<boolean> = async () => {
  mockSharedRunning = true
  return true
}
let ensureHandler: () => Promise<string> = async () => {
  mockSharedRunning = true
  return "http://127.0.0.1:1933"
}
let stopSharedHandler: () => Promise<void> = async () => {
  mockSharedRunning = false
}

mock.module("./docker", () => ({
  ...actualDocker,
  sharedVikingRunning: async () => mockSharedRunning,
  syncSharedViking: async () => {
    syncCalls += 1
    return syncHandler()
  },
  ensureSharedViking: async () => {
    ensureCalls += 1
    return ensureHandler()
  },
  stopSharedViking: async () => {
    stopSharedCalls += 1
    return stopSharedHandler()
  },
  desktopUsesSharedViking: async (userId: string) =>
    mine.has(userId) ? false : actualDocker.desktopUsesSharedViking(userId),
  desktopBusy: async (userId: string, desktop: unknown) =>
    mine.has(userId)
      ? false
      : (
          actualDocker.desktopBusy as (
            u: string,
            d: unknown,
          ) => Promise<boolean>
        )(userId, desktop),
  stopDesktop: async (userId: string) => {
    if (!mine.has(userId)) return actualDocker.stopDesktop(userId)
    stopDesktopCalls += 1
  },
  startDesktop: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? undefined
      : (actualDocker.startDesktop as (...a: unknown[]) => Promise<void>)(
          userId,
          ...args,
        ),
  syncImageAuth: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.syncImageAuth as (...a: unknown[]) => Promise<boolean>
      )(userId, ...args)
    }
    nonVikingSyncCalls += 1
    return false
  },
  syncVideoAuth: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.syncVideoAuth as (...a: unknown[]) => Promise<boolean>
      )(userId, ...args)
    }
    nonVikingSyncCalls += 1
    return false
  },
  syncModel3dAuth: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.syncModel3dAuth as (...a: unknown[]) => Promise<boolean>
      )(userId, ...args)
    }
    nonVikingSyncCalls += 1
    return false
  },
  syncSystem1: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.syncSystem1 as (...a: unknown[]) => Promise<boolean>
      )(userId, ...args)
    }
    nonVikingSyncCalls += 1
    return false
  },
  syncWatchdogConfig: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.syncWatchdogConfig as (...a: unknown[]) => Promise<boolean>
      )(userId, ...args)
    }
    nonVikingSyncCalls += 1
    return false
  },
  syncChatAuth: async (userId: string, ...args: unknown[]) => {
    if (!mine.has(userId)) {
      return (
        actualDocker.syncChatAuth as (...a: unknown[]) => Promise<unknown>
      )(userId, ...args)
    }
    nonVikingSyncCalls += 1
    return { applied: false }
  },
  syncOpencodeAuth: async (
    userId: string,
    entries: Record<string, unknown>,
  ) => {
    if (!mine.has(userId)) return actualDocker.syncOpencodeAuth(userId, entries)
    nonVikingSyncCalls += 1
    return { changed: [] }
  },
  syncOpenAiBrokerConfig: async (userId: string, active: boolean) => {
    if (!mine.has(userId)) {
      return actualDocker.syncOpenAiBrokerConfig(userId, active)
    }
    nonVikingSyncCalls += 1
    return false
  },
  removeBrokerOpenAiAuth: async (userId: string, token: string) => {
    if (!mine.has(userId)) {
      return actualDocker.removeBrokerOpenAiAuth(userId, token)
    }
    nonVikingSyncCalls += 1
    return false
  },
  syncViking: async (userId: string, ...args: unknown[]) =>
    mine.has(userId)
      ? true
      : (actualDocker.syncViking as (...a: unknown[]) => Promise<boolean>)(
          userId,
          ...args,
        ),
}))

const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")
const { saveTeamConfig } = await import("./team")
const { resetSharedVikingRuntimeForTest } = await import("./viking-shared")

const dir = mkdtempSync(join(tmpdir(), "ob-admin-viking-async-"))
const db = openDatabase(join(dir, "bot.sqlite"))
const hubEvents: Array<{ userId: string; event: unknown }> = []
const hub = {
  emit(userId: string, event: unknown) {
    hubEvents.push({ userId, event })
  },
} as never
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
const member = addUser("member@test", "user")

const server = createServer(db, {} as never, "127.0.0.1", hub, {
  port: 0,
  idleTimeout: 1,
})
const base = `http://127.0.0.1:${server.port}`

const loginRes = await fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: admin.email,
    password: "correct horse battery",
  }),
})
expect(loginRes.status).toBe(200)
const adminCookie =
  (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? ""

async function waitUntilIdle(maxMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const res = await fetch(`${base}/api/admin/team/viking/status`, {
      headers: { cookie: adminCookie },
    })
    const body = (await res.json()) as { applying: boolean }
    if (!body.applying) return body
    await Bun.sleep(25)
  }
  throw new Error("timed out waiting for shared viking job to become idle")
}

beforeEach(() => {
  resetSharedVikingRuntimeForTest()
  mockSharedRunning = false
  syncCalls = 0
  ensureCalls = 0
  stopSharedCalls = 0
  stopDesktopCalls = 0
  nonVikingSyncCalls = 0
  syncHandler = async () => {
    mockSharedRunning = true
    return true
  }
  ensureHandler = async () => {
    mockSharedRunning = true
    return "http://127.0.0.1:1933"
  }
  stopSharedHandler = async () => {
    mockSharedRunning = false
  }
  process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS = "60"
  db.setTeamKey("cloudflare", {
    apiKey: "cf-key",
    accountId: "cf-acct-1",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    baseUrl: "",
  })
  saveTeamConfig(db, {
    mode: "team",
    sharedViking: {
      enabled: true,
      deployment: "managed",
    },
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
})

afterAll(() => {
  if (savedWaitEnv === undefined)
    delete process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS
  else process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS = savedWaitEnv
  resetSharedVikingRuntimeForTest()
  server.stop(true)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test("PUT /api/admin/team returns immediately on slow ob-vk-team sync, runs viking-only fan-out, and updates status", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  syncHandler = async () => {
    await gate
    mockSharedRunning = true
    return true
  }

  const started = Date.now()
  const res = await fetch(`${base}/api/admin/team`, {
    method: "PUT",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({
      providers: {
        viking: {
          vlmModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        },
      },
    }),
  })
  const elapsed = Date.now() - started
  expect(res.status).toBe(200)
  expect(elapsed).toBeLessThan(1000)

  const body = (await res.json()) as {
    applying?: boolean
    sharedVikingApplying?: boolean
    sharedVikingStatus?: { applying: boolean; phase: string }
    config: { providers: { viking?: { vlmModel?: string } } }
  }
  expect(body.config.providers.viking?.vlmModel).toBe(
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  )
  expect(body.applying).toBe(true)
  expect(body.sharedVikingApplying).toBe(true)
  expect(body.sharedVikingStatus?.applying).toBe(true)
  expect(body.sharedVikingStatus?.phase).toBe("syncing")
  expect(syncCalls).toBe(1)

  release()
  const finalStatus = (await waitUntilIdle()) as {
    applying: boolean
    phase: string
    running: boolean | null
    lastError: string | null
  }
  expect(finalStatus.applying).toBe(false)
  expect(finalStatus.phase).toBe("idle")
  expect(finalStatus.running).toBe(true)
  expect(finalStatus.lastError).toBeNull()
  expect(syncCalls).toBe(1)
  expect(nonVikingSyncCalls).toBe(0)
  expect(member.id).toBeTruthy()
})

test("POST /api/admin/team/viking/restart returns applying on slow restart and surfaces startup failures", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  ensureHandler = async () => {
    await gate
    throw new HttpError(
      503,
      "embedding dimension mismatch (1024 vs 1536)",
      "viking_embedding_rebuild_required",
    )
  }

  const res = await fetch(`${base}/api/admin/team/viking/restart`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    ok: boolean
    applying?: boolean
    status?: { applying: boolean; phase: string }
  }
  expect(body.ok).toBe(true)
  expect(body.applying).toBe(true)
  expect(body.status?.phase).toBe("restarting")

  release()
  const finalStatus = (await waitUntilIdle()) as {
    applying: boolean
    running: boolean | null
    lastError: string | null
    lastErrorCode: string | null
  }
  expect(finalStatus.applying).toBe(false)
  expect(finalStatus.running).toBe(false)
  expect(finalStatus.lastError).toContain("embedding dimension mismatch")
  expect(finalStatus.lastErrorCode).toBe("viking_embedding_rebuild_required")
  expect(stopSharedCalls).toBe(1)
  expect(ensureCalls).toBe(1)
})

test("POST /api/admin/team/viking/restart validates models before stopping container", async () => {
  mockSharedRunning = true
  saveTeamConfig(db, {
    providers: {
      viking: {
        embedModel: "",
      },
    },
  })
  const res = await fetch(`${base}/api/admin/team/viking/restart`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(res.status).toBe(503)
  const body = (await res.json()) as { code?: string; error?: string }
  expect(body.code).toBe("viking_models_missing")
  expect(stopSharedCalls).toBe(0)
  expect(mockSharedRunning).toBe(true)
})

test("failed managed shared OpenViking sync does not recycle desktops onto the broken container", async () => {
  process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS = "1000"
  syncHandler = async () => {
    throw new HttpError(503, "OpenViking crashed on boot", "viking_crash_loop")
  }

  const res = await fetch(`${base}/api/admin/team`, {
    method: "PUT",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({
      providers: {
        viking: {
          embedDimension: "768",
        },
      },
    }),
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    sharedVikingError?: string
    sharedVikingErrorCode?: string
  }
  expect(body.sharedVikingError).toContain("OpenViking crashed on boot")
  expect(body.sharedVikingErrorCode).toBe("viking_crash_loop")
  expect(stopDesktopCalls).toBe(0)
})

test("admin routes hold the HTTP connection open past Bun's idleTimeout", async () => {
  process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS = "2500"
  ensureHandler = async () => {
    await Bun.sleep(1_350)
    mockSharedRunning = true
    return "http://127.0.0.1:1933"
  }

  const res = await fetch(`${base}/api/admin/team/viking/restart`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    ok: boolean
    running: boolean
    applying?: boolean
  }
  expect(body.ok).toBe(true)
  expect(body.running).toBe(true)
  expect(body.applying).toBe(false)
})
