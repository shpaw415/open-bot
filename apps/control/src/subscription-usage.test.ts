import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  parseAntigravityUsage,
  parseClaudeRateLimitPayload,
  parseCodexAppServerRateLimits,
  parseCodexRateLimitHeaders,
  parseWhamUsagePayload,
  readDesktopUsageCache,
  recordDesktopUsageSnapshot,
} from "./cli-bridge/subscription-usage"
import type { EventHub, HubEvent } from "./events"
import { setTeamOpenAiOauth } from "./openai-oauth-broker"
import {
  captureTeamOpenAiRateLimitHeaders,
  evaluateWindowAlerts,
  readSubscriptionUsage,
  readTeamSubscriptionUsage,
  recordPersonalSubscriptionSnapshots,
  refreshTeamOpenAiUsage,
} from "./subscription-usage"

const tempDirs: string[] = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "ob-sub-usage-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("subscription-usage parsers", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0)

  test("parseCodexRateLimitHeaders extracts 5h and weekly windows + planType", () => {
    const headers = new Headers({
      "x-codex-primary-used-percent": "95.5",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-after-seconds": "3600",
      "x-codex-secondary-used-percent": "40",
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-reset-at": String(Math.floor((now + 86_400_000) / 1000)),
      "x-codex-plan-type": "plus",
    })
    const parsed = parseCodexRateLimitHeaders(headers, now)
    expect(parsed).not.toBeNull()
    expect(parsed?.provider).toBe("openai")
    expect(parsed?.planType).toBe("plus")
    expect(parsed?.fiveHour?.usedPercent).toBe(95.5)
    expect(parsed?.fiveHour?.remainingPercent).toBe(4.5)
    expect(parsed?.fiveHour?.resetsAt).toBe(now + 3_600_000)
    expect(parsed?.weekly?.usedPercent).toBe(40)
    expect(parsed?.weekly?.remainingPercent).toBe(60)
    expect(parsed?.weekly?.resetsAt).toBe(now + 86_400_000)
  })

  test("parseWhamUsagePayload maps primary/secondary windows", () => {
    const parsed = parseWhamUsagePayload(
      {
        plan_type: "pro",
        rate_limit: {
          primary_window: {
            used_percent: 25,
            limit_window_seconds: 18000,
            reset_after_seconds: 7200,
          },
          secondary_window: {
            used_percent: 96,
            limit_window_seconds: 604800,
            reset_at: Math.floor((now + 2 * 86_400_000) / 1000),
          },
        },
      },
      now,
    )
    expect(parsed?.planType).toBe("pro")
    expect(parsed?.fiveHour?.remainingPercent).toBe(75)
    expect(parsed?.weekly?.remainingPercent).toBe(4)
  })

  test("parseCodexAppServerRateLimits reads camelCase app-server payload", () => {
    const parsed = parseCodexAppServerRateLimits(
      {
        rateLimits: {
          planType: "team",
          primary: {
            usedPercent: 80,
            windowDurationMins: 300,
            resetsAt: now + 1800_000,
          },
          secondary: {
            usedPercent: 10,
            windowDurationMins: 10080,
            resetsAt: now + 5 * 86_400_000,
          },
        },
      },
      now,
      "passive",
    )
    expect(parsed?.provider).toBe("codex")
    expect(parsed?.fiveHour?.remainingPercent).toBe(20)
    expect(parsed?.weekly?.remainingPercent).toBe(90)
  })

  test("parseClaudeRateLimitPayload handles both 0..1 ratio and single-window events", () => {
    const full = parseClaudeRateLimitPayload(
      {
        five_hour: { utilization: 0.96, resets_at: "2026-12-18T17:00:00Z" },
        seven_day: { utilization: 0.35, resets_at: "2026-12-24T00:00:00Z" },
      },
      now,
      "poll",
    )
    expect(full?.provider).toBe("claude-code")
    expect(full?.fiveHour?.usedPercent).toBe(96)
    expect(full?.fiveHour?.remainingPercent).toBe(4)
    expect(full?.weekly?.remainingPercent).toBe(65)

    const single = parseClaudeRateLimitPayload(
      {
        type: "rate_limit_event",
        rate_limit_info: {
          rateLimitType: "seven_day",
          utilization: 0.95,
          resetsAt: Math.floor((now + 86_400_000) / 1000),
          status: "allowed_warning",
        },
      },
      now,
      "passive",
    )
    expect(single?.fiveHour).toBeNull()
    expect(single?.weekly?.remainingPercent).toBe(5)
    expect(single?.weekly?.status).toBe("warning")
  })

  test("parseAntigravityUsage parses both JSON and text outputs", () => {
    const fromJson = parseAntigravityUsage(
      JSON.stringify({
        five_hour: { remaining_percent: 3, resets_at: now + 3600_000 },
        weekly: { used_percent: 50, resets_at: now + 86_400_000 },
      }),
      now,
    )
    expect(fromJson?.fiveHour?.remainingPercent).toBe(3)
    expect(fromJson?.weekly?.remainingPercent).toBe(50)

    const fromText = parseAntigravityUsage(
      "5h limit: 97% used (resets in 2h 10m)\nWeekly limit: 45% remaining (resets in 3d)",
      now,
    )
    expect(fromText?.fiveHour?.remainingPercent).toBe(3)
    expect(fromText?.weekly?.remainingPercent).toBe(45)
  })

  test("recordDesktopUsageSnapshot merges single-window updates without losing the other window", () => {
    const home = makeTempDir()
    const first = parseClaudeRateLimitPayload(
      { five_hour: { used_percentage: 40, resets_at: now + 3600_000 } },
      now,
      "passive",
    )!
    const second = parseClaudeRateLimitPayload(
      { seven_day: { used_percentage: 95, resets_at: now + 86_400_000 } },
      now + 1000,
      "passive",
    )!
    recordDesktopUsageSnapshot(home, first)
    const merged = recordDesktopUsageSnapshot(home, second)
    expect(merged.fiveHour?.remainingPercent).toBe(60)
    expect(merged.weekly?.remainingPercent).toBe(5)
    expect(readDesktopUsageCache(home).items["claude-code"]?.weekly?.remainingPercent).toBe(5)
  })
})

