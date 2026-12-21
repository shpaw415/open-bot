// Cold process with just the site listener and the persisted control database.
import { openDatabase } from "@open-bot/db"
import { configuredSites } from "./index"

const db = openDatabase(process.argv[2])
const service = configuredSites(db)
if (!service) throw Error("Expected the site listener to be enabled")
const { server } = service
process.on("message", () => {
  server.stop(true)
  db.close()
  process.exit(0)
})
process.send?.(server.port)
