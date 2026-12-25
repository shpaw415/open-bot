import {
  captureHandoffChat,
  verifyHandoff,
} from "../apps/control/src/nodes/handoff"
import {
  fleetFiles,
  operatorFile,
} from "../apps/control/src/nodes/operator-files"
import { openDatabaseReader } from "../packages/db/src/index"

export async function verifyDesktopHandoff(args: string[]) {
  const capture = args[0] === "--capture-chat"
  const withChat = args[0] === "--with-chat"
  if (capture || withChat) args = args.slice(1)
  if (args.length !== 3) throw new Error("Invalid handoff input")
  const [database, inventory, approval] = args
  const fleet = fleetFiles(database, inventory)
  const access = operatorFile(approval)
  const db = openDatabaseReader(database)
  try {
    const current = () => fleet.current() && access.current()
    if (capture) {
      const chatSha256 = await captureHandoffChat(
        db,
        fleet.nodes,
        access.value,
        current,
      )
      return { ok: true, chatSha256 }
    }
    await verifyHandoff(db, fleet.nodes, access.value, current, withChat)
    return withChat ? { ok: true, chat: true } : { ok: true }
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
