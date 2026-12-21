import { afterEach, expect, jest, test } from "bun:test"
import { type RoomView, roomClient } from "./worker-room-client"
import { period, target, wire } from "./worker-room-client.test-support"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  jest.useRealTimers()
})
function setup(version: 1 | 2 = 1) {
  jest.useFakeTimers()
  const { Socket, sockets } = wire()
  const originalSocket = globalThis.WebSocket
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  globalThis.WebSocket = Socket
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: new URL("https://dashboard.example:9443/chat?token=never"),
    },
  })
  cleanup.push(() => {
    globalThis.WebSocket = originalSocket
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else Reflect.deleteProperty(globalThis, "window")
  })
  let state: RoomView | undefined
  const client = roomClient(
    target,
    "blue",
    period,
    (v) => {
      state = v
    },
    version,
  )
  cleanup.push(client.close)
  client.join()
  return { ...client, sockets, first: sockets[0], view: () => state }
}

test("resume from the last complete batch and retry one lost receipt with its original ID", () => {
  const h = setup()
  expect(h.first.url).toBe(
    "wss://dashboard.example:9443/api/worker-pilot/rooms/live-room/blue",
  )
  expect(h.first.protocol).toBe("openbot.rooms.v1")
  h.increment()
  expect(h.first.sent).toEqual([])
  h.first.connect()
  expect(h.first.sent).toEqual([{ type: "resume", cursor: null }])
  expect(h.view()?.count).toBe(7)
  h.increment()
  h.increment()
  const command = h.first.sent[1]
  if (command.type !== "increment") throw Error("expected increment")
  expect(h.first.sent).toHaveLength(2)
  expect(h.view()?.pending).toBeTrue()
  h.first.batch(3, 8)
  h.first.batch(3, 999)
  expect(h.view()?.count).toBe(8)
  h.first.batch(5, 10)
  expect(h.view()?.phase).toBe("retrying")
  jest.advanceTimersByTime(500)
  const next = h.sockets[1]
  h.first.batch(4, 99)
  next.hello()
  expect(next.sent).toEqual([{ type: "resume", cursor: "cursor-3" }])
  next.receive({
    type: "batch",
    sequence: 5,
    cursor: "cursor-5",
    events: [
      { type: "count", value: 0 },
      { type: "count", value: 9 },
    ],
  })
  expect(next.sent).toHaveLength(1)
  next.ready(5)
  expect(next.sent[1]).toEqual(command)
  next.receive({ type: "receipt", eventId: command.eventId, sequence: 3 })
  expect(h.view()).toMatchObject({ phase: "live", pending: false, count: 9 })
})

test("heartbeats stay local and a missed pong reconnects once, until unmount", () => {
  const h = setup()
  h.first.connect()
  jest.advanceTimersByTime(15000)
  expect(h.first.sent.at(-1)).toEqual({ type: "ping" })
  h.first.receive({ type: "pong" })
  jest.advanceTimersByTime(15000)
  expect(h.first.sent).toHaveLength(3)
  jest.advanceTimersByTime(10500)
  expect(h.sockets).toHaveLength(2)
  h.close()
  jest.advanceTimersByTime(60000)
  expect(h.sockets[1].readyState).toBe(3)
  expect(h.sockets).toHaveLength(2)
})

for (const code of [1008, 4001]) {
  test(`terminal close ${code} discards visible data and stops reconnects`, () => {
    const h = setup()
    h.first.connect()
    h.first.onclose({ code })
    jest.advanceTimersByTime(60000)
    expect(h.sockets).toHaveLength(1)
    expect(h.view()?.phase).toBe("closed")
    expect(h.view()?.count).toBeUndefined()
  })
}

for (const changed of [
  { period: crypto.randomUUID() },
  { revision: crypto.randomUUID() },
]) {
  test(`new ${Object.keys(changed)[0]} cannot inherit a pending command or cursor`, () => {
    const h = setup()
    h.first.connect()
    h.increment()
    h.first.onclose({ code: 1013 })
    jest.advanceTimersByTime(500)
    h.sockets[1].hello(changed)
    expect(h.sockets[1].sent).toEqual([])
    expect(h.view()?.phase).toBe("closed")
  })
}

