import {
  fleetFiles,
  operatorFile,
} from "../apps/control/src/nodes/operator-files"
import { desktopReadGateway } from "../apps/control/src/nodes/read-gateway"
import { openDatabaseReader } from "../packages/db/src/index"

export function serveDesktopFleet(args: string[]) {
  if (args.length !== 3) throw new Error("Invalid desktop gateway input")
  const [database, path, approvals] = args
  const fleet = fleetFiles(database, path)
  const access = operatorFile(approvals)
  const db = openDatabaseReader(database)
  try {
    const gateway = desktopReadGateway(
      db,
      fleet.nodes,
      access.value,
      () => fleet.current() && access.current(),
    )
    const closed = gateway.closed.finally(() => db.close())
    return { port: gateway.port, close: gateway.close, closed }
  } catch (error) {
    db.close()
    throw error
  }
}

if (import.meta.main) {
  try {
    const gateway = serveDesktopFleet(process.argv.slice(2))
    const stop = () => void gateway.close()
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    console.log(JSON.stringify({ port: gateway.port }))
    await gateway.closed
  } catch {
    console.error("Desktop read gateway unavailable")
    process.exitCode = 1
  }
}
