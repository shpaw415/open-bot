import { expect, spyOn, test } from "bun:test"
import { createConnection } from "node:net"
import { join } from "node:path"
import type {
  WorkerOverview,
  WorkerStatus,
} from "../../../../packages/plugin-kit/src/worker-pilot"
import * as docker from "../docker"
import { serializePlugins } from "../pack-plugin-state"
import { sha256 } from "../passwords"
import {
  pluginDbRoot,
  setPluginDbRootForTests,
  stopPluginDatabases,
} from "../plugin-db"
import * as pages from "../plugin-pages"
import { createServer } from "../server"
import { fixture, input, required, setup, user } from "./fixtures.test-support"
import { workerHttp } from "./http"

const origin = "https://pilot.example.test"
const management = "/api/worker-pilot"
const path = "/worker-hooks/v1/alice/order-intake/orders"
const cookie = "ob_session=owner"
const headers = { host: "pilot.example.test", "x-forwarded-proto": "https" }
const ref = (s: WorkerStatus) => ({ plugin: s.plugin, revision: s.revision })

function harness(enabled = true) {
  const { db, service, close, dir } = setup()
  const previous = pluginDbRoot()
  setPluginDbRootForTests(join(dir, "plugin-db"))
  const spies = [
    spyOn(db, "touchDesktop"),
    spyOn(docker, "startDesktop").mockRejectedValue(
      Error("unexpected desktop"),
    ),
    spyOn(docker, "opencodeExec").mockRejectedValue(Error("unexpected exec")),
    spyOn(pages, "wakeDesktopForPage").mockRejectedValue(
      Error("unexpected page"),
    ),
  ]
  db.createUser({
    ...required(db.userById(user)),
    id: "bob",
    email: "bob@invalid",
  })
  for (const [actor, token] of [
    [user, "owner"],
    ["bob", "other"],
  ]) {
    db.createSession({
      id: token,
      userId: actor,
      tokenHash: sha256(token),
      expiresAt: Date.now() + 60000,
    })
  }
  const hub = new Proxy({}, { get: () => () => {} })
  const server = createServer(db, {} as never, "127.0.0.1", hub as never, {
    port: 0,
    workerPilot: enabled
      ? { owner: user, origin, proxyIp: "127.0.0.1", service }
      : undefined,
  })
  const base = `http://127.0.0.1:${server.port}`
  async function request(route: string, init: RequestInit = {}) {
    const res = await fetch(base + route, {
      ...init,
      headers: { ...headers, "x-original-uri": route, ...init.headers },
      redirect: "manual",
    })
    expect(res.headers.get("cache-control")).toBe("no-store")
    return res
  }
  const post = (action: unknown, extra: Record<string, string> = {}) =>
    request(management, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json", ...extra },
      body: JSON.stringify({ confirmed: true, action }),
    })
  async function run(action: unknown) {
    const res = await post(action)
    const value = await res.json()
    expect(res.status, JSON.stringify(action)).toBe(200)
    return value
  }
  async function state(): Promise<WorkerOverview> {
    const res = await request(management, { headers: { cookie } })
    expect(res.status).toBe(200)
    return res.json()
  }
  async function activate() {
    for (const kind of ["intake", "ledger"]) fixture(db, kind).stage()
    const info = await state()
    expect(info.staged.length).toBe(2)
    for (const candidate of info.staged) {
      const operationId = crypto.randomUUID()
      expect(
        (await run({ op: "activate", candidate, operationId })).state,
      ).toBe("running")
      let status = "running"
      for (let i = 0; i < 30 && status === "running"; i++) {
        status = (await run({ op: "progress", operationId })).state
        if (status === "running") await Bun.sleep(5)
      }
      expect(status).toBe("completed")
    }
    return intake()
  }
  const intake = async () =>
    required((await state()).installed.find((s) => s.route))
  const send = (
    secret: string,
    order: unknown = input,
    route = path,
    extra: Record<string, string> = {},
  ) =>
    request(route, {
      method: "POST",
      body: JSON.stringify(order),
      headers: {
        "content-type": "application/json",
        "x-open-bot-worker-secret": secret,
        "x-open-bot-event-id": "event-1",
        ...extra,
      },
    })
  async function cleanup() {
    server.stop(true)
    stopPluginDatabases()
    setPluginDbRootForTests(previous)
    const calls = spies.map((s) => s.mock.calls.length)
    for (const spy of spies) spy.mockRestore()
    await close()
    expect(calls).toEqual([0, 0, 0, 0])
  }
  return {
    request,
    post,
    run,
    state,
    intake,
    activate,
    send,
    db,
    cleanup,
    service,
    port: server.port,
  }
}

