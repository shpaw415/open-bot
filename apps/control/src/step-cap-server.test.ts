import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { DIAGNOSTICS, EXPORT_HEADER, TRANSCRIPT } from "../../../packages/message-sync/export"
import { HarnessSteps } from "./harness-steps"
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
let withOpenAi = false
const prompts: Record<string, unknown>[] = []
const nudges: Record<string, unknown>[] = []
// Sessions the daemon reports busy with a tool that hung an hour ago.
let stuckSessions: string[] = []
let unavailable = false
const stuckStart = Date.now() - 3_600_000
// Transcripts with message ids and times, for the split route; a session
// without one answers the stuck fixture.
const transcripts: Record<string, unknown[]> = {}
// Every transcript read the daemon served, URL included.
const reads: string[] = []
const stamped = (id: string, role: string, created: number) => ({
  info: { id, role, time: { created } },
  parts: [],
})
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
      return Response.json({
        id: path.split("/")[2],
        parentID: null,
        title: path.endsWith("/ses_hidden") ? "worker:test" : "New session",
      })
    if (unavailable && path === "/session/status") return new Response(null, { status: 503 })
    if (req.method === "GET" && path === "/session/status")
      return Response.json(
        Object.fromEntries(stuckSessions.map((id) => [id, { type: "busy" }])),
      )
    if (req.method === "GET" && path.endsWith("/message")) {
      reads.push(req.url)
      return Response.json(
        transcripts[path.split("/")[2] ?? ""] ?? [
          {
            parts: [
              {
                type: "tool",
                state: {
                  status: "running",
                  time: { start: stuckStart },
                  input: { command: "sleep 9999" },
                },
              },
            ],
          },
        ],
      )
    }
    if (req.method === "POST" && path.endsWith("/fork"))
      return Response.json({ id: "ses_fork", title: "New session (fork #1)" })
    if (req.method === "POST" && path.endsWith("/abort"))
      return Response.json({})
    if (
      req.method === "POST" &&
      (path.endsWith("/message") || path.endsWith("/prompt_async"))
    ) {
      return req.json().then(
        (body) => {
          ;(path.endsWith("/prompt_async") ? nudges : prompts).push(body)
          return Response.json({ ok: true }, { status: path.includes("/ses_error/") ? 503 : 200 })
        },
        () => Response.json({ ok: true }),
      )
    }
    if (path === "/config")
      return Response.json({ compaction: { reserved: 2000 }, secret: "private-config" })
    if (path === "/provider")
      return Response.json({
        connected: withOpenAi ? ["prov", "openai"] : ["prov"],
        all: [
          {
            id: "prov",
            models: {
              m: {
                name: "M",
                limit: { context: 20000, input: 18000, output: 3000 },
                variants: { low: {}, high: {} },
              },
            },
          },
          {
            id: "openai",
            models: {
              "gpt-5.5": { variants: { high: {} } },
              "gpt-5.5-fast": {
                api: { id: "gpt-5.5" },
                variants: { high: {} },
              },
              "gpt-6-sol": { variants: { high: {}, xhigh: {} } },
              "gpt-6-sol-pro": {
                api: { id: "gpt-6-sol" },
                options: { reasoningMode: "pro" },
              },
              "gpt-6-luna": {},
            },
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
  server = createServer(db, {} as never, "127.0.0.1", {
    emit() {},
    harnessSteps: () => new HarnessSteps(),
  } as never, {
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
  reads.length = 0
  for (const key of Object.keys(transcripts)) delete transcripts[key]
})

async function call(
  path: string,
  init: { method?: string; body?: unknown; cookie?: string; approval?: string; exportMode?: string } = {},
) {
  return fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(init.approval ? { "x-open-bot-message-approval": init.approval } : {}),
      ...(init.exportMode ? { [EXPORT_HEADER]: init.exportMode } : {}),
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

test("export downloads the unpaged history and requires explicit diagnostics for full tool results", async () => {
  const path = "/api/opencode/session/ses_publish/export"
  expect((await call(path)).status).toBe(401)
  expect(reads).toHaveLength(0)
  const cookie = await login()
  expect((await call(path + "?passive=1", { cookie })).status).toBe(400)
  expect((await call(path, { cookie, exportMode: "raw" })).status).toBe(400)
  expect(reads).toHaveLength(0)
  const tool = {
    type: "tool",
    state: {
      output: `${"x".repeat(12_000)}publish failed`,
      attachments: [{ url: `data:text/plain,${"y".repeat(1000)}` }],
    },
  }
  const history = Array.from({ length: 120 }, (_, i) =>
    stamped(`msg_${i}`, i % 2 ? "assistant" : "user", i),
  )
  transcripts.ses_publish = [
    ...history,
    {
      info: { id: "last", role: "assistant", providerID: "codex" },
      parts: [{ type: "reasoning", text: "[tool] $ private command" }, tool],
    },
  ]
  const response = await call(`${path}?limit=1`, { cookie })
  expect(response.status).toBe(200)
  expect(reads).toEqual([new URL("/session/ses_publish/message", upstream.url).href])
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(response.headers.get(EXPORT_HEADER)).toBe(TRANSCRIPT)
  expect(response.headers.get("content-disposition")).toBe(
    'attachment; filename="conversation-ses_publish.json"',
  )
  const snapshot = await response.json()
  expect(snapshot.sessionId).toBe("ses_publish")
  expect(snapshot.messages.slice(0, -1)).toEqual(history)
  expect(snapshot.messages.at(-1).parts[1]).toEqual({ type: "tool", tool: "tool", state: {} })
  expect(snapshot.messages.at(-1).parts[0].type).toBe("harness-steps")
  expect(JSON.stringify(snapshot)).not.toContain("private command")
  const full = await call(path, { cookie, exportMode: DIAGNOSTICS })
  expect(full.headers.get(EXPORT_HEADER)).toBe(DIAGNOSTICS)
  expect(full.headers.get("content-disposition")).toContain("-diagnostics.json")
  const diagnostic = await full.json()
  expect(diagnostic.messages.at(-1).parts[1]).toEqual(tool)
  expect(JSON.stringify(diagnostic)).not.toContain("private command")
  const page = await call("/api/opencode/session/ses_publish/message?limit=1", { cookie })
  expect((await page.json()).messages[0].parts[1].state.output).toContain("[truncated")
})

test("export never falls back to the desktop for an unavailable or foreign sandbox", async () => {
  const cookie = await login()
  for (const [id, owner, status] of [
    ["mine", user.id, 410],
    ["other", "another-user", 404],
  ] as const) {
    db.createSandboxThread({
      id,
      userId: owner,
      sessionId: `ses_${id}`,
      state: "destroyed",
      profile: "{}",
      profileId: null,
      tokenHash: id,
      container: id,
      network: id,
      createdAt: 1,
      lastActiveAt: 1,
      expiresAt: 2,
    })
    const response = await call(`/api/opencode/session/ses_${id}/export`, { cookie })
    expect(response.status).toBe(status)
  }
  expect(reads).toHaveLength(0)
})

test("export refuses malformed or mismatched history without producing a file", async () => {
  const cookie = await login()
  for (const item of [null, { info: { id: "msg", sessionID: "ses_other" }, parts: [] }]) {
    transcripts.ses_bad = [item]
    const response = await call("/api/opencode/session/ses_bad/export", { cookie })
    expect(response.status).toBe(502)
    expect(response.headers.has("content-disposition")).toBe(false)
  }
})

test("only a successfully delivered dashboard prompt with authored text signals a new review task", async () => {
  const cookie = await login()
  const key = `plugin_review_requests:${user.id}`
  db.setSetting(key, "[]")
  const post = (session: string, synthetic = false) =>
    call(`/api/opencode/session/${session}/prompt_async`, {
      cookie,
      method: "POST",
      body: { parts: [{ type: "text", text: "private task", synthetic }] },
    })
  expect((await post("ses_error")).status).toBe(503)
  expect((await post("ses_chat", true)).ok).toBe(true)
  expect(db.getSetting(key)).toBe("[]")
  expect((await post("ses_chat")).ok).toBe(true)
  expect(JSON.parse(db.getSetting(key)!)).toEqual([{ sessionId: "ses_chat", at: expect.any(Number) }])
})

test("dashboard reviews authored text before sending or editing the queue", async () => {
  const middleware = await import("./message-middleware")
  const cookie = await login()
  expect((await call("/api/message-middleware")).status).toBe(401)
  expect((await call("/api/message-middleware", { cookie })).status).toBe(200)
  const intercept = spyOn(middleware, "interceptMessage").mockImplementation(
    async (_db, _user, _id, text, _events, approval) => approval === "accept"
      ? { text: `approved ${text}` }
      : { text, response: Response.json({ review: true }, { status: 409 }) },
  )
  const observe = spyOn(middleware, "observeMessage").mockResolvedValue(undefined)
  const enabled = spyOn(middleware, "middlewareEnabled").mockReturnValue(true)
  const joined = spyOn(await import("./join-file"), "prepareJoinedPrompt")
    .mockImplementation(body => ({ body, uploads: [] }))
  try {
    const file = { type: "file", mime: "image/png", filename: "x.png", url: "data:image/png;base64,cG5n" }
    const synthetic = { type: "text", synthetic: true, text: "private" }
    const direct = { cookie, method: "POST", body: { parts: [file, synthetic, { type: "text", text: "hello" }] } }
    const path = "/api/opencode/session/ses_chat/message"
    expect((await call(path, direct)).status).toBe(409)
    expect(prompts).toHaveLength(0)
    expect(intercept.mock.calls[0]?.slice(3)).toEqual(["hello", ["message.beforeSend", "message.beforeDispatch"], undefined, { trustedInternal: false }])
    const approved = await call(path, { ...direct, approval: "accept" })
    expect(approved.status, await approved.text()).toBe(200)
    expect(prompts[0]?.parts).toEqual([file, synthetic, { type: "text", text: "approved hello" }])
    expect((await call("/api/opencode/session/ses_error/prompt_async", { ...direct, approval: "accept" })).status).toBe(503)
    expect((await call("/api/opencode/session/ses_hidden/message", direct)).status).toBe(200)
    expect(intercept).toHaveBeenCalledTimes(3)
    expect(observe.mock.calls.map(args => args.slice(2))).toEqual([
      ["ses_chat", "message.afterSend", "approved hello"],
      ["ses_error", "message.error", "approved hello"],
    ])
    stuckSessions = ["ses_queue"]
    const queue = "/api/thread-queue/ses_queue"
    const files = [{ id: "f", name: file.filename, mime: file.mime, url: file.url }]
    const post = { cookie, method: "POST", body: { text: "later", files } }
    expect((await call(queue, post)).status).toBe(409)
    expect(db.threadQueue(user.id, "ses_queue")).toHaveLength(0)
    expect((await call(queue, { ...post, approval: "accept" })).status).toBe(201)
    const [row] = db.threadQueue(user.id, "ses_queue")
    expect(row?.text).toBe("approved later")
    const edit = { cookie, method: "PATCH", body: { text: "edit", files } }
    const item = `${queue}/${row?.id}`
    expect((await call(item, edit)).status).toBe(409)
    expect(db.threadQueue(user.id, "ses_queue")[0]).toEqual(row)
    expect((await call(item, { ...edit, approval: "accept" })).status).toBe(200)
    expect(intercept.mock.calls.at(-1)?.slice(3)).toEqual(["edit", ["message.beforeSend", "message.beforeQueue", "message.beforeDispatch"], "accept", { trustedInternal: false }])
    expect(observe).toHaveBeenCalledTimes(2)
    stuckSessions = []
    const sent = await call(`${item}/send-now`, { cookie, method: "POST" })
    expect(await sent.json()).toMatchObject({ sent: true })
    expect(nudges.at(-1)?.parts).toEqual([file, { type: "text", text: "approved edit" }])
    expect(observe.mock.calls.at(-1)?.slice(2)).toEqual(["ses_queue", "message.afterSend", "approved edit"])
    expect(intercept).toHaveBeenCalledTimes(7)
  } finally {
    intercept.mockRestore()
    enabled.mockRestore()
    joined.mockRestore()
    observe.mockRestore()
  }
})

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

describe("a branch takes over the source's delegations through the split route", () => {
  test("the split re-homes the watches and each thread is told where the wakes go", async () => {
    const cookie = await login()
    const watch = (
      id: string,
      subject: string,
      councilId: string,
      at: number,
    ) =>
      db.createDelegationWatch({
        id,
        userId: user.id,
        kind: "council",
        creatorSessionId: "ses_src",
        subjectSessionId: subject,
        councilId,
        createdAt: at,
        wokenAt: null,
        pending: false,
      })
    // One council the copied messages show, one the source started after
    // the message the branch ends at.
    watch("shown", "ses_member", "c1", 2500)
    watch("later", "ses_late", "c2", 3500)
    transcripts.ses_src = [
      stamped("m1", "user", 1000),
      stamped("m2", "assistant", 2000),
      stamped("m3", "user", 3000),
    ]

    const split = await call("/api/opencode/session/ses_src/split", {
      method: "POST",
      cookie,
      body: { messageId: "m2" },
    })
    expect(split.status).toBe(201)
    expect((await split.json()).delegations).toEqual({ watches: 1, queued: 0 })

    // What the thread list reads to lift a hidden member's busy state.
    const delegations = await (
      await call("/api/delegations", { cookie })
    ).json()
    expect(delegations.watches).toEqual([
      {
        kind: "council",
        creator: "ses_fork",
        subject: "ses_member",
        councilId: "c1",
      },
      {
        kind: "council",
        creator: "ses_src",
        subject: "ses_late",
        councilId: "c2",
      },
    ])

    // The branch's next prompt carries the handover line; so does the
    // source's, naming the branch that holds the members now.
    prompts.length = 0
    const inBranch = await call("/api/opencode/session/ses_fork/message", {
      method: "POST",
      cookie,
      body: { parts: [{ type: "text", text: "continue" }] },
    })
    expect(inBranch.status).toBe(200)
    const inSource = await call("/api/opencode/session/ses_src/message", {
      method: "POST",
      cookie,
      body: { parts: [{ type: "text", text: "and now?" }] },
    })
    expect(inSource.status).toBe(200)
    expect(String(prompts[0]?.system)).toContain(
      "Thread handover: this conversation is a branch",
    )
    expect(String(prompts[0]?.system)).toContain("members ses_member")
    expect(String(prompts[0]?.system)).toContain("Your session id is ses_fork")
    expect(String(prompts[1]?.system)).toContain(
      "A branch of this conversation (ses_fork) now coordinates",
    )
    expect(String(prompts[1]?.system)).toContain("— ses_member.")
  })
})

describe("an unanswered wake is marked stale in the next prompt (#341)", () => {
  const OLD = Date.parse("2026-12-08T05:13:44Z")
  // A wake written before the stamp existed: only its message time tells.
  const WAKE =
    "[council: linked-notes-parity-18] All 1 member finished their work. This is an automatic wake-up, not a user reply."
  const asked = (text: string, created: number) => ({
    info: { role: "user", time: { created } },
    parts: [{ type: "text", text }],
  })
  const replied = (finish?: string) => ({
    info: { role: "assistant", ...(finish ? { finish } : {}) },
    parts: [],
  })
  const send = (cookie: string, session: string, text: string) =>
    call(`/api/opencode/session/${session}/message`, {
      method: "POST",
      cookie,
      body: { parts: [{ type: "text", text }] },
    })

  test("a branch that ends on the wake gets the stale line; an answered wake does not", async () => {
    // The fork: the copied history ends with the wake the split stopped at.
    transcripts.ses_fork = [
      asked("ship the plugin", OLD - 60_000),
      replied("tool-calls"),
      replied("stop"),
      asked(WAKE, OLD),
    ]
    // The source thread: the turn the wake started answered it.
    transcripts.ses_src = [asked(WAKE, OLD), replied("stop")]
    const cookie = await login()
    expect(
      (await send(cookie, "ses_fork", "continue: what is left?")).status,
    ).toBe(200)
    expect((await send(cookie, "ses_src", "continue")).status).toBe(200)
    expect(prompts).toHaveLength(2)
    const inBranch = String(prompts[0]?.system)
    expect(inBranch).toContain(
      "Stale wake: the previous prompt in this thread is an automatic wake",
    )
    expect(inBranch).toContain("emitted at 2026-12-08T05:13:44.000Z")
    expect(inBranch).toContain("Read it as history, not as pending work")
    expect(String(prompts[1]?.system)).not.toContain("Stale wake")
    // Each thread's tail was read from the daemon for its prompt, by limit.
    const tails = reads.filter((url) => url.includes("/message?"))
    expect(tails.map((url) => new URL(url).pathname).sort()).toEqual([
      "/session/ses_fork/message",
      "/session/ses_src/message",
    ])
    for (const url of tails) expect(url).toMatch(/\/message\?limit=\d+$/)
  })
})

test("#361: the agent model list and council start agree on the active Codex account", async () => {
  const { setTeamOpenAiOauth, clearTeamOpenAiOauth } = await import(
    "./openai-oauth-broker"
  )
  const { clearModelVariants } = await import("./effort")
  const { saveTeamConfig } = await import("./team")
  await login()
  const desktop = db.desktop(user.id)
  if (!desktop) throw new Error("fixture desktop missing")
  const headers = {
    authorization: `Bearer ${desktop.llmToken}`,
    "content-type": "application/json",
  }
  const original = globalThis.fetch
  const requests: string[] = []
  const connect = (accountId: string) =>
    setTeamOpenAiOauth(db, {
      access: "fixture",
      refresh: "fixture",
      accountId,
      expires: Date.now() + 3600_000,
    })
  const list = async () => {
    const res = await original(`${base}/api/cron/models`, { headers })
    expect(res.status).toBe(200)
    return (await res.json()).models.map(
      (m: { modelID: string; variants: string[] }) => [m.modelID, m.variants],
    )
  }
  const start = (model?: string, effort?: string) =>
    original(`${base}/api/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "test",
        council: "eligibility",
        from: "ses_parent",
        model,
        effort,
        message: "work",
      }),
    })
  try {
    withOpenAi = true
    clearModelVariants(user.id)
    saveTeamConfig(db, { mode: "team" })
    connect("first")
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (
        !String(input).startsWith(
          "https://chatgpt.com/backend-api/codex/models?",
        )
      )
        return original(input, init)
      const account = new Headers(init?.headers).get("ChatGPT-Account-Id") ?? ""
      requests.push(account)
      if (account === "offline") return new Response("offline", { status: 503 })
      return Response.json({
        models: [
          {
            slug: account === "first" ? "gpt-6-sol" : "gpt-5.5",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "high" }],
          },
          { slug: "gpt-6-luna", visibility: "hide" },
        ],
      })
    }) as typeof fetch
    const before = created
    const watches = db.delegationWatchesAll(user.id)
    expect(await list()).toEqual([
      ["gpt-6-sol", ["high"]],
      ["m", ["low", "high"]],
    ])
    for (const id of ["openai/gpt-5.5", "openai/gpt-5.5-fast"]) {
      const res = await start(id, "high")
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatch(
        /ChatGPT.*openai\/gpt-6-sol.*ob-thread models/,
      )
    }
    expect((await start("openai/gpt-6-sol", "xhigh")).status).toBe(400)
    db.setModel(user.id, "openai", "gpt-5.5")
    expect((await start()).status).toBe(400)
    expect((await start(undefined, "high")).status).toBe(400)
    expect(requests).toEqual(["first"])
    connect("offline")
    expect((await start("openai/gpt-5.5")).status).toBe(400)
    expect(await list()).toEqual([["m", ["low", "high"]]])
    expect(created).toBe(before)
    expect(nudges).toHaveLength(0)
    expect(db.delegationWatchesAll(user.id)).toEqual(watches)
    expect(db.councilByName(user.id, "eligibility")).toBeNull()
    connect("second")
    expect(await list()).toContainEqual(["gpt-5.5", ["high"]])
    db.setThinkingEffort(user.id, "xhigh")
    expect((await start("openai/gpt-5.5")).status).toBe(201)
    expect(nudges[0]).not.toHaveProperty("variant")
    expect((await start("openai/gpt-5.5", "high")).status).toBe(201)
    expect(created).toBe(before + 2)
    expect(nudges[1]).toMatchObject({
      model: { providerID: "openai", modelID: "gpt-5.5" },
      variant: "high",
    })
    clearTeamOpenAiOauth(db)
    expect(await list()).toContainEqual(["gpt-6-sol", ["high", "xhigh"]])
  } finally {
    globalThis.fetch = original
    withOpenAi = false
    clearModelVariants(user.id)
    clearTeamOpenAiOauth(db)
    saveTeamConfig(db, { mode: "personal" })
    db.setThinkingEffort(user.id, desktop.thinkingEffort)
    if (desktop.selectedProvider && desktop.selectedModel)
      db.setModel(user.id, desktop.selectedProvider, desktop.selectedModel)
  }
})

describe("team project memory on a new dashboard thread", () => {
  test("binds the picked project at creation and refuses one the user cannot see", async () => {
    const { saveTeamConfig } = await import("./team")
    saveTeamConfig(db, {
      mode: "team",
      sharedViking: {
        enabled: true,
        deployment: "managed",
        companyWritePolicy: "admin",
        autoRecallProjects: true,
      },
      // The desktop start resolves the shared Viking spec; a ready custom
      // endpoint keeps this test on the create route, not the model setup.
      providers: {
        viking: {
          embedProvider: "custom-openai-compatible",
          baseURL: "https://viking.example/v1",
          apiKey: "test-key",
          embedModel: "text-embedding-3-small",
          embedDimension: "1024",
          vlmSource: "custom",
          vlmModel: "gpt-4o-mini",
        },
      },
    })
    try {
      const now = Date.now()
      const project = (
        id: string,
        slug: string,
        name: string,
        visibility: "company" | "restricted",
      ) =>
        db.createVikingProject({
          id,
          slug,
          name,
          description: "",
          visibility,
          accountId: `proj_${slug}`,
          createdBy: user.id,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
        })
      project("p-billing", "billing", "Billing Platform", "company")
      project("p-secret", "secret", "Secret", "restricted")
      const cookie = await login()

      // The project pick rides the session-create body: the binding exists
      // before the first prompt, whose system line names the project.
      const bound = await call("/api/opencode/session", {
        method: "POST",
        cookie,
        body: { projectId: "billing" },
      })
      expect(bound.status).toBe(201)
      const thread = (await bound.json()) as { id: string }
      expect(db.threadVikingProject(user.id, thread.id)).toMatchObject({
        projectId: "p-billing",
      })
      prompts.length = 0
      const sent = await call(`/api/opencode/session/${thread.id}/message`, {
        method: "POST",
        cookie,
        body: { parts: [{ type: "text", text: "hello" }] },
      })
      expect(sent.status).toBe(200)
      expect(String(prompts[0]?.system)).toContain("Billing Platform")

      // An inaccessible project is refused before any session is created.
      const count = created
      const refused = await call("/api/opencode/session", {
        method: "POST",
        cookie,
        body: { projectId: "secret" },
      })
      expect(refused.status).toBe(404)
      expect(created).toBe(count)

      // Non-string projectId returns 400 without creating a session.
      const badType = await call("/api/opencode/session", {
        method: "POST",
        cookie,
        body: { projectId: 123 },
      })
      expect(badType.status).toBe(400)
      expect(created).toBe(count)

      // Creating a session in a project folder (dirId only) inherits that
      // folder's project on the very first prompt.
      const dirRes = await call("/api/thread-dirs", {
        method: "POST",
        cookie,
        body: { name: "Billing folder", projectId: "billing" },
      })
      expect(dirRes.status).toBe(201)
      const dir = (await dirRes.json()) as { id: string }
      const folderBound = await call("/api/opencode/session", {
        method: "POST",
        cookie,
        body: { dirId: dir.id },
      })
      expect(folderBound.status).toBe(201)
      const folderThread = (await folderBound.json()) as { id: string }
      prompts.length = 0
      const folderPrompt = await call(
        `/api/opencode/session/${folderThread.id}/message`,
        {
          method: "POST",
          cookie,
          body: { parts: [{ type: "text", text: "first turn" }] },
        },
      )
      expect(folderPrompt.status).toBe(200)
      expect(String(prompts[0]?.system)).toContain("Billing Platform")
      expect(String(prompts[0]?.system)).toContain("inherited from its folder")

      // Outside shared OpenViking, passing a team projectId is refused with 400,
      // while a local desktop project (`local:<id>`) still works.
      saveTeamConfig(db, { mode: "personal" })
      const countBeforePersonal = created
      const personalRefused = await call("/api/opencode/session", {
        method: "POST",
        cookie,
        body: { projectId: "billing" },
      })
      expect(personalRefused.status).toBe(400)
      expect(created).toBe(countBeforePersonal)

      db.createProject({
        id: "p-local-solo",
        userId: user.id,
        name: "Solo App",
        path: "/home/agent/workspace/solo-app",
        createdAt: Date.now(),
      })
      const localBound = await call("/api/opencode/session", {
        method: "POST",
        cookie,
        body: { projectId: "local:p-local-solo" },
      })
      expect(localBound.status).toBe(201)
      const localThread = (await localBound.json()) as { id: string }
      prompts.length = 0
      const localSent = await call(
        `/api/opencode/session/${localThread.id}/message`,
        {
          method: "POST",
          cookie,
          body: { parts: [{ type: "text", text: "build it" }] },
        },
      )
      expect(localSent.status).toBe(200)
      expect(String(prompts[0]?.system)).toContain("Solo App")
      expect(String(prompts[0]?.system)).toContain(
        "/home/agent/workspace/solo-app",
      )
    } finally {
      saveTeamConfig(db, { mode: "personal" })
    }
  })
})

test("passive catalog only projects budgets for connected models", async () => {
  const cookie = await login()
  withOpenAi = false
  const response = await call("/api/models?passive=1", { cookie })
  const body = await response.json()
  expect(response.status).toBe(200)
  expect(body.models).toHaveLength(1)
  expect(body.models[0].budget).toEqual({
    context: 20000,
    usable: 16000,
    auto: true,
    estimated: false,
  })
  expect(JSON.stringify(body)).not.toContain("private-config")
})

test("dashboard sandbox prompt waits for its daemon, never queues on the desktop", async () => {
  const cookie = await login()
  const id = "ses_box"
  db.createSandboxThread({
    id,
    userId: user.id,
    sessionId: id,
    state: "running",
    profile: "{}",
    profileId: null,
    tokenHash: id,
    container: id,
    network: id,
    createdAt: 1,
    lastActiveAt: 1,
    expiresAt: Date.now() + 60000,
  })
  const sandbox = await import("./sandbox")
  const resolve = spyOn(sandbox, "sandboxDaemon").mockResolvedValue({
    row: db.sandboxBySession(id)!,
    base: upstream.url.origin,
    password: "pw",
    headers: {},
  })
  const post = {
    cookie,
    method: "POST",
    body: { parts: [{ type: "text", text: "hello" }] },
  }
  const path = "/api/opencode/session/" + id + "/prompt_async"
  try {
    stuckSessions = [id]
    expect((await call(path, post)).status).toBe(409)
    stuckSessions = []
    unavailable = true
    expect((await call(path, post)).status).toBe(409)
    unavailable = false
    expect(
      (
        await call("/api/thread-queue/" + id, {
          ...post,
          body: { text: "hello" },
        })
      ).status,
    ).toBe(409)
    expect(db.threadQueue(user.id, id)).toHaveLength(0)
    expect(nudges).toHaveLength(0)
    expect((await call(path, post)).status).toBe(200)
    expect(nudges).toHaveLength(1)
    expect(nudges[0]?.model).toEqual({
      providerID: "open-bot-sandbox",
      modelID: "chat",
    })
  } finally {
    unavailable = false
    resolve.mockRestore()
  }
})
