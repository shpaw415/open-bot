import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { subscribeDbChanges } from "../db-events"
import { HttpError } from "../http-error"
import {
  pluginDatabasePath,
  pluginDbRoot,
  reapWorkerLedgers,
  setPluginDbRootForTests,
  stopPluginDatabases,
  withPrivateDbRestore,
  workerLedgerId,
} from "../plugin-db"
import { workerBroker } from "./broker"
import { deploymentService } from "./deployments"
import {
  fixture,
  image,
  input,
  required,
  setup,
  signal,
  user,
} from "./fixtures.test-support"
import { controlResources } from "./resources"

type Fake = (plugin: string, value: unknown) => unknown
const ok: Fake = (plugin, value) =>
  plugin === "order-intake"
    ? { binding: "LEDGER", operation: "record", input: value }
    : { effect: "database.receipt", row: value }
async function pilot(fake: Fake | null = ok, processes?: 1 | 4) {
  const { dir, db, service, close } = setup(processes)
  const previous = pluginDbRoot()
  setPluginDbRootForTests(join(dir, "ledger"))
  const calls: string[] = []
  const notices: unknown[] = []
  const events: unknown[] = []
  const hub = {
    emit: (id: string, event: unknown) => {
      events.push({ id, event })
    },
  }
  const broker = workerBroker(
    db,
    fake
      ? {
          image,
          onChange: service.onChange,
          stopped: service.stopped,
          async dispatch(endpoint, value) {
            calls.push(endpoint.plugin)
            return fake(endpoint.plugin, value)
          },
        }
      : service,
    hub,
  )
  const accounts: (() => void)[] = []
  async function install(owner: string) {
    if (!db.userById(owner))
      db.createUser({
        ...required(db.userById(user)),
        id: owner,
        email: `${owner}@example.test`,
      })
    const intake = await service.activate(
      fixture(db, "intake", undefined, owner).stage(),
    )
    const ledger = await service.activate(
      fixture(db, "ledger", undefined, owner).stage(),
    )
    const consumer = {
      plugin: intake.pluginId,
      revision: required(intake.frameRevision),
    }
    const provider = {
      plugin: ledger.pluginId,
      revision: required(ledger.frameRevision),
    }
    const choice = {
      user: owner,
      consumer,
      provider,
      binding: "LEDGER",
      operation: "record",
      ownerConfirmed: true as const,
    }
    const request = {
      user: owner,
      consumer,
      path: "/orders",
      eventId: "event-97",
      input,
    }
    const bindings = [consumer, provider].map((e) => ({ ...e, user: owner }))
    const storage = workerLedgerId(ledger.id)
    const path = pluginDatabasePath(owner, storage)
    accounts.push(
      subscribeDbChanges(`${owner}\0${storage}`, (n) => notices.push(n)),
    )
    return { choice, request, bindings, path, ledger, intake }
  }
  return {
    db,
    service,
    broker,
    hub,
    calls,
    events,
    notices,
    install,
    async close() {
      for (const unsubscribe of accounts) unsubscribe()
      stopPluginDatabases()
      setPluginDbRootForTests(previous)
      await close()
    },
  }
}

function counts(path: string) {
  const db = new Database(path, { readonly: true })
  try {
    return db
      .query(
        "SELECT (SELECT count(*) FROM orders) AS rows, (SELECT count(*) FROM _ob_log) AS log",
      )
      .get()
  } finally {
    db.close()
  }
}

