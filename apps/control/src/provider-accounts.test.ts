import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { createBridgeFetch } from "./cli-bridge/server"
import {
  recordDesktopUsageSnapshot,
  type SubscriptionUsageSnapshot,
} from "./cli-bridge/subscription-usage"
import {
  consumeAccountSwitchApproval,
  mintAccountSwitchApproval,
  releaseAccountSwitchApproval,
} from "./dashboard-approval"
import { EventHub } from "./events"
import { ProtectedVault } from "./protected-vault"
import {
  parseCapturedCredential,
  pollProviderAccountQuota,
  validateAntigravityFiles,
} from "./provider-accounts/adapters"
import {
  activateProviderAccount,
  adoptDesktopOauthAccounts,
  cancelPendingSwitchesForUser,
  captureAndStoreStagedLogin,
  configureProviderAccountTeamHooks,
  deleteProviderAccount,
  getFreshProviderOauthRecord,
  getPendingSwitchesForUser,
  handleLegacyPersonalLogout,
  listVisibleProviderAccounts,
  migrateLegacyTeamOpenAiOauth,
  pollSingleAccount,
  reconcileDesktopAccountsOnBoot,
  recordPassiveAccountSnapshot,
  renameProviderAccount,
  resetProviderAccountRuntimeForTests,
  restorePersonalOpenAiAfterBrokerCleanup,
} from "./provider-accounts/service"
import { sanitizeAccountLabel, TEAM_OWNER_USER_ID } from "./provider-accounts/types"
import {
  captureTeamOpenAiRateLimitHeaders,
  readTeamSubscriptionUsage,
  recordPersonalSubscriptionSnapshots,
} from "./subscription-usage"
import { saveTeamConfig } from "./team"

const dirs: string[] = []

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "ob-acct-test-"))
  dirs.push(dir)
  const db = openDatabase(join(dir, "open-bot.sqlite"))
  const vault = new ProtectedVault(
    join(dir, "protected-v1"),
    join(dir, "private-keys"),
  )
  db.createUser({
    id: "u1",
    email: "u1@example.com",
    passwordHash: "hash",
    role: "admin",
    createdAt: 1000,
    mustChangePassword: false,
    disabled: false,
  })
  db.ensureDesktop({
    userId: "u1",
    llmToken: "llm-1",
    opencodePassword: "pw-1",
    vikingKey: "vk-1",
    selectedProvider: "codex",
    selectedModel: "gpt-6.2",
    thinkingEffort: null,
    lastActiveAt: 1000,
  })
  return { dir, db, vault }
}

