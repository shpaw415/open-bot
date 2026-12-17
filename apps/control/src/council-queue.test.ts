import { afterEach, expect, spyOn, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import * as docker from "./docker"
import type { EventHub } from "./events"
import * as promptSend from "./prompt-send"

let busy: boolean | null = true
let sendOk = true
const sent: string[] = []

const { handleDelegationIdle, recordDelegation } = await import("./delegations")
const { flushThreadQueue, dispatchThreadQueueFlush } = await import(
  "./thread-queue"
)
const { enqueueDelegationMessage } = await import("./thread-queue-enqueue")

const originalFetch = globalThis.fetch
let restore = () => {}
let db: Db
afterEach(() => {
  restore()
  globalThis.fetch = originalFetch
  db?.close()
  sent.length = 0
  busy = true
  sendOk = true
})

function setup() {
  const phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
  const endpoint = spyOn(docker, "endpoint").mockResolvedValue(
    "http://opencode:4096",
  )
  // Keep preparation outside this integration: exercise the real queue gate,
  // SQLite ordering, completion dispatch, persistence and idle pump.
  const send = spyOn(promptSend, "sendDashboardPrompt").mockImplementation(
    async (_db, _user, _password, _base, _sessionId, body) => {
      if (!sendOk) return false
      sent.push((body.parts as { text: string }[])[0]?.text ?? "")
      busy = true
      return true
    },
  )
  restore = () => {
    phase.mockRestore()
    endpoint.mockRestore()
    send.mockRestore()
  }
  db = openDatabase(":memory:")
  db.createUser({
    id: "u1",
    email: "u1@local",
    passwordHash: "x",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
  // The queue needs only the desktop's daemon credential in this fixture.
  const desktop = db.desktop.bind(db)
  db.desktop = ((id: string) =>
    id === "u1" ? { opencodePassword: "pw" } : desktop(id)) as Db["desktop"]
  const events: { type: string; properties?: { sessionId?: string } }[] = []
  const hub = {
    emit: (_id: string, event: (typeof events)[number]) => events.push(event),
  } as unknown as EventHub
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith("/session/status")) {
      if (busy === null) return new Response("unavailable", { status: 503 })
      return Response.json(busy ? { parent: { type: "busy" } } : {})
    }
    if (url.includes("/message"))
      return Response.json([
        { info: { role: "assistant", finish: "stop" }, parts: [] },
      ])
    if (url.endsWith("/session")) return Response.json([])
    throw new Error(`Unexpected request: ${url}`)
  }) as typeof fetch
  return { hub, events }
}

test("council completion joins the visible FIFO and waits behind the user turn and queued message", async () => {
  const { hub, events } = setup()
  db.enqueueThreadMessage({
    id: "user-message",
    userId: "u1",
    sessionId: "parent",
    text: "User follow-up",
    files: "[]",
    createdAt: 1,
  })
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  await handleDelegationIdle(db, "u1", "member", hub)
  // Wait for the opportunistic (busy) flush's lock to release.
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(sent).toEqual([])
  expect(db.threadQueue("u1", "parent").map((row) => row.text)).toEqual([
    "User follow-up",
    expect.stringContaining("[council: c1]"),
  ])
  expect(events).toContainEqual({
    type: "queue.changed",
    properties: { sessionId: "parent" },
  })
  await handleDelegationIdle(db, "u1", "member", hub)
  expect(db.threadQueue("u1", "parent")).toHaveLength(2)

  busy = false
  dispatchThreadQueueFlush(db, hub, "u1", {
    type: "session.idle",
    properties: { sessionID: "parent" },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(sent).toEqual(["User follow-up"])
  expect(db.threadQueue("u1", "parent")).toHaveLength(1)
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(false)
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent[1]).toContain("[council: c1]")
  expect(db.threadQueue("u1", "parent")).toHaveLength(0)
})

test("internal returns survive a full user queue, unknown status and failed delivery", async () => {
  const { hub } = setup()
  for (let i = 0; i < 10; i++) {
    db.enqueueThreadMessage({
      id: `q${i}`,
      userId: "u1",
      sessionId: "parent",
      text: `User ${i}`,
      files: "[]",
      createdAt: i,
    })
  }
  enqueueDelegationMessage(db, "u1", "parent", "[teammate] Result ready")
  expect(db.threadQueue("u1", "parent")).toHaveLength(11)
  busy = null
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(false)
  expect(sent).toHaveLength(0)
  busy = false
  sendOk = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(false)
  expect(db.threadQueue("u1", "parent")).toHaveLength(11)
  sendOk = true
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toEqual(["User 0"])
})

test("a completion wake for a closed council is dropped unsent (#239)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  const { councilMembersHash } = await import("./delegations")
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[council: c1] All 1 member finished their work.",
    hub,
    {
      kind: "delegation",
      councilId: "c1",
      membersHash: councilMembersHash(db, "u1", "c1"),
      emittedAt: Date.now(),
    },
  )
  expect(db.threadQueue("u1", "parent")).toHaveLength(1)
  // The coordinator closes the council: member sessions (and their watch
  // rows, cleanupDeletedThread's path) go with it. The late wake must not
  // ask for a second closure.
  db.deleteDelegationWatches("u1", "member")
  expect(db.delegationWatchesByCouncil("u1", "c1")).toHaveLength(0)
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(false)
  expect(sent).toHaveLength(0)
  expect(db.threadQueue("u1", "parent")).toHaveLength(0)
})

