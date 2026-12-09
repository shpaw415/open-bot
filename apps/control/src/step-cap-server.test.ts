import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test"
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
// provider list carries one model with effort variants. The dashboard's
// prompts and the stuck sweep's wrap-up nudges are recorded as forwarded.
let created = 0
const prompts: Record<string, unknown>[] = []
const nudges: Record<string, unknown>[] = []
// Sessions the daemon reports busy with a tool that hung an hour ago.
let stuckSessions: string[] = []
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (req.method === "POST" && path === "/session") {
      created += 1
      return Response.json({ id: `ses_${created}` }, { status: 201 })
    }
    if (req.method === "GET" && /^\/session\/(?!status$)[^/]+$/.test(path))
      return Response.json({ parentID: null, title: "New session" })
    if (req.method === "GET" && path === "/session/status")
      return Response.json(
        Object.fromEntries(stuckSessions.map((id) => [id, { type: "busy" }])),
      )
    if (req.method === "GET" && path.endsWith("/message"))
      return Response.json([
        {
          parts: [
            {
              type: "tool",
              state: {
                status: "running",
                time: { start: Date.now() - 3_600_000 },
                input: { command: "sleep 9999" },
              },
            },
          ],
        },
      ])
    if (req.method === "POST" && path.endsWith("/abort"))
      return Response.json({})
    if (
      req.method === "POST" &&
      (path.endsWith("/message") || path.endsWith("/prompt_async"))
    ) {
      return req.json().then(
        (body) => {
          ;(path.endsWith("/prompt_async") ? nudges : prompts).push(body)
          return Response.json({ ok: true })
        },
        () => Response.json({ ok: true }),
      )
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
// module and override what these routes touch — for THIS test's user only.
// This mock is the "./docker" every later import in the run sees, so an
// unconditional "running" leaked into other files' tests (the plugin boot
// re-apply ran against a desktop that does not exist); another user gets
// what a host without its container answers, and no real docker call.
const actualDocker = await import("./docker")
let fakeUser = ""
const noContainer = (userId: string) =>
  new Error(
    `No such container: ob-oc-${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 32)}`,
  )
const notMine = async (userId: string): Promise<never> => {
  throw noContainer(userId)
}
mock.module("./docker", () => ({
  ...actualDocker,
  endpoint: async (userId: string) =>
    userId === fakeUser ? `http://127.0.0.1:${upstream.port}` : notMine(userId),
  desktopPhase: async (userId: string) =>
    userId === fakeUser ? "running" : "sleeping",
  isRunning: () => Boolean(fakeUser),
  startDesktop: async () => {},
  // No container behind this desktop: every script fails at once, which
  // the prompt path tolerates (no screen line, no persona scope).
  desktopExec: async (userId: string, ..._args: unknown[]) =>
    userId === fakeUser ? { code: 1, stdout: "", stderr: "" } : notMine(userId),
  opencodeExec: async (userId: string, ..._args: unknown[]) =>
    userId === fakeUser ? { code: 1, stdout: "", stderr: "" } : notMine(userId),
}))

const { createServer } = await import("./server")
// After the docker mock, so the sweep sees the same fake desktop.
const { sweepStuck } = await import("./stuck")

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
  fakeUser = user.id
  server = createServer(db, {} as never, "127.0.0.1", { emit() {} } as never, {
    port: 0,
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  upstream.stop(true)
  fakeUser = ""
})

beforeEach(() => {
  prompts.length = 0
  nudges.length = 0
  stuckSessions = []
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

  test("every later dashboard prompt of a bound thread carries the no-cap agent", async () => {
    // The binding is worth nothing if only the create body carried it: the
    // dashboard's own prompts are stamped again on the way out.
    const cookie = await login()
    for (const text of ["first", "second"]) {
      const res = await call("/api/opencode/session/ses_1/message", {
        method: "POST",
        cookie,
        body: { parts: [{ type: "text", text }] },
      })
      expect(res.status).toBe(200)
    }
    expect(prompts).toHaveLength(2)
    for (const body of prompts) expect(body.agent).toBe("build-unlimited")
    // A thread without the binding names no agent: the desktop default.
    const plain = await call("/api/opencode/session/ses_2/message", {
      method: "POST",
      cookie,
      body: { parts: [{ type: "text", text: "plain" }] },
    })
    expect(plain.status).toBe(200)
    expect(prompts).toHaveLength(3)
    expect(prompts[2]).not.toHaveProperty("agent")
  })

  test("the stuck sweep's wrap-up runs on the thread's own agent", async () => {
    // A hard-coded capped agent would cut an unlimited member's wrap-up.
    db.ensureDesktop({
      userId: user.id,
      llmToken: "token-step-cap",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: Date.now(),
    } as never)
    const cookie = await login()
    const bound = await call("/api/opencode/session", {
      method: "POST",
      cookie,
      body: { steps: "unlimited" },
    })
    const plain = await call("/api/opencode/session", {
      method: "POST",
      cookie,
      body: {},
    })
    stuckSessions = [(await bound.json()).id, (await plain.json()).id]
    await sweepStuck(db, undefined, Date.now())
    // One nudge per stalled thread, each on its own agent.
    expect(nudges).toHaveLength(2)
    expect(nudges.map((body) => body.agent).sort()).toEqual([
      "build",
      "build-unlimited",
    ])
    for (const body of nudges)
      expect(JSON.stringify(body)).toContain(
        "stopped automatically by the stuck-command watchdog",
      )
  })
})
