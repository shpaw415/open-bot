import { expect } from "bun:test"
import {
  cookie,
  origin,
} from "../../apps/control/src/workers/listener.test-support"
import {
  activate,
  command,
  connect,
  type Listener,
  path,
  secondSession,
} from "../../apps/control/src/workers/room.test-support"
import { resetSoon } from "./desktop"
import type { Edge } from "./proxy"

function client(edge: Edge, session = cookie) {
  return connect(
    edge,
    session,
    path,
    {},
    { ca: edge.ca, serverName: new URL(origin).hostname },
  )
}
export async function joinRooms(h: Listener, edge: Edge, account: string) {
  const grant = await activate(h, account)
  const a = client(edge),
    b = client(edge, secondSession(h, account))
  try {
    const [{ initial }] = await Promise.all([a.join(), b.join()])
    const commands = [command, { ...command, eventId: "evt-2" }]
    a.send(commands[0])
    b.send(commands[1])
    const events = await Promise.all(
      [a, b].map(async (c, index) => {
        const batches = []
        let receipt: number | undefined
        for (let i = 0; i < 3; i++) {
          const frame = await c.read()
          if (frame.type === "batch") batches.push(frame)
          else if (frame.type === "receipt") {
            expect(frame.eventId).toBe(commands[index].eventId)
            receipt = frame.sequence
          } else throw Error("Unexpected room frame")
        }
        expect(batches.map((b) => b.sequence)).toEqual([1, 2])
        expect(batches.flatMap((b) => b.events.map((e) => e.value))).toEqual([
          1, 2,
        ])
        return { receipt, batches }
      }),
    )
    expect(events.map((e) => e.receipt).sort()).toEqual([1, 2])
    expect(events[0].batches).toEqual(events[1].batches)
    return { grant, cursor: initial.cursor, batches: events[0].batches }
  } finally {
    a.ws.close()
    b.ws.close()
  }
}
export async function resumeRoom(
  h: Listener,
  edge: Edge,
  room: Awaited<ReturnType<typeof joinRooms>>,
) {
  const c = client(edge)
  try {
    await c.next("hello")
    c.send({ type: "resume", cursor: room.cursor })
    expect(await c.next("batch")).toEqual({
      ...room.batches[1],
      events: room.batches.flatMap((b) => b.events),
    })
    expect((await c.next("ready")).sequence).toBe(2)
    resetSoon(h)
    expect(await c.next("batch")).toMatchObject({
      sequence: 3,
      events: [{ type: "count", value: 0 }],
    })
    c.send({ type: "ping" })
    await c.next("pong")
    await h.run({ ...room.grant, op: "revokeRoom" })
    expect(await c.closed).toBe(1008)
    expect(await client(edge).closed).toBe(1006)
    expect(edge.deniedUpgrades()).toEqual(["404"])
  } finally {
    c.ws.close()
  }
}
