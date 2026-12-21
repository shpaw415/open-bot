import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { fixture, required, user } from "./fixtures.test-support"
import { cookie, harness, otherCookie } from "./listener.test-support"
import {
  activate,
  command,
  connect,
  type Listener,
  path,
  plugin,
  room,
  secondSession,
} from "./room.test-support"
import * as runner from "./runner"

const options = { objects: true, sockets: true } as const
function counter(h: Listener) {
  return spyOn(h.service, "dispatch").mockImplementation(async (_, value) => {
    const { count, amount, alarm } = value as {
      count: number
      amount: number
      alarm: boolean
    }
    return {
      effect: "object.commit",
      count: alarm ? 0 : count + amount,
      alarmMs: alarm ? 0 : 60000,
    }
  })
}
test("two owner sessions receive one committed event, only the sender gets a receipt, and the owner can disconnect one socket", async () => {
  const h = harness(true, options)
  const dispatch = counter(h)
  try {
    const access = await activate(h)
    const a = connect(h),
      b = connect(h, secondSession(h))
    const { hello: one } = await a.join()
    const { hello: two } = await b.join()
    expect(one.connection).not.toBe(two.connection)
    expect(one.period).toBe(access.period)
    const row = required((await h.state()).installed[0].rooms?.[0])
    expect(row.live?.connections.map((c) => c.id).sort()).toEqual(
      [one.connection, two.connection].sort(),
    )
    expect(row.live?.connections.every((c) => c.backlog === 0)).toBeTrue()
    a.send({ type: "ping" })
    await a.next("pong")
    expect(dispatch).not.toHaveBeenCalled()
    a.send(command)
    const batch = await a.next("batch")
    expect(batch.events).toEqual([{ type: "count", value: 1 }])
    expect((await b.next("batch")).sequence).toBe(1)
    const receipt = await a.next("receipt")
    expect(receipt).toEqual({ type: "receipt", eventId: "evt-1", sequence: 1 })
    const usage = (await h.state()).operations
    expect(usage).toMatchObject({
      sockets: 2,
      backlogBytes: 0,
      storage: { rooms: 1, entries: 1 },
    })
    expect(JSON.stringify(usage)).not.toContain(one.connection)
    b.send(command)
    expect(await b.next("receipt")).toEqual(receipt)
    b.send({ ...command, amount: 2 })
    expect((await b.next("error")).code).toBe("conflict")
    expect(dispatch).toHaveBeenCalledTimes(1)
    const kick = { op: "disconnectRoom", ...access, connection: two.connection }
    expect((await h.post({ ...kick, room: "other" })).status).toBe(409)
    await h.run(kick)
    expect(await b.closed).toBe(4001)
    expect((await h.post(kick)).status).toBe(409)
    await h.run({ ...access, op: "increment", eventId: "http", amount: 3 })
    expect((await a.next("batch")).events[0].value).toBe(4)
    const sql = new Database(h.db.objects.path)
    try {
      sql.run("UPDATE worker_room_alarms_v1 SET due=0")
    } finally {
      sql.close()
    }
    expect((await a.next("batch")).events[0].value).toBe(0)
    await h.run({ ...access, op: "revokeRoom" })
    expect(await a.closed).toBe(1008)
    expect(JSON.stringify(h.audit.recent())).not.toContain(one.connection)
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test("closed pilots, unauthorized upgrades, invalid frames and excess connections never dispatch", async () => {
  const closed = harness(true, { objects: true })
  try {
    fixture(closed.db, plugin).stage()
    expect((await closed.state()).staged).toEqual([])
    expect(await connect(closed).closed).toBe(1006)
  } finally {
    await closed.cleanup()
  }
  const h = harness(true, options)
  const dispatch = counter(h)
  try {
    await activate(h)
    for (const ws of [
      connect(h, otherCookie),
      connect(h, cookie, `${path}?x=1`),
      connect(h, cookie, `${path}2`),
      connect(h, cookie, path, { origin: "https://other.invalid" }),
      connect(h, cookie, path, {
        "sec-websocket-protocol": "openbot.rooms.v2",
      }),
      connect(h, cookie, path, { authorization: "Bearer token" }),
    ])
      expect(await ws.closed).toBe(1006)
    for (const message of [
      { ...command, room: "other" },
      { ...command, sequence: 3 },
      { ...command, eventId: "bad event" },
      { ...command, amount: 0 },
      { type: "increment" },
      { type: "resume", cursor: null },
    ]) {
      const c = connect(h)
      await c.join()
      c.send(message)
      expect(await c.closed).toBe(1008)
    }
    const huge = connect(h)
    await huge.join()
    huge.ws.send("a".repeat(1025))
    expect(await huge.closed).toBe(1009)
    const binary = connect(h)
    await binary.join()
    binary.ws.send(new Uint8Array([1]))
    expect(await binary.closed).toBe(1003)
    const eight = Array.from({ length: 8 }, () => connect(h))
    await Promise.all(eight.map((c) => c.join()))
    expect(await connect(h).closed).toBe(1006)
    expect((await h.state()).operations?.refusals.sockets).toBeGreaterThan(0)
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
}, 15000)

test("session loss while commands are queued aborts that sender without closing its peer", async () => {
  const h = harness(true, options)
  const gate = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>()
  const dispatch = counter(h).mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return { effect: "object.commit", count: 1, alarmMs: -1 }
  })
  try {
    const { target } = await activate(h)
    const a = connect(h, secondSession(h)),
      b = connect(h)
    await Promise.all([a.join(), b.join()])
    a.send(command)
    a.send({ ...command, eventId: "queued" })
    await started.promise
    h.db.deleteSession("second")
    gate.resolve()
    expect(await a.closed).toBe(1008)
    b.send({ type: "ping" })
    await b.next("pong")
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(
      h.db.objects.projection({ ...target, user, actor: user, room }),
    ).toEqual({ sequence: 0, count: 0 })
    expect(a.queue).toEqual([])
    await h.service.disable({ user, ...target })
    expect(await b.closed).toBe(1008)
  } finally {
    gate.resolve()
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test("replay survives restart and refuses a cursor from another room or an earlier membership", async () => {
  const h = harness(true, options)
  const dispatch = counter(h)
  let keep = false
  const access = await activate(h)
  const a = connect(h)
  const { initial } = await a.join()
  try {
    a.send(command)
    await a.next("batch")
    await a.next("receipt")
    keep = true
  } finally {
    dispatch.mockRestore()
    await h.cleanup(keep)
  }
  const next = harness(true, { ...options, reopen: h.dir })
  try {
    const b = connect(next)
    await b.next("hello")
    b.send({ type: "resume", cursor: initial.cursor })
    const batch = await b.next("batch")
    expect(batch.events[0].value).toBe(1)
    await b.next("ready")
    b.send(command)
    expect((await b.next("receipt")).sequence).toBe(1)
    expect((await next.state()).installed[0].placement).toBeUndefined()
    await next.run({
      ...access,
      room: "other",
      op: "grantRoom",
      period: null,
      approval: null,
      alarms: true,
    })
    const other = connect(next, cookie, path.replace("demo", "other"))
    await other.next("hello")
    other.send({ type: "resume", cursor: initial.cursor })
    expect((await other.next("projection")).count).toBe(0)
    const status = required(
      (await next.state()).installed[0].rooms?.find((r) => r.room === room),
    )
    await next.run({
      ...access,
      op: "grantRoom",
      approval: status.approval,
      alarms: true,
    })
    expect(await b.closed).toBe(1008)
    const fresh = connect(next)
    await fresh.next("hello")
    fresh.send({ type: "resume", cursor: batch.cursor })
    expect((await fresh.next("projection")).count).toBe(1)
    expect((await fresh.next("ready")).sequence).toBe(1)
  } finally {
    await next.cleanup()
  }
})

test("dispatcher failure and capacity return retry without acknowledgement or broadcast", async () => {
  const h = harness(true, options)
  const gate = Promise.withResolvers<void>()
  const dispatch = spyOn(h.service, "dispatch")
    .mockImplementation(async () => {
      await gate.promise
      throw Error("private failure")
    })
    .mockRejectedValueOnce(Error("private failure"))
  try {
    await activate(h)
    const c = connect(h)
    await c.join()
    c.send(command)
    expect(await c.next("error")).toEqual({
      type: "error",
      eventId: command.eventId,
      code: "retry",
    })
    for (let i = 0; i < 5; i++) c.send({ ...command, eventId: `queue${i}` })
    expect(await c.next("error")).toEqual({
      type: "error",
      eventId: "queue4",
      code: "retry",
    })
    gate.resolve()
    for (let i = 0; i < 4; i++)
      expect((await c.next("error")).code).toBe("retry")
    expect(dispatch).toHaveBeenCalledTimes(5)
    expect(c.queue).toEqual([])
  } finally {
    gate.resolve()
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test.if(process.env.TEST_WORKER_DOCKER === "1")(
  "two real sockets survive Supabase removal, retry locally, then cold start a new handler",
  async () => {
    const launches = spyOn(runner, "launch")
    const h = harness(true, { ...options, idleMs: 500 })
    const containers = () => {
      const result = Bun.spawnSync([
        "docker",
        "ps",
        "-aq",
        "--filter",
        `label=open-bot.worker=${h.instance}`,
      ])
      expect(result.exitCode).toBe(0)
      return result.stdout.toString().trim()
    }
    try {
      await activate(h)
      const a = connect(h),
        b = connect(h, secondSession(h))
      await Promise.all([a.join(), b.join()])
      expect(containers()).toBe("")
      launches.mockClear()
      const other = { ...command, eventId: "other", amount: 2 }
      a.send(command)
      b.send(other)
      async function observe(client: typeof a, id: string) {
        const frames = [
          await client.read(),
          await client.read(),
          await client.read(),
        ]
        const batches = frames.filter((f) => f.type === "batch")
        expect(batches.map((f) => f.sequence)).toEqual([1, 2])
        expect(batches[1].events[0].value).toBe(3)
        const receipt = required(frames.find((f) => f.type === "receipt"))
        expect(receipt.eventId).toBe(id)
        return { batches, receipt }
      }
      const first = await observe(a, command.eventId)
      const second = await observe(b, other.eventId)
      expect(first.batches).toEqual(second.batches)
      expect([first.receipt.sequence, second.receipt.sequence].sort()).toEqual([
        1, 2,
      ])
      expect(launches).toHaveBeenCalledTimes(1)
      for (let i = 0; i < 100 && containers(); i++) await Bun.sleep(50)
      expect(containers()).toBe("")
      for (const client of [a, b]) {
        client.send({ type: "ping" })
        await client.next("pong")
      }
      b.send(command)
      expect(await b.next("receipt")).toEqual(first.receipt)
      a.send({ ...command, amount: 2 })
      expect((await a.next("error")).code).toBe("conflict")
      expect(launches).toHaveBeenCalledTimes(1)
      expect(containers()).toBe("")
      a.send({ ...command, eventId: "after-idle" })
      const next = await b.next("batch")
      expect(next).toMatchObject({
        sequence: 3,
        events: [{ type: "count", value: 4 }],
      })
      expect(await a.next("batch")).toEqual(next)
      expect((await a.next("receipt")).sequence).toBe(3)
      expect(launches).toHaveBeenCalledTimes(2)
      const audit = h.audit.recent().filter((e) => e.trigger === "room")
      expect(audit.map((e) => e.status)).toEqual([200, 200, 200, 409, 200])
      expect(JSON.stringify(audit)).not.toContain(command.eventId)
    } finally {
      launches.mockRestore()
      await h.cleanup()
    }
  },
  60000,
)

test("the activation decision must include the reviewed socket and grants no room by itself", async () => {
  const h = harness(true, options)
  try {
    fixture(h.db, plugin).stage()
    const [candidate] = (await h.state()).staged
    expect(candidate.socket).toBeTrue()
    const action = {
      op: "activate",
      operationId: crypto.randomUUID(),
      candidate,
    }
    expect(
      (
        await h.post({
          ...action,
          candidate: { ...candidate, socket: undefined },
        })
      ).status,
    ).toBe(409)
    expect((await h.run(action)).state).toBe("running")
    for (let n = 0; n < 50; n++) {
      const result = await h.run({
        op: "progress",
        operationId: action.operationId,
      })
      if (result.state === "completed") break
      await Bun.sleep(10)
    }
    expect((await h.state()).installed[0]).toMatchObject({
      socket: true,
      rooms: [],
    })
    expect(await connect(h).closed).toBe(1006)
  } finally {
    await h.cleanup()
  }
})

test("a saturated room refuses new work before dispatch and still replays an authorized receipt", async () => {
  const h = harness(true, options)
  const dispatch = counter(h)
  const raw = new Database(h.db.objects.path)
  try {
    const access = await activate(h)
    const peer = connect(h)
    await peer.join()
    peer.send(command)
    await peer.next("batch")
    const receipt = await peer.next("receipt")
    raw.run(
      "UPDATE worker_room_usage_v1 SET entries=524288 WHERE scope='global'",
    )
    const fresh = { ...command, eventId: "busy" }
    peer.send(fresh)
    expect(await peer.next("error")).toEqual({
      type: "error",
      eventId: "busy",
      code: "retry",
    })
    const response = await h.post({
      op: "increment",
      ...access,
      eventId: fresh.eventId,
      amount: 1,
    })
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("60")
    peer.send(command)
    expect(await peer.next("receipt")).toEqual(receipt)
    peer.send({ ...command, amount: 2 })
    expect((await peer.next("error")).code).toBe("conflict")
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(peer.queue).toEqual([])
    raw.run("UPDATE worker_room_usage_v1 SET entries=1 WHERE scope='global'")
    peer.send(fresh)
    expect((await peer.next("batch")).sequence).toBe(2)
    expect((await peer.next("receipt")).sequence).toBe(2)
    expect(dispatch).toHaveBeenCalledTimes(2)
    const successful = h.audit
      .recent()
      .filter((e) => e.trigger === "room" && e.status === 200)
    expect(successful.map((e) => e.commitMs !== undefined)).toEqual([
      true,
      false,
      true,
    ])
    expect(successful.map((e) => e.fanoutMs !== undefined)).toEqual([
      true,
      false,
      true,
    ])
  } finally {
    raw.close()
    dispatch.mockRestore()
    await h.cleanup()
  }
})