test("closed pilot terminates at the listener without waking or redirecting", async () => {
  const h = harness(false)
  try {
    for (const url of [management, path, `${path}/`, "/worker-hooks/unknown"])
      expect((await h.request(url)).status).toBe(404)
  } finally {
    await h.cleanup()
  }
})

test("operator decisions require the exact owner, TLS proxy, session and CSRF protection", async () => {
  const h = harness()
  try {
    const candidate = fixture(h.db).stage()
    const action = {
      op: "activate",
      candidate,
      operationId: crypto.randomUUID(),
    }
    for (const extra of Array.of<Record<string, string>>(
      { cookie: "" },
      { cookie: "ob_session=other" },
      { authorization: "Bearer desktop" },
      { "x-open-bot-page-token": "token" },
      { "x-open-bot-desktop-handle": "handle" },
      { "x-forwarded-proto": "http" },
      { host: "other.test" },
    )) {
      expect((await h.post(action, extra)).status).toBe(404)
    }
    for (const extra of Array.of<Record<string, string>>(
      { origin: "https://evil.invalid" },
      { origin: "" },
      { "sec-fetch-site": "cross-site" },
    )) {
      expect((await h.post(action, extra)).status).toBe(403)
    }
    expect((await h.post({ ...action, user: "bob" })).status).toBe(409)
    expect((await h.state()).installed).toHaveLength(0)
    const current = await h.activate()
    const release = Promise.withResolvers<void>()
    const lock = serializePlugins(user, () => release.promise)
    const rotation = h.post({ op: "rotate", target: ref(current) })
    await Bun.sleep(20)
    h.db.deleteSession("owner")
    release.resolve()
    await lock
    expect((await rotation).status).toBe(409)
    const row = required(h.db.installedPlugin(user, current.plugin))
    expect(h.db.workers.deployment(row.id)?.endpointDigest).toBeNull()
  } finally {
    await h.cleanup()
  }
})

test("the route accepts one exact credential, refuses ambiguous input and never forwards to Bun pages", async () => {
  const h = harness()
  try {
    const first = await h.activate()
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    const current = await h.intake()
    expect(current.route?.path).toBe(path)
    expect(current.route?.secured).toBe(true)
    expect(JSON.stringify(await h.state())).not.toContain(secret)
    expect(JSON.stringify(await h.state())).not.toContain(sha256(secret))
    expect((await h.post({ op: "rotate", target: ref(first) })).status).toBe(
      409,
    )
    for (const url of [
      `${path}/`,
      `${path}?secret=bad`,
      `${path}?ob_async=1`,
      path.replace("alice", "bob"),
      path.replace("orders", "%6Frders"),
      path.replace("intake", "ledger"),
    ]) {
      expect((await h.send(secret, input, url)).status).toBe(404)
    }
    for (const extra of Array.of<Record<string, string>>(
      { cookie },
      { authorization: "Bearer wrong" },
      { "x-forwarded-proto": "http" },
      { "x-open-bot-webhook-secret": secret },
    )) {
      expect((await h.send(secret, input, path, extra)).status).toBe(404)
    }
    expect((await h.request(path)).status).toBe(404)
    expect(
      (
        await h.request(path, {
          headers: { "x-open-bot-worker-secret": secret },
        })
      ).status,
    ).toBe(405)
    const unavailable = await h.send(secret)
    expect(unavailable.status).toBe(503)
    expect(unavailable.headers.get("retry-after")).toBe("1")
    await h.run({
      op: "bind",
      target: ref(current),
      provider: required(current.route?.providers[0]),
    })
    expect(
      (await h.send(secret, input, path, { "content-type": "text/plain" }))
        .status,
    ).toBe(415)
    expect((await h.send(secret, { id: "x".repeat(8200) })).status).toBe(413)
    const next = await h.run({ op: "rotate", target: ref(current) })
    expect((await h.send(secret)).status).toBe(404)
    await h.run({ op: "clear", target: ref(await h.intake()) })
    expect((await h.send(next.secret)).status).toBe(404)
  } finally {
    await h.cleanup()
  }
})

