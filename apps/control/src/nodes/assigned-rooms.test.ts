import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { required, user } from "../workers/fixtures.test-support"
import { harness } from "../workers/listener.test-support"
import {
  activate,
  activateOccupancy,
  command,
  connect,
  type Listener,
  secondSession,
} from "../workers/room.test-support"
import type { Peer } from "./ssh"
import { docker } from "./ssh-test-support"
import { type WorkerGrant, workerDigest } from "./worker-grant"
import { workerNode } from "./worker-test-support"

const options = { objects: true, sockets: true, assignedRooms: true } as const
function setup() {
  const h = harness(true, options)
  h.db.placement.register({
    id: "assigned",
    region: "east",
    kinds: ["worker"],
    cpuMillis: 2000,
    memoryMiB: 512,
    diskMiB: 2048,
    volumeSlots: 1,
  })
  h.db.placement.quota("worker", 4, 2)
  return { h, pilot: required(h.assignedRooms) }
}
function target(peer: Peer) {
  return {
    peer,
    node: "assigned",
    region: "east",
    diskMiB: 128,
    expiresAt: Date.now() + 90000,
  }
}

const increment = {
  method: "increment",
  eventId: command.eventId,
  amount: command.amount,
} as const
const fake = () =>
  target({
    address: "127.0.0.1",
    port: 2222,
    user: "test",
    identity: "/test/id",
    knownHosts: "/test/hosts",
  })

test("a room transfer requires the reviewed membership, method, event and snapshot", async () => {
  const { h, pilot } = setup()
  try {
    const access = await activateOccupancy(h, user, false, false)
    const request = { ...access, ...increment }
    expect(() =>
      pilot.reserve({ ...request, period: "stale" }, fake()),
    ).toThrow()
    expect(() =>
      pilot.reserve({ ...request, method: "decrement" }, fake()),
    ).toThrow()
    expect(() =>
      pilot.reserve({ ...request, method: undefined as never }, fake()),
    ).toThrow()
    expect(() => pilot.reserveAlarm("missing", fake())).toThrow()
    expect(h.db.placement.active()).toHaveLength(0)
    const { grant, arm } = pilot.reserve(request, fake())
    expect(grant.audience).toBe("room-owner")
    expect(JSON.stringify(grant)).not.toContain(access.period)
    expect(JSON.stringify(grant)).not.toContain(command.eventId)
    expect(() => arm("bad", () => true)).toThrow()
    const hash = workerDigest(grant)
    let checks = 0
    arm(hash, () => {
      checks++
      return false
    })
    expect(() => arm(hash, () => true)).toThrow()
    const action = {
      ...access,
      op: "increment",
      eventId: command.eventId,
      amount: 1,
    }
    expect((await h.post({ ...action, amount: 2 })).status).toBe(409)
    expect((await h.post({ ...action, eventId: "other" })).status).toBe(409)
    expect(checks).toBe(0)
    expect((await h.post(action)).status).toBe(409)
    expect(checks).toBe(1)
    expect((await h.post(action)).status).toBe(409)
    expect(checks).toBe(1)
    expect((await h.state()).installed[0].placement).toBeUndefined()
    expect(
      h.db.placement.activeByGeneration(grant.assignment.generation),
    ).toEqual(grant.assignment)
    expect(() => pilot.reserve(request, fake())).toThrow()
    await pilot.shutdown()
    expect(() => pilot.reserve(request, fake())).toThrow()
  } finally {
    await h.cleanup()
  }
}, 30000)

test("an intervening commit makes a previously reviewed room snapshot unusable", async () => {
  const { h, pilot } = setup()
  try {
    const access = await activate(h)
    const { grant, arm } = pilot.reserve({ ...access, ...increment }, fake())
    const scope = { ...access.target, user, actor: user, room: access.room }
    const result = h.db.objects.command(scope, "another", 2)
    if (!("snapshot" in result)) throw Error("Expected a fresh command")
    h.db.objects.commit(result.snapshot, { count: 2, alarmMs: -1 })
    expect(() => arm(workerDigest(grant), () => true)).toThrow()
    expect(h.db.objects.projection(scope).sequence).toBe(1)
    expect(
      h.db.placement.activeByGeneration(grant.assignment.generation),
    ).toEqual(grant.assignment)
  } finally {
    await h.cleanup()
  }
}, 30000)

async function withNode(
  h: Listener,
  exercise: (
    node: Awaited<ReturnType<typeof workerNode>>,
  ) => Promise<WorkerGrant>,
) {
  const node = await workerNode()
  let generation: string
  try {
    const grant = await exercise(node)
    generation = grant.assignment.generation
    expect(h.db.placement.activeByGeneration(generation)).toMatchObject({
      desired: "stopped",
      observed: "stopped",
    })
    expect(readFileSync(join(node.dir, "worker.lock"), "utf8")).toBe(
      `${workerDigest(grant)}X`,
    )
    expect(
      docker(
        "ps",
        "-aq",
        "--filter",
        `label=open-bot.worker=node-${generation}`,
      ),
    ).toBe("")
  } finally {
    await node.close()
  }
  h.db.placement.removed("assigned", generation)
}

