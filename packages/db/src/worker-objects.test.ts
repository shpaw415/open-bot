import { Database } from "bun:sqlite"
import { afterEach, expect, setSystemTime, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type Db,
  type ObjectScope,
  openDatabase,
  pauseWorkerSnapshot,
  RoomEventConflict,
} from "./index"
import { objectStore, roomLogLimits } from "./worker-objects"

const owner = "owner",
  plugin = "counter"
const cleanup: (() => void)[] = []
afterEach(() => {
  setSystemTime()
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function install(
  db: Db,
  id = "installation",
  version = "1",
  namespace = "rooms",
  stateVersion: 1 | 2 = 1,
) {
  const objects = [
    {
      binding: "ROOMS",
      namespace,
      version: stateVersion,
      methods: stateVersion === 1 ? ["increment"] : ["increment", "decrement"],
      alarms: true,
    },
  ]
  const payload = JSON.stringify({
    snapshot: { manifest: { worker: { objects } } },
  })
  const staged = db.workers.stage(owner, plugin, null, payload)
  db.createInstalledPlugin({
    id,
    userId: owner,
    pluginId: plugin,
    version,
    manifest: JSON.stringify({ worker: { entry: "worker.ts" }, version }),
    enabled: true,
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  })
  const revision = db.installedPlugin(owner, plugin)?.frameRevision
  if (!revision) throw Error("fixture")
  db.workers.promote(
    owner,
    plugin,
    staged.id,
    id,
    revision,
    crypto.randomUUID(),
  )
  return { user: owner, actor: owner, plugin, revision, room: "chat" }
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "room-db-"))
  const path = join(dir, "control.sqlite")
  let db = openDatabase(path)
  db.createUser({
    id: owner,
    role: "admin",
    email: "test@invalid",
    passwordHash: "-",
    createdAt: 1,
    disabled: false,
    mustChangePassword: false,
  })
  const scope = install(db)
  cleanup.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function reopen(restore = false) {
    db.close()
    let target = path
    if (restore) {
      // Match control's detached backup, including committed WAL pages.
      // Changing the original file's journal mode can contend with readers.
      target = join(dir, "snapshot.sqlite")
      const source = new Database(path, { readonly: true })
      try {
        source.run("VACUUM INTO ?", [target])
      } finally {
        source.close()
      }
      pauseWorkerSnapshot(target)
    }
    db = openDatabase(target)
    return db
  }
  return { db, scope, path, objects: db.objects, reopen }
}
function command(db: Db, scope: ObjectScope, eventId = "evt", amount = 1) {
  const result = db.objects.command(scope, eventId, amount)
  if (!("snapshot" in result)) throw Error("unexpected duplicate")
  return result.snapshot
}
const schedule = { count: 1, alarmMs: 1000 }
const increment = { count: 1, alarmMs: -1 }
function advance(ms = 1000) {
  setSystemTime(Date.now() + ms)
}

test("the approved rooms namespace and an explicit owner grant are both required", () => {
  const { db, scope, objects: o } = setup()
  expect(() => command(db, scope)).toThrow()
  expect(() => o.grant({ ...scope, actor: "other" }, true)).toThrow()
  expect(() => o.grant({ ...scope, room: "../sibling" }, true)).toThrow()
  db.atomic(() => o.grant(scope, false))
  expect(() => command(db, { ...scope, actor: "other" })).toThrow()
  expect(() => command(db, { ...scope, room: "sibling" })).toThrow()
  expect(() => command(db, scope, "evt", -1)).toThrow()
  expect(() => command(db, scope, "alarm:evt")).toThrow()
  const first = command(db, scope)
  expect(() => o.commit(first, schedule)).toThrow()
  expect(() =>
    o.commit({ ...first, amount: 7 }, { count: 7, alarmMs: -1 }),
  ).toThrow()
  expect(() => o.commit(first, { ...increment, count: 3 })).toThrow()
  expect(() => o.commit(first, { ...increment, alarmMs: 0 })).toThrow()
  o.commit(first, increment)
  const other = install(db, "installation", "2", "other")
  expect(() => o.grant(other, true)).toThrow()
})

