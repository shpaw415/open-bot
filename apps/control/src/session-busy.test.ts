import { describe, expect, test } from "bun:test"
import type { Db, SandboxThreadRow, User } from "@open-bot/db"
import { EventHub, type HubEvent, type HubSocket } from "./events"
import { listSandboxThreads } from "./sandbox"
import { serveSessionStatus } from "./server"
import {
  activeTurnStart,
  isBusyStatusType,
  SessionBusyTracker,
} from "./session-busy"
import { TAIL_MESSAGES } from "./stale-wake"

describe("isBusyStatusType", () => {
  test("treats non-empty non-idle types as busy", () => {
    expect(isBusyStatusType("busy")).toBe(true)
    expect(isBusyStatusType("retry")).toBe(true)
    expect(isBusyStatusType("idle")).toBe(false)
    expect(isBusyStatusType("")).toBe(false)
    expect(isBusyStatusType(undefined)).toBe(false)
    expect(isBusyStatusType(null)).toBe(false)
  })
})

describe("activeTurnStart", () => {
  test("returns earliest non-summary assistant message after the last user message", () => {
    const now = 100_000
    const messages = [
      { info: { role: "user", time: { created: 10_000 } } },
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 10_500, completed: 15_000 },
        },
      },
      { info: { role: "user", time: { created: 50_000 } } },
      { info: { role: "assistant", summary: true, time: { created: 50_100 } } },
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 50_200, completed: 60_000 },
        },
      },
      { info: { role: "assistant", time: { created: 61_000 } } },
    ]
    expect(activeTurnStart(messages, now)).toBe(50_200)
  })

  test("keeps active turn when the latest assistant step ended with tool-calls", () => {
    const now = 100_000
    const messages = [
      { info: { role: "user", time: { created: 40_000 } } },
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 40_200, completed: 55_000 },
        },
      },
    ]
    expect(activeTurnStart(messages, now)).toBe(40_200)
  })

  test("returns null when the latest turn already ended terminally or errored", () => {
    const now = 500_000
    const finished = [
      { info: { role: "user", time: { created: 10_000 } } },
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 10_500, completed: 12_000 },
        },
      },
    ]
    const errored = [
      { info: { role: "user", time: { created: 10_000 } } },
      {
        info: {
          role: "assistant",
          error: { name: "UnknownError" },
          time: { created: 10_500 },
        },
      },
    ]
    expect(activeTurnStart(finished, now)).toBeNull()
    expect(activeTurnStart(errored, now)).toBeNull()
  })

  test("falls back to the last user message when no assistant reply exists yet", () => {
    const now = 100_000
    const messages = [
      { info: { role: "user", time: { created: 10_000 } } },
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 10_200, completed: 12_000 },
        },
      },
      { info: { role: "user", time: { created: 92_000 } } },
    ]
    expect(activeTurnStart(messages, now)).toBe(92_000)
  })

  test("handles lead-in assistant messages without a preceding user message", () => {
    const now = 100_000
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 80_000 },
        },
      },
      { info: { role: "assistant", time: { created: 85_000 } } },
    ]
    expect(activeTurnStart(messages, now)).toBe(80_000)
  })

  test("clamps future timestamps to now and ignores empty or malformed inputs", () => {
    expect(
      activeTurnStart(
        [{ info: { role: "user", time: { created: 120_000 } } }],
        100_000,
      ),
    ).toBe(100_000)
    expect(activeTurnStart([], 100_000)).toBeNull()
    expect(activeTurnStart(null, 100_000)).toBeNull()
    expect(activeTurnStart([{ info: { role: "user" } }], 100_000)).toBeNull()
  })
})

