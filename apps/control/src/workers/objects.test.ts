import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { fixture, required, setup, user } from "./fixtures.test-support"
import { harness, otherCookie, ref } from "./listener.test-support"
import { workerObjects } from "./objects"

const room = "blue"
const plugin = "room-counter"
const alarms = true
const demo = { op: "grantRoom", room, alarms, period: null, approval: null }
async function start(h: ReturnType<typeof harness>) {
  fixture(h.db, plugin).stage()
  const [candidate] = (await h.state()).staged
  expect(candidate.namespace).toBe("rooms.v1")
  const operationId = crypto.randomUUID()
  expect(
    (
      await h.post({
        op: "activate",
        candidate: { ...candidate, namespace: undefined },
        operationId,
      })
    ).status,
  ).toBe(409)
  await h.run({ op: "activate", candidate, operationId })
  for (let i = 0; i < 50; i++) {
    if ((await h.run({ op: "progress", operationId })).state === "completed")
      break
    await Bun.sleep(10)
  }
  const item = required((await h.state()).installed[0])
  expect(item.rooms).toEqual([])
  return ref(item)
}

test("a second pilot writer cannot acquire the same database, including across processes", async () => {
  const h = setup()
  try {
    workerObjects(h.db, h.service, user)
    const other = openDatabase(h.path)
    try {
      expect(() => workerObjects(other, h.service, user)).toThrow()
      const attempt = () =>
        Bun.spawnSync(["/usr/bin/flock", "-n", `${h.path}.rooms.lock`, "true"])
          .exitCode
      expect(attempt()).toBe(1)
      await h.service.shutdown()
      expect(attempt()).toBe(0)
    } finally {
      other.close()
    }
  } finally {
    await h.close()
  }
})

test("orders-only pilot withholds room approvals", async () => {
  const h = harness()
  try {
    fixture(h.db, plugin).stage()
    expect((await h.state()).staged).toEqual([])
    expect((await h.state()).unavailable).toBe(1)
  } finally {
    await h.cleanup()
  }
})

