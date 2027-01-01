import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { reviewReplayErrors } from "./cli-bridge/providers"

let phase = "running"
let failDeletes = false
// What `ob-process list --json` answers; null = the desktop cannot be asked.
let processList: string | null = null
let execArgs: string[][] = []
let death: {
  running: boolean
  oomKilled: boolean
  exitCode: number | null
} | null = null

const realDocker = await import("./docker")
mock.module("./docker", () => ({
  ...realDocker,
  containerIp: async () => null,
  desktopDeathInfo: async () => death,
  desktopExec: () => {
    throw new Error("not mocked")
  },
  desktopPhase: async () => phase,
  endpoint: async () => "http://opencode:4096",
  isRunning: () => false,
  mergeInferenceProviders: async () => false,
  opencodeExec: (_user: string, args: string[]) => {
    execArgs.push(args)
    if (processList !== null && args[0] === "/usr/local/bin/ob-process")
      return Promise.resolve({ code: 0, stdout: processList, stderr: "" })
    throw new Error("not mocked")
  },
  opencodeScript: () => {
    throw new Error("not mocked")
  },
  pendingRestart: () => undefined,
  restartOpencode: async () => {
    throw new Error("not mocked")
  },
  startDesktop: async () => {
    throw new Error("not mocked")
  },
}))

const {
  COUNCIL_NAME_MAX,
  councilMemberMeta,
  findOrCreateCouncil,
  handleCouncils,
  isCouncilPath,
  sanitizeCouncilName,
  sanitizeRole,
} = await import("./councils")
const { scheduleDeferredPost } = await import("./thread-post")

const user = { id: "user-1", disabled: false } as unknown as User

type CouncilRow = {
  id: string
  userId: string
  name: string
  createdAt: number
}

type MemberRow = {
  councilId: string
  userId: string
  sessionId: string
  role: string
  createdAt: number
}

function makeDb() {
  const councils: CouncilRow[] = []
  const members: MemberRow[] = []
  const cleanup: string[] = []
  const db = {
    desktop: (id: string) =>
      id === "user-1" ? { opencodePassword: "pw" } : null,
    councils: (userId: string) =>
      councils.filter((row) => row.userId === userId),
    councilByName: (userId: string, name: string) =>
      councils.find(
        (row) =>
          row.userId === userId &&
          row.name.toLowerCase() === name.toLowerCase(),
      ) ?? null,
    createCouncil: (row: CouncilRow) => {
      councils.push(row)
    },
    allCouncilMembers: (userId: string) =>
      members.filter((row) => row.userId === userId),
    councilMembers: (userId: string, councilId: string) =>
      members.filter(
        (row) => row.userId === userId && row.councilId === councilId,
      ),
    deleteCouncil: (id: string, userId: string) => {
      const index = councils.findIndex(
        (row) => row.id === id && row.userId === userId,
      )
      if (index === -1) return false
      councils.splice(index, 1)
      for (let i = members.length - 1; i >= 0; i--) {
        if (members[i].councilId === id) members.splice(i, 1)
      }
      return true
    },
    personas: () => [],
    threadPersona: () => null,
    threadModels: () => [],
    clearThreadModel: (_userId: string, sessionId: string) => {
      cleanup.push(`model:${sessionId}`)
    },
    clearThreadQueue: (_userId: string, sessionId: string) => {
      cleanup.push(`queue:${sessionId}`)
    },
    clearThreadQuestions: (_userId: string, sessionId: string) => {
      cleanup.push(`questions:${sessionId}`)
    },
    clearThreadPersona: (_userId: string, sessionId: string) => {
      cleanup.push(`persona:${sessionId}`)
    },
    clearThreadTitle: (_userId: string, sessionId: string) => {
      cleanup.push(`title:${sessionId}`)
    },
    clearThreadDir: (_userId: string, sessionId: string) => {
      cleanup.push(`dir:${sessionId}`)
    },
    // The notification policy is read for a deleted member's own rule; this
    // stub holds none (the removal is pinned in thread-questions.test.ts).
    getSetting: () => null,
    clearCouncilMember: (_userId: string, sessionId: string) => {
      const index = members.findIndex(
        (row) => row.sessionId === sessionId && row.userId === _userId,
      )
      if (index !== -1) members.splice(index, 1)
      cleanup.push(`council:${sessionId}`)
    },
    workspaceMediaForSession: () => [],
    deleteWorkspaceMedia: () => {},
    clearThreadScreen: () => {},
  } as unknown as Db
  return { db, councils, members, cleanup }
}

function makeHub() {
  const events: { userId: string; type: string }[] = []
  return {
    events,
    emit: (userId: string, event: { type?: string }) => {
      events.push({ userId, type: event.type ?? "" })
    },
  }
}

const originalFetch = globalThis.fetch
let calls: { url: string; init?: RequestInit }[] = []
let sessionList: unknown[] = [
  { id: "s1", title: "worker:Research" },
  { id: "s2", title: "worker:Reviewer" },
]

