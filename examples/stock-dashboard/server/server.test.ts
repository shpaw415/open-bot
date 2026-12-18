// Reference plugin server tests: built on @open-bot/plugin-server, every
// route defaults to owner-only auth (x-open-bot-owner-token), rejecting
// unauthenticated calls with 401 and page-token-only (/hooks) calls with 403.
//
// The servers run in their own processes and are asked over node:http on
// purpose. In a whole-repository `bun test` an earlier file may have replaced
// this process's fetch or window globals, and nothing here is set on this
// process at all.
import { afterAll, expect, test } from "bun:test"
import { request as httpRequest } from "node:http"
import { join } from "node:path"

const token = "a".repeat(64)
const owner = "c".repeat(64)

type Server = { child: Bun.Subprocess; port: number }

function start(extraEnv: Record<string, string>): Server {
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  const child = Bun.spawn(["bun", join(import.meta.dir, "server.ts")], {
    env: {
      ...process.env,
      OPEN_BOT_PAGE_PORT: String(port),
      OPEN_BOT_PAGE_TOKEN: token,
      OPEN_BOT_PAGE_UI: "",
      OPEN_BOT_CONTROL_URL: "http://127.0.0.1:9",
      ...extraEnv,
    },
    stdout: "ignore",
    stderr: "pipe",
  })
  return { child, port }
}

function status(
  server: Server,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: server.port, method, path, headers },
      (res) => {
        res.resume()
        res.on("end", () => resolve(res.statusCode ?? 0))
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

async function waitForServer(server: Server) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const up = await status(server, "GET", "/healthz")
      .then((code) => code === 200)
      .catch(() => false)
    if (up) return
    await Bun.sleep(50)
  }
  throw new Error(
    `server did not come up:\n${await new Response(server.child.stderr as ReadableStream).text()}`,
  )
}

const installed = start({ OPEN_BOT_PAGE_OWNER_TOKEN: owner })
const noOwner = start({ OPEN_BOT_PAGE_OWNER_TOKEN: "" })

const withToken = { "x-open-bot-page-token": token }
const withOwner = { "x-open-bot-owner-token": owner }
const withBoth = { ...withToken, ...withOwner }

test("healthz is open and owner-default routes require the owner token", async () => {
  await waitForServer(installed)

  expect(await status(installed, "GET", "/api/summary")).toBe(401)
  expect(await status(installed, "GET", "/mentions")).toBe(401)
  expect(await status(installed, "POST", "/api/items", {}, "{}")).toBe(401)
  expect(
    await status(installed, "GET", "/api/summary", {
      "x-open-bot-page-token": "b".repeat(64),
    }),
  ).toBe(401)

  // Page token alone (public /hooks) is refused with 403 on owner-default routes.
  expect(await status(installed, "GET", "/api/summary", withToken)).toBe(403)
  expect(await status(installed, "GET", "/mentions", withToken)).toBe(403)
  expect(
    await status(
      installed,
      "POST",
      "/api/items",
      { ...withToken, "content-type": "application/json" },
      JSON.stringify({ name: "Screw", qty: 3 }),
    ),
  ).toBe(403)

  // Owner token (or both dashboard tokens) reaches all owner routes.
  expect(await status(installed, "GET", "/api/summary", withOwner)).toBe(200)
  expect(await status(installed, "GET", "/mentions", withBoth)).toBe(200)
  expect(
    await status(
      installed,
      "POST",
      "/api/items",
      { ...withBoth, "content-type": "application/json" },
      JSON.stringify({ name: "Screw", qty: 3 }),
    ),
  ).toBe(201)
  expect(await status(installed, "DELETE", "/api/items/4", withBoth)).toBe(200)

  // Still closed after the guarded calls.
  expect(await status(installed, "GET", "/api/items")).toBe(401)
})

test("the notes page and its server-side database read", async () => {
  const badge = "/api/action-badge?action=open-notes"
  expect(await status(installed, "GET", badge)).toBe(401)
  expect(await status(installed, "GET", badge, withToken)).toBe(403)
  expect(await status(installed, "GET", badge, withOwner)).toBe(204)
  expect(await status(installed, "GET", "/notes")).toBe(200)

  expect(await status(installed, "GET", "/api/notes", withToken)).toBe(403)
  expect(
    await status(installed, "GET", "/api/notes", {
      ...withToken,
      "x-open-bot-thread": "ses_1",
    }),
  ).toBe(403)
  expect(await status(installed, "GET", "/api/notes")).toBe(401)
  expect(
    await status(installed, "GET", "/api/notes", {
      "x-open-bot-owner-token": "d".repeat(64),
      "x-open-bot-thread": "ses_1",
    }),
  ).toBe(401)
})

