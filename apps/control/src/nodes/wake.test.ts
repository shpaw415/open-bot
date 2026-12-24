import { afterEach, expect, test } from "bun:test"
import { createServer } from "../server"
import { desktopCoordinator } from "./coordinator"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"
import { parseCommand, type State } from "./protocol"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function setup(power = false, progress = false) {
  const f = fixture()
  const { db, store } = f
  const login = account(db, "alice", "first")
  account(db, "alice", "second")
  account(db, "bob")
  personalMemory(db)
  const actions: string[] = []
  const probes: string[] = []
  const control = {
    selected: "wake1" as string | null,
    approved: true,
    allowed: true,
    observe: () => {},
    validForMs: 1200,
    powerAllowed: true,
    loseSleep: false,
    state: "stopped" as State,
    fail: false,
    beforeProbe: async () => {},
  }
  const policy: Parameters<typeof desktopCoordinator>[1] = {
    approved: () => control.approved,
    lifecycle: () => async (line) => {
      const { action } = parseCommand(line)
      actions.push(action)
      if (action === "wake") control.state = "running"
      if (action === "stop" || action === "sleep") control.state = "stopped"
      if (action === "sleep" && control.loseSleep)
        throw Error("node unreachable")
      return `${line} ${control.state}\n`
    },
    password: () => "fixture",
    routes: {
      async open({ service }) {
        probes.push(service)
        if (service === "memory") await control.beforeProbe()
        if (control.fail) throw new Error("private node failure")
        const chunks = [
          Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
        ]
        return {
          read: async () => chunks.shift() ?? null,
          write: async () => {},
          close() {},
        }
      },
      shutdown() {},
    },
  }
  const client = desktopCoordinator(store, policy)
  const pilot = desktopHistory(db, client, () => control.selected, {
    progress: progress
      ? {
          select: (owner, token) =>
            owner === "alice" &&
            token === login.sessionTokenHash &&
            control.allowed
              ? "waiting"
              : null,
          source: {
            db,
            read: (owner, generation) => {
              control.observe()
              return owner === "alice" && generation === "waiting"
                ? {
                    stage: "provisioning",
                    validForMs: control.validForMs,
                    private: "redacted",
                  }
                : null
            },
          },
        }
      : undefined,
    power: power
      ? ({ owner, generation, tokenHash }) =>
          control.powerAllowed &&
          owner === "alice" &&
          generation === "wake1" &&
          tokenHash === login.sessionTokenHash
      : undefined,
    wake: ({ owner, generation, tokenHash }) =>
      control.allowed &&
      owner === "alice" &&
      generation === "wake1" &&
      tokenHash === login.sessionTokenHash,
    memory: true,
  })
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    historyPilot: pilot,
  })
  cleanup.push(async () => {
    await server.stop(true)
    pilot.hub.forget("alice")
    await client.shutdown()
    f.close()
  })
  const origin = `http://127.0.0.1:${server.port}`
  const headers = { origin, cookie: "ob_session=first" }
  const get = (path = "/api/desktop") => fetch(origin + path, { headers })
  const start = (options: RequestInit = {}, path = "/api/desktop/start") =>
    fetch(origin + path, { method: "POST", headers, ...options })
  const status = async () => {
    const r = await get()
    expect(r.headers.get("cache-control")).toBe("no-store")
    return r.json()
  }
  return {
    ...f,
    login,
    policy,
    control,
    actions,
    probes,
    client,
    pilot,
    headers,
    start,
    status,
    get,
    origin,
  }
}

test("a queued desktop observation belongs to one login and never grants wake or service access", async () => {
  const {
    control,
    store,
    status,
    actions,
    probes,
    get,
    start,
    origin,
    headers,
    pilot,
    db,
  } = setup(true, true)
  expect(await status()).toEqual({ phase: "sleeping" })
  control.selected = null
  store.stop("node", "wake1")
  store.removed("node", "wake1")
  expect(await status()).toEqual({
    phase: "starting",
    provisioning: { stage: "provisioning", validForMs: 1200 },
  })
  for (const extra of [
    { cookie: "ob_session=bob" },
    { cookie: "ob_session=second" },
    { origin: "https://other.test" },
  ]) {
    expect(
      (
        await fetch(`${origin}/api/desktop`, {
          headers: { ...headers, ...extra },
        })
      ).status,
    ).toBe(403)
  }
  expect((await get("/api/desktop?generation=waiting")).status).toBe(403)
  expect((await (await get("/api/me")).json()).desktop).toBe("sleeping")
  expect(pilot.wake?.readyGeneration("alice")).toBeNull()
  expect((await start()).status).toBe(403)
  expect((await start({}, "/api/desktop/stop")).status).toBe(403)
  for (const value of [0, 15001, 1.2]) {
    control.validForMs = value
    expect((await get()).status).toBe(403)
  }
  control.validForMs = 500
  control.observe = () => {
    control.allowed = false
  }
  expect((await get()).status).toBe(403)
  control.allowed = true
  control.observe = () => {
    db.deleteSession("first")
  }
  expect((await get()).status).toBe(403)
  expect(actions).toEqual([])
  expect(probes).toEqual([])
})