describe("subscription alert latching & persistence", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0)

  test("only known counters are retained and a late poll cannot undo a reset or deletion", async () => {
    const db = openDatabase(join(makeTempDir(), "desktop.sqlite"))
    try {
      db.createUser({
        id: "alice",
        email: "alice@example.org",
        passwordHash: "hash",
        role: "user",
        createdAt: now,
        mustChangePassword: false,
        disabled: false,
      })
      db.ensureDesktop({
        userId: "alice",
        llmToken: "old",
        opencodePassword: "pw",
        vikingKey: "vk",
        selectedProvider: null,
        selectedModel: null,
        thinkingEffort: null,
        lastActiveAt: now,
      })
      const snapshot = parseClaudeRateLimitPayload(
        { five_hour: { utilization: 0.97 } },
        now,
      )
      if (!snapshot?.fiveHour) throw Error("missing fixture window")
      const future = { ...snapshot, observedAt: Number.MAX_SAFE_INTEGER }
      expect(
        recordPersonalSubscriptionSnapshots(
          db,
          "alice",
          [future],
          undefined,
          now,
        ),
      ).toEqual([])
      expect(db.getSetting("sub_usage_state:alice")).toBeNull()
      db.setSetting(
        "sub_usage_state:alice",
        JSON.stringify({ "claude-code": future }),
      )
      const raw = {
        ...snapshot,
        label: "private",
        detail: "private",
        error: "private",
        fiveHour: { ...snapshot.fiveHour, detail: "private" },
      }
      const notices = recordPersonalSubscriptionSnapshots(
        db,
        "alice",
        [raw],
        undefined,
        now,
      )
      expect(notices[0]?.label).toBe("Claude Code")
      expect(notices[0]?.observedAt).toBe(now)
      expect(db.getSetting("sub_usage_state:alice")).not.toContain("private")
      db.setSetting(
        "sub_usage_state:alice",
        JSON.stringify({
          "claude-code": raw,
          other: { ...raw, provider: "other" },
          codex: { ...raw, provider: "codex", scope: "team" },
        }),
      )
      const cached = await readSubscriptionUsage(db, "alice", undefined, {
        now,
        desktopPhaseFn: async () => "sleeping",
      })
      expect(cached.items).toHaveLength(1)
      expect(JSON.stringify(cached)).not.toContain("private")
      for (const reset of [true, false]) {
        recordPersonalSubscriptionSnapshots(db, "alice", [raw], undefined, now)
        expect(db.getSetting("sub_usage_latches:alice")).toBeTruthy()
        const result = await readSubscriptionUsage(db, "alice", undefined, {
          now,
          desktopPhaseFn: async () => "running",
          fetchDesktopFn: async () => {
            if (reset) {
              db.resetDesktopState("alice")
              db.rotateDesktopTokens("alice", {
                llmToken: "new",
                opencodePassword: "pw",
                vikingKey: "vk",
              })
            } else db.deleteUser("alice")
            return [snapshot]
          },
        })
        expect(result.items).toEqual([])
        expect(db.getSetting("sub_usage_state:alice")).toBeNull()
        expect(db.getSetting("sub_usage_latches:alice")).toBeNull()
      }
    } finally {
      db.close()
    }
  })

  test("reports are private to the active session even when it expires during collection", async () => {
    const docker = await import("./docker")
    const { createServer } = await import("./server")
    const { sha256 } = await import("./passwords")
    const db = openDatabase(":memory:")
    const phase = spyOn(docker, "desktopPhase").mockResolvedValue("sleeping")
    const server = createServer(db, {} as never, "127.0.0.1", {} as never, {
      port: 0,
    })
    try {
      db.createUser({
        id: "a",
        email: "a@example.org",
        role: "admin",
        passwordHash: "unused",
        createdAt: 1,
        mustChangePassword: false,
        disabled: false,
      })
      db.createSession({
        id: "s",
        userId: "a",
        tokenHash: sha256("fixture"),
        expiresAt: Date.now() + 60_000,
      })
      const report = (path: string, method = "GET") =>
        server.fetch(
          new Request(new URL(path, server.url), {
            method,
            headers: { cookie: "ob_session=fixture" },
          }),
        )
      for (const result of [
        await report("/api/subscription-usage"),
        await report("/api/subscription-usage/refresh", "POST"),
        await report("/api/admin/usage"),
      ]) {
        expect(result.status).toBe(200)
        expect(result.headers.get("cache-control")).toBe("no-store")
      }
      phase.mockImplementationOnce(async () => {
        db.deleteUserSessions("a")
        return "sleeping"
      })
      const expired = await report("/api/subscription-usage")
      expect(expired.status).toBe(401)
      expect(await expired.json()).toEqual({ error: "unauthorized" })
    } finally {
      phase.mockRestore()
      server.stop(true)
      db.close()
    }
  })

  test("replacement drops old snapshots, latches, cooldowns and late team replies", async () => {
    const db = openDatabase(join(makeTempDir(), "replacement.sqlite"))
    try {
      db.setSetting("team_config", JSON.stringify({ mode: "team" }))
      const grant = {
        refresh: "r",
        access: "a",
        expires: now + 3600_000,
        capturedAt: now,
      }
      setTeamOpenAiOauth(db, grant)
      captureTeamOpenAiRateLimitHeaders(
        db,
        new Headers({ "x-codex-primary-used-percent": "99" }),
        undefined,
        now,
      )
      expect(readTeamSubscriptionUsage(db, now)).toHaveLength(1)
      expect(db.getSetting("sub_usage_latches:team")).toBeTruthy()
      const late = Promise.withResolvers<Response>()
      const started = Promise.withResolvers<void>()
      const poll = (reply: () => Promise<Response>) =>
        refreshTeamOpenAiUsage(db, undefined, {
          now: () => now,
          fetchImpl: reply as unknown as typeof fetch,
        })
      const old = poll(() => {
        started.resolve()
        return late.promise
      })
      await started.promise
      setTeamOpenAiOauth(db, { ...grant, access: "next" })
      expect(readTeamSubscriptionUsage(db, now)).toEqual([])
      expect(db.getSetting("sub_usage_latches:team")).toBe("")
      late.resolve(Response.json({ primary_window: { used_percent: 99 } }))
      expect(await old).toBeNull()
      expect(readTeamSubscriptionUsage(db, now)).toEqual([])
      const current = await poll(async () =>
        Response.json({ primary_window: { used_percent: 20 } }),
      )
      expect(current?.fiveHour?.usedPercent).toBe(20)
      setTeamOpenAiOauth(db, grant)
      expect(
        await poll(async () => Response.json({
          primary_window: { used_percent: 95 },
          extra: "x".repeat(262145),
        })),
      ).toBeNull()
      expect(readTeamSubscriptionUsage(db, now)).toEqual([])
    } finally {
      db.close()
    }
  })

  test("fires once at <= 5% remaining, suppresses repeats in same cycle, resets on new resetsAt or >10% recovery", () => {
    const snap = (rem5h: number, resetsAt: number) => ({
      provider: "claude-code" as const,
      label: "Claude Code",
      scope: "personal" as const,
      fiveHour: {
        usedPercent: 100 - rem5h,
        remainingPercent: rem5h,
        resetsAt,
      },
      weekly: null,
      observedAt: now,
      source: "passive" as const,
    })

    // Above 5% → no alert
    const r0 = evaluateWindowAlerts(snap(6, now + 3600_000), {}, now)
    expect(r0.notices).toHaveLength(0)

    // Crosses to 5% → fires once
    const r1 = evaluateWindowAlerts(snap(5, now + 3600_000), r0.nextLatches, now)
    expect(r1.notices).toHaveLength(1)
    expect(r1.notices[0]?.window).toBe("five_hour")
    expect(r1.notices[0]?.remainingPercent).toBe(5)

    // Still <= 5% in same cycle → suppressed
    const r2 = evaluateWindowAlerts(snap(2, now + 3600_000), r1.nextLatches, now + 60_000)
    expect(r2.notices).toHaveLength(0)

    // New reset window at <= 5% → fires again
    const r3 = evaluateWindowAlerts(
      snap(4, now + 6 * 3600_000),
      r2.nextLatches,
      now + 5 * 3600_000,
    )
    expect(r3.notices).toHaveLength(1)

    // Recovery above 10% clears latch; dipping back to <= 5% fires again
    const r4 = evaluateWindowAlerts(snap(25, now + 6 * 3600_000), r3.nextLatches, now + 5 * 3600_000)
    expect(r4.changed).toBe(true)
    const r5 = evaluateWindowAlerts(snap(5, now + 6 * 3600_000), r4.nextLatches, now + 5 * 3600_000)
    expect(r5.notices).toHaveLength(1)
  })

  test("emits subscription.notice + subscription.usage.changed and never wakes sleeping desktops", async () => {
    const dir = makeTempDir()
    const db = openDatabase(join(dir, "test.sqlite"))
    try {
      db.createUser({
        id: "u1",
        email: "alex@example.com",
        passwordHash: "hash",
        role: "admin",
        createdAt: now,
        mustChangePassword: false,
        disabled: false,
      })

      const events: { userId: string; event: HubEvent }[] = []
      const hub = {
        emit(userId: string, event: HubEvent) {
          events.push({ userId, event })
        },
      } as unknown as EventHub

      const fired = recordPersonalSubscriptionSnapshots(
        db,
        "u1",
        [
          {
            provider: "claude-code",
            label: "Claude Code",
            scope: "personal",
            fiveHour: {
              usedPercent: 96,
              remainingPercent: 4,
              resetsAt: now + 3600_000,
            },
            weekly: {
              usedPercent: 40,
              remainingPercent: 60,
              resetsAt: now + 3 * 86_400_000,
            },
            observedAt: now,
            source: "passive",
          },
        ],
        hub,
        now,
      )
      expect(fired).toHaveLength(1)
      expect(events.some((e) => e.event.type === "subscription.notice")).toBe(true)
      expect(events.some((e) => e.event.type === "subscription.usage.changed")).toBe(true)

      // Sleeping desktop must NOT invoke fetchDesktopFn and marks personal entry stale
      let fetched = false
      const res = await readSubscriptionUsage(db, "u1", hub, {
        now: now + 1000,
        desktopPhaseFn: async () => "sleeping",
        fetchDesktopFn: async () => {
          fetched = true
          return null
        },
      })
      expect(fetched).toBe(false)
      expect(res.items).toHaveLength(1)
      expect(res.items[0]?.stale).toBe(true)
      expect(res.items[0]?.fiveHour?.remainingPercent).toBe(4)
    } finally {
      db.close()
    }
  })

  test("team broker header capture and wham/usage refresh work and respect 429 backoff", async () => {
    const dir = makeTempDir()
    const db = openDatabase(join(dir, "team.sqlite"))
    try {
      db.createUser({
        id: "admin1",
        email: "admin@example.com",
        passwordHash: "hash",
        role: "admin",
        createdAt: now,
        mustChangePassword: false,
        disabled: false,
      })
      db.setSetting("team_config", JSON.stringify({ mode: "team" }))
      setTeamOpenAiOauth(db, {
        refresh: "ref-tok",
        access: "acc-tok",
        expires: now + 3600_000,
        accountId: "acct-1",
      })

      const events: HubEvent[] = []
      const hub = {
        emit(_userId: string, event: HubEvent) {
          events.push(event)
        },
      } as unknown as EventHub

      const headers = new Headers({
        "x-codex-primary-used-percent": "95",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-after-seconds": "1800",
        "x-codex-secondary-used-percent": "50",
        "x-codex-secondary-window-minutes": "10080",
      })
      const captured = captureTeamOpenAiRateLimitHeaders(db, headers, hub, now)
      expect(captured?.fiveHour?.remainingPercent).toBe(5)
      expect(events.some((e) => e.type === "subscription.notice")).toBe(true)

      // 429 triggers backoff so an immediate follow-up refresh makes zero fetches
      let calls = 0
      const r429 = await refreshTeamOpenAiUsage(db, hub, {
        force: true,
        now: () => now + 60_000,
        fetchImpl: (async () => {
          calls++
          return new Response("slow down", { status: 429 })
        }) as unknown as typeof fetch,
      })
      expect(r429).toBeNull()
      expect(calls).toBe(1)

      const rSkipped = await refreshTeamOpenAiUsage(db, hub, {
        force: true,
        now: () => now + 120_000,
        fetchImpl: (async () => {
          calls++
          return new Response("{}", { status: 200 })
        }) as unknown as typeof fetch,
      })
      expect(rSkipped).toBeNull()
      expect(calls).toBe(1)
    } finally {
      db.close()
    }
  })
})
