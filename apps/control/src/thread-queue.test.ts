import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type Db,
  openDatabase,
  type ThreadQueueItem,
  type User,
} from "@open-bot/db"
import { councilMembersHash, recordDelegation } from "./delegations"
import * as desktopWake from "./desktop-wake"
import * as docker from "./docker"
import type { EventHub } from "./events"
import * as promptSend from "./prompt-send"
import { resumeThread } from "./thread-questions"
import {
  drainThreadQueues,
  flushThreadQueue,
  flushThreadQueuesForUser,
  handleThreadQueue,
  isTailDuplicate,
  LATE_WAKE_MS,
  parseQueueSubmission,
  queuedPromptParts,
  queueFlushAllowed,
  reconcileQueuedMeta,
} from "./thread-queue"

describe("parseQueueSubmission", () => {
  test("accepts text, files, or both and rejects empty submissions", () => {
    expect(parseQueueSubmission({ text: "hello" })).toEqual({
      text: "hello",
      files: [],
    })
    const file = {
      id: "f1",
      name: "a.txt",
      mime: "text/plain",
      url: "data:text/plain;base64,QQ==",
    }
    expect(parseQueueSubmission({ text: "", files: [file] })).toEqual({
      text: "",
      files: [file],
    })
    expect("error" in parseQueueSubmission({ text: "  " })).toBe(true)
    expect("error" in parseQueueSubmission(null)).toBe(true)
    expect("error" in parseQueueSubmission({ text: 42 })).toBe(true)
  })

  test("rejects malformed or oversized file lists", () => {
    expect(
      "error" in
        parseQueueSubmission({
          text: "x",
          files: [{ name: "a", mime: "text/plain", url: "https://x/y" }],
        }),
    ).toBe(true)
    const file = {
      name: "a.txt",
      mime: "text/plain",
      url: "data:text/plain;base64,QQ==",
    }
    expect(
      "error" in
        parseQueueSubmission({ text: "x", files: Array(6).fill(file) }),
    ).toBe(true)
  })
})

describe("isTailDuplicate", () => {
  test("matches the old client rule: same tail text with no files either side", () => {
    const items = [{ text: "go", files: [] }]
    expect(isTailDuplicate(items, { text: " go ", files: [] })).toBe(true)
    expect(isTailDuplicate(items, { text: "go", files: [{}, {}] })).toBe(false)
    expect(isTailDuplicate([], { text: "go", files: [] })).toBe(false)
    expect(isTailDuplicate(items, { text: "other", files: [] })).toBe(false)
  })
})

describe("queuedPromptParts", () => {
  test("mirrors the composer's part order: files first, then trimmed text", () => {
    expect(
      queuedPromptParts(" hi ", [
        {
          id: "f1",
          name: "a.txt",
          mime: "text/plain",
          url: "data:text/plain;base64,QQ==",
        },
      ]),
    ).toEqual([
      {
        type: "file",
        mime: "text/plain",
        filename: "a.txt",
        url: "data:text/plain;base64,QQ==",
      },
      { type: "text", text: "hi" },
    ])
  })
})

describe("queueFlushAllowed", () => {
  test("never flushes into a busy or unreadable session", () => {
    expect(queueFlushAllowed({ busy: true, end: null })).toBe(false)
    expect(queueFlushAllowed({ busy: null, end: null })).toBe(false)
  })

  test("holds behind an errored turn unless forced (the old banner hold)", () => {
    const error = { state: "error" as const, detail: "quota" }
    expect(queueFlushAllowed({ busy: false, end: error })).toBe(false)
    expect(queueFlushAllowed({ busy: false, end: error, force: true })).toBe(
      true,
    )
    expect(
      queueFlushAllowed({
        busy: false,
        end: { state: "done", detail: "" },
      }),
    ).toBe(true)
    expect(
      queueFlushAllowed({
        busy: false,
        end: { state: "cut", detail: "aborted" },
      }),
    ).toBe(true)
    expect(queueFlushAllowed({ busy: false, end: null })).toBe(true)
  })
})

