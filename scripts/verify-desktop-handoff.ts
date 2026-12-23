import { verifyHandoff } from "../apps/control/src/nodes/handoff"
import {
  fleetFiles,
  operatorFile,
} from "../apps/control/src/nodes/operator-files"
import { openDatabaseReader } from "../packages/db/src/index"

export async function verifyDesktopHandoff(args: string[]) {
  if (args.length !== 3) throw new Error("Invalid handoff input")
  const [database, inventory, approval] = args
  const fleet = fleetFiles(database, inventory)
  const access = operatorFile(approval)
  const db = openDatabaseReader(database)
  try {
    await verifyHandoff(
      db,
      fleet.nodes,
      access.value,
      () => fleet.current() && access.current(),
    )
    return { ok: true }
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(await verifyDesktopHandoff(process.argv.slice(2))),
    )
  } catch {
    console.log(JSON.stringify({ ok: false, error: "handoff unavailable" }))
    process.exitCode = 2
  }
}
