import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type User } from "@open-bot/db"

// ./docker is mocked for THIS file's users only: the mock is the module
// every later import in the run sees, so another user gets what a host
// without its container answers — never a "running" desktop that sends
// somebody else's test into a real path, and never a real docker call.
const dockerModule = await import("./docker")
const mine = new Set<string>()
const noContainer = (userId: string) =>
  new Error(
    `No such container: ob-oc-${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 32)}`,
  )
mock.module("./docker", () => ({
  ...dockerModule,
  desktopPhase: async (userId: string) =>
    mine.has(userId) ? (phases.get(userId) ?? "running") : "sleeping",
  endpoint: async (userId: string, ..._args: unknown[]) => {
    if (!mine.has(userId)) throw noContainer(userId)
    endpoints.push(userId)
    return vikingBase
  },
  startDesktop: async (userId: string) => {
    if (mine.has(userId)) started.push(userId)
  },
}))

const { vikingHealthSummary } = await import("./viking-health")
const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")

// These tests go through the real listener with a one-second idle limit:
// the health probe is upstream work, and both of its routes must hold the
// request open across it (#273 review).
const dir = mkdtempSync(join(tmpdir(), "ob-viking-health-server-"))
const db = openDatabase(join(dir, "test.sqlite"))
function user(email: string, options: { mustChangePassword?: boolean } = {}) {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword("correct horse battery"),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: options.mustChangePassword ?? false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(row)
  mine.add(row.id)
  db.ensureDesktop({
    userId: row.id,
    llmToken: `token-${email}`,
    opencodePassword: "pw",
    vikingKey: `root-${email}`,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  } as never)
  return row
}
const alice = user("alice@example.com")
const bob = user("bob@example.com")
const sleeping = user("sleeping@example.com")
const twice = user("twice@example.com")
const locked = user("locked@example.com", { mustChangePassword: true })
const slowAgent = user("slow-agent@example.com")
const slowDashboard = user("slow-dashboard@example.com")
const redacted = user("redacted@example.com")

// The OpenViking "container": the observer answers at once; the search
// answers as the mode says.
type Mode = "ok" | "hang"
let searchMode: Mode = "ok"
let observerErrors: string[] = []
const searches: { authorization: string; peer: string }[] = []
const viking = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url)
    if (pathname === "/api/v1/observer/system")
      return Response.json({
        status: "ok",
        result: {
          is_healthy: true,
          errors: observerErrors,
          components: {
            vikingdb: {
              name: "vikingdb",
              is_healthy: true,
              has_errors: false,
              status: "| Collection | Count |\n+---+---+\n| mem | 12 |",
            },
          },
        },
      })
    if (pathname === "/api/v1/search/find") {
      searches.push({
        authorization: req.headers.get("authorization") ?? "",
        peer: req.headers.get("x-openviking-actor-peer") ?? "",
      })
      await req.text()
      if (searchMode === "hang") return new Promise(() => {})
      return Response.json({ status: "ok", results: [] })
    }
    return new Response("ok")
  },
})
const vikingBase = `http://127.0.0.1:${viking.port}`

const phases = new Map<string, string>()
const started: string[] = []
const endpoints: string[] = []

const server = createServer(
  db,
  {} as never,
  "127.0.0.1",
  { emit() {} } as never,
  { port: 0, idleTimeout: 1 },
)
const base = `http://127.0.0.1:${server.port}`
afterAll(() => {
  server.stop(true)
  viking.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

afterEach(() => {
  searchMode = "ok"
  observerErrors = []
  delete process.env.OPEN_BOT_VIKING_PROBE_TIMEOUT_MS
})

const agentHealth = (who: User) =>
  fetch(`${base}/api/viking/health`, {
    headers: { authorization: `Bearer token-${who.email}` },
  })

test("the agent token reads its own memory backend's health, and nothing else", async () => {
  searches.length = 0
  endpoints.length = 0
  const res = await agentHealth(alice)
  expect(res.status).toBe(200)
  const body = (await res.json()) as Record<string, unknown>
  expect(body).toMatchObject({
    status: "healthy",
    semantic: { state: "ok" },
    components: ["vikingdb: ok"],
  })
  expect(body).not.toHaveProperty("cached")
  // Scoped to the token's own user, asked with that user's scoped key.
  expect(endpoints).toEqual([alice.id])
  expect(searches).toHaveLength(1)
  expect(searches[0].authorization).toMatch(/^Bearer /)
  expect(searches[0].authorization).not.toBe(`Bearer root-${alice.email}`)
  expect(searches[0].peer).toMatch(/^user-/)
  // No key, no address, and none of the dashboard's tables.
  const text = JSON.stringify(body)
  expect(text).not.toContain(`root-${alice.email}`)
  expect(text).not.toContain(vikingBase)
  expect(JSON.stringify(body)).not.toContain("| Collection |")

  // Another token is another user's answer.
  endpoints.length = 0
  expect((await agentHealth(bob)).status).toBe(200)
  expect(endpoints).toEqual([bob.id])
  // No token is no route.
  expect((await fetch(`${base}/api/viking/health`)).status).toBe(401)
})

test("passive model reads never start a sleeping or starting desktop", async () => {
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: sleeping.email, password: "correct horse battery" }),
  })
  const cookie = login.headers.get("set-cookie")?.match(/ob_session=[^;]+/)?.[0]
  expect(cookie).toBeTruthy()
  started.length = 0
  endpoints.length = 0
  for (const phase of ["starting", "sleeping"]) {
    phases.set(sleeping.id, phase)
    const res = await fetch(`${base}/api/models?passive=1`, {
      headers: { cookie: cookie ?? "" },
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: "desktop_asleep", phase })
  }
  expect(started).toEqual([])
  expect(endpoints).toEqual([])
})

