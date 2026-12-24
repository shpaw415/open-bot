import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Db, User } from "@open-bot/db"
import { handleAdminViking } from "./admin-viking"
import {
  BACKUP_CONFIG_KEY,
  BACKUP_NEXT_RUN_KEY,
  BACKUP_STATUS_KEY,
  backupRoot,
  loadBackupConfig,
  SECRET_MASK,
} from "./backup"
import { handleBackupApi, resetBackupApiRateLimitsForTest } from "./backup-api"
import { names } from "./env"
import type { EventHub } from "./events"
import { hashPassword } from "./passwords"
import { ResetApprovals } from "./reset-approvals"

function makeUser(
  id: string,
  email: string,
  role: "admin" | "user",
  password: string,
  disabled = false,
): User {
  return {
    id,
    email,
    role,
    passwordHash: hashPassword(password),
    mustChangePassword: false,
    disabled,
    createdAt: Date.now(),
    language: "en",
  } as unknown as User
}

function makeFakeDb(users: User[]) {
  const settings = new Map<string, string>()
  const byId = new Map(users.map((u) => [u.id, u]))
  return {
    settings,
    db: {
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: string) => {
        settings.set(k, v)
      },
      userById: (id: string) => byId.get(id) ?? null,
      assertLocalBackup() {},
      desktopUserIds: () => users.map((u) => u.id),
    } as unknown as Db,
  }
}

function makeHub() {
  const emitted: { userId: string; event: unknown }[] = []
  return {
    emitted,
    hub: {
      emit(userId: string, event: unknown) {
        emitted.push({ userId, event })
      },
    } as unknown as EventHub,
  }
}

function req(
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const url = new URL(`https://bot.example.com${path}`)
  const init: RequestInit = {
    method,
    headers: {
      origin: "https://bot.example.com",
      "sec-fetch-site": "same-origin",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }
  return { req: new Request(url, init), url }
}

const createdBackupIds: string[] = []

function writeFixtureBackup(id: string, admin: User, alice: User, bob: User) {
  const dir = join(backupRoot(), id)
  mkdirSync(join(dir, "users", names(alice.id).key), { recursive: true })
  mkdirSync(join(dir, "users", names(bob.id).key), { recursive: true })
  writeFileSync(join(dir, "control.sqlite.gz"), "ctrl")
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      version: 2,
      id,
      startedAt: 1_700_000_000_000,
      finishedAt: 1_700_000_010_000,
      trigger: "manual",
      label: "admin-secret-label",
      controlDb: { bytes: 4 },
      sharedPluginDbs: [
        {
          pluginId: "p1",
          ownerHash: "a".repeat(64),
          file: "f",
          bytes: 100,
          sha256: "x",
        },
      ],
      sharedViking: {
        volume: "ob-viking-team",
        file: "shared-viking.tar.gz",
        bytes: 500,
      },
      users: [
        {
          userId: alice.id,
          email: alice.email,
          key: names(alice.id).key,
          pluginDbs: [
            {
              pluginId: "notes",
              file: "plugin-notes.sqlite.gz",
              bytes: 25,
              sha256: "s",
            },
          ],
          volumes: [
            { name: names(alice.id).home, file: "home.tar.gz", bytes: 1000 },
          ],
        },
        {
          userId: bob.id,
          email: bob.email,
          key: names(bob.id).key,
          pluginDbs: [],
          volumes: [
            { name: names(bob.id).home, file: "home.tar.gz", bytes: 9000 },
          ],
        },
      ],
      totalBytes: 10_629,
    }),
  )
  createdBackupIds.push(id)
}

