// Run from a trusted checkout with a private, independently reviewed inventory.
import { fleetFiles } from "../apps/control/src/nodes/operator-files"
import { inspectDesktops } from "../apps/control/src/nodes/preflight"
import { openDesktopInspection } from "../packages/db/src/desktop-inspection"

export async function verifyDesktopFleet(args: string[]) {
  const separateHosts = args[0] === "--separate-hosts"
  if (separateHosts) args = args.slice(1)
  if (args.length !== 2) throw new Error("Invalid desktop preflight input")
  const [database, path] = args
  const { nodes, current } = fleetFiles(database, path)
  const db = openDesktopInspection(database)
  try {
    const results = await inspectDesktops(db, nodes, current, separateHosts)
    if (!current()) throw new Error("Invalid desktop preflight input")
    const ok = results.every((status) => status === "ready")
    return { ok, results, ...(separateHosts ? { separateHosts: ok } : {}) }
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  try {
    const report = await verifyDesktopFleet(process.argv.slice(2))
    console.log(JSON.stringify(report))
    if (!report.ok) process.exitCode = 1
  } catch {
    console.log(JSON.stringify({ ok: false, error: "preflight unavailable" }))
    process.exitCode = 2
  }
}
