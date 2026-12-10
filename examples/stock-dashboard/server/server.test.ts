// The reference plugin models the guard its own documentation mandates: the
// control plane injects the page token on every proxied request, and nothing
// beyond /healthz answers without it.
//
// The server runs in its own process and is asked over node:http on purpose.
// In a whole-repository `bun test` an earlier file may have replaced this
// process's fetch or window globals, and set nothing here may leak into a
// later file — so nothing here is set on this process at all.
import { afterAll, expect, test } from "bun:test"
import { request as httpRequest } from "node:http"
import { join } from "node:path"

const token = "a".repeat(64)
// A fresh port per run: another server of this example must not answer for it.
const port = 20_000 + Math.floor(Math.random() * 20_000)

const child = Bun.spawn(["bun", join(import.meta.dir, "server.ts")], {
  env: {
    ...process.env,
    OPEN_BOT_PAGE_PORT: String(port),
    OPEN_BOT_PAGE_TOKEN: token,
    // The checkout branch of the "/" route: the HTML import, not a bundle.
    OPEN_BOT_PAGE_UI: "",
    // No control plane here: the plugin database is reachable only from a
    // running desktop, so the server-side read must refuse, not hang.
    OPEN_BOT_CONTROL_URL: "http://127.0.0.1:9",
  },
  stdout: "ignore",
  stderr: "pipe",
})

function status(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method, path, headers },
      (res) => {
        res.resume()
        res.on("end", () => resolve(res.statusCode ?? 0))
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const up = await status("GET", "/healthz")
      .then((code) => code === 200)
      .catch(() => false)
    if (up) return
    await Bun.sleep(50)
  }
  throw new Error(
    `server did not come up:\n${await new Response(child.stderr).text()}`,
  )
}

const withToken = { "x-open-bot-page-token": token }

test("healthz is open and every other route needs the exact page token", async () => {
  await waitForServer()

  expect(await status("GET", "/api/summary")).toBe(401)
  expect(await status("GET", "/mentions")).toBe(401)
  expect(await status("POST", "/api/items", {}, "{}")).toBe(401)
  expect(
    await status("GET", "/api/summary", {
      "x-open-bot-page-token": "b".repeat(64),
    }),
  ).toBe(401)

  expect(await status("GET", "/api/summary", withToken)).toBe(200)
  expect(await status("GET", "/mentions", withToken)).toBe(200)
  expect(
    await status(
      "POST",
      "/api/items",
      { ...withToken, "content-type": "application/json" },
      JSON.stringify({ name: "Screw", qty: 3 }),
    ),
  ).toBe(201)
  // The seeded items are ids 1-3, so the one just added is 4.
  expect(await status("DELETE", "/api/items/4", withToken)).toBe(200)

  // Still closed after the guarded calls.
  expect(await status("GET", "/api/items")).toBe(401)
})

test("the notes page and its server-side database read", async () => {
  // The page a chat action opens: the same bundle, on /notes. The static
  // page shells ("/" and "/notes") are served before fetch(); every data
  // route behind them needs the token.
  expect(await status("GET", "/notes")).toBe(200)

  // The page server reads the plugin's database through the control plane;
  // which conversation is the page's statement (the frame bridge's header).
  expect(await status("GET", "/api/notes", withToken)).toBe(400)
  expect(
    await status("GET", "/api/notes", {
      ...withToken,
      "x-open-bot-thread": "ses_1",
    }),
  ).toBe(502)
})

afterAll(async () => {
  child.kill()
  await child.exited
})