test("a race rechecks the receipt before the version, without losing the committed batch on restart", () => {
  const { db, scope, objects: o, reopen } = setup()
  o.grant(scope, true)
  const first = command(db, scope),
    dupe = command(db, scope),
    stale = command(db, scope, "evt2")
  const saved = o.commit(first, schedule)
  expect(o.commit(dupe, increment)).toEqual(saved)
  expect(() => o.commit(stale, increment)).toThrow()
  expect(() => command(db, scope, "evt", 2)).toThrow(RoomEventConflict)
  const restarted = reopen(),
    after = restarted.objects
  expect(after.command(scope, "evt", 1)).toEqual({ receipt: saved })
  expect(after.replay(scope, 0)).toEqual([
    { sequence: 1, events: [{ type: "count", value: 1 }] },
  ])
  expect(after.list(scope)[0].status).toBe("scheduled")
  const period = after.grant(scope, false)
  expect(period).not.toBe(first.period)
  expect(after.list(scope)[0]).toMatchObject({ status: "paused", floor: 1 })
  expect(() => after.replay(scope, 0)).toThrow()
  expect(command(restarted, scope).count).toBe(1)
})

test("revocation, demotion and upgrade all fence old commands and pause alarms", () => {
  const { db, scope, objects: o } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  const prev = command(db, scope, "two")
  o.revoke(scope)
  o.grant(scope, true)
  expect(() => o.commit(prev, { count: 2, alarmMs: 0 })).toThrow()
  db.setRole(owner, "user")
  expect(() => o.list(scope)).toThrow()
  db.setRole(owner, "admin")
  expect(o.list(scope)[0]).toMatchObject({
    granted: false,
    status: "paused",
    floor: null,
  })
  o.grant(scope, true)
  const next = install(db, "installation", "2")
  expect(() => command(db, scope)).toThrow()
  expect(o.list(next)[0]).toMatchObject({ granted: false, status: "paused" })
  o.grant(next, false)
  expect(command(db, next).count).toBe(1)
})

test("due delivery survives restart, retries with bounded backoff and needs fresh approval after failure", () => {
  const { db, scope, objects: o, reopen } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  const a = reopen().objects
  const [delivery] = a.due(owner, Date.now() + 2000)
  expect(() => a.alarm(delivery)).toThrow()
  advance()
  expect(a.due("other")).toHaveLength(0)
  for (let attempt = 0; attempt < 5; attempt++) {
    expect(a.due(owner)).toEqual([delivery])
    a.fail(delivery)
    expect(a.due(owner)).toHaveLength(0)
    advance(1000 * 2 ** attempt)
  }
  expect(a.list(scope)[0]).toMatchObject({ attempts: 5, status: "failed" })
  expect(a.due(owner)).toHaveLength(0)
  a.grant(scope, true)
  expect(() => a.alarm(delivery)).toThrow()
  const reset = a.alarm(a.due(owner)[0])
  expect(reset.amount).toBe(0)
  expect(() => a.commit(reset, increment)).toThrow()
  expect(() => a.commit(reset, { count: 0, alarmMs: 1000 })).toThrow()
  expect(a.due(owner)).toHaveLength(1)
  a.commit(reset, { count: 0, alarmMs: -1 })
  expect(a.due(owner)).toHaveLength(0)
  expect(a.replay(scope, 1)).toEqual([
    { sequence: 2, events: [{ type: "count", value: 0 }] },
  ])
})

test("superseded deliveries and stale writes cannot replace or resurrect a canceled alarm", () => {
  const { db, scope, objects: o } = setup()
  o.grant(scope, true)
  const evt = command(db, scope)
  for (const alarmMs of [-2, 0.1, 999, 86400001])
    expect(() => o.commit(evt, { count: 1, alarmMs })).toThrow()
  o.commit(evt, schedule)
  advance()
  const delivery = o.due(owner)[0],
    snapshot = o.alarm(delivery)
  o.commit(command(db, scope, "two"), { count: 2, alarmMs: 1000 })
  expect(() => o.commit(snapshot, { count: 0, alarmMs: 0 })).toThrow()
  expect(() => o.fail(delivery)).toThrow()
  expect(() => o.pause(delivery)).toThrow()
  advance()
  const replacement = o.alarm(o.due(owner)[0])
  const queued = command(db, scope, "three")
  o.cancel(scope)
  expect(() => o.authorize(replacement)).toThrow()
  expect(() => o.commit(queued, { count: 3, alarmMs: 1000 })).toThrow()
})

test("a detached snapshot rotates generations, pauses alarms and keeps state through explicit resume", () => {
  const { db, scope, objects: o, reopen } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  const old = command(db, scope, "next")
  const restored = reopen(true)
  expect(() => restored.objects.list(scope)).toThrow()
  const row = restored.setInstalledPluginEnabled(owner, plugin, true)
  const active = restored.workers.bundle(owner, plugin, "active")
  if (!row?.frameRevision || !active) throw Error("fixture")
  restored.workers.resume(
    row.id,
    active.id,
    row.frameRevision,
    crypto.randomUUID(),
  )
  const next = { ...scope, revision: row.frameRevision }
  expect(restored.objects.list(next)[0]).toMatchObject({
    status: "paused",
    granted: false,
  })
  restored.objects.grant(next, false)
  const current = command(restored, next)
  expect(current.generation).not.toBe(old.generation)
  expect(current.count).toBe(1)
  expect(() => restored.objects.commit(old, { count: 2, alarmMs: 0 })).toThrow()
})

