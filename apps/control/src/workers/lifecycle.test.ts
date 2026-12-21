import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { pauseWorkerSnapshot } from "@open-bot/db"
import { serializePlugins } from "../pack-plugin-state"
import { reviewKey } from "../plugin-review-state"
import { fixture, required, user } from "./fixtures.test-support"
import { harness, otherCookie, ref } from "./listener.test-support"

type Listener = ReturnType<typeof harness>
function upload(h: Listener, kind = "intake") {
  const { raw, snapshot } = fixture(h.db, kind)
  return {
    council: snapshot.council,
    upload: { manifest: raw, filename: "worker.ts", source: snapshot.source },
  }
}

async function publish(
  h: Listener,
  op: "activate" | "rollback",
  expected = "completed",
) {
  const state = await h.state()
  const candidate = required(
    op === "activate" ? state.staged[0] : state.previous?.[0],
  )
  const operationId = crypto.randomUUID()
  // Ignore the response body as if the acknowledgement had been lost.
  expect((await h.post({ op, candidate, operationId })).status).toBe(200)
  for (let i = 0; i < 50; i++) {
    const { state } = await h.run({ op: "progress", operationId })
    if (state !== "running") {
      expect(state).toBe(expected)
      expect((await h.state()).latest).toEqual({ id: operationId, state })
      return { op, candidate, operationId }
    }
    await Bun.sleep(10)
  }
  throw Error("Deployment still running")
}

test("private upload binds the exact council, bytes, destination and parent before executing anything", async () => {
  const h = harness()
  try {
    const source = upload(h)
    const action = { op: "inspect", source }
    for (const extra of Array.of<Record<string, string>>(
      { cookie: otherCookie },
      { authorization: "Bearer agent" },
    ))
      expect((await h.post(action, extra)).status).toBe(404)
    expect(
      (await h.post(action, { origin: "https://other.invalid" })).status,
    ).toBe(403)
    expect(
      (await h.post({ op: "progress", operationId: "a".repeat(8200) })).status,
    ).toBe(413)
    expect(
      (
        await h.post({
          ...action,
          source: {
            ...source,
            upload: { ...source.upload, source: "x".repeat(512 * 1024) },
          },
        })
      ).status,
    ).toBe(413)
    const { preview } = await h.run(action)
    expect(preview).toMatchObject({
      parent: null,
      plugin: "order-intake",
      role: "orders",
    })
    expect(JSON.stringify(preview)).not.toContain("export default")
    for (const changed of [
      { ...source, council: "other" },
      { ...source, path: "other" },
      ...[
        { source: `${source.upload.source} ` },
        { filename: "other.ts" },
        { manifest: `${source.upload.manifest} ` },
      ].map((x) => ({ ...source, upload: { ...source.upload, ...x } })),
    ])
      expect((await h.post({ ...action, source: changed })).status).toBe(409)
    const stage = { op: "stage", source, preview }
    for (const change of [
      { revision: "changed" },
      { digest: "other" },
      { role: "rooms" },
      { parent: "other" },
      { user: "bob" },
    ])
      expect(
        (await h.post({ ...stage, preview: { ...preview, ...change } })).status,
      ).toBe(409)
    const pending = fixture(h.db).stage()
    expect((await h.post(stage)).status).toBe(409)
    expect(h.db.workers.bundle(user, preview.plugin, "staged")?.id).toBe(
      pending.id,
    )
    await publish(h, "activate")
    expect((await h.post(stage)).status).toBe(409)
    expect((await h.state()).staged).toHaveLength(0)
    expect(Object.values(h.wakeCounts()).every((n) => n === 0)).toBeTrue()
  } finally {
    await h.cleanup()
  }
})

test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
  "real private probe stages reviewed browser bytes with no wake and no live route before deployment",
  async () => {
    const h = harness(true, { objects: true, sockets: true })
    try {
      for (const kind of [
        "intake",
        "ledger",
        "sensor-hook",
        "station-log",
        "room-counter",
        "live-room",
      ]) {
        const source = upload(h, kind)
        const { preview } = await h.run({ op: "inspect", source })
        await h.run({ op: "stage", source, preview })
        const overview = await h.state()
        expect(overview.installed).toHaveLength(0)
        expect(overview.staged[0]?.digest).toBe(preview.digest)
        expect(JSON.stringify(overview)).not.toContain("export default")
        await h.run({ op: "discard", candidate: overview.discardable?.[0] })
      }
      expect(Object.values(h.wakeCounts()).every((n) => n === 0)).toBeTrue()
    } finally {
      await h.cleanup()
    }
  },
  60000,
)

