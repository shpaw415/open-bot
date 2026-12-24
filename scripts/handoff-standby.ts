// An explicit cold handoff. This command cannot release the startup hold,
// start services, or alter the original controller or node exports.
import { Database } from "bun:sqlite"
import { lstatSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { operatorInput } from "../apps/control/src/nodes/operator-files"
import { canonical, check, identity } from "./offline-storage"
import { recoverFleet, requirePaused } from "./recover-fleet"
import { probe } from "./register-scaling-nodes"
import { standbyPlan } from "./standby-plan"
import { machine } from "./standby-ssh"
import { standbyTree } from "./standby-tree"

function hold(dir: string, contents: string) {
  const control = join(dir, "control")
  writeFileSync(join(control, ".standby-hold"), contents, {
    mode: 0o600,
    flag: "wx",
  })
  const database = join(control, "open-bot.sqlite")
  const db = new Database(database, { readwrite: true, create: false })
  try {
    // Never revive a browser session or unused message relay from backup.
    // Keep spent grants and historical receipts for incident review.
    db.transaction(() => {
      db.exec("DELETE FROM sessions")
      db.run(
        "UPDATE thread_relay_grants SET revoked_at=? WHERE revoked_at IS NULL",
        [Date.now()],
      )
      check(
        !db
          .query(
            "SELECT 1 FROM sessions UNION ALL SELECT 1 FROM thread_relay_grants WHERE revoked_at IS NULL LIMIT 1",
          )
          .get(),
      )
    }).immediate()
    check(db.query("PRAGMA quick_check").values()[0]?.[0] === "ok")
  } finally {
    db.close()
  }
  requirePaused(database)
  const marker = operatorInput(join(control, ".standby-hold"))
  check(marker.bytes.equals(Buffer.from(contents)))
  // Create the empty controller sidecar before recording filesystem identity.
  writeFileSync(join(control, ".worker-instance.lock"), "", {
    mode: 0o600,
    flag: "wx",
  })
  const staged = canonical(database)
  return () => {
    const file = canonical(database)
    check(
      marker.current() &&
        file.isFile() &&
        file.nlink === 1n &&
        identity(file) === identity(staged) &&
        file.size === staged.size &&
        file.ctimeNs === staged.ctimeNs,
    )
    for (const suffix of ["-journal", "-wal", "-shm"])
      check(!lstatSync(database + suffix, { throwIfNoEntry: false }))
  }
}

export async function handoffStandby(
  args: string[],
  exchange = probe,
  localId = machine,
) {
  check(
    process.platform === "linux" && (args.length === 7 || args.length === 8),
  )
  const [path, database, latest, archive, key, approval, record, ...external] =
    args
  const { pin, host, client, target, archiveSha256, current, commit } =
    standbyPlan(path, "receive", exchange, localId)
  let tree: string
  const result = await recoverFleet(
    [
      "--reconcile",
      database,
      latest,
      archive,
      key,
      approval,
      record,
      target,
      ...external,
    ],
    {
      mode: "handoff",
      archiveSha256,
      prepare(dir) {
        current()
        const held = hold(dir, JSON.stringify({ pin, host, client }))
        tree = standbyTree(dir)
        return () => {
          check(standbyTree(dir) === tree)
          held()
        }
      },
      async transfer(scanMs) {
        await commit(tree, scanMs)
        return current
      },
    },
  )
  check(result.status === "held")
  return { ok: true, status: "held" } as const
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await handoffStandby(process.argv.slice(2))))
  } catch {
    console.log(JSON.stringify({ ok: false, status: "unavailable" }))
    process.exitCode = 2
  }
}