test("a deferred-relaunch outcome is still delivered after the council closed (#285)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  db.createCouncil({
    id: "c1",
    userId: "u1",
    name: "auth-review",
    createdAt: 1,
  })
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[council: auth-review] Deferred relaunch delivered: member member was posted and is working again.",
    hub,
    {
      kind: "notice",
      councilId: "c1",
      subject: "member",
      emittedAt: Date.now(),
    },
  )
  // The coordinator closes the council before it is idle again. Unlike a
  // completion wake, the notice reports a job that already ran: dropping it
  // would hide a relaunch that went out.
  db.deleteDelegationWatches("u1", "member")
  db.deleteCouncil("c1", "u1")
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain("Deferred relaunch delivered")
  expect(db.threadQueue("u1", "parent")).toHaveLength(0)
})

test("a wake whose membership moved is delivered behind a stale banner (#238)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "m1", "c1")
  const { councilMembersHash } = await import("./delegations")
  const atEmission = councilMembersHash(db, "u1", "c1")
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[council: c1] All 1 member finished their work. m1",
    hub,
    {
      kind: "delegation",
      councilId: "c1",
      membersHash: atEmission,
      emittedAt: Date.now(),
    },
  )
  // A successor joins the same council after the wake was emitted.
  recordDelegation(db, "u1", "council", "parent", "m2", "c1")
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain("[stale snapshot]")
  expect(sent[0]).toContain("2 members now")
  expect(sent[0]).toContain("not proof that the present members finished")
  // The original report is still delivered below the banner.
  expect(sent[0]).toContain("All 1 member finished their work. m1")
  // It waited seconds, not thirty minutes: no late banner (#341).
  expect(sent[0]).not.toContain("[late wake]")
})

test("an unmoved membership delivers the wake without a banner", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "m1", "c1")
  const { councilMembersHash } = await import("./delegations")
  enqueueDelegationMessage(db, "u1", "parent", "[council: c1] done", hub, {
    kind: "delegation",
    councilId: "c1",
    membersHash: councilMembersHash(db, "u1", "c1"),
    emittedAt: Date.now(),
  })
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toEqual(["[council: c1] done"])
})

test("a member's completion retires its unflushed interim updates (#255)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "m1", "c1")
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[teammate update from m1] asking for approval",
    hub,
    { kind: "interim", subject: "m1", emittedAt: Date.now() },
  )
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[teammate update from m1] still waiting",
    hub,
    { kind: "interim", subject: "m1", emittedAt: Date.now() },
  )
  // An interim from a different subject is untouched.
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[teammate update from m2] unrelated",
    hub,
    { kind: "interim", subject: "m2", emittedAt: Date.now() },
  )
  expect(db.threadQueue("u1", "parent")).toHaveLength(3)
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[council: c1] All 1 member finished their work. m1",
    hub,
    {
      kind: "delegation",
      councilId: "c1",
      membersHash: "x",
      emittedAt: Date.now(),
    },
  )
  const remaining = db.threadQueue("u1", "parent").map((row) => row.text)
  expect(remaining).toEqual([
    "[teammate update from m2] unrelated",
    "[council: c1] All 1 member finished their work. m1",
  ])
})

// A wake can wait a long time behind a busy, asleep or cut coordinator.
// Past thirty minutes it is still delivered, behind a first line saying
// how late it is (#341).
const DAY = 24 * 60 * 60_000
const WAKE = "[council: c1] All 1 member finished their work."

