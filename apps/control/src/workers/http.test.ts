import { expect, spyOn, test } from "bun:test"
import { createConnection } from "node:net"
import { serializePlugins } from "../pack-plugin-state"
import { sha256 } from "../passwords"
import { stopPluginDatabases } from "../plugin-db"
import { fixture, input, required, user } from "./fixtures.test-support"
import { workerHttp } from "./http"
import {
  cookie,
  harness,
  headers,
  management,
  origin,
  otherCookie,
  path,
  ref,
} from "./listener.test-support"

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
      { cookie: otherCookie },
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
        expect(receipt).not.toHaveProperty("commitMs")
        const write = required(h.audit.recent().at(-1))
        expect(write.starts).toBe(placement === "shared" ? 1 : 2)
        expect(write.startupMs).toBeGreaterThan(0)
        expect(required(write.commitMs)).toBeGreaterThanOrEqual(0)
        expect(required(write.fanoutMs)).toBeGreaterThanOrEqual(0)
        expect(await (await h.send(secret)).json()).toEqual(receipt)
        const replay = required(h.audit.recent().at(-1))
        expect(replay.starts).toBe(0)
        expect(replay.commitMs).toBeUndefined()
        expect(replay.fanoutMs).toBeUndefined()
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

for (const change of ["grant", "placement"])
  test(`${change} replacement while a request body is streaming cannot transfer an order`, async () => {
    const h = harness()
    try {
      const first = await h.activate()
      const { secret } = await h.run({ op: "rotate", target: ref(first) })
      const current = await h.intake()
      const target = ref(current),
        provider = required(current.route?.providers[0])
      await h.run({ op: "bind", target, provider })
      const grant = required((await h.intake()).route?.grant).id
      if (change === "placement")
        await h.run({ op: "share", target, provider, grant })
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
      if (change === "placement") {
        await h.run({
          op: "drain",
          target,
          connection: required((await h.intake()).placement).id,
        })
        await h.run({ op: "share", target, provider, grant })
      } else {
        await h.run({ op: "revoke", target, grant })
        await h.run({ op: "bind", target, provider })
      }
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

test("a closed listener refuses owner commands, queued mutations and authenticated orders", async () => {
  const h = harness()
  const release = Promise.withResolvers<void>()
  try {
    const first = await h.activate()
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    const current = await h.intake()
    const target = ref(current)
    const lock = serializePlugins(user, () => release.promise)
    const rotation = h.service.rotate({ user, ...target }, null)
    await h.service.shutdown()
    release.resolve()
    await lock
    await expect(rotation).rejects.toThrow()
    const row = required(h.db.installedPlugin(user, target.plugin))
    expect(h.db.workers.deployment(row.id)?.endpointDigest).toBe(sha256(secret))
    expect((await h.request(management, { headers: { cookie } })).status).toBe(
      404,
    )
    expect((await h.post({ op: "clear", target })).status).toBe(404)
    expect((await h.send(secret)).status).toBe(404)
  } finally {
    release.resolve()
    await h.cleanup()
  }
})

test("the audit bounds retention and excludes credentials, guest data and untrusted identity", async () => {
  const h = harness()
  try {
    const first = await h.activate()
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    const current = await h.intake()
    const target = ref(current)
    await h.run({
      op: "bind",
      target,
      provider: required(current.route?.providers[0]),
    })
    const grant = required((await h.intake()).route?.grant).id
    const sentinel = "sensitive-guest-data"
    const result = await h.send(secret, { id: sentinel, amount: 1 }, path, {
      "x-open-bot-event-id": sentinel,
    })
    expect(result.status).toBe(503)
    const records = h.audit.recent()
    expect(records.find((e) => e.operation === "bind")?.grant).toBe(
      sha256(grant),
    )
    const last = required(records.at(-1))
    expect(last).toMatchObject({
      trigger: "order",
      status: 503,
      grant: sha256(grant),
      deployment: sha256(target.revision),
      depth: 1,
    })
    for (const value of [grant, secret, cookie, sentinel, target.revision])
      expect(JSON.stringify(records)).not.toContain(value)
    last.status = 200
    expect(h.audit.recent().at(-1)?.status).toBe(503)
    for (let i = 0; i < 256; i++)
      expect((await h.request(path)).status).toBe(404)
    const recent = h.audit.recent()
    expect(recent).toHaveLength(256)
    expect(new Set(recent.map((e) => e.id)).size).toBe(256)
    expect(
      recent.every((e) => e.status === 404 && !e.grant && !e.deployment),
    ).toBe(true)
  } finally {
    await h.cleanup()
  }
})
