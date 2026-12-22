import { expect, test } from "bun:test"
import intake from "../../../examples/workers/intake/open-bot.plugin.json"
import ledger from "../../../examples/workers/ledger/open-bot.plugin.json"
import live from "../../../examples/workers/live-room/open-bot.plugin.json"
import occupancy from "../../../examples/workers/occupancy/open-bot.plugin.json"
import counter from "../../../examples/workers/room-counter/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import { parsePluginManifest, pluginPermissionSummary } from "./manifest"
import {
  isRoomClientFrame,
  isRoomServerFrame,
  isWorkerSocket,
  ROOM_SOCKET,
  type RoomClientFrame,
  type RoomServerFrame,
  workerDescriptor,
} from "./worker"
import { ROOM_PROTOCOL_V2 } from "./worker-room"

const author = (input: unknown) =>
  parsePluginManifest(JSON.stringify(input), "author")

test("live rooms are an explicit owner-only authoring contract", () => {
  const parsed = author(live)
  if (!parsed.ok || !parsed.manifest.worker?.socket)
    throw Error("Bad live room example")
  expect(author(parsed.manifest)).toEqual(parsed)
  expect(parsePluginManifest(JSON.stringify(parsed.manifest)).ok).toBe(false)
  const descriptor = workerDescriptor(parsed.manifest.worker)
  expect(descriptor.socket).toEqual(ROOM_SOCKET)
  expect<unknown>(descriptor.objects).toEqual(counter.worker.objects)
  expect(descriptor.routes).toEqual([])
  expect(pluginPermissionSummary(parsed.manifest).join(" ")).toContain(
    "Owner-only WebSocket /rooms · openbot.rooms.v1 via ROOMS",
  )
  const room = author(counter)
  if (!room.ok || !room.manifest.worker) throw Error("Bad room counter")
  expect(workerDescriptor(room.manifest.worker).socket).toBeUndefined()
  expect(pluginPermissionSummary(room.manifest).join(" ")).not.toContain(
    "WebSocket",
  )
  const declaration = schema.properties.worker.properties.socket
  expect([...declaration.required].sort()).toEqual(
    Object.keys(ROOM_SOCKET).sort(),
  )
  expect(declaration.oneOf[0].const).toEqual(ROOM_SOCKET)
})

test("a WebSocket declaration requires the exact room, protocol, operations and event shapes", () => {
  expect(isWorkerSocket(live.worker.socket)).toBe(true)
  for (const value of [
    null,
    false,
    [],
    {},
    ...[
      { path: "/rooms?key=x" },
      { path: "/rooms/" },
      { protocol: "openbot.rooms.v2" },
      { binding: "OTHER" },
      { commands: undefined },
      { commands: { increment: { amount: "string" } } },
      { commands: { increment: { amount: "integer", room: "string" } } },
      { commands: { ...ROOM_SOCKET.commands, delete: {} } },
      { events: [] },
      { events: { count: { value: "integer", session: "string" } } },
      { events: { ...ROOM_SOCKET.events, state: {} } },
      { public: true },
      { residency: "always" },
    ].map((patch) => ({ ...ROOM_SOCKET, ...patch })),
  ]) {
    expect(isWorkerSocket(value)).toBe(false)
    expect(
      author({ ...live, worker: { ...live.worker, socket: value } }).ok,
    ).toBe(false)
  }
  for (const fixture of [intake, ledger]) {
    expect(
      author({ ...fixture, worker: { ...fixture.worker, socket: ROOM_SOCKET } })
        .ok,
    ).toBe(false)
  }
})

test("room client frames cannot choose identity, replay position or deployment", () => {
  const increment = { type: "increment", eventId: "evt-1", amount: 1 } as const
  for (const frame of [
    increment,
    { ...increment, eventId: "_".repeat(64), amount: 1000 },
    { type: "ping" },
    { type: "resume", cursor: null },
    { type: "resume", cursor: "-".repeat(128) },
  ] satisfies RoomClientFrame[]) {
    expect(isRoomClientFrame(frame)).toBe(true)
    expect(isRoomClientFrame({ ...frame, room: "other" })).toBe(false)
  }
  for (const frame of [
    null,
    [],
    {},
    { type: "resume" },
    { type: "resume", cursor: 1 },
    { type: "resume", cursor: "" },
    { type: "resume", cursor: "a".repeat(129) },
    { type: "resume", cursor: "x=" },
    ...[0, -1, 1.2, 1001, "1", NaN, Infinity].map((amount) => ({
      ...increment,
      amount,
    })),
    ...["", "x".repeat(65), "a b", null].map((eventId) => ({
      ...increment,
      eventId,
    })),
    { ...increment, sequence: 22 },
    { ...increment, target: "x" },
    { ...increment, actor: "bob" },
    Object.create(increment),
  ])
    expect(isRoomClientFrame(frame)).toBe(false)
})