describe("SessionBusyTracker", () => {
  test("tracks busy start, preserves across retry, clears on idle/deleted, attaches serverNow, and does not mutate input", () => {
    const tracker = new SessionBusyTracker()
    const rawBusy: HubEvent = {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    }
    const enriched1 = tracker.observeEvent("u1", rawBusy, 10_000)
    expect(
      (
        enriched1.properties as {
          status: { type?: string; since?: number; serverNow?: number }
        }
      ).status,
    ).toEqual({ type: "busy", since: 10_000, serverNow: 10_000 })
    // Raw event stays untouched for upstream observers.
    expect(
      (rawBusy.properties as { status: { since?: number } }).status.since,
    ).toBeUndefined()

    // Transitioning busy -> retry -> busy keeps the original start time.
    const enrichedRetry = tracker.observeEvent(
      "u1",
      {
        type: "session.status",
        properties: {
          sessionID: "s1",
          status: { type: "retry", attempt: 1 },
        },
      },
      25_000,
    )
    expect(
      (
        enrichedRetry.properties as {
          status: {
            type?: string
            since?: number
            serverNow?: number
            attempt?: number
          }
        }
      ).status,
    ).toEqual({
      type: "retry",
      attempt: 1,
      since: 10_000,
      serverNow: 25_000,
    })

    // Per-user isolation.
    expect(tracker.getSince("u2", "s1")).toBeUndefined()

    // Idle clears the timer so a later turn starts fresh.
    tracker.observeEvent(
      "u1",
      {
        type: "session.status",
        properties: { sessionID: "s1", status: { type: "idle" } },
      },
      30_000,
    )
    expect(tracker.getSince("u1", "s1")).toBeUndefined()

    const secondTurn = tracker.observeEvent(
      "u1",
      {
        type: "session.status",
        properties: { sessionID: "s1", status: { type: "busy" } },
      },
      40_000,
    )
    expect(
      (secondTurn.properties as { status: { since?: number } }).status.since,
    ).toBe(40_000)

    // session.idle and session.deleted both clear tracked state.
    tracker.observeEvent(
      "u1",
      { type: "session.idle", properties: { sessionID: "s1" } },
      45_000,
    )
    expect(tracker.getSince("u1", "s1")).toBeUndefined()

    tracker.markBusy("u1", "s2", 50_000)
    tracker.observeEvent(
      "u1",
      { type: "session.deleted", properties: { info: { id: "s2" } } },
      55_000,
    )
    expect(tracker.getSince("u1", "s2")).toBeUndefined()
  })

  test("reconcileStatusMap enriches tracked rows, prunes stale idle ones, and cold-seeds untracked sessions", async () => {
    const tracker = new SessionBusyTracker()
    tracker.markBusy("u1", "tracked", 10_000)
    tracker.markBusy("u1", "stale", 5_000)

    let fetched = 0
    const out = await tracker.reconcileStatusMap(
      "u1",
      {
        tracked: { type: "busy" },
        cold: { type: "busy" },
        done: { type: "idle" },
      },
      {
        snapshotStartedAt: 59_000,
        now: 60_000,
        fetchMessages: async (id) => {
          fetched += 1
          expect(id).toBe("cold")
          return [
            { info: { role: "user", time: { created: 20_000 } } },
            { info: { role: "assistant", time: { created: 20_500 } } },
          ]
        },
      },
    )

    expect(fetched).toBe(1)
    expect(out.tracked).toEqual({
      type: "busy",
      since: 10_000,
      serverNow: 60_000,
    })
    expect(out.cold).toEqual({
      type: "busy",
      since: 20_500,
      serverNow: 60_000,
    })
    expect(out.done).toEqual({ type: "idle" })
    expect(tracker.getSince("u1", "stale")).toBeUndefined()
    expect(tracker.getSince("u1", "cold")).toBe(20_500)
  })

  test("reconcileStatusMap preserves a newer SSE busy event that arrived after snapshotToken", async () => {
    const tracker = new SessionBusyTracker()
    // Older stale entry from before the poll started.
    tracker.markBusy("u1", "stale", 10_000)
    const snapshotSeq = tracker.snapshotToken()
    // Live SSE busy arrived AFTER the poll began.
    tracker.observeEvent(
      "u1",
      {
        type: "session.status",
        properties: { sessionID: "fresh", status: { type: "busy" } },
      },
      55_000,
    )

    const out = await tracker.reconcileStatusMap(
      "u1",
      { fresh: { type: "idle" } },
      { snapshotSeq, now: 56_000 },
    )

    expect(tracker.getSince("u1", "stale")).toBeUndefined()
    expect(tracker.getSince("u1", "fresh")).toBe(55_000)
    expect(out.fresh).toEqual({
      type: "busy",
      since: 55_000,
      serverNow: 56_000,
    })
  })

  test("cold-seeding runs with bounded concurrency (<=8) and seeds all sessions beyond 8", async () => {
    const tracker = new SessionBusyTracker()
    const snapshot: Record<string, { type: string }> = {}
    for (let i = 0; i < 12; i++) snapshot[`s${i}`] = { type: "busy" }

    let active = 0
    let maxActive = 0
    const out = await tracker.reconcileStatusMap("u1", snapshot, {
      now: 100_000,
      fetchMessages: async (id) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Bun.sleep(5)
        active -= 1
        const idx = Number(id.slice(1))
        return [
          { info: { role: "user", time: { created: 10_000 + idx * 1_000 } } },
        ]
      },
    })

    expect(maxActive).toBeLessThanOrEqual(8)
    for (let i = 0; i < 12; i++) {
      expect(out[`s${i}`]?.since).toBe(10_000 + i * 1_000)
      expect(tracker.getSince("u1", `s${i}`)).toBe(10_000 + i * 1_000)
    }
  })

  test("deduplicates concurrent cold-seed calls for the same session", async () => {
    const tracker = new SessionBusyTracker()
    let calls = 0
    const fetchMessages = async () => {
      calls += 1
      await Bun.sleep(10)
      return [{ info: { role: "user", time: { created: 33_000 } } }]
    }

    const [a, b] = await Promise.all([
      tracker.reconcileStatusMap(
        "u1",
        { s1: { type: "busy" } },
        { now: 50_000, fetchMessages },
      ),
      tracker.reconcileStatusMap(
        "u1",
        { s1: { type: "busy" } },
        { now: 50_000, fetchMessages },
      ),
    ])

    expect(calls).toBe(1)
    expect(a.s1?.since).toBe(33_000)
    expect(b.s1?.since).toBe(33_000)
  })

  test("a session going idle while cold-seeding is never resurrected", async () => {
    const tracker = new SessionBusyTracker()
    let release!: (messages: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      release = resolve
    })

    const reconcilePromise = tracker.reconcileStatusMap(
      "u1",
      { s1: { type: "busy" } },
      {
        now: 50_000,
        fetchMessages: () => pending,
      },
    )

    // Session finishes before the message lookup returns.
    await Bun.sleep(5)
    tracker.observeEvent(
      "u1",
      { type: "session.idle", properties: { sessionID: "s1" } },
      51_000,
    )
    release([{ info: { role: "user", time: { created: 10_000 } } }])
    await reconcilePromise

    expect(tracker.getSince("u1", "s1")).toBeUndefined()
  })

  test("trackPolledBusy cold-seeds sandbox threads, preserves newer SSE busy, and clears when stopped", async () => {
    const tracker = new SessionBusyTracker()
    const since = await tracker.trackPolledBusy("u1", "sbx-1", true, {
      now: 80_000,
      fetchMessages: async () => [
        { info: { role: "user", time: { created: 45_000 } } },
      ],
    })
    expect(since).toBe(45_000)
    // Subsequent poll hits the cache without re-fetching.
    let called = false
    const cached = await tracker.trackPolledBusy("u1", "sbx-1", true, {
      now: 90_000,
      fetchMessages: async () => {
        called = true
        return []
      },
    })
    expect(cached).toBe(45_000)
    expect(called).toBe(false)

    // Stale false poll started before an SSE busy event does not wipe live busy.
    const snapshotSeq = tracker.snapshotToken()
    tracker.observeEvent(
      "u1",
      {
        type: "session.status",
        properties: { sessionID: "sbx-1", status: { type: "busy" } },
      },
      90_500,
    )
    const preserved = await tracker.trackPolledBusy("u1", "sbx-1", false, {
      snapshotSeq,
      now: 91_000,
    })
    expect(preserved).toBe(45_000)
    expect(tracker.getSince("u1", "sbx-1")).toBe(45_000)

    // Fresh false poll started after the SSE event clears it.
    const nextSeq = tracker.snapshotToken()
    const stopped = await tracker.trackPolledBusy("u1", "sbx-1", false, {
      snapshotSeq: nextSeq,
      now: 96_000,
    })
    expect(stopped).toBeUndefined()
    expect(tracker.getSince("u1", "sbx-1")).toBeUndefined()
  })

  test("EventHub enriches forwarded session.status events with since and serverNow while observers see raw events", async () => {
    const tracker = new SessionBusyTracker()
    const upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder()
              controller.enqueue(
                enc.encode(
                  'data: {"type":"session.status","properties":{"sessionID":"s9","status":{"type":"busy"}}}\n\n',
                ),
              )
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    try {
      const observed: HubEvent[] = []
      const hub = new EventHub(
        async () => ({ base: upstream.url.origin, auth: "Basic dGVzdDp0ZXN0" }),
        (_userId, event) => observed.push(event),
        undefined,
        tracker,
      )
      const frames: string[] = []
      const socket: HubSocket = { send: (data) => frames.push(data) }
      hub.attach(socket, "user-busy")
      await Bun.sleep(100)

      const delivered = frames
        .map((frame) => JSON.parse(frame) as HubEvent)
        .find((ev) => ev.type === "session.status")
      const deliveredStatus = (
        delivered?.properties as {
          status?: { type?: string; since?: number; serverNow?: number }
        }
      )?.status
      expect(deliveredStatus?.type).toBe("busy")
      expect(typeof deliveredStatus?.since).toBe("number")
      expect(typeof deliveredStatus?.serverNow).toBe("number")
      expect((deliveredStatus?.since ?? 0) > 0).toBe(true)

      const rawStatus = (
        observed.find((ev) => ev.type === "session.status")?.properties as {
          status?: { since?: number; serverNow?: number }
        }
      )?.status
      expect(rawStatus?.since).toBeUndefined()
      expect(rawStatus?.serverNow).toBeUndefined()

      hub.forget("user-busy")
      expect(tracker.getSince("user-busy", "s9")).toBeUndefined()
    } finally {
      upstream.stop(true)
    }
  })
})

