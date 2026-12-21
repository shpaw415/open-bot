import { expect, spyOn, test } from "bun:test"
import { user } from "./fixtures.test-support"
import { cookie, harness } from "./listener.test-support"
import {
  activate,
  command,
  connect,
  path,
  room,
  secondSession,
} from "./room.test-support"

const options = { objects: true, sockets: true } as const
const change = { effect: "object.commit", count: 1, alarmMs: -1 } as const
const retry = {
  type: "error",
  code: "retry",
  eventId: command.eventId,
} as const

test("a reconnecting room cannot consume the entire listener command budget", async () => {
  const h = harness(true, options)
  const dispatch = spyOn(h.service, "dispatch").mockResolvedValue(change)
  try {
    const { target } = await activate(h)
    const scope = { ...target, user, actor: user }
    for (const name of ["other", "third"])
      h.db.objects.grant({ ...scope, room: name }, false)

    // Duplicates exercise admission without starting a fresh handler per frame.
    for (const name of [room, "other"]) {
      const route = path.replace(room, name)
      for (let attempt = 0; attempt < 2; attempt++) {
        const socket = connect(h, cookie, route)
        await socket.join()
        for (let i = 0; i < 60; i++) {
          socket.send(command)
          if (attempt === 0 && i === 0) await socket.next("batch")
          expect((await socket.next("receipt")).sequence).toBe(1)
        }
        socket.ws.close()
        await socket.closed
      }
      const overflow = connect(h, cookie, route)
      await overflow.join()
      overflow.send(command)
      expect(await overflow.next("error")).toEqual(retry)
    }
    const third = connect(h, cookie, path.replace(room, "third"))
    await third.join()
    third.send(command)
    expect(await third.next("error")).toEqual(retry)
    expect(dispatch).toHaveBeenCalledTimes(2)
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
}, 15000)

test("disconnect aborts in-flight and queued commands and fan-out skips a revoked peer", async () => {
  const h = harness(true, options)
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const dispatch = spyOn(h.service, "dispatch")
    .mockResolvedValue(change)
    .mockImplementationOnce(async (_, __, signal) => {
      started.resolve(signal)
      await release.promise
      return change
    })
  try {
    const access = await activate(h)
    const sender = connect(h)
    const peer = connect(h, secondSession(h))
    const survivor = connect(h)
    const [{ hello }] = await Promise.all([
      sender.join(),
      peer.join(),
      survivor.join(),
    ])
    sender.send(command)
    sender.send({ ...command, eventId: "queued" })
    sender.send({ type: "ping" })
    // The pong confirms both commands arrived before the disconnect.
    await sender.next("pong")
    const signal = await started.promise
    await h.run({
      op: "disconnectRoom",
      ...access,
      connection: hello.connection,
    })
    expect(await sender.closed).toBe(4001)
    expect(signal.aborted).toBeTrue()
    survivor.send({ ...command, eventId: "valid" })
    survivor.send({ type: "ping" })
    await survivor.next("pong")
    h.db.deleteSession("second")
    release.resolve()
    expect((await survivor.next("batch")).sequence).toBe(1)
    expect(await survivor.next("receipt")).toEqual({
      type: "receipt",
      eventId: "valid",
      sequence: 1,
    })
    expect(await peer.closed).toBe(1008)
    expect(peer.queue).toEqual([])
    expect(dispatch).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve()
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test("an oversized guest broadcast cannot enter the log, client projection or audit", async () => {
  const h = harness(true, options)
  const invalid = { ...change, events: ["private-payload".repeat(4096)] }
  const dispatch = spyOn(h.service, "dispatch")
    .mockResolvedValue(change)
    .mockResolvedValueOnce(invalid)
  try {
    const { target } = await activate(h)
    const sender = connect(h)
    const peer = connect(h, secondSession(h))
    await Promise.all([sender.join(), peer.join()])
    sender.send(command)
    expect(await sender.next("error")).toEqual(retry)
    const scope = { ...target, user, actor: user, room }
    expect(h.db.objects.replay(scope, 0)).toEqual([])
    const fresh = connect(h)
    expect((await fresh.join()).initial).toEqual({
      type: "projection",
      sequence: 0,
      count: 0,
      cursor: expect.any(String),
    })
    sender.send(command)
    const batch = await peer.next("batch")
    expect(batch).toEqual({
      type: "batch",
      sequence: 1,
      events: [{ type: "count", value: 1 }],
      cursor: expect.any(String),
    })
    expect((await sender.next("batch")).sequence).toBe(1)
    expect((await sender.next("receipt")).sequence).toBe(1)
    expect(JSON.stringify(h.audit.recent())).not.toContain("private-payload")
    expect(dispatch).toHaveBeenCalledTimes(2)
  } finally {
    dispatch.mockRestore()
    await h.cleanup()
  }
})

test.if(process.env.TEST_WORKER_DOCKER === "1")(
  "a second room progresses through the same Supabase slot before a full room drains",
  async () => {
    const h = harness(true, options)
    const release = Promise.withResolvers<void>()
    // Hold only the first admission so the cold burst is reproducible. All
    // admitted commands go through the real pool and the same dedicated slot.
    const run = h.service.dispatch
    const dispatch = spyOn(h.service, "dispatch")
      .mockImplementationOnce(async (...args) => {
        await release.promise
        return run(...args)
      })
      .mockImplementation(run)
    try {
      const { target } = await activate(h)
      const scope = { ...target, user, actor: user, room }
      h.db.objects.grant({ ...scope, room: "quiet" }, true)
      const hot = [connect(h), connect(h)]
      const overflow = connect(h)
      const quiet = connect(h, cookie, path.replace(room, "quiet"))
      await Promise.all([...hot, overflow, quiet].map((peer) => peer.join()))
      for (const [i, peer] of hot.entries()) {
        for (let j = 0; j < 4; j++)
          peer.send({ ...command, eventId: `burst-${i}-${j}` })
        peer.send({ type: "ping" })
        await peer.next("pong")
      }
      overflow.send(command)
      expect(await overflow.next("error")).toEqual(retry)
      release.resolve()
      quiet.send(command)
      expect((await quiet.next("batch")).sequence).toBe(1)
      expect((await quiet.next("receipt")).sequence).toBe(1)
      expect(h.db.objects.projection(scope).sequence).toBeLessThan(8)
      for (let sequence = 1; sequence <= 8; sequence++)
        expect((await overflow.next("batch")).sequence).toBe(sequence)
      expect(h.db.objects.projection(scope)).toEqual({ count: 8, sequence: 8 })
      expect(
        h.audit
          .recent()
          .some((entry) => entry.trigger === "room" && entry.queueMs > 0),
      ).toBeTrue()
    } finally {
      release.resolve()
      dispatch.mockRestore()
      await h.cleanup()
    }
  },
  60000,
)
