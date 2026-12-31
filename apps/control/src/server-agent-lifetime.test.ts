import { expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { createServer } from "./server"

test("authenticated agent routes survive listener idle time while handling a request", async () => {
  const user = {
    id: "lifetime-user",
    disabled: false,
    mustChangePassword: false,
  }
  const db = {
    userIdByLlmToken: (token: string) =>
      token === "lifetime-token" ? user.id : null,
    userById: () => user,
    sessionByHash: () => ({ userId: user.id, expiresAt: Date.now() + 60_000 }),
    getSetting: () => null,
  } as unknown as Db
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0, idleTimeout: 1 },
  )
  try {
    for (const path of [
      "/api/threads",
      "/api/skills",
      "/api/plugins/install",
      "/api/passwords/request",
      "/api/projects",
    ]) {
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode('{"name":'))
          await Bun.sleep(1500)
          controller.enqueue(encoder.encode(path === "/api/projects" ? '""}' : '"cron"}'))
          controller.close()
        },
      })
      // These payloads fail local validation, after req.json() has waited
      // longer than the listener idle limit. No desktop/upstream is needed.
      const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: path === "/api/skills" ? "PUT" : "POST",
        headers: {
          ...(path === "/api/projects"
            ? { cookie: "ob_session=dashboard" }
            : { authorization: "Bearer lifetime-token" }),
          "content-type": "application/json",
        },
        body,
      })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBeString()
    }
  } finally {
    server.stop(true)
  }
}, 15_000)
