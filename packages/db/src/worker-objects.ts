import type { Database } from "bun:sqlite"
import { WorkerStorageCapacity } from "./worker-capacity"

type Binding = { user: string; plugin: string; revision: string }
export class RoomEventConflict extends Error {}
export class RoomLogCapacity extends WorkerStorageCapacity {}
export const roomLogLimits = {
  installation: 196608,
  global: 524288,
  alarmReserve: 32,
  batch: 32,
} as const
type VersionGrant = { version: 2; from: 1 | 2 | null; decrement: boolean }
type SocketAccess = {
  version: 1 | 2
  decrement: number
  sessionId: string
  expiresAt: number
  installation: string
  revision: string
  authority: string
  bundle: string
  period: string
  floor: number
}
export type ObjectScope = Binding & { actor: string; room: string }
export type ObjectDelivery = ObjectScope & {
  generation: string
  delivery: string
}
export type ObjectReceipt = {
  eventId: string
  sequence: number
  count: number
  peak?: number
}
export type ObjectSnapshot = {
  scope: ObjectScope
  version: 1 | 2
  peak: number | null
  method: "increment" | "decrement" | "reset"
  alarms: number
  installation: string
  generation: string
  period: string
  sequence: number
  count: number
  alarm: boolean
  delivery?: ObjectDelivery
  eventId: string
  amount: number
}
type StoredVersion = { version: 1 | 2; peak: number | null; decrement: number }
type State = StoredVersion & {
  count: number
  sequence: number
  generation: string
  period: string
  alarms: number
  floor: number
}
type Listing = {
  version: 1 | 2
  decrement: number
  generation: string
  alarmGeneration: string | null
  floor: number | null
  room: string
  period: string | null
  status: "scheduled" | "paused" | "failed" | null
  due: number | null
  attempts: number
  alarms: number
}
const identifier = (s: string) =>
  typeof s === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(s)
const unavailable = () => Error("Room unavailable")
const quota = () => new WorkerStorageCapacity("Room quota exceeded")
const retryWindow = 86400000