test("the exact owner token reaches the database read on an installed server", async () => {
  expect(await status(installed, "GET", "/api/notes", withOwner)).toBe(400)
  expect(
    await status(installed, "GET", "/api/notes", {
      ...withOwner,
      "x-open-bot-thread": "ses_1",
    }),
  ).toBe(502)
})

test("without a configured owner token the header opens nothing", async () => {
  await waitForServer(noOwner)

  expect(await status(noOwner, "GET", "/api/notes")).toBe(401)
  expect(
    await status(noOwner, "GET", "/api/notes", {
      ...withOwner,
      "x-open-bot-thread": "ses_1",
    }),
  ).toBe(401)
  expect(
    await status(noOwner, "GET", "/api/notes", {
      "x-open-bot-owner-token": "",
      "x-open-bot-thread": "ses_1",
    }),
  ).toBe(401)
  expect(await status(noOwner, "GET", "/api/summary", withOwner)).toBe(401)
  expect(await status(noOwner, "GET", "/api/notes", withToken)).toBe(403)
})

test("live WebSocket requires owner auth and pushes updates", async () => {
  expect(
    await status(installed, "GET", "/api/live", {
      upgrade: "websocket",
      connection: "Upgrade",
    }),
  ).toBe(401)
  expect(
    await status(installed, "GET", "/api/live", {
      ...withToken,
      upgrade: "websocket",
      connection: "Upgrade",
    }),
  ).toBe(403)
  // Present-but-invalid owner token (when OPEN_BOT_PAGE_OWNER_TOKEN="") fails closed with 401.
  expect(
    await status(noOwner, "GET", "/api/live", {
      ...withToken,
      ...withOwner,
      upgrade: "websocket",
      connection: "Upgrade",
    }),
  ).toBe(401)

  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: { headers: Record<string, string> }): WebSocket
  }
  const ws = new Socket(`ws://127.0.0.1:${installed.port}/api/live`, {
    headers: { ...withToken, ...withOwner },
  })
  const first = await new Promise<string>((resolve, reject) => {
    ws.addEventListener("message", (event) => resolve(String(event.data)), {
      once: true,
    })
    ws.addEventListener("error", () => reject(new Error("ws error")), {
      once: true,
    })
  })
  const parsed = JSON.parse(first) as { items: { name: string }[] }
  expect(parsed.items.length).toBeGreaterThanOrEqual(3)

  const closedCode = await new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => resolve(event.code), { once: true })
    ws.send("x".repeat(5000))
  })
  expect(closedCode).toBe(1009)
})

test("frozen routes and CORS preflights work directly on stock-dashboard (#395)", async () => {
  const frozen = start({
    OPEN_BOT_PAGE_OWNER_TOKEN: owner,
    OPEN_BOT_PAGE_UI: join(import.meta.dir, "index.html"),
  })
  try {
    await waitForServer(frozen)
    const base = `http://127.0.0.1:${frozen.port}`

    for (const path of ["/", "/notes"]) {
      const opt = await fetch(`${base}${path}`, {
        method: "OPTIONS",
        headers: { origin: "null" },
      })
      expect(opt.status).toBe(204)
      expect(opt.headers.get("access-control-allow-origin")).toBe("*")
      expect(opt.headers.get("access-control-allow-headers")).toBe(
        "content-type",
      )
      expect(opt.headers.get("vary")).toBe("Access-Control-Request-Headers")

      const post = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { origin: "null" },
      })
      expect(post.status).toBe(401)
      expect(post.headers.get("access-control-allow-origin")).toBe("*")

      const get = await fetch(`${base}${path}`, { headers: { origin: "null" } })
      expect(get.status).toBe(200)
      expect(get.headers.get("access-control-allow-origin")).toBe("*")
    }

    const preflight = await fetch(`${base}/api/items`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-headers":
          "content-type, authorization, x-open-bot-page-token, x-open-bot-thread",
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*")
    expect(preflight.headers.get("access-control-allow-headers")).toBe(
      "content-type, x-open-bot-thread",
    )
    expect(preflight.headers.get("vary")).toBe("Access-Control-Request-Headers")
  } finally {
    frozen.child.kill()
    await frozen.child.exited
  }
})

afterAll(async () => {
  for (const { child } of [installed, noOwner]) {
    child.kill()
    await child.exited
  }
})