test("sixteen concurrent deliveries commit one business row, change and notification", async () => {
  const p = await pilot()
  try {
    const { choice, request, path } = await p.install(user)
    expect(p.broker.discover(user, choice.consumer)).toEqual([
      {
        provider: choice.provider,
        binding: "LEDGER",
        operation: "record",
        interface: "orders.v1",
        table: "orders",
        effect: "database.receipt",
      },
    ])
    await expect(p.broker.deliver(request, signal)).rejects.toMatchObject({
      status: 503,
    })
    p.broker.bind(choice)
    expect(await p.broker.lookup(request, signal)).toEqual({ cursor: 0 })
    const results = await Promise.all(
      Array.from({ length: 16 }, () => p.broker.deliver(request, signal)),
    )
    expect(new Set(results.map((r) => r?.receipt)).size).toBe(1)
    expect(results[0]?.receipt).toMatch(/^[a-f0-9]{64}$/)
    expect(counts(path)).toEqual({ rows: 1, log: 1 })
    expect(p.events).toHaveLength(1)
    expect(p.notices).toHaveLength(1)
    expect(p.notices[0]).toMatchObject({
      seq: 1,
      actor: "worker",
      tables: ["orders"],
    })
    expect(p.calls).toEqual(["order-intake", "order-ledger"])
    const dispatched = p.calls.length
    stopPluginDatabases()
    expect(
      await p.broker.deliver(
        { ...request, input: { amount: 2, id: "sample" } },
        signal,
      ),
    ).toEqual(results[0])
    await expect(
      p.broker.deliver({ ...request, input: { ...input, amount: 3 } }, signal),
    ).rejects.toMatchObject({ status: 409 })
    expect(p.calls.length).toBe(dispatched)
    expect(p.events).toHaveLength(1)
  } finally {
    await p.close()
  }
})

test("duplicate orders recheck authorization and the saved fingerprint after the writer settles", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const p = await pilot(async (plugin, value) => {
    started.resolve()
    await release.promise
    return ok(plugin, value)
  })
  try {
    const { choice, request, path } = await p.install(user)
    p.broker.bind(choice)
    const first = p.broker.deliver(request, signal)
    await started.promise
    let authorized = true
    const lost = p.broker.deliver(
      {
        ...request,
        ingressCheck() {
          if (!authorized) throw Error("expired")
        },
      },
      signal,
    )
    const wrong = p.broker.deliver(
      { ...request, input: { ...input, amount: 3 } },
      signal,
    )
    const other = p.broker.deliver(request, signal)
    const outcomes = Promise.allSettled([first, lost, wrong, other])
    // One waiter's deadline cannot cancel the writer or the other callers.
    await expect(p.broker.deliver(request, signal, 10)).rejects.toMatchObject({
      status: 503,
    })
    expect(await p.broker.lookup(request, signal)).toEqual({ cursor: 0 })
    authorized = false
    release.resolve()
    const results = await outcomes
    expect(results[0].status).toBe("fulfilled")
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: { status: 503 },
    })
    expect(results[2]).toMatchObject({
      status: "rejected",
      reason: { status: 409 },
    })
    expect(results[3]).toEqual(results[0])
    expect(p.calls).toEqual(["order-intake", "order-ledger"])
    expect(counts(path)).toEqual({ rows: 1, log: 1 })
  } finally {
    release.resolve()
    await p.close()
  }
})

test("a failed writer releases duplicate callers without dispatching an automatic retry", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let fail = true
  const p = await pilot(async (plugin, value) => {
    if (fail) {
      started.resolve()
      await release.promise
      throw Error("unavailable")
    }
    return ok(plugin, value)
  })
  try {
    const { choice, request, path } = await p.install(user)
    p.broker.bind(choice)
    const first = p.broker.deliver(request, signal)
    await started.promise
    const both = Promise.allSettled([first, p.broker.deliver(request, signal)])
    release.resolve()
    for (const result of await both)
      expect(result).toMatchObject({
        status: "rejected",
        reason: { status: 503 },
      })
    expect(p.calls).toEqual(["order-intake"])
    expect(counts(path)).toEqual({ rows: 0, log: 0 })
    fail = false
    expect((await p.broker.deliver(request, signal)).receipt).toHaveLength(64)
    expect(counts(path)).toEqual({ rows: 1, log: 1 })
  } finally {
    release.resolve()
    await p.close()
  }
})