test("room server frames carry only complete authorized projections, batches and fixed acknowledgements", () => {
  const hello = {
    type: "hello",
    connection: crypto.randomUUID(),
    period: crypto.randomUUID(),
    revision: "a".repeat(32),
  } as const
  const batch: RoomServerFrame = {
    type: "batch",
    sequence: 1,
    events: [{ type: "count", value: 2 }],
    cursor: "cur_1",
  }
  for (const frame of [
    hello,
    { ...hello, revision: crypto.randomUUID() },
    batch,
    { ...batch, sequence: 8, events: Array(8).fill(batch.events[0]) },
    { type: "projection", count: 0, sequence: 0, cursor: "cur_0" },
    { type: "pong" },
    { type: "receipt", eventId: "evt-1", sequence: 1 },
    { type: "ready", sequence: 0 },
    { type: "error", code: "retry", eventId: "evt-2" },
    { type: "error", code: "conflict", eventId: "evt-1" },
  ] satisfies RoomServerFrame[]) {
    expect(isRoomServerFrame(frame)).toBe(true)
    expect(isRoomServerFrame({ ...frame, privateState: "s" })).toBe(false)
    expect(isRoomClientFrame(frame)).toBe(false)
  }
  for (const frame of [
    { ...hello, connection: "ab" },
    { ...hello, period: "grant" },
    { ...hello, revision: "?" },
    { ...batch, events: [] },
    { ...batch, sequence: 9, events: Array(9).fill(batch.events[0]) },
    {
      ...batch,
      sequence: 2,
      events: [{ type: "count", value: -1 }, ...batch.events],
    },
    { ...batch, events: [...batch.events, ...batch.events] },
    { ...batch, sequence: 0 },
    { ...batch, sequence: 1.3 },
    { ...batch, cursor: null },
    ...[-1, 1.1, Number.MAX_SAFE_INTEGER + 1].map((value) => ({
      ...batch,
      events: [{ type: "count", value }],
    })),
    { ...batch, events: [{ type: "count", value: 1, session: 1 }] },
    { type: "ready", sequence: -1 },
    { type: "receipt", sequence: 0, eventId: "abc" },
    { type: "error", code: "unknown", eventId: "abc" },
  ])
    expect(isRoomServerFrame(frame)).toBe(false)
})

test("occupancy requires matching v2 methods, socket and complete peak events", () => {
  const valid = author(occupancy)
  expect(valid.ok).toBeTrue()
  if (!valid.ok || !valid.manifest.worker)
    throw Error("Occupancy fixture invalid")
  expect(
    schema.properties.worker.properties.objects.items.oneOf[1].const,
  ).toEqual(occupancy.worker.objects[0])
  expect(schema.properties.worker.properties.socket.oneOf[1].const).toEqual(
    occupancy.worker.socket,
  )
  expect(pluginPermissionSummary(valid.manifest).join(" ")).toContain(
    "decrement",
  )
  for (const [base, socket] of [
    [live, occupancy.worker.socket],
    [occupancy, live.worker.socket],
  ] as const) {
    expect(
      author({ ...base, worker: { ...base.worker, socket } }).ok,
    ).toBeFalse()
  }
  const frame = { type: "decrement", amount: 1, eventId: "leave" }
  expect(isRoomClientFrame(frame)).toBeFalse()
  expect(isRoomClientFrame(frame, ROOM_PROTOCOL_V2)).toBeTrue()
  const batch = {
    type: "batch",
    cursor: "x",
    sequence: 2,
    events: [
      { type: "count", value: 2, peak: 2 },
      { type: "count", value: 1, peak: 2 },
    ],
  }
  expect(isRoomServerFrame(batch)).toBeFalse()
  expect(isRoomServerFrame(batch, ROOM_PROTOCOL_V2)).toBeTrue()
  batch.events[1].peak = 0
  expect(isRoomServerFrame(batch, ROOM_PROTOCOL_V2)).toBeFalse()
})
