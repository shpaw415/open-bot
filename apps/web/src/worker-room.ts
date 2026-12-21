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

// rooms.v1 sends exactly one absolute count per batch. Publish count and
// cursor together. On a gap or a partial batch retry from the last good cursor.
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
    if (
      sequence !== state.sequence + 1 ||
      !Array.isArray(events) ||
      events.length !== 1
    )
      break
    const [event] = events
    if (
      !pair(event, "type", "value") ||
      event.type !== "count" ||
      !integer(event.value)
    )
      break
    state = { sequence, count: event.value }
  }
  return state
}
