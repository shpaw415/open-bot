import { afterAll, describe, expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { sha256 } from "./passwords"
import { touchPageFrameToken } from "./plugin-pages"
import { createServer } from "./server"

const user = { id: "user-1", disabled: false, mustChangePassword: false }
const session = { userId: "user-1", expiresAt: Date.now() + 60_000 }
const plugin = {
  pluginId: "stock-pro",
  enabled: true,
  manifest: { dashboard: { pages: {} } },
}

const db = {
  sessionByHash: (hash: string) => (hash === sha256("tok") ? session : null),
  userById: (id: string) => (id === "user-1" ? user : null),
  installedPlugin: (userId: string, pluginId: string) =>
    userId === "user-1" && pluginId === "stock-pro" ? plugin : null,
  getSetting: () => null,
} as unknown as Db

process.env.PORT = "0"
const server = createServer(db, {} as never, "127.0.0.1", {
  emit() {},
} as never)

afterAll(() => server.stop(true))

describe("POST /api/pages/frame dispatch", () => {
  test("passive mode is bound to the grant and malformed flags never mint", async () => {
    const mint = (passive: unknown) => fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "ob_session=tok" },
      body: JSON.stringify({ pluginId: "stock-pro", passive }),
    })
    expect((await mint("true")).status).toBe(400)
    const body = await (await mint(true)).json() as { frameUrl: string; passive: boolean }
    expect(body.passive).toBe(true)
    expect(touchPageFrameToken(body.frameUrl.split("/")[4] ?? "")?.passive).toBe(true)
  })

  test("mints an app-tab frame token instead of falling into the page proxy", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "ob_session=tok",
      },
      body: JSON.stringify({ pluginId: "stock-pro" }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { frameUrl: string }
    expect(body.frameUrl).toMatch(/^\/api\/pages\/_frame\/[A-Za-z0-9_-]{43,}\//)
  })
})
