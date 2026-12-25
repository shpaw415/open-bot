import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import type { workerBundles, workerDeployments } from "./schema"
import { pauseSiteSnapshot } from "./sites"
import { WorkerStorageCapacity } from "./worker-capacity"
import { workerGrantStore } from "./worker-grants"

type Bundle = typeof workerBundles.$inferSelect
type Deployment = typeof workerDeployments.$inferSelect
const bundleColumns = `id, user_id AS userId, plugin_id AS pluginId, digest,
  payload, phase, parent_revision AS parentRevision, created_at AS createdAt`
const limits = { installation: 8 * 1024 ** 2, instance: 128 * 1024 ** 2 }
const hash = (payload: string) =>
  createHash("sha256").update(payload).digest("hex")
const changed = () => new Error("Worker deployment changed")

// One transaction for both an offline backup and a live downgrade. Preserve
// approved code, ledger reservations and receipts, never pending approvals.
function quarantine(sql: Database) {
  // The detached database can predate 0050. Never restore a membership or
  // a live delivery, even if the same code is explicitly enabled again.
  if (
    sql
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_rooms_v1'",
      )
      .get()
  )
    sql.exec(`UPDATE worker_rooms_v1 SET generation=lower(hex(randomblob(16))),period=NULL,revision=NULL,alarms=0;
      UPDATE worker_room_alarms_v1 SET status='paused';`)
  sql.exec(`DELETE FROM worker_grants;
    DELETE FROM worker_bundles WHERE phase='staged';
    UPDATE worker_deployments SET authority=NULL, endpoint_digest=NULL;
    UPDATE installed_plugins SET enabled=0, frame_revision=lower(hex(randomblob(16))) WHERE id IN (SELECT installation_id FROM worker_deployments);`)
}

