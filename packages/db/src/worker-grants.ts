import type { Database } from "bun:sqlite"
import type { workerGrants } from "./schema"
import { WorkerStorageCapacity } from "./worker-capacity"

export type WorkerGrant = typeof workerGrants.$inferSelect

// Only control calls these methods. The registry verifies the manifest contract
// before grant creation. Every queued hop additionally checks live authority.
export function workerGrantStore(sql: Database) {
  function active(user: string, installation: string, revision: string) {
    return !!sql
      .query(`SELECT 1 FROM installed_plugins p
      JOIN worker_deployments d ON d.installation_id=p.id
      JOIN users u ON u.id=p.user_id
      WHERE p.id=? AND p.user_id=? AND p.enabled=1 AND u.disabled=0
        AND p.frame_revision=? AND d.revision=p.frame_revision AND d.authority IS NOT NULL`)
      .get(installation, user, revision)
  }
  function grant(
    user: string,
    consumer: string,
    binding: string,
    operation: string,
  ) {
    return sql
      .query<
        WorkerGrant & { providerPlugin: string },
        [string, string, string, string]
      >(`SELECT s.plugin_id AS providerPlugin,g.consumer, g.consumer_revision AS consumerRevision, g.provider,
      g.provider_revision AS providerRevision, g.binding, g.operation, g.grant_id AS grantId
      FROM worker_grants g JOIN installed_plugins p ON p.id=g.consumer JOIN installed_plugins s ON s.id=g.provider AND s.user_id=p.user_id
      WHERE p.user_id=? AND g.consumer=? AND g.binding=? AND g.operation=? AND g.grant_id<>''`)
      .get(user, consumer, binding, operation)
  }
  function retiredLedgers() {
    return sql
      .query<{ user_id: string; installation: string }, []>(
        `SELECT user_id,installation FROM worker_ledgers l WHERE NOT EXISTS
             (SELECT 1 FROM worker_deployments d WHERE d.installation_id=l.installation)`,
      )
      .all()
  }
  function ledger(installation: string) {
    return sql
      .query<
        { table_name: string; user_id: string; contract: string },
        [string]
      >(
        "SELECT table_name,user_id,contract FROM worker_ledgers WHERE installation=?",
      )
      .get(installation)
  }
  function compatible(
    current: ReturnType<typeof ledger>,
    user: string,
    table: string,
    contract: string,
  ) {
    return (
      !current ||
      (current.contract === contract &&
        current.table_name === table &&
        current.user_id === user)
    )
  }
  return {
    ledgerCompatible(
      user: string,
      installation: string,
      table: string,
      contract: string,
    ) {
      return compatible(ledger(installation), user, table, contract)
    },
    retiredLedgers,
    grant,
    bind(
      user: string,
      g: Omit<WorkerGrant, "grantId">,
      table: string,
      contract: string,
    ) {
      return sql
        .transaction(() => {
          if (
            g.consumer === g.provider ||
            !active(user, g.consumer, g.consumerRevision) ||
            !active(user, g.provider, g.providerRevision)
          )
            throw Error("Worker grant unavailable")
          const current = ledger(g.provider)
          if (!compatible(current, user, table, contract))
            throw Error("Worker ledger changed")
          if (!current) {
            // Reserve a full 64 MiB SQLite ceiling before opening a new ledger.
            // Existing ledgers remain readable at the instance limit.
            if (
              sql.query("SELECT 1 FROM worker_ledgers LIMIT 1 OFFSET 15").get()
            )
              throw new WorkerStorageCapacity("Worker ledger quota exceeded")
            sql.run(
              "INSERT INTO worker_ledgers(installation,user_id,table_name,contract) VALUES(?,?,?,?)",
              [g.provider, user, table, contract],
            )
          }
          const grantId = crypto.randomUUID()
          sql.run(
            `INSERT OR REPLACE INTO worker_grants
          (grant_id,consumer,consumer_revision,provider,provider_revision,binding,operation)
          VALUES(?,?,?,?,?,?,?)`,
            [
              grantId,
              g.consumer,
              g.consumerRevision,
              g.provider,
              g.providerRevision,
              g.binding,
              g.operation,
            ],
          )
          return grantId
        })
        .immediate()
    },
    revokeGrant(user: string, id: string) {
      return (
        sql.run(
          `DELETE FROM worker_grants WHERE grant_id=? AND consumer IN
        (SELECT id FROM installed_plugins WHERE user_id=?)`,
          [id, user],
        ).changes > 0
      )
    },
    // A retired installation cannot donate storage to a new installation.
    // Keep the reservation charged if file cleanup fails or is interrupted.
    reapLedgers(remove: (user: string, installation: string) => void) {
      return sql
        .transaction(() => {
          const failed: string[] = []
          const stale = retiredLedgers()
          for (const { user_id, installation } of stale) {
            try {
              remove(user_id, installation)
            } catch {
              failed.push(installation)
              continue
            }
            sql.run("DELETE FROM worker_ledgers WHERE installation=?", [
              installation,
            ])
          }
          return failed
        })
        .immediate()
    },
  }
}
