import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer } from "../server"
import { desktopCoordinator } from "./coordinator"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
const thread = "ses_demo"
const row = {
  userId: "alice",
  sessionId: thread,
  display: 2,
  rfbPort: 5902,
  lastActiveAt: 1,
}
const api = "/api/desktop/screen"
const headers = { cookie: "ob_session=first" }
const WS = WebSocket as unknown as {
  new (url: string, opts: { headers: Record<string, string> }): WebSocket
}

function setup(started = true) {
  const { db, store, close } = fixture()
  const first = account(db, "alice", "first")
  account(db, "alice", "second")
  account(db, "bob")
  db.upsertThreadScreen(row)
  if (started) store.started("node", "wake1")
  const writes: Buffer[] = []
  const state = {
    generation: "wake1",
    approved: true,
    hold: "original" as string | null,
    wakes: 0,
    opens: 0,
    closed: 0,
    reject: false,
    beforeRead: () => {},
  }
  const coordinator = desktopCoordinator(store, {
    approved: () => state.approved,
    lifecycle: () => {
      state.wakes++
      throw Error("unexpected wake")
    },
    password: () => {
      throw Error("screen used the chat password")
    },
    routes: {
      async open(access) {
        expect(access.service).toBe("screen")
        expect(access.owner).toBe("alice")
        state.opens++
        let sent = false
        const response = Promise.withResolvers<Buffer>()
        const eof = Promise.withResolvers<null>()
        return {
          async write(bytes) {
            const data = Buffer.from(bytes)
            writes.push(data)
            const key = /sec-websocket-key: (.+)/i.exec(data.toString())?.[1]
            if (!key) return
            const accept = createHash("sha1")
              .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
              .digest("base64")
            const head = state.reject
              ? "HTTP/1.1 302 Found\r\nLocation: http://example.invalid\r\nContent-Length: 0\r\n\r\n"
              : `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
            response.resolve(
              Buffer.concat([
                Buffer.from(head),
                Buffer.from([130, 3, 0, 255, 128]),
              ]),
            )
          },
          async read() {
            if (sent) return eof.promise
            sent = true
            const head = await response.promise
            state.beforeRead()
            return head
          },
          close() {
            state.closed++
            eof.resolve(null)
          },
        }
      },
      shutdown() {},
    },
  })
  const asset = Buffer.from("trusted")
  const viewer = new Map([
    ["vnc.html", asset],
    ["app/ui.js", asset],
    ["utils/private.js", asset],
  ])
  const pilot = desktopHistory(db, coordinator, () => state.generation, {
    viewer,
  })
  asset.fill(0)
  const screen = pilot.screen
  if (!screen) throw Error("missing screen pilot")
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    historyPilot: pilot,
  })
  const origin = `http://127.0.0.1:${server.port}`
  const approve = () =>
    screen.approve({
      owner: "alice",
      thread,
      tokenHash: first.sessionTokenHash,
      generation: "wake1",
      display: 2,
      holdId: () => state.hold,
    })
  const request = (
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        origin,
        ...extra,
      },
      body: JSON.stringify(body),
    })
  const post = () => request(api, { sessionId: thread })
  const path = async () => String((await (await post()).json()).path)
  const clients: WebSocket[] = []
  function connect(target: string, extra: Record<string, string> = {}) {
    const socket = new WS(`ws://127.0.0.1:${server.port}/${target}`, {
      headers: { ...headers, origin, ...extra },
    })
    socket.binaryType = "arraybuffer"
    clients.push(socket)
    const firstFrame = Promise.withResolvers<Buffer | null>()
    const closed = Promise.withResolvers<void>()
    socket.onmessage = (e) => firstFrame.resolve(Buffer.from(e.data))
    socket.onclose = () => {
      firstFrame.resolve(null)
      closed.resolve()
    }
    return { socket, frame: firstFrame.promise, closed: closed.promise }
  }
  cleanups.push(async () => {
    for (const client of clients) client.close()
    await server.stop(true)
    await coordinator.shutdown()
    close()
    expect(state.wakes).toBe(0)
  })
  return { state, db, store, request, approve, post, path, connect, writes }
}

test("only the approved login and thread receive a pinned viewer", async () => {
  const { state, request, post, path, approve } = setup()
  expect((await post()).status).toBe(403)
  approve()
  expect(await (await request("/api/desktop")).json()).toMatchObject({
    phase: "running",
  })
  expect(
    await (await request(`${api}/hold?sessionId=ses_demo`)).json(),
  ).toEqual({ sessionId: thread, held: true })
  for (const cookie of ["ob_session=second", "ob_session=bob", ""])
    expect((await request(api, { sessionId: thread }, { cookie })).ok).toBe(
      false,
    )
  expect(
    (
      await request(
        api,
        { sessionId: thread },
        { origin: "https://foreign.invalid" },
      )
    ).status,
  ).toBe(403)
  for (const body of [
    { sessionId: "ses_other" },
    { sessionId: thread, display: 3 },
    { sessionId: "x".repeat(1200) },
  ])
    expect((await request(api, body)).status).toBe(403)
  const token = await path()
  expect(token).toStartWith("desktop/view/websockify?token=")
  expect(token).not.toContain(thread)
  const page = `/desktop/view/vnc.html?${new URLSearchParams({ autoconnect: "1", resize: "scale", path: token, view_only: "0" })}`
  const res = await request(page)
  expect(await res.text()).toBe("trusted")
  expect(res.headers.get("cache-control")).toBe("no-store")
  expect(res.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'self'",
  )
  expect(
    await (
      await request("/desktop/view/app/ui.js?v=android-keys-focus")
    ).text(),
  ).toBe("trusted")
  for (const url of [
    `${page}&host=example.invalid`,
    `${page}&path=other`,
    "/desktop/view/utils/private.js",
    "/desktop/view/websockify",
    "/desktop/terminal",
  ])
    expect((await request(url)).status).toBe(403)
  expect(state.opens).toBe(0)
})

test("no local screen creation, holds, releases or desktop lifecycle fallback", async () => {
  const { request, approve, state } = setup()
  approve()
  for (const route of [
    `${api}/hold`,
    `${api}/live`,
    "/api/desktop/start",
    "/api/desktop/stop",
    "/api/desktop/apps/launch",
    "/api/threads/ses_demo/screen",
    "/api/threads/ses_demo/screen/release",
  ]) {
    for (const extra of [{}, { authorization: "Bearer test" }] as Record<
      string,
      string
    >[])
      expect(
        (await request(route, { sessionId: thread, release: true }, extra))
          .status,
      ).toBe(403)
  }
  expect((await request("/api/threads/ses_demo/screen")).status).toBe(403)
  expect(state.opens).toBe(0)
})

test("inactive assignments and conflicting bindings cannot mint approvals", () => {
  const { state, store, db, approve } = setup(false)
  expect(approve).toThrow()
  store.started("node", "wake1")
  state.hold = null
  expect(approve).toThrow()
  state.hold = "original"
  db.upsertThreadScreen({ ...row, sessionId: "ses_conflict" })
  expect(approve).toThrow()
})

test("an observed interruption permanently invalidates old URLs", async () => {
  const { state, db, approve, post, path, connect } = setup()
  for (const [lose, restore] of [
    [
      () => {
        state.hold = null
      },
      () => {
        state.hold = "original"
      },
    ],
    [
      () => {
        state.hold = "another"
      },
      () => {
        state.hold = "original"
      },
    ],
    [
      () => db.clearThreadScreen("alice", thread),
      () => db.upsertThreadScreen(row),
    ],
    [
      () => {
        state.generation = "wake2"
      },
      () => {
        state.generation = "wake1"
      },
    ],
    [
      () => {
        state.approved = false
      },
      () => {
        state.approved = true
      },
    ],
  ] as const) {
    const revoke = approve()
    const old = await path()
    lose()
    expect((await post()).status).toBe(403)
    restore()
    expect((await post()).status).toBe(403)
    approve()
    revoke()
    expect(await path()).not.toBe(old)
    expect(await connect(old).frame).toBeNull()
  }
  expect(state.opens).toBe(0)
})

test("the browser cannot choose the target and a quiet socket loses access on revocation", async () => {
  const { state, writes, db, path, connect, approve } = setup()
  approve()
  const target = await path()
  for (const invalid of [
    `${target}&token=other`,
    target.replace(/=.*/, "=ses_demo"),
    "desktop/other",
  ])
    expect(await connect(invalid).frame).toBeNull()
  expect(
    await connect(target, { origin: "https://foreign.invalid" }).frame,
  ).toBeNull()
  expect(
    await connect(target, { cookie: "ob_session=second" }).frame,
  ).toBeNull()
  expect(state.opens).toBe(0)
  const live = connect(target)
  expect(await live.frame).toEqual(Buffer.from([0, 255, 128]))
  expect(await connect(target).frame).toBeNull()
  expect(state.opens).toBe(1)
  expect(writes[0].toString()).toStartWith(
    "GET /websockify?token=ses_demo HTTP/1.1",
  )
  expect(writes[0].toString()).not.toMatch(
    /cookie|authorization|ob_session|first/i,
  )
  db.deleteSession("first")
  await live.closed
  expect(state.closed).toBe(1)
})

test("redirects, text and excessive input are refused and slots released", async () => {
  const { state, path, connect, approve } = setup()
  approve()
  const target = await path()
  state.reject = true
  expect(await connect(target).frame).toBeNull()
  state.reject = false
  for (const frame of ["text", new Uint8Array(2 * 1024 * 1024 + 1)]) {
    const live = connect(target)
    expect(await live.frame).not.toBeNull()
    live.socket.send(frame)
    await live.closed
  }
  expect(state.closed).toBe(3)
})

test("a hold lost during negotiation cannot deliver a buffered frame", async () => {
  const { state, post, path, connect, approve } = setup()
  approve()
  state.beforeRead = () => {
    state.hold = null
  }
  expect(await connect(await path()).frame).toBeNull()
  state.hold = "original"
  expect((await post()).status).toBe(403)
})