for (const placement of ["shared", "dedicated"])
  test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
    `owner activates two ${placement} Workers, issues an authenticated order and reads only committed receipts`,
    async () => {
      const h = harness()
      try {
        const first = await h.activate()
        const { secret } = await h.run({ op: "rotate", target: ref(first) })
        const current = await h.intake()
        const target = ref(current),
          provider = required(current.route?.providers[0])
        await h.run({ op: "bind", target, provider })
        const grant = required((await h.intake()).route?.grant).id
        if (placement === "shared")
          await h.run({ op: "share", target, grant, provider })
        else
          for (const member of [target, provider])
            await h.run({ op: "dedicate", target: member })
        const before = await h.intake()
        expect(before.placement?.health).toBe("asleep")
        expect(before.placement?.peers).toHaveLength(
          placement === "shared" ? 1 : 0,
        )
        const inspect = { op: "receipts", target, grant }
        expect((await h.run(inspect)).deliveries).toEqual([])
        expect((await h.send(secret, { ...input, user: "bob" })).status).toBe(
          400,
        )
        expect(
          (await h.send(secret, input, path, { "x-open-bot-event-id": "" }))
            .status,
        ).toBe(400)
        const result = await h.send(secret)
        expect(result.status).toBe(200)
        const receipt = await result.json()
        expect(receipt.receipt).toMatch(/^[a-f0-9]{64}$/)
        expect(await (await h.send(secret)).json()).toEqual(receipt)
        expect((await h.send(secret, { ...input, amount: 8 })).status).toBe(409)
        expect((await h.intake()).placement?.health).toBe("running")
        stopPluginDatabases()
        expect((await h.run(inspect)).deliveries).toEqual([
          { ...receipt, at: expect.any(Number) },
        ])
        expect((await h.post({ op: "disconnect", target })).status).toBe(409)
        await h.run({
          op: "disconnect",
          target,
          connection: before.placement?.id,
        })
        expect((await h.intake()).placement).toBeUndefined()
        expect(
          (
            await h.send(secret, { id: "another", amount: 2 }, path, {
              "x-open-bot-event-id": "fresh",
            })
          ).status,
        ).toBe(503)
        await h.run({ op: "revoke", target, grant })
        expect((await h.post(inspect)).status).toBe(409)
        expect((await h.send(secret)).status).toBe(503)
        await h.run({
          op: "disable",
          target: provider,
          connection: (await h.state()).installed.find(
            (s) => s.plugin === provider.plugin,
          )?.placement?.id,
        })
        expect((await h.intake()).route?.providers).toEqual([])
        const disabled = required(
          (await h.state()).installed.find((s) => s.plugin === provider.plugin),
        )
        await h.run({ op: "resume", target: ref(disabled) })
        expect((await h.post({ op: "bind", target, provider })).status).toBe(
          409,
        )
      } finally {
        await h.cleanup()
      }
    },
    30000,
  )