function installFetch(list?: unknown[]) {
  if (list) sessionList = list
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    options?: RequestInit,
  ) => {
    const url = String(input)
    const init = options
    calls.push({ url, init })
    if (url.endsWith("/session") && (!init?.method || init.method === "GET"))
      return Response.json(sessionList)
    if (/\/message(?:\?limit=\d+)?$/.test(url))
      return Response.json([
        { info: { role: "assistant", finish: "stop" }, parts: [] },
      ])
    if (url.includes("/session/") && init?.method === "DELETE") {
      if (failDeletes) return new Response("nope", { status: 500 })
      return Response.json({ id: url.split("/session/")[1] })
    }
    return Response.json({})
  }) as unknown as typeof fetch
}

beforeEach(() => {
  failDeletes = false
  processList = null
  execArgs = []
  calls = []
  sessionList = [
    { id: "s1", title: "worker:Research" },
    { id: "s2", title: "worker:Reviewer" },
  ]
})

afterEach(() => {
  globalThis.fetch = originalFetch
  phase = "running"
  death = null
})

function request(method: string, path: string, body?: unknown, database?: Db) {
  const hub = makeHub()
  const store = database as never
  return handleCouncils(
    new Request(`http://control${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    new URL(`http://control${path}`),
    (store ?? makeDb().db) as Db,
    user,
    hub as never,
  )
}

describe("council name and role helpers", () => {
  test("names normalize to lowercase kebab", () => {
    expect(sanitizeCouncilName("Auth Review")).toBe("auth-review")
    expect(sanitizeCouncilName("  --Foo__bar!!  ")).toBe("foo-bar")
    expect(sanitizeCouncilName(null)).toBe("")
    expect(sanitizeCouncilName(42)).toBeNull()
    expect(COUNCIL_NAME_MAX).toBe(48)
  })

  test("roles keep readable labels and cap length", () => {
    expect(sanitizeRole("  Second  reviewer ")).toBe("Second reviewer")
    expect(sanitizeRole("x".repeat(200))).toHaveLength(80)
    expect(sanitizeRole(42)).toBeNull()
  })

  test("find-or-create reuses a council case-insensitively", () => {
    const { db, councils } = makeDb()
    const first = findOrCreateCouncil(db, "user-1", "auth-review")
    const second = findOrCreateCouncil(db, "user-1", "Auth-Review")
    expect(first.name).toBe("auth-review")
    expect(second.id).toBe(first.id)
    expect(councils).toHaveLength(1)
  })

  test("isCouncilPath matches the council routes", () => {
    expect(isCouncilPath("/api/councils")).toBe(true)
    expect(isCouncilPath("/api/councils/auth-review")).toBe(true)
    expect(isCouncilPath("/api/threads")).toBe(false)
  })
})

describe("councilMemberMeta", () => {
  test("resolves persona names and per-member model picks", () => {
    const db = {
      personas: () => [{ id: "p1", name: "Software manager" }],
      threadPersona: (_userId: string, sessionId: string) =>
        sessionId === "m1"
          ? { personaId: "p1" }
          : sessionId === "m2"
            ? { personaId: "plugin-creator" }
            : null,
      threadModels: () => [
        {
          userId: "user-1",
          sessionId: "m1",
          providerId: "prov",
          modelId: "reasoner",
          effort: "high",
        },
        {
          userId: "user-1",
          sessionId: "m2",
          providerId: null,
          modelId: null,
          effort: "low",
        },
      ],
    } as unknown as Db
    const meta = councilMemberMeta(db, "user-1", ["m1", "m2", "m3"])
    expect(meta.get("m1")).toEqual({
      persona: "Software manager",
      model: "prov/reasoner",
      effort: "high",
    })
    expect(meta.get("m2")).toEqual({
      persona: "Open-bot Plugin Creator",
      model: "",
      effort: "low",
    })
    expect(meta.get("m3")).toEqual({ persona: "", model: "", effort: "" })
  })
})

describe("GET /api/councils", () => {
  test("lists councils with member counts", async () => {
    const store = makeDb()
    findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: store.councils[0].id,
        userId: "user-1",
        sessionId: "s1",
        role: "Researcher",
        createdAt: 1,
      },
      {
        councilId: store.councils[0].id,
        userId: "user-1",
        sessionId: "s2",
        role: "",
        createdAt: 2,
      },
    )
    const res = (await request(
      "GET",
      "/api/councils",
      undefined,
      store.db,
    )) as Response
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      councils: {
        id: string
        name: string
        members: number
        createdAt: number
      }[]
    }
    expect(body.councils).toEqual([
      {
        id: store.councils[0].id,
        name: "auth-review",
        createdAt: expect.any(Number),
        members: 2,
      },
    ])
  })

  test("detail merges opencode titles and strips the worker prefix", async () => {
    installFetch()
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s1",
        role: "Researcher",
        createdAt: 1,
      },
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s3",
        role: "",
        createdAt: 2,
      },
    )
    const res = (await request(
      "GET",
      "/api/councils/auth-review",
      undefined,
      store.db,
    )) as Response
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      name: string
      members: {
        sessionId: string
        role: string
        title: string
        createdAt: number
        persona: string
        model: string
        effort: string
      }[]
      subagents: unknown[]
    }
    expect(body.name).toBe("auth-review")
    expect(body.members).toEqual([
      {
        sessionId: "s1",
        role: "Researcher",
        title: "Research",
        createdAt: 1,
        persona: "",
        model: "",
        effort: "",
      },
      {
        sessionId: "s3",
        role: "",
        title: "",
        createdAt: 2,
        persona: "",
        model: "",
        effort: "",
      },
    ])
    expect(body.subagents).toEqual([])
  })

  test("detail lists task-tool subagents of members only, sorted by age", async () => {
    installFetch([
      { id: "s1", title: "worker:Research" },
      // children of member s1
      { id: "c1", title: "explore", parentID: "s1", time: { created: 30 } },
      {
        id: "c2",
        title: "worker:helper",
        parentID: "s1",
        time: { created: 10 },
      },
      // child of a non-member session
      { id: "x1", title: "other", parentID: "zzz", time: { created: 5 } },
      // grandchild (subagent of a subagent) stays out of the rail
      { id: "g1", title: "grandchild", parentID: "c1", time: { created: 40 } },
      // member session with no children, plus a childless non-member
      { id: "s3", title: "worker:Third" },
      { id: "s9", title: "worker:Stranger" },
    ])
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s1",
        role: "Researcher",
        createdAt: 1,
      },
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s3",
        role: "",
        createdAt: 2,
      },
    )
    const res = (await request(
      "GET",
      "/api/councils/auth-review",
      undefined,
      store.db,
    )) as Response
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      subagents: {
        sessionId: string
        parentId: string
        title: string
        createdAt: number
      }[]
    }
    expect(body.subagents).toEqual([
      { sessionId: "c2", parentId: "s1", title: "helper", createdAt: 10 },
      { sessionId: "c1", parentId: "s1", title: "explore", createdAt: 30 },
    ])
  })

  test("unknown council 404s and a sleeping desktop degrades to empty titles", async () => {
    installFetch()
    phase = "sleeping"
    const store = makeDb()
    expect(
      (
        (await request(
          "GET",
          "/api/councils/nope",
          undefined,
          store.db,
        )) as Response
      ).status,
    ).toBe(404)
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    const res = (await request(
      "GET",
      "/api/councils/auth-review",
      undefined,
      store.db,
    )) as Response
    const body = (await res.json()) as {
      members: {
        sessionId: string
        role: string
        title: string
        createdAt: number
        persona: string
        model: string
        effort: string
      }[]
      subagents: unknown[]
    }
    expect(body.members).toEqual([
      {
        sessionId: "s1",
        role: "",
        title: "",
        createdAt: 1,
        persona: "",
        model: "",
        effort: "",
      },
    ])
    expect(body.subagents).toEqual([])
    expect(calls).toHaveLength(0)
  })
})