describe("serveSessionStatus HTTP route integration", () => {
  test("cold-seeds with ?limit=TAIL_MESSAGES, returns since + serverNow, and passes through errors/invalid JSON", async () => {
    const seenUrls: string[] = []
    let mode: "ok" | "error" | "invalid" | "non-map" = "ok"
    const upstream = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url)
        seenUrls.push(`${url.pathname}${url.search}`)
        if (url.pathname === "/session/status") {
          if (mode === "error") return new Response("upstream down", { status: 502 })
          if (mode === "invalid") return new Response("not-json", { status: 200 })
          if (mode === "non-map")
            return Response.json({ bad: { nope: true } }, { status: 200 })
          return Response.json({ s1: { type: "busy" }, s2: { type: "idle" } })
        }
        if (url.pathname === "/session/s1/message") {
          return Response.json([
            { info: { role: "user", time: { created: 123_000 } } },
            { info: { role: "assistant", time: { created: 123_456 } } },
          ])
        }
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const tracker = new SessionBusyTracker()
      const auth = { authorization: "Basic dGVzdDp0ZXN0" }

      // Happy path with cold-seeding and bounded ?limit=TAIL_MESSAGES.
      const okRes = await serveSessionStatus(
        new Request("http://localhost/api/opencode/session/status"),
        upstream.url.origin,
        auth,
        "u-http",
        tracker,
      )
      expect(okRes.status).toBe(200)
      const body = (await okRes.json()) as Record<
        string,
        { type: string; since?: number; serverNow?: number }
      >
      expect(body.s1?.type).toBe("busy")
      expect(body.s1?.since).toBe(123_456)
      expect(typeof body.s1?.serverNow).toBe("number")
      expect(body.s2).toEqual({ type: "idle" })
      expect(seenUrls).toContain(`/session/s1/message?limit=${TAIL_MESSAGES}`)

      // Upstream non-OK passes through untouched.
      mode = "error"
      const errRes = await serveSessionStatus(
        new Request("http://localhost/api/opencode/session/status?passive=1"),
        upstream.url.origin,
        auth,
        "u-http",
        tracker,
      )
      expect(errRes.status).toBe(502)
      expect(await errRes.text()).toBe("upstream down")

      // Upstream non-JSON passes through untouched.
      mode = "invalid"
      const invRes = await serveSessionStatus(
        new Request("http://localhost/api/opencode/session/status"),
        upstream.url.origin,
        auth,
        "u-http",
        tracker,
      )
      expect(invRes.status).toBe(200)
      expect(await invRes.text()).toBe("not-json")

      // Upstream non-map JSON passes through untouched.
      mode = "non-map"
      const nonMapRes = await serveSessionStatus(
        new Request("http://localhost/api/opencode/session/status"),
        upstream.url.origin,
        auth,
        "u-http",
        tracker,
      )
      expect(nonMapRes.status).toBe(200)
      expect(await nonMapRes.json()).toEqual({ bad: { nope: true } })
    } finally {
      upstream.stop(true)
    }
  })
})

