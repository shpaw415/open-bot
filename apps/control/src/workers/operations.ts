import { lstatSync } from "node:fs"
import type { Db } from "@open-bot/db"
import type {
  WorkerAlert,
  WorkerOperations,
  WorkerStatus,
} from "../../../../packages/plugin-kit/src/worker-pilot"
import { pluginDatabasePath, workerLedgerId } from "../plugin-db"
import type { workerOperation } from "../plugin-install-receipts"
import { controlResources } from "./resources"
import type { roomGateway } from "./room-gateway"

// Use the host reservation list (at most sixteen), never scan a directory,
// open a ledger, or start a database process to collect a sample.
function ledgerBytes(user: string, ledgers: { installation: string }[]) {
  let total = 0
  try {
    for (const { installation } of ledgers) {
      const file = pluginDatabasePath(user, workerLedgerId(installation))
      for (const suffix of ["", "-wal", "-shm"]) {
        const stat = lstatSync(file + suffix, { throwIfNoEntry: false })
        if (!stat) continue
        if (!stat.isFile()) return null
        total += stat.size
      }
    }
    return total
  } catch {
    return null
  }
}

// Only fixed codes and scalar aggregates may cross this boundary. The
// adjacent installation cards already identify the affected process peers.
export function workerOperations(
  db: Db,
  user: string,
  installed: WorkerStatus[],
  rooms: ReturnType<typeof roomGateway> | undefined,
  operation: ReturnType<typeof workerOperation>,
): WorkerOperations {
  const usage = controlResources.usage(user)
  const { storage, ledgers } = db.workers.usage(user)
  const placements = new Map(
    installed.flatMap((i) =>
      i.placement ? [[i.placement.id, i.placement.health] as const] : [],
    ),
  )
  const health = [...placements.values()]
  const alerts: WorkerAlert[] = []
  if (operation?.failure) alerts.push(operation.failure)
  if (operation?.state === "unknown") alerts.push("interrupted")
  if (installed.some((i) => i.blocked)) alerts.push("blocked")
  if (health.includes("failed")) alerts.push("runner")
  if (usage.cleanupFailed || installed.some((i) => i.cleanupPending))
    alerts.push("cleanup")
  if (usage.failures) alerts.push("dispatch")
  if (Object.values(usage.refusals).some(Boolean)) alerts.push("quota")
  if (storage.failedAlarms) alerts.push("alarm")
  return {
    alerts,
    ...usage,
    groups: placements.size,
    draining: health.filter((h) => h === "draining").length,
    ...(rooms?.usage() ?? { sockets: 0, backlogBytes: 0 }),
    storage: { ...storage, ledgerBytes: ledgerBytes(user, ledgers) },
  }
}