test("a sleeping desktop is an answer on the agent route, never a start", async () => {
  started.length = 0
  phases.set(sleeping.id, "sleeping")
  const res = await agentHealth(sleeping)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({
    status: "asleep",
    semantic: null,
  })
  expect(started).toEqual([])
})

test("an agent asking twice is answered from its last check inside a window", async () => {
  searches.length = 0
  const first = (await (await agentHealth(twice)).json()) as {
    checkedAt: number
    cached?: boolean
  }
  const second = (await (await agentHealth(twice)).json()) as {
    checkedAt: number
    cached?: boolean
  }
  expect(first.cached).toBeUndefined()
  expect(second).toMatchObject({ cached: true, checkedAt: first.checkedAt })
  // One embedding call, not two.
  expect(searches).toHaveLength(1)
})

test("a password change owed is refused on the agent route too", async () => {
  const res = await agentHealth(locked)
  expect(res.status).toBe(403)
  expect(await res.json()).toMatchObject({ error: "password change required" })
})

test("the observer's words are scrubbed before they can reach a prompt", async () => {
  observerErrors = [
    "embedding provider rejected sk-abcdefghijklmnopqrstuvwx for model x",
  ]
  const res = await agentHealth(redacted)
  const body = (await res.json()) as { errors: string[] }
  expect(body.errors).toHaveLength(1)
  expect(body.errors[0]).not.toContain("sk-abcdefghijklmnopqrstuvwx")
  expect(body.errors[0]).toContain("rejected")
})

test("a slow search is reported as slow, past the listener's idle limit, on both routes", async () => {
  // The real budget is 10 s against the tool call's 15 s. This listener is
  // told to drop an idle request after one second, which Bun floors at
  // about four (measured); the probe is given five, so an unheld request
  // is reset and a held one answers.
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: slowDashboard.email,
      password: "correct horse battery",
    }),
  })
  const cookie = (login.headers.get("set-cookie") ?? "").match(
    /ob_session=[^;]+/,
  )?.[0]
  expect(cookie).toBeTruthy()
  process.env.OPEN_BOT_VIKING_PROBE_TIMEOUT_MS = "5000"
  searchMode = "hang"
  const began = Date.now()
  const [agent, dashboard] = await Promise.all([
    agentHealth(slowAgent),
    fetch(`${base}/api/viking/health`, {
      headers: { cookie: cookie ?? "" },
    }),
  ])
  expect(Date.now() - began).toBeGreaterThanOrEqual(4_900)
  for (const res of [agent, dashboard]) {
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      semantic: { state: "slow", status: null },
    })
  }
}, 30_000)

test("the agent's answer is a summary: verdicts, names, errors, one line per component", () => {
  const summary = vikingHealthSummary({
    status: "unhealthy",
    detail: "",
    errors: ["a", "b", "c", "d", "e", "f"],
    components: Array.from({ length: 14 }, (_, index) => ({
      name: `c${index}`,
      healthy: index !== 0,
      hasErrors: index === 1,
      status: "| a | b |\n+---+---+\n| 1 | 2 |",
      columns: ["a", "b"],
      rows: [["1", "2"]],
    })),
    checkedAt: 7,
    semantic: null,
    embeddingProvider: "openai",
    embeddingModel: "text-embedding-3-small",
    vlmSource: "opencode",
    vlmProvider: "xai",
    vlmBackend: "litellm",
    vlmModel: "grok",
  })
  expect(summary.errors).toEqual(["a", "b", "c", "d", "e"])
  expect(summary.components).toHaveLength(12)
  expect(summary.components[0]).toBe("c0: unhealthy")
  expect(summary.components[1]).toBe("c1: errors")
  expect(summary.components[2]).toBe("c2: ok")
  expect(summary.embeddingProvider).toBe("openai")
  expect(summary.vlmBackend).toBe("litellm")
  expect(JSON.stringify(summary)).not.toContain("| a | b |")
  expect(
    vikingHealthSummary({
      status: "up",
      detail: "",
      errors: [],
      components: [],
      checkedAt: 1,
      semantic: null,
    }),
  ).not.toHaveProperty("embeddingProvider")
})