test("removal and account erasure delete private state, logs and alarms", () => {
  const { db, scope, objects: o, path } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  db.deleteInstalledPlugin(owner, plugin)
  const fresh = install(db, "new")
  o.grant(fresh, true)
  expect(command(db, fresh).count).toBe(0)
  o.commit(command(db, fresh), schedule)
  db.deleteUser(owner)
  const raw = new Database(path)
  try {
    for (const table of [
      "worker_rooms_v1",
      "worker_room_log_v1",
      "worker_room_alarms_v1",
    ])
      expect(raw.query(`SELECT * FROM ${table}`).all()).toHaveLength(0)
  } finally {
    raw.close()
  }
})

test("room and alarm quota refusals roll back log and count, keeping retries readable", () => {
  const { db, scope, objects: o } = setup()
  for (let i = 0; i < 64; i++) {
    const next = { ...scope, room: `room${i}` }
    o.grant(next, true)
    if (i < 32) o.commit(command(db, next), schedule)
  }
  expect(() => o.grant(scope, true)).toThrow("quota")
  scope.room = "room32"
  expect(() => o.commit(command(db, scope), schedule)).toThrow("quota")
  expect(o.replay(scope, 0)).toHaveLength(0)
  expect(o.commit(command(db, scope), increment).sequence).toBe(1)
  expect(o.command({ ...scope, room: "room0" }, "evt", 1)).toHaveProperty(
    "receipt",
  )
})

test("a full day of installation receipts survives restart and pressure, then expires in bounded pages", () => {
  const { db, scope, objects: o, path, reopen } = setup()
  const other = { ...scope, room: "other" }
  const limit = roomLogLimits.installation - roomLogLimits.alarmReserve
  expect(limit).toBeGreaterThan(172800)
  const start = Date.now()
  setSystemTime(start)
  o.grant(scope, false)
  o.grant(other, true)
  o.commit(command(db, scope, "first"), increment)
  setSystemTime(start + 1)
  o.commit(command(db, other, "scheduled"), schedule)
  const raw = new Database(path)
  try {
    // Seed fixed-shape commits over a virtual day. Exercise the real indexes
    // and accounting triggers without waiting for 196,000 isolate launches.
    raw.run(
      `WITH RECURSIVE ids(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM ids WHERE i<?)
      INSERT INTO worker_room_log_v1(installation,room,sequence,actor,period,event_id,fingerprint,count,created_at)
      SELECT installation,room,i,?,period,'evt-'||i,'increment:1',i,?+i*439
      FROM worker_rooms_v1 CROSS JOIN ids WHERE room=?`,
      [limit - 1, owner, start, scope.room],
    )
    raw.run("UPDATE worker_rooms_v1 SET sequence=?,count=? WHERE room=?", [
      limit - 1,
      limit - 1,
      scope.room,
    ])
    expect(
      raw
        .query("SELECT entries FROM worker_room_usage_v1 ORDER BY scope")
        .all(),
    ).toEqual([{ entries: limit }, { entries: limit }])
  } finally {
    raw.close()
  }
  setSystemTime(start + 86400000)
  expect(() => o.command(other, "full", 1)).toThrow("quota")
  const live = reopen()
  const store = live.objects
  expect(store.compact()).toBe(0)
  expect(store.command(scope, "first", 1)).toEqual({
    receipt: { sequence: 1, count: 1, eventId: "first" },
  })
  expect(() => store.command(scope, "first", 2)).toThrow(RoomEventConflict)
  expect(store.replay(scope, 0)).toHaveLength(128)
  // A previously scheduled reset can use the reserve, but new increments
  // cannot consume it. At the exact boundary the original receipt is live.
  const alarm = store.alarm(store.due(owner)[0])
  store.commit(alarm, { count: 0, alarmMs: 0 })
  expect(() => store.command(other, "full", 1)).toThrow("quota")
  setSystemTime(start + 86400000 + 1)
  // One expired row cannot yet repay the alarm reserve and admit a write.
  expect(() => store.command(other, "full", 1)).toThrow("quota")
  setSystemTime(start + 86400000 + 2)
  // Two eligible rows now let admission and the commit-time sweep proceed.
  store.commit(command(live, other, "full"), increment)
  expect(store.compact()).toBe(0)
  expect(() => store.replay(scope, 0)).toThrow()
  expect(store.projection(scope)).toEqual({
    sequence: limit - 1,
    count: limit - 1,
  })
  advance(60000)
  expect(store.compact()).toBe(roomLogLimits.batch)
  expect(store.command(scope, `evt-${limit - 1}`, 1)).toHaveProperty("receipt")
  expect(store.command(other, "full", 1)).toHaveProperty("receipt")
  advance(86400001)
  // Drain a stopped listener's entire backlog. Group the pages in one
  // transaction in this test to avoid thousands of physical disk syncs.
  const removed = live.atomic(() => {
    let total = 0
    while (total < limit) {
      const n = store.compact()
      if (!n) break
      total += n
    }
    return total
  })
  expect(removed).toBe(limit - roomLogLimits.batch)
  expect(store.compact()).toBe(0)
  expect(store.projection(other)).toEqual({ sequence: 3, count: 1 })
  expect(
    store.commit(command(live, other, "next"), { count: 2, alarmMs: -1 })
      .sequence,
  ).toBe(4)
}, 60000)

