import { expect, test } from "bun:test"
import { join } from "node:path"
import { reserveHookRun } from "../plugin-hook-policy"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopFleet } from "./fleet"
import { assignedLifecycleHook, type HookApproval } from "./lifecycle-hooks"
import { installPage, pageManifest } from "./page-test-support"
import { type PageHook, submitPageHook } from "./service-http"
import { desktopEntry, type NodeFixture, startNode } from "./ssh-test-support"

const endpoint = "/events/login"
const credentials = { token: "a".repeat(64), ownerToken: "b".repeat(64) }
const login = { event: "user.login", endpoint }

function setup(
  event: HookApproval["event"] = "user.login",
  overrides: object = {},
  id = `hook-${crypto.randomUUID()}`,
) {
  const instance = fixture()
  const { db, placement, store } = instance
  account(db, "alice")
  personalMemory(db)
  const { installId, frameRevision, pluginId } = installPage(
    db,
    {
      ...pageManifest,
      id,
      hooks: [{ event, endpoint }],
      ...overrides,
    },
    id,
  )
  const state = {
    wakes: 0,
    writes: [] as PageHook[],
    route: true,
    duringWake: () => {},
    beforeWrite: () => {},
    afterWrite: () => {},
  }
  const grant: HookApproval = {
    owner: "alice",
    generation: placement.generation,
    revision: 0,
    installId,
    frameRevision,
    pluginId,
    event,
    endpoint,
    wake: true,
    expiresAt: Date.now() + 90000,
    current: () => true,
    server: () => credentials,
  }
  const fleet: Parameters<typeof assignedLifecycleHook>[1] = {
    hasService: (_, service) => service === "page" && state.route,
    generationFor: () => placement.generation,
    coordinator: {
      start() {
        throw Error("unexpected resume")
      },
      async ensure() {
        state.wakes++
        if (
          store.activeByGeneration(placement.generation)?.observed !== "running"
        )
          store.started("node", placement.generation)
        state.duringWake()
      },
      async pageHook(_, current, signal, delivery) {
        state.beforeWrite()
        if (!current() || signal.aborted) throw Error("revoked")
        state.writes.push(delivery)
        state.afterWrite()
      },
    },
  }
  const issue = () => assignedLifecycleHook(db, fleet, grant)
  const send = () => issue()(AbortSignal.timeout(10000))
  return { ...instance, grant, state, fleet, issue, send }
}

test("one login grant sends one fixed event even across concurrent calls", async () => {
  const { state, grant, issue, close } = setup()
  try {
    const send = issue()
    grant.endpoint = "/changed"
    const signal = AbortSignal.timeout(1000)
    expect(await Promise.all([send(signal), send(signal)])).toEqual([
      "acknowledged",
      "skipped",
    ])
    expect(state.wakes).toBe(1)
    expect(state.writes).toHaveLength(1)
    const { body, ...route } = state.writes[0]
    expect(route).toEqual({ ...credentials, path: endpoint })
    expect(JSON.parse(body)).toEqual({
      event: "user.login",
      pluginId: grant.pluginId,
      presence: { online: false, connections: 0, graceMs: 60000 },
      at: expect.any(Number),
    })
  } finally {
    close()
  }
})

test("only login and online may prepare a cold desktop with wake authority", async () => {
  for (const event of [
    "user.online",
    "user.offline",
    "user.logout",
    "plugin.enable",
    "plugin.configChanged",
    "plugin.disable",
    "desktop.stop",
    "desktop.start",
  ] as const) {
    const { state, store, placement, send, close } = setup(event)
    try {
      if (event === "user.online") {
        expect(await send()).toBe("acknowledged")
        expect(state.wakes).toBe(1)
      } else {
        expect(await send()).toBe("skipped")
        if (
          store.activeByGeneration(placement.generation)?.observed !== "running"
        )
          store.started("node", placement.generation)
        expect(await send()).toBe("acknowledged")
        expect(state.wakes).toBe(0)
      }
      expect(state.writes).toHaveLength(1)
    } finally {
      close()
    }
  }
})

test("unreviewed destinations, missing inventory and invalid authority stay cold", async () => {
  const { state, grant, send, issue, close } = setup()
  try {
    const valid = { ...grant }
    for (const changes of [
      { wake: false },
      { expiresAt: 0 },
      { expiresAt: Date.now() + 400000 },
      { installId: "other" },
      { frameRevision: "0".repeat(32) },
      { revision: 3 },
      { generation: "other" },
      { owner: "bob" },
      { endpoint: "/unreviewed" },
      { event: "session.idle" },
      { current: () => false },
      {
        current: () => {
          throw Error("offline")
        },
      },
    ]) {
      Object.assign(grant, valid, changes)
      expect(await send()).toBe("skipped")
    }
    Object.assign(grant, valid)
    expect(await issue()(AbortSignal.abort())).toBe("skipped")
    state.route = false
    expect(await send()).toBe("skipped")
    expect(state.wakes).toBe(0)
    expect(state.writes).toHaveLength(0)
  } finally {
    close()
  }
})

test("public, Worker, mixed, duplicate and unsafe declarations cannot wake", async () => {
  for (const overrides of [
    { dashboard: { pages: { entry: "main.ts", public: true } } },
    { dashboard: { pages: { entry: "main.ts", publicRoutes: [] } } },
    { worker: {} },
    { hooks: [login, login] },
    { hooks: [{ ...login, script: "blocked" }] },
    { hooks: [{ ...login, run: "prompt" }] },
    { hooks: [{ ...login, endpoint: "/../admin" }] },
  ]) {
    const { state, grant, send, close } = setup("user.login", overrides)
    try {
      grant.endpoint = overrides.hooks?.[0]?.endpoint ?? endpoint
      expect(await send()).toBe("skipped")
      expect(state.wakes).toBe(0)
    } finally {
      close()
    }
  }
})