test("a stale or malformed candidate cannot hide live controls", async () => {
  const h = harness()
  try {
    const current = await h.activate()
    fixture(h.db).stage()
    const candidate = required((await h.state()).staged[0])
    const { secret } = await h.run({ op: "rotate", target: ref(current) })
    h.db.workers.stage(user, "other", null, "invalid")
    const state = await h.state()
    expect(state.staged).toEqual([])
    expect(state.unavailable).toBe(2)
    expect(
      (
        await h.post({
          op: "activate",
          candidate,
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409)
    await h.run({ op: "clear", target: ref(await h.intake()) })
    expect((await h.send(secret)).status).toBe(404)
  } finally {
    await h.cleanup()
  }
})

test("grant replacement while a request body is streaming cannot transfer an order", async () => {
  const h = harness()
  try {
    const first = await h.activate()
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    const current = await h.intake()
    const target = ref(current),
      provider = required(current.route?.providers[0])
    await h.run({ op: "bind", target, provider })
    const grant = required((await h.intake()).route?.grant).id
    const http = workerHttp(h.db, {} as never, {
      owner: user,
      origin,
      proxyIp: "127.0.0.1",
      service: h.service,
    })
    const started = Promise.withResolvers<void>(),
      gate = Promise.withResolvers<void>()
    const req = new Request(origin + path, {
      method: "POST",
      headers: {
        ...headers,
        "x-original-uri": path,
        "x-open-bot-worker-secret": secret,
        "x-open-bot-event-id": "slow",
        "content-type": "application/json",
      },
      body: new ReadableStream({
        async pull(controller) {
          started.resolve()
          await gate.promise
          controller.enqueue(new TextEncoder().encode(JSON.stringify(input)))
          controller.close()
        },
      }),
    })
    const dispatch = spyOn(h.service, "dispatch")
    const response = http(req, new URL(req.url), "127.0.0.1", () => null)
    await started.promise
    await h.run({ op: "revoke", target, grant })
    await h.run({ op: "bind", target, provider })
    gate.resolve()
    expect((await response).status).toBe(503)
    expect(dispatch).not.toHaveBeenCalled()
    dispatch.mockRestore()
  } finally {
    await h.cleanup()
  }
})

test("raw Worker targets cannot traverse to legacy routes or the dashboard", async () => {
  const h = harness()
  try {
    for (const path of [
      "/worker-hooks/../api/auth/config",
      "/api/worker-pilot/%2e%2e/auth/config",
    ]) {
      const response = await new Promise<string>((resolve, reject) => {
        let data = ""
        const socket = createConnection(
          { host: "127.0.0.1", port: required(h.port) },
          () => {
            socket.write(
              `GET ${path} HTTP/1.1\r\nHost: pilot.example.test\r\nX-Forwarded-Proto: https\r\nX-Original-URI: ${path}\r\nConnection: close\r\n\r\n`,
            )
          },
        )
        socket.on("error", reject)
        socket.on("data", (chunk) => {
          data += chunk
        })
        socket.on("end", () => resolve(data))
      })
      expect(response).toContain("404 Not Found")
      expect(response.toLowerCase()).toContain("cache-control: no-store")
    }
  } finally {
    await h.cleanup()
  }
})

test("unauthorized probes do not spend the authenticated delivery budget", async () => {
  const h = harness()
  try {
    const first = await h.activate()
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    expect((await h.send("f".repeat(64))).status).toBe(404)
    expect(
      (await h.send(secret, input, path, { "x-original-uri": "" })).status,
    ).toBe(404)
    for (let i = 0; i < 120; i++)
      expect((await h.send(secret)).status).toBe(503)
    const limited = await h.send(secret)
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).toBe("60")
    expect((await h.send("f".repeat(64))).status).toBe(404)
    await h.run({ op: "clear", target: ref(await h.intake()) })
  } finally {
    await h.cleanup()
  }
})
