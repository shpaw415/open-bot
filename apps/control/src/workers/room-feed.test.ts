import { expect, test } from "bun:test"
import {
  ROOM_PROTOCOL,
  ROOM_PROTOCOL_V2,
  type RoomServerFrame,
} from "../../../../packages/plugin-kit/src/worker-room"
import { sha256 } from "../passwords"
import { fixture, required, setup, user } from "./fixtures.test-support"
import { headers, origin } from "./listener.test-support"
import { workerObjects } from "./objects"
import { command, path, plugin, room } from "./room.test-support"
import { type RoomSocket, roomGateway } from "./room-gateway"

async function fixtureGateway(v2 = false) {
  const protocol = v2 ? ROOM_PROTOCOL_V2 : ROOM_PROTOCOL
  const name = v2 ? "occupancy" : plugin
  const h = setup()
  const { db, service } = h
  const token = crypto.randomUUID()
  db.createSession({
    id: "owner",
    userId: user,
    tokenHash: sha256(token),
    expiresAt: Date.now() + 600000,
  })
  const row = await service.activate(fixture(db, name).stage())
  const scope = {
    user,
    actor: user,
    plugin: name,
    room,
    revision: required(row.frameRevision),
  }
  const period = db.objects.grant(
    scope,
    true,
    v2 ? { version: 2, from: null, decrement: true } : undefined,
  )
  const pilot = {
    owner: user,
    origin,
    objects: true,
    sockets: true,
    proxyIp: "127.0.0.1",
    service,
  } as const
  const objects = workerObjects(db, service, user)
  const gateway = roomGateway(db, pilot, objects)
  const request = new Request(origin + path.replace(plugin, name), {
    headers: {
      ...headers,
      origin,
      cookie: `ob_session=${token}`,
      "x-original-uri": path.replace(plugin, name),
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-protocol": protocol,
    },
  })
  function open() {
    let socket!: RoomSocket
    const messages: RoomServerFrame[] = []
    const ready = Promise.withResolvers<void>()
    const peer = {
      buffered: 0,
      code: 0,
      sendText(body: string) {
        const frame = JSON.parse(body)
        messages.push(frame)
        if (frame.type === "ready") ready.resolve()
        return body.length
      },
      close(code = 1000) {
        peer.code = code
      },
      terminate() {
        peer.code = 1006
      },
      getBufferedAmount: () => peer.buffered,
    }
    expect(
      gateway.upgrade(request, pilot.proxyIp, (data, headers) => {
        expect(headers["sec-websocket-protocol"]).toBe(protocol)
        socket = data
        socket.open(peer)
        return true
      }),
    ).toBeTrue()
    function resume(cursor: string | null = null) {
      socket.message(JSON.stringify({ type: "resume", cursor }))
    }
    return { socket, peer, messages, ready: ready.promise, resume }
  }
  function fill(start: number, end: number) {
    for (let i = start; i <= end; i++) {
      const next = db.objects.command(scope, `item${i}`, 1)
      if (!("snapshot" in next)) throw Error("fixture collision")
      db.objects.commit(next.snapshot, { count: i, alarmMs: -1 })
    }
  }
  return { ...h, gateway, objects, open, scope, period, fill }
}

test("replay hands off exactly once to a commit during catch-up, using a projection beyond 128 batches", async () => {
  const h = await fixtureGateway()
  try {
    const a = h.open()
    a.resume()
    await a.ready
    const initial = a.messages[1]
    if (initial.type !== "projection") throw Error("missing projection")
    a.socket.close()
    h.fill(1, 16)
    const b = h.open()
    h.service.dispatch = async () => ({
      effect: "object.commit",
      count: 17,
      alarmMs: -1,
    })
    b.resume(initial.cursor)
    expect(b.messages).toHaveLength(2)
    await h.objects.command(
      h.scope,
      room,
      h.period,
      command.eventId,
      1,
      () => {},
      h.service.stopped,
    )
    await b.ready
    const frames = b.messages.filter((m) => m.type === "batch")
    expect(frames.map((m) => m.sequence)).toEqual([8, 16, 17])
    expect(frames.flatMap((m) => m.events.map((event) => event.value))).toEqual(
      Array.from({ length: 17 }, (_, i) => i + 1),
    )
    expect(b.messages.at(-1)).toEqual({ type: "ready", sequence: 17 })
    b.socket.close()
    h.fill(18, 129)
    const c = h.open()
    c.resume(initial.cursor)
    await c.ready
    expect(c.messages.map((m) => m.type)).toEqual([
      "hello",
      "projection",
      "ready",
    ])
    expect(c.messages[1]).toMatchObject({ count: 129, sequence: 129 })
  } finally {
    await h.close()
  }
})

test("replay stops before sending another chunk on logout, and a slow consumer cannot hold a queue", async () => {
  const h = await fixtureGateway()
  try {
    const a = h.open()
    a.resume()
    await a.ready
    const initial = a.messages[1]
    if (initial.type !== "projection") throw Error("missing projection")
    a.peer.buffered = 32768
    expect(
      h.gateway.status(h.scope, room, h.period).connections[0].backlog,
    ).toBe(32768)
    a.socket.message(JSON.stringify({ type: "ping" }))
    expect(a.peer.code).toBe(1006)
    expect(h.gateway.status(h.scope, room, h.period).connections).toEqual([])
    h.fill(1, 24)
    const b = h.open()
    b.resume(initial.cursor)
    expect(b.messages).toHaveLength(2)
    h.db.deleteSession("owner")
    await Bun.sleep(30)
    expect(b.peer.code).toBe(1008)
    expect(b.messages).toHaveLength(2)
  } finally {
    await h.close()
  }
})

test("disconnect releases admission and heartbeats are subject to the frame rate limit", async () => {
  const h = await fixtureGateway()
  try {
    const a = h.open()
    a.resume()
    await a.ready
    for (let i = 0; i < 61; i++)
      a.socket.message(JSON.stringify({ type: "ping" }))
    expect(a.messages.filter((m) => m.type === "pong")).toHaveLength(61)
    a.socket.close()
    expect(h.gateway.status(h.scope, room, h.period).connections).toEqual([])
    const b = h.open()
    b.resume()
    await b.ready
    for (let i = 0; i < 120; i++)
      b.socket.message(JSON.stringify({ type: "ping" }))
    expect(b.peer.code).toBe(1013)
    expect(h.gateway.status(h.scope, room, h.period).connections).toEqual([])
  } finally {
    await h.close()
  }
})

test("v2 retention gaps restore count and peak while a slow peer is dropped", async () => {
  const h = await fixtureGateway(true)
  try {
    const slow = h.open()
    slow.resume()
    await slow.ready
    const first = slow.messages[1]
    if (first.type !== "projection") throw Error("missing projection")
    h.fill(1, 129)
    const resumed = h.open()
    resumed.resume(first.cursor)
    await resumed.ready
    expect(resumed.messages[1]).toMatchObject({
      type: "projection",
      sequence: 129,
      count: 129,
      peak: 129,
    })
    slow.peer.buffered = 32768
    slow.socket.message(JSON.stringify({ type: "ping" }))
    expect(slow.peer.code).toBe(1006)
    resumed.socket.message(JSON.stringify({ type: "ping" }))
    expect(resumed.messages.at(-1)).toEqual({ type: "pong" })
    expect(h.gateway.status(h.scope, room, h.period).connections).toHaveLength(
      1,
    )
  } finally {
    await h.close()
  }
})
