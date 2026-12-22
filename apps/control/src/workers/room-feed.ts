import { createHmac, timingSafeEqual } from "node:crypto"
import type { Db, ObjectReceipt } from "@open-bot/db"
import {
  REPLAY_GROUP,
  type RoomServerFrame,
} from "../../../../packages/plugin-kit/src/worker-room"
import { unavailable } from "./placement"
import type { RoomAccess } from "./room-auth"

// A deployment authority is private, survives control restarts and is replaced
// after restore. A connection ID or a sender-supplied number is never a cursor.
function cursors(access: RoomAccess) {
  const { scope, installation, authority, period, floor } = access
  const context = JSON.stringify([
    access.protocol,
    scope.user,
    installation,
    scope.plugin,
    scope.revision,
    scope.room,
    period,
    floor,
  ])
  function issue(sequence: number) {
    const position = Buffer.alloc(8)
    position.writeBigUInt64BE(BigInt(sequence))
    const tag = createHmac("sha256", authority)
      .update(context)
      .update(position)
      .digest()
    return Buffer.concat([position, tag]).toString("base64url")
  }
  function read(cursor: string | null) {
    if (!cursor || cursor.length !== 54) return
    const bytes = Buffer.from(cursor, "base64url")
    if (bytes.length !== 40) return
    const sequence = Number(bytes.readBigUInt64BE())
    if (!Number.isSafeInteger(sequence) || sequence < floor) return
    if (timingSafeEqual(Buffer.from(cursor), Buffer.from(issue(sequence))))
      return sequence
  }
  return { issue, read }
}

// During replay SQLite buffers live commits. Each connection retains at most
// one page and a high-water mark. No await between catching up and going live.
export function roomFeed(
  db: Db,
  access: RoomAccess,
  send: (frame: RoomServerFrame) => void,
) {
  const { scope, check } = access
  const cursor = cursors(access)
  let sequence = 0,
    high = 0,
    started = false,
    ready = false
  function batch(next: number, value: number, peak?: number) {
    if (next <= sequence) return
    if (next !== sequence + 1) throw unavailable()
    send({
      type: "batch",
      sequence: next,
      events: [
        { type: "count", value, ...(peak === undefined ? {} : { peak }) },
      ],
      cursor: cursor.issue(next),
    })
    sequence = next
  }
  function projection() {
    const state = db.objects.projection(scope)
    send({ type: "projection", ...state, cursor: cursor.issue(state.sequence) })
    sequence = state.sequence
  }
  async function resume(token: string | null) {
    if (started) throw unavailable()
    started = true
    check()
    const after = cursor.read(token)
    high = db.objects.projection(scope).sequence
    if (after === undefined || after > high) projection()
    else {
      sequence = after
      while (sequence < high) {
        if (high - after > 128) {
          projection()
          break
        }
        let rows: ReturnType<Db["objects"]["replay"]>
        try {
          rows = db.objects.replay(scope, sequence)
        } catch {
          // Compacted history requires an authorized new projection.
          check()
          projection()
          break
        }
        if (!rows.length) throw unavailable()
        for (let i = 0; i < rows.length; i += REPLAY_GROUP) {
          const group = rows.slice(i, i + REPLAY_GROUP)
          const next = group[group.length - 1].sequence
          if (next !== sequence + group.length) throw unavailable()
          send({
            type: "batch",
            sequence: next,
            events: group.map((row) => row.events[0]),
            cursor: cursor.issue(next),
          })
          sequence = next
          if (group.length === REPLAY_GROUP) {
            await Bun.sleep(0)
            check()
          }
        }
      }
    }
    ready = true
    send({ type: "ready", sequence })
  }
  function commit({ sequence: next, count, peak }: ObjectReceipt) {
    if (ready) batch(next, count, peak)
    else high = Math.max(high, next)
  }
  return { resume, commit, ready: () => ready }
}