const ssh = test.skipIf(
  process.env.TEST_NODE_DOCKER !== "1" ||
    process.env.TEST_WORKER_DOCKER !== "1",
)

ssh(
  "assigned room commits once for two sockets, replays after restart and resets only on separate approval",
  async () => {
    const { h, pilot } = setup()
    let keep = false
    const access = await (async () => {
      try {
        const access = await activate(h)
        const a = connect(h),
          b = connect(h, secondSession(h))
        await Promise.all([a.join(), b.join()])
        await withNode(h, async (node) => {
          const { grant, arm } = pilot.reserve(
            { ...access, ...increment },
            target(node.peer),
          )
          arm(node.provision(grant), () => true)
          a.send(command)
          b.send(command)
          for (const client of [a, b]) {
            expect((await client.next("batch")).events).toEqual([
              { type: "count", value: 1 },
            ])
            expect((await client.next("receipt")).sequence).toBe(1)
          }
          a.send({ ...command, amount: 3 })
          expect((await a.next("error")).code).toBe("conflict")
          return grant
        })
        a.ws.close()
        b.ws.close()
        keep = true
        return access
      } finally {
        await h.cleanup(keep)
      }
    })()
    const next = harness(true, { ...options, reopen: h.dir })
    try {
      const resumed = required(next.assignedRooms)
      const replay = await next.run({
        ...access,
        op: "increment",
        eventId: command.eventId,
        amount: 1,
      })
      expect(replay.receipt.sequence).toBe(1)
      expect(() =>
        resumed.reserve({ ...access, ...increment }, fake()),
      ).toThrow()
      const scope = { ...access.target, user, actor: user, room: access.room }
      const sql = new Database(next.db.objects.path)
      try {
        sql.run("UPDATE worker_room_alarms_v1 SET due=0")
      } finally {
        sql.close()
      }
      const due = required(next.db.objects.due(user)[0])
      expect(resumed.due()).toBeUndefined()
      next.db.deleteSession("owner")
      await withNode(next, async (node) => {
        const { grant, arm } = resumed.reserveAlarm(
          due.delivery,
          target(node.peer),
        )
        expect(grant.audience).toBe("room-reset")
        arm(node.provision(grant), () => true)
        const end = performance.now() + 15000
        while (
          !next.db.objects.replay(scope, 1).length &&
          performance.now() < end
        )
          await Bun.sleep(100)
        expect(next.db.objects.replay(scope, 1)).toEqual([
          { sequence: 2, events: [{ type: "count", value: 0 }] },
        ])
        expect(next.db.objects.due(user)).toEqual([])
        expect(next.service.placement(scope)).toBeUndefined()
        return grant
      })
    } finally {
      await next.cleanup()
    }
  },
  45000,
)

ssh(
  "assigned v2 keeps the peak on control and withdrawal after cleanup prevents commit",
  async () => {
    const { h, pilot } = setup()
    try {
      const access = await activateOccupancy(h, user, true, false)
      for (const [method, amount, eventId] of [
        ["increment", 3, "add"],
        ["decrement", 1, "subtract"],
        ["increment", 2, "withdraw"],
        ["increment", 2, "late"],
      ] as const) {
        await withNode(h, async (node) => {
          const { grant, arm } = pilot.reserve(
            { ...access, method, amount, eventId },
            target(node.peer),
          )
          const clock = spyOn(performance, "now")
          try {
            let stopped = false
            arm(node.provision(grant), () => {
              if (
                h.db.placement.activeByGeneration(grant.assignment.generation)
                  ?.observed === "stopped"
              ) {
                stopped = true
                if (eventId === "late")
                  clock.mockReturnValue(performance.now() + 11000)
                if (eventId === "withdraw") return false
              }
              return true
            })
            const action = { ...access, op: method, amount, eventId }
            if (eventId === "withdraw" || eventId === "late") {
              expect((await h.post(action)).status).toBe(409)
              expect(stopped).toBeTrue()
              expect((await h.post(action)).status).toBe(409)
            } else expect((await h.run(action)).receipt.peak).toBe(3)
          } finally {
            clock.mockRestore()
          }
          return grant
        })
      }
      expect(
        (await h.run({ ...access, op: "replay", after: null })).projection,
      ).toEqual({ count: 2, peak: 3, sequence: 2 })
      expect((await h.state()).installed[0].placement).toBeUndefined()
    } finally {
      await h.cleanup()
    }
  },
  45000,
)
