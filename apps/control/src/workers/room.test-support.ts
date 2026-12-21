import { expect } from "bun:test"
import {
  isRoomServerFrame,
  ROOM_PROTOCOL,
  ROOM_PROTOCOL_V2,
  type RoomServerFrame,
} from "../../../../packages/plugin-kit/src/worker-room"
import { sha256 } from "../passwords"
import { fixture, required, user } from "./fixtures.test-support"
import {
  cookie,
  type harness,
  headers,
  management,
  origin,
} from "./listener.test-support"

export type Listener = ReturnType<typeof harness>
export const plugin = "live-room"
export const room = "demo"
export const path = `${management}/rooms/${plugin}/${room}`
export const command = { type: "increment", eventId: "evt-1", amount: 1 }

export function secondSession(h: Listener, account = user) {
  const token = crypto.randomUUID()
  h.db.createSession({
    id: "second",
    userId: account,
    tokenHash: sha256(token),
    expiresAt: Date.now() + 600000,
  })
  return `ob_session=${token}`
}

export async function activate(h: Listener, account = user) {
  const row = await h.service.activate(
    fixture(h.db, plugin, undefined, account).stage(),
  )
  const target = { plugin, revision: required(row.frameRevision) }
  const { period } = await h.run({
    op: "grantRoom",
    room,
    target,
    period: null,
    approval: null,
    alarms: true,
  })
  return { room, period, target }
}

export const occupancyPath = `${management}/rooms/occupancy/${room}`
export const v2Headers = { "sec-websocket-protocol": ROOM_PROTOCOL_V2 }
export async function activateOccupancy(
  h: Listener,
  account = user,
  decrement = true,
  alarms = true,
) {
  const row = await h.service.activate(
    fixture(h.db, "occupancy", undefined, account).stage(),
  )
  const target = { plugin: "occupancy", revision: required(row.frameRevision) }
  const { period } = await h.run({
    op: "grantRoom",
    target,
    room,
    period: null,
    approval: null,
    version: 2,
    from: null,
    decrement,
    alarms,
  })
  return { target, room, period }
}

export function connect(
  h: Pick<Listener, "port">,
  session = cookie,
  route = path,
  extra: Record<string, string> = {},
  tls?: { ca: string; serverName: string },
) {
  const protocol =
    extra["sec-websocket-protocol"] === ROOM_PROTOCOL_V2
      ? ROOM_PROTOCOL_V2
      : ROOM_PROTOCOL
  const Socket = WebSocket as typeof WebSocket & {
    new (
      url: string,
      options: { headers: Record<string, string>; tls?: typeof tls },
    ): WebSocket
  }
  const ws = new Socket(`${tls ? "wss" : "ws"}://127.0.0.1:${h.port}${route}`, {
    tls,
    headers: {
      ...(tls ? { host: tls.serverName } : headers),
      cookie: session,
      origin,
      ...(tls ? {} : { "x-original-uri": route }),
      "sec-websocket-protocol": ROOM_PROTOCOL,
      ...extra,
    },
  })
  const closed = Promise.withResolvers<number>()
  const queue: RoomServerFrame[] = []
  let changed = Promise.withResolvers<void>()
  ws.onmessage = ({ data }) => {
    const frame = JSON.parse(String(data))
    if (!isRoomServerFrame(frame, protocol)) throw Error("Invalid server frame")
    queue.push(frame)
    changed.resolve()
  }
  ws.onerror = () => closed.resolve(1006)
  ws.onclose = ({ code }) => closed.resolve(code)
  async function read() {
    while (!queue.length) {
      changed = Promise.withResolvers<void>()
      await Promise.race([
        changed.promise,
        closed.promise.then((code) => {
          throw Error(`Socket closed ${code} waiting for frame`)
        }),
      ])
    }
    return required(queue.shift())
  }
  async function next<T extends RoomServerFrame["type"]>(type: T) {
    const frame = await read()
    expect(frame.type).toBe(type)
    return frame as Extract<RoomServerFrame, { type: T }>
  }
  const send = (frame: unknown) => ws.send(JSON.stringify(frame))
  async function join() {
    const hello = await next("hello")
    send({ type: "resume", cursor: null })
    const initial = await next("projection")
    expect((await next("ready")).sequence).toBe(initial.sequence)
    return { hello, initial }
  }
  return { ws, send, read, next, join, queue, closed: closed.promise }
}