test("discard cannot erase a newer stage, rollback requires fresh approval and rotates credentials and grants", async () => {
  const h = harness()
  try {
    const original = await h.activate()
    const plugin = original.plugin
    const upgrade = fixture(h.db, "intake", undefined, user, (raw) =>
      raw.replace("0.1.0", "0.2.0"),
    )
    upgrade.stage()
    const obsolete = required((await h.state()).discardable?.[0])
    upgrade.stage()
    expect((await h.post({ op: "discard", candidate: obsolete })).status).toBe(
      409,
    )
    const ack = await publish(h, "activate")
    expect((await h.post(ack)).status).toBe(409)
    const upgraded = await h.intake()
    expect(upgraded.version).toBe("0.2.0")
    const before = required((await h.state()).previous?.[0])
    const { secret } = await h.run({ op: "rotate", target: ref(upgraded) })
    const current = await h.intake()
    const provider = required(current.route?.providers[0])
    await h.run({ op: "bind", target: ref(current), provider })
    expect(
      (
        await h.post({
          op: "rollback",
          candidate: before,
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409)
    const choice = required((await h.state()).previous?.[0])
    expect(
      (
        await h.post({
          op: "rollback",
          candidate: { ...choice, digest: "wrong" },
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409)
    upgrade.stage()
    expect(
      (
        await h.post({
          op: "rollback",
          candidate: choice,
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409)
    await h.run({
      op: "discard",
      candidate: (await h.state()).discardable?.[0],
    })
    h.db.setSetting(reviewKey(user), "[]")
    const rollback = await publish(h, "rollback")
    const restored = await h.intake()
    expect(restored.digest).toBe(original.digest)
    expect(restored.revision).not.toBe(original.revision)
    expect(restored.revision).not.toBe(current.revision)
    expect(restored.route?.secured).toBeFalse()
    expect(restored.route?.grant).toBeUndefined()
    expect((await h.send(secret)).status).toBe(404)
    expect((await h.post(rollback)).status).toBe(409)
    expect(h.db.workers.bundle(user, plugin, "previous")?.digest).toBe(
      upgraded.digest,
    )
    const remove = {
      op: "remove",
      target: ref(restored),
      digest: restored.digest,
    }
    expect((await h.post(remove)).status).toBe(409)
    await h.run({ op: "disable", target: ref(restored) })
    expect((await h.post(remove)).status).toBe(409)
    const paused = { ...remove, target: ref(await h.intake()) }
    upgrade.stage()
    expect((await h.post(paused)).status).toBe(409)
    await h.run({
      op: "discard",
      candidate: (await h.state()).discardable?.[0],
    })
    await h.run(paused)
    expect(h.db.installedPlugin(user, plugin)).toBeFalsy()
    for (const phase of ["active", "previous", "staged"] as const)
      expect(h.db.workers.bundle(user, plugin, phase)).toBeNull()
  } finally {
    await h.cleanup()
  }
})

test("failed atomic promotion keeps active and staged, interrupted journal remains unknown across refresh", async () => {
  const h = harness()
  try {
    const first = await h.activate()
    fixture(h.db).stage()
    const promote = spyOn(h.db.workers, "promote").mockImplementation(() => {
      throw Error("interrupted")
    })
    const { operationId } = await publish(h, "activate", "failed")
    promote.mockRestore()
    expect((await h.intake()).revision).toBe(first.revision)
    const state = await h.state()
    expect(state.staged).toHaveLength(1)
    expect(state.operations?.alerts).toContain("commit")
    expect(JSON.stringify(state)).not.toContain("interrupted")
    const key = `plugin_install_receipts:${user}`
    const rows = JSON.parse(required(h.db.getSetting(key)))
    Object.assign(rows.at(-1), { epoch: "previous", state: "running" })
    h.db.setSetting(key, JSON.stringify(rows))
    expect((await h.run({ op: "progress", operationId })).state).toBe("unknown")
    const after = await h.state()
    expect(after.latest?.state).toBe("unknown")
    expect(after.operations?.alerts).toContain("interrupted")
    expect(after.operations?.alerts).not.toContain("commit")
    expect((await h.intake()).revision).toBe(first.revision)
  } finally {
    await h.cleanup()
  }
})

test("queued deletion rechecks the owner before committing", async () => {
  const h = harness()
  try {
    const first = await h.activate()
    await h.run({ op: "disable", target: ref(first) })
    const paused = await h.intake()
    const wait = Promise.withResolvers<void>()
    const lock = serializePlugins(user, () => wait.promise)
    const pending = h.post({
      op: "remove",
      target: ref(paused),
      digest: paused.digest,
    })
    await Bun.sleep(15)
    h.db.deleteSession("owner")
    wait.resolve()
    await lock
    expect((await pending).status).toBe(409)
    expect(h.db.installedPlugin(user, paused.plugin)?.enabled).toBeFalse()
  } finally {
    await h.cleanup()
  }
})

test("owner import rejects approved contracts outside the running broker", async () => {
  const h = harness()
  try {
    for (const [kind, from, to] of [
      ["intake", "/orders", "/other"],
      ["ledger", "orders.v1", "orders.v2"],
      ["sensor-hook", "/readings", "/orders"],
      ["sensor-hook", '"secret": "SENSOR_TOKEN",', ""],
      ["station-log", '"receipt": "string"', '"receipt": "boolean"'],
    ]) {
      const { snapshot, raw } = fixture(h.db, kind, undefined, user, (raw) =>
        raw.replace(from, to),
      )
      const source = {
        council: snapshot.council,
        upload: {
          manifest: raw,
          filename: "worker.ts",
          source: snapshot.source,
        },
      }
      expect((await h.post({ op: "inspect", source })).status).toBe(409)
    }
  } finally {
    await h.cleanup()
  }
})

test("rollback during a provider call rejects its late result and leaves the ledger empty", async () => {
  const h = harness()
  const held = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  try {
    const first = await h.activate()
    fixture(h.db, "ledger", undefined, user, (s) =>
      s.replace("0.1.0", "0.2.0"),
    ).stage()
    await publish(h, "activate")
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    const intake = await h.intake()
    const target = ref(intake)
    await h.run({
      op: "bind",
      target,
      provider: required(intake.route?.providers[0]),
    })
    const dispatch = spyOn(h.service, "dispatch").mockImplementation(
      async (binding, input) => {
        if (binding.plugin === first.plugin)
          return { binding: "LEDGER", operation: "record", input }
        held.resolve()
        await finish.promise
        return { effect: "database.receipt", row: input }
      },
    )
    const delivery = h.send(secret)
    await Promise.race([
      held.promise,
      delivery.then(() => {
        throw Error("Provider did not run")
      }),
    ])
    await publish(h, "rollback")
    finish.resolve()
    expect((await delivery).status).toBe(503)
    dispatch.mockRestore()
    const current = await h.intake()
    expect(current.route?.grant).toBeUndefined()
    await h.run({
      op: "bind",
      target,
      provider: required(current.route?.providers[0]),
    })
    const grant = required((await h.intake()).route?.grant)
    expect(
      (await h.run({ op: "receipts", target, grant: grant.id })).deliveries,
    ).toEqual([])
  } finally {
    finish.resolve()
    await h.cleanup()
  }
})

test("restore pauses both approvals, drops staging and requires a new rollback decision", async () => {
  let h = harness()
  try {
    const original = await h.activate()
    fixture(h.db, "intake", undefined, user, (s) =>
      s.replace("0.1.0", "0.2.0"),
    ).stage()
    await publish(h, "activate")
    const { secret } = await h.run({
      op: "rotate",
      target: ref(await h.intake()),
    })
    const stale = required((await h.state()).previous?.[0])
    fixture(h.db).stage()
    const dir = h.dir
    await h.cleanup(true)
    pauseWorkerSnapshot(join(dir, "live.sqlite"))
    h = harness(true, { reopen: dir })
    h.db.workers.recover()
    expect((await h.state()).discardable).toEqual([])
    expect((await h.intake()).enabled).toBeFalse()
    expect(
      (
        await h.post({
          op: "rollback",
          candidate: stale,
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409)
    await publish(h, "rollback")
    const active = await h.intake()
    expect(active.digest).toBe(original.digest)
    expect(active.enabled).toBeTrue()
    expect(active.route?.secured).toBeFalse()
    expect((await h.send(secret)).status).toBe(404)
  } finally {
    await h.cleanup()
  }
})
