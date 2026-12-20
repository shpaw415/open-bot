import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { hashPassword } from "./passwords"
import { createServer } from "./server"

const EMAIL = "policy@example.com"
const PASSWORD = "correct horse battery"
const PATH = "/api/notifications/policy"

let dir: string
let db: Db
let base: string
let server: ReturnType<typeof createServer>
let userId: string
const emitted: Array<[string, { type: string; properties?: unknown }]> = []

process.env.PORT = "0"

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ob-notify-policy-server-"))
  db = openDatabase(join(dir, "test.sqlite"))
  userId = crypto.randomUUID()
  const u: User = {
    id: userId,
    email: EMAIL,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(u)
  db.ensureDesktop({
    userId,
    llmToken: "agent-token",
    opencodePassword: "pw",
    vikingKey: "vk",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  } as never)
  // Only `emit` matters here; every other hub member is a stand-in.
  const hub = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "emit"
          ? (id: string, event: { type: string; properties?: unknown }) => {
              emitted.push([id, event])
            }
          : () => {},
    },
  )
  server = createServer(db, {} as never, "127.0.0.1", hub as never)
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

async function loginCookie(): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  expect(res.status).toBe(200)
  const match = (res.headers.get("set-cookie") ?? "").match(/ob_session=[^;]+/)
  if (!match) throw new Error("missing session cookie")
  return match[0]
}

const sameOrigin = (cookie: string, extra: Record<string, string> = {}) => ({
  cookie,
  "content-type": "application/json",
  "sec-fetch-site": "same-origin",
  origin: base,
  ...extra,
})

describe("native-notification policy over HTTP", () => {
  test("is the signed-in user's alone: no cookie, and never the desktop agent's token", async () => {
    expect((await fetch(`${base}${PATH}`)).status).toBe(401)
    const agent = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: sameOrigin("", { authorization: "Bearer agent-token" }),
      body: JSON.stringify({ types: { reply: false } }),
    })
    expect(agent.status).toBe(401)
    const agentRead = await fetch(`${base}${PATH}`, {
      headers: { authorization: "Bearer agent-token" },
    })
    expect(agentRead.status).toBe(401)
  })

  test("reads empty, refuses cross-site writes, merges same-origin edits per key, and tells the hub", async () => {
    const cookie = await loginCookie()
    const empty = await fetch(`${base}${PATH}`, { headers: { cookie } })
    expect(empty.status).toBe(200)
    expect(empty.headers.get("cache-control")).toBe("no-store")
    expect(await empty.json()).toEqual({ types: {}, threads: {} })

    const crossSite = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: {
        cookie,
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ types: { reply: false } }),
    })
    expect(crossSite.status).toBe(403)

    // Unknown verbs are not found, and a bad body is a 400, never a 500.
    expect(
      (
        await fetch(`${base}${PATH}`, {
          method: "DELETE",
          headers: sameOrigin(cookie),
        })
      ).status,
    ).toBe(404)
    const badJson = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: sameOrigin(cookie),
      body: "{not json",
    })
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toEqual({ error: "invalid JSON body" })

    const denied = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: sameOrigin(cookie),
      body: JSON.stringify({ types: { reply: false } }),
    })
    expect(denied.status).toBe(200)
    const afterDeny = { types: { reply: false }, threads: {} }
    expect(await denied.json()).toEqual(afterDeny)
    expect(emitted).toEqual([
      [userId, { type: "notify.policy", properties: afterDeny }],
    ])

    const muted = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: sameOrigin(cookie),
      body: JSON.stringify({ threads: { ses_noisy: "mute" } }),
    })
    const afterMute = {
      types: { reply: false },
      threads: { ses_noisy: "mute" },
    }
    expect(await muted.json()).toEqual(afterMute)
    const read = await fetch(`${base}${PATH}`, { headers: { cookie } })
    expect(await read.json()).toEqual(afterMute)

    const refused = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: sameOrigin(cookie),
      body: JSON.stringify({ types: { pushes: false } }),
    })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: 'unknown notification type "pushes"',
    })
    // A refused edit tells the hub nothing.
    expect(emitted).toHaveLength(2)
    expect(
      await (await fetch(`${base}${PATH}`, { headers: { cookie } })).json(),
    ).toEqual(afterMute)
  })

  test("resets to the default, and bounds how often one account may write", async () => {
    const cookie = await loginCookie()
    const reset = await fetch(`${base}${PATH}`, {
      method: "PUT",
      headers: sameOrigin(cookie),
      body: JSON.stringify({ reset: true }),
    })
    expect(await reset.json()).toEqual({ types: {}, threads: {} })
    let status = 200
    // The reset above and the edits below share one minute window.
    for (let index = 0; index < 120 && status === 200; index += 1) {
      status = (
        await fetch(`${base}${PATH}`, {
          method: "PUT",
          headers: sameOrigin(cookie),
          body: JSON.stringify({ types: { cron: index % 2 === 0 } }),
        })
      ).status
    }
    expect(status).toBe(429)
  })
})