test("only the owner can approve, use, replay and revoke a room in the isolated listener", async () => {
  const h = harness(true, { objects: true })
  const dispatch = spyOn(h.service, "dispatch").mockImplementation(
    async (_, value) => {
      const { count, amount } = value as { count: number; amount: number }
      return { effect: "object.commit", count: count + amount, alarmMs: 60000 }
    },
  )
  try {
    const target = await start(h)
    const grant = { ...demo, target }
    expect((await h.post(grant, { cookie: otherCookie })).status).toBe(404)
    for (const fields of [
      { actor: user },
      { room: "../red" },
      { room: 2 },
      { alarms: "false" },
    ])
      expect((await h.post({ ...grant, ...fields })).status).toBe(409)
    const { period } = await h.run(grant)
    const access = { room, target, period }
    const command = {
      ...access,
      op: "increment",
      eventId: "private-event",
      amount: 2,
    }
    expect((await h.post(grant)).status).toBe(409)
    for (const fields of [
      { sequence: 1 },
      { amount: 0 },
      { room: "other" },
      { eventId: "bad id" },
      { period: null },
    ])
      expect((await h.post({ ...command, ...fields })).status).toBe(409)
    expect(dispatch).not.toHaveBeenCalled()
    const committed = await h.run(command)
    expect(committed.receipt).toEqual({
      count: 2,
      sequence: 1,
      eventId: command.eventId,
    })
    expect(await h.run(command)).toEqual(committed)
    expect((await h.post({ ...command, amount: 1 })).status).toBe(409)
    expect(dispatch).toHaveBeenCalledTimes(1)
    const replay = { op: "replay", ...access, after: 0 }
    expect((await h.run(replay)).batches).toEqual([
      { sequence: 1, events: [{ type: "count", value: 2 }] },
    ])
    expect((await h.run({ ...replay, after: null })).projection).toEqual({
      sequence: 1,
      count: 2,
    })
    const status = async () =>
      required((await h.state()).installed[0].rooms?.[0])
    expect((await status()).status).toBe("scheduled")
    const cancel = {
      ...access,
      op: "cancelAlarm",
      approval: (await status()).approval,
    }
    await h.run({ ...command, eventId: "replacement" })
    expect((await h.post(cancel)).status).toBe(409)
    await h.run({ ...cancel, approval: (await status()).approval })
    expect((await status()).status).toBeNull()
    await h.run({ ...command, eventId: "pause" })
    await h.run({ ...access, op: "revokeRoom" })
    expect((await status()).status).toBe("paused")
    await h.run({
      ...cancel,
      period: null,
      approval: (await status()).approval,
    })
    expect((await status()).status).toBeNull()
    expect((await status()).granted).toBeFalse()
    expect((await h.post(replay)).status).toBe(409)
    expect((await h.post(grant)).status).toBe(409)
    const fresh = await h.run({ ...grant, approval: (await status()).approval })
    expect((await h.post({ ...replay, period: fresh.period })).status).toBe(409)
    expect((await h.post(command)).status).toBe(409)
    expect(JSON.stringify(h.audit.recent())).not.toContain(command.eventId)
    expect(JSON.stringify(h.audit.recent())).not.toContain(room)
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test("one FIFO per entity bounds work and fences in-flight and queued commands on grant change", async () => {
  const h = setup()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const calls: string[] = []
  const dispatch = spyOn(h.service, "dispatch").mockImplementation(
    async (_, value) => {
      const input = value as { room: string; count: number; amount: number }
      calls.push(input.room)
      if (input.room === room) {
        started.resolve()
        await gate.promise
      }
      return {
        effect: "object.commit",
        count: input.count + input.amount,
        alarmMs: -1,
      }
    },
  )
  try {
    const service = workerObjects(h.db, h.service, user)
    const row = await h.service.activate(fixture(h.db, plugin).stage())
    const target = { plugin, revision: required(row.frameRevision) }
    const scope = { ...target, user, actor: user, room }
    const period = h.db.objects.grant(scope, false)
    const send = (id: string, name = room, grant = period) =>
      service.increment(target, name, grant, id, 1, () => {}, h.service.stopped)
    const pending = Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => send(`id${i}`)),
    )
    await started.promise
    await expect(send("overflow")).rejects.toThrow()
    const red = h.db.objects.grant({ ...scope, room: "red" }, false)
    expect((await send("independent", "red", red)).count).toBe(1)
    h.db.objects.revoke(scope)
    h.db.objects.grant(scope, false)
    gate.resolve()
    expect((await pending).every((r) => r.status === "rejected")).toBeTrue()
    expect(calls).toEqual([room, "red"])
    expect(h.db.objects.replay(scope, 0)).toEqual([])
  } finally {
    gate.resolve()
    dispatch.mockRestore()
    await h.close()
  }
})

test.if(process.env.TEST_WORKER_DOCKER === "1")(
  "real Supabase room serializes increments, replays cold and delivers a due alarm after restart without a session",
  async () => {
    const h = harness(true, { objects: true })
    const target = await start(h)
    const { period } = await h.run({ ...demo, target })
    const access = { room, target, period }
    const command = { ...access, op: "increment", eventId: "evt", amount: 2 }
    let keep = false
    try {
      const results = await Promise.all([
        h.run(command),
        h.run(command),
        h.run({ ...command, eventId: "evt2" }),
      ])
      expect(results[0]).toEqual(results[1])
      expect(
        (await h.run({ ...access, op: "replay", after: 0 })).batches.map(
          (b: { sequence: number }) => b.sequence,
        ),
      ).toEqual([1, 2])
      keep = true
    } finally {
      await h.cleanup(keep)
    }
    const next = harness(true, { objects: true, reopen: h.dir })
    try {
      expect((await next.run(command)).receipt.eventId).toBe("evt")
      expect((await next.state()).installed[0].placement).toBeUndefined()
      next.db.deleteSession("owner")
      const sql = new Database(join(h.dir, "live.sqlite"))
      try {
        sql.run("UPDATE worker_room_alarms_v1 SET due=0")
      } finally {
        sql.close()
      }
      const scope = { ...target, user, actor: user, room }
      for (
        let i = 0;
        i < 150 && next.db.objects.replay(scope, 2).length === 0;
        i++
      )
        await Bun.sleep(100)
      expect(next.db.objects.replay(scope, 2)).toEqual([
        { sequence: 3, events: [{ type: "count", value: 0 }] },
      ])
      expect(next.db.objects.list(scope)[0].status).toBeNull()
    } finally {
      await next.cleanup()
    }
  },
  60000,
)

test("logout during dispatch cannot commit a room mutation", async () => {
  const h = harness(true, { objects: true })
  const dispatch = spyOn(h.service, "dispatch").mockImplementation(async () => {
    h.db.deleteSession("owner")
    return { effect: "object.commit", count: 1, alarmMs: 60000 }
  })
  try {
    const target = await start(h)
    const { period } = await h.run({ ...demo, target })
    expect(
      (
        await h.post({
          room,
          target,
          period,
          op: "increment",
          eventId: "logout",
          amount: 1,
        })
      ).status,
    ).toBe(409)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(
      h.db.objects.replay({ ...target, user, actor: user, room }, 0),
    ).toEqual([])
    expect(h.db.objects.due(user, Date.now() + 90000)).toEqual([])
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test("transient dispatch failures retry the same alarm and overlap with a second scan only once", async () => {
  const h = setup()
  const sql = new Database(h.path)
  const dispatch = spyOn(h.service, "dispatch")
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValue({ effect: "object.commit", count: 0, alarmMs: 0 })
  try {
    const objects = workerObjects(h.db, h.service, user)
    const row = await h.service.activate(fixture(h.db, plugin).stage())
    const scope = {
      user,
      actor: user,
      plugin,
      revision: required(row.frameRevision),
      room,
    }
    h.db.objects.grant(scope, true)
    const result = h.db.objects.command(scope, "schedule", 3)
    if (!("snapshot" in result)) throw Error("unexpected receipt")
    h.db.objects.commit(result.snapshot, { count: 3, alarmMs: 60000 })
    const forceDue = () => sql.run("UPDATE worker_room_alarms_v1 SET due=0")
    forceDue()
    const first = h.db.objects.due(user)[0]
    await Promise.all([objects.scan(), objects.scan()])
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(h.db.objects.list(scope)[0].attempts).toBe(1)
    expect(h.db.objects.due(user, Date.now() + 5000)[0]).toEqual(first)
    forceDue()
    await objects.scan()
    expect(h.db.objects.projection(scope)).toEqual({ count: 0, sequence: 2 })
    expect(dispatch).toHaveBeenCalledTimes(2)
  } finally {
    dispatch.mockRestore()
    sql.close()
    await h.close()
  }
})

test("an idle scan reclaims expired receipts without a dispatch or a state change", async () => {
  const h = setup()
  const sql = new Database(h.path)
  const dispatch = spyOn(h.service, "dispatch")
  try {
    const objects = workerObjects(h.db, h.service, user)
    const row = await h.service.activate(fixture(h.db, plugin).stage())
    const scope = {
      user,
      actor: user,
      plugin,
      revision: required(row.frameRevision),
      room,
    }
    h.db.objects.grant(scope, false)
    const result = h.db.objects.command(scope, "first", 1)
    if (!("snapshot" in result)) throw Error("unexpected receipt")
    h.db.objects.commit(result.snapshot, { count: 1, alarmMs: -1 })
    sql.run("UPDATE worker_room_log_v1 SET created_at=0")
    await objects.scan()
    expect(sql.query("SELECT * FROM worker_room_usage_v1").all()).toEqual([
      { scope: "global", entries: 0 },
    ])
    expect(h.db.objects.projection(scope)).toEqual({ sequence: 1, count: 1 })
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    dispatch.mockRestore()
    sql.close()
    await h.close()
  }
})
