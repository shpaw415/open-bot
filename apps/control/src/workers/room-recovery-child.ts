// Disposable control process for room-recovery.test.ts. Only the parent owns
// the temporary directory and the test instance's container cleanup.
import { openDatabase } from "@open-bot/db"
import { createServer } from "../server"
import { workerSupervisor } from "./supervisor"

if (!import.meta.main || !process.send) throw Error("Expected test parent")
export type CrashFixture = {
  image: string
  origin: string
  owner: string
  eventId: string
}
process.once("message", async (fixture) => {
  const { image, origin, owner, eventId } = fixture as CrashFixture
  const workers = workerSupervisor(process.cwd(), {
    OPEN_BOT_WORKERS: "1",
    OPEN_BOT_WORKER_IMAGE: image,
    OPEN_BOT_DURABLE_OBJECTS: "1",
    OPEN_BOT_WEBSOCKETS: "1",
  })
  const db = openDatabase("live.sqlite")
  if ((await workers.start(db)) !== "ready") throw Error("Supervisor not ready")
  const atomic = db.atomic
  db.atomic = <T>(commit: () => T) => {
    const result = atomic(commit)
    // SQLite has committed. The caller has yet to notify any subscribers.
    if (
      result &&
      typeof result === "object" &&
      "eventId" in result &&
      result.eventId === eventId
    )
      process.kill(process.pid, "SIGKILL")
    return result
  }
  const host = "127.0.0.1"
  const hub = new Proxy({}, { get: () => () => {} })
  const server = createServer(db, {} as never, host, hub as never, {
    port: 0,
    workerPilot: workers.pilot({ owner, origin, proxyIp: host }),
  })
  process.send?.(server.port)
})
