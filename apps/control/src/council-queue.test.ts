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
    if (url.endsWith("/message"))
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