test("a racing final host slot refuses the commit atomically, including its alarm", () => {
  const { db, scope, objects: o, path } = setup()
  o.grant(scope, true)
  const next = command(db, scope)
  const raw = new Database(path)
  try {
    raw.run("UPDATE worker_room_usage_v1 SET entries=? WHERE scope='global'", [
      roomLogLimits.global - roomLogLimits.alarmReserve,
    ])
    expect(() => o.command(scope, "new", 1)).toThrow("quota")
    expect(() => o.commit(next, schedule)).toThrow("quota")
    expect(o.projection(scope)).toEqual({ sequence: 0, count: 0 })
    expect(o.list(scope)[0].status).toBeNull()
    raw.run("UPDATE worker_room_usage_v1 SET entries=0")
    expect(o.commit(next, schedule).sequence).toBe(1)
    db.deleteInstalledPlugin(owner, plugin)
    expect(raw.query("SELECT * FROM worker_room_usage_v1").all()).toEqual([
      { scope: "global", entries: 0 },
    ])
  } finally {
    raw.close()
  }
})

test("a runtime mismatch pauses only the current delivery until explicit alarm approval", () => {
  const { db, scope, objects: o } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  advance()
  const d = o.due(owner)[0]
  const stale = o.alarm(d)
  o.pause(d)
  expect(o.list(scope)[0]).toMatchObject({ status: "paused", alarms: false })
  expect(o.due(owner)).toHaveLength(0)
  expect(() => o.authorize(stale)).toThrow()
  expect(() =>
    o.commit(command(db, scope, "two"), { count: 2, alarmMs: 1000 }),
  ).toThrow()
  o.grant(scope, true)
  expect(() => o.pause(d)).toThrow()
  expect(o.alarm(o.due(owner)[0]).count).toBe(1)
})

test("an ordinary replacement by a downgraded writer retires the room", () => {
  const { db, scope, objects: o } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  db.updateInstalledPlugin(owner, plugin, {
    version: "2",
    manifest: '{"id":"counter"}',
    readme: null,
  })
  const next = install(db, "installation", "3")
  expect(o.list(next)).toEqual([])
})

test("socket authority is scoped to the owner session, deployment and exact room grant", () => {
  const { db, objects: o, scope, path } = setup()
  const access = () => o.socketAccess(owner, plugin, scope.room, "owner-hash")
  const account = db.userById(owner)
  if (!account) throw Error("fixture")
  db.createUser({ ...account, id: "other", email: "other@invalid" })
  const expiresAt = Date.now() + 60000
  for (const userId of [owner, "other"])
    db.createSession({
      id: userId,
      userId,
      tokenHash: `${userId}-hash`,
      expiresAt,
    })
  expect(access).toThrow()
  const period = o.grant(scope, true)
  expect(access()).toMatchObject({
    revision: scope.revision,
    period,
    floor: 0,
    sessionId: owner,
    expiresAt,
  })
  expect(() =>
    o.socketAccess(owner, plugin, scope.room, "other-hash"),
  ).toThrow()
  expect(() => o.socketAccess(owner, plugin, "unknown", "owner-hash")).toThrow()
  expect(() =>
    o.socketAccess(owner, "other", scope.room, "owner-hash"),
  ).toThrow()
  o.commit(command(db, scope), increment)
  const next = o.grant(scope, true)
  expect(access()).toMatchObject({ period: next, floor: 1 })
  const raw = new Database(path)
  try {
    raw.run("UPDATE users SET role='user' WHERE id=?", [owner])
    expect(access).toThrow()
    raw.run("UPDATE users SET role='admin' WHERE id=?", [owner])
    expect(access).toThrow()
  } finally {
    raw.close()
  }
  o.grant(scope, true)
  access()
  db.workers.quarantine()
  expect(access).toThrow()
})