describe("listSandboxThreads busy tracking", () => {
  test("cold-seeds with ?limit=TAIL_MESSAGES, preserves state across transient status errors, and clears on idle", async () => {
    const seenUrls: string[] = []
    let statusMode: "busy" | "error" | "idle" = "busy"
    const daemon = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url)
        seenUrls.push(`${url.pathname}${url.search}`)
        if (url.pathname === "/session/sbx-s1") {
          return Response.json({ id: "sbx-s1", title: "Sandbox chat" })
        }
        if (url.pathname === "/session/status") {
          if (statusMode === "error")
            return new Response("boom", { status: 500 })
          if (statusMode === "idle") return Response.json({})
          return Response.json({ "sbx-s1": { type: "busy" } })
        }
        if (url.pathname === "/session/sbx-s1/message") {
          return Response.json([
            { info: { role: "user", time: { created: 77_000 } } },
          ])
        }
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const tracker = new SessionBusyTracker()
      const row = {
        id: "sbx-row-1",
        userId: "u-sbx",
        sessionId: "sbx-s1",
        profile: JSON.stringify({ name: "Safe", network: "off", tools: { bash: false } }),
        state: "running",
        createdAt: 1_000,
        expiresAt: 999_000,
        lastActiveAt: 2_000,
      } as unknown as SandboxThreadRow
      const db = { liveSandboxes: () => [row] } as unknown as Db
      const user = { id: "u-sbx" } as User
      const resolveDaemon = async () => ({
        row,
        base: daemon.url.origin,
        headers: { authorization: "Basic dGVzdDp0ZXN0" },
        password: "test",
      })

      // 1. Busy sandbox cold-seeds with bounded limit and emits serverNow.
      const res1 = await listSandboxThreads(db, user, {
        resolveDaemon,
        tracker,
      })
      const body1 = (await res1.json()) as {
        threads: { running: boolean; runningSince?: number }[]
        serverNow?: number
      }
      expect(body1.threads[0]?.running).toBe(true)
      expect(body1.threads[0]?.runningSince).toBe(77_000)
      expect(typeof body1.serverNow).toBe("number")
      expect(seenUrls).toContain(`/session/sbx-s1/message?limit=${TAIL_MESSAGES}`)

      // 2. Transient 500 on /session/status preserves tracked busy state.
      statusMode = "error"
      const res2 = await listSandboxThreads(db, user, {
        resolveDaemon,
        tracker,
      })
      const body2 = (await res2.json()) as {
        threads: { running: boolean; runningSince?: number }[]
      }
      expect(body2.threads[0]?.running).toBe(true)
      expect(body2.threads[0]?.runningSince).toBe(77_000)
      expect(tracker.getSince("u-sbx", "sbx-s1")).toBe(77_000)

      // 3. Valid idle map clears tracked busy state.
      statusMode = "idle"
      const res3 = await listSandboxThreads(db, user, {
        resolveDaemon,
        tracker,
      })
      const body3 = (await res3.json()) as {
        threads: { running: boolean; runningSince?: number }[]
      }
      expect(body3.threads[0]?.running).toBe(false)
      expect(body3.threads[0]?.runningSince).toBeUndefined()
      expect(tracker.getSince("u-sbx", "sbx-s1")).toBeUndefined()
    } finally {
      daemon.stop(true)
    }
  })
})
