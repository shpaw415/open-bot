import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { hashPassword } from "./passwords"

// End-to-end through the real HTTP server (#168): the dashboard's
// « Sans limite d'étapes » checkbox and a per-thread effort change. Both
// live in server.ts, outside the ob-thread routes, and both used to lose
// the step-cap binding: the checkbox only sent the agent on the create
// body (every later dashboard prompt ran capped), and clearing an effort
// deleted the row the binding was stored on.

const EMAIL = "step-cap@example.com"
const PASSWORD = "correct horse battery"

// A fake opencode daemon: session creates answer with a fresh id, the
// provider list carries one model with effort variants.
let created = 0
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (req.method === "POST" && path === "/session") {
      created += 1
      return Response.json({ id: `ses_${created}` }, { status: 201 })
    }
    if (path === "/provider")
      return Response.json({
        connected: ["prov"],
        all: [
          {
            id: "prov",
            models: { m: { name: "M", variants: { low: {}, high: {} } } },
          },
        ],
      })
    return new Response("nope", { status: 404 })
  },
})

// server.ts and its imports take many names from ./docker: keep the real
// module and override only what these two routes touch.
const actualDocker = await import("./docker")
mock.module("./docker", () => ({
  ...actualDocker,
  endpoint: async () => `http://127.0.0.1:${upstream.port}`,
  desktopPhase: async () => "running",
  isRunning: () => true,
  startDesktop: async () => {},
}))

const { createServer } = await import("./server")

let db: Db
let user: User
let base: string
let server: ReturnType<typeof createServer>

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "ob-step-cap-server-"))
  db = openDatabase(join(dir, "test.sqlite"))
  user = {
    id: crypto.randomUUID(),
    email: EMAIL,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(user)
  server = createServer(db, {} as never, "127.0.0.1", { emit() {} } as never, {
    port: 0,
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  upstream.stop(true)
})

async function call(
  path: string,
  init: { method?: string; body?: unknown; cookie?: string } = {},
) {
  return fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.cookie ? { cookie: init.cookie } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

async function login() {
  const res = await call("/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  })
  expect(res.status).toBe(200)
  const cookie = (res.headers.get("set-cookie") ?? "").match(
    /ob_session=[^;]+/,
  )?.[0]
  if (!cookie) throw new Error("no session cookie")
  return cookie
}

describe("step-cap binding through the dashboard routes (#168)", () => {
  test("« Sans limite d'étapes » stores the binding, not only the create body", async () => {
    const cookie = await login()
    const unlimited = await call("/api/opencode/session", {
      method: "POST",
      cookie,
      body: { steps: "unlimited" },
    })
    expect(unlimited.status).toBe(201)
    // No model pick was sent: the row exists for the binding alone.
    expect(db.threadModel(user.id, "ses_1")).toMatchObject({
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build-unlimited",
    })
    // A thread started without the checkbox gets no binding.
    const plain = await call("/api/opencode/session", {
      method: "POST",
      cookie,
      body: {},
    })
    expect(plain.status).toBe(201)
    expect(db.threadModel(user.id, "ses_2")).toBeNull()
  })

  test("clearing a thread's effort keeps its step-cap binding", async () => {
    const cookie = await login()
    db.setModel(user.id, "prov", "m")
    // ses_1 is bound to the no-cap agent with no model halves pinned.
    const cleared = await call("/api/thinking", {
      method: "PUT",
      cookie,
      body: { sessionId: "ses_1", effort: "" },
    })
    expect(cleared.status).toBe(200)
    expect(db.threadModel(user.id, "ses_1")).toMatchObject({
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build-unlimited",
    })
    // A thread with nothing stored still has its (absent) row cleared.
    const unbound = await call("/api/thinking", {
      method: "PUT",
      cookie,
      body: { sessionId: "ses_2", effort: "" },
    })
    expect(unbound.status).toBe(200)
    expect(db.threadModel(user.id, "ses_2")).toBeNull()
    // And an effort saved on a bound thread keeps the binding beside it.
    const effort = await call("/api/thinking", {
      method: "PUT",
      cookie,
      body: { sessionId: "ses_1", effort: "high" },
    })
    expect(effort.status).toBe(200)
    expect(db.threadModel(user.id, "ses_1")).toMatchObject({
      effort: "high",
      agent: "build-unlimited",
    })
  })
})
