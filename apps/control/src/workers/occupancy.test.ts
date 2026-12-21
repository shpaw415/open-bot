import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { fixture, required, user } from "./fixtures.test-support"
import { harness, ref } from "./listener.test-support"
import {
  activate,
  activateOccupancy,
  command,
  connect,
  occupancyPath,
  path,
  plugin,
  room,
  secondSession,
  v2Headers,
} from "./room.test-support"

const options = { objects: true, sockets: true } as const
test("occupancy migration requires matching consent, preserves state and prevents a v1 rollback grant", async () => {
  const h = harness(true, options)
  const sql = new Database(h.db.objects.path)
  const dispatch = spyOn(h.service, "dispatch").mockResolvedValue({
    effect: "object.commit",
    count: 4,
    alarmMs: 60000,
  })
  try {
    const first = await activate(h)
    const v1 = connect(h)
    const { initial } = await v1.join()
    await h.run({ ...first, op: "increment", amount: 4, eventId: "old" })
    expect(await connect(h, undefined, path, v2Headers).closed).toBe(1006)
    const upgrade = fixture(h.db, "occupancy", undefined, user, (raw) =>
      raw.replace('"occupancy"', '"live-room"'),
    ).stage()
    expect((await h.state()).staged[0]?.namespace).toBe("rooms.v2")
    await h.service.activate(upgrade)
    expect(await v1.closed).toBe(1008)
    const current = required((await h.state()).installed[0])
    const state = required(current.rooms?.[0])
    expect(state).toMatchObject({
      version: 1,
      period: null,
      status: "paused",
      decrement: false,
    })
    const target = ref(current)
    const grant = {
      op: "grantRoom",
      target,
      room,
      approval: state.approval,
      period: null,
      alarms: false,
    }
    const migrate = { ...grant, version: 2, from: 1, decrement: false }
    for (const invalid of [
      grant,
      { ...migrate, from: null },
      { ...migrate, from: 2 },
      { ...migrate, decrement: 1 },
      { ...migrate, approval: null },
    ]) {
      expect((await h.post(invalid)).status).toBe(409)
    }
    const { period } = await h.run(migrate)
    expect((await h.post(migrate)).status).toBe(409)
    expect((await h.state()).installed[0].rooms?.[0]).toMatchObject({
      version: 2,
      floor: 1,
      alarms: false,
      status: "paused",
    })
    expect(await connect(h).closed).toBe(1006)
    const live = connect(h, undefined, path, v2Headers)
    await live.next("hello")
    live.send({ type: "resume", cursor: initial.cursor })
    expect(await live.next("projection")).toMatchObject({
      sequence: 1,
      count: 4,
      peak: 4,
    })
    await live.next("ready")
    live.send({ ...command, type: "decrement" })
    expect(await live.closed).toBe(1008)
    expect(
      (
        await h.post({
          target,
          room,
          period,
          op: "decrement",
          eventId: "denied",
          amount: 1,
        })
      ).status,
    ).toBe(409)
    expect(dispatch).toHaveBeenCalledTimes(1)
    const previous = required((await h.state()).previous?.[0])
    const reverted = await h.service.activate({
      user,
      plugin,
      id: previous.id,
      digest: previous.digest,
      parent: target.revision,
      rollback: true,
      ownerConfirmed: true,
    })
    const revision = required(reverted.frameRevision)
    const scope = { user, plugin, revision, actor: user, room }
    expect(() => h.db.objects.grant(scope, true)).toThrow()
    expect(() =>
      sql.run(
        "UPDATE worker_rooms_v1 SET revision=?,period='legacy',alarms=1,floor=sequence WHERE room=?",
        [revision, room],
      ),
    ).toThrow("Room version mismatch")
    expect(
      sql.query("SELECT count,peak,sequence,period FROM worker_rooms_v1").get(),
    ).toEqual({ count: 4, peak: 4, sequence: 1, period: null })
    expect(
      h.db.objects.grant({ ...scope, room: "another" }, false),
    ).toBeString()
  } finally {
    dispatch.mockRestore()
    sql.close()
    await h.cleanup()
  }
})