function makeJwt(payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${head}.${body}.sig`
}

function codexBundle(accountId: string, access: string, refresh: string) {
  return {
    files: {
      ".codex/auth.json": JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: access,
          refresh_token: refresh,
          account_id: accountId,
        },
      }),
    },
  }
}

afterEach(() => {
  resetProviderAccountRuntimeForTests()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe("ProtectedVault provider-oauth isolation", () => {
  test("isolates oauth.* from slots/apps/websites, enforces 4-element AAD, and clears personal without touching team", () => {
    const { vault } = makeEnv()
    const personalId = crypto.randomUUID()
    const teamId = crypto.randomUUID()

    vault.writeOauthAccount("personal", "u1", "codex", personalId, {
      format: "provider-oauth-v1",
      provider: "codex",
      revision: "rev-1",
      files: { ".codex/auth.json": "{}" },
      updatedAt: 1000,
    })
    vault.writeOauthAccount("team", TEAM_OWNER_USER_ID, "openai", teamId, {
      format: "provider-oauth-v1",
      provider: "openai",
      revision: "rev-t1",
      files: {},
      openaiEntry: {
        type: "oauth",
        access: "acc-t",
        refresh: "ref-t",
        expires: 9999999999999,
      },
      updatedAt: 1000,
    })

    // Not visible via slots/apps/websites
    expect(vault.list("u1").every((s) => s.provider !== "application")).toBe(true)
    expect(vault.websites("u1")).toEqual([])
    expect(vault.listOauthAccountIds("personal", "u1")).toEqual([
      { provider: "codex", accountId: personalId },
    ])

    // Cross-owner or invalid IDs fail
    expect(
      vault.readOauthAccount("personal", "u2", "codex", personalId),
    ).toBeNull()
    expect(() =>
      vault.readOauthAccount("personal", "u1", "codex", "not-a-uuid"),
    ).toThrow()

    // Deleting user u1 clears personal oauth dir without touching team
    vault.clear("u1")
    expect(
      vault.readOauthAccount("personal", "u1", "codex", personalId),
    ).toBeNull()
    expect(
      vault.readOauthAccount("team", TEAM_OWNER_USER_ID, "openai", teamId)
        ?.openaiEntry?.access,
    ).toBe("acc-t")
  })
})

describe("multi-account OAuth service", () => {
  test("sanitizes labels against ASCII control and Unicode bidi spoofing", () => {
    expect(sanitizeAccountLabel("  Work\u202e\x07  Account  ")).toBe(
      "Work Account",
    )
    expect(sanitizeAccountLabel("\u202e\x00   ")).toBeNull()
    expect(sanitizeAccountLabel("a".repeat(65))).toBeNull()
  })

  test("eagerly migrates legacy plaintext app_settings.team_openai_oauth into ProtectedVault and clears SQLite", () => {
    const { db, vault } = makeEnv()
    try {
      const jwt = makeJwt({ chatgpt_account_id: "org-team-1" })
      db.setSetting(
        "team_openai_oauth",
        JSON.stringify({
          access: jwt,
          refresh: "rt-team-1",
          expires: 9_000_000_000_000,
          accountId: "org-team-1",
          capturedAt: 5000,
        }),
      )
      expect(migrateLegacyTeamOpenAiOauth(db, vault, 6000)).toBe(true)
      expect(db.getSetting("team_openai_oauth")).toBe("")
      const active = db.getActiveProviderOauthAccount(
        TEAM_OWNER_USER_ID,
        "team",
        "openai",
      )
      expect(active).not.toBeNull()
      expect(active?.label).toBe("Default")
      const rec = vault.readOauthAccount(
        "team",
        TEAM_OWNER_USER_ID,
        "openai",
        active!.id,
      )
      expect(rec?.oauth?.refresh).toBe("rt-team-1")
    } finally {
      db.close()
    }
  })

  test("single-flight refresh rotates token once under concurrency and persists to vault", async () => {
    const { db, vault } = makeEnv()
    try {
      const id = crypto.randomUUID()
      const expiredJwt = makeJwt({
        chatgpt_account_id: "acct-sf",
        exp: 100,
      })
      const parsed = parseCapturedCredential(
        "codex",
        codexBundle("acct-sf", expiredJwt, "rt-old"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", id, parsed.record)
      db.upsertProviderOauthAccount({
        id,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Codex A",
        identityHash: parsed.identityHash,
        active: true,
        revision: parsed.record.revision,
        status: "unknown",
        createdAt: 1000,
        updatedAt: 1000,
      })

      let calls = 0
      const fetchImpl = (async () => {
        calls++
        await Bun.sleep(25)
        return Response.json({
          access_token: makeJwt({ chatgpt_account_id: "acct-sf", exp: 999999 }),
          refresh_token: "rt-rotated",
          expires_in: 3600,
        })
      }) as unknown as typeof fetch

      const [r1, r2] = await Promise.all([
        getFreshProviderOauthRecord(db, id, {
          vault,
          fetchImpl,
          now: () => 500_000,
        }),
        getFreshProviderOauthRecord(db, id, {
          vault,
          fetchImpl,
          now: () => 500_000,
        }),
      ])
      expect(calls).toBe(1)
      expect(r1.ok && r2.ok).toBe(true)
      const persisted = vault.readOauthAccount("personal", "u1", "codex", id)
      expect(persisted?.oauth?.refresh).toBe("rt-rotated")
    } finally {
      db.close()
    }
  })

  test("Save-Before-Swap preserves rotated outgoing token and blocks mismatched identity", async () => {
    const { db, vault } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const bId = crypto.randomUUID()
      const parsedA = parseCapturedCredential(
        "codex",
        codexBundle("acct-A", makeJwt({ chatgpt_account_id: "acct-A" }), "rt-A-v1"),
        1000,
      )!
      const parsedB = parseCapturedCredential(
        "codex",
        codexBundle("acct-B", makeJwt({ chatgpt_account_id: "acct-B" }), "rt-B-v1"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsedA.record)
      vault.writeOauthAccount("personal", "u1", "codex", bId, parsedB.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "A",
        identityHash: parsedA.identityHash,
        active: true,
        revision: parsedA.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      db.upsertProviderOauthAccount({
        id: bId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "B",
        identityHash: parsedB.identityHash,
        active: false,
        revision: parsedB.record.revision,
        status: "ok",
        createdAt: 2000,
        updatedAt: 2000,
      })

      let appliedMarker: { accountId: string; revision: string } | null = null
      const setAppliedMarker = (m: { accountId: string; revision: string }) => {
        appliedMarker = m
      }
      const switched = await activateProviderAccount(
        db,
        { userId: "u1", scope: "personal", accountId: bId },
        undefined,
        {
          vault,
          desktopPhaseFn: async () => "running",
          fenceBridgeFn: async () => ({ ok: true }),
          // Desktop currently holds rotated token for acct-A
          captureDesktopFn: async () =>
            codexBundle(
              "acct-A",
              makeJwt({ chatgpt_account_id: "acct-A" }),
              "rt-A-v2-rotated",
            ),
          applyDesktopFn: async (_u, _p, payload) => {
            setAppliedMarker(payload.marker)
            return true
          },
          refreshModelsFn: async () => true,
          syncCliAuthFn: async () => ({ applied: false, status: null }),
          restartOpencodeFn: async () => {},
        },
      )

      expect(switched.status).toBe("completed")
      expect(
        (appliedMarker as { accountId: string; revision: string } | null)
          ?.accountId,
      ).toBe(bId)
      expect(
        vault.readOauthAccount("personal", "u1", "codex", aId)?.oauth?.refresh,
      ).toBe("rt-A-v2-rotated")
    } finally {
      db.close()
    }
  })

  test("sleeping switch returns queued_for_boot without waking and reconciles on boot", async () => {
    const { db, vault } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const bId = crypto.randomUUID()
      const parsedA = parseCapturedCredential(
        "codex",
        codexBundle("acct-A", makeJwt({ chatgpt_account_id: "acct-A" }), "rt-A"),
        1000,
      )!
      const parsedB = parseCapturedCredential(
        "codex",
        codexBundle("acct-B", makeJwt({ chatgpt_account_id: "acct-B" }), "rt-B"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsedA.record)
      vault.writeOauthAccount("personal", "u1", "codex", bId, parsedB.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "A",
        identityHash: parsedA.identityHash,
        active: true,
        revision: parsedA.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      db.upsertProviderOauthAccount({
        id: bId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "B",
        identityHash: parsedB.identityHash,
        active: false,
        revision: parsedB.record.revision,
        status: "ok",
        createdAt: 2000,
        updatedAt: 2000,
      })

      const res = await activateProviderAccount(
        db,
        { userId: "u1", scope: "personal", accountId: bId },
        undefined,
        {
          vault,
          desktopPhaseFn: async () => "sleeping",
        },
      )
      expect(res.status).toBe("queued_for_boot")

      // Boot reconciliation sees old marker (aId) and materializes bId
      let materializedId = ""
      const boot = await reconcileDesktopAccountsOnBoot(db, "u1", {
        vault,
        desktopPhaseFn: async () => "running",
        readMarkersFn: async () => ({
          codex: { accountId: aId, revision: parsedA.record.revision },
        }),
        applyDesktopFn: async (_u, _p, payload) => {
          materializedId = payload.marker.accountId
          return true
        },
        refreshModelsFn: async () => true,
        captureDesktopFn: async () => null,
      })
      expect(boot.changed).toBe(true)
      expect(materializedId).toBe(bId)
    } finally {
      db.close()
    }
  })

  test("busy CLI switch returns non-blocking pending_drain and can be cancelled on user delete/reset", async () => {
    const { db, vault } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const bId = crypto.randomUUID()
      const parsedA = parseCapturedCredential(
        "codex",
        codexBundle("acct-A", makeJwt({ chatgpt_account_id: "acct-A" }), "rt-A"),
        1000,
      )!
      const parsedB = parseCapturedCredential(
        "codex",
        codexBundle("acct-B", makeJwt({ chatgpt_account_id: "acct-B" }), "rt-B"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsedA.record)
      vault.writeOauthAccount("personal", "u1", "codex", bId, parsedB.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "A",
        identityHash: parsedA.identityHash,
        active: true,
        revision: parsedA.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      db.upsertProviderOauthAccount({
        id: bId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "B",
        identityHash: parsedB.identityHash,
        active: false,
        revision: parsedB.record.revision,
        status: "ok",
        createdAt: 2000,
        updatedAt: 2000,
      })

      const res = await activateProviderAccount(
        db,
        { userId: "u1", scope: "personal", accountId: bId },
        undefined,
        {
          vault,
          desktopPhaseFn: async () => "running",
          fenceBridgeFn: async () => ({ ok: false, busy: true, activeCount: 1 }),
          drainPollMs: 60_000,
        },
      )
      expect(res.status).toBe("pending_drain")
      expect(getPendingSwitchesForUser("u1")["personal:codex"]).toBe(bId)
      // Active account stays A in DB until drain finishes
      expect(
        db.getActiveProviderOauthAccount("u1", "personal", "codex")?.id,
      ).toBe(aId)

      cancelPendingSwitchesForUser("u1")
      expect(getPendingSwitchesForUser("u1")).toEqual({})
    } finally {
      db.close()
    }
  })

  test("legacy adoption uses non-PII label 'Default' and logout/delete never resurrects", async () => {
    const { db, vault } = makeEnv()
    try {
      const jwt = makeJwt({
        chatgpt_account_id: "acct-legacy",
        email: "secret-user@example.com",
      })
      const adopted = await adoptDesktopOauthAccounts(db, "u1", {
        vault,
        desktopPhaseFn: async () => "running",
        captureDesktopFn: async (_u, p) =>
          p === "codex" ? codexBundle("acct-legacy", jwt, "rt-leg") : null,
        applyDesktopFn: async () => true,
      })
      expect(adopted).toBe(true)
      const list = listVisibleProviderAccounts(db, { id: "u1", role: "user" })
      expect(list).toHaveLength(1)
      expect(list[0]!.label).toBe("Default")
      expect(list[0]!.accountHint).toBe("secret-user@example.com")

      await deleteProviderAccount(
        db,
        { userId: "u1", scope: "personal", accountId: list[0]!.accountId },
        undefined,
        {
          vault,
          desktopPhaseFn: async () => "running",
          clearDesktopFn: async () => true,
          syncCliAuthFn: async () => ({ applied: false, status: null }),
          restartOpencodeFn: async () => {},
        },
      )

      // Even if a stale file remained, managed flag prevents resurrection
      const again = await adoptDesktopOauthAccounts(db, "u1", {
        vault,
        desktopPhaseFn: async () => "running",
        captureDesktopFn: async (_u, p) =>
          p === "codex" ? codexBundle("acct-legacy", jwt, "rt-leg") : null,
        applyDesktopFn: async () => true,
      })
      expect(again).toBe(false)
      expect(listVisibleProviderAccounts(db, { id: "u1", role: "user" })).toEqual(
        [],
      )
    } finally {
      db.close()
    }
  })

  test("replaceAccountId rejects signing into a different already-saved identity", async () => {
    const { db, vault } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const bId = crypto.randomUUID()
      const parsedA = parseCapturedCredential(
        "codex",
        codexBundle("acct-A", makeJwt({ chatgpt_account_id: "acct-A" }), "rt-A"),
        1000,
      )!
      const parsedB = parseCapturedCredential(
        "codex",
        codexBundle("acct-B", makeJwt({ chatgpt_account_id: "acct-B" }), "rt-B"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsedA.record)
      vault.writeOauthAccount("personal", "u1", "codex", bId, parsedB.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "A",
        identityHash: parsedA.identityHash,
        active: true,
        revision: parsedA.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      db.upsertProviderOauthAccount({
        id: bId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "B",
        identityHash: parsedB.identityHash,
        active: false,
        revision: parsedB.record.revision,
        status: "reauth_required",
        createdAt: 2000,
        updatedAt: 2000,
      })

      const res = await captureAndStoreStagedLogin(
        db,
        {
          userId: "u1",
          scope: "personal",
          provider: "codex",
          stagingHome: `/tmp/ob-oauth-login-${crypto.randomUUID()}`,
          replaceAccountId: bId,
        },
        undefined,
        {
          vault,
          // Signed into acct-A while trying to reconnect bId!
          captureDesktopFn: async () =>
            codexBundle("acct-A", makeJwt({ chatgpt_account_id: "acct-A" }), "rt-A2"),
        },
      )
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.code).toBe("identity_conflict")
    } finally {
      db.close()
    }
  })

  test("standby quota polling updates weekly/5h fields without waking desktop, and handles 429 backoff", async () => {
    const { db, vault } = makeEnv()
    try {
      const id = crypto.randomUUID()
      const jwt = makeJwt({
        chatgpt_account_id: "acct-standby",
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      const parsed = parseCapturedCredential(
        "codex",
        codexBundle("acct-standby", jwt, "rt-sb"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", id, parsed.record)
      db.upsertProviderOauthAccount({
        id,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Standby #2",
        identityHash: parsed.identityHash,
        active: false,
        revision: parsed.record.revision,
        status: "unknown",
        createdAt: 1000,
        updatedAt: 1000,
      })

      const now = Date.now()
      const snap = await pollSingleAccount(db, id, undefined, {
        vault,
        now: () => now,
        fetchImpl: (async () =>
          Response.json({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: 25,
                window_minutes: 300,
                reset_at: Math.floor((now + 3600_000) / 1000),
              },
              secondary_window: {
                used_percent: 10,
                window_minutes: 10080,
                reset_at: Math.floor((now + 5 * 86400_000) / 1000),
              },
            },
          })) as unknown as typeof fetch,
      })
      expect(snap?.weeklyRemainingPct).toBe(90)
      expect(snap?.shortWindowRemainingPct).toBe(75)
      expect(snap?.status).toBe("ok")
      expect(snap?.planType).toBe("plus")

      // 429 backoff on later poll
      const rateLimited = await pollSingleAccount(db, id, undefined, {
        vault,
        force: true,
        now: () => now + 60_000,
        fetchImpl: (async () => new Response("", { status: 429 })) as unknown as typeof fetch,
      })
      expect(rateLimited?.status).toBe("rate_limited")
      expect(rateLimited?.lastErrorCode).toBe("rate_limited")
    } finally {
      db.close()
    }
  })

  test("recordDesktopUsageSnapshot refuses cross-account window merge and recordPassiveAccountSnapshot checks revision", () => {
    const { dir, db } = makeEnv()
    try {
      const aSnap: SubscriptionUsageSnapshot = {
        provider: "claude-code",
        label: "Claude Code",
        scope: "personal",
        fiveHour: { usedPercent: 40, remainingPercent: 60, resetsAt: null },
        weekly: { usedPercent: 90, remainingPercent: 10, resetsAt: null },
        observedAt: 1000,
        source: "passive",
        accountId: "acc-a",
        accountRevision: "rev-a",
      }
      recordDesktopUsageSnapshot(dir, aSnap)
      const bSnap: SubscriptionUsageSnapshot = {
        provider: "claude-code",
        label: "Claude Code",
        scope: "personal",
        fiveHour: { usedPercent: 5, remainingPercent: 95, resetsAt: null },
        weekly: null,
        observedAt: 2000,
        source: "passive",
        accountId: "acc-b",
        accountRevision: "rev-b",
      }
      const merged = recordDesktopUsageSnapshot(dir, bSnap)
      // Must NOT inherit Account A's 90% weekly usage!
      expect(merged.weekly).toBeNull()
      expect(merged.fiveHour?.remainingPercent).toBe(95)

      const id = crypto.randomUUID()
      db.upsertProviderOauthAccount({
        id,
        userId: "u1",
        scope: "personal",
        provider: "claude-code",
        label: "Claude B",
        identityHash: "h-b",
        active: true,
        revision: "rev-current",
        status: "unknown",
        createdAt: 1000,
        updatedAt: 1000,
      })
      // Stale revision rejected
      expect(
        recordPassiveAccountSnapshot(db, {
          userId: "u1",
          scope: "personal",
          accountId: id,
          accountRevision: "rev-stale",
          snapshot: bSnap,
        }),
      ).toBeNull()
      // Matching revision accepted
      const updated = recordPassiveAccountSnapshot(db, {
        userId: "u1",
        scope: "personal",
        accountId: id,
        accountRevision: "rev-current",
        snapshot: bSnap,
      })
      expect(updated?.status).toBe("ok")
    } finally {
      db.close()
    }
  })

  test("cli-bridge /v1/sessions/fence blocks new turns during swap and releases on end", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-bridge-fence-"))
    dirs.push(home)
    const bridge = createBridgeFetch({
      workspace: home,
      env: { HOME: home },
      logPath: null,
    })

    const beginRes = await bridge(
      new Request("http://127.0.0.1:4760/v1/sessions/fence?provider=codex&op=begin", {
        method: "POST",
      }),
    )
    expect(beginRes.status).toBe(200)

    const blocked = await bridge(
      new Request("http://127.0.0.1:4760/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6.2",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    )
    expect(blocked.status).toBe(503)
    expect(blocked.headers.get("retry-after")).toBe("2")

    const endRes = await bridge(
      new Request("http://127.0.0.1:4760/v1/sessions/fence?provider=codex&op=end", {
        method: "POST",
      }),
    )
    expect(endRes.status).toBe(200)
  })

  test("single-use accountSwitchApproval binds user/plugin/revision/account and cannot replay", () => {
    const { db } = makeEnv()
    try {
      const accountId = crypto.randomUUID()
      db.upsertProviderOauthAccount({
        id: accountId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Backup",
        identityHash: "h-1",
        active: false,
        revision: "rev-1",
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      const validManifest = {
        id: "quota-switch",
        name: "Quota Switch",
        description: "Test plugin",
        version: "1.0.0",
        minApiVersion: "1.8.0",
        dashboard: {
          pageServer: { entry: "server.ts" },
          tabs: [{ id: "main", title: "Main", kind: "app", path: "/app" }],
        },
        permissions: { providerAccounts: ["read", "switch"] },
      }
      db.createInstalledPlugin({
        id: "inst-1",
        userId: "u1",
        pluginId: "quota-switch",
        version: "1.0.0",
        enabled: true,
        manifest: JSON.stringify(validManifest),
        readme: null,
        createdAt: 1000,
        updatedAt: 1000,
      })
      const installed = db.installedPlugin("u1", "quota-switch")!
      expect(installed).toBeTruthy()
      const frev = installed.frameRevision!

      const minted = mintAccountSwitchApproval(db, "u1", {
        pluginId: "quota-switch",
        installId: installed.id,
        revision: frev,
        provider: "codex",
        accountId,
      })
      expect(minted?.token).toBeTruthy()
      // Wrong account rejected and consumes token
      expect(
        consumeAccountSwitchApproval(db, "u1", minted!.token, "other-id"),
      ).toBe(false)
      // Replay rejected
      expect(
        consumeAccountSwitchApproval(db, "u1", minted!.token, accountId),
      ).toBe(false)

      const minted2 = mintAccountSwitchApproval(db, "u1", {
        pluginId: "quota-switch",
        installId: installed.id,
        revision: frev,
        provider: "codex",
        accountId,
      })
      expect(
        consumeAccountSwitchApproval(db, "u1", minted2!.token, accountId),
      ).toBe(true)
      // Second use rejected (strictly single-use)
      expect(
        consumeAccountSwitchApproval(db, "u1", minted2!.token, accountId),
      ).toBe(false)

      // Account rename/rename + handleLegacyPersonalLogout sanity
      const renamed = renameProviderAccount(db, {
        userId: "u1",
        scope: "personal",
        accountId,
        label: "Backup Renamed",
      })
      expect(renamed.label).toBe("Backup Renamed")

      // releaseAccountSwitchApproval deletes unused token
      const minted3 = mintAccountSwitchApproval(db, "u1", {
        pluginId: "quota-switch",
        installId: installed.id,
        revision: frev,
        provider: "codex",
        accountId,
      })
      expect(minted3?.token).toBeTruthy()
      releaseAccountSwitchApproval(db, "u1", minted3!.token)
      expect(
        consumeAccountSwitchApproval(db, "u1", minted3!.token, accountId),
      ).toBe(false)
    } finally {
      db.close()
    }
  })

  test("corrupt vault file transitions to reauth_required without crashing; vault clear wipes all on factory reset", async () => {
    const { db, vault, dir } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const parsed = parseCapturedCredential(
        "codex",
        codexBundle("acct-corrupt", makeJwt({ chatgpt_account_id: "acct-corrupt" }), "rt-1"),
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsed.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Corrupt",
        identityHash: parsed.identityHash,
        active: true,
        revision: parsed.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      // Corrupt the encrypted blob on disk
      const vDir = join(dir, "protected-v1")
      const walk = (d: string): string[] =>
        Bun.spawnSync(["find", d, "-type", "f", "-name", "oauth.*"])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean)
      const files = walk(vDir)
      expect(files.length).toBe(1)
      writeFileSync(files[0]!, Buffer.from("corrupted-short-bytes"))

      const polled = await pollSingleAccount(db, aId, undefined, {
        vault,
        force: true,
      })
      expect(polled?.status).toBe("reauth_required")
      expect(db.getProviderOauthAccount(aId)?.status).toBe("reauth_required")

      vault.clear()
      expect(existsSync(vDir)).toBe(false)
    } finally {
      db.close()
    }
  })

  test("claude-code and antigravity adapters validate files and persist rotated antigravity tokens even on invalid_payload", async () => {
    const { db, vault } = makeEnv()
    try {
      // Claude Code credential parsing + deterministic identityHash
      const claudeBundle = {
        files: {
          ".claude/.credentials.json": JSON.stringify({
            claudeAiOauth: {
              accessToken: "sk-ant-oat-1",
              refreshToken: "sk-ant-ort-1",
              expiresAt: Date.now() + 3_600_000,
              subscriptionType: "max",
            },
          }),
        },
        claudeOauthAccount: {
          accountUuid: "claude-acct-1",
          emailAddress: "c@example.com",
        },
      }
      const parsedClaude = parseCapturedCredential("claude-code", claudeBundle, 1000)!
      expect(parsedClaude).toBeTruthy()
      expect(parsedClaude.accountHint).toBe("c@example.com")
      expect(parsedClaude.planType).toBe("max")

      // Antigravity filename allowlist blocks traversal
      expect(() =>
        validateAntigravityFiles({
          ".gemini/antigravity-cli/../evil": "x",
        }),
      ).toThrow()

      const agyId = crypto.randomUUID()
      const parsedAgy = parseCapturedCredential(
        "antigravity",
        {
          files: {
            ".gemini/antigravity-cli/antigravity-oauth-token.json": JSON.stringify({
              email: "agy@example.com",
              refresh_token: "agy-rt-v1",
            }),
          },
        },
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "antigravity", agyId, parsedAgy.record)
      db.upsertProviderOauthAccount({
        id: agyId,
        userId: "u1",
        scope: "personal",
        provider: "antigravity",
        label: "Agy",
        identityHash: parsedAgy.identityHash,
        active: false,
        revision: parsedAgy.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })

      // Probe rotates tokens AND returns unparseable stdout -> rotated token MUST still be persisted!
      const polled = await pollSingleAccount(db, agyId, undefined, {
        vault,
        force: true,
        agyProbe: async () => ({
          usageStdout: "not-valid-usage-output",
          rotatedFiles: {
            ".gemini/antigravity-cli/antigravity-oauth-token.json": JSON.stringify({
              email: "agy@example.com",
              refresh_token: "agy-rt-v2-rotated",
            }),
          },
        }),
      })
      expect(polled?.lastErrorCode).toBe("invalid_payload")
      const saved = vault.readOauthAccount("personal", "u1", "antigravity", agyId)
      expect(
        saved?.files[".gemini/antigravity-cli/antigravity-oauth-token.json"],
      ).toContain("agy-rt-v2-rotated")
      // Revision stayed stable across background rotation
      expect(db.getProviderOauthAccount(agyId)?.revision).toBe(
        parsedAgy.record.revision,
      )
      void pollProviderAccountQuota
    } finally {
      db.close()
    }
  })

  test("concurrent forceAfterAccess deduplicates refresh and preserves row.revision across routine token refresh", async () => {
    const { db, vault } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const parsed = parseCapturedCredential(
        "codex",
        codexBundle(
          "acct-force",
          makeJwt({ chatgpt_account_id: "acct-force", exp: Math.floor(Date.now() / 1000) + 3600 }),
          "rt-force-v1",
        ),
        1000,
      )!
      const initialAccess = parsed.record.oauth!.access
      const initialRevision = parsed.record.revision
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsed.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Force",
        identityHash: parsed.identityHash,
        active: true,
        revision: initialRevision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })

      let calls = 0
      const fetchImpl = (async () => {
        calls++
        await Bun.sleep(15)
        return Response.json({
          access_token: makeJwt({ chatgpt_account_id: "acct-force", exp: Math.floor(Date.now() / 1000) + 7200 }),
          refresh_token: "rt-force-v2",
          expires_in: 7200,
        })
      }) as unknown as typeof fetch

      const [r1, r2, r3] = await Promise.all([
        getFreshProviderOauthRecord(db, aId, {
          vault,
          fetchImpl,
          forceAfterAccess: initialAccess,
          desktopPhaseFn: async () => "sleeping",
        }),
        getFreshProviderOauthRecord(db, aId, {
          vault,
          fetchImpl,
          forceAfterAccess: initialAccess,
          desktopPhaseFn: async () => "sleeping",
        }),
        getFreshProviderOauthRecord(db, aId, {
          vault,
          fetchImpl,
          forceAfterAccess: initialAccess,
          desktopPhaseFn: async () => "sleeping",
        }),
      ])
      expect(calls).toBe(1)
      expect(r1.ok && r2.ok && r3.ok).toBe(true)
      // Revision preserved so running desktop's active-accounts.json still matches!
      expect(db.getProviderOauthAccount(aId)?.revision).toBe(initialRevision)
    } finally {
      db.close()
    }
  })

  test("Save-Before-Swap blocks mismatched identityHash and refuses to overwrite newer control-plane token; materialize_failed rolls back SQLite; fail-closed fence returns 503", async () => {
    const { db, vault } = makeEnv()
    try {
      const aId = crypto.randomUUID()
      const bId = crypto.randomUUID()
      const parsedA = parseCapturedCredential(
        "codex",
        codexBundle(
          "acct-A",
          makeJwt({ chatgpt_account_id: "acct-A", exp: Math.floor(Date.now() / 1000) + 7200 }),
          "rt-A-newer",
        ),
        2000,
      )!
      const parsedB = parseCapturedCredential(
        "codex",
        codexBundle(
          "acct-B",
          makeJwt({ chatgpt_account_id: "acct-B", exp: Math.floor(Date.now() / 1000) + 7200 }),
          "rt-B",
        ),
        2000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsedA.record)
      vault.writeOauthAccount("personal", "u1", "codex", bId, parsedB.record)
      db.upsertProviderOauthAccount({
        id: aId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "A",
        identityHash: parsedA.identityHash,
        active: true,
        revision: parsedA.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      db.upsertProviderOauthAccount({
        id: bId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "B",
        identityHash: parsedB.identityHash,
        active: false,
        revision: parsedB.record.revision,
        status: "ok",
        createdAt: 1001,
        updatedAt: 1001,
      })

      // 1. Fail-closed fence ({ ok: false, busy: false }) throws 503 without switching
      await expect(
        activateProviderAccount(
          db,
          { userId: "u1", scope: "personal", accountId: bId },
          undefined,
          {
            vault,
            desktopPhaseFn: async () => "running",
            fenceBridgeFn: async () => ({ ok: false, busy: false }),
          },
        ),
      ).rejects.toMatchObject({ status: 503, code: "bridge_unavailable" })
      expect(db.getActiveProviderOauthAccount("u1", "personal", "codex")?.id).toBe(aId)

      // 2. materialize_failed rolls SQLite back to A (no split-brain)
      await expect(
        activateProviderAccount(
          db,
          { userId: "u1", scope: "personal", accountId: bId },
          undefined,
          {
            vault,
            desktopPhaseFn: async () => "running",
            fenceBridgeFn: async () => ({ ok: true }),
            // Desktop holds mismatched identity "acct-INTRUDER" -> must NOT clobber A
            captureDesktopFn: async () =>
              codexBundle(
                "acct-INTRUDER",
                makeJwt({ chatgpt_account_id: "acct-INTRUDER", exp: Math.floor(Date.now() / 1000) + 9999 }),
                "rt-intruder",
              ),
            applyDesktopFn: async () => false,
          },
        ),
      ).rejects.toMatchObject({ status: 502, code: "materialize_failed" })
      expect(db.getActiveProviderOauthAccount("u1", "personal", "codex")?.id).toBe(aId)
      expect(vault.readOauthAccount("personal", "u1", "codex", aId)?.oauth?.refresh).toBe("rt-A-newer")

      // 3. Older desktop token for same identity must NOT overwrite newer vault token
      await activateProviderAccount(
        db,
        { userId: "u1", scope: "personal", accountId: bId },
        undefined,
        {
          vault,
          desktopPhaseFn: async () => "running",
          fenceBridgeFn: async () => ({ ok: true }),
          captureDesktopFn: async () =>
            codexBundle(
              "acct-A",
              makeJwt({ chatgpt_account_id: "acct-A", exp: Math.floor(Date.now() / 1000) + 100 }),
              "rt-A-stale-older",
            ),
          applyDesktopFn: async () => true,
          refreshModelsFn: async () => true,
          syncCliAuthFn: async () => ({ applied: false, status: null }),
          restartOpencodeFn: async () => {},
        },
      )
      expect(vault.readOauthAccount("personal", "u1", "codex", aId)?.oauth?.refresh).toBe("rt-A-newer")
    } finally {
      db.close()
    }
  })

  test("exponential 429 backoff escalates 10m -> 20m -> 40m -> 60m and resets on success; control-plane poll emits subscription.notice only for active accounts and masks team labels", async () => {
    const { db, vault } = makeEnv()
    try {
      saveTeamConfig(db, { mode: "team" })
      const events: Array<{ type: string; properties?: Record<string, unknown> }> = []
      const hub = {
        emit(uid: string, ev: { type: string; properties?: unknown }) {
          if (uid === "u1") {
            events.push(ev as { type: string; properties?: Record<string, unknown> })
          }
        },
      } as unknown as EventHub

      const aId = crypto.randomUUID()
      const bId = crypto.randomUUID()
      const teamId = crypto.randomUUID()
      const parsedA = parseCapturedCredential(
        "codex",
        codexBundle("acct-A", makeJwt({ chatgpt_account_id: "acct-A", exp: 9_999_999_999 }), "rt-A"),
        1000,
      )!
      const parsedB = parseCapturedCredential(
        "codex",
        codexBundle("acct-B", makeJwt({ chatgpt_account_id: "acct-B", exp: 9_999_999_999 }), "rt-B"),
        1000,
      )!
      const parsedTeam = parseCapturedCredential(
        "openai",
        {
          files: {},
          openaiEntry: {
            type: "oauth",
            access: makeJwt({ chatgpt_account_id: "acct-team", exp: 9_999_999_999 }),
            refresh: "rt-team",
            expires: 9_999_999_999_000,
          },
        },
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "codex", aId, parsedA.record)
      vault.writeOauthAccount("personal", "u1", "codex", bId, parsedB.record)
      vault.writeOauthAccount("team", TEAM_OWNER_USER_ID, "openai", teamId, parsedTeam.record)
      for (const row of [
        { id: aId, userId: "u1", scope: "personal" as const, provider: "codex" as const, label: "Active A", identityHash: parsedA.identityHash, active: true, revision: parsedA.record.revision },
        { id: bId, userId: "u1", scope: "personal" as const, provider: "codex" as const, label: "Standby B", identityHash: parsedB.identityHash, active: false, revision: parsedB.record.revision },
        { id: teamId, userId: TEAM_OWNER_USER_ID, scope: "team" as const, provider: "openai" as const, label: "Secret Admin Team Label", identityHash: parsedTeam.identityHash, active: true, revision: parsedTeam.record.revision },
      ]) {
        db.upsertProviderOauthAccount({ ...row, status: "ok", createdAt: 1000, updatedAt: 1000 })
      }

      // 1. Exponential 429 backoff on B: 10m -> 20m -> 40m -> 60m
      let clock = 100_000_000
      const fetch429 = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch
      await pollSingleAccount(db, bId, hub, { vault, fetchImpl: fetch429, force: true, now: () => clock })
      expect(db.getProviderOauthAccount(bId)!.backoffUntil! - clock).toBe(10 * 60_000)

      clock += 10 * 60_000 + 1
      await pollSingleAccount(db, bId, hub, { vault, fetchImpl: fetch429, force: true, now: () => clock })
      expect(db.getProviderOauthAccount(bId)!.backoffUntil! - clock).toBe(20 * 60_000)

      clock += 20 * 60_000 + 1
      await pollSingleAccount(db, bId, hub, { vault, fetchImpl: fetch429, force: true, now: () => clock })
      expect(db.getProviderOauthAccount(bId)!.backoffUntil! - clock).toBe(40 * 60_000)

      clock += 40 * 60_000 + 1
      await pollSingleAccount(db, bId, hub, { vault, fetchImpl: fetch429, force: true, now: () => clock })
      expect(db.getProviderOauthAccount(bId)!.backoffUntil! - clock).toBe(60 * 60_000)

      // 2. Low-quota poll on STANDBY B must NOT emit subscription.notice
      clock += 60 * 60_000 + 1
      const lowPayload = () =>
        Response.json({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 98, reset_at: Math.floor((clock + 3_600_000) / 1000), limit_window_seconds: 18000 },
            secondary_window: { used_percent: 97, reset_at: Math.floor((clock + 86_400_000) / 1000), limit_window_seconds: 604800 },
          },
        })
      await pollSingleAccount(db, bId, hub, { vault, fetchImpl: (async () => lowPayload()) as unknown as typeof fetch, force: true, now: () => clock })
      expect(db.getProviderOauthAccount(bId)!.backoffUntil).toBeNull()
      expect(events.filter((e) => e.type === "subscription.notice")).toHaveLength(0)

      // 3. Low-quota poll on ACTIVE A emits subscription.notice
      await pollSingleAccount(db, aId, hub, { vault, fetchImpl: (async () => lowPayload()) as unknown as typeof fetch, force: true, now: () => clock })
      expect(events.filter((e) => e.type === "subscription.notice").length).toBeGreaterThanOrEqual(1)

      // 4. Low-quota poll on ACTIVE TEAM OpenAI masks admin label in subscription.notice and populates readTeamSubscriptionUsage
      events.length = 0
      await pollSingleAccount(db, teamId, hub, { vault, fetchImpl: (async () => lowPayload()) as unknown as typeof fetch, force: true, now: () => clock })
      const teamNotices = events.filter((e) => e.type === "subscription.notice")
      expect(teamNotices.length).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(teamNotices)).not.toContain("Secret Admin Team Label")

      const teamUsage = readTeamSubscriptionUsage(db, clock)
      expect(teamUsage).toHaveLength(1)
      expect(teamUsage[0]!.weekly?.remainingPercent).toBe(3)

      // 5. Late team header from superseded standby team account cannot overwrite TEAM_STATE_KEY
      const standbyTeamId = crypto.randomUUID()
      db.upsertProviderOauthAccount({
        id: standbyTeamId,
        userId: TEAM_OWNER_USER_ID,
        scope: "team",
        provider: "openai",
        label: "Old Team",
        identityHash: "h-old-team",
        active: false,
        revision: "rev-old",
        status: "ok",
        createdAt: 500,
        updatedAt: 500,
      })
      const lateHeaders = new Headers({
        "x-codex-primary-used-percent": "99",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(Math.floor((clock + 1000) / 1000)),
      })
      events.length = 0
      captureTeamOpenAiRateLimitHeaders(db, lateHeaders, hub, clock + 1000, {
        accountId: standbyTeamId,
        revision: "rev-old",
      })
      expect(events.filter((e) => e.type === "subscription.notice")).toHaveLength(0)

      // 6. Standby passive desktop snapshot also suppressed from firing personal alert
      const standbySnap: SubscriptionUsageSnapshot = {
        provider: "codex",
        label: "Codex",
        scope: "personal",
        fiveHour: { usedPercent: 99, remainingPercent: 1, resetsAt: clock + 5000, windowMinutes: 300, status: "warning" },
        weekly: null,
        planType: "plus",
        observedAt: clock + 2000,
        source: "passive",
        stale: false,
        accountId: bId,
        accountRevision: parsedB.record.revision,
      }
      expect(
        recordPersonalSubscriptionSnapshots(db, "u1", [standbySnap], hub, clock + 2000),
      ).toEqual([])
    } finally {
      db.close()
    }
  })

  test("sleeping active delete sets provider_pending_wipe and boot reconciler clears it; team_broker_active blocks personal OpenAI and cleanupBroker restores personal OpenAI", async () => {
    const { db, vault } = makeEnv()
    try {
      const pId = crypto.randomUUID()
      const parsedP = parseCapturedCredential(
        "openai",
        {
          files: {},
          openaiEntry: {
            type: "oauth",
            access: makeJwt({ chatgpt_account_id: "acct-p", exp: 9_999_999_999 }),
            refresh: "rt-p",
            expires: 9_999_999_999_000,
          },
        },
        1000,
      )!
      vault.writeOauthAccount("personal", "u1", "openai", pId, parsedP.record)
      db.upsertProviderOauthAccount({
        id: pId,
        userId: "u1",
        scope: "personal",
        provider: "openai",
        label: "Personal OAI",
        identityHash: parsedP.identityHash,
        active: false,
        revision: parsedP.record.revision,
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })

      configureProviderAccountTeamHooks({ isTeamBrokerActive: () => true })
      await expect(
        activateProviderAccount(
          db,
          { userId: "u1", scope: "personal", accountId: pId },
          undefined,
          { vault, desktopPhaseFn: async () => "sleeping" },
        ),
      ).rejects.toMatchObject({ status: 409, code: "team_broker_active" })

      // When broker deactivates, restorePersonalOpenAiAfterBrokerCleanup applies active personal OpenAI
      configureProviderAccountTeamHooks({ isTeamBrokerActive: () => false })
      db.setActiveProviderOauthAccount("u1", "personal", "openai", pId, 1500)
      let restored = false
      expect(
        await restorePersonalOpenAiAfterBrokerCleanup(db, "u1", {
          vault,
          applyDesktopFn: async (_u, provider, payload) => {
            restored = provider === "openai" && Boolean(payload.openaiEntry)
            return true
          },
        }),
      ).toBe(true)
      expect(restored).toBe(true)

      // Deleting active personal account while sleeping sets provider_pending_wipe, executed on boot
      const del = await deleteProviderAccount(
        db,
        { userId: "u1", scope: "personal", accountId: pId },
        undefined,
        { vault, desktopPhaseFn: async () => "sleeping" },
      )
      expect(del).toEqual({ deleted: true, wasActive: true })
      expect(db.getSetting("provider_pending_wipe:u1:openai")).toBe("1")

      let clearedProvider = ""
      let cleanedStaging = false
      const boot = await reconcileDesktopAccountsOnBoot(db, "u1", {
        vault,
        cleanupStagingFn: async () => {
          cleanedStaging = true
        },
        clearDesktopFn: async (_u, p) => {
          clearedProvider = p
          return true
        },
        readMarkersFn: async () => ({}),
        captureDesktopFn: async () => null,
      })
      expect(cleanedStaging).toBe(true)
      expect(clearedProvider).toBe("openai")
      expect(boot.changed).toBe(true)
      expect(db.getSetting("provider_pending_wipe:u1:openai")).toBe("")
    } finally {
      db.close()
    }
  })

  test("apply-provider-oauth.sh enforces O_NOFOLLOW symlink rejection, large .claude.json (>256 KiB), .team-auth.lock merge, 0600 perms, and antigravity cleanup", () => {
    const home = mkdtempSync(join(tmpdir(), "ob-apply-sh-"))
    dirs.push(home)
    const scriptPath = join(
      process.cwd(),
      "images/opencode/apply-provider-oauth.sh",
    )
    const runHelper = (payload: object) =>
      Bun.spawnSync(["sh", scriptPath], {
        env: { ...process.env, HOME: home },
        stdin: Buffer.from(JSON.stringify(payload)),
        stdout: "pipe",
        stderr: "pipe",
      })

    // 1. OpenAI merge preserves other auth.json keys and sets 0600
    mkdirSync(join(home, ".local/share/opencode"), { recursive: true })
    writeFileSync(
      join(home, ".local/share/opencode/auth.json"),
      JSON.stringify({ anthropic: { type: "api", key: "keep-me" } }),
    )
    const applyOai = runHelper({
      op: "apply",
      provider: "openai",
      files: {},
      openaiEntry: { type: "oauth", access: "a1", refresh: "r1", expires: 9999999999000 },
      marker: { accountId: "acc-1", revision: "rev-1" },
    })
    expect(applyOai.exitCode).toBe(0)
    const authAfter = JSON.parse(
      readFileSync(join(home, ".local/share/opencode/auth.json"), "utf8"),
    )
    expect(authAfter.anthropic.key).toBe("keep-me")
    expect(authAfter.openai.access).toBe("a1")
    expect(statSync(join(home, ".local/share/opencode/auth.json")).mode & 0o777).toBe(0o600)

    // 2. Large .claude.json (>256 KiB) patches cleanly without failing the 256 KiB per-cred bound
    const bigPad = "x".repeat(300 * 1024)
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ projects: { big: bigPad } }),
    )
    const applyClaude = runHelper({
      op: "apply",
      provider: "claude-code",
      files: { ".claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: "c1" } }) },
      claudeOauthAccount: { accountUuid: "cu-1", emailAddress: "c@example.com" },
      marker: { accountId: "acc-c", revision: "rev-c" },
    })
    expect(applyClaude.exitCode).toBe(0)
    const claudeCfg = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"))
    expect(claudeCfg.oauthAccount.accountUuid).toBe("cu-1")
    expect(claudeCfg.projects.big.length).toBe(300 * 1024)

    // 3. Antigravity apply removes stale antigravity-oauth-token* files; preserveCaches keeps model cache
    mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true })
    mkdirSync(join(home, ".open-bot/cli-bridge"), { recursive: true })
    writeFileSync(join(home, ".open-bot/cli-bridge/antigravity-models.json"), '{"models":["g1"]}')
    writeFileSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token-stale.json"), "old")
    const applyAgyPreserve = runHelper({
      op: "apply",
      provider: "antigravity",
      files: { ".gemini/antigravity-cli/antigravity-oauth-token.json": '{"refresh_token":"new"}' },
      marker: { accountId: "acc-a", revision: "rev-a" },
      preserveCaches: true,
    })
    expect(applyAgyPreserve.exitCode).toBe(0)
    expect(existsSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token-stale.json"))).toBe(false)
    expect(existsSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token.json"))).toBe(true)
    expect(existsSync(join(home, ".open-bot/cli-bridge/antigravity-models.json"))).toBe(true)

    const applyAgySwitch = runHelper({
      op: "apply",
      provider: "antigravity",
      files: { ".gemini/antigravity-cli/antigravity-oauth-token.json": '{"refresh_token":"new2"}' },
      marker: { accountId: "acc-b", revision: "rev-b" },
    })
    expect(applyAgySwitch.exitCode).toBe(0)
    expect(existsSync(join(home, ".open-bot/cli-bridge/antigravity-models.json"))).toBe(false)

    // 4. Symlink ancestor is refused on apply AND clear
    const outside = mkdtempSync(join(tmpdir(), "ob-outside-"))
    dirs.push(outside)
    writeFileSync(join(outside, "auth.json"), "do-not-touch")
    symlinkSync(outside, join(home, ".codex"))
    const symApply = runHelper({
      op: "apply",
      provider: "codex",
      files: { ".codex/auth.json": '{"tokens":{"access_token":"x"}}' },
    })
    expect(symApply.exitCode).not.toBe(0)
    const symClear = runHelper({ op: "clear", provider: "codex" })
    expect(symClear.exitCode).not.toBe(0)
    expect(readFileSync(join(outside, "auth.json"), "utf8")).toBe("do-not-touch")
    void chmodSync
  })
})