test("explicit grants pin account, revision and provider across upgrades", async () => {
  const p = await pilot()
  try {
    const a = await p.install(user),
      b = await p.install("bob")
    expect(() =>
      p.broker.bind({ ...a.choice, provider: b.choice.provider }),
    ).toThrow()
    expect(() => p.broker.bind({ ...a.choice, binding: "OTHER" })).toThrow()
    expect(() =>
      p.broker.bind({ ...a.choice, provider: a.choice.consumer }),
    ).toThrow()
    const id = p.broker.bind(a.choice)
    p.broker.bind(b.choice)
    expect(p.broker.revoke("bob", id)).toBe(false)
    const [left, right] = await Promise.all([
      p.broker.deliver(a.request, signal),
      p.broker.deliver(b.request, signal),
    ])
    expect(left).not.toEqual(right)
    const upgrade = await p.service.activate(fixture(p.db, "ledger").stage())
    expect(upgrade.id).toBe(a.ledger.id)
    await expect(p.broker.lookup(a.request, signal)).rejects.toMatchObject({
      status: 503,
    })
    expect(() => p.broker.bind(a.choice)).toThrow()
    p.broker.bind({
      ...a.choice,
      provider: {
        plugin: upgrade.pluginId,
        revision: required(upgrade.frameRevision),
      },
    })
    expect(await p.broker.deliver(a.request, signal)).toEqual(left)
    expect(counts(a.path)).toEqual({ rows: 1, log: 1 })
    expect(counts(b.path)).toEqual({ rows: 1, log: 1 })
  } finally {
    await p.close()
  }
})

test("wrong path, malformed order and a guest-selected effect cannot write", async () => {
  const p = await pilot((plugin, value) =>
    plugin === "order-intake"
      ? ok(plugin, value)
      : { effect: "database.receipt", row: value, sql: "denied" },
  )
  try {
    const { choice, request, path } = await p.install(user)
    p.broker.bind(choice)
    await expect(
      p.broker.deliver({ ...request, path: "/another" }, signal),
    ).rejects.toMatchObject({ status: 503 })
    await expect(
      p.broker.deliver(
        { ...request, input: { ...input, id: "test\ud800" } },
        signal,
      ),
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      p.broker.deliver(
        { ...request, input: { ...input, user: "bob" } },
        signal,
      ),
    ).rejects.toMatchObject({ status: 400 })
    await expect(p.broker.deliver(request, signal)).rejects.toMatchObject({
      status: 503,
    })
    expect(p.calls).toEqual(["order-intake", "order-ledger"])
    expect(counts(path)).toEqual({ rows: 0, log: 0 })
    await withPrivateDbRestore(user, async () => {
      await expect(p.broker.lookup(request, signal)).rejects.toMatchObject({
        status: 503,
      })
    })
  } finally {
    await p.close()
  }
})

test("revoking and regranting the same pair fences pending calls including late replies", async () => {
  const waiting = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>()
  const p = await pilot(async (plugin, value) => {
    started.resolve()
    await waiting.promise
    return ok(plugin, value)
  })
  try {
    const { choice, request, path } = await p.install(user)
    const id = p.broker.bind(choice)
    const task = p.broker.deliver(request, signal)
    await started.promise
    const both = Promise.allSettled([task, p.broker.deliver(request, signal)])
    expect(p.broker.revoke(user, id)).toBe(true)
    expect(p.broker.bind(choice)).not.toBe(id)
    for (const outcome of await both)
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { status: 503 },
      })
    waiting.resolve()
    await Bun.sleep(5)
    expect(p.calls).toEqual(["order-intake"])
    expect(counts(path)).toEqual({ rows: 0, log: 0 })
  } finally {
    waiting.resolve()
    await p.close()
  }
})