describe("backup-api HTTP routes, auth, CSRF, isolation & rate limits", () => {
  const admin = makeUser(
    "u-admin",
    "admin@example.com",
    "admin",
    "admin-pass-1",
  )
  const alice = makeUser("u-alice", "alice@example.com", "user", "alice-pass-1")
  const bob = makeUser("u-bob", "bob@example.com", "user", "bob-pass-1")
  const disabled = makeUser(
    "u-off",
    "off@example.com",
    "user",
    "off-pass-1",
    true,
  )

  beforeEach(() => {
    resetBackupApiRateLimitsForTest()
  })

  afterAll(() => {
    for (const id of createdBackupIds) {
      rmSync(join(backupRoot(), id), { recursive: true, force: true })
    }
  })

  test("enforces same-origin CSRF on cookie mutations while allowing agent bearer requests", async () => {
    const { db } = makeFakeDb([admin, alice])
    const { hub } = makeHub()
    const approvals = new ResetApprovals()

    // Cross-site Sec-Fetch-Site blocked
    {
      const { req: r, url } = req(
        "/api/backup/config",
        "PUT",
        { enabled: true },
        { "sec-fetch-site": "cross-site" },
      )
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }

    // Same-site sibling subdomain (e.g. plugin pages origin) blocked!
    {
      const { req: r, url } = req(
        "/api/desktop/reset",
        "POST",
        { backup: false },
        {
          origin: "https://pages.example.com",
          "sec-fetch-site": "same-site",
        },
      )
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }

    // Non-JSON form POST blocked
    {
      const url = new URL("https://bot.example.com/api/desktop/reset")
      const r = new Request(url, {
        method: "POST",
        headers: {
          origin: "https://bot.example.com",
          "sec-fetch-site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "backup=false",
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }

    // Missing ALL Origin / Referer / Sec-Fetch-Site headers on cookie mutation -> 403
    {
      const url = new URL("https://bot.example.com/api/desktop/reset")
      const r = new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backup: false }),
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }

    // Disabled user blocked even with valid cookie session
    {
      const { req: r, url } = req("/api/backup", "GET")
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: disabled, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }

    // Agent bearer request works without Origin header
    {
      const url = new URL("https://bot.example.com/api/reset-requests")
      const r = new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reset" }),
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "agent" },
        approvals,
      )
      expect(res?.status).toBe(201)
    }
  })

  test("PUT /api/backup/config preserves masked S3 secret & encryption passphrase and resets nextRunAt", async () => {
    const { db, settings } = makeFakeDb([admin])
    const { hub } = makeHub()
    const approvals = new ResetApprovals()

    // 1. Initial save with real S3 secret + encryption passphrase
    {
      const { req: r, url } = req("/api/backup/config", "PUT", {
        enabled: true,
        schedule: "0 4 * * *",
        keepLocal: 5,
        keepRemote: 20,
        encryptionPassphrase: "my-strong-passphrase",
        bucket: {
          endpoint: "https://r2.example.com",
          region: "auto",
          provider: "Cloudflare",
          accessKeyId: "AKIA1",
          secretAccessKey: "real-s3-secret-key",
          bucket: "my-backups",
          prefix: "prod",
        },
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
      const body = (await res!.json()) as {
        config: {
          encryptionPassphrase: string
          encryptionEnabled: boolean
          bucket: { secretAccessKey: string }
        }
        nextRunAt: number | null
      }
      expect(body.config.bucket.secretAccessKey).toBe(SECRET_MASK)
      expect(body.config.encryptionPassphrase).toBe(SECRET_MASK)
      expect(body.config.encryptionEnabled).toBe(true)
      expect(body.nextRunAt).toBeGreaterThan(Date.now())
    }

    const oldNext = settings.get(BACKUP_NEXT_RUN_KEY)

    // 2. Second save changing schedule & keepLocal while sending masked secrets back
    {
      const { req: r, url } = req("/api/backup/config", "PUT", {
        enabled: true,
        schedule: "*/5 * * * *",
        keepLocal: 7,
        keepRemote: 30,
        encryptionPassphrase: SECRET_MASK,
        bucket: {
          endpoint: "https://r2.example.com",
          region: "auto",
          provider: "Cloudflare",
          accessKeyId: "AKIA1",
          secretAccessKey: SECRET_MASK,
          bucket: "my-backups",
          prefix: "prod",
        },
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
    }

    const stored = loadBackupConfig(db)
    expect(stored.bucket?.secretAccessKey).toBe("real-s3-secret-key")
    expect(stored.encryptionPassphrase).toBe("my-strong-passphrase")
    expect(stored.keepLocal).toBe(7)
    expect(settings.get(BACKUP_NEXT_RUN_KEY)).not.toBe(oldNext)

    // 3. Removing bucket & disabling encryption works cleanly
    {
      const { req: r, url } = req("/api/backup/config", "PUT", {
        enabled: false,
        schedule: null,
        keepLocal: 5,
        keepRemote: 20,
        encryptionPassphrase: "",
        bucket: null,
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
    }
    const cleared = loadBackupConfig(db)
    expect(cleared.bucket).toBeNull()
    expect(cleared.encryptionPassphrase).toBeNull()
    expect(settings.get(BACKUP_NEXT_RUN_KEY)).toBe("")
  })

  test("cross-user isolation hides control DB, shared data, global bytes, labels & errors from non-admins", async () => {
    const id = "20261218T010203Z-ab12"
    writeFixtureBackup(id, admin, alice, bob)
    const { db, settings } = makeFakeDb([admin, alice, bob])
    settings.set(
      BACKUP_STATUS_KEY,
      JSON.stringify({ lastRunAt: 1234, lastError: "secret admin bucket err" }),
    )
    const { hub } = makeHub()
    const approvals = new ResetApprovals()

    // Alice lists backups: sees ONLY her own byte total (1025), no controlDb, no admin label, no admin lastError
    {
      const { req: r, url } = req("/api/backup", "GET")
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
      const body = (await res!.json()) as {
        status: { lastError: string | null }
        backups: {
          id: string
          totalBytes: number
          hasControlDb: boolean
          label: string | null
          users: { userId: string }[]
        }[]
      }
      expect(body.status.lastError).toBeNull()
      const found = body.backups.find((b) => b.id === id)!
      expect(found.totalBytes).toBe(1025)
      expect(found.hasControlDb).toBe(false)
      expect(found.label).toBeNull()
      expect(found.users.map((u) => u.userId)).toEqual([alice.id])
    }

    // Alice inspects backup detail: stripped of controlDb, sharedPluginDbs, sharedViking, Bob's entry
    {
      const { req: r, url } = req(`/api/backup/${id}`, "GET")
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
      const body = (await res!.json()) as { manifest: Record<string, unknown> }
      expect(body.manifest.controlDb).toBeNull()
      expect(body.manifest.sharedPluginDbs).toBeUndefined()
      expect(body.manifest.sharedViking).toBeUndefined()
      expect(body.manifest.totalBytes).toBe(1025)
      expect(body.manifest.label).toBeNull()
    }

    // Non-admin cannot delete, read config, or list remote bucket
    for (const [path, method] of [
      ["/api/backup/config", "GET"],
      ["/api/backup/remote", "GET"],
      [`/api/backup/${id}`, "DELETE"],
    ] as const) {
      const { req: r, url } = req(path, method)
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }
  })

  test("control DB restore requires RESTORE confirmation + password and rate-limits failures", async () => {
    const id = "20261218T010204Z-cd34"
    writeFixtureBackup(id, admin, alice, bob)
    const { db } = makeFakeDb([admin, alice, bob])
    const { hub } = makeHub()
    const approvals = new ResetApprovals()

    // Missing confirm -> 400
    {
      const { req: r, url } = req(`/api/backup/${id}/restore`, "POST", {
        controlDb: true,
        userIds: [],
        backup: false,
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(400)
      expect(((await res!.json()) as { error: string }).error).toMatch(
        /RESTORE/,
      )
    }

    // Combining controlDb: true with sharedProjectSlug -> 400 (must run separately)
    {
      const { req: r, url } = req(`/api/backup/${id}/restore`, "POST", {
        controlDb: true,
        userIds: [],
        sharedProjectSlug: "alpha",
        confirm: "RESTORE",
        password: "admin-pass-1",
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(400)
      expect(((await res!.json()) as { error: string }).error).toMatch(
        /separately/i,
      )
    }

    // 5 wrong passwords -> 400, 6th attempt -> 429 rate limited!
    for (let i = 0; i < 5; i += 1) {
      const { req: r, url } = req(`/api/backup/${id}/restore`, "POST", {
        controlDb: true,
        userIds: [],
        backup: false,
        confirm: "RESTORE",
        password: "wrong",
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(400)
    }
    {
      const { req: r, url } = req(`/api/backup/${id}/restore`, "POST", {
        controlDb: true,
        userIds: [],
        backup: false,
        confirm: "RESTORE",
        password: "admin-pass-1",
      })
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(429)
    }
  })

  test("GET /api/reset-requests recovers pending approvals for actor only and blocks agent self-approval", async () => {
    const { db } = makeFakeDb([alice, bob])
    const { hub } = makeHub()
    const approvals = new ResetApprovals()

    // Agent creates reset request for Alice
    const createReq = new Request(
      new URL("https://bot.example.com/api/reset-requests"),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reset" }),
      },
    )
    const created = await handleBackupApi(
      createReq,
      new URL(createReq.url),
      db,
      hub,
      { actor: alice, scope: "agent" },
      approvals,
    )
    expect(created?.status).toBe(201)
    const summary = (await created!.json()) as { id: string }

    // Alice's dashboard reloads and queries GET /api/reset-requests -> sees pending request
    {
      const { req: r, url } = req("/api/reset-requests", "GET")
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
      const list = (await res!.json()) as { requests: { id: string }[] }
      expect(list.requests.map((item) => item.id)).toEqual([summary.id])
    }

    // Bob sees empty list
    {
      const { req: r, url } = req("/api/reset-requests", "GET")
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: bob, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      const list = (await res!.json()) as { requests: { id: string }[] }
      expect(list.requests).toEqual([])
    }

    // Agent cannot approve or deny its own request
    for (const action of ["approve", "deny"]) {
      const r = new Request(
        new URL(
          `https://bot.example.com/api/reset-requests/${summary.id}/${action}`,
        ),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: "alice-pass-1" }),
        },
      )
      const res = await handleBackupApi(
        r,
        new URL(r.url),
        db,
        hub,
        { actor: alice, scope: "agent" },
        approvals,
      )
      expect(res?.status).toBe(403)
    }

    // Alice denies via dashboard
    {
      const { req: r, url } = req(
        `/api/reset-requests/${summary.id}/deny`,
        "POST",
      )
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(200)
    }
  })

  test("cross-request password rate limit on /approve blocks brute force across recreated requests", async () => {
    const { db } = makeFakeDb([alice])
    const { hub } = makeHub()
    const approvals = new ResetApprovals()

    for (let i = 0; i < 5; i += 1) {
      const rec = approvals.create(alice.id, { kind: "reset" })
      const { req: r, url } = req(
        `/api/reset-requests/${rec.id}/approve`,
        "POST",
        { password: "wrong-password" },
      )
      const res = await handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: alice, scope: "user", origin: "https://bot.example.com" },
        approvals,
      )
      expect(res?.status).toBe(400)
    }
    const rec6 = approvals.create(alice.id, { kind: "reset" })
    const { req: r6, url: url6 } = req(
      `/api/reset-requests/${rec6.id}/approve`,
      "POST",
      { password: "alice-pass-1" },
    )
    const res6 = await handleBackupApi(
      r6,
      url6,
      db,
      hub,
      { actor: alice, scope: "user", origin: "https://bot.example.com" },
      approvals,
    )
    expect(res6?.status).toBe(429)
  })

  test("POST /api/admin/team/viking/restore honors HTTPS proxy expectedOrigin and rejects mismatched origin", async () => {
    const { db } = makeFakeDb([admin])
    const { hub } = makeHub()
    const internalUrl = new URL(
      "http://open-bot:8787/api/admin/team/viking/restore",
    )

    // Behind TLS proxy: internal URL is http://open-bot:8787 while browser Origin is https://bot.example.com
    const okReq = new Request(internalUrl, {
      method: "POST",
      headers: {
        origin: "https://bot.example.com",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ backupId: "20261218T000000Z-zzzz" }),
    })
    const okRes = await handleAdminViking(
      okReq,
      internalUrl,
      db,
      admin,
      hub,
      undefined,
      "https://bot.example.com",
    )
    // Passes CSRF and cleanly returns 404 (not 403!) because backup has no shared Viking archive
    expect(okRes?.status).toBe(404)

    // Cross-origin rejected with 403
    const badReq = new Request(internalUrl, {
      method: "POST",
      headers: {
        origin: "https://evil.example.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ backupId: "20261218T000000Z-zzzz" }),
    })
    const badRes = await handleAdminViking(
      badReq,
      internalUrl,
      db,
      admin,
      hub,
      undefined,
      "https://bot.example.com",
    )
    expect(badRes?.status).toBe(403)
  })

  test("rejects unsupported methods on /api/backup/* with 405", async () => {
    const { db } = makeFakeDb([admin])
    const { hub } = makeHub()
    const approvals = new ResetApprovals()
    const { req: r, url } = req("/api/backup/config", "DELETE")
    await expect(
      handleBackupApi(
        r,
        url,
        db,
        hub,
        { actor: admin, scope: "admin", origin: "https://bot.example.com" },
        approvals,
      ),
    ).rejects.toThrow(/method not allowed/i)
  })
})
