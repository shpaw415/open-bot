import { afterEach, expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { EventHub } from "./events"
import { sha256 } from "./passwords"
import { createServer } from "./server"
import { UiControlHub } from "./ui-control-hub"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
})

function fixture() {
  const db = openDatabase(":memory:")
  cleanup.push(() => db.close())
  db.createUser({
    id: "alice",
    email: "a@example.test",
    role: "user",
    passwordHash: "fixture",
    mustChangePassword: false,
    disabled: false,
    createdAt: 1,
  })
  const hub = new EventHub(async () => null)
  cleanup.push(() => hub.forget("alice"))
  const ui = new UiControlHub()
  const server = createServer(db, {} as never, "127.0.0.1", hub, {
    uiControl: ui,
    port: 0,
  })
  cleanup.push(() => server.stop(true))
  async function connect(id: string, focused = false) {
    db.createSession({
      id,
      userId: "alice",
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60_000,
    })
    const Socket = WebSocket as typeof WebSocket & {
      new (url: string, options: { headers: Record<string, string> }): WebSocket
    }
    const socket = new Socket(
      `${server.url.origin.replace(/^http/, "ws")}/api/events`,
      {
        headers: { origin: server.url.origin, cookie: `ob_session=${id}` },
      },
    )
    cleanup.push(() => socket.close())
    const ready = Promise.withResolvers<string>()
    const closed = Promise.withResolvers<number>()
    const received: string[] = []
    const delivered = Promise.withResolvers<void>()
    const command = Promise.withResolvers<string>()
    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          type: "presence",
          properties: {
            tab: "chat",
            visible: true,
            focused,
            sessionId: "session",
          },
        }),
      )
      socket.send(
        JSON.stringify({
          type: "ui.hello",
          properties: {
            v: 1,
            tabInstanceId: `ob-tab:${crypto.randomUUID()}`,
            primaryRoute: "/chat",
          },
        }),
      )
    }
    socket.onerror = () => ready.reject(Error("connection failed"))
    socket.onclose = (e) => closed.resolve(e.code)
    socket.onmessage = (e) => {
      const { type, properties } = JSON.parse(e.data)
      received.push(type)
      if (type === "ui.welcome") ready.resolve(properties.tabId)
      if (type === "ui.cmd") command.resolve(properties.requestId)
      if (type === "cron.changed") delivered.resolve()
    }
    return {
      socket,
      tabId: await ready.promise,
      received,
      closed: closed.promise,
      delivered: delivered.promise,
      command: command.promise,
    }
  }
  return { db, hub, ui, connect }
}

test("only the remaining login gets new events and the user's background observer stays active", async () => {
  const { db, hub, connect } = fixture()
  const first = await connect("first")
  const second = await connect("second")
  db.deleteSession("first")
  hub.emit("alice", { type: "cron.changed" })
  await second.delivered
  expect(first.received).not.toContain("cron.changed")
  expect(await first.closed).toBe(1008)
  expect(
    second.received.filter((type) => type === "cron.changed"),
  ).toHaveLength(1)
  db.deleteSession("second")
  hub.emit("alice", { type: "cron.changed" })
  expect(await second.closed).toBe(1008)
  expect(hub.harnessSteps("alice")).toBeDefined()
})

for (const reason of ["reset", "disable", "logout"] as const) {
  test(`stale presence cannot suppress push after ${reason}`, async () => {
    const { db, hub, connect } = fixture()
    const tab = await connect("first", true)
    expect(hub.hasFocusedClient("alice")).toBe(true)
    expect(hub.isWatchingSession("alice", "session")).toBe(true)
    if (reason === "reset") db.forcePasswordReset("alice")
    if (reason === "disable") db.setDisabled("alice", true)
    if (reason === "logout") db.deleteSession("first")
    expect(hub.isWatchingSession("alice", "session")).toBe(false)
    expect(hub.hasFocusedClient("alice")).toBe(false)
    expect(await tab.closed).toBe(1008)
  })
}

test("a revoked tab cannot acknowledge an old command or receive a queued one", async () => {
  const { db, ui, connect } = fixture()
  const tab = await connect("first")
  const dispatch = () =>
    ui.dispatch({
      userId: "alice",
      tabId: tab.tabId,
      op: "read",
      actor: { kind: "agent", id: "demo", label: "demo" },
      params: {},
      timeoutMs: 3000,
    })
  const active = dispatch()
  const requestId = await tab.command
  const queued = dispatch()
  db.deleteSession("first")
  tab.socket.send(
    JSON.stringify({
      type: "ui.reply",
      properties: { requestId, ok: true, data: {} },
    }),
  )
  expect(await active).toMatchObject({
    ok: false,
    code: "tab_disconnected",
    dispatch: "unknown",
  })
  expect(await queued).toMatchObject({
    ok: false,
    code: "tab_disconnected",
    dispatch: "not_sent",
  })
  expect(await tab.closed).toBe(1008)
  expect(tab.received.filter((type) => type === "ui.cmd")).toHaveLength(1)
  expect(ui.listTabs("alice")).toEqual([])
})

test("selecting a tab rechecks its login even without an intervening event", async () => {
  const { db, ui, connect } = fixture()
  const first = await connect("first")
  const other = await connect("other")
  db.deleteSession("first")
  expect(ui.resolveTab("alice", first.tabId).ok).toBe(false)
  expect(ui.listTabs("alice").map((v) => v.tabId)).toEqual([other.tabId])
  expect(await first.closed).toBe(1008)
})

test("stale sessions cannot hold the last slot for a replacement tab", async () => {
  const { db, ui, connect } = fixture()
  for (let i = 0; i < 16; ++i) await connect(`session-${i}`)
  expect(ui.canAttach("alice")).toBe(false)
  db.deleteSession("session-3")
  const fresh = await connect("replacement")
  const tabs = ui.listTabs("alice")
  expect(tabs).toHaveLength(16)
  expect(tabs.some((t) => t.tabId === fresh.tabId)).toBe(true)
})

test("a failed session read closes only that login and drops presence", async () => {
  let fail = false
  const hub = new EventHub(async () => null)
  cleanup.push(() => hub.forget("alice"))
  const frames: string[] = []
  const status: number[] = []
  const ws = {
    send(data: string) {
      frames.push(data)
    },
    close(code = 0) {
      status.push(code)
    },
  }
  hub.attach(ws, "alice", () => {
    if (fail) throw Error("unavailable")
    return true
  })
  fail = true
  hub.updatePresence("alice", ws, { focused: true, visible: true })
  expect(status).toEqual([1008])
  expect(hub.hasFocusedClient("alice")).toBe(false)
  hub.emit("alice", { type: "cron.changed" })
  expect(frames.map((f) => JSON.parse(f).type)).toEqual(["opencode.down"])
})
