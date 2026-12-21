// Disposable control process for room-recovery.test.ts. Only the parent owns
// the temporary directory and the test instance's container cleanup.
import { openDatabase } from "@open-bot/db"
import { createServer } from "../server"
import { deploymentService } from "./deployments"

if (!import.meta.main || !process.send) throw Error("Expected test parent")
export type CrashFixture = {
  image: string
  instance: string
  origin: string
  owner: string
  eventId: string
}
process.once("message", (fixture) => {
  const { image, instance, origin, owner, eventId } = fixture as CrashFixture
  const db = openDatabase("live.sqlite")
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
    workerPilot: {
      objects: true,
      sockets: true,
      owner,
      origin,
      proxyIp: host,
      service: deploymentService(db, image, instance),
    },
  })
  process.send?.(server.port)
})
