// One host-owned protocol. The manifest declares only the application
// command and event. Control owns the handshake, cursor and connection.
export const ROOM_PATH = "/rooms"
export const ROOM_PROTOCOL = "openbot.rooms.v1"
export const ROOM_SOCKET = {
  path: ROOM_PATH,
  protocol: ROOM_PROTOCOL,
  binding: "ROOMS",
  commands: { increment: { amount: "integer" } },
  events: { count: { value: "integer" } },
} as const
export type WorkerSocket = typeof ROOM_SOCKET

export type RoomClientFrame =
  | { type: "resume"; cursor: string | null }
  | { type: "increment"; eventId: string; amount: number }
  | { type: "ping" }

export const REPLAY_GROUP = 8
type Count = { type: "count"; value: number }

export type RoomServerFrame =
  | { type: "hello"; connection: string; period: string; revision: string }
  | { type: "projection"; sequence: number; count: number; cursor: string }
  | {
      type: "batch"
      sequence: number
      events: Count[]
      cursor: string
    }
  | { type: "ready"; sequence: number }
  | { type: "receipt"; eventId: string; sequence: number }
  | { type: "error"; eventId: string; code: "retry" | "conflict" }
  | { type: "pong" }

type Fields = Record<string, unknown>

function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function exact(value: Fields, ...fields: string[]) {
  return (
    Object.keys(value).length === fields.length &&
    fields.every((key) => Object.hasOwn(value, key))
  )
}

export function isWorkerSocket(value: unknown): value is WorkerSocket {
  if (!record(value) || !exact(value, ...Object.keys(ROOM_SOCKET))) return false
  const { binding, protocol, path, commands, events } = value
  return (
    binding === ROOM_SOCKET.binding &&
    protocol === ROOM_PROTOCOL &&
    path === ROOM_PATH &&
    record(commands) &&
    exact(commands, "increment") &&
    record(commands.increment) &&
    exact(commands.increment, "amount") &&
    commands.increment.amount === ROOM_SOCKET.commands.increment.amount &&
    record(events) &&
    exact(events, "count") &&
    record(events.count) &&
    exact(events.count, "value") &&
    events.count.value === ROOM_SOCKET.events.count.value
  )
}

function integer(v: unknown, min = 0): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min
}
function cursor(v: unknown) {
  return typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v)
}
function eventId(v: unknown) {
  return typeof v === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(v)
}
function uuid(v: unknown) {
  return (
    typeof v === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
  )
}

export function isRoomClientFrame(value: unknown): value is RoomClientFrame {
  if (!record(value)) return false
  switch (value.type) {
    case "ping":
      return exact(value, "type")
    case "resume":
      return (
        exact(value, "type", "cursor") &&
        (value.cursor === null || cursor(value.cursor))
      )
    case "increment":
      return (
        exact(value, "type", "eventId", "amount") &&
        eventId(value.eventId) &&
        integer(value.amount, 1) &&
        value.amount <= 1000
      )
    default:
      return false
  }
}

// A replay frame covers consecutive commits ending at its sequence.
// Validate every absolute count before the client advances its cursor.
export function isRoomEvents(events: unknown): events is Count[] {
  if (!Array.isArray(events) || !events.length || events.length > REPLAY_GROUP)
    return false
  for (const event of events)
    if (
      !record(event) ||
      !exact(event, "type", "value") ||
      event.type !== "count" ||
      !integer(event.value)
    )
      return false
  return true
}

export function isRoomServerFrame(value: unknown): value is RoomServerFrame {
  if (!record(value)) return false
  switch (value.type) {
    case "pong":
      return exact(value, "type")
    case "hello":
      return (
        exact(value, "type", "connection", "period", "revision") &&
        uuid(value.connection) &&
        uuid(value.period) &&
        typeof value.revision === "string" &&
        (uuid(value.revision) || /^[a-f0-9]{1,64}$/.test(value.revision))
      )
    case "projection":
      return (
        exact(value, "type", "sequence", "count", "cursor") &&
        integer(value.sequence) &&
        integer(value.count) &&
        cursor(value.cursor)
      )
    case "batch":
      return (
        exact(value, "type", "sequence", "events", "cursor") &&
        isRoomEvents(value.events) &&
        integer(value.sequence, value.events.length) &&
        cursor(value.cursor)
      )
    case "ready":
      return exact(value, "type", "sequence") && integer(value.sequence)
    case "receipt":
      return (
        exact(value, "type", "eventId", "sequence") &&
        eventId(value.eventId) &&
        integer(value.sequence, 1)
      )
    case "error":
      return (
        exact(value, "type", "eventId", "code") &&
        eventId(value.eventId) &&
        (value.code === "retry" || value.code === "conflict")
      )
    default:
      return false
  }
}