test("installation replacement during wake blocks submission", async () => {
  const { db, state, grant, send, close } = setup()
  try {
    state.duringWake = () => {
      db.setInstalledPluginEnabled("alice", grant.pluginId, false)
      db.setInstalledPluginEnabled("alice", grant.pluginId, true)
    }
    expect(await send()).toBe("skipped")
    expect(state.wakes).toBe(1)
    expect(state.writes).toHaveLength(0)
  } finally {
    close()
  }
})

test("only wake-authorized login and online reconcile a stale running observation", async () => {
  for (const event of ["user.login", "user.online"] as const) {
    const { store, placement, state, grant, send, close } = setup(event)
    try {
      store.started("node", placement.generation)
      state.duringWake = () => {
        throw Error("cannot restore the missing container")
      }
      expect(await send()).toBe("skipped")
      expect(state.writes).toHaveLength(0)
      expect(state.wakes).toBe(1)
      grant.wake = false
      grant.server = () => null
      expect(await send()).toBe("skipped")
      expect(state.wakes).toBe(1)
    } finally {
      close()
    }
  }
})

test("server replacement with the same credentials fences a write or its receipt", async () => {
  for (const phase of ["beforeWrite", "afterWrite"] as const) {
    const { state, grant, issue, close } = setup()
    try {
      let server = { ...credentials }
      grant.server = () => server
      state[phase] = () => {
        server = { ...credentials }
      }
      const post = issue()
      const signal = AbortSignal.timeout(1000)
      expect(await post(signal)).toBe("uncertain")
      expect(await post(signal)).toBe("skipped")
      expect(state.writes).toHaveLength(phase === "beforeWrite" ? 0 : 1)
    } finally {
      close()
    }
  }
})

test("a missing server, rotated tokens and lost receipts never produce a replay", async () => {
  const { state, grant, send, issue, close } = setup()
  try {
    grant.server = () => null
    expect(await send()).toBe("skipped")
    const server = { ...credentials }
    grant.server = () => server
    state.beforeWrite = () => {
      server.token = "d".repeat(64)
    }
    expect(await send()).toBe("uncertain")
    expect(state.writes).toHaveLength(0)
    state.afterWrite = () => {
      throw Error("lost receipt")
    }
    const post = issue()
    const signal = AbortSignal.timeout(1000)
    expect(await post(signal)).toBe("uncertain")
    expect(await post(signal)).toBe("skipped")
    expect(state.writes).toHaveLength(1)
  } finally {
    close()
  }
})

test("local and assigned runs share two slots per event and twenty daily attempts", async () => {
  const { state, grant, send, close } = setup()
  const first = reserveHookRun("alice", grant.pluginId, "user.login")
  const second = reserveHookRun("alice", grant.pluginId, "user.login")
  try {
    expect(first).toBeFunction()
    expect(second).toBeFunction()
    expect(await send()).toBe("limited")
    expect(state.wakes).toBe(0)
  } finally {
    first?.()
    second?.()
    close()
  }
  const capOwner = crypto.randomUUID()
  for (let i = 0; i < 20; i++) {
    const release = reserveHookRun(capOwner, "test", "user.login")
    expect(release).toBeFunction()
    release?.()
  }
  expect(reserveHookRun(capOwner, "test", "user.logout")).toBeNull()
})

test("an early 204 or redirect cannot acknowledge delivery", async () => {
  for (const status of ["204 No Content", "307 Temporary Redirect"]) {
    const started = Promise.withResolvers<void>()
    let closed = false
    let written = ""
    await expect(
      submitPageHook(
        {
          async write(bytes) {
            written += Buffer.from(bytes).toString()
            if (status.startsWith("204")) {
              started.resolve()
              await Bun.sleep(30)
            } else if (written.endsWith("{}")) {
              setTimeout(() => started.resolve(), 0)
            }
          },
          async read() {
            await started.promise
            return Buffer.from(
              `HTTP/1.1 ${status}\r\nLocation: /other\r\nConnection: close\r\n\r\n`,
            )
          },
          close() {
            closed = true
          },
        },
        AbortSignal.timeout(1000),
        () => true,
        { ...credentials, path: endpoint, body: "{}" },
      ),
    ).rejects.toThrow()
    expect(closed).toBe(true)
    if (status.startsWith("307")) expect(written.endsWith("{}")).toBe(true)
  }
})

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "login resumes an assigned desktop and delivers only to the approved SSH page server",
  async () => {
    const { db, store, placement, grant, close } = setup(
      "user.login",
      {},
      "report",
    )
    let host: NodeFixture | undefined
    try {
      host = await startNode(placement, "hook")
      const entry = desktopEntry(placement, host)
      Object.assign(entry.grants[0].services, { page: join(host.dir, "page") })
      const fleet = desktopFleet(store, [entry], () => "fixturehook")
      const target = { owner: grant.owner, generation: placement.generation }
      try {
        await fleet.coordinator.ensure(target)
        await fleet.coordinator.sleep(target, 0)
        grant.revision = 1
        grant.server = (revision) => (revision === 2 ? credentials : null)
        const post = assignedLifecycleHook(db, fleet, grant)
        expect(await post(AbortSignal.timeout(30000))).toBe("acknowledged")
        expect(store.activeByGeneration(placement.generation)?.revision).toBe(2)
        expect(await post(AbortSignal.timeout(1000))).toBe("skipped")
      } finally {
        await fleet.coordinator.shutdown()
      }
    } finally {
      await host?.close()
      close()
    }
  },
  120000,
)