for (const shared of [true, false])
  test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
    `two real ${shared ? "shared" : "dedicated"} Supabase handlers and a SQLite commit without a desktop`,
    async () => {
      const p = await pilot(null, shared ? 4 : 1)
      try {
        const { choice, request, path, bindings } = await p.install(user)
        p.broker.bind(choice)
        for (const members of shared ? [bindings] : bindings.map((b) => [b])) {
          const name = shared ? "orders" : undefined
          p.service.connect(
            members,
            p.service.placementKey(members, name),
            name,
          )
        }
        const receipts = await Promise.all(
          Array.from({ length: shared ? 16 : 1 }, () =>
            p.broker.deliver(request, signal),
          ),
        )
        const receipt = receipts[0]
        expect(new Set(receipts.map((r) => r.receipt)).size).toBe(1)
        expect(p.notices).toHaveLength(1)
        expect(receipt?.receipt).toHaveLength(64)
        expect(await p.broker.lookup(request, signal)).toEqual({
          ...receipt,
          cursor: 1,
        })
        expect(counts(path)).toEqual({ rows: 1, log: 1 })
      } finally {
        await p.close()
      }
    },
    30000,
  )

test("a lost acknowledgement is recoverable by cursor after restart, without another dispatch", async () => {
  const p = await pilot()
  try {
    const { choice, request, path } = await p.install(user)
    p.broker.bind(choice)
    spyOn(p.hub, "emit").mockImplementationOnce(() => {
      throw Error("lost acknowledgement")
    })
    await expect(p.broker.deliver(request, signal)).rejects.toMatchObject({
      status: 503,
    })
    stopPluginDatabases()
    const status = await p.broker.lookup(request, signal)
    const retry = await p.broker.deliver(request, signal)
    expect(status).toEqual({ ...retry, cursor: 1 })
    expect(p.calls).toHaveLength(2)
    expect(p.notices).toHaveLength(1)
    expect(counts(path)).toEqual({ rows: 1, log: 1 })
    expect(
      await p.broker.deliver({ ...request, eventId: "another" }, signal),
    ).not.toEqual(retry)
    expect(counts(path)).toEqual({ rows: 2, log: 2 })
  } finally {
    await p.close()
  }
})

test("a late storage refusal counts once after the caller disconnects", async () => {
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>()
  const p = await pilot(async () => {
    started.resolve()
    await finish.promise
    throw new HttpError(400, "private-sentinel", "plugin_db_full")
  })
  try {
    const { choice, request } = await p.install(user)
    p.broker.bind(choice)
    const count = () => controlResources.usage(user).refusals.storage
    const initial = count()
    const abort = new AbortController()
    const delivery = p.broker.deliver(request, abort.signal)
    await started.promise
    abort.abort()
    await expect(delivery).rejects.toMatchObject({ status: 503 })
    expect(count()).toBe(initial)
    let settled = false
    const pending = p.broker.settled().then(() => {
      settled = true
    })
    await Bun.sleep(0)
    expect(settled).toBe(false)
    finish.resolve()
    await pending
    expect(settled).toBe(true)
    await p.broker.drain(user, [choice.provider.plugin], async () => {})
    expect(count()).toBe(initial + 1)
  } finally {
    finish.resolve()
    await p.close()
  }
})

test("cancelled work is charged until it drains and cannot advance to the ledger", async () => {
  const waiting = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>()
  let count = 0
  const p = await pilot(async (plugin, value) => {
    if (++count === 16) started.resolve()
    await waiting.promise
    return ok(plugin, value)
  })
  try {
    const { choice, request, path } = await p.install(user)
    p.broker.bind(choice)
    const abort = new AbortController()
    const tasks = Promise.allSettled(
      Array.from({ length: 16 }, (_, i) =>
        p.broker.deliver(
          { ...request, eventId: `distinct-${i}` },
          abort.signal,
        ),
      ),
    )
    await started.promise
    abort.abort()
    expect((await tasks).every((t) => t.status === "rejected")).toBe(true)
    await expect(p.broker.deliver(request, signal)).rejects.toMatchObject({
      status: 503,
    })
    waiting.resolve()
    await Bun.sleep(5)
    expect(await p.broker.lookup(request, signal)).toEqual({ cursor: 0 })
    expect(count).toBe(16)
    expect(counts(path)).toEqual({ rows: 0, log: 0 })
  } finally {
    waiting.resolve()
    await p.close()
  }
})

