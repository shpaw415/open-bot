import { expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import * as docker from "./docker"
import { EventHub } from "./events"
import * as browser from "./login-browser"
import { sha256 } from "./passwords"
import { createServer } from "./server"

test("only the attached login can open its printed desktop link and cancellation stops the viewer", async () => {
  const db = openDatabase(":memory:")
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new EventHub(async () => null),
    { port: 0 },
  )
  const display = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 })
    },
    websocket: {
      open(ws) {
        ws.send("screen")
      },
      message() {},
    },
  })
  const link =
    "https://provider.example/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A1455&state=private"
  const start = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  const launch = spyOn(docker, "spawnCliLogin").mockImplementation(
    (_, __, { onData }) => {
      onData(new TextEncoder().encode(`${link}\n`))
      return {
        exited: new Promise(() => {}),
        kill() {},
        terminal: { write: () => 0, resize() {}, close() {} },
      }
    },
  )
  let stopped = false
  const open = spyOn(browser, "startLoginBrowser").mockResolvedValue({
    target: `ws://127.0.0.1:${display.port}`,
    async close() {
      stopped = true
    },
  })
  const sockets: WebSocket[] = []
  try {
    for (const id of ["alice", "bob"]) {
      db.createUser({
        id,
        email: `${id}@example.org`,
        role: "user",
        createdAt: 1,
        passwordHash: "unused",
        disabled: false,
        mustChangePassword: false,
        marketplaceApiKey: null,
      })
      db.createSession({
        id,
        userId: id,
        tokenHash: sha256(id),
        expiresAt: Date.now() + 60000,
      })
      db.ensureDesktop({
        userId: id,
        llmToken: id,
        opencodePassword: "test",
        vikingKey: "test",
        selectedProvider: null,
        selectedModel: null,
        thinkingEffort: null,
        lastActiveAt: 1,
      })
    }
    const origin = `http://127.0.0.1:${server.port}`
    const path = "/api/providers/login"
    const res = await fetch(origin + path, {
      method: "POST",
      headers: {
        origin,
        cookie: "ob_session=alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "claude-code" }),
    })
    expect(res.status).toBe(200)
    const { id } = await res.json()
    const Socket = WebSocket as typeof WebSocket & {
      new (url: string, options: { headers: Record<string, string> }): WebSocket
    }
    function message(suffix: string, user = "alice", site = origin) {
      return new Promise<string>((resolve, reject) => {
        const socket = new Socket(
          `ws://127.0.0.1:${server.port}${path}/${id}/${suffix}`,
          { headers: { origin: site, cookie: `ob_session=${user}` } },
        )
        sockets.push(socket)
        socket.onmessage = (e) => resolve(String(e.data))
        socket.onerror = socket.onclose = () => reject(new Error("refused"))
      })
    }
    const frame = JSON.parse(await message("tty"))
    expect(frame.desktop[link]).toBe(sha256(link))
    const view = `browser/${frame.desktop[link]}`
    await expect(message(view, "bob")).rejects.toThrow("refused")
    await expect(
      message(view, "alice", "https://evil.example"),
    ).rejects.toThrow("refused")
    await expect(message(`browser/${sha256("unknown")}`)).rejects.toThrow(
      "refused",
    )
    expect(open).not.toHaveBeenCalled()
    expect(await message(view)).toBe("screen")
    expect(open).toHaveBeenCalledWith("alice", link)
    await expect(message(view)).rejects.toThrow("refused")
    sockets[0]?.close()
    for (let i = 0; i < 50 && !stopped; i++) await Bun.sleep(10)
    expect(stopped).toBe(true)
    await expect(message(view)).rejects.toThrow("refused")
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    for (const socket of sockets) socket.close()
    server.stop(true)
    display.stop(true)
    start.mockRestore()
    launch.mockRestore()
    open.mockRestore()
    db.close()
  }
})