test("occupancy commands bind the method, retain peak through replay and reject stale or invalid changes", async () => {
  const h = harness(true, options)
  const dispatch = spyOn(h.service, "dispatch").mockImplementation(
    async (_, value) => {
      const { count, method, amount } = value as {
        count: number
        method: string
        amount: number
      }
      return {
        effect: "object.commit",
        count: method === "increment" ? count + amount : count - amount,
        alarmMs: -1,
      }
    },
  )
  try {
    const grant = await activateOccupancy(h, user, true, false)
    const enter = { ...grant, op: "increment", amount: 2, eventId: "enter" }
    const leave = { ...enter, op: "decrement", eventId: "leave" }
    expect((await h.post(leave)).status).toBe(409)
    expect(dispatch).not.toHaveBeenCalled()
    const before = await h.run(enter)
    expect(before.receipt).toEqual({
      sequence: 1,
      count: 2,
      peak: 2,
      eventId: "enter",
    })
    expect((await h.post({ ...leave, eventId: "enter" })).status).toBe(409)
    const after = await h.run(leave)
    expect(after.receipt).toEqual({
      sequence: 2,
      count: 0,
      peak: 2,
      eventId: "leave",
    })
    expect(await h.run(leave)).toEqual(after)
    expect(await h.run(enter)).toEqual(before)
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[1][1]).toMatchObject({
      version: 2,
      method: "decrement",
      count: 2,
      peak: 2,
      alarms: false,
    })
    const scope = { user, actor: user, ...grant.target, room }
    const store = h.db.objects
    expect(store.replay(scope, 0)).toEqual([
      { sequence: 1, events: [{ type: "count", value: 2, peak: 2 }] },
      { sequence: 2, events: [{ type: "count", value: 0, peak: 2 }] },
    ])
    const next = store.command(scope, "next", 1)
    if (!("snapshot" in next)) throw Error("Expected new command")
    for (const change of [
      { count: 2, alarmMs: -1 },
      { count: 1, alarmMs: 1000 },
    ]) {
      expect(() => store.commit(next.snapshot, change)).toThrow()
    }
    const peer = connect(h, undefined, occupancyPath, v2Headers)
    await peer.join()
    const renewed = store.grant(scope, false, {
      version: 2,
      from: 2,
      decrement: false,
    })
    expect(renewed).not.toBe(grant.period)
    expect(() =>
      store.commit(next.snapshot, { count: 1, alarmMs: -1 }),
    ).toThrow()
    expect(() => store.replay(scope, 0)).toThrow()
    peer.send(command)
    expect(await peer.closed).toBe(1008)
    expect(store.projection(scope)).toEqual({ sequence: 2, count: 0, peak: 2 })
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test("two authorized sessions race for the last occupant with one commit and one conflict", async () => {
  const h = harness(true, options)
  const dispatch = spyOn(h.service, "dispatch").mockResolvedValue({
    effect: "object.commit",
    count: 0,
    alarmMs: -1,
  })
  try {
    const grant = await activateOccupancy(h, user, true, false)
    const scope = { ...grant.target, room, user, actor: user }
    const seed = h.db.objects.command(scope, "first", 1)
    if (!("snapshot" in seed)) throw Error("Expected a new room")
    h.db.objects.commit(seed.snapshot, { count: 1, alarmMs: -1 })
    const peers = [
      connect(h, undefined, occupancyPath, v2Headers),
      connect(h, secondSession(h), occupancyPath, v2Headers),
    ]
    try {
      await Promise.all(peers.map((c) => c.join()))
      for (const [i, c] of peers.entries())
        c.send({ type: "decrement", amount: 1, eventId: `leave-${i}` })
      const results = await Promise.all(
        peers.map(async (c, i) => {
          expect(await c.next("batch")).toMatchObject({
            sequence: 2,
            events: [{ type: "count", value: 0, peak: 1 }],
          })
          const frame = await c.read()
          const eventId = `leave-${i}`
          expect(frame).toEqual(
            frame.type === "receipt"
              ? { type: "receipt", eventId, sequence: 2 }
              : { type: "error", eventId, code: "conflict" },
          )
          return frame.type
        }),
      )
      expect(results.sort()).toEqual(["error", "receipt"])
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(h.db.objects.projection(scope)).toEqual({
        sequence: 2,
        count: 0,
        peak: 1,
      })
    } finally {
      for (const c of peers) c.ws.close()
    }
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
})