test("SQLITE_FULL during commit rolls back state, batch, receipt and alarm together", () => {
  const { db, scope, objects, path } = setup()
  objects.grant(scope, true)
  objects.commit(command(db, scope), schedule)
  const original = objects.list(scope)
  const sql = new Database(path)
  try {
    // Cap just this connection at the current database size. Force a page
    // allocation after the alarm write, without filling the host filesystem.
    sql.exec(`
      CREATE TABLE pressure(bytes BLOB);
      CREATE TEMP TRIGGER fill_on_alarm AFTER INSERT ON worker_room_alarms_v1
      BEGIN INSERT INTO pressure VALUES (zeroblob(1048576)); END;
      PRAGMA max_page_count=1;
    `)
    const store = objectStore(sql, path)
    const next = store.command(scope, "retry", 1)
    if (!("snapshot" in next)) throw Error("unexpected duplicate")
    const commit = sql.transaction(() =>
      store.commit(next.snapshot, { count: 2, alarmMs: 2000 }),
    )
    expect(() => commit.immediate()).toThrow(
      expect.objectContaining({ code: "SQLITE_FULL" }),
    )
    expect(store.projection(scope)).toEqual({ count: 1, sequence: 1 })
    expect(store.replay(scope, 1)).toEqual([])
    expect(store.list(scope)).toEqual(original)
    expect(
      sql
        .query("SELECT entries FROM worker_room_usage_v1 ORDER BY scope")
        .all(),
    ).toEqual([{ entries: 1 }, { entries: 1 }])
  } finally {
    sql.close()
  }
  const retry = command(db, scope, "retry")
  const receipt = objects.commit(retry, { count: 2, alarmMs: 2000 })
  expect(objects.command(scope, "retry", 1)).toEqual({ receipt })
  expect(objects.replay(scope, 1)).toEqual([
    { sequence: 2, events: [{ type: "count", value: 2 }] },
  ])
})

test("v2 alarm retries retain peak and restored rooms require fresh method grants", () => {
  const { db, scope, objects: o, reopen } = setup()
  o.grant(scope, true)
  o.commit(command(db, scope), schedule)
  advance()
  const [old] = o.due(owner)
  const upgraded = install(db, "installation", "2", "rooms", 2)
  expect(() => o.grant(upgraded, true)).toThrow()
  o.grant(upgraded, true, { version: 2, from: 1, decrement: true })
  expect(() => o.alarm(old)).toThrow()
  const [delivery] = o.due(owner)
  expect(delivery.delivery).not.toBe(old.delivery)
  o.fail(delivery)
  expect(o.due(owner)).toEqual([])
  advance()
  expect(o.due(owner)).toEqual([delivery])
  const reset = o.alarm(delivery)
  expect(reset).toMatchObject({ method: "reset", peak: 1, version: 2 })
  expect(() => o.commit(reset, schedule)).toThrow()
  expect(o.commit(reset, { count: 0, alarmMs: 0 })).toMatchObject({
    count: 0,
    peak: 1,
    sequence: 2,
  })
  expect(() => o.commit(reset, { count: 0, alarmMs: 0 })).toThrow()
  expect(o.due(owner)).toEqual([])
  const restored = reopen(true)
  const row = restored.setInstalledPluginEnabled(owner, plugin, true)
  const active = restored.workers.bundle(owner, plugin, "active")
  if (!row?.frameRevision || !active) throw Error("missing backup")
  restored.workers.resume(
    row.id,
    active.id,
    row.frameRevision,
    crypto.randomUUID(),
  )
  const target = { ...scope, revision: row.frameRevision }
  expect(restored.objects.list(target)[0]).toMatchObject({
    version: 2,
    granted: false,
    decrement: false,
    alarms: false,
  })
  expect(() => restored.objects.projection(target)).toThrow()
  restored.objects.grant(target, false, {
    version: 2,
    from: 2,
    decrement: false,
  })
  expect(restored.objects.projection(target)).toEqual({
    count: 0,
    peak: 1,
    sequence: 2,
  })
})

test("missing alarm storage prevents object startup", () => {
  const { objects, path } = setup()
  objects.assertReady()
  const sql = new Database(path)
  try {
    sql.exec("DROP TABLE worker_room_alarms_v1")
  } finally {
    sql.close()
  }
  expect(() => objects.assertReady()).toThrow()
})