test("retryable failures back off even when the handshake succeeds and stop before receipts expire", () => {
  const h = setup()
  h.first.connect()
  h.increment()
  const command = h.first.sent[1]
  if (command.type !== "increment") throw Error("expected increment")
  for (const delay of [500, 1000, 2000, 4000, 8000, 16000]) {
    const socket = h.sockets.at(-1)
    socket?.receive({ type: "error", eventId: command.eventId, code: "retry" })
    jest.advanceTimersByTime(delay - 1)
    expect(h.sockets.at(-1)).toBe(socket)
    jest.advanceTimersByTime(1)
    if (delay === 16000) break
    const next = h.sockets.at(-1)
    next?.connect()
    expect(next?.sent[1]).toEqual(command)
  }
  expect(h.sockets).toHaveLength(6)
  expect(h.view()?.phase).toBe("offline")
  jest.advanceTimersByTime(86400000)
  h.join()
  h.sockets[6].connect()
  expect(h.sockets[6].sent).toHaveLength(1)
  expect(h.view()?.phase).toBe("closed")
})

test("discard a partial frame and recover a compacted cursor with a fresh projection", () => {
  const h = setup()
  h.first.connect()
  h.first.onmessage({ data: '{"type":"batch","cursor":"wrong"' })
  jest.advanceTimersByTime(500)
  const next = h.sockets[1]
  next.hello()
  expect(next.sent).toEqual([{ type: "resume", cursor: "two" }])
  next.receive({
    type: "projection",
    sequence: 500,
    count: 10,
    cursor: "fresh",
  })
  next.ready(500)
  expect(h.view()).toMatchObject({ phase: "live", count: 10 })
  h.increment()
  const command = next.sent[1]
  if (command.type !== "increment") throw Error("expected increment")
  next.receive({ type: "error", eventId: command.eventId, code: "conflict" })
  jest.advanceTimersByTime(30000)
  expect(h.sockets).toHaveLength(2)
  expect(h.view()?.phase).toBe("closed")
})

test("v2 reconnect retries the exact decrement and refuses a regressing peak", () => {
  const h = setup(2)
  expect(h.first.protocol).toBe("openbot.rooms.v2")
  h.first.hello()
  h.first.receive({
    type: "projection",
    sequence: 2,
    count: 3,
    peak: 5,
    cursor: "two",
  })
  h.first.ready(2)
  h.decrement()
  const cmd = h.first.sent[1]
  expect(cmd).toMatchObject({ type: "decrement", amount: 1 })
  h.first.receive({
    type: "batch",
    sequence: 3,
    events: [{ type: "count", value: 2, peak: 5 }],
    cursor: "three",
  })
  expect(h.view()).toMatchObject({ count: 2, peak: 5, pending: true })
  h.first.onclose({ code: 1006 })
  jest.advanceTimersByTime(500)
  const retry = h.sockets[1]
  retry.hello()
  expect(retry.sent[0]).toEqual({ type: "resume", cursor: "three" })
  retry.ready(3)
  expect(retry.sent[1]).toEqual(cmd)
  retry.receive({
    type: "batch",
    sequence: 5,
    events: [
      { type: "count", value: 5, peak: 5 },
      { type: "count", value: 4, peak: 4 },
    ],
    cursor: "five",
  })
  expect(h.view()?.phase).toBe("retrying")
})

test("a competing decrement clears the refused command without losing the live count", () => {
  const h = setup(2)
  h.first.hello()
  h.first.receive({
    type: "projection",
    sequence: 1,
    count: 1,
    peak: 2,
    cursor: "one",
  })
  h.first.ready(1)
  h.decrement()
  const command = h.first.sent[1]
  if (command.type !== "decrement") throw Error("Expected decrement")
  h.first.receive({
    type: "batch",
    sequence: 2,
    events: [{ type: "count", value: 0, peak: 2 }],
    cursor: "two",
  })
  h.first.receive({ type: "error", eventId: command.eventId, code: "conflict" })
  expect(h.view()).toMatchObject({
    count: 0,
    peak: 2,
    phase: "live",
    pending: false,
    conflict: true,
  })
  h.decrement()
  expect(h.first.sent).toHaveLength(2)
  h.increment()
  expect(h.first.sent[2].type).toBe("increment")
})