describe("DELETE /api/councils/:name", () => {
  test("deletes every member, runs the cleanup, and drops the council", async () => {
    installFetch()
    const store = makeDb()
    const hub = makeHub()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s1",
        role: "Researcher",
        createdAt: 1,
      },
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s2",
        role: "Reviewer",
        createdAt: 2,
      },
    )
    const res = (await handleCouncils(
      new Request("http://control/api/councils/auth-review", {
        method: "DELETE",
      }),
      new URL("http://control/api/councils/auth-review"),
      store.db,
      user,
      hub as never,
    )) as Response
    expect(res.status).toBe(200)
    const body = (await res.json()) as { deleted: string[]; skipped: unknown[] }
    expect(body.deleted).toEqual(["s1", "s2"])
    expect(body.skipped).toEqual([])
    expect(store.councils).toHaveLength(0)
    expect(store.members).toHaveLength(0)
    expect(store.cleanup).toContain("council:s1")
    expect(hub.events).toEqual([
      { userId: "user-1", type: "councils.changed" },
      { userId: "user-1", type: "threads.changed" },
    ])
    const del = calls.find(
      (call) =>
        call.url.endsWith("/session/s1") && call.init?.method === "DELETE",
    )
    expect(del).toBeDefined()
  })

  test("closing a council cancels its members' pending deferred posts (#285)", async () => {
    installFetch()
    // A real store: the pending posts are cron rows the cleanup must delete.
    const real = openDatabase(":memory:")
    real.createUser({
      id: "user-1",
      email: "user-1@local",
      passwordHash: "x",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    real.ensureDesktop({
      userId: "user-1",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const council = findOrCreateCouncil(real, "user-1", "auth-review")
    for (const [sessionId, role] of [
      ["s1", "Researcher"],
      ["s2", "Reviewer"],
    ] as const) {
      real.setCouncilMember({
        councilId: council.id,
        userId: "user-1",
        sessionId,
        role,
        createdAt: 1,
      })
      scheduleDeferredPost(
        real,
        "user-1",
        sessionId,
        `continue: ${role}`,
        Date.now() + 3_600_000,
      )
    }
    real.createCronJob({
      id: "keep",
      userId: "user-1",
      name: "hourly",
      message: "unrelated job",
      kind: "every",
      cronExpr: null,
      everySeconds: 3600,
      atMs: null,
      enabled: true,
      deleteAfterRun: false,
      sessionId: null,
      createdAt: 1,
      lastRunAt: null,
      nextRunAt: Date.now() + 3600,
      runCount: 0,
      lastError: null,
      providerId: null,
      modelId: null,
      personaId: null,
      runKind: "prompt",
      script: null,
    })
    expect(real.postJobsForTarget("user-1", "s1")).toHaveLength(1)
    expect(real.postJobsForTarget("user-1", "s2")).toHaveLength(1)

    const url = new URL("http://control/api/councils/auth-review")
    const blocked = await handleCouncils(
      new Request(url, { method: "DELETE" }),
      url,
      real,
      user,
      makeHub() as never,
    )
    expect(blocked?.status).toBe(409)
    expect(real.postJobsForTarget("user-1", "s1")).toHaveLength(1)
    // A forced close whose member deletes fail keeps the council and posts.
    failDeletes = true
    const refused = (await handleCouncils(
      new Request("http://control/api/councils/auth-review?force=1", {
        method: "DELETE",
      }),
      new URL("http://control/api/councils/auth-review?force=1"),
      real,
      user,
      makeHub() as never,
    )) as Response
    expect((await refused.json()).closed).toBe(false)
    expect(real.postJobsForTarget("user-1", "s1")).toHaveLength(1)

    failDeletes = false
    const res = (await handleCouncils(
      new Request("http://control/api/councils/auth-review?force=1", {
        method: "DELETE",
      }),
      new URL("http://control/api/councils/auth-review?force=1"),
      real,
      user,
      makeHub() as never,
    )) as Response
    expect(await res.json()).toMatchObject({
      deleted: ["s1", "s2"],
      closed: true,
    })
    expect(real.postJobsForTarget("user-1", "s1")).toEqual([])
    expect(real.postJobsForTarget("user-1", "s2")).toEqual([])
    // The user's other jobs are untouched.
    expect(real.cronJobs("user-1").map((job) => job.id)).toEqual(["keep"])
  })

  test("keeps the council tracked when a member delete fails", async () => {
    installFetch()
    failDeletes = true
    const store = makeDb()
    const hub = makeHub()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    const res = (await handleCouncils(
      new Request("http://control/api/councils/auth-review", {
        method: "DELETE",
      }),
      new URL("http://control/api/councils/auth-review"),
      store.db,
      user,
      hub as never,
    )) as Response
    const body = (await res.json()) as {
      deleted: string[]
      skipped: { sessionId: string; reason: string }[]
    }
    expect(body.deleted).toEqual([])
    expect(body.skipped).toEqual([{ sessionId: "s1", reason: "delete failed" }])
    expect(store.councils).toHaveLength(1)
    expect(store.members).toHaveLength(1)
    expect(store.cleanup).toEqual([])
  })

  test("unknown close is idempotent and a sleeping desktop refuses nonempty cleanup", async () => {
    installFetch()
    const store = makeDb()
    expect(
      (
        (await request(
          "DELETE",
          "/api/councils/nope",
          undefined,
          store.db,
        )) as Response
      ).status,
    ).toBe(200)
    phase = "sleeping"
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    const res = (await request(
      "DELETE",
      "/api/councils/auth-review",
      undefined,
      store.db,
    )) as Response
    expect(res.status).toBe(409)
    expect(calls).toHaveLength(0)
  })

  test("a raced phase probe does not block verified idle cleanup (#160)", async () => {
    installFetch()
    phase = "sleeping"
    death = { running: true, oomKilled: false, exitCode: null }
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "race")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    const response = (await request(
      "DELETE",
      "/api/councils/race",
      undefined,
      store.db,
    )) as Response
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      deleted: ["s1"],
      closed: true,
    })
  })

  test("a lost deletion receipt reconciles an already-absent upstream member", async () => {
    installFetch()
    const original = globalThis.fetch
    globalThis.fetch = (async (url, init) =>
      init?.method === "DELETE"
        ? new Response("not found", { status: 404 })
        : original(url, init)) as typeof fetch
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "gone")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    expect(
      await (
        (await request(
          "DELETE",
          "/api/councils/gone",
          undefined,
          store.db,
        )) as Response
      ).json(),
    ).toMatchObject({ deleted: ["s1"], closed: true })
    expect(
      await (
        (await request(
          "DELETE",
          "/api/councils/gone",
          undefined,
          store.db,
        )) as Response
      ).json(),
    ).toMatchObject({ alreadyGone: true, closed: true })
  })

  test("close checks member state server-side and requires explicit force for active members", async () => {
    installFetch()
    const original = globalThis.fetch
    globalThis.fetch = (async (url, init) =>
      String(url).endsWith("/session/status")
        ? Response.json({ s1: { type: "busy" } })
        : original(url, init)) as typeof fetch
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "active")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    expect(
      (
        (await request(
          "DELETE",
          "/api/councils/active",
          undefined,
          store.db,
        )) as Response
      ).status,
    ).toBe(409)
    expect(calls.some((call) => call.init?.method === "DELETE")).toBe(false)
    expect(
      (
        (await request(
          "DELETE",
          "/api/councils/active?force=1",
          undefined,
          store.db,
        )) as Response
      ).status,
    ).toBe(200)
  })

  test("members added while closing stay tracked for a later pass", async () => {
    installFetch()
    const original = globalThis.fetch
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "growing")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    globalThis.fetch = (async (url, init) => {
      if (init?.method === "DELETE")
        store.members.push({
          councilId: council.id,
          userId: "user-1",
          sessionId: "s3",
          role: "",
          createdAt: 2,
        })
      return original(url, init)
    }) as typeof fetch
    const response = (await request(
      "DELETE",
      "/api/councils/growing",
      undefined,
      store.db,
    )) as Response
    expect(await response.json()).toMatchObject({
      closed: false,
      deleted: ["s1"],
      skipped: [{ sessionId: "s3" }],
    })
    expect(store.councils).toHaveLength(1)
    expect(store.members.map((row) => row.sessionId)).toEqual(["s3"])
  })
})

