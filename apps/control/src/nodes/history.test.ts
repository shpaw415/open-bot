import { afterEach, expect, test } from "bun:test"
import { createServer } from "../server"
import { desktopCoordinator } from "./coordinator"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
const path = "/ses_demo/message"
const message = {
  info: { id: "m1", sessionID: "ses_demo", role: "user" },
  parts: [{ type: "text", text: "private transcript" }],
}
function setup(idleTimeout?: number) {
  const { db, store, close } = fixture()
  account(db, "alice", "token")
  account(db, "bob", "bob-token")
  store.started("node", "wake1")
  const calls: string[] = []
  const control = {
    generation: "wake1",
    approved: true,
    closed: 0,
    data: [message] as unknown,
    status: 200,
    extraHeaders: "",
    before: async () => {},
  }
  const coordinator = desktopCoordinator(store, {
    approved: () => control.approved,
    lifecycle: () => {
      throw Error("unexpected lifecycle operation")
    },
    password: () => "fixture",
    routes: {
      async open() {
        const written = Promise.withResolvers<void>()
        let sent = false
        return {
          async write(chunk: Uint8Array) {
            calls.push(Buffer.from(chunk).toString())
            written.resolve()
          },
          async read() {
            await written.promise
            if (sent) return null
            sent = true
            await control.before()
            const data = JSON.stringify(control.data)
            return Buffer.from(
              `HTTP/1.1 ${control.status} Response\r\n${control.extraHeaders}Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(data)}\r\n\r\n${data}`,
            )
          },
          close() {
            control.closed++
          },
        }
      },
      shutdown() {},
    },
  })
  const pilot = desktopHistory(db, coordinator, () => control.generation)
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    idleTimeout,
    historyPilot: pilot,
  })
  const origin = `http://127.0.0.1:${server.port}`
  function call(
    suffix: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    return fetch(`${origin}/api/opencode/session${suffix}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie: "ob_session=token",
        origin,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    })
  }
  cleanups.push(async () => {
    await server.stop(true)
    await coordinator.shutdown()
    close()
  })
  return { db, store, calls, call, control, pilot }
}

test("pilot guard binds the loopback listener, owner and exact read operations", async () => {
  const { db, call, calls, pilot, store } = setup()
  expect(() =>
    createServer(db, {} as never, "0.0.0.0", pilot.hub, {
      port: 0,
      historyPilot: pilot,
    }),
  ).toThrow("loopback")
  expect((await call(path, undefined, { cookie: "" })).status).toBe(401)
  expect(
    (await call(path, undefined, { cookie: "ob_session=bob-token" })).ok,
  ).toBe(false)
  expect(
    (await call(`${path}/sync`, {}, { origin: "https://unrelated.invalid" }))
      .status,
  ).toBe(403)
  for (const bad of [
    "/ses_a%2Fb/message",
    `${path}?directory=other`,
    `${path}?limit=1&limit=2`,
    "/ses_demo/prompt_async",
  ]) {
    expect((await call(bad)).status).toBe(400)
  }
  for (const bad of [
    "",
    path,
    "/ses_demo/prompt_async",
    `${path}/sync?passive=1`,
  ]) {
    expect((await call(bad, {})).status).toBe(400)
  }
  expect((await call(`${path}/sync`, { known: [["invalid"]] })).status).toBe(
    400,
  )
  store.stop("node", "wake1")
  expect((await call("?passive=1")).status).toBe(503)
  expect(calls).toHaveLength(0)
})

test("page and sync requests keep cursor, cookies and browser headers off the node", async () => {
  const { call, calls, control } = setup()
  const response = await call(`${path}?before=m1&limit=3`, undefined, {
    authorization: "Bearer browser",
  })
  expect(await response.json()).toMatchObject({ messages: [], total: 1 })
  expect((await call(`${path}?before=absent`)).status).toBe(400)
  const sync = await call(`${path}/sync`, { known: [] })
  expect(await sync.json()).toMatchObject({
    order: [["m1", true]],
    screenOutcome: null,
  })
  expect(calls).toHaveLength(3)
  for (const request of calls) {
    expect(request).toStartWith("GET /session/ses_demo/message HTTP/1.1")
    expect(request).not.toMatch(/cookie|browser|before=|limit=|known/i)
  }
  expect(control.closed).toBe(3)
})

test("a local backfill handle never substitutes for an authorized assigned read", async () => {
  const { call, calls, control } = setup()
  control.data = [
    message,
    { ...message, info: { ...message.info, id: "m2" } },
  ]
  const first = await (await call(`${path}/sync`, { known: [], limit: 1 })).json()
  expect(first.remaining).toEqual(["m1"])
  expect(first.backfill).toBeUndefined()
  // A browser may have started the download on a different desktop.
  const want = {
    want: first.remaining,
    orderDigest: first.orderDigest,
    backfill: crypto.randomUUID(),
  }
  control.status = 404
  const missing = await call(`${path}/sync`, want)
  expect(missing.status).toBe(502)
  expect(await missing.text()).not.toContain("private transcript")
  expect(calls).toHaveLength(2)
  expect(calls[1]).not.toContain(want.backfill)
  control.approved = false
  expect((await call(`${path}/sync`, want)).ok).toBe(false)
  expect(calls).toHaveLength(2)
})

test("late assignment or session changes prevent delivery of a buffered transcript", async () => {
  const { call, control, db } = setup()
  for (const withdraw of [
    () => {
      control.generation = "wake2"
    },
    () => {
      control.approved = false
    },
    () => {
      db.deleteSession("token")
    },
  ]) {
    control.generation = "wake1"
    control.approved = true
    control.before = async () => withdraw()
    const response = await call(`${path}/sync`, { known: [] })
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain("private transcript")
  }
})

test("ambiguous failures cannot erase browser history or mix conversation data", async () => {
  const { call, control } = setup()
  control.status = 404
  expect((await call(`${path}/sync`, {})).status).toBe(502)
  control.status = 200
  for (const data of [
    [message, message],
    [null],
    {},
    [{ ...message, info: { ...message.info, sessionID: "ses_other" } }],
    [{ ...message, parts: [{ sessionID: "ses_other" }] }],
    [{ ...message, parts: [{ messageID: "m2" }] }],
  ]) {
    control.data = data
    const response = await call(`${path}/sync`, { known: [] })
    expect(response.status).toBe(502)
    expect(response.headers.get("cache-control")).toBe("no-store")
  }
})

test("a sandbox is excluded from history even after it stops", async () => {
  const { call, calls, control, db } = setup()
  db.createSandboxThread({
    id: "box",
    userId: "alice",
    sessionId: "ses_demo",
    profileId: null,
    profile: "{}",
    container: "box",
    network: "net",
    tokenHash: "hash",
    state: "destroyed",
    createdAt: 1,
    expiresAt: 2,
    lastActiveAt: 1,
  })
  expect((await call(path)).status).toBe(403)
  expect(calls).toHaveLength(0)
  control.data = [{ id: "ses_demo" }]
  expect((await call("")).status).toBe(502)
  control.data = { ses_demo: { type: "idle" } }
  expect((await call("/status")).status).toBe(502)
})

test("history concurrency is bounded and capacity returns after failure", async () => {
  const { call, control } = setup()
  const gate = Promise.withResolvers<void>()
  const full = Promise.withResolvers<void>()
  let count = 0
  control.before = async () => {
    if (++count === 4) full.resolve()
    await gate.promise
  }
  control.status = 503
  const requests = Array.from({ length: 4 }, () => call(path))
  await full.promise
  try {
    expect((await call(path)).status).toBe(503)
  } finally {
    gate.resolve()
  }
  for (const result of await Promise.all(requests))
    expect(result.status).toBe(502)
  control.status = 200
  expect((await call(path)).status).toBe(200)
})

test("malformed session metadata, roles and parts cannot replace cached state", async () => {
  const { control, call } = setup()
  for (const row of [
    { title: 42 },
    { parentID: [] },
    { time: { created: "yesterday" } },
  ]) {
    control.data = [{ id: "ses_demo", ...row }]
    expect((await call("")).status).toBe(502)
  }
  for (const row of [
    { ...message, info: { ...message.info, role: null } },
    { ...message, parts: [{}] },
    { ...message, parts: [{ type: "text", text: {} }] },
  ]) {
    control.data = [row]
    expect((await call(`${path}/sync`, { known: [] })).status).toBe(502)
  }
  control.data = []
  control.extraHeaders = "Content-Range: bytes 1-2/40\r\n"
  expect((await call(`${path}/sync`, { known: [] })).status).toBe(502)
})

test("an authenticated node read can outlive the listener idle timeout", async () => {
  const { control, call } = setup(1)
  control.before = async () => {
    await Bun.sleep(1500)
  }
  expect(await (await call(path)).json()).toEqual([message])
})
