import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"

export type SiteRoomScope = {
  site: string
  host: string
  member: string
  build: string
  generation: number
  room: "main"
}

type Position = { sequence: number; count: number }
export class SiteEventConflict extends Error {}

function unavailable() {
  return Error("Site room unavailable")
}

// The room belongs to the site. Only retries from the same member and
// route in this generation may reuse an earlier receipt.
function receiptKey(scope: SiteRoomScope, eventId: string, amount: number) {
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(eventId) ||
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    amount > 1000
  )
    throw unavailable()
  const { site, host, member, build, generation, room } = scope
  return createHash("sha256")
    .update(
      JSON.stringify([site, host, member, build, generation, room, eventId]),
    )
    .digest("hex")
}

const history = 128

// Validate the pilot counter and its retained tail before a deployment
// takes ownership. A newer format or a broken receipt chain must never be
// silently replaced by an empty room.
export function prepareSiteRoom(sql: Database, site: string) {
  sql.run(
    "INSERT OR IGNORE INTO site_rooms(site,sequence,count,cursor_key) VALUES(?,0,0,lower(hex(randomblob(32))))",
    [site],
  )
  const room = sql
    .query<Position & { key: string }, [string]>(
      "SELECT sequence,count,cursor_key AS key FROM site_rooms WHERE site=?",
    )
    .get(site)
  if (
    !room ||
    !Number.isSafeInteger(room.sequence) ||
    room.sequence < 0 ||
    !Number.isSafeInteger(room.count) ||
    !/^[a-f0-9]{64}$/.test(room.key)
  )
    throw unavailable()
  const tail = sql
    .query<Position & { amount: number; receipt: string }, [string, number]>(
      "SELECT sequence,count,amount,receipt FROM site_room_events WHERE site=? ORDER BY sequence DESC LIMIT ?",
    )
    .all(site, history + 1)
  if (tail.length !== Math.min(room.sequence, history)) throw unavailable()
  let { sequence, count } = room
  for (const row of tail) {
    if (
      row.sequence !== sequence ||
      row.count !== count ||
      !Number.isSafeInteger(row.amount) ||
      row.amount < 1 ||
      row.amount > 1000 ||
      !/^[a-f0-9]{64}$/.test(row.receipt)
    )
      throw unavailable()
    sequence--
    count -= row.amount
  }
  if (count < sequence || count > 1000 * sequence) throw unavailable()
}

export function siteLiveStore(sql: Database) {
  function state({
    site,
    build,
    generation,
    member,
    room,
    host,
  }: SiteRoomScope) {
    if (room !== "main" || !host) throw unavailable()
    const row = sql
      .query<Position & { key: string }, [string, string, string, number]>(
        `SELECT r.sequence,r.count,r.cursor_key AS key
      FROM hosted_sites s JOIN site_rooms r ON r.site=s.id
      JOIN site_programs p ON p.build=s.active
      JOIN users u ON u.id=s.owner AND u.disabled=0 AND u.must_change_password=0
      JOIN users m ON m.id=? AND m.disabled=0 AND m.must_change_password=0
      WHERE s.id=? AND s.active=? AND s.generation=? AND json_extract(p.metadata,'$.live')=1
      AND (m.id=s.owner OR EXISTS(SELECT 1 FROM site_viewers WHERE site=s.id AND viewer=m.id))`,
      )
      .get(member, site, build, generation)
    if (!row) throw unavailable()
    return row
  }

  function events(scope: SiteRoomScope, after: number) {
    const { sequence } = state(scope)
    if (!Number.isSafeInteger(after) || after < 0 || after > sequence)
      throw unavailable()
    return sql
      .query<Position, [string, number]>(
        "SELECT sequence,count FROM site_room_events WHERE site=? AND sequence>? ORDER BY sequence",
      )
      .all(scope.site, after)
  }
  function prior(site: string, key: string, amount: number) {
    const row = sql
      .query<Position & { amount: number }, [string, string]>(
        "SELECT sequence,count,amount FROM site_room_events WHERE site=? AND receipt=?",
      )
      .get(site, key)
    if (!row) return
    if (row.amount !== amount) throw new SiteEventConflict()
    return { sequence: row.sequence, count: row.count }
  }
  function receipt(scope: SiteRoomScope, eventId: string, amount: number) {
    state(scope)
    return prior(scope.site, receiptKey(scope, eventId, amount), amount)
  }
  function commit(
    scope: SiteRoomScope,
    eventId: string,
    amount: number,
    expectedSequence: number,
    count: number,
    check: () => void,
  ) {
    // Worker execution happened outside SQLite. Under the writer lock, renew
    // the gateway's session/domain check and refuse a stale calculation.
    check()
    const current = state(scope)
    const key = receiptKey(scope, eventId, amount)
    const found = prior(scope.site, key, amount)
    if (found) return found
    if (
      expectedSequence !== current.sequence ||
      !Number.isSafeInteger(count) ||
      count !== current.count + amount
    )
      throw unavailable()
    const sequence = current.sequence + 1
    sql.run("UPDATE site_rooms SET sequence=?,count=? WHERE site=?", [
      sequence,
      count,
      scope.site,
    ])
    sql.run(
      "INSERT INTO site_room_events(site,sequence,count,receipt,amount) VALUES(?,?,?,?,?)",
      [scope.site, sequence, count, key, amount],
    )
    sql.run("DELETE FROM site_room_events WHERE site=? AND sequence<=?", [
      scope.site,
      sequence - history,
    ])
    return { sequence, count }
  }
  return {
    room(scope: SiteRoomScope) {
      const { sequence, count } = state(scope)
      return { sequence, count }
    },
    roomKey(scope: SiteRoomScope) {
      return state(scope).key
    },
    events: sql.transaction(events).deferred,
    receipt: sql.transaction(receipt).deferred,
    commit: sql.transaction(commit).immediate,
  }
}