test("dashboard starts and recovery share one job, with passive polls through the last probe", async () => {
  const {
    control,
    actions,
    probes,
    client,
    pilot,
    placement,
    status,
    start,
    get,
  } = setup()
  const probing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  control.beforeProbe = () => {
    probing.resolve()
    return release.promise
  }
  try {
    expect(await status()).toEqual({ phase: "sleeping" })
    expect((await (await get("/api/me")).json()).desktop).toBe("sleeping")
    expect((await (await get("/api/viking/health")).json()).status).toBe(
      "asleep",
    )
    expect(actions).toEqual([])
    expect(await (await start()).json()).toEqual({ phase: "starting" })
    const pass = client.reconcile()
    await probing.promise
    expect(await status()).toEqual({ phase: "starting" })
    expect((await (await get("/api/me")).json()).desktop).toBe("starting")
    expect((await (await get("/api/viking/health")).json()).status).toBe(
      "starting",
    )
    expect((await get("/api/opencode/session")).status).toBe(503)
    expect(pilot.wake?.readyGeneration("alice")).toBeNull()
    expect(await (await start()).json()).toEqual({ phase: "starting" })
    release.resolve()
    expect(await pass).toEqual({
      ready: 1,
      sleeping: 0,
      stopped: 0,
      unresolved: 0,
    })
    expect(await status()).toEqual({ phase: "running" })
    expect((await (await get("/api/me")).json()).desktop).toBe("running")
    expect(pilot.wake?.readyGeneration("alice")).toBe(placement.generation)
    expect(await (await start()).json()).toEqual({ phase: "running" })
    expect(probes).toEqual(["chat", "screen", "memory"])
    expect(actions).toEqual(["inspect", "wake"])
  } finally {
    release.resolve()
  }
})

test("a failed probe requires a fresh check and never leaks node diagnostics or replays wake", async () => {
  const {
    client,
    placement,
    control,
    actions,
    status,
    start,
    store,
    policy,
    pilot,
  } = setup()
  control.fail = true
  await expect(client.ensure(placement)).rejects.toThrow()
  expect(store.activeByGeneration("wake1")?.observed).toBe("running")
  expect(await status()).toEqual({
    phase: "sleeping",
    error: "Assigned desktop could not start. Try again.",
  })
  expect(pilot.wake?.readyGeneration("alice")).toBeNull()
  control.fail = false
  const release = Promise.withResolvers<void>()
  control.beforeProbe = () => release.promise
  try {
    expect(await (await start()).json()).toEqual({ phase: "starting" })
    const retry = client.ensure(placement)
    release.resolve()
    await retry
  } finally {
    release.resolve()
  }
  expect(await status()).toEqual({ phase: "running" })
  expect(actions).toEqual(["inspect", "wake", "inspect"])
  control.approved = false
  expect(pilot.wake?.readyGeneration("alice")).toBeNull()
  control.approved = true
  expect(await status()).toEqual({ phase: "sleeping" })
  await client.ensure(placement)
  await client.shutdown()
  expect((await start()).status).toBe(503)
  const restarted = desktopCoordinator(store, policy)
  expect(restarted.status(placement)).toEqual({ phase: "sleeping" })
  await restarted.shutdown()
})

test("only an approved personal login can request an empty same-origin Start", async () => {
  const { db, control, actions, start, headers, get } = setup()
  const invalidHeaders: Record<string, string>[] = [
    { origin: "https://other.test" },
    { authorization: "Bearer other" },
    { "sec-fetch-site": "cross-site" },
    { cookie: "ob_session=second" },
    { cookie: "ob_session=bob" },
  ]
  for (const extra of invalidHeaders) {
    expect((await start({ headers: { ...headers, ...extra } })).status).toBe(
      403,
    )
  }
  expect((await start({ headers: { origin: headers.origin } })).status).toBe(
    401,
  )
  expect((await start({ headers: { cookie: headers.cookie } })).status).toBe(
    403,
  )
  expect(
    (
      await start({
        headers: { ...headers, "content-type": "application/json" },
        body: "{}",
      })
    ).status,
  ).toBe(403)
  for (const path of [
    "/api/desktop/start?generation=wake1",
    "/api/desktop/stop",
    "/api/desktop/reset",
    "/api/threads/ses_demo/screen",
    "/api/desktop",
  ]) {
    expect((await start({}, path)).status).toBe(403)
  }
  expect((await get("/desktop/view/abc")).status).toBe(403)
  expect((await get("/api/desktop/start")).status).toBe(403)
  control.allowed = false
  expect((await start()).status).toBe(403)
  control.allowed = true
  control.approved = false
  expect((await start()).status).toBe(503)
  control.approved = true
  control.selected = null
  expect((await start()).status).toBe(403)
  control.selected = "wake1"
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect((await start()).status).toBe(403)
  db.deleteSession("first")
  expect((await start()).status).toBe(401)
  expect(actions).toEqual([])
})