for (const plugin of ["order-intake", "order-ledger"])
  test(`disabling ${plugin} interrupts a pending provider`, async () => {
    const waiting = Promise.withResolvers<void>(),
      started = Promise.withResolvers<void>()
    const p = await pilot(async (name, value) => {
      if (name === "order-ledger") {
        started.resolve()
        await waiting.promise
      }
      return ok(name, value)
    })
    try {
      const { choice, request, path, bindings } = await p.install(user)
      p.broker.bind(choice)
      const task = p.broker.deliver(request, signal).catch((error) => error)
      await started.promise
      await p.service.disable(
        required(bindings.find((b) => b.plugin === plugin)),
      )
      expect(await task).toMatchObject({ status: 503 })
      waiting.resolve()
      await Bun.sleep(5)
      expect(counts(path)).toEqual({ rows: 0, log: 0 })
    } finally {
      waiting.resolve()
      await p.close()
    }
  })

test("an incompatible unique constraint prevents discovery and binding", async () => {
  const p = await pilot()
  try {
    const { choice } = await p.install(user)
    const incompatible = fixture(p.db, "ledger", undefined, user, (json) => {
      const manifest = JSON.parse(json)
      manifest.dashboard.database.tables[0].columns[1].unique = true
      return JSON.stringify(manifest)
    })
    const next = await p.service.activate(incompatible.stage())
    expect(p.broker.discover(user, choice.consumer)).toEqual([])
    expect(() =>
      p.broker.bind({
        ...choice,
        provider: {
          plugin: next.pluginId,
          revision: required(next.frameRevision),
        },
      }),
    ).toThrow()
  } finally {
    await p.close()
  }
})

test("retired ledgers keep their reservation until cleanup succeeds", async () => {
  const p = await pilot()
  try {
    const a = await p.install(user),
      b = await p.install("bob")
    for (const { choice, request } of [a, b]) {
      p.broker.bind(choice)
      await p.broker.deliver(request, signal)
    }
    p.db.deleteInstalledPlugin(user, a.ledger.pluginId)
    expect(
      p.db.workers.reapLedgers(() => {
        throw Error("interrupted")
      }),
    ).toEqual([a.ledger.id])
    expect(existsSync(a.path)).toBe(true)
    expect(await reapWorkerLedgers(p.db)).toEqual([])
    expect(existsSync(a.path)).toBe(false)
    expect(p.db.workers.retiredLedgers()).toEqual([])
    expect(counts(b.path)).toEqual({ rows: 1, log: 1 })
    await p.service.remove({ user: "bob", ...b.choice.provider })
    expect(existsSync(b.path)).toBe(false)
  } finally {
    await p.close()
  }
})

test("the ledger quota preserves existing reads and a released slot can be reused", async () => {
  const p = await pilot()
  try {
    const first = await p.install(user)
    p.broker.bind(first.choice)
    const receipt = await p.broker.deliver(first.request, signal)
    for (let i = 1; i < 16; i++)
      p.broker.bind((await p.install(`account${i}`)).choice)
    const next = await p.install("overflow")
    expect(() => p.broker.bind(next.choice)).toThrow(/quota/)
    expect(await p.broker.lookup(first.request, signal)).toEqual({
      ...receipt,
      cursor: 1,
    })
    await p.service.remove({ user, ...first.choice.provider })
    expect(p.broker.bind(next.choice)).toBeString()
  } finally {
    await p.close()
  }
})

test("the original deadline expires while intake runs and fences its late proposal", async () => {
  const waiting = Promise.withResolvers<void>()
  const p = await pilot(async (plugin, value) => {
    await waiting.promise
    return ok(plugin, value)
  })
  try {
    const { choice, request, path } = await p.install(user)
    p.broker.bind(choice)
    await p.broker.lookup(request, signal)
    await expect(p.broker.deliver(request, signal, 80)).rejects.toMatchObject({
      status: 503,
    })
    waiting.resolve()
    await Bun.sleep(5)
    expect(p.calls).toEqual(["order-intake"])
    expect(counts(path)).toEqual({ rows: 0, log: 0 })
  } finally {
    waiting.resolve()
    await p.close()
  }
})

