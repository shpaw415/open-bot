import { isRoomEvents } from "../../../packages/plugin-kit/src/worker-room"

// A cursor belongs to a single room and membership period. Start from the
// authorized snapshot again on a grant change or after replay expires.
export type RoomState = Readonly<{ sequence: number; count: number }>

function pair(
  value: unknown,
  a: string,
  b: string,
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 2 &&
    Object.hasOwn(value, a) &&
    Object.hasOwn(value, b)
  )
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

// SQLite commits one count per sequence. A replay frame can carry several.
// Publish the final count and cursor only after validating the entire frame.
export function applyRoomBatches(
  current: RoomState,
  batches: unknown,
): RoomState {
  if (!Array.isArray(batches) || batches.length > 128) return current
  let state = current
  for (const batch of batches) {
    if (!pair(batch, "sequence", "events")) break
    const { sequence, events } = batch
    if (!integer(sequence) || sequence === 0) break
    if (sequence <= state.sequence) continue
    if (!isRoomEvents(events) || sequence !== state.sequence + events.length)
      break
    state = { sequence, count: events[events.length - 1].value }
  }
  return state
}