test("terminal stop fences late readiness even when a login disappears after admission", async () => {
  const { db, control, start, client, placement, pilot, actions } = setup()
  const probing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  control.beforeProbe = () => {
    probing.resolve()
    return release.promise
  }
  try {
    expect((await start()).status).toBe(200)
    await probing.promise
    const job = client.ensure(placement)
    db.deleteSession("first")
    expect((await start()).status).toBe(401)
    await client.stop(placement)
    release.resolve()
    await expect(job).rejects.toThrow()
    expect(pilot.wake?.readyGeneration("alice")).toBeNull()
    expect(() => client.start(placement)).toThrow()
    expect(actions).toEqual(["inspect", "wake", "stop"])
  } finally {
    release.resolve()
  }
})

test("passive memory health still requires the selected approved memory volume", async () => {
  const { get, control, store, request, probes, actions } = setup()
  const unavailable = async () => {
    const response = await get("/api/viking/health")
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      ok: false,
      error: "memory_unavailable",
    })
  }
  control.approved = false
  await unavailable()
  control.approved = true
  control.selected = "wake2"
  await unavailable()
  store.stop("node", "wake1")
  store.removed("node", "wake1")
  store.reserve(
    { ...request, generation: "wake2", volumes: ["home", "local"] },
    ["node"],
  )
  await unavailable()
  expect(probes).toEqual([])
  expect(actions).toEqual([])
})

test("admission rechecks login, selection and wake approval after reading the body", async () => {
  const { db, control, pilot, actions, origin, headers, login } = setup()
  if (!pilot.wake) throw new Error("missing wake pilot")
  const url = new URL("/api/desktop/start", origin)
  for (const revoke of [
    () => {
      control.selected = null
    },
    () => {
      control.allowed = false
    },
    () => db.deleteSession("first"),
  ]) {
    control.selected = "wake1"
    control.allowed = true
    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const req = new Request(url, {
      method: "POST",
      headers: { ...headers, host: url.host },
      body: stream.readable,
    })
    const response = pilot.wake.serve(
      req,
      url,
      login.sessionTokenHash,
      Number(url.port),
    )
    expect(stream.readable.locked).toBeTrue()
    revoke()
    await stream.writable.close()
    expect((await response).status).toBe(403)
  }
  expect(actions).toEqual([])
})

test("sleep needs its own approval and invalidates streams even across a full resume", async () => {
  const {
    control,
    start,
    headers,
    client,
    placement,
    store,
    status,
    actions,
    get,
  } = setup(true)
  await client.ensure(placement)
  const old = client.history(placement, () => true)
  expect(old?.current()).toBeTrue()
  const sleep = (options: RequestInit = {}) =>
    start(options, "/api/desktop/stop")
  expect(
    (await sleep({ headers: { ...headers, cookie: "ob_session=second" } }))
      .status,
  ).toBe(403)
  expect(
    (await sleep({ headers: { ...headers, origin: "https://other.test" } }))
      .status,
  ).toBe(403)
  control.powerAllowed = false
  expect((await sleep()).status).toBe(403)
  expect(old?.current()).toBeTrue()
  control.powerAllowed = true
  expect(await (await sleep()).json()).toEqual({ phase: "sleeping" })
  expect(await status()).toEqual({ phase: "sleeping" })
  expect((await (await get("/api/viking/health")).json()).status).toBe("asleep")
  expect(store.active()[0]).toMatchObject({
    desired: "sleeping",
    observed: "sleeping",
    revision: 1,
  })
  expect(old?.current()).toBeFalse()
  await expect(client.ensure(placement)).rejects.toThrow()
  expect(() => client.start(placement)).toThrow()
  control.powerAllowed = false
  expect((await start()).status).toBe(403)
  control.powerAllowed = true
  control.allowed = false
  expect((await start()).status).toBe(403)
  control.allowed = true
  expect(await (await start()).json()).toEqual({ phase: "starting" })
  expect(await status()).toEqual({ phase: "running" })
  expect(old?.current()).toBeFalse()
  expect(actions).toEqual(["inspect", "wake", "sleep", "wake"])
  expect(store.active()[0]).toMatchObject({
    desired: "running",
    observed: "running",
    revision: 2,
  })
})

test("unconfirmed sleep survives a lost reply and blocks Start until recovery", async () => {
  const { control, start, client, actions, status, placement } = setup(true)
  await client.ensure(placement)
  control.loseSleep = true
  expect((await start({}, "/api/desktop/stop")).status).toBe(503)
  expect((await status()).error).toBeTruthy()
  expect((await start()).status).toBe(503)
  control.loseSleep = false
  expect((await client.reconcile()).sleeping).toBe(1)
  expect(await status()).toEqual({ phase: "sleeping" })
  expect(actions).toEqual(["inspect", "wake", "sleep", "sleep"])
})
