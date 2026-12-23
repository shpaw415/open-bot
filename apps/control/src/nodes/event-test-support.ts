import { expect } from "bun:test"
import type { Db } from "@open-bot/db"
import { sha256 } from "../passwords"
import { createServer } from "../server"
import type { desktopCoordinator } from "./coordinator"
import { desktopEventHub } from "./event-hub"

export function account(db: Db, id: string, token = id) {
  if (!db.userById(id))
    db.createUser({
      id,
      email: `${id}@example.com`,
      passwordHash: "unused",
      createdAt: 1,
      mustChangePassword: false,
      role: "user",
      disabled: false,
      marketplaceApiKey: null,
    })
  const session = {
    id: token,
    userId: id,
    tokenHash: sha256(token),
    expiresAt: Date.now() + 60000,
  }
  db.createSession(session)
  return {
    kind: "events" as const,
    userId: id,
    sessionTokenHash: session.tokenHash,
    sessionExpiresAt: session.expiresAt,
  }
}

export async function verifyDashboardEvents(
  db: Db,
  coordinator: ReturnType<typeof desktopCoordinator>,
) {
  account(db, "alice", "pilot")
  let selected = true
  const hub = desktopEventHub(db, coordinator, () =>
    selected ? "wake1" : null,
  )
  const server = createServer(db, {} as never, "127.0.0.1", hub, { port: 0 })
  const WS = WebSocket as unknown as {
    new (url: string, opts: { headers: Record<string, string> }): WebSocket
  }
  const origin = `http://127.0.0.1:${server.port}`
  const ws = new WS(`ws://127.0.0.1:${server.port}/api/events`, {
    headers: { origin, cookie: "ob_session=pilot" },
  })
  const received: string[] = []
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error(`Event timeout: ${received.join(",")}`)),
        8000,
      )
      ws.onmessage = (event) => {
        const frame = JSON.parse(event.data)
        received.push(frame.type)
        if (frame.type === "file.edited" && frame.properties.file === "remote")
          selected = false
        if (!selected && frame.type === "opencode.down") {
          clearTimeout(timer)
          resolve()
        }
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(Error("Dashboard connection failed"))
      }
    })
    expect(
      received
        .filter(
          (t) =>
            t === "opencode.up" || t === "file.edited" || t === "opencode.down",
        )
        .slice(-3),
    ).toEqual(["opencode.up", "file.edited", "opencode.down"])
  } finally {
    hub.forget("alice")
    ws.close()
    await server.stop(true)
  }
}