test("a wake that waited more than thirty minutes is delivered behind a late banner (#341)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  const { councilMembersHash } = await import("./delegations")
  const emittedAt = Date.now() - (3 * DAY + 21 * 60 * 60_000)
  enqueueDelegationMessage(db, "u1", "parent", WAKE, hub, {
    kind: "delegation",
    councilId: "c1",
    membersHash: councilMembersHash(db, "u1", "c1"),
    emittedAt,
  })
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(
    new RegExp(
      `^\\[late wake\\] This wake was emitted at ${new Date(emittedAt).toISOString()} and waited 3 days 21 hours to reach you\\. `,
    ),
  )
  expect(sent[0]).toContain("`ob-thread councils`")
  // The wake itself is still delivered, below the banner.
  expect(sent[0]?.endsWith(`\n\n${WAKE}`)).toBe(true)
  expect(db.threadQueue("u1", "parent")).toHaveLength(0)
})

test("a notice is delivered without the late banner, however long it waited", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  enqueueDelegationMessage(
    db,
    "u1",
    "parent",
    "[council: c1] Deferred relaunch delivered: member member was posted.",
    hub,
    {
      kind: "notice",
      councilId: "c1",
      subject: "member",
      emittedAt: Date.now() - 3 * DAY,
    },
  )
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toEqual([
    "[council: c1] Deferred relaunch delivered: member member was posted.",
  ])
})

test("a closed council drops a late wake unsent, the banner included (#239, #341)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  enqueueDelegationMessage(db, "u1", "parent", WAKE, hub, {
    kind: "delegation",
    councilId: "c1",
    membersHash: "x",
    emittedAt: Date.now() - 3 * DAY,
  })
  db.deleteDelegationWatches("u1", "member")
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(false)
  expect(sent).toHaveLength(0)
  expect(db.threadQueue("u1", "parent")).toHaveLength(0)
})

test("a late wake whose membership moved carries the late banner first, then the stale one (#238, #341)", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "m1", "c1")
  const { councilMembersHash } = await import("./delegations")
  enqueueDelegationMessage(db, "u1", "parent", WAKE, hub, {
    kind: "delegation",
    councilId: "c1",
    membersHash: councilMembersHash(db, "u1", "c1"),
    emittedAt: Date.now() - 3 * DAY,
  })
  // A successor joins the same council after the wake was emitted.
  recordDelegation(db, "u1", "council", "parent", "m2", "c1")
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(
    /^\[late wake\] [^\n]+\n\n\[stale snapshot\] [^\n]+\n\n\[council: c1\] All 1 member finished their work\.$/,
  )
})

test("dropping a closed-council wake immediately flushes the user message behind it", async () => {
  const { hub } = setup()
  recordDelegation(db, "u1", "council", "parent", "member", "c1")
  enqueueDelegationMessage(db, "u1", "parent", WAKE, hub, {
    kind: "delegation",
    councilId: "c1",
    membersHash: "x",
    emittedAt: Date.now(),
  })
  db.enqueueThreadMessage({
    id: "user-msg-1",
    userId: "u1",
    sessionId: "parent",
    text: "user follow-up behind closed wake",
    files: "[]",
    createdAt: Date.now() + 1,
  })
  db.deleteDelegationWatches("u1", "member")
  busy = false
  expect(await flushThreadQueue(db, hub, "u1", "parent")).toBe(true)
  expect(sent).toEqual(["user follow-up behind closed wake"])
  expect(db.threadQueue("u1", "parent")).toHaveLength(0)
})

test("withSessionSendLock serializes concurrent council wake flush and direct prompt dispatch", async () => {
  const { withSessionSendLock } = await import("./session-send-lock")
  const order: string[] = []
  let releaseFirst!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    void withSessionSendLock("u1", "parent", async () => {
      order.push("wake:start")
      resolve()
      await new Promise<void>((done) => {
        releaseFirst = done
      })
      order.push("wake:end")
    })
  })
  await firstStarted
  const second = withSessionSendLock("u1", "parent", async () => {
    order.push("user:start")
    order.push("user:end")
  })
  await Bun.sleep(10)
  expect(order).toEqual(["wake:start"])
  releaseFirst()
  await second
  expect(order).toEqual(["wake:start", "wake:end", "user:start", "user:end"])
})