describe("GET /api/councils/:name/status", () => {
  function installStatusFetch(options?: {
    status?: Record<string, { type: string }>
    messages?: Record<string, unknown>
  }) {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith("/session/status"))
        return Response.json(options?.status ?? {})
      if (url.endsWith("/session") && (!init?.method || init.method === "GET"))
        return Response.json(sessionList)
      const message = url.match(/\/session\/([^/]+)\/message(?:\?limit=\d+)?$/)
      if (message) {
        const rows = options?.messages?.[message[1] ?? ""]
        return rows
          ? Response.json(rows)
          : new Response("nope", { status: 404 })
      }
      return Response.json({})
    }) as unknown as typeof fetch
  }

  function statusRequest(name: string, useDb: Db) {
    return handleCouncils(
      new Request(`http://control/api/councils/${name}/status`),
      new URL(`http://control/api/councils/${name}/status`),
      useDb,
      user,
      makeHub() as never,
    ) as Promise<Response>
  }

  test("pairs member state with the last assistant reply", async () => {
    installStatusFetch({
      status: { s1: { type: "busy" }, s2: { type: "idle" } },
      messages: {
        s1: [
          {
            info: { role: "assistant" },
            parts: [{ type: "text", text: "half done" }],
          },
        ],
        s2: [
          {
            info: { role: "assistant" },
            parts: [{ type: "text", text: "finished the review" }],
          },
        ],
      },
    })
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s1",
        role: "Researcher",
        createdAt: 1,
      },
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s2",
        role: "Reviewer",
        createdAt: 2,
      },
    )
    const res = await statusRequest("auth-review", store.db)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      name: "auth-review",
      statusVerified: true,
      members: [
        {
          sessionId: "s1",
          role: "Researcher",
          title: "Research",
          status: "busy",
          statusSource: "live",
          lastReply: "half done",
          endState: "unknown",
          endDetail: "",
          stalled: false,
          providerLimit: false,
          resetAt: null,
          persona: "",
          model: "",
          effort: "",
          stepCap: 512,
        },
        {
          sessionId: "s2",
          role: "Reviewer",
          title: "Reviewer",
          status: "idle",
          statusSource: "live",
          lastReply: "finished the review",
          endState: "unknown",
          endDetail: "",
          stalled: false,
          providerLimit: false,
          resetAt: null,
          persona: "",
          model: "",
          effort: "",
          stepCap: 512,
        },
      ],
    })
  })

  test("a usage-limit stall names its kind, the reset time, and providerLimit (#285)", async () => {
    installStatusFetch({
      status: { s1: { type: "idle" }, s2: { type: "idle" } },
      messages: {
        s1: [
          {
            info: {
              role: "assistant",
              error: {
                name: "APIError",
                data: {
                  message:
                    "Usage limit reached for 5 hour. Your limit will reset at 2026-12-08 07:20:34",
                },
              },
              time: { created: 1, completed: 2 },
            },
            parts: [],
          },
        ],
        s2: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
      },
    })
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    for (const [sessionId, role] of [
      ["s1", "Researcher"],
      ["s2", "Reviewer"],
    ] as const)
      store.members.push({
        councilId: council.id,
        userId: "user-1",
        sessionId,
        role,
        createdAt: 1,
      })
    const res = await statusRequest("auth-review", store.db)
    const body = (await res.json()) as {
      members: Record<string, unknown>[]
    }
    expect(body.members[0]).toMatchObject({
      sessionId: "s1",
      status: "idle",
      stalled: true,
      endState: "error",
      providerLimit: true,
      resetAt: "2026-12-08T07:20:34.000Z",
      stopSource: "provider",
      stopKind: "usage_limit",
    })
    expect(String(body.members[0]?.stopDetail)).toContain(
      "reset at 2026-12-08 07:20:34",
    )
    // A member that finished cleanly carries the fields empty.
    expect(body.members[1]).toMatchObject({
      sessionId: "s2",
      providerLimit: false,
      resetAt: null,
    })
    expect(body.members[1]?.stopKind).toBeUndefined()
    expect(body.members[1]?.stopSource).toBeUndefined()
  })

  test("an idle member whose turn was cut reads as stalled, not done", async () => {
    installStatusFetch({
      status: { s1: { type: "idle" }, s2: { type: "idle" } },
      messages: {
        s1: [
          {
            info: { role: "assistant", finish: "length" },
            parts: [{ type: "text", text: "analyzing the next sec" }],
          },
        ],
        s2: [
          {
            info: { role: "assistant", finish: "stop" },
            parts: [{ type: "text", text: "delivered report.md" }],
          },
        ],
      },
    })
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s1",
        role: "Researcher",
        createdAt: 1,
      },
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s2",
        role: "Reviewer",
        createdAt: 2,
      },
    )
    const res = await statusRequest("auth-review", store.db)
    const body = (await res.json()) as {
      members: {
        sessionId: string
        endState: string
        endDetail: string
        stalled: boolean
      }[]
    }
    expect(body.members[0]).toMatchObject({
      sessionId: "s1",
      endState: "cut",
      stalled: true,
    })
    expect(body.members[0]?.endDetail).toContain("length")
    expect(body.members[1]).toMatchObject({
      sessionId: "s2",
      endState: "done",
      stalled: false,
    })
  })

  test("unknown council 404s and a down desktop degrades to unknown", async () => {
    installStatusFetch()
    const store = makeDb()
    expect((await statusRequest("nope", store.db)).status).toBe(404)
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    phase = "sleeping"
    const res = await statusRequest("auth-review", store.db)
    expect(await res.json()).toEqual({
      name: "auth-review",
      statusVerified: false,
      statusError: "desktop is sleeping",
      members: [
        {
          sessionId: "s1",
          role: "",
          title: "",
          status: "unknown",
          statusSource: "none",
          lastReply: "",
          endState: "unknown",
          endDetail: "",
          stalled: false,
          providerLimit: false,
          resetAt: null,
          persona: "",
          model: "",
          effort: "",
          stepCap: 512,
        },
      ],
    })
  })

  test("a dead desktop reports desktop_down members with OOM info", async () => {
    installStatusFetch()
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    phase = "sleeping"
    death = { running: false, oomKilled: true, exitCode: 137 }
    const res = await statusRequest("auth-review", store.db)
    expect(await res.json()).toEqual({
      name: "auth-review",
      statusVerified: true,
      desktop: { running: false, oomKilled: true, exitCode: 137 },
      members: [
        {
          sessionId: "s1",
          role: "",
          title: "",
          status: "desktop_down",
          statusSource: "live",
          lastReply: "",
          endState: "unknown",
          endDetail: "",
          stalled: false,
          providerLimit: false,
          resetAt: null,
          persona: "",
          model: "",
          effort: "",
          stepCap: 512,
        },
      ],
    })
  })

  // A turn as opencode 1.19.6 records it: one assistant message per step,
  // each parented to the user prompt (shape captured from a live server).
  function turn(agent: string, steps: number) {
    const user = "msg_user"
    const started = Date.now() - 60_000
    return [
      {
        info: {
          id: user,
          role: "user",
          time: { created: started },
          summary: { diffs: [] },
          agent,
        },
        parts: [{ type: "text", text: "go" }],
      },
      ...Array.from({ length: steps }, (_, index) => {
        const last = index === steps - 1
        const reason = last ? "stop" : "tool-calls"
        return {
          info: {
            id: `msg_a${index}`,
            role: "assistant",
            parentID: user,
            mode: agent,
            agent,
            time: {
              created: started + 100 + index,
              completed: started + 101 + index,
            },
            finish: reason,
          },
          parts: [{ type: "step-start" }, { type: "step-finish", reason }],
        }
      }),
    ]
  }

  function councilOf(...sessionIds: string[]) {
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      ...sessionIds.map((sessionId, index) => ({
        councilId: council.id,
        userId: "user-1",
        sessionId,
        role: "",
        createdAt: index + 1,
      })),
    )
    return store
  }

  test("each member carries the step cap it runs under (#168)", async () => {
    installStatusFetch({
      status: { s1: { type: "idle" }, s2: { type: "idle" } },
      messages: {
        s1: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
        s2: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
      },
    })
    const store = councilOf("s1", "s2")
    const db = Object.assign(store.db, {
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw", agentStepCap: 1024 } : null,
      threadModels: () => [
        {
          userId: "user-1",
          sessionId: "s1",
          providerId: null,
          modelId: null,
          effort: null,
          agent: "build-unlimited",
        },
      ],
    }) as Db
    const body = (await (await statusRequest("auth-review", db)).json()) as {
      members: { sessionId: string; stepCap: number | "unlimited" }[]
    }
    // bound to the no-cap agent, and the user's own cap (not always 512)
    expect(
      body.members.map((member) => [member.sessionId, member.stepCap]),
    ).toEqual([
      ["s1", "unlimited"],
      ["s2", 1024],
    ])
  })

  test("a member cut at the step cap is named, with the jobs it still owns (#168)", async () => {
    installStatusFetch({
      status: {},
      messages: { s1: turn("build", 3), s2: turn("build", 1) },
    })
    const store = councilOf("s1", "s2")
    Object.assign(store.db, {
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw", agentStepCap: 3 } : null,
    })
    processList = JSON.stringify([
      { id: "p-0a000000", name: "integration-tests", session: "s1", pid: 4242 },
      {
        id: "p-0b000000",
        name: "someone-elses",
        session: "elsewhere",
        pid: 4243,
      },
    ])
    const body = (await (
      await statusRequest("auth-review", store.db)
    ).json()) as {
      members: Record<string, unknown>[]
    }
    // The cut reads as a clean finish (stalled stays false) and is reported
    // beside the verdict, with the owned jobs filtered to that member.
    expect(body.members[0]).toMatchObject({
      sessionId: "s1",
      status: "idle",
      stalled: false,
      endState: "done",
      stepCap: 3,
      stepCapReached: true,
      steps: 3,
      processes: [
        { id: "p-0a000000", name: "integration-tests", state: "running" },
      ],
    })
    expect(body.members[1]).toMatchObject({ sessionId: "s2", status: "idle" })
    expect(body.members[1]).not.toHaveProperty("stepCapReached")
    expect(body.members[1]).not.toHaveProperty("processes")
    // one desktop read served the whole council
    expect(
      execArgs.filter((args) => args[0] === "/usr/local/bin/ob-process"),
    ).toHaveLength(1)
  })

  test("jobs started without --session are counted on the cut member only (#168)", async () => {
    installStatusFetch({
      status: {},
      messages: { s1: turn("build", 3), s2: turn("build", 1) },
    })
    const store = councilOf("s1", "s2")
    Object.assign(store.db, {
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw", agentStepCap: 3 } : null,
    })
    processList = JSON.stringify([
      { id: "p-0c000000", name: "orphan-a", session: "unknown", pid: 7 },
      { id: "p-0d000000", name: "orphan-b", session: "unknown", pid: 8 },
    ])
    const body = (await (
      await statusRequest("auth-review", store.db)
    ).json()) as {
      members: Record<string, unknown>[]
    }
    expect(body.members[0]).toMatchObject({
      stepCapReached: true,
      processes: [],
    })
    expect(body.members[0].unattributedProcesses).toBe(2)
    // an ordinary member gets neither the list nor the count
    expect(body.members[1]).not.toHaveProperty("processes")
    expect(body.members[1]).not.toHaveProperty("unattributedProcesses")
  })

  test("owned jobs are left off when the desktop cannot answer", async () => {
    installStatusFetch({
      status: {},
      messages: {
        s1: [
          {
            info: {
              role: "assistant",
              error: { name: "APIError", data: { message: "boom" } },
              time: {
                created: Date.now() - 5_000,
                completed: Date.now() - 4_000,
              },
            },
            parts: [],
          },
        ],
      },
    })
    const store = councilOf("s1")
    const body = (await (
      await statusRequest("auth-review", store.db)
    ).json()) as {
      members: Record<string, unknown>[]
    }
    expect(body.members[0]).toMatchObject({
      sessionId: "s1",
      status: "idle",
      stalled: true,
      endState: "error",
    })
    // absent is "unknown", never "none running"
    expect(body.members[0]).not.toHaveProperty("processes")
    expect(body.members[0]).not.toHaveProperty("stepCapReached")
  })

  test("a flaky session/status fetch is retried once (#139)", async () => {
    let statusCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/session/status")) {
        statusCalls++
        if (statusCalls === 1) throw new Error("transient")
        return Response.json({ s1: { type: "idle" } })
      }
      if (url.endsWith("/session")) return Response.json(sessionList)
      if (url.includes("/message"))
        return Response.json([
          {
            info: { role: "assistant", finish: "stop" },
            parts: [{ type: "text", text: "done" }],
          },
        ])
      return Response.json({})
    }) as unknown as typeof fetch
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    const res = await statusRequest("auth-review", store.db)
    const body = (await res.json()) as {
      statusVerified: boolean
      members: { status: string; lastReply: string }[]
    }
    expect(statusCalls).toBe(2)
    expect(body.statusVerified).toBe(true)
    expect(body.members[0]).toMatchObject({ status: "idle", lastReply: "done" })
  })

  test("a failing session/status is unverified, never idle or busy (#139)", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/session/status"))
        return new Response("boom", { status: 500 })
      if (url.endsWith("/session")) return Response.json(sessionList)
      if (url.includes("/message"))
        // A prompt with no finished reply: nothing proves the turn ended
        // or that it is still running — the verdict stays unknown.
        return Response.json([
          {
            info: { role: "user", time: { created: Date.now() } },
            parts: [{ type: "text", text: "go" }],
          },
        ])
      return Response.json({})
    }) as unknown as typeof fetch
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "",
      createdAt: 1,
    })
    const res = await statusRequest("auth-review", store.db)
    const body = (await res.json()) as {
      statusVerified: boolean
      statusError?: string
      members: {
        status: string
        statusSource: string
        lastReply: string
        endState: string
      }[]
    }
    expect(body.statusVerified).toBe(false)
    expect(body.statusError).toContain("session/status")
    expect(body.members[0]).toMatchObject({
      status: "unknown",
      statusSource: "none",
    })
  })

  test("a failing session/status still proves finished members idle from messages (#153)", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/session/status"))
        return new Response("boom", { status: 500 })
      if (url.endsWith("/session")) return Response.json(sessionList)
      if (url.includes("/s1/message"))
        return Response.json([
          {
            info: { role: "assistant", finish: "stop" },
            parts: [{ type: "text", text: "done" }],
          },
        ])
      if (url.includes("/s2/message"))
        return Response.json([
          {
            info: { role: "user", time: { created: Date.now() } },
            parts: [{ type: "text", text: "go" }],
          },
        ])
      return Response.json({})
    }) as unknown as typeof fetch
    const store = makeDb()
    const council = findOrCreateCouncil(store.db, "user-1", "auth-review")
    store.members.push(
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s1",
        role: "",
        createdAt: 1,
      },
      {
        councilId: council.id,
        userId: "user-1",
        sessionId: "s2",
        role: "",
        createdAt: 2,
      },
    )
    const res = await statusRequest("auth-review", store.db)
    const body = (await res.json()) as {
      statusVerified: boolean
      statusError?: string
      members: {
        sessionId: string
        status: string
        statusSource: string
        lastReply: string
        endState: string
      }[]
    }
    // The endpoint failure is named, never hidden behind the derivation.
    expect(body.statusVerified).toBe(false)
    expect(body.statusError).toContain("session/status")
    const byId = new Map(body.members.map((m) => [m.sessionId, m]))
    // Finished turn in the message list is stable terminal proof (#153):
    // no flap back to unknown, and council close is not blocked by it.
    expect(byId.get("s1")).toMatchObject({
      status: "idle",
      statusSource: "messages",
      lastReply: "done",
      endState: "done",
    })
    expect(byId.get("s2")).toMatchObject({
      status: "unknown",
      statusSource: "none",
    })
  })

  test("#385 refuses closing a plugin-review council with unrecorded evidence unless --force", async () => {
    installFetch()
    const store = makeDb()
    const settings = new Map<string, string>()
    const db = Object.assign(store.db, {
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: string) => settings.set(k, v),
    }) as Db
    const council = {
      id: "plugin-review:abc12345",
      userId: "user-1",
      name: "review-demo-abc12345",
      createdAt: 1,
    }
    store.councils.push(council)
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "Security",
      createdAt: 1,
    })
    settings.set(
      "plugin_reviews:user-1",
      JSON.stringify([
        {
          path: "/home/agent/plugins-create/demo",
          revision: "r1",
          councilId: council.id,
          name: council.name,
          members: [{ role: "Security", sessionId: "s1" }],
        },
      ]),
    )
    const status = await request(
      "GET",
      `/api/councils/${council.name}/status`,
      undefined,
      db,
    )
    expect(await status?.json()).toMatchObject({
      councilId: council.id,
      pluginReview: true,
      resume: "ob-plugin council resume /home/agent/plugins-create/demo",
    })
    const blocked = await request(
      "DELETE",
      `/api/councils/${council.name}`,
      undefined,
      db,
    )
    expect(blocked).not.toBeNull()
    expect(blocked!.status).toBe(409)
    expect((await blocked!.json()) as { code: string }).toMatchObject({
      code: "review_evidence_unrecorded",
    })
    // Explicit --force overrides the guard.
    const forced = await request(
      "DELETE",
      `/api/councils/${council.name}?force=1`,
      undefined,
      db,
    )
    expect(forced).not.toBeNull()
    expect(forced!.status).toBe(200)
    expect((await forced!.json()) as { closed: boolean }).toMatchObject({
      closed: true,
    })
  })

  test("#659 normal close succeeds on new review_* failure codes and review_rate_limited sets providerLimit", async () => {
    const rateLimitError = JSON.stringify({
      message: reviewReplayErrors.review_rate_limited,
      type: "cli_bridge_error",
    })
    installStatusFetch({
      status: {},
      messages: {
        s1: [
          {
            info: {
              role: "assistant",
              error: {
                name: "UnknownError",
                data: { message: rateLimitError },
              },
            },
            parts: [],
          },
        ],
      },
    })
    const store = makeDb()
    const settings = new Map<string, string>()
    const db = Object.assign(store.db, {
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: string) => settings.set(k, v),
    }) as Db
    const council = {
      id: "plugin-review:def67890",
      userId: "user-1",
      name: "review-demo-def67890",
      createdAt: 1,
    }
    store.councils.push(council)
    store.members.push({
      councilId: council.id,
      userId: "user-1",
      sessionId: "s1",
      role: "Security",
      createdAt: 1,
    })
    settings.set(
      "plugin_reviews:user-1",
      JSON.stringify([
        {
          path: "/home/agent/plugins-create/demo",
          revision: "r1",
          councilId: council.id,
          name: council.name,
          members: [{ role: "Security", sessionId: "s1" }],
          lastAttempt: {
            at: 10,
            revision: "r1",
            diagnostics: [
              {
                role: "Security",
                sessionId: "s1",
                status: "invalid_report",
                reason: "review_rate_limited",
                detail: reviewReplayErrors.review_rate_limited,
              },
            ],
          },
        },
      ]),
    )
    const status = await request(
      "GET",
      `/api/councils/${council.name}/status`,
      undefined,
      db,
    )
    expect(status?.status).toBe(200)
    const statusBody = (await status?.json()) as {
      members: { sessionId: string; providerLimit: boolean }[]
    }
    expect(statusBody.members[0]?.providerLimit).toBe(true)

    // Normal close (no ?force=1) succeeds because review_rate_limited is a recorded terminal review failure.
    const closed = await request(
      "DELETE",
      `/api/councils/${council.name}`,
      undefined,
      db,
    )
    expect(closed?.status).toBe(200)
    expect((await closed?.json()) as { closed: boolean }).toMatchObject({
      closed: true,
    })
  })
})