describe("handleThreadQueue", () => {
  test("persists, dedupes, edits, promotes and deletes against a real Db", async () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser({
      id: "u1",
      email: "u1@localhost",
      passwordHash: "x",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    const user = db.userById("u1") as User
    const emitted: string[] = []
    const hub = {
      emit: (_userId: string, event: { type: string }) => {
        emitted.push(event.type)
      },
    } as unknown as EventHub
    const call = (method: string, path: string, body?: unknown) =>
      handleThreadQueue(
        new Request(`http://test${path}`, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        new URL(`http://test${path}`),
        db,
        user,
        hub,
      )

    const created = await call("POST", "/api/thread-queue/s1", {
      text: "premier",
      files: [],
    })
    expect(created?.status).toBe(201)
    const createdBody = (await created?.json()) as {
      item: { id: string; text: string }
      duplicate: boolean
    }
    expect(createdBody.duplicate).toBe(false)
    const firstId = createdBody.item.id

    // A double Enter re-posts the same text: accepted, not duplicated.
    const dupe = await call("POST", "/api/thread-queue/s1", {
      text: "premier",
      files: [],
    })
    expect(((await dupe?.json()) as { duplicate: boolean }).duplicate).toBe(
      true,
    )

    const second = await call("POST", "/api/thread-queue/s1", {
      text: "second",
      files: [],
    })
    const secondId = ((await second?.json()) as { item: { id: string } }).item
      .id

    const listed = await call("GET", "/api/thread-queue/s1")
    const items = ((await listed?.json()) as { items: { text: string }[] })
      .items
    expect(items.map((item) => item.text)).toEqual(["premier", "second"])
    expect(emitted).toContain("queue.changed")

    const edited = await call("PATCH", `/api/thread-queue/s1/${firstId}`, {
      text: "premier, corrigé",
      files: [],
    })
    expect(
      ((await edited?.json()) as { item: { text: string } }).item.text,
    ).toBe("premier, corrigé")

    // Items are session-scoped: the same id under another thread 404s.
    const foreign = await call("PATCH", `/api/thread-queue/s2/${firstId}`, {
      text: "x",
      files: [],
    })
    expect(foreign?.status).toBe(404)

    // Send-now promotes to the head even when nothing can send yet
    // (no desktop in this test): order flips, nothing is lost.
    const sendNow = await call(
      "POST",
      `/api/thread-queue/s1/${secondId}/send-now`,
    )
    expect(sendNow?.status).toBe(200)
    expect(db.threadQueue("u1", "s1").map((row) => row.text)).toEqual([
      "second",
      "premier, corrigé",
    ])

    const removed = await call("DELETE", `/api/thread-queue/s1/${secondId}`)
    expect(removed?.status).toBe(200)
    expect(db.threadQueue("u1", "s1")).toHaveLength(1)

    const empty = await call("POST", "/api/thread-queue/s1", {
      text: "  ",
      files: [],
    })
    expect(empty?.status).toBe(400)
  })

  test("deleting an already-flushed message is idempotent; other gone-item calls 404 with a code", async () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser({
      id: "u1",
      email: "u1@localhost",
      passwordHash: "x",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    const user = db.userById("u1") as User
    const hub = { emit: () => {} } as unknown as EventHub
    const call = (method: string, path: string, body?: unknown) =>
      handleThreadQueue(
        new Request(`http://test${path}`, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        new URL(`http://test${path}`),
        db,
        user,
        hub,
      )

    const created = await call("POST", "/api/thread-queue/s1", {
      text: "déjà parti",
      files: [],
    })
    const id = ((await created?.json()) as { item: { id: string } }).item.id

    // The flush already sent it while the client's screen was off: the
    // row is gone, but the stale dock still offers remove/send/edit.
    db.deleteThreadQueueItem("u1", id)

    // Remove: the goal state (not queued) already holds — 200, no error.
    const removed = await call("DELETE", `/api/thread-queue/s1/${id}`)
    expect(removed?.status).toBe(200)
    expect(await removed?.json()).toEqual({ ok: true, alreadyGone: true })

    // Send-now / edit cannot be faked: 404, but machine-readable so the
    // client resyncs silently instead of surfacing a raw banner.
    const sendNow = await call("POST", `/api/thread-queue/s1/${id}/send-now`)
    expect(sendNow?.status).toBe(404)
    expect(((await sendNow?.json()) as { code?: string }).code).toBe(
      "queue_item_gone",
    )
    const edited = await call("PATCH", `/api/thread-queue/s1/${id}`, {
      text: "trop tard",
      files: [],
    })
    expect(edited?.status).toBe(404)
    expect(((await edited?.json()) as { code?: string }).code).toBe(
      "queue_item_gone",
    )

    // A live item named under the wrong session stays a real 404 and is
    // never deleted through the foreign session's URL.
    const other = await call("POST", "/api/thread-queue/s1", {
      text: "toujours là",
      files: [],
    })
    const otherId = ((await other?.json()) as { item: { id: string } }).item.id
    const foreign = await call("DELETE", `/api/thread-queue/s2/${otherId}`)
    expect(foreign?.status).toBe(404)
    expect(db.threadQueue("u1", "s1")).toHaveLength(1)
  })
})

describe("drainThreadQueues", () => {
  test("attempts one flush per queued session across users; empty table is a no-op", async () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    const at = 1_700_000_000_000
    for (const [id, userId, sessionId] of [
      ["q1", "u1", "s1"],
      ["q2", "u1", "s1"],
      ["q3", "u1", "s2"],
      ["q4", "u2", "s9"],
    ] as const) {
      db.enqueueThreadMessage({
        id,
        userId,
        sessionId,
        text: `text ${id}`,
        files: "[]",
        createdAt: at,
      })
    }
    const hub = { emit: () => {} } as unknown as EventHub
    const calls: string[] = []
    const flushed = () => Promise.resolve(false)
    drainThreadQueues(db, hub, (_dbArg, _hub, userId, sessionId) => {
      calls.push(`${userId}/${sessionId}`)
      return flushed()
    })
    await Promise.resolve()
    expect(calls.sort()).toEqual(["u1/s1", "u1/s2", "u2/s9"])

    calls.length = 0
    db.clearThreadQueue("u1", "s1")
    db.clearThreadQueue("u1", "s2")
    db.clearThreadQueue("u2", "s9")
    drainThreadQueues(db, hub, () => {
      calls.push("must-not-run")
      return flushed()
    })
    await Promise.resolve()
    expect(calls).toEqual([])
  })
})

describe("flushThreadQueue", () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("the last-turn read asks for a tail of the thread, never its whole transcript (#341)", async () => {
    // The flush used to fetch the transcript with no limit to classify the
    // last turn: 74 MB for one real thread, on every drain tick while the
    // gate held. A key of its own: a flush another test left in flight
    // holds the session's lock until it ends.
    const db = openDatabase(":memory:")
    db.createUser({
      id: "u-tail",
      email: "u1@local",
      passwordHash: "x",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    const desktop = db.desktop.bind(db)
    db.desktop = ((id: string) =>
      id === "u-tail"
        ? { opencodePassword: "pw" }
        : desktop(id)) as Db["desktop"]
    db.enqueueThreadMessage({
      id: "q1",
      userId: "u-tail",
      sessionId: "s-tail",
      text: "[council: c1] All 1 member finished their work.",
      files: "[]",
      createdAt: 1,
    })
    const phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
    const endpoint = spyOn(docker, "endpoint").mockResolvedValue(
      "http://opencode:4096",
    )
    const send = spyOn(promptSend, "sendDashboardPrompt").mockResolvedValue(
      true,
    )
    const requested: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      requested.push(url)
      if (url.endsWith("/session/status")) return Response.json({})
      if (url.includes("/message"))
        return Response.json([{ info: { role: "assistant", finish: "stop" } }])
      throw new Error(`Unexpected request: ${url}`)
    }) as typeof fetch
    const hub = { emit() {} } as unknown as EventHub
    try {
      expect(await flushThreadQueue(db, hub, "u-tail", "s-tail")).toBe(true)
    } finally {
      phase.mockRestore()
      endpoint.mockRestore()
      send.mockRestore()
      db.close()
    }
    const read = requested.find((url) => url.includes("/message"))
    expect(read).toBe("http://opencode:4096/session/s-tail/message?limit=40")
  })
})

describe("Send Now", () => {
  const originalFetch = globalThis.fetch
  let cleanup: () => void
  afterEach(() => {
    globalThis.fetch = originalFetch
    cleanup()
  })

  function fixture() {
    const db = openDatabase(":memory:")
    const hub = { emit() {} } as unknown as EventHub
    db.createUser({
      id: "wake",
      email: "wake@local",
      passwordHash: "x",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    db.desktop = () => ({ opencodePassword: "pw" }) as ReturnType<Db["desktop"]>
    for (const id of ["other", "selected"])
      db.enqueueThreadMessage({
        id,
        userId: "wake",
        sessionId: "s",
        text: id,
        files: "[]",
        createdAt: 1,
      })
    const phase = spyOn(docker, "desktopPhase").mockResolvedValue("sleeping")
    const endpoint = spyOn(docker, "endpoint").mockResolvedValue("http://test")
    const wake = spyOn(desktopWake, "wakeDesktop").mockImplementation(
      async () => {
        phase.mockResolvedValue("running")
        flushThreadQueuesForUser(db, hub, "wake")
        return true
      },
    )
    const send = spyOn(promptSend, "sendDashboardPrompt").mockResolvedValue(
      true,
    )
    cleanup = () => {
      for (const spy of [phase, endpoint, wake, send]) spy.mockRestore()
      db.close()
    }
    const daemon = { busy: false, aborts: 0 }
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/status"))
        return Response.json(daemon.busy ? { s: { type: "busy" } } : {})
      if (url.endsWith("/abort")) daemon.aborts++
      if (url.includes("/message"))
        return Response.json([{ info: { role: "assistant", finish: "stop" } }])
      return Response.json({ id: "s" })
    }) as typeof fetch
    async function now() {
      const url = new URL("http://test/api/thread-queue/s/selected/send-now")
      const response = await handleThreadQueue(
        new Request(url, { method: "POST" }),
        url,
        db,
        db.userById("wake") as User,
        hub,
      )
      return response?.json()
    }
    return { db, hub, wake, send, phase, daemon, now }
  }

  test("only an explicit send wakes; the ready drain cannot double-send", async () => {
    const { db, hub, wake, send, daemon, now } = fixture()
    await flushThreadQueue(db, hub, "wake", "s")
    expect(wake).not.toHaveBeenCalled()
    expect(await now()).toMatchObject({ sent: true, deferred: false })
    expect(wake).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[5]).toMatchObject({
      parts: [{ text: "selected" }],
    })
    expect(daemon.aborts).toBe(0)
    expect(db.threadQueue("wake", "s").map((r) => r.id)).toEqual(["other"])
  })

  test("busy after boot defers; only a preexisting busy turn is interrupted", async () => {
    const { daemon, now, send } = fixture()
    daemon.busy = true
    expect(await now()).toMatchObject({ sent: false, deferred: true })
    expect(daemon.aborts).toBe(0)
    await now()
    expect(daemon.aborts).toBe(1)
    expect(send).not.toHaveBeenCalled()
  })

  test("a removed selection never force-sends the replacement head", async () => {
    const { db, phase, wake, send, now } = fixture()
    wake.mockImplementationOnce(async () => {
      phase.mockResolvedValue("running")
      db.deleteThreadQueueItem("wake", "selected")
      return true
    })
    expect(await now()).toMatchObject({ sent: false, deferred: false })
    expect(send).not.toHaveBeenCalled()
  })

  test("wake failure keeps the promotion; sandbox never wakes the desktop", async () => {
    const { db, wake, now } = fixture()
    wake.mockRejectedValueOnce(new Error("offline"))
    expect(await now()).toMatchObject({ deferred: true })
    expect(db.threadQueue("wake", "s")[0]?.id).toBe("selected")
    db.sandboxBySession = () =>
      ({ userId: "wake" }) as ReturnType<Db["sandboxBySession"]>
    expect(await now()).toMatchObject({ deferred: true })
    expect(wake).toHaveBeenCalledTimes(1)
  })

  test("the answer wakes and goes first, even with a boot drain", async () => {
    const { db, hub, wake, send, now } = fixture()
    db.createAgentQuestion({
      id: "ask",
      source: "thread",
      userId: "wake",
      threadId: "s",
      runId: "wake:s",
      label: "Agent",
      messageId: "step",
      spec: {
        kind: "approval",
        title: "Publish",
        question: "Publish?",
        context: "",
        options: [],
        recommended: null,
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    })
    expect(await now()).toMatchObject({ deferred: true })
    expect(wake).not.toHaveBeenCalled()
    const answered = db.answerQuestion("ask", "wake", "Yes")
    if (!answered) throw new Error("not answered")
    await resumeThread(db, hub, answered)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(send.mock.calls[0]?.[5])).toContain("[ob-answer:ask]")
    expect(db.threadQueue("wake", "s")).toHaveLength(2)
  })
})

describe("reconcileQueuedMeta", () => {
  // A wake can wait a long time behind a busy, asleep or cut coordinator.
  // Past thirty minutes it is still delivered, behind a first line saying
  // how late it is (#341).
  const WAKE = "[council: c1] All 1 member finished their work."
  const NOW = Date.parse("2026-12-11T02:21:06Z")
  const MINUTE = 60_000
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR
  const iso = (at: number) => new Date(at).toISOString()

  function fixture() {
    const db = openDatabase(":memory:")
    recordDelegation(db, "u1", "council", "parent", "m1", "c1")
    return db
  }
  const row = (meta: unknown, text = WAKE): ThreadQueueItem => ({
    id: "q1",
    userId: "u1",
    sessionId: "parent",
    seq: 1,
    text,
    files: "[]",
    meta: meta === null ? null : JSON.stringify(meta),
    createdAt: 1,
  })

  test("a delegation row older than LATE_WAKE_MS is delivered behind a late banner (#341)", () => {
    const db = fixture()
    const emittedAt = NOW - (3 * DAY + 21 * HOUR)
    const out = reconcileQueuedMeta(
      db,
      "u1",
      row({
        kind: "delegation",
        councilId: "c1",
        membersHash: councilMembersHash(db, "u1", "c1"),
        emittedAt,
      }),
      NOW,
    )
    expect(out).toMatch(
      new RegExp(
        `^\\[late wake\\] This wake was emitted at ${iso(emittedAt)} and waited 3 days 21 hours to reach you\\. `,
      ),
    )
    expect(out).toContain("`ob-thread councils`")
    // The wake itself is still delivered, below the banner.
    expect(out?.endsWith(`\n\n${WAKE}`)).toBe(true)
    db.close()
  })

  test("the wait is named in the unit that fits it", () => {
    const db = fixture()
    for (const [waited, said] of [
      [45 * MINUTE, "45 minutes"],
      [2 * HOUR, "2 hours"],
      [26 * HOUR, "1 day 2 hours"],
    ] as const) {
      const out = reconcileQueuedMeta(
        db,
        "u1",
        row({ kind: "delegation", emittedAt: NOW - waited }),
        NOW,
      )
      expect(out).toContain(`and waited ${said} to reach you.`)
    }
    db.close()
  })

  test("a fresh row is kept as it is, up to the thirty-minute line", () => {
    const db = fixture()
    const late = (emittedAt: number) =>
      reconcileQueuedMeta(
        db,
        "u1",
        row({ kind: "delegation", councilId: "c1", emittedAt }),
        NOW,
      )
    expect(late(NOW - MINUTE)).toBe("keep")
    expect(late(NOW - LATE_WAKE_MS)).toBe("keep")
    expect(late(NOW - LATE_WAKE_MS - 1)).toMatch(/^\[late wake\] /)
    db.close()
  })

  test("a notice is never bannered, however long it waited", () => {
    const db = fixture()
    expect(
      reconcileQueuedMeta(
        db,
        "u1",
        row({
          kind: "notice",
          councilId: "c1",
          subject: "m1",
          emittedAt: NOW - 3 * DAY,
        }),
        NOW,
      ),
    ).toBe("keep")
    db.close()
  })

  test("holder and interim rows are bannered too, with or without a council", () => {
    const db = fixture()
    const holder = reconcileQueuedMeta(
      db,
      "u1",
      row({
        kind: "holder",
        councilId: "c1",
        subject: "m1",
        emittedAt: NOW - DAY,
      }),
      NOW,
    )
    expect(holder).toMatch(/^\[late wake\] /)
    // An interim update carries no council id at all.
    const interim = reconcileQueuedMeta(
      db,
      "u1",
      row(
        { kind: "interim", subject: "m1", emittedAt: NOW - DAY },
        "[teammate update from m1] still waiting",
      ),
      NOW,
    )
    expect(interim).toMatch(
      /^\[late wake\] [^\n]+\n\n\[teammate update from m1\] still waiting$/,
    )
    db.close()
  })

  test("a row without provenance, or with an unreadable time, is kept", () => {
    const db = fixture()
    expect(reconcileQueuedMeta(db, "u1", row(null), NOW)).toBe("keep")
    // A time `Date` cannot print must neither throw nor date the banner to
    // 1970 — a word, a blank, a null, a finite number out of range — even
    // an hour later, when a readable one would be bannered.
    const hourLater = NOW + 60 * 60_000
    for (const emittedAt of ["soon", "", null, -1e18, 1e18, {}, NaN]) {
      expect(
        reconcileQueuedMeta(
          db,
          "u1",
          row({ kind: "delegation", emittedAt } as never),
          hourLater,
        ),
      ).toBe("keep")
    }
    db.close()
  })

  test("a closed council drops the wake, late or not (#239)", () => {
    const db = fixture()
    db.deleteDelegationWatches("u1", "m1")
    expect(
      reconcileQueuedMeta(
        db,
        "u1",
        row({
          kind: "delegation",
          councilId: "c1",
          emittedAt: NOW - 3 * DAY,
        }),
        NOW,
      ),
    ).toBe("drop")
    db.close()
  })

  test("a late wake with a moved membership carries the late banner, then the stale one (#238)", () => {
    const db = fixture()
    const atEmission = councilMembersHash(db, "u1", "c1")
    recordDelegation(db, "u1", "council", "parent", "m2", "c1")
    const out = reconcileQueuedMeta(
      db,
      "u1",
      row({
        kind: "delegation",
        councilId: "c1",
        membersHash: atEmission,
        emittedAt: NOW - 3 * DAY,
      }),
      NOW,
    )
    expect(out).toMatch(
      /^\[late wake\] [^\n]+\n\n\[stale snapshot\] [^\n]+\n\n\[council: c1\] All 1 member finished their work\.$/,
    )
    db.close()
  })
})