test("shutdown cancels an in-flight provider, closes replay and preserves approvals for restart", async () => {
  const pending = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const p = await pilot(async (plugin, value) => {
    if (plugin === "order-ledger" && (value as typeof input).id === "pending") {
      started.resolve()
      await pending.promise
    }
    return ok(plugin, value)
  })
  try {
    const { request, choice, intake, path } = await p.install(user)
    const grant = p.broker.bind(choice)
    await p.broker.deliver(request, signal)
    const next = p.broker.deliver(
      { ...request, input: { ...input, id: "pending" }, eventId: "new" },
      signal,
    )
    await started.promise
    const stopping = p.service.shutdown()
    await expect(next).rejects.toMatchObject({ status: 503 })
    await stopping
    pending.resolve()
    await expect(p.broker.deliver(request, signal)).rejects.toMatchObject({
      status: 503,
    })
    expect(() => p.broker.bind(choice)).toThrow()
    expect(() => p.broker.revoke(user, grant)).toThrow()
    expect(
      p.db.workers.grant(user, intake.id, "LEDGER", "record")?.grantId,
    ).toBe(grant)
    expect(counts(path)).toEqual({ rows: 1, log: 1 })
    expect(p.notices).toHaveLength(1)
  } finally {
    pending.resolve()
    await p.close()
  }
})

test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
  "rollback quarantines deployed code and retires the shared runner while retaining receipts",
  async () => {
    const p = await pilot(null)
    try {
      const { choice, intake, ledger, request, path } = await p.install(user)
      const revision = await p.service.rotate(
        { user, ...choice.consumer },
        "a".repeat(64),
      )
      const consumer = { ...choice.consumer, revision }
      const grant = p.broker.bind({ ...choice, consumer })
      const bindings = [consumer, choice.provider].map((b) => ({ user, ...b }))
      const group = p.service.connect(
        bindings,
        p.service.placementKey(bindings, "orders"),
        "orders",
      )
      const original = await p.broker.deliver({ ...request, consumer }, signal)
      expect(group.health()).toBe("running")
      const { plugin } = fixture(p.db).stage()
      await p.service.rollback()
      expect(group.health()).toBe("revoked")
      expect(p.db.workers.bundle(user, plugin, "staged")).toBeNull()
      expect(p.db.workers.grant(user, intake.id, "LEDGER", "record")).toBeNull()
      const next = deploymentService(
        p.db,
        image,
        `restart-${crypto.randomUUID()}`,
      )
      try {
        const restored = []
        for (const row of [intake, ledger]) {
          const plugin = row.pluginId
          const paused = required(p.db.installedPlugin(user, plugin))
          expect(paused.enabled).toBe(false)
          expect(paused.localPath).toBeNull()
          expect(paused.manifest.files).toBeUndefined()
          expect(p.db.workers.deployment(row.id)).toMatchObject({
            authority: null,
            endpointDigest: null,
          })
          const bundle = required(p.db.workers.bundle(user, plugin, "active"))
          const resumed = await next.resume({
            user,
            plugin,
            id: bundle.id,
            digest: bundle.digest,
            parent: required(paused.frameRevision),
            ownerConfirmed: true,
          })
          restored.push({ plugin, revision: required(resumed.frameRevision) })
        }
        const broker = workerBroker(p.db, next, p.hub)
        const approved = {
          ...choice,
          consumer: restored[0],
          provider: restored[1],
        }
        expect(() => broker.bind({ ...choice, consumer })).toThrow()
        expect(broker.bind(approved)).not.toBe(grant)
        // Even without a new process placement the durable receipt must replay.
        expect(
          await broker.deliver({ ...request, consumer: restored[0] }, signal),
        ).toEqual(original)
        expect(counts(path)).toEqual({ rows: 1, log: 1 })
      } finally {
        await next.shutdown()
      }
    } finally {
      await p.close()
    }
  },
  30000,
)