// Each owner-only period grants increment and optionally decrement and reset.
// Changing permissions starts a new period and history floor.
// All state, receipt and batch data are bounded scalar columns. With bounded IDs
// the row limits also cap logical bytes regardless of a handler's return size.
export function objectStore(sql: Database, path: string) {
  const issued = new WeakSet<ObjectSnapshot>()
  function installation({ user, plugin, revision }: Binding) {
    const row = sql
      .query<{ id: string }, [string, string, string]>(`SELECT p.id
      FROM installed_plugins p JOIN users u ON u.id=p.user_id
      JOIN worker_deployments d ON d.installation_id=p.id
      JOIN worker_bundles b ON b.id=d.bundle_id
      WHERE p.user_id=? AND p.plugin_id=? AND p.frame_revision=? AND p.enabled=1
      AND u.disabled=0 AND u.role='admin' AND u.must_change_password=0 AND d.revision=p.frame_revision AND d.authority IS NOT NULL
      AND b.phase='active' AND b.user_id=p.user_id AND b.plugin_id=p.plugin_id`)
      .get(user, plugin, revision)
    if (
      !row ||
      !user ||
      user.length > 128 ||
      row.id.length > 128 ||
      revision.length > 128
    )
      throw unavailable()
    return row.id
  }

  function key(scope: ObjectScope): [string, string] {
    if (scope.actor !== scope.user || !identifier(scope.room))
      throw unavailable()
    return [installation(scope), scope.room]
  }

  function read(scope: ObjectScope) {
    const id = key(scope)
    const row = sql
      .query<
        State,
        [string, string, string]
      >(`SELECT state_version AS version,peak,can_decrement AS decrement,count,sequence,period,generation,alarms,floor
      FROM worker_rooms_v1 WHERE installation=? AND room=? AND revision=? AND period IS NOT NULL`)
      .get(...id, scope.revision)
    if (
      !row ||
      !Number.isSafeInteger(row.count) ||
      row.count < 0 ||
      (row.version === 1
        ? row.peak !== null || row.decrement !== 0
        : row.version !== 2 ||
          row.peak === null ||
          !Number.isSafeInteger(row.peak) ||
          row.peak < row.count)
    )
      throw unavailable()
    return { ...row, installation: id[0] }
  }

  function grant(scope: ObjectScope, alarms: boolean, consent?: VersionGrant) {
    const [id, room] = key(scope)
    const version = consent ? 2 : 1
    const previous = sql
      .query<{ version: number }, [string, string]>(
        "SELECT state_version AS version FROM worker_rooms_v1 WHERE installation=? AND room=?",
      )
      .get(id, room)
    if (consent !== undefined) {
      if (
        consent?.version !== 2 ||
        typeof consent.decrement !== "boolean" ||
        consent.from !== (previous?.version ?? null) ||
        (consent.from !== null && consent.from !== 1 && consent.from !== 2)
      )
        throw unavailable()
    } else if (previous && previous.version !== 1) throw unavailable()
    const decrement = consent?.decrement ? 1 : 0
    // The manifest on the installed row is deliberately inert. Check the
    // approved bundle once here. Its revision fences all subsequent calls.
    if (
      typeof alarms !== "boolean" ||
      !sql
        .query(`SELECT 1 FROM worker_deployments d
      JOIN worker_bundles b ON b.id=d.bundle_id
      WHERE d.installation_id=? AND json_array_length(b.payload,'$.snapshot.manifest.worker.objects')=1
        AND json_extract(b.payload,'$.snapshot.manifest.worker.objects[0].namespace')='rooms'
        AND json_extract(b.payload,'$.snapshot.manifest.worker.objects[0].binding')='ROOMS'
        AND json_extract(b.payload,'$.snapshot.manifest.worker.objects[0].version')=?
        AND json_extract(b.payload,'$.snapshot.manifest.worker.objects[0].methods')=?
        AND json_type(b.payload,'$.snapshot.manifest.worker.objects[0].alarms')='true'`)
        .get(
          id,
          version,
          version === 1 ? '["increment"]' : '["increment","decrement"]',
        )
    )
      throw unavailable()
    const period = crypto.randomUUID()
    if (previous) {
      // Never infer an all-time peak from a compacted log. The new peak
      // starts at migration, and an existing v2 peak survives reapproval.
      sql.run(
        `UPDATE worker_rooms_v1 SET period=?,revision=?,alarms=?,floor=sequence,
          generation=?,state_version=?,can_decrement=?,
          peak=CASE WHEN state_version=1 AND ?=2 THEN count ELSE peak END
         WHERE installation=? AND room=?`,
        [
          period,
          scope.revision,
          +alarms,
          crypto.randomUUID(),
          version,
          decrement,
          version,
          id,
          room,
        ],
      )
    } else {
      if (
        sql
          .query(
            "SELECT 1 FROM worker_rooms_v1 WHERE installation=? LIMIT 1 OFFSET 63",
          )
          .get(id)
      )
        throw quota()
      sql.run(
        `INSERT INTO worker_rooms_v1(installation,room,generation,count,sequence,period,revision,floor,alarms,state_version,can_decrement,peak)
        VALUES(?,?,?,0,0,?,?,0,?,?,?,?)`,
        [
          id,
          room,
          crypto.randomUUID(),
          period,
          scope.revision,
          +alarms,
          version,
          decrement,
          version === 2 ? 0 : null,
        ],
      )
    }
    if (alarms) {
      sql.run(
        `UPDATE worker_room_alarms_v1 SET revision=?,period=?,generation=?,delivery=?,attempts=0,status='scheduled'
        WHERE installation=? AND room=? AND actor=?`,
        [
          scope.revision,
          period,
          crypto.randomUUID(),
          crypto.randomUUID(),
          id,
          room,
          scope.actor,
        ],
      )
    } else pause([id, room])
    return period
  }

  function pause(id: [string, string]) {
    sql.run(
      "UPDATE worker_room_alarms_v1 SET status='paused' WHERE installation=? AND room=?",
      id,
    )
  }

  function checkDelivery(d: ObjectDelivery) {
    const state = read(d)
    if (
      !state.alarms ||
      !sql
        .query(`SELECT 1 FROM worker_room_alarms_v1
      WHERE installation=? AND room=? AND actor=? AND revision=? AND period=?
      AND generation=? AND delivery=? AND status='scheduled' AND due<=? AND effect='reset'`)
        .get(
          state.installation,
          d.room,
          d.actor,
          d.revision,
          state.period,
          d.generation,
          d.delivery,
          Date.now(),
        )
    )
      throw unavailable()
    return state
  }

  function current(s: ObjectSnapshot) {
    if (!issued.has(s)) throw unavailable()
    const state = s.delivery ? checkDelivery(s.delivery) : read(s.scope)
    if (
      state.installation !== s.installation ||
      state.generation !== s.generation ||
      state.period !== s.period ||
      state.version !== s.version ||
      state.alarms !== s.alarms ||
      (s.method === "decrement" && (state.version !== 2 || !state.decrement))
    )
      throw unavailable()
    return state
  }

  // Alarm IDs use a separate domain from client-provided event IDs. The
  // fingerprint is the canonical, lossless encoding of this closed command.
  function fingerprint(s: ObjectSnapshot) {
    return s.alarm ? "reset" : `${s.method}:${s.amount}`
  }

  function eventState(version: 1 | 2, count: number, peak: number | null) {
    if (version === 1 && peak === null) return {}
    if (
      version !== 2 ||
      peak === null ||
      !Number.isSafeInteger(peak) ||
      peak < count
    )
      throw unavailable()
    return { peak }
  }

  function receipt(s: ObjectSnapshot): ObjectReceipt | undefined {
    const row = sql
      .query<
        Omit<ObjectReceipt, "peak"> & {
          peak: number | null
          fingerprint: string
        },
        [string, string, string, string, string]
      >(`SELECT sequence,event_id AS eventId,count,peak,fingerprint
      FROM worker_room_log_v1 WHERE installation=? AND room=? AND actor=? AND period=? AND event_id=?`)
      .get(s.installation, s.scope.room, s.scope.actor, s.period, s.eventId)
    if (!row) return
    if (row.fingerprint !== fingerprint(s))
      throw new RoomEventConflict("Room event conflict")
    return {
      sequence: row.sequence,
      eventId: row.eventId,
      count: row.count,
      ...eventState(s.version, row.count, row.peak),
    }
  }

  // Probe the two expiry indexes before taking a write lock. Even when
  // alarms occupy reserved slots, look no further than one bounded page.
  function reclaimable(now: number, offset: number, installation?: string) {
    if (offset < 0) return true
    if (offset >= roomLogLimits.batch) return false
    const cutoff = now - retryWindow
    return installation === undefined
      ? !!sql
          .query(
            "SELECT 1 FROM worker_room_log_v1 WHERE created_at<? LIMIT 1 OFFSET ?",
          )
          .get(cutoff, offset)
      : !!sql
          .query(
            "SELECT 1 FROM worker_room_log_v1 WHERE installation=? AND created_at<? LIMIT 1 OFFSET ?",
          )
          .get(installation, cutoff, offset)
  }

  function compact(now: number, installation?: string) {
    if (!reclaimable(now, 0, installation)) return 0
    const cutoff = now - retryWindow
    // RETURNING counts only receipts, excluding the accounting triggers.
    const rows =
      installation === undefined
        ? sql
            .query(`DELETE FROM worker_room_log_v1 WHERE rowid IN (
          SELECT rowid FROM worker_room_log_v1 WHERE created_at < ?
          ORDER BY created_at LIMIT ?) RETURNING rowid`)
            .all(cutoff, roomLogLimits.batch)
        : sql
            .query(`DELETE FROM worker_room_log_v1 WHERE rowid IN (
          SELECT rowid FROM worker_room_log_v1 WHERE installation=? AND created_at < ?
          ORDER BY created_at LIMIT ?) RETURNING rowid`)
            .all(installation, cutoff, roomLogLimits.batch)
    return rows.length
  }

  function capacity(s: ObjectSnapshot, writing: boolean, now: number) {
    const usage = sql
      .query<{ total: number; local: number }, [string]>(
        `SELECT g.entries AS total, coalesce(i.entries,0) AS local
       FROM worker_room_usage_v1 g LEFT JOIN worker_room_usage_v1 i ON i.scope=?
       WHERE g.scope='global'`,
      )
      .get(`i:${s.installation}`)
    if (!usage) throw unavailable()
    const reserve = s.alarm ? 0 : roomLogLimits.alarmReserve
    const local = usage.local + reserve - roomLogLimits.installation
    const global = usage.total + reserve - roomLogLimits.global
    if (local < 0 && global < 0) return
    // Skip cold dispatch unless the writer can free enough expired slots.
    // Recheck after compaction in the same transaction as the insert.
    if (
      !writing &&
      reclaimable(now, local, s.installation) &&
      reclaimable(now, global)
    )
      return
    throw new RoomLogCapacity("Room log quota exceeded")
  }

  function command(
    scope: ObjectScope,
    eventId: string,
    amount: number,
    method: "increment" | "decrement" = "increment",
  ): { receipt: ObjectReceipt } | { snapshot: ObjectSnapshot } {
    if (
      !identifier(eventId) ||
      !Number.isSafeInteger(amount) ||
      amount < 1 ||
      amount > 1000
    )
      throw unavailable()
    const state = read(scope)
    if (
      method !== "increment" &&
      (method !== "decrement" || state.version !== 2 || !state.decrement)
    )
      throw unavailable()
    const snapshot = Object.freeze({
      ...state,
      method,
      scope: Object.freeze({ ...scope }),
      eventId,
      amount,
      alarm: false,
    })
    issued.add(snapshot)
    const saved = receipt(snapshot)
    if (saved) return { receipt: saved }
    if (
      method === "decrement"
        ? amount > state.count
        : !Number.isSafeInteger(state.count + amount)
    )
      throw new RoomEventConflict("Room count out of range")
    capacity(snapshot, false, Date.now())
    return { snapshot }
  }

  function alarm(d: ObjectDelivery): ObjectSnapshot {
    const snapshot = Object.freeze({
      ...checkDelivery(d),
      method: "reset" as const,
      scope: Object.freeze({ ...d }),
      delivery: Object.freeze({ ...d }),
      eventId: `alarm:${d.delivery}`,
      amount: 0,
      alarm: true,
    })
    issued.add(snapshot)
    return snapshot
  }

  function schedule(s: ObjectSnapshot, delay: number, now: number) {
    if (delay === -1 && !s.alarm) return
    const id = [s.installation, s.scope.room]
    sql.run(
      "DELETE FROM worker_room_alarms_v1 WHERE installation=? AND room=?",
      id,
    )
    if (delay <= 0) return
    if (
      sql
        .query(
          "SELECT 1 FROM worker_room_alarms_v1 WHERE installation=? LIMIT 1 OFFSET 31",
        )
        .get(s.installation)
    )
      throw quota()
    sql.run(
      `INSERT INTO worker_room_alarms_v1(installation,room,generation,delivery,actor,revision,period,effect,due,attempts,status)
        VALUES(?,?,?,?,?,?,?,'reset',?,0,'scheduled')`,
      [
        ...id,
        crypto.randomUUID(),
        crypto.randomUUID(),
        s.scope.actor,
        s.scope.revision,
        s.period,
        now + delay,
      ],
    )
  }

  function commit(
    s: ObjectSnapshot,
    proposal: { count: number; alarmMs: number },
  ): ObjectReceipt {
    const state = current(s)
    const saved = receipt(s)
    if (saved) return saved
    const { count, alarmMs } = proposal
    const sequence = state.sequence + 1
    if (
      state.sequence !== s.sequence ||
      state.count !== s.count ||
      state.peak !== s.peak ||
      !Number.isSafeInteger(sequence) ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count !==
        (s.alarm
          ? 0
          : s.method === "decrement"
            ? s.count - s.amount
            : s.count + s.amount) ||
      !Number.isSafeInteger(alarmMs) ||
      alarmMs < -1 ||
      alarmMs > retryWindow ||
      // The grant permits one reset, never a self-renewing schedule.
      (s.alarm && alarmMs > 0) ||
      (alarmMs > 0 && alarmMs < 1000) ||
      (alarmMs !== -1 && !state.alarms)
    )
      throw unavailable()
    const now = Date.now()
    // Charge and reclaim in the same transaction as the state and receipt.
    compact(now, s.installation)
    compact(now)
    capacity(s, true, now)
    const peak = state.peak === null ? null : Math.max(state.peak, count)
    sql.run(
      "UPDATE worker_rooms_v1 SET count=?,peak=?,sequence=? WHERE installation=? AND room=?",
      [count, peak, sequence, s.installation, s.scope.room],
    )
    sql.run(
      `INSERT INTO worker_room_log_v1(installation,room,sequence,actor,period,event_id,fingerprint,count,created_at,peak)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        s.installation,
        s.scope.room,
        sequence,
        s.scope.actor,
        s.period,
        s.eventId,
        fingerprint(s),
        count,
        now,
        peak,
      ],
    )
    schedule(s, alarmMs, now)
    return {
      sequence,
      count,
      eventId: s.eventId,
      ...eventState(s.version, count, peak),
    }
  }

  function replay(scope: ObjectScope, after: number) {
    const state = read(scope)
    if (
      !Number.isSafeInteger(after) ||
      after < state.floor ||
      after > state.sequence
    )
      throw unavailable()
    const rows = sql
      .query<
        { sequence: number; count: number; peak: number | null },
        [string, string, string, string, number]
      >(`SELECT sequence,count,peak FROM worker_room_log_v1
      WHERE installation=? AND room=? AND actor=? AND period=? AND sequence>? ORDER BY sequence LIMIT 128`)
      .all(state.installation, scope.room, scope.actor, state.period, after)
    if (rows.length !== Math.min(state.sequence - after, 128))
      throw unavailable()
    return rows.map(({ sequence, count, peak }, index) => {
      if (sequence !== after + index + 1) throw unavailable()
      return {
        sequence,
        events: [
          {
            type: "count" as const,
            value: count,
            ...eventState(state.version, count, peak),
          },
        ],
      }
    })
  }

  return {
    path,
    assertReady() {
      sql
        .query(
          "SELECT state_version,peak,can_decrement FROM worker_rooms_v1 LIMIT 0",
        )
        .all()
      sql.query("SELECT peak FROM worker_room_log_v1 LIMIT 0").all()
      sql
        .query(`SELECT installation,room,generation,delivery,actor,revision,period,effect,due,attempts,status
        FROM worker_room_alarms_v1 LIMIT 0`)
        .all()
      if (
        !sql
          .query(`SELECT 1 FROM (SELECT count(*) AS n FROM sqlite_master
        WHERE type='trigger' AND name IN (
          'worker_room_pause','worker_room_purge','worker_room_uninstall','worker_room_owner_remove',
          'worker_room_owner_revoke','worker_room_replaced','worker_log_charge','worker_log_release',
          'worker_room_version_guard','worker_room_event_guard'
        )) WHERE n=10`)
          .get()
      )
        throw unavailable()
      if (
        !sql
          .query("SELECT 1 FROM worker_room_usage_v1 WHERE scope='global'")
          .get()
      )
        throw unavailable()
    },
    // One indexed read on every socket operation. Pin the verified bundle by
    // ID and its deployment by authority, without loading the guest source.
    socketAccess(
      user: string,
      plugin: string,
      room: string,
      sessionHash: string,
    ) {
      if (!identifier(room)) throw unavailable()
      const access = sql
        .query<SocketAccess, [string, string, string, string]>(
          `SELECT s.id AS sessionId,s.expires_at AS expiresAt,p.id AS installation,
        p.frame_revision AS revision,d.authority,b.id AS bundle,r.period,r.floor,r.state_version AS version,r.can_decrement AS decrement
        FROM sessions s JOIN users u ON u.id=s.user_id
        JOIN installed_plugins p ON p.user_id=u.id
        JOIN worker_deployments d ON d.installation_id=p.id
        JOIN worker_bundles b ON b.id=d.bundle_id
        JOIN worker_rooms_v1 r ON r.installation=p.id
        WHERE s.token_hash=? AND u.id=? AND p.plugin_id=? AND r.room=?
        AND u.disabled=0 AND u.role='admin' AND u.must_change_password=0 AND p.enabled=1
        AND d.revision=p.frame_revision AND d.authority IS NOT NULL
        AND b.phase='active' AND b.user_id=p.user_id AND b.plugin_id=p.plugin_id
        AND r.revision=p.frame_revision AND r.period IS NOT NULL`,
        )
        .get(sessionHash, user, plugin, room)
      if (!access || access.expiresAt <= Date.now()) throw unavailable()
      return access
    },
    grant: sql.transaction(grant).immediate,
    revoke: sql.transaction((scope: ObjectScope) => {
      const id = key(scope)
      sql.run(
        "UPDATE worker_rooms_v1 SET period=NULL,revision=NULL,alarms=0,generation=lower(hex(randomblob(16))) WHERE installation=? AND room=?",
        id,
      )
      pause(id)
    }).immediate,
    cancel: sql.transaction((scope: ObjectScope) => {
      const id = key(scope)
      sql.run(
        "DELETE FROM worker_room_alarms_v1 WHERE installation=? AND room=?",
        id,
      )
      sql.run(
        "UPDATE worker_rooms_v1 SET generation=? WHERE installation=? AND room=?",
        [crypto.randomUUID(), ...id],
      )
    }).immediate,
    list(binding: Binding) {
      return sql
        .query<
          Listing,
          [string]
        >(`SELECT r.room,r.state_version AS version,r.can_decrement AS decrement,r.generation,a.generation AS alarmGeneration,r.period,CASE WHEN r.period IS NOT NULL THEN r.floor END AS floor,r.alarms,a.status,a.due,coalesce(a.attempts,0) AS attempts
        FROM worker_rooms_v1 r LEFT JOIN worker_room_alarms_v1 a USING(installation,room)
        WHERE r.installation=? ORDER BY r.room`)
        .all(installation(binding))
        .map((row) => ({
          ...row,
          decrement: !!row.period && !!row.decrement,
          granted: !!row.period,
          alarms: !!row.alarms,
        }))
    },
    // Also drain an expired backlog when no new writes can be admitted.
    compact: () => compact(Date.now()),
    command: sql.transaction(command).deferred,
    alarm: sql.transaction(alarm).deferred,
    authorize(s: ObjectSnapshot) {
      if (current(s).sequence !== s.sequence) throw unavailable()
    },
    commit: sql.transaction(commit).immediate,
    replay: sql.transaction(replay).deferred,
    projection: sql.transaction((scope: ObjectScope) => {
      const { sequence, count, version, peak } = read(scope)
      return { sequence, count, ...eventState(version, count, peak) }
    }).deferred,
    due(user: string, now = Date.now()) {
      return sql
        .query<
          ObjectDelivery,
          [string, number]
        >(`SELECT a.actor,p.user_id AS user,p.plugin_id AS plugin,a.revision,a.room,a.generation,a.delivery
        FROM worker_room_alarms_v1 a JOIN installed_plugins p ON p.id=a.installation AND p.user_id=a.actor
        WHERE a.actor=? AND a.status='scheduled' AND a.due<=? ORDER BY a.due LIMIT 16`)
        .all(user, now)
    },
    // A mismatched runtime cannot run this grant. Fence in-flight writes and
    // require explicit alarm approval even if the previous runtime returns.
    pause: sql.transaction((d: ObjectDelivery) => {
      const { installation } = checkDelivery(d)
      pause([installation, d.room])
      sql.run(
        "UPDATE worker_rooms_v1 SET generation=?,alarms=0 WHERE installation=? AND room=?",
        [crypto.randomUUID(), installation, d.room],
      )
    }).immediate,
    fail: sql.transaction((d: ObjectDelivery) => {
      const { installation } = checkDelivery(d)
      sql.run(
        `UPDATE worker_room_alarms_v1 SET attempts=attempts+1, due=?+1000*(1<<attempts),
        status=CASE WHEN attempts>=4 THEN 'failed' ELSE 'scheduled' END
        WHERE installation=? AND room=?`,
        [Date.now(), installation, d.room],
      )
    }).immediate,
  }
}
