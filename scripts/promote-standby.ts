// Take ownership of the recovered database in maintenance only. Leave the
// service startup hold and the independent physical fence in force.
import { Database } from "bun:sqlite"
import { dirname, join } from "node:path"
import { fields, operatorFile } from "../apps/control/src/nodes/operator-files"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { canonical, check, identity, privateDirectory } from "./offline-storage"
import { requireSettled } from "./reconcile-fleet"
import { requirePaused } from "./recover-fleet"
import { probe } from "./register-scaling-nodes"
import { rotateStandbyAuthority } from "./standby-authority"
import { standbyPlan } from "./standby-plan"
import { machine } from "./standby-ssh"
import { standbySnapshot, standbyTree, storageReceipt } from "./standby-tree"

export async function promoteStandby(
  args: string[],
  exchange = probe,
  localId = machine,
) {
  check(process.platform === "linux" && args.length === 1)
  const { target, pin, host, client, current, commit } = standbyPlan(
    args[0],
    "promote-and-rotate",
    exchange,
    localId,
  )
  const control = join(target, "control")
  const database = join(control, "open-bot.sqlite")
  const lock = join(control, ".worker-instance.lock")
  const parent = privateDirectory(dirname(target))
  privateDirectory(target)
  privateDirectory(control)
  const marker = operatorFile(join(control, ".standby-hold"))
  fields(marker.value, ["pin", "host", "client"])
  const held = marker.value as { pin: string; host: string; client: string }
  check(
    held.pin === pin &&
      held.host === host &&
      typeof held.client === "string" &&
      /^[a-f0-9]{64}$/.test(held.client) &&
      held.client !== client,
  )
  const lease = lockSidecar(lock, "inspect")
  try {
    check(lease.stat.size === 0n)
    const original = canonical(database)
    check(original.isFile() && original.nlink === 1n)
    function eligible() {
      check(
        privateDirectory(dirname(target)) === parent &&
          identity(canonical(lock)) === identity(lease.stat) &&
          identity(canonical(database)) === identity(original) &&
          marker.current(),
      )
      current()
    }
    const start = performance.now()
    const { tree, storage } = standbySnapshot(target)
    eligible()
    // The witness checks this exact tree against the durable transfer
    // and consumes promotion before permitting the first database write.
    await commit(tree, performance.now() - start)
    check(standbyTree(target) === tree)
    eligible()
    requirePaused(database)
    requireSettled(database)
    const db = new Database(database, { readwrite: true, create: false })
    try {
      check(db.query("PRAGMA journal_mode").values()[0]?.[0] === "delete")
      db.exec("PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON")
      const records = [
        [`standby-maintenance:${pin}`, tree],
        [`standby-storage:${pin}`, storageReceipt(tree, storage)],
      ]
      const pausedJobs = db
        .transaction(() => {
          check(db.query("PRAGMA quick_check").values()[0]?.[0] === "ok")
          check(db.query("SELECT 1 FROM placement_nodes LIMIT 1").get())
          check(
            !db
              .query(`SELECT 1 FROM placement_nodes WHERE draining<>1
          UNION ALL SELECT 1 FROM sessions
          UNION ALL SELECT 1 FROM thread_relay_grants WHERE revoked_at IS NULL
          LIMIT 1`)
              .get(),
          )
          // Keep occurrence claims, receipts and the previous schedule intact.
          eligible()
          const paused = db.run(
            "UPDATE cron_jobs SET enabled=0 WHERE enabled<>0",
          ).changes
          rotateStandbyAuthority(db)
          for (const [key, value] of records) {
            check(
              db.run(
                "INSERT INTO app_settings(key,value,updated_at) VALUES (?,?,?)",
                [key, value, Date.now()],
              ).changes === 1,
            )
          }
          for (const [key, value] of records)
            check(
              db
                .query("SELECT 1 FROM app_settings WHERE key=? AND value=?")
                .get(key, value),
            )
          check(
            !db.query("SELECT 1 FROM cron_jobs WHERE enabled<>0 LIMIT 1").get(),
          )
          eligible()
          return paused
        })
        .immediate()
      // A lost approval during the durable commit is an uncertain outcome.
      eligible()
      return { ok: true, status: "maintenance", pausedJobs } as const
    } finally {
      db.close()
    }
  } finally {
    lease.release()
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await promoteStandby(process.argv.slice(2))))
  } catch {
    console.log(JSON.stringify({ ok: false, status: "unavailable" }))
    process.exitCode = 2
  }
}