export function workerStore(sql: Database) {
  function bundle(user: string, plugin: string, phase: Bundle["phase"]) {
    return sql
      .query<
        Bundle,
        [string, string, string]
      >(`SELECT ${bundleColumns} FROM worker_bundles
      WHERE user_id=? AND plugin_id=? AND phase=?`)
      .get(user, plugin, phase)
  }
  function deployment(installation: string) {
    return sql
      .query<
        Deployment,
        [string]
      >(`SELECT installation_id AS installationId, bundle_id AS bundleId,
      revision, authority, endpoint_digest AS endpointDigest FROM worker_deployments WHERE installation_id=?`)
      .get(installation)
  }

  function pause(user: string) {
    sql.run(
      `UPDATE installed_plugins SET enabled=0, frame_revision=lower(hex(randomblob(16))) WHERE user_id=?
      AND id IN (SELECT installation_id FROM worker_deployments)`,
      [user],
    )
    sql.run("DELETE FROM worker_bundles WHERE user_id=? AND phase='staged'", [
      user,
    ])
  }
  return {
    ...workerGrantStore(sql),
    usage(user: string) {
      // Sum each installation's maintained log counter once, even with
      // multiple rooms. Include paused rooms and retired ledger reservations.
      const storage = sql
        .query<
          {
            bundleBytes: number
            rooms: number
            entries: number
            failedAlarms: number
          },
          [string]
        >(`WITH owned AS (
        SELECT id FROM installed_plugins WHERE user_id=?1
      ) SELECT
        (SELECT coalesce(sum(length(CAST(payload AS BLOB))),0) FROM worker_bundles WHERE user_id=?1) AS bundleBytes,
        (SELECT count(*) FROM worker_rooms_v1 JOIN owned ON installation=owned.id) AS rooms,
        (SELECT coalesce(sum(entries),0) FROM worker_room_usage_v1 JOIN owned ON scope='i:'||owned.id) AS entries,
        (SELECT count(*) FROM worker_room_alarms_v1 JOIN owned ON installation=owned.id WHERE status='failed') AS failedAlarms`)
        .get(user)
      if (!storage) throw changed()
      const ledgers = sql
        .query<{ installation: string }, [string]>(
          "SELECT installation FROM worker_ledgers WHERE user_id=? LIMIT 16",
        )
        .all(user)
      return { storage, ledgers }
    },
    quarantine: () => sql.transaction(() => quarantine(sql)).immediate(),
    bundle,
    discard(user: string, plugin: string, id: string, digest: string) {
      if (
        !sql.run(
          "DELETE FROM worker_bundles WHERE user_id=? AND plugin_id=? AND phase='staged' AND id=? AND digest=?",
          [user, plugin, id, digest],
        ).changes
      )
        throw changed()
    },
    pending(user: string) {
      return sql
        .query<{ plugin: string; id: string; digest: string }, [string]>(
          "SELECT plugin_id AS plugin,id,digest FROM worker_bundles WHERE user_id=? AND phase='staged' ORDER BY plugin_id",
        )
        .all(user)
    },
    candidates(user: string) {
      return sql
        .query<{ plugin: string }, [string, number]>(
          "SELECT plugin_id AS plugin FROM worker_bundles WHERE user_id=? AND phase='staged' AND created_at>=? ORDER BY plugin_id",
        )
        .all(user, Date.now() - 86400000)
    },
    deployment,
    pause,
    // Recheck only indexed identity and authorization metadata on hot calls.
    authorized(
      user: string,
      plugin: string,
      revision: string,
      authority: string,
    ) {
      return !!sql
        .query(`SELECT 1 FROM installed_plugins p
        JOIN users u ON u.id=p.user_id
        JOIN worker_deployments d ON d.installation_id=p.id
        JOIN worker_bundles b ON b.id=d.bundle_id
        WHERE p.user_id=? AND p.plugin_id=? AND u.disabled=0 AND p.enabled=1
          AND p.frame_revision=? AND d.revision=p.frame_revision AND d.authority=?
          AND b.phase='active' AND b.user_id=p.user_id AND b.plugin_id=p.plugin_id`)
        .get(user, plugin, revision, authority)
    },
    // The immediate transaction reserves both logical budgets before inserting.
    // One pending and one previous release per plugin. No business rows are evicted.
    stage(
      user: string,
      plugin: string,
      parent: string | null,
      payload: string,
    ) {
      const id = crypto.randomUUID()
      const digest = hash(payload)
      sql
        .transaction(() => {
          sql.run(
            "DELETE FROM worker_bundles WHERE user_id=? AND plugin_id=? AND phase='staged'",
            [user, plugin],
          )
          const usage = sql
            .query<{ total: number; own: number }, [string, string]>(`SELECT
          coalesce(sum(length(CAST(payload AS BLOB))),0) AS total,
          coalesce(sum(CASE WHEN user_id=? AND plugin_id=? THEN length(CAST(payload AS BLOB)) ELSE 0 END),0) AS own
          FROM worker_bundles`)
            .get(user, plugin)
          const size = Buffer.byteLength(payload)
          if (
            !usage ||
            size + usage.total > limits.instance ||
            size + usage.own > limits.installation
          )
            throw new WorkerStorageCapacity("Worker bundle quota exceeded")
          sql.run(
            `INSERT INTO worker_bundles(id,user_id,plugin_id,digest,payload,phase,parent_revision,created_at)
          VALUES(?,?,?,?,?,'staged',?,?)`,
            [id, user, plugin, digest, payload, parent, Date.now()],
          )
        })
        .immediate()
      return { id, digest, parent }
    },
    // Called inside the same db.atomic as the installation upsert. Read the
    // final frame revision after all manifest and enabled triggers have run.
    promote(
      user: string,
      plugin: string,
      id: string,
      installation: string,
      revision: string,
      authority: string,
      rollback = false,
    ) {
      if (rollback) {
        if (
          bundle(user, plugin, "staged") ||
          !sql.run(
            "UPDATE worker_bundles SET phase='staged' WHERE user_id=? AND plugin_id=? AND id=? AND phase='previous'",
            [user, plugin, id],
          ).changes
        )
          throw changed()
      } else
        sql.run(
          "DELETE FROM worker_bundles WHERE user_id=? AND plugin_id=? AND phase='previous'",
          [user, plugin],
        )
      sql.run(
        "UPDATE worker_bundles SET phase='previous' WHERE user_id=? AND plugin_id=? AND phase='active'",
        [user, plugin],
      )
      if (
        !sql.run(
          "UPDATE worker_bundles SET phase='active' WHERE id=? AND user_id=? AND plugin_id=? AND phase='staged'",
          [id, user, plugin],
        ).changes
      )
        throw changed()
      sql.run(
        `INSERT OR REPLACE INTO worker_deployments
        (installation_id,bundle_id,revision,authority) VALUES(?,?,?,?)`,
        [installation, id, revision, authority],
      )
    },
    resume(
      installation: string,
      bundle: string,
      revision: string,
      authority: string,
    ) {
      if (
        !sql.run(
          "UPDATE worker_deployments SET revision=?,authority=?,endpoint_digest=NULL WHERE installation_id=? AND bundle_id=?",
          [revision, authority, installation, bundle],
        ).changes
      )
        throw changed()
    },
    rotate(
      installation: string,
      expected: string,
      endpointDigest: string | null,
    ) {
      if (endpointDigest !== null && !/^[0-9a-f]{64}$/.test(endpointDigest))
        throw changed()
      const d = deployment(installation)
      if (!d?.authority || d.revision !== expected) throw changed()
      const revision = crypto.randomUUID()
      if (
        !sql.run(
          "UPDATE installed_plugins SET frame_revision=? WHERE id=? AND enabled=1 AND frame_revision=?",
          [revision, installation, expected],
        ).changes
      )
        throw changed()
      sql.run(
        "UPDATE worker_deployments SET revision=?,authority=?,endpoint_digest=? WHERE installation_id=?",
        [revision, d.authority, endpointDigest, installation],
      )
      return revision
    },
    // Reconcile after migrations and before accepting traffic. A code blob
    // cannot outlive its owner. Torn or stale descriptors stay inaccessible.
    recover(now = Date.now()) {
      sql
        .transaction(() => {
          sql.run(
            `DELETE FROM worker_bundles WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id=worker_bundles.user_id)
          OR (phase='staged' AND created_at < ?)
          OR (phase<>'staged' AND NOT EXISTS (SELECT 1 FROM installed_plugins p WHERE p.user_id=worker_bundles.user_id AND p.plugin_id=worker_bundles.plugin_id))`,
            [now - 86400000],
          )
          const bad = sql
            .query<{ id: string }, []>(`SELECT p.id FROM worker_deployments d
          JOIN installed_plugins p ON p.id=d.installation_id LEFT JOIN worker_bundles b ON b.id=d.bundle_id
          WHERE p.enabled=1 AND (d.revision<>p.frame_revision OR d.authority IS NULL OR b.id IS NULL
            OR b.phase<>'active' OR b.user_id<>p.user_id OR b.plugin_id<>p.plugin_id)`)
            .all()
          for (const { id } of bad)
            sql.run("UPDATE installed_plugins SET enabled=0 WHERE id=?", [id])
          for (const b of sql
            .query<{ id: string; payload: string; digest: string }, []>(
              "SELECT id,payload,digest FROM worker_bundles",
            )
            .iterate()) {
            if (hash(b.payload) !== b.digest) {
              sql.run(
                "UPDATE installed_plugins SET enabled=0 WHERE id IN (SELECT installation_id FROM worker_deployments WHERE bundle_id=?)",
                [b.id],
              )
              sql.run("DELETE FROM worker_bundles WHERE id=?", [b.id])
            }
          }
        })
        .immediate()
    },
  }
}

// Scrub the detached snapshot before compression and again before any restore
// swap. Old snapshots without Worker tables need no changes.
export function pauseWorkerSnapshot(path: string) {
  const sql = new Database(path, { readwrite: true })
  try {
    if (
      !sql
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_deployments'",
        )
        .get()
    )
      return
    sql.exec("PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON")
    sql
      .transaction(() => {
        for (const b of sql
          .query<{ payload: string; digest: string }, []>(
            "SELECT payload,digest FROM worker_bundles WHERE phase<>'staged'",
          )
          .iterate())
          if (hash(b.payload) !== b.digest)
            throw Error("Corrupt Worker snapshot")
        quarantine(sql)
        pauseSiteSnapshot(sql)
        // A backup is a new restore point. Never replay an old destructive
        // request against the restored desktop. Ordinary boots keep the queue.
        if (
          sql
            .query(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_deletions'",
            )
            .get()
        )
          sql.exec("DELETE FROM thread_deletions")
      })
      .immediate()
  } finally {
    sql.close()
  }
}
