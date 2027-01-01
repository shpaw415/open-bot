import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { type Db, openDatabase, type User } from "@open-bot/db"

// The screen route's hold probe must answer promptly even when the desktop
// never runs the exec (#279); a short budget keeps that test fast. Set
// before the modules load — the default is read at module scope.
process.env.OPEN_BOT_SCREEN_HOLD_BUDGET_MS ??= "50"

let phase = "running"
let failEndpoint = false
let hangHoldProbe = false
// What `ob-process list --json` answers; null = the desktop cannot be asked.
let processList: string | null = null
let execArgs: string[][] = []
// The timeout each exec was given (undefined = none): the owned-jobs
// lookup must bound the exec client itself, not only its own wait.
let execTimeouts: (number | undefined)[] = []
// A scenario may leave the ob-process list unanswered (#279-style hang).
let hangProcessList = false
let death: {
  running: boolean
  oomKilled: boolean
  exitCode: number | null
} | null = null

const dockerExports = await import("./docker")
mock.module("./docker", () => ({
  ...dockerExports,
  containerIp: async () => "127.0.0.1",
  desktopDeathInfo: async () => death,
  desktopExec: () => {
    throw new Error("not mocked")
  },
  desktopPhase: async () => phase,
  endpoint: async () => {
    if (failEndpoint) throw new Error("no container")
    return "http://opencode:4096"
  },
  isRunning: () => false,
  opencodeExec: (_user: string, args: string[], timeout?: number) => {
    execArgs.push(args)
    execTimeouts.push(timeout)
    // A desktop mid-relaunch can leave the hold probe unanswered
    // (#279): the hold probe must not block the screen route on it.
    if (args[3] === "hold") {
      if (hangHoldProbe) return new Promise(() => {})
      return Promise.resolve({ code: 0, stdout: "free", stderr: "" })
    }
    // The owned-jobs lookup of a stalled member (#168) reads this list.
    if (hangProcessList && args[0] === "/usr/local/bin/ob-process")
      return new Promise(() => {})
    if (processList !== null && args[0] === "/usr/local/bin/ob-process")
      return Promise.resolve({ code: 0, stdout: processList, stderr: "" })
    throw new Error("not mocked")
  },
  opencodeScript: () => {
    throw new Error("not mocked")
  },
  restartOpencode: async () => {
    throw new Error("not mocked")
  },
  startDesktop: async () => {
    throw new Error("not mocked")
  },
}))

const {
  WORKER_TITLE_PREFIX,
  handleOpencodeRead,
  handleThreadRelay,
  handleThreadRelayGrants,
  handleThreads,
  hiddenThreadTitle,
  isOpencodeReadRequest,
  isThreadRelayGrantRequest,
  isThreadRelayRequest,
  isThreadRequest,
  mergeThreadModelUpdate,
  parseThreadModelUpdate,
  sanitizeThreadTitle,
  threadTitleError,
} = await import("./threads")
const { clearModelVariants } = await import("./effort")
const { isInternalPrompt } = await import("./internal-prompt")

const agent = { id: "user-1", disabled: false } as unknown as User
const db = {
  getSetting: () => null,
  userById: () => null,
  desktop: (id: string) =>
    id === "user-1" ? { opencodePassword: "pw" } : null,
  personas: () => [],
  installedPlugins: () => [],
  setThreadPersona: () => {},
  builtinPersonaScopes: () => [],
} as unknown as Db

const effortDb = {
  ...db,
  desktop: (id: string) =>
    id === "user-1"
      ? {
          opencodePassword: "pw",
          selectedProvider: "prov",
          selectedModel: "reasoner",
          thinkingEffort: "high",
        }
      : null,
  personas: () => [],
  installedPlugins: () => [],
  setThreadPersona: () => {},
  builtinPersonaScopes: () => [],
} as unknown as Db

function personaDb(bound: string[][], scoped = false) {
  return {
    ...db,
    desktop: (id: string) =>
      id === "user-1" ? { opencodePassword: "pw" } : null,
    personas: (userId: string) =>
      userId === "user-1"
        ? [
            {
              id: "p1",
              name: "Software manager",
              instruction: "run the team",
              ...(scoped
                ? { skills: ["research"], skillsExtra: null }
                : { skills: null, skillsExtra: null }),
              mcp: null,
              mcpExtra: null,
            },
          ]
        : [],
    installedPlugins: () => [],
    setThreadPersona: (
      userId: string,
      sessionId: string,
      personaId: string,
    ) => {
      bound.push([userId, sessionId, personaId])
    },
    builtinPersonaScopes: () => [],
  } as unknown as Db
}

const originalFetch = globalThis.fetch
let calls: { url: string; init?: RequestInit }[] = []
let promptFails = false
let phaseStatuses: Record<string, string> = {}

function installFetch() {
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    options?: RequestInit,
  ) => {
    const url = String(input)
    const init = options
    calls.push({ url, init })
    if (url.endsWith("/provider"))
      return Response.json({
        connected: ["prov"],
        all: [
          {
            id: "prov",
            models: {
              reasoner: { name: "Reasoner", variants: { high: {}, low: {} } },
            },
          },
        ],
      })
    if (promptFails && url.endsWith("/prompt_async"))
      return new Response("nope", { status: 500 })
    if (
      url.endsWith("/session/status") &&
      (!init?.method || init.method === "GET")
    )
      return Response.json(
        Object.fromEntries(
          Object.entries(phaseStatuses).map(([id, type]) => [id, { type }]),
        ),
      )
    if (url.endsWith("/session") && (!init?.method || init.method === "GET"))
      return Response.json([
        { id: "s1", title: "worker:job" },
        { id: "s2", title: "Chat" },
        { id: "s3", title: "worker:helper", parentID: "p1" },
        { id: "s4", title: "cron-run:nightly" },
      ])
    return Response.json({ id: "ses_1" })
  }) as unknown as typeof fetch
}

afterEach(() => {
  globalThis.fetch = originalFetch
  phase = "running"
  failEndpoint = false
  promptFails = false
  death = null
  phaseStatuses = {}
  processList = null
  execArgs = []
  execTimeouts = []
  hangProcessList = false
  calls = []
})

function post(body: unknown, useDb: Db = db) {
  return handleThreads(
    new Request("http://control/api/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    new URL("http://control/api/threads"),
    useDb,
    agent,
  )
}

describe("isThreadRequest", () => {
  test("matches only the agent thread routes", () => {
    expect(isThreadRequest("/api/threads", "GET")).toBe(true)
    expect(isThreadRequest("/api/threads", "POST")).toBe(true)
    expect(isThreadRequest("/api/threads", "DELETE")).toBe(true)
    expect(isThreadRequest("/api/threads", "PATCH")).toBe(false)
    expect(isThreadRequest("/api/threads/s1/model", "GET")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/model", "POST")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/model", "PUT")).toBe(false)
    expect(isThreadRequest("/api/threads/s1", "DELETE")).toBe(false)
    expect(isThreadRequest("/api/cron", "GET")).toBe(false)
  })
})

describe("parseThreadModelUpdate + mergeThreadModelUpdate", () => {
  test("absent halves keep, null clears, values set", () => {
    expect(parseThreadModelUpdate({})).toEqual({ update: {} })
    expect(parseThreadModelUpdate({ model: null, effort: null })).toEqual({
      update: { model: null, effort: null },
    })
    expect(parseThreadModelUpdate({ model: " prov/fast " })).toEqual({
      update: { model: { providerID: "prov", modelID: "fast" } },
    })
    expect(parseThreadModelUpdate({ thinkingEffort: "low" })).toEqual({
      update: { effort: "low" },
    })
    expect(parseThreadModelUpdate({ model: "" })).toEqual({
      update: { model: null },
    })
  })

  test("the steps half: absent keeps, default clears, unlimited sets (#168)", () => {
    expect(parseThreadModelUpdate({})).toEqual({ update: {} })
    expect(parseThreadModelUpdate({ steps: "unlimited" })).toEqual({
      update: { steps: "unlimited" },
    })
    expect(parseThreadModelUpdate({ steps: " Unlimited " })).toEqual({
      update: { steps: "unlimited" },
    })
    for (const cleared of [null, "", "  ", "default", "DEFAULT"])
      expect(parseThreadModelUpdate({ steps: cleared })).toEqual({
        update: { steps: "default" },
      })
  })

  test("steps values other than unlimited and default are errors", () => {
    for (const bad of [10, "512", "none", true])
      expect(parseThreadModelUpdate({ steps: bad })).toHaveProperty(
        "error",
        'steps must be "unlimited" or "default"',
      )
  })

  test("malformed values are errors", () => {
    expect(parseThreadModelUpdate({ model: "nope" })).toHaveProperty("error")
    expect(parseThreadModelUpdate({ model: 42 })).toHaveProperty("error")
    expect(parseThreadModelUpdate({ effort: "two words" })).toHaveProperty(
      "error",
    )
  })

  test("merge applies only the halves the update names", () => {
    const stored = { providerId: "prov", modelId: "reasoner", effort: "high" }
    expect(mergeThreadModelUpdate(stored, {})).toEqual({
      providerID: "prov",
      modelID: "reasoner",
      effort: "high",
    })
    expect(
      mergeThreadModelUpdate(stored, {
        model: { providerID: "prov", modelID: "fast" },
      }),
    ).toEqual({ providerID: "prov", modelID: "fast", effort: "high" })
    expect(
      mergeThreadModelUpdate(stored, { model: null, effort: null }),
    ).toEqual({ providerID: null, modelID: null, effort: null })
    expect(mergeThreadModelUpdate(null, { effort: "low" })).toEqual({
      providerID: null,
      modelID: null,
      effort: "low",
    })
  })

  test("merge applies the steps half onto the agent binding (#168)", () => {
    const bound = {
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: "build-unlimited",
    }
    // absent keeps the stored binding, and leaves an unbound row unbound
    expect(mergeThreadModelUpdate(bound, { effort: "low" })).toEqual({
      providerID: "prov",
      modelID: "reasoner",
      effort: "low",
      agent: "build-unlimited",
    })
    expect(mergeThreadModelUpdate(null, {})).toEqual({
      providerID: null,
      modelID: null,
      effort: null,
    })
    // a value sets, default clears back to the capped agent
    expect(mergeThreadModelUpdate(null, { steps: "unlimited" })).toEqual({
      providerID: null,
      modelID: null,
      effort: null,
      agent: "build-unlimited",
    })
    expect(mergeThreadModelUpdate(bound, { steps: "default" })).toEqual({
      providerID: "prov",
      modelID: "reasoner",
      effort: "high",
      agent: "build",
    })
  })
})

describe("sanitizeThreadTitle", () => {
  test("trims, collapses whitespace, and strips control characters", () => {
    expect(sanitizeThreadTitle("  Nightly   sync\n")).toBe("Nightly sync")
    expect(sanitizeThreadTitle("a\u0000b\tc")).toBe("a b c")
  })

  test("caps the title at 80 characters", () => {
    expect(sanitizeThreadTitle("x".repeat(100))).toHaveLength(80)
  })

  test("missing titles become empty and non-strings are rejected", () => {
    expect(sanitizeThreadTitle(undefined)).toBe("")
    expect(sanitizeThreadTitle(null)).toBe("")
    expect(sanitizeThreadTitle(42)).toBeNull()
  })
})

describe("threadTitleError", () => {
  test("rejects the reserved hidden prefixes", () => {
    expect(threadTitleError("worker:stealth")).toMatch(/worker:/)
    expect(threadTitleError("cron-run:nightly")).toMatch(/cron-run:/)
    expect(threadTitleError("Nightly sync")).toBeNull()
  })
})

describe("hiddenThreadTitle", () => {
  test("prefixes the title and falls back to a timestamp", () => {
    expect(hiddenThreadTitle("Scrape prices")).toBe("worker:Scrape prices")
    expect(hiddenThreadTitle("")).toMatch(/^worker:\d{4}-/)
  })
})

describe("POST /api/threads", () => {
  test("creates a hidden standalone thread with the worker: prefix", async () => {
    installFetch()
    const res = await post({ title: "Scrape prices", standalone: true })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      id: string
      title: string
      display: boolean
      standalone?: boolean
    }
    expect(body).toEqual({
      id: "ses_1",
      title: "worker:Scrape prices",
      display: false,
      standalone: true,
    })
    const create = calls.find(
      (call) => call.url.endsWith("/session") && call.init?.method === "POST",
    )
    expect(create).toBeDefined()
    expect(JSON.parse(String(create?.init?.body))).toEqual({
      title: "worker:Scrape prices",
    })
    expect(calls.some((call) => call.url.endsWith("/prompt_async"))).toBeFalse()
  })

  test("warns when a same-titled worker is already running a turn", async () => {
    installFetch()
    phaseStatuses = { s1: "busy" }
    const res = await post({ title: "job", standalone: true })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { warning?: string }
    expect(body.warning).toMatch(
      /another worker with this title is already running \(s1\)/,
    )
  })

  test("warns a hidden start while other workers run on the shared filesystem", async () => {
    installFetch()
    phaseStatuses = { s1: "busy" }
    const res = await post({ title: "other job", standalone: true })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { warning?: string }
    expect(body.warning).toMatch(
      /1 other worker thread.*running on this shared filesystem/,
    )
    expect(body.warning).toContain("job")
  })

  test("a same-titled idle worker does not warn", async () => {
    installFetch()
    phaseStatuses = { s1: "idle" }
    const res = await post({ title: "job", standalone: true })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { warning?: string }
    expect(body.warning).toBeUndefined()
  })

  test("display threads keep the given title", async () => {
    installFetch()
    const res = await post({
      title: "Nightly sync",
      display: true,
      standalone: true,
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { title: string; display: boolean }
    expect(body.title).toBe("Nightly sync")
    expect(body.display).toBe(true)
  })

  // A db that records the stored pick, for the starts that bind an agent.
  function bindingDb() {
    const picks: Record<string, unknown>[] = []
    const useDb = {
      ...db,
      setThreadModel: (row: Record<string, unknown>) => {
        picks.push(row)
      },
    } as unknown as Db
    return { useDb, picks }
  }

  function sentPrompt() {
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    return prompt ? JSON.parse(String(prompt.init?.body)) : null
  }

  test("steps unlimited binds the no-step-cap agent on the session create", async () => {
    installFetch()
    const { useDb } = bindingDb()
    const res = await post(
      {
        title: "Deep build",
        steps: "unlimited",
        message: "go",
        standalone: true,
      },
      useDb,
    )
    expect(res.status).toBe(201)
    const create = calls.find(
      (call) => call.url.endsWith("/session") && call.init?.method === "POST",
    )
    expect(JSON.parse(String(create?.init?.body))).toEqual({
      title: "worker:Deep build",
      agent: "build-unlimited",
    })
  })

  test("steps unlimited is stored and rides the first prompt too (#168)", async () => {
    installFetch()
    const { useDb, picks } = bindingDb()
    const res = await post(
      {
        title: "Deep build",
        steps: "unlimited",
        message: "go",
        standalone: true,
      },
      useDb,
    )
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ steps: "unlimited" })
    // The binding lives in the control plane: the opencode session's own
    // agent is not what a prompt runs on.
    expect(picks).toEqual([
      {
        userId: "user-1",
        sessionId: "ses_1",
        providerId: null,
        modelId: null,
        effort: null,
        agent: "build-unlimited",
      },
    ])
    // Measured on opencode 1.19.6: a prompt without the field runs on the
    // default agent even when the session was created unlimited — so the
    // first prompt carries it, or the start was capped from turn one.
    expect(sentPrompt()).toMatchObject({
      parts: [{ type: "text", text: "go" }],
      agent: "build-unlimited",
    })
  })

  test("a start without --steps stores no binding and sends no agent", async () => {
    installFetch()
    const { useDb, picks } = bindingDb()
    const res = await post(
      { title: "Job", message: "go", standalone: true },
      useDb,
    )
    expect(res.status).toBe(201)
    expect(await res.json()).not.toHaveProperty("steps")
    expect(picks).toEqual([])
    expect(sentPrompt()).not.toHaveProperty("agent")
  })

  test("rejects step values other than unlimited", async () => {
    installFetch()
    expect((await post({ title: "Job", steps: 10 })).status).toBe(400)
    expect((await post({ title: "Job", steps: "default" })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test("posts the first message into the new thread with the screen line", async () => {
    installFetch()
    const res = await post({
      title: "Scrape prices",
      message: "Fetch prices now",
      standalone: true,
    })
    expect(res.status).toBe(201)
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    expect(prompt).toBeDefined()
    expect(prompt?.url).toBe("http://opencode:4096/session/ses_1/prompt_async")
    expect(JSON.parse(String(prompt?.init?.body))).toEqual({
      parts: [{ type: "text", text: "Fetch prices now" }],
      // the screen ensure fails on the mocked desktop; the fallback line
      // still names the session id so the agent is never screen-blind
      system: expect.stringContaining("screen id"),
    })
    const body = (await res.json()) as { warning?: string }
    expect(body.warning).toBeUndefined()
  })

  test("applies the saved thinking effort to the first message", async () => {
    installFetch()
    const res = await handleThreads(
      new Request("http://control/api/threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Deep dive",
          message: "Go deep",
          standalone: true,
        }),
      }),
      new URL("http://control/api/threads"),
      effortDb,
      agent,
    )
    expect(res.status).toBe(201)
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    expect(JSON.parse(String(prompt?.init?.body))).toEqual({
      parts: [{ type: "text", text: "Go deep" }],
      system: expect.stringContaining("screen id"),
      variant: "high",
    })
  })

  test("still returns the thread when the first message fails to post", async () => {
    installFetch()
    promptFails = true
    const res = await post({ title: "Job", message: "go", standalone: true })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { warning?: string }
    expect(body.warning).toMatch(/first message failed/)
  })

  test("rejects reserved titles and bad field types", async () => {
    installFetch()
    expect((await post({ title: "worker:x" })).status).toBe(400)
    expect((await post({ title: "cron-run:x" })).status).toBe(400)
    expect((await post({ title: 42 })).status).toBe(400)
    expect((await post({ display: "yes" })).status).toBe(400)
    expect((await post({ message: 42 })).status).toBe(400)
    expect((await post({ message: "x".repeat(8001) })).status).toBe(400)
    expect((await post({ persona: 42 })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test("binds a persona and injects its system line into the first message", async () => {
    installFetch()
    const bound: string[][] = []
    const res = await post(
      {
        title: "Add export",
        message: "Implement CSV export",
        persona: "software manager",
        standalone: true,
      },
      personaDb(bound),
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      persona?: { id: string; name: string; matched: string }
    }
    expect(body.persona).toEqual({
      id: "p1",
      name: "Software manager",
      matched: "exact",
    })
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    expect(JSON.parse(String(prompt?.init?.body))).toEqual({
      parts: [{ type: "text", text: "Implement CSV export" }],
      system: expect.stringMatching(
        /answer as Software manager[\s\S]*screen id/,
      ),
    })
    expect(bound).toEqual([["user-1", "ses_1", "p1"]])
  })

  test("a skill-scoped persona rides the session-create permission rules", async () => {
    installFetch()
    const bound: string[][] = []
    const res = await post(
      {
        title: "Research run",
        message: "Check prices",
        persona: "software manager",
        standalone: true,
      },
      personaDb(bound, true),
    )
    expect(res.status).toBe(201)
    const create = calls.find(
      (call) =>
        call.url.endsWith("/session") &&
        (call.init as RequestInit | undefined)?.method === "POST",
    )
    expect(create).toBeDefined()
    expect(JSON.parse(String(create?.init?.body))).toEqual({
      title: "worker:Research run",
      permission: [
        { permission: "skill", pattern: "*", action: "deny" },
        { permission: "skill", pattern: "research", action: "allow" },
      ],
    })
    const body = (await res.json()) as {
      persona?: { skills?: { allowed: number; blocked: boolean } }
    }
    expect(body.persona?.skills).toEqual({ allowed: 1, blocked: false })
  })

  test("an unrestricted persona sends no permission key", async () => {
    installFetch()
    const res = await post(
      { title: "Job", persona: "software manager", standalone: true },
      personaDb([]),
    )
    expect(res.status).toBe(201)
    const create = calls.find(
      (call) =>
        call.url.endsWith("/session") &&
        (call.init as RequestInit | undefined)?.method === "POST",
    )
    const body = JSON.parse(String(create?.init?.body)) as Record<
      string,
      unknown
    >
    expect(body.permission).toBeUndefined()
    const reported = (await res.json()) as {
      persona?: { skills?: unknown }
    }
    expect(reported.persona?.skills).toBeUndefined()
  })

  test("applyPersonaScope PATCHes the exact ruleset and skips null", async () => {
    installFetch()
    const { applyPersonaScope } = await import("./personas")
    const headers = { authorization: "Basic dGVzdA==" }
    await applyPersonaScope(
      db,
      "user-1",
      "http://opencode:4096",
      headers,
      "ses_9",
      {
        id: "p1",
        name: "Scoped",
        instruction: "x",
        builtin: false,
        skills: ["research"],
        skillsExtra: null,
        skillsNone: false,
        skillsEffective: ["research"],
        mcp: null,
        mcpExtra: null,
        mcpNone: false,
        mcpEffective: null,
      },
    )
    const patch = calls.find(
      (call) =>
        call.url.endsWith("/session/ses_9") &&
        (call.init as RequestInit | undefined)?.method === "PATCH" &&
        Array.isArray(JSON.parse(String(call.init?.body)).permission),
    )
    expect(patch).toBeDefined()
    expect(JSON.parse(String(patch?.init?.body))).toEqual({
      permission: [
        { permission: "skill", pattern: "*", action: "deny" },
        { permission: "skill", pattern: "research", action: "allow" },
      ],
    })
    const before = calls.length
    await applyPersonaScope(
      db,
      "user-1",
      "http://opencode:4096",
      headers,
      "ses_9",
      null,
    )
    expect(calls.length).toBe(before)

    // The Assistant's all-skills base must also clear a stale seed-only
    // ruleset persisted on an existing session: with no MCP rules to send
    // (the mocked config read fails), the re-apply PATCHes permission null
    // instead of leaving the old rules in place.
    await applyPersonaScope(
      db,
      "user-1",
      "http://opencode:4096",
      headers,
      "ses_9",
      {
        id: "assistant",
        name: "Assistant",
        instruction: "",
        builtin: true,
        skills: null,
        skillsExtra: null,
        skillsNone: false,
        skillsEffective: null,
        mcp: null,
        mcpExtra: null,
        mcpNone: false,
        mcpEffective: null,
      },
    )
    const clear = calls
      .slice(before)
      .find(
        (call) =>
          call.url.endsWith("/session/ses_9") &&
          (call.init as RequestInit | undefined)?.method === "PATCH",
      )
    expect(clear).toBeDefined()
    expect(JSON.parse(String(clear?.init?.body))).toEqual({
      permission: null,
    })
  })

  test("applyPersonaScope clears before setting when the current ruleset is unreadable (#122)", async () => {
    // GET /session/:id fails: the persisted set is unknown, and opencode
    // APPENDS a PATCHed array — setting without clearing would stack one
    // more copy of the ruleset on every prompt.
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      options?: RequestInit,
    ) => {
      const url = String(input)
      calls.push({ url, init: options })
      if (url.endsWith("/session/ses_9") && options?.method !== "PATCH")
        return new Response("boom", { status: 500 })
      return Response.json({ id: "ses_9" })
    }) as unknown as typeof fetch
    const { applyPersonaScope } = await import("./personas")
    await applyPersonaScope(
      db,
      "user-1",
      "http://opencode:4096",
      { authorization: "Basic dGVzdA==" },
      "ses_9",
      {
        id: "p1",
        name: "Scoped",
        instruction: "x",
        builtin: false,
        skills: ["research"],
        skillsExtra: null,
        skillsNone: false,
        skillsEffective: ["research"],
        mcp: null,
        mcpExtra: null,
        mcpNone: false,
        mcpEffective: null,
      },
    )
    const patches = calls
      .filter(
        (call) =>
          call.url.endsWith("/session/ses_9") &&
          (call.init as RequestInit | undefined)?.method === "PATCH",
      )
      .map((call) => JSON.parse(String(call.init?.body)))
    expect(patches).toEqual([
      { permission: null },
      {
        permission: [
          { permission: "skill", pattern: "*", action: "deny" },
          { permission: "skill", pattern: "research", action: "allow" },
        ],
      },
    ])
  })

  test("an explicitly bound assistant persona loads all skills, seed-scoped MCP", async () => {
    installFetch()
    const bound: string[][] = []
    const res = await post(
      {
        title: "Helper",
        message: "Help me",
        persona: "assistant",
        standalone: true,
      },
      personaDb(bound),
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      persona?: { id: string; skills?: unknown; mcp?: unknown }
    }
    expect(body.persona?.id).toBe("assistant")
    // every skill loads (no seed probe needed); MCP keeps the seed default
    expect(body.persona?.skills).toEqual({ all: true })
    expect(body.persona?.mcp).toEqual({ seedDefault: true, extra: 0 })
    expect(bound).toEqual([["user-1", "ses_1", "assistant"]])
    // no permission key: the scope probes fail on this mock, and the
    // degrade path must stay unrestricted rather than block the thread
    const create = calls.find(
      (call) =>
        call.url.endsWith("/session") &&
        (call.init as RequestInit | undefined)?.method === "POST",
    )
    expect(JSON.parse(String(create?.init?.body)).permission).toBeUndefined()
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    expect(String(JSON.parse(String(prompt?.init?.body)).system)).toContain(
      "All skills load in this thread",
    )
  })

  test("tolerates a typo in the persona name and reports the match", async () => {
    installFetch()
    const res = await post(
      { title: "Add export", persona: "softwre managr", standalone: true },
      personaDb([]),
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      persona?: { name: string; matched: string }
    }
    expect(body.persona?.name).toBe("Software manager")
    expect(body.persona?.matched).toBe("fuzzy")
  })

  test("an unknown persona fails fast with suggestions", async () => {
    installFetch()
    const res = await post({ title: "Job", persona: "zzzzzz" }, personaDb([]))
    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: string
      suggestions: string[]
    }
    expect(body.error).toMatch(/unknown persona/)
    expect(body.suggestions.length).toBeGreaterThan(0)
    expect(calls).toHaveLength(0)
  })

  test("a blank persona is ignored", async () => {
    installFetch()
    const res = await post(
      { title: "Job", persona: "   ", standalone: true },
      personaDb([]),
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as { persona?: unknown }
    expect(body.persona).toBeUndefined()
  })

  test("files a visible thread into a folder, creating it when new", async () => {
    installFetch()
    const dirLog: [string, string, string | null][] = []
    const dirs: {
      id: string
      userId: string
      name: string
      createdAt: number
    }[] = []
    const dirDb = {
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw" } : null,
      personas: () => [],
      installedPlugins: () => [],
      setThreadPersona: () => {},
      builtinPersonaScopes: () => [],
      threadDirs: (userId: string) =>
        dirs.filter((row) => row.userId === userId),
      threadDirByName: (userId: string, name: string) =>
        dirs.find(
          (row) =>
            row.userId === userId &&
            row.name.toLowerCase() === name.toLowerCase(),
        ) ?? null,
      createThreadDir: (row: { id: string; userId: string; name: string }) => {
        dirs.push({ ...row, createdAt: 1 })
        return row
      },
      setThreadDir: (
        userId: string,
        sessionId: string,
        dirId: string | null,
      ) => {
        dirLog.push([userId, sessionId, dirId])
      },
    } as unknown as Db
    const created = await post(
      { title: "Follow up", dir: "Billing", standalone: true },
      dirDb,
    )
    expect(created.status).toBe(201)
    const body = (await created.json()) as {
      display: boolean
      dir?: { name: string }
    }
    expect(body.display).toBe(true)
    expect(body.dir?.name).toBe("Billing")
    expect(dirLog).toEqual([["user-1", "ses_1", expect.any(String)]])
    // second run reuses the folder case-insensitively
    const again = await post(
      { title: "Again", dir: "billing", standalone: true },
      dirDb,
    )
    expect(again.status).toBe(201)
    const againBody = (await again.json()) as { dir?: { name: string } }
    expect(againBody.dir?.name).toBe("Billing")
    expect(dirs).toHaveLength(1)
  })

  test("rejects dir with an explicit hidden thread and bad dir types", async () => {
    installFetch()
    expect(
      (await post({ title: "Job", dir: "Billing", display: false })).status,
    ).toBe(400)
    expect((await post({ title: "Job", dir: 42 })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test("reports a sleeping desktop and never reaches opencode", async () => {
    installFetch()
    phase = "sleeping"
    const res = await post({ title: "Job", standalone: true })
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/not running/)
    expect(calls).toHaveLength(0)
  })

  test("reports an unreachable desktop", async () => {
    installFetch()
    failEndpoint = true
    const res = await post({ title: "Job", standalone: true })
    expect(res.status).toBe(502)
  })

  test("surfaces session create failures", async () => {
    globalThis.fetch = (async () =>
      new Response("boom", { status: 500 })) as unknown as typeof fetch
    const res = await post({ title: "Job", standalone: true })
    expect(res.status).toBe(502)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/session create failed/)
  })
})

describe("POST /api/threads council-first policy", () => {
  test("a loose agent start is refused before any session exists", async () => {
    installFetch()
    const res = await post({ title: "Scrape prices", message: "go" })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/must run in a council/)
    expect(body.error).toMatch(/--council/)
    expect(body.error).toMatch(/standalone/)
    expect(
      calls.some(
        (call) => call.url.endsWith("/session") && call.init?.method === "POST",
      ),
    ).toBeFalse()
  })

  test("visible and folder starts are refused without the bypass too", async () => {
    installFetch()
    expect((await post({ title: "Nightly sync", display: true })).status).toBe(
      400,
    )
    expect((await post({ title: "Follow up", dir: "Billing" })).status).toBe(
      400,
    )
  })

  test("standalone: false does not bypass, standalone: true does", async () => {
    installFetch()
    expect((await post({ title: "Job", standalone: false })).status).toBe(400)
    const res = await post({
      title: "Nightly sync",
      display: true,
      standalone: true,
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      display: boolean
      standalone?: boolean
    }
    expect(body.display).toBe(true)
    expect(body.standalone).toBe(true)
  })

  test("standalone cannot combine with council or sandbox", async () => {
    installFetch()
    const withCouncil = await post({
      title: "Job",
      council: "review",
      standalone: true,
    })
    expect(withCouncil.status).toBe(400)
    expect(((await withCouncil.json()) as { error: string }).error).toMatch(
      /standalone cannot be combined with council/,
    )
    const withSandbox = await post({
      title: "Job",
      sandbox: "locked",
      standalone: true,
    })
    expect(withSandbox.status).toBe(400)
    expect(((await withSandbox.json()) as { error: string }).error).toMatch(
      /standalone cannot be combined with sandbox/,
    )
  })

  test("a non-boolean standalone is a 400", async () => {
    installFetch()
    expect((await post({ title: "Job", standalone: "yes" })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe("POST /api/threads councils", () => {
  function councilDb() {
    const councils: {
      id: string
      userId: string
      name: string
      createdAt: number
    }[] = []
    const members: {
      councilId: string
      userId: string
      sessionId: string
      role: string
      createdAt?: number
      briefAt?: number | null
    }[] = []
    const picks: Record<string, unknown>[] = []
    const mock = {
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw" } : null,
      personas: () => [],
      installedPlugins: () => [],
      setThreadPersona: () => {},
      builtinPersonaScopes: () => [],
      setThreadModel: (row: Record<string, unknown>) => {
        picks.push(row)
      },
      councilByName: (userId: string, name: string) =>
        councils.find(
          (row) =>
            row.userId === userId &&
            row.name.toLowerCase() === name.toLowerCase(),
        ) ?? null,
      createCouncil: (row: { id: string; userId: string; name: string }) => {
        councils.push({ ...row, createdAt: 1 })
      },
      setCouncilMember: (row: {
        councilId: string
        userId: string
        sessionId: string
        role: string
      }) => {
        members.push(row)
      },
    } as unknown as Db
    return { mock, councils, members, picks }
  }

  test("a council member is hidden, bound, and reported", async () => {
    installFetch()
    const { mock, councils, members } = councilDb()
    const res = await post(
      { title: "Research", council: "Auth Review", role: "Researcher" },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      id: string
      display: boolean
      title: string
      council?: { name: string }
    }
    expect(body.display).toBe(false)
    expect(body.title).toBe("worker:Research")
    expect(body.council?.name).toBe("auth-review")
    expect(councils).toHaveLength(1)
    expect(members).toEqual([
      {
        briefAt: 0,
        councilId: councils[0]?.id,
        userId: "user-1",
        sessionId: body.id,
        role: "Researcher",
        createdAt: expect.any(Number),
      },
    ])
    // a second member joins the same council case-insensitively
    const again = await post({ title: "Review", council: "auth-review" }, mock)
    expect(again.status).toBe(201)
    const againBody = (await again.json()) as {
      council?: { name: string }
    }
    expect(againBody.council?.name).toBe("auth-review")
    expect(councils).toHaveLength(1)
    expect(members).toHaveLength(2)
  })

  test("refuses display and dir on council members", async () => {
    installFetch()
    const { mock } = councilDb()
    expect(
      (await post({ title: "Job", council: "review", display: true }, mock))
        .status,
    ).toBe(400)
    expect(
      (await post({ title: "Job", council: "review", dir: "Billing" }, mock))
        .status,
    ).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test("a name with no slug characters is refused", async () => {
    installFetch()
    const { mock } = councilDb()
    const res = await post({ title: "Job", council: "!!!" }, mock)
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/letters or digits/)
    expect(calls).toHaveLength(0)
  })

  test("steps unlimited works on a council member too", async () => {
    installFetch()
    const { mock, picks } = councilDb()
    const res = await post(
      {
        title: "Deep review",
        council: "long-review",
        role: "Reviewer",
        steps: "unlimited",
      },
      mock,
    )
    expect(res.status).toBe(201)
    const create = calls.find(
      (call) => call.url.endsWith("/session") && call.init?.method === "POST",
    )
    expect(JSON.parse(String(create?.init?.body))).toEqual({
      title: "worker:Deep review",
      agent: "build-unlimited",
    })
    // stored beside the membership, so status can report it and later
    // posts can re-apply it (#168)
    expect(picks).toEqual([
      {
        userId: "user-1",
        sessionId: "ses_1",
        providerId: null,
        modelId: null,
        effort: null,
        agent: "build-unlimited",
      },
    ])
  })
})

describe("POST /api/threads model and effort picks", () => {
  function pickDb() {
    const councils: { id: string; userId: string; name: string }[] = []
    const members: Record<string, unknown>[] = []
    const picks: Record<string, unknown>[] = []
    const bound: string[][] = []
    const mock = {
      ...db,
      desktop: (id: string) =>
        id === "user-1"
          ? {
              opencodePassword: "pw",
              selectedProvider: "prov",
              selectedModel: "reasoner",
              thinkingEffort: null,
            }
          : null,
      personas: () => [
        {
          id: "p1",
          name: "Software manager",
          instruction: "run the team",
          skills: null,
          skillsExtra: null,
          mcp: null,
          mcpExtra: null,
        },
      ],
      installedPlugins: () => [],
      builtinPersonaScopes: () => [],
      setThreadPersona: (
        userId: string,
        sessionId: string,
        personaId: string,
      ) => {
        bound.push([userId, sessionId, personaId])
      },
      setThreadModel: (row: Record<string, unknown>) => {
        picks.push(row)
      },
      councilByName: (userId: string, name: string) =>
        councils.find(
          (row) =>
            row.userId === userId &&
            row.name.toLowerCase() === name.toLowerCase(),
        ) ?? null,
      createCouncil: (row: { id: string; userId: string; name: string }) => {
        councils.push(row)
      },
      setCouncilMember: (row: Record<string, unknown>) => {
        members.push(row)
      },
      createDelegationWatch: () => {},
    } as unknown as Db
    return { mock, councils, members, picks, bound }
  }

  test("a council member carries its own persona, model, and effort", async () => {
    installFetch()
    const { mock, picks, bound } = pickDb()
    const res = await post(
      {
        title: "Token storage",
        council: "auth-review",
        role: "Reviewer",
        persona: "Software manager",
        model: "prov/reasoner",
        effort: "high",
        message: "Review token storage",
      },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      model?: string
      effort?: string
      persona?: { name: string }
    }
    expect(body.model).toBe("prov/reasoner")
    expect(body.effort).toBe("high")
    expect(body.persona?.name).toBe("Software manager")
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    expect(JSON.parse(String(prompt?.init?.body))).toEqual({
      parts: [{ type: "text", text: "Review token storage" }],
      system: expect.stringMatching(/answer as Software manager/),
      model: { providerID: "prov", modelID: "reasoner" },
      variant: "high",
    })
    expect(picks).toEqual([
      {
        userId: "user-1",
        sessionId: "ses_1",
        providerId: "prov",
        modelId: "reasoner",
        effort: "high",
      },
    ])
    expect(bound).toEqual([["user-1", "ses_1", "p1"]])
  })

  test("members of two councils from one caller keep separate picks", async () => {
    installFetch()
    const { mock, councils, picks } = pickDb()
    expect(
      (
        await post(
          {
            title: "OAuth paths",
            council: "auth-review",
            model: "prov/reasoner",
            effort: "low",
            message: "map paths",
          },
          mock,
        )
      ).status,
    ).toBe(201)
    expect(
      (
        await post(
          {
            title: "Hot paths",
            council: "perf-review",
            model: "prov/reasoner",
            effort: "high",
            message: "profile",
          },
          mock,
        )
      ).status,
    ).toBe(201)
    expect(councils.map((row) => row.name)).toEqual([
      "auth-review",
      "perf-review",
    ])
    expect(picks.map((row) => row.effort)).toEqual(["low", "high"])
  })

  test("an unknown model is refused before any session exists", async () => {
    installFetch()
    const { mock } = pickDb()
    const res = await post(
      { title: "Job", council: "auth-review", model: "prov/nope" },
      mock,
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/unknown model "prov\/nope"/)
    expect(
      calls.some(
        (call) => call.url.endsWith("/session") && call.init?.method === "POST",
      ),
    ).toBeFalse()
  })

  test("an effort the model does not offer is refused with its levels", async () => {
    installFetch()
    const { mock } = pickDb()
    const res = await post(
      {
        title: "Job",
        model: "prov/reasoner",
        effort: "xhigh",
        standalone: true,
      },
      mock,
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/levels: high, low/)
  })

  test("malformed model and effort values are 400s", async () => {
    installFetch()
    const { mock } = pickDb()
    expect((await post({ title: "Job", model: "nope" }, mock)).status).toBe(400)
    expect((await post({ title: "Job", model: 42 }, mock)).status).toBe(400)
    expect((await post({ title: "Job", effort: 42 }, mock)).status).toBe(400)
    expect(
      (await post({ title: "Job", effort: "two words" }, mock)).status,
    ).toBe(400)
    expect(
      calls.some(
        (call) => call.url.endsWith("/session") && call.init?.method === "POST",
      ),
    ).toBeFalse()
  })

  test("an effort-only pick stamps the variant and stores a null model", async () => {
    installFetch()
    const { mock, picks } = pickDb()
    const res = await post(
      { title: "Quick scan", effort: "low", message: "scan", standalone: true },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as { model?: string; effort?: string }
    expect(body.model).toBeUndefined()
    expect(body.effort).toBe("low")
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    const sent = JSON.parse(String(prompt?.init?.body)) as Record<
      string,
      unknown
    >
    expect(sent.model).toBeUndefined()
    expect(sent.variant).toBe("low")
    expect(picks).toEqual([
      {
        userId: "user-1",
        sessionId: "ses_1",
        providerId: null,
        modelId: null,
        effort: "low",
      },
    ])
  })
})

describe("POST /api/threads delegation watches", () => {
  function watchDb(
    withPersona = false,
    parentPick: {
      providerId: string | null
      modelId: string | null
      effort: string | null
    } | null = null,
  ) {
    const watches: Record<string, unknown>[] = []
    const picks: Record<string, unknown>[] = []
    const councils: { id: string; userId: string; name: string }[] = []
    const members: Record<string, unknown>[] = []
    const mock = {
      ...db,
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw" } : null,
      personas: () =>
        withPersona
          ? [
              {
                id: "p1",
                name: "Software manager",
                instruction: "run the team",
                skills: null,
                skillsExtra: null,
                mcp: null,
                mcpExtra: null,
              },
            ]
          : [],
      installedPlugins: () => [],
      setThreadPersona: () => {},
      builtinPersonaScopes: () => [],
      councilByName: (userId: string, name: string) =>
        councils.find(
          (row) =>
            row.userId === userId &&
            row.name.toLowerCase() === name.toLowerCase(),
        ) ?? null,
      createCouncil: (row: { id: string; userId: string; name: string }) => {
        councils.push(row)
      },
      setCouncilMember: (row: Record<string, unknown>) => {
        members.push(row)
      },
      councilMemberBySession: (userId: string, sessionId: string) =>
        members.find((m) => m.userId === userId && m.sessionId === sessionId),
      createDelegationWatch: (row: Record<string, unknown>) => {
        watches.push(row)
      },
      threadModel: (_userId: string, sessionId: string) =>
        sessionId === "chat1" ? parentPick : null,
      setThreadModel: (row: Record<string, unknown>) => {
        picks.push(row)
      },
    } as unknown as Db
    return { mock, watches, councils, picks }
  }

  function installDelegationFetch(options?: {
    status?: Record<string, { type: string }>
    sessions?: unknown[]
    rows?: Record<string, unknown>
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
        return Response.json(options?.sessions ?? [])
      const session = url.match(/\/session\/([^/]+)$/)
      if (session && (!init?.method || init.method === "GET")) {
        const row = options?.rows?.[session[1] ?? ""]
        return row ? Response.json(row) : new Response("nope", { status: 404 })
      }
      return Response.json({ id: "ses_1" })
    }) as unknown as typeof fetch
  }

  test("a council member without --model inherits the creator thread's pick", async () => {
    installDelegationFetch({
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, picks } = watchDb(false, {
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    const res = await post(
      {
        title: "Research",
        council: "review",
        from: "chat1",
        message: "Go research",
      },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      model?: string
      effort?: string
      modelInherited?: boolean
    }
    expect(body.model).toBe("prov/reasoner")
    expect(body.effort).toBe("high")
    expect(body.modelInherited).toBe(true)
    expect(picks).toEqual([
      {
        userId: "user-1",
        sessionId: "ses_1",
        providerId: "prov",
        modelId: "reasoner",
        effort: "high",
      },
    ])
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    const sent = JSON.parse(String(prompt?.init?.body)) as Record<
      string,
      unknown
    >
    expect(sent.model).toEqual({ providerID: "prov", modelID: "reasoner" })
  })

  test("an explicit --model wins over the creator thread's pick", async () => {
    installDelegationFetch({
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, picks } = watchDb(false, {
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    const res = await post(
      {
        title: "Research",
        council: "review",
        from: "chat1",
        model: "prov/reasoner",
        effort: "low",
        message: "Go research",
      },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      effort?: string
      modelInherited?: boolean
    }
    expect(body.effort).toBe("low")
    expect(body.modelInherited).toBeUndefined()
    expect(picks[0]).toMatchObject({ effort: "low" })
  })

  test("a valid --from arms a council wake and records the watch row", async () => {
    installDelegationFetch({
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, watches, councils } = watchDb()
    const res = await post(
      { title: "Research", council: "review", from: "chat1" },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      wake?: { armed: boolean; creator: string | null }
    }
    expect(body.wake).toEqual({ armed: true, creator: "chat1" })
    expect(watches).toHaveLength(1)
    expect(watches[0]).toMatchObject({
      kind: "council",
      creatorSessionId: "chat1",
      subjectSessionId: "ses_1",
      councilId: councils[0]?.id,
      wokenAt: null,
      pending: false,
    })
  })

  test("without --from the one busy top-level chat is inferred as the creator", async () => {
    installDelegationFetch({
      status: { chat1: { type: "busy" }, w1: { type: "busy" } },
      sessions: [
        { id: "chat1", title: "My chat" },
        { id: "w1", title: "worker:other" },
      ],
    })
    const { mock, watches } = watchDb()
    const res = await post({ title: "Research", council: "review" }, mock)
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      wake?: { armed: boolean; creator: string | null }
      warning?: string
    }
    expect(body.wake).toEqual({ armed: true, creator: "chat1" })
    // The busy worker:other session is live on the shared filesystem, so
    // the hidden start warns about it — that is the warning slot now.
    expect(body.warning).toMatch(/shared filesystem/)
    expect(watches[0]).toMatchObject({
      kind: "council",
      creatorSessionId: "chat1",
    })
  })

  test("an ambiguous desktop infers no creator and says the wake is unarmed", async () => {
    installDelegationFetch({
      status: { chat1: { type: "busy" }, chat2: { type: "busy" } },
      sessions: [
        { id: "chat1", title: "Chat one" },
        { id: "chat2", title: "Chat two" },
      ],
    })
    const { mock, watches } = watchDb()
    const res = await post({ title: "Research", council: "review" }, mock)
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      wake?: { armed: boolean; creator: string | null }
    }
    expect(body.wake).toEqual({ armed: false, creator: null })
    expect(watches).toHaveLength(0)
  })

  test("an invalid --from falls back to inference and warns", async () => {
    installDelegationFetch({
      rows: { w1: { id: "w1", title: "cron-run:job" } },
      status: {},
    })
    const { mock, watches } = watchDb()
    const res = await post(
      { title: "Research", council: "review", from: "w1" },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      wake?: { armed: boolean; creator: string | null }
      warning?: string
    }
    expect(body.wake).toEqual({ armed: false, creator: null })
    expect(body.warning).toMatch(/--from ignored/)
    expect(watches).toHaveLength(0)
  })

  test("a roster ID starts a scoped specialist and arms the coordinator's council wake", async () => {
    installDelegationFetch({
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, watches } = watchDb()
    const bound: string[][] = []
    const res = await post(
      {
        title: "Research export",
        council: "csv-export",
        persona: "p1",
        from: "chat1",
        message: "Research CSV export options",
      },
      { ...mock, ...personaDb(bound, true) },
    )
    expect(res.status).toBe(201)
    expect(bound).toEqual([["user-1", "ses_1", "p1"]])
    expect(watches).toMatchObject([
      { kind: "council", creatorSessionId: "chat1", subjectSessionId: "ses_1" },
    ])
    const prompt = calls.find((call) => call.url.endsWith("/prompt_async"))
    const { system } = JSON.parse(String(prompt?.init?.body))
    expect(system).toContain('open-bot-persona-scope skills="research"')
    expect(system).toContain("report the gap to your coordinator")
    expect(system).not.toContain("ob-thread start")
  })

  test("a persona teammate records a persona watch row", async () => {
    installDelegationFetch({
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, watches } = watchDb(true)
    const res = await post(
      {
        title: "Add export",
        persona: "software manager",
        from: "chat1",
        message: "Implement CSV export",
        standalone: true,
      },
      mock,
    )
    expect(res.status).toBe(201)
    expect(watches).toHaveLength(1)
    expect(watches[0]).toMatchObject({
      kind: "persona",
      creatorSessionId: "chat1",
      subjectSessionId: "ses_1",
      councilId: null,
    })
  })

  test("#671 a visible standalone persona can opt out of an inferred wake", async () => {
    installDelegationFetch({
      status: { chat1: { type: "busy" } },
      sessions: [{ id: "chat1", title: "My chat" }],
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, watches } = watchDb(true)
    const body = {
      standalone: true, display: true, persona: "software manager",
      callerSessionId: "chat1", message: "Do the work", noWake: true,
    }
    for (const patch of [
      { noWake: "false" }, { from: "chat1" }, { sandbox: "test" },
      { standalone: false, display: false, council: "team" },
    ])
      expect((await post({ ...body, ...patch }, mock)).status).toBe(400)
    const res = await post(body, mock)
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({
      display: true, standalone: true, wake: { armed: false, creator: null },
    })
    expect(calls.some((call) => call.url.endsWith("/prompt_async"))).toBe(true)
    expect(watches).toHaveLength(0)
    const ordinary = await post({ ...body, noWake: false }, mock)
    expect(await ordinary.json()).toMatchObject({ wake: { armed: true, creator: "chat1" } })
    expect(watches).toHaveLength(1)
  })

  test("an explicit --from arms and acknowledges the wake for an Assistant thread (#77)", async () => {
    installDelegationFetch({
      rows: { chat1: { id: "chat1", title: "My chat" } },
    })
    const { mock, watches } = watchDb()
    const res = await post(
      {
        title: "Helper",
        persona: "assistant",
        from: "chat1",
        message: "Help",
        standalone: true,
      },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      wake?: { armed: boolean; creator: string | null }
    }
    expect(body.wake).toEqual({ armed: true, creator: "chat1" })
    expect(watches).toHaveLength(1)
  })

  test("a council member's own worker session can anchor a nested wake (#3)", async () => {
    installDelegationFetch({
      rows: { w1: { id: "w1", title: "worker:member" } },
    })
    const { mock, watches } = watchDb()
    const res = await post(
      { title: "Review", council: "review", from: "w1" },
      mock,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      wake?: { armed: boolean; creator: string | null }
    }
    expect(body.wake?.armed).toBe(true)
    expect(body.wake?.creator).toBe("w1")
    expect(watches[0]).toMatchObject({ creatorSessionId: "w1" })
  })

  test("plain hidden standalone threads record nothing and report no wake", async () => {
    installDelegationFetch()
    const { mock, watches } = watchDb()
    const res = await post({ title: "Scrape prices", standalone: true }, mock)
    expect(res.status).toBe(201)
    const body = (await res.json()) as { wake?: unknown }
    expect(body.wake).toBeUndefined()
    expect(watches).toHaveLength(0)
  })

  test("a non-string from is refused", async () => {
    installDelegationFetch()
    const { mock } = watchDb()
    expect((await post({ title: "Job", from: 42 }, mock)).status).toBe(400)
    expect(
      (await post({ title: "Job", council: "c", callerSessionId: 7 }, mock))
        .status,
    ).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test("stale --from from a forked branch redirects to callerSessionId or active fork", async () => {
    installDelegationFetch({
      rows: {
        orig: { id: "orig", title: "Original" },
        fork: { id: "fork", title: "Original (fork #1)" },
      },
      status: { fork: { type: "busy" } },
    })
    const { mock, watches } = watchDb()
    const withForks = {
      ...mock,
      threadForks: () => [
        {
          userId: "u1",
          sessionId: "fork",
          sourceSessionId: "orig",
          messageId: "m1",
          createdAt: 100,
        },
      ],
    } as unknown as Db
    const res1 = await post(
      {
        title: "Work",
        council: "team-a",
        from: "orig",
        callerSessionId: "fork",
      },
      withForks,
    )
    expect(res1.status).toBe(201)
    const body1 = (await res1.json()) as {
      wake?: { armed: boolean; creator: string | null }
      warning?: string
    }
    expect(body1.wake).toEqual({ armed: true, creator: "fork" })
    expect(body1.warning).toContain("did not match the running session (fork)")
    expect(watches[0]).toMatchObject({ creatorSessionId: "fork" })

    const res2 = await post(
      { title: "Work 2", council: "team-b", from: "orig" },
      withForks,
    )
    expect(res2.status).toBe(201)
    const body2 = (await res2.json()) as {
      wake?: { armed: boolean; creator: string | null }
      warning?: string
    }
    expect(body2.wake).toEqual({ armed: true, creator: "fork" })
    expect(body2.warning).toContain("related forked thread fork")
    expect(watches[1]).toMatchObject({ creatorSessionId: "fork" })
  })
})

describe("GET /api/threads", () => {
  test("lists the hidden agent threads", async () => {
    installFetch()
    const res = await handleThreads(
      new Request("http://control/api/threads"),
      new URL("http://control/api/threads"),
      db,
      agent,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      threads: { id: string; title: string }[]
    }
    expect(body.threads).toEqual([{ id: "s1", title: "worker:job" }])
    expect(WORKER_TITLE_PREFIX).toBe("worker:")
  })

  test("reports a sleeping desktop", async () => {
    installFetch()
    phase = "sleeping"
    const res = await handleThreads(
      new Request("http://control/api/threads"),
      new URL("http://control/api/threads"),
      db,
      agent,
    )
    expect(res.status).toBe(409)
  })

  test("unknown methods 404", async () => {
    const res = await handleThreads(
      new Request("http://control/api/threads", { method: "PATCH" }),
      new URL("http://control/api/threads"),
      db,
      agent,
    )
    expect(res.status).toBe(404)
  })
})

describe("DELETE /api/threads", () => {
  function deleteRequest(body: unknown) {
    return handleThreads(
      new Request("http://control/api/threads", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      new URL("http://control/api/threads"),
      deleteDb,
      agent,
    )
  }

  let cleanupLog: string[]
  let deleteDb: Db
  let failDeletes = false

  function installDeleteFetch() {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      options?: RequestInit,
    ) => {
      const url = String(input)
      const init = options
      calls.push({ url, init })
      if (url.endsWith("/session") && (!init?.method || init.method === "GET"))
        return Response.json([
          { id: "s1", title: "worker:job" },
          { id: "s2", title: "Chat" },
          { id: "s3", title: "worker:helper", parentID: "p1" },
          { id: "s4", title: "cron-run:nightly" },
        ])
      if (url.includes("/session/") && init?.method === "DELETE") {
        if (failDeletes) return new Response("nope", { status: 500 })
        return Response.json({ id: url.split("/session/")[1] })
      }
      return Response.json({})
    }) as unknown as typeof fetch
  }

  beforeEach(() => {
    cleanupLog = []
    failDeletes = false
    deleteDb = {
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw" } : null,
      clearThreadPersona: (_userId: string, sessionId: string) => {
        cleanupLog.push(`persona:${sessionId}`)
      },
      clearThreadModel: (_userId: string, sessionId: string) => {
        cleanupLog.push(`model:${sessionId}`)
      },
      clearThreadQueue: (_userId: string, sessionId: string) => {
        cleanupLog.push(`queue:${sessionId}`)
      },
      clearThreadQuestions: (_userId: string, sessionId: string) => {
        cleanupLog.push(`questions:${sessionId}`)
      },
      clearThreadTitle: (_userId: string, sessionId: string) => {
        cleanupLog.push(`title:${sessionId}`)
      },
      clearThreadDir: (_userId: string, sessionId: string) => {
        cleanupLog.push(`dir:${sessionId}`)
      },
      // The notification policy is read for the deleted thread's own rule;
      // this stub holds none (the removal is pinned in thread-questions.test.ts).
      getSetting: () => null,
      clearCouncilMember: (_userId: string, sessionId: string) => {
        cleanupLog.push(`council:${sessionId}`)
      },
      deleteDelegationWatches: (_userId: string, sessionId: string) => {
        cleanupLog.push(`watch-subject:${sessionId}`)
      },
      deleteDelegationWatchesByCreator: (
        _userId: string,
        sessionId: string,
      ) => {
        cleanupLog.push(`watch-creator:${sessionId}`)
      },
      deleteCronJobsForTarget: (_userId: string, sessionId: string) => {
        cleanupLog.push(`deferred:${sessionId}`)
        return 1
      },
      workspaceMediaForSession: () => [],
      deleteWorkspaceMedia: () => {},
      clearThreadScreen: () => {},
    } as unknown as Db
  })

  afterEach(() => {
    failDeletes = false
  })

  test("validates the ids body", async () => {
    installFetch()
    expect((await deleteRequest({})).status).toBe(400)
    expect((await deleteRequest({ ids: "s1" })).status).toBe(400)
    expect((await deleteRequest({ ids: [42] })).status).toBe(400)
    expect((await deleteRequest({ ids: [] })).status).toBe(400)
    expect((await deleteRequest({ ids: ["   "] })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test("deletes hidden agent threads and runs the cleanup", async () => {
    installDeleteFetch()
    const res = await deleteRequest({ ids: ["s1", "s1"] })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      deleted: string[]
      skipped: { id: string; reason: string }[]
    }
    expect(body.deleted).toEqual(["s1"])
    expect(body.skipped).toEqual([])
    expect(cleanupLog).toEqual([
      "persona:s1",
      "model:s1",
      "queue:s1",
      "questions:s1",
      "title:s1",
      "dir:s1",
      "council:s1",
      "watch-subject:s1",
      "watch-creator:s1",
      // A deferred relaunch aimed at a deleted thread must never fire.
      "deferred:s1",
    ])
    const del = calls.find(
      (call) =>
        call.url.endsWith("/session/s1") && call.init?.method === "DELETE",
    )
    expect(del).toBeDefined()
  })

  test("skips anything that is not a hidden agent thread", async () => {
    installDeleteFetch()
    const res = await deleteRequest({
      ids: ["s1", "s2", "s3", "s4", "missing"],
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      deleted: string[]
      skipped: { id: string; reason: string }[]
    }
    expect(body.deleted).toEqual(["s1"])
    expect(body.skipped).toEqual([
      { id: "s2", reason: "not a hidden agent thread" },
      { id: "s3", reason: "not a hidden agent thread" },
      { id: "s4", reason: "not a hidden agent thread" },
      { id: "missing", reason: "not a hidden agent thread" },
    ])
    expect(cleanupLog).toEqual([
      "persona:s1",
      "model:s1",
      "queue:s1",
      "questions:s1",
      "title:s1",
      "dir:s1",
      "council:s1",
      "watch-subject:s1",
      "watch-creator:s1",
      "deferred:s1",
    ])
  })

  test("reports a delete failure as skipped", async () => {
    installDeleteFetch()
    failDeletes = true
    const res = await deleteRequest({ ids: ["s1"] })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      deleted: string[]
      skipped: { id: string; reason: string }[]
    }
    expect(body.deleted).toEqual([])
    expect(body.skipped).toEqual([{ id: "s1", reason: "delete failed" }])
    expect(cleanupLog).toEqual([])
  })

  test("reports a sleeping desktop and never reaches opencode", async () => {
    installFetch()
    phase = "sleeping"
    const res = await deleteRequest({ ids: ["s1"] })
    expect(res.status).toBe(409)
    expect(calls).toHaveLength(0)
  })

  test("caps the batch at 100 ids", async () => {
    installDeleteFetch()
    const res = await deleteRequest({
      ids: Array.from({ length: 101 }, (_, index) => `s${index}`),
    })
    expect(res.status).toBe(400)
  })
})

describe("POST /api/threads/:id/stop|post + GET status", () => {
  let abortFails = false
  let statuses: Record<string, { type: string }>

  function managedDb(
    personaBound: string[] = [],
    modelRow: {
      providerId: string | null
      modelId: string | null
      effort: string | null
    } | null = null,
  ) {
    return {
      ...db,
      desktop: (id: string) =>
        id === "user-1" ? { opencodePassword: "pw" } : null,
      threadPersona: (_userId: string, sessionId: string) =>
        personaBound.includes(sessionId) ? { personaId: "p1" } : null,
      threadModel: () => modelRow,
    } as unknown as Db
  }

  function installManageFetch(messages: Record<string, unknown[]> = {}) {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      options?: RequestInit,
    ) => {
      const url = String(input)
      const init = options
      calls.push({ url, init })
      if (url.endsWith("/provider"))
        return Response.json({
          connected: ["prov"],
          all: [
            {
              id: "prov",
              models: {
                reasoner: { name: "Reasoner", variants: { high: {}, low: {} } },
                fast: { name: "Fast", variants: {} },
              },
            },
          ],
        })
      if (url.endsWith("/session/status")) return Response.json(statuses)
      const message = url.match(/\/session\/([^/]+)\/message$/)
      if (message && (!init?.method || init.method === "GET")) {
        const rows = messages[message[1] ?? ""]
        return rows
          ? Response.json(rows)
          : new Response("nope", { status: 500 })
      }
      const session = url.match(/\/session\/([^/]+)$/)
      if (session && (!init?.method || init.method === "GET")) {
        const id = session[1]
        const rows: Record<string, unknown> = {
          w1: { id: "w1", title: "worker:job" },
          p1: { id: "p1", title: "Plugin teammate" },
          u1: { id: "u1", title: "User chat" },
          c1: { id: "c1", title: "cron-run:nightly" },
          sub: { id: "sub", title: "worker:sub", parentID: "w1" },
        }
        const row = rows[id ?? ""]
        return row ? Response.json(row) : new Response("nope", { status: 404 })
      }
      if (url.endsWith("/abort")) {
        if (abortFails) return new Response("nope", { status: 500 })
        return Response.json({})
      }
      return Response.json({})
    }) as unknown as typeof fetch
  }

  function manage(
    path: string,
    body?: unknown,
    useDb: Db = managedDb(["p1"]),
    method: "POST" | "GET" = "POST",
  ) {
    return handleThreads(
      new Request(`http://control${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      new URL(`http://control${path}`),
      useDb,
      agent,
    )
  }

  test("a plugin reviewer refuses a second prompt and names resume in status and the 409 (#401)", async () => {
    const councilId = "plugin-review:1"
    const path = "/home/agent/plugins-create/example plugin"
    const next = `ob-plugin council resume '${path}'`
    const reviewDb = Object.assign(cappedDb(null, 3), {
      councilMemberBySession: () => ({ councilId, briefAt: 1 }),
      getSetting: (key: string) =>
        key === "plugin_reviews:user-1"
          ? JSON.stringify([{ path, councilId }])
          : null,
    })
    const refused = await manage(
      "/api/threads/w1/post",
      { message: "continue" },
      reviewDb,
    )
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({
      code: "plugin_review_member",
      next,
      error: expect.stringContaining(next),
    })
    statuses = {}
    for (const messages of [[], turn("build", 3)]) {
      installManageFetch({ w1: messages })
      const response = await manage(
        "/api/threads/w1/status",
        undefined,
        reviewDb,
        "GET",
      )
      const body = await response.json()
      expect(body.relaunch).toContain(next)
      expect(body.relaunch).toContain("would void its report")
      expect(body.relaunch).not.toContain("ob-thread post")
    }
  })

  test("a watchdog-stopped reviewer's status carries no relaunch (#401)", async () => {
    const reviewDb = Object.assign(cappedDb(null, 3), {
      councilMemberBySession: () => ({ councilId: "plugin-review:1" }),
      latestStoppedWatchdogFinding: () => ({
        id: "finding",
        title: "Stopped",
        lastSeenAt: Date.now() - 60_000,
      }),
    })
    statuses = {}
    for (const messages of [
      [{ info: { role: "assistant", error: { name: "Aborted" } } }],
      turn("build", 3),
    ]) {
      installManageFetch({ w1: messages })
      const response = await manage(
        "/api/threads/w1/status",
        undefined,
        reviewDb,
        "GET",
      )
      const body = await response.json()
      expect(body.stopSource).toBe("watchdog")
      expect(body.watchdogFindingId).toBe("finding")
      expect(body).not.toHaveProperty("relaunch")
    }
  })

  test("status reports the thread's running state", async () => {
    installManageFetch()
    statuses = { w1: { type: "busy" }, p1: { type: "idle" } }
    const busy = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(busy.status).toBe(200)
    expect(await busy.json()).toEqual({
      id: "w1",
      running: true,
      state: "busy",
      stepCap: 512,
    })
    const idle = await manage(
      "/api/threads/p1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(await idle.json()).toEqual({
      id: "p1",
      running: false,
      state: "idle",
      // the user's cap (unset → 512): a thread never bound runs capped
      stepCap: 512,
    })
  })

  test("status reports a starting session instead of faking idle", async () => {
    installManageFetch({
      w1: [
        { info: { role: "user", time: { created: Date.now() } }, parts: [] },
      ],
    })
    statuses = {}
    const starting = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(await starting.json()).toEqual({
      id: "w1",
      running: true,
      state: "starting",
      stepCap: 512,
    })
  })

  test("status derives idle from messages when the status entry is gone", async () => {
    // opencode drops the status entry once a turn ends (and on restart),
    // so a finished thread must not read as starting forever.
    installManageFetch({
      w1: [
        { info: { role: "user", time: { created: 1 } }, parts: [] },
        {
          info: {
            role: "assistant",
            finish: "stop",
            time: { created: 2, completed: 3 },
          },
          parts: [{ type: "text", text: "done" }],
        },
      ],
    })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(await res.json()).toEqual({
      id: "w1",
      running: false,
      state: "idle",
      stepCap: 512,
    })
  })

  test("status reports stalled (not idle) when the turn died on a provider auth error (#118)", async () => {
    installManageFetch({
      w1: [
        {
          info: { role: "user", time: { created: 1 } },
          parts: [{ type: "text", text: "go" }],
        },
        {
          info: {
            role: "assistant",
            error: {
              name: "ProviderAuthError",
              data: { message: "Token refresh failed: 401" },
            },
            time: { created: 2, completed: 3 },
          },
          parts: [],
        },
      ],
    })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body.running).toBe(false)
    // `idle` reads as "finished" to ob-thread wait; a turn that never ran
    // must say stalled so the coordinator does not assume queued/done.
    expect(body.state).toBe("stalled")
    expect(body.lastError).toContain("401")
  })

  test("a raced phase probe does not 409 when docker says the desktop runs (#101)", async () => {
    installManageFetch()
    statuses = { w1: { type: "idle" } }
    phase = "sleeping"
    death = { running: true, oomKilled: false, exitCode: null }
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      running: false,
      state: "idle",
      stepCap: 512,
    })
  })

  test("status reports stalled when a prompt never registered a turn", async () => {
    installManageFetch({
      w1: [
        {
          info: { role: "user", time: { created: Date.now() - 10 * 60_000 } },
          parts: [{ type: "text", text: "go" }],
        },
      ],
    })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(await res.json()).toEqual({
      id: "w1",
      running: false,
      state: "stalled",
      stepCap: 512,
    })
  })

  test("status falls back to newest-turn proof after a live status failure", async () => {
    installManageFetch({
      w1: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
    })
    const original = globalThis.fetch
    globalThis.fetch = (async (url, init) =>
      String(url).endsWith("/session/status")
        ? new Response("unavailable", { status: 503 })
        : original(url, init)) as typeof fetch
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(await res.json()).toMatchObject({ state: "idle", running: false })
  })

  test("status keeps 404 when the missing entry is a gone session", async () => {
    installManageFetch()
    statuses = {}
    for (const id of ["sub", "missing"]) {
      expect(
        (await manage(`/api/threads/${id}/status`, undefined, undefined, "GET"))
          .status,
      ).toBe(404)
    }
    for (const id of ["u1", "c1"]) {
      expect(
        (await manage(`/api/threads/${id}/status`, undefined, undefined, "GET"))
          .status,
      ).toBe(403)
    }
  })

  test("status reports a sleeping desktop before any call", async () => {
    installManageFetch()
    statuses = {}
    phase = "sleeping"
    expect(
      (await manage("/api/threads/w1/status", undefined, undefined, "GET"))
        .status,
    ).toBe(409)
    expect(calls).toHaveLength(0)
  })

  test("status reports a definite desktop_down with OOM info", async () => {
    installManageFetch()
    statuses = {}
    phase = "sleeping"
    death = { running: false, oomKilled: true, exitCode: 137 }
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      running: false,
      state: "desktop_down",
      desktop: { running: false, oomKilled: true, exitCode: 137 },
      stepCap: 512,
    })
  })

  test("a definite desktop death enriches manage-route 409s with the cause (#30)", async () => {
    installManageFetch()
    statuses = {}
    phase = "sleeping"
    death = { running: false, oomKilled: true, exitCode: 137 }
    const res = await manage("/api/threads/w1/stop")
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: "desktop is not running",
      state: "desktop_down",
      desktop: { running: false, oomKilled: true, exitCode: 137 },
    })
  })

  test("an inconclusive death (mid-recreate) keeps the 409", async () => {
    installManageFetch()
    statuses = {}
    phase = "sleeping"
    death = null
    expect(
      (await manage("/api/threads/w1/status", undefined, undefined, "GET"))
        .status,
    ).toBe(409)
  })

  test("isThreadRequest matches the manage routes only", () => {
    expect(isThreadRequest("/api/threads/s1/stop", "POST")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/post", "POST")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/notify-parent", "POST")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/status", "GET")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/status", "POST")).toBe(false)
    expect(isThreadRequest("/api/threads/s1/stop", "GET")).toBe(false)
    expect(isThreadRequest("/api/threads/s1/pause", "POST")).toBe(false)
    expect(isThreadRequest("/api/threads//stop", "POST")).toBe(false)
    expect(isThreadRequest("/api/threads/s1/screen", "GET")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/screen", "POST")).toBe(true)
    expect(isThreadRequest("/api/threads/s1/screen", "DELETE")).toBe(false)
  })

  test("screen requests return an actionable failed provision rather than an indefinite startup promise", async () => {
    installManageFetch()
    const original = globalThis.fetch
    const id = `screen-${crypto.randomUUID()}`
    globalThis.fetch = (async (url, init) =>
      String(url).endsWith(`/session/${id}`)
        ? Response.json({ id, title: "worker:screen" })
        : original(url, init)) as typeof fetch
    const before = await manage(
      `/api/threads/${id}/screen`,
      undefined,
      undefined,
      "GET",
    )
    expect(await before.json()).toMatchObject({
      sessionId: id,
      state: "unallocated",
      coverage: "last-provision",
    })
    const ensure = await manage(`/api/threads/${id}/screen`)
    expect(ensure.status).toBe(503)
    expect(await ensure.json()).toMatchObject({
      sessionId: id,
      state: "failed",
      code: "screen_failed",
    })
  })

  test("an unanswered hold probe does not block the screen receipt (#279)", async () => {
    installManageFetch()
    const original = globalThis.fetch
    const id = `screen-${crypto.randomUUID()}`
    globalThis.fetch = (async (url, init) =>
      String(url).endsWith(`/session/${id}`)
        ? Response.json({ id, title: "worker:screen" })
        : original(url, init)) as typeof fetch
    hangHoldProbe = true
    try {
      const before = await manage(
        `/api/threads/${id}/screen`,
        undefined,
        undefined,
        "GET",
      )
      expect(before.status).toBe(200)
      const body = (await before.json()) as {
        state: string
        held?: string
      }
      // The probe never answered within its budget: the receipt says so
      // instead of hanging, and the real budget elapses before the route
      // responds (4 s default) — so held is "unverified".
      expect(body.state).toBe("unallocated")
      expect(body.held).toBe("unverified")
    } finally {
      hangHoldProbe = false
    }
  })

  test("status exposes a provider usage-limit failure as lastError (#65)", async () => {
    installManageFetch({
      w1: [
        { info: { role: "user", time: { created: 1 } }, parts: [] },
        {
          info: {
            role: "assistant",
            error: {
              name: "APIError",
              data: { message: "The usage limit has been reached" },
            },
            time: { created: 2, completed: 3 },
          },
          parts: [],
        },
      ],
    })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    const body = (await res.json()) as Record<string, unknown>
    // Was `idle` under #65; #118 showed idle+lastError still reads as
    // "finished" in wait output, so the state itself now says stalled.
    expect(body.state).toBe("stalled")
    expect(body.lastError).toContain("usage limit")
    expect(body.providerLimit).toBe(true)
    expect(body.lastActivityAt).toBe(3)
    // A usage limit is a provider stop of its own kind (#285); with no
    // reset stamp in the text there is no reset time to wait for.
    expect(body.stopSource).toBe("provider")
    expect(body.stopKind).toBe("usage_limit")
    expect(body.resetAt).toBeNull()
  })

  test("status names when a usage limit lifts (#285)", async () => {
    installManageFetch({
      w1: [
        { info: { role: "user", time: { created: 1 } }, parts: [] },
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
            time: { created: 2, completed: 3 },
          },
          parts: [],
        },
      ],
    })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body.state).toBe("stalled")
    expect(body.providerLimit).toBe(true)
    expect(body.stopKind).toBe("usage_limit")
    expect(body.stopSource).toBe("provider")
    expect(body.resetAt).toBe("2026-12-08T07:20:34.000Z")
  })

  test("a stall that is not a usage limit carries neither stopKind nor a reset", async () => {
    installManageFetch({
      w1: [
        {
          info: {
            role: "assistant",
            finish: "tool-calls",
            time: { created: 2, completed: 3 },
          },
          parts: [],
        },
      ],
    })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      undefined,
      "GET",
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body.state).toBe("stalled")
    expect(body.providerLimit).toBe(false)
    expect(body.stopSource).toBe("unknown")
    expect(body.stopKind).toBeUndefined()
    expect(body.resetAt).toBeNull()
  })

  test("notify-parent queues only for the recorded creator and dedupes retries (#62)", async () => {
    installManageFetch()
    const queued: { userId: string; sessionId: string; text: string }[] = []
    const db = Object.assign(managedDb(["p1"]), {
      enqueueThreadMessage: (row: {
        userId: string
        sessionId: string
        text: string
      }) => {
        queued.push(row)
        return row
      },
      delegationWatchesBySubject: (_userId: string, sessionId: string) =>
        sessionId === "p1"
          ? [{ creatorSessionId: "u1", wokenAt: null, pending: false }]
          : [],
    })
    const res = await manage(
      "/api/threads/p1/notify-parent",
      {
        message: "Contract: POST /api/export accepts {format}",
        dedupeId: "notify-queue-141",
      },
      db as never,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "p1",
      parent: "u1",
      notified: true,
      queued: true,
    })
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ userId: "user-1", sessionId: "u1" })
    expect(queued[0]?.text).toContain("[teammate update")
    expect(queued[0]?.text).toContain("POST /api/export")
    // The update says when it was queued, right behind its prefix, before
    // the worker's own words (#341).
    expect(queued[0]?.text).toMatch(
      /^\[teammate update from p1\] Emitted at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. Contract: POST \/api\/export accepts \{format\}$/,
    )
    expect(isInternalPrompt(queued[0]?.text ?? "")).toBe(true)
    expect(calls.some((call) => call.url.endsWith("/prompt_async"))).toBe(false)
    const retry = await manage(
      "/api/threads/p1/notify-parent",
      {
        message: "Contract: POST /api/export accepts {format}",
        dedupeId: "notify-queue-141",
      },
      db as never,
    )
    expect(await retry.json()).toMatchObject({
      queued: true,
      deduplicated: true,
    })
    expect(queued).toHaveLength(1)
  })

  test("post/notify-parent dedupeId makes a retry a no-op receipt (#141)", async () => {
    installManageFetch()
    const first = await manage("/api/threads/p1/post", {
      message: "Status: half done",
      dedupeId: "dedupe-hash-141",
    })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ id: "p1", posted: true })
    const retry = await manage("/api/threads/p1/post", {
      message: "Status: half done",
      dedupeId: "dedupe-hash-141",
    })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({
      id: "p1",
      posted: true,
      deduplicated: true,
    })
    expect(
      calls.filter((call) => call.url.endsWith("/session/p1/prompt_async")),
    ).toHaveLength(1)
    // A different dedupeId is a real second delivery.
    const other = await manage("/api/threads/p1/post", {
      message: "Status: half done",
      dedupeId: "dedupe-hash-other",
    })
    expect(other.status).toBe(200)
    expect(
      calls.filter((call) => call.url.endsWith("/session/p1/prompt_async")),
    ).toHaveLength(2)
  })

  // Deferred relaunch (#285): `at` turns the post into a durable one-shot
  // cron job instead of a prompt sent now.
  function deferredDb() {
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
    return real
  }

  test("post --at schedules a durable one-shot job and sends nothing now (#285)", async () => {
    installManageFetch()
    const real = deferredDb()
    try {
      const atMs = Date.now() + 3_600_000
      const res = await manage(
        "/api/threads/w1/post",
        {
          message: "continue: finish the report",
          at: new Date(atMs).toISOString(),
          dedupeId: "deferred-post-dedupe",
        },
        real,
      )
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        id: string
        posted: boolean
        scheduled: { jobId: string; atMs: number; at: string }
        replaced?: boolean
      }
      expect(body.id).toBe("w1")
      expect(body.posted).toBe(false)
      expect(body.replaced).toBeUndefined()
      expect(body.scheduled.atMs).toBe(atMs)
      expect(body.scheduled.at).toBe(new Date(atMs).toISOString())
      const job = real.cronJobById(body.scheduled.jobId, "user-1")
      expect(job).toMatchObject({
        kind: "at",
        runKind: "post",
        targetSessionId: "w1",
        message: "continue: finish the report",
        deleteAfterRun: true,
        atMs,
        nextRunAt: atMs,
        sessionId: null,
      })
      expect(job?.name).toBe("deferred-post w1")
      // Nothing was prompted — the manageability read is the only traffic
      // to the member, and no prompt_async went out at all.
      expect(
        calls.filter((call) => call.url.endsWith("/prompt_async")),
      ).toHaveLength(0)

      // A second --at for the same member replaces the pending one, even
      // under the same dedupeId: the durable slot is what dedupes here.
      const again = await manage(
        "/api/threads/w1/post",
        {
          message: "continue: the corrected brief",
          at: new Date(atMs + 60_000).toISOString(),
          dedupeId: "deferred-post-dedupe",
        },
        real,
      )
      expect(again.status).toBe(201)
      expect(await again.json()).toMatchObject({
        id: "w1",
        posted: false,
        replaced: true,
        scheduled: { atMs: atMs + 60_000 },
      })
      const rows = real.postJobsForTarget("user-1", "w1")
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        message: "continue: the corrected brief",
        atMs: atMs + 60_000,
      })
      expect(real.cronJobById(body.scheduled.jobId, "user-1")).toBeNull()
      expect(
        calls.filter((call) => call.url.endsWith("/prompt_async")),
      ).toHaveLength(0)
    } finally {
      real.close()
    }
  })

  test("post --at accepts a zone-less stamp as UTC and +Nh relative", async () => {
    installManageFetch()
    const real = deferredDb()
    try {
      // The stamp a provider prints, handed back by the wake with the
      // margin added: no zone means UTC, whatever the server's zone is.
      const target = new Date(
        Math.floor((Date.now() + 7_200_000) / 1000) * 1000,
      )
      const stamp = target.toISOString().slice(0, 19).replace("T", " ")
      const res = await manage(
        "/api/threads/w1/post",
        { message: "continue", at: stamp },
        real,
      )
      expect(res.status).toBe(201)
      expect(await res.json()).toMatchObject({
        scheduled: { atMs: target.getTime() },
      })
      const before = Date.now()
      const relative = await manage(
        "/api/threads/w1/post",
        { message: "continue", at: "+90m" },
        real,
      )
      expect(relative.status).toBe(201)
      const body = (await relative.json()) as {
        scheduled: { atMs: number }
      }
      expect(body.scheduled.atMs).toBeGreaterThanOrEqual(before + 90 * 60_000)
      expect(body.scheduled.atMs).toBeLessThanOrEqual(Date.now() + 90 * 60_000)
      expect(real.postJobsForTarget("user-1", "w1")).toHaveLength(1)
    } finally {
      real.close()
    }
  })

  test("post --at refuses the past, the far future, and unusable times, typed", async () => {
    installManageFetch()
    const post = (at: unknown) =>
      manage("/api/threads/p1/post", { message: "continue", at })
    const past = await post(new Date(Date.now() - 60_000).toISOString())
    expect(past.status).toBe(400)
    expect(await past.json()).toMatchObject({ code: "at_in_past" })
    // Under 30 s ahead the cron sweep would already be late.
    const soon = await post(new Date(Date.now() + 5_000).toISOString())
    expect(soon.status).toBe(400)
    expect(await soon.json()).toMatchObject({ code: "at_in_past" })
    const far = await post(new Date(Date.now() + 31 * 86_400_000).toISOString())
    expect(far.status).toBe(400)
    expect(await far.json()).toMatchObject({ code: "at_too_far" })
    for (const unusable of ["tomorrow", "", "2026-13-45 25:61:61", 42]) {
      const bad = await post(unusable)
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ code: "at_invalid" })
    }
    // Every refusal is decided from the request alone: nothing reached the
    // desktop, and nothing was scheduled.
    expect(calls).toHaveLength(0)
  })

  test("post --at cannot switch the model, and a sandbox cannot defer", async () => {
    installManageFetch()
    const at = new Date(Date.now() + 3_600_000).toISOString()
    const switched = await manage("/api/threads/p1/post", {
      message: "continue",
      at,
      model: "prov/fast",
    })
    expect(switched.status).toBe(400)
    expect(await switched.json()).toMatchObject({ code: "at_model_switch" })
    const effort = await manage("/api/threads/p1/post", {
      message: "continue",
      at,
      effort: "high",
    })
    expect(effort.status).toBe(400)
    expect(await effort.json()).toMatchObject({ code: "at_model_switch" })
    // Refused before the switch is validated or anything is scheduled.
    expect(calls).toHaveLength(0)

    installManageFetch()
    const sandbox = Object.assign(managedDb(["p1"]), {
      sandboxBySession: (id: string) =>
        id === "p1" ? { id: "sbx", userId: "user-1", state: "running" } : null,
    }) as Db
    const res = await manage(
      "/api/threads/p1/post",
      { message: "continue", at },
      sandbox,
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: "at_sandbox" })
    expect(calls).toHaveLength(0)
    // `at: null` is no deferral: the post stays immediate.
    const immediate = await manage("/api/threads/p1/post", {
      message: "continue",
      at: null,
    })
    expect(immediate.status).toBe(200)
    expect(await immediate.json()).toEqual({ id: "p1", posted: true })
    expect(
      calls.filter((call) => call.url.endsWith("/session/p1/prompt_async")),
    ).toHaveLength(1)
  })

  test("an unmanaged or missing thread cannot be scheduled, like a post", async () => {
    installManageFetch()
    const real = deferredDb()
    try {
      const at = new Date(Date.now() + 3_600_000).toISOString()
      expect(
        (await manage("/api/threads/u1/post", { message: "x", at }, real))
          .status,
      ).toBe(403)
      expect(
        (await manage("/api/threads/nope/post", { message: "x", at }, real))
          .status,
      ).toBe(404)
      expect(real.cronJobs("user-1")).toEqual([])
      expect(
        calls.filter((call) => call.url.endsWith("/prompt_async")),
      ).toEqual([])
    } finally {
      real.close()
    }
  })

  test("--scheduled reads the member's pending deferred post back", async () => {
    installManageFetch()
    const real = deferredDb()
    try {
      expect(isThreadRequest("/api/threads/w1/post/scheduled", "GET")).toBe(
        true,
      )
      expect(isThreadRequest("/api/threads/w1/post/scheduled", "POST")).toBe(
        false,
      )
      const none = await manage(
        "/api/threads/w1/post/scheduled",
        undefined,
        real,
        "GET",
      )
      expect(none.status).toBe(200)
      expect(await none.json()).toEqual({ id: "w1", scheduled: null })
      const atMs = Date.now() + 3_600_000
      const scheduled = await manage(
        "/api/threads/w1/post",
        {
          message: "continue: finish the report",
          at: new Date(atMs).toISOString(),
        },
        real,
      )
      const jobId = (
        (await scheduled.json()) as { scheduled: { jobId: string } }
      ).scheduled.jobId
      const res = await manage(
        "/api/threads/w1/post/scheduled",
        undefined,
        real,
        "GET",
      )
      expect(await res.json()).toEqual({
        id: "w1",
        scheduled: {
          jobId,
          at: new Date(atMs).toISOString(),
          atMs,
          text: "continue: finish the report",
        },
      })
      // The inspect is a read of the caller's own rows: no desktop round
      // trip, and another member's slot reads empty.
      calls.length = 0
      const other = await manage(
        "/api/threads/other/post/scheduled",
        undefined,
        real,
        "GET",
      )
      expect(await other.json()).toEqual({ id: "other", scheduled: null })
      expect(calls).toHaveLength(0)
    } finally {
      real.close()
    }
  })

  test("relay handle delivers once to its exact ordinary chat and nowhere else (#134)", async () => {
    installManageFetch()
    type GrantRow = {
      id: string
      userId: string
      targetSessionId: string
      tokenHash: string
      remainingUses: number
      createdAt: number
      expiresAt: number
      revokedAt: number | null
      lastUsedAt: number | null
    }
    const grants = new Map<string, GrantRow>()
    const relayDb = Object.assign(managedDb(["p1"]), {
      createThreadRelayGrant(row: GrantRow) {
        grants.set(row.id, { ...row })
      },
      threadRelayGrants(userId: string, targetSessionId?: string) {
        return [...grants.values()].filter(
          (row) =>
            row.userId === userId &&
            (!targetSessionId || row.targetSessionId === targetSessionId),
        )
      },
      threadRelayGrantById(userId: string, id: string) {
        const row = grants.get(id)
        return row?.userId === userId ? { ...row } : null
      },
      threadRelayGrantByHash(userId: string, tokenHash: string) {
        const row = [...grants.values()].find(
          (item) => item.userId === userId && item.tokenHash === tokenHash,
        )
        return row ? { ...row } : null
      },
      claimThreadRelayGrant(userId: string, id: string, now: number) {
        const row = grants.get(id)
        if (
          !row ||
          row.userId !== userId ||
          row.revokedAt !== null ||
          row.expiresAt <= now ||
          row.remainingUses <= 0
        )
          return null
        row.remainingUses -= 1
        row.lastUsedAt = now
        return { ...row }
      },
      releaseThreadRelayGrant(userId: string, id: string) {
        const row = grants.get(id)
        if (row?.userId === userId) row.remainingUses += 1
      },
      revokeThreadRelayGrant(userId: string, id: string, now: number) {
        const row = grants.get(id)
        if (!row || row.userId !== userId || row.revokedAt !== null)
          return false
        row.revokedAt = now
        return true
      },
    }) as unknown as Db
    const grantReq = (
      path: string,
      method: "GET" | "POST" | "DELETE",
      body?: unknown,
    ) =>
      handleThreadRelayGrants(
        new Request(`http://control${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        new URL(`http://control${path}`),
        relayDb,
        agent,
      )
    const relayReq = (body: unknown) =>
      handleThreadRelay(
        new Request("http://control/api/thread-relay", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        new URL("http://control/api/thread-relay"),
        relayDb,
        agent,
      )

    expect(
      isThreadRelayGrantRequest("/api/threads/u1/relay-grants", "POST"),
    ).toBe(true)
    expect(
      isThreadRelayGrantRequest("/api/thread-relay-grants/g1", "DELETE"),
    ).toBe(true)
    expect(isThreadRelayGrantRequest("/api/thread-relay", "POST")).toBe(false)
    expect(isThreadRelayRequest("/api/thread-relay", "POST")).toBe(true)
    expect(isThreadRelayRequest("/api/thread-relay", "GET")).toBe(false)

    expect(
      (await grantReq("/api/threads/w1/relay-grants", "POST", {})).status,
    ).toBe(400)
    expect(
      (
        await grantReq("/api/threads/u1/relay-grants", "POST", {
          ttlMinutes: 0,
        })
      ).status,
    ).toBe(400)
    expect(
      (await grantReq("/api/threads/u1/relay-grants", "POST", { maxUses: 21 }))
        .status,
    ).toBe(400)

    const minted = await grantReq("/api/threads/u1/relay-grants", "POST", {
      ttlMinutes: 30,
      maxUses: 1,
    })
    expect(minted.status).toBe(201)
    const grant = (await minted.json()) as {
      id: string
      targetSessionId: string
      token: string
      remainingUses: number
    }
    expect(grant.targetSessionId).toBe("u1")
    expect(grant.token.startsWith("obr_")).toBe(true)
    const stored = grants.get(grant.id)
    expect(stored?.tokenHash).not.toBe(grant.token)
    expect(stored?.tokenHash).toHaveLength(64)

    const list = await grantReq("/api/threads/u1/relay-grants", "GET")
    expect(list.status).toBe(200)
    const listBody = JSON.stringify(await list.json())
    expect(listBody).not.toContain(grant.token)
    expect(listBody).not.toContain(stored?.tokenHash ?? "missing-hash")

    const delivered = await relayReq({
      token: grant.token,
      message: "Voice transcript is ready",
      dedupeId: "relay-delivery-134",
    })
    expect(delivered.status).toBe(200)
    expect(await delivered.json()).toEqual({
      targetSessionId: "u1",
      delivered: true,
      remainingUses: 0,
    })
    const prompts = calls.filter((call) => call.url.includes("/prompt_async"))
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.url.endsWith("/session/u1/prompt_async")).toBe(true)
    expect(String(prompts[0]?.init?.body)).toContain("[voice relay]")
    expect(String(prompts[0]?.init?.body)).toContain(
      "Voice transcript is ready",
    )

    const deduped = await relayReq({
      token: grant.token,
      message: "Voice transcript is ready",
      dedupeId: "relay-delivery-134",
    })
    expect(deduped.status).toBe(200)
    expect(await deduped.json()).toMatchObject({ deduplicated: true })
    expect(
      calls.filter((call) => call.url.includes("/prompt_async")),
    ).toHaveLength(1)

    expect(
      (
        await relayReq({
          token: grant.token,
          message: "second delivery",
          dedupeId: "relay-delivery-other",
        })
      ).status,
    ).toBe(403)
    expect(
      (await relayReq({ token: "obr_not-real", message: "no" })).status,
    ).toBe(403)

    const minted2 = await grantReq("/api/threads/u1/relay-grants", "POST", {
      ttlMinutes: 30,
      maxUses: 2,
    })
    const grant2 = (await minted2.json()) as { id: string; token: string }
    expect(
      (
        await grantReq(
          `/api/thread-relay-grants/${encodeURIComponent(grant2.id)}`,
          "DELETE",
        )
      ).status,
    ).toBe(200)
    expect(
      (await relayReq({ token: grant2.token, message: "revoked" })).status,
    ).toBe(403)
  })

  test("stop aborts a worker thread", async () => {
    installManageFetch()
    const res = await manage("/api/threads/w1/stop")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "w1", stopped: true })
    const abort = calls.find((call) => call.url.endsWith("/session/w1/abort"))
    expect(abort?.init?.method).toBe("POST")
  })

  test("stop refuses user chats, cron jobs, and subagents", async () => {
    installManageFetch()
    for (const id of ["u1", "c1"]) {
      expect((await manage(`/api/threads/${id}/stop`)).status).toBe(403)
    }
    // subagents are not threads at all, like unknown ids
    for (const id of ["sub", "missing"]) {
      expect((await manage(`/api/threads/${id}/stop`)).status).toBe(404)
    }
    expect(calls.some((call) => call.url.endsWith("/abort"))).toBeFalse()
  })

  test("stop allows a persona-bound visible thread and reports failures", async () => {
    installManageFetch()
    const res = await manage(
      "/api/threads/p1/stop",
      undefined,
      managedDb(["p1"]),
    )
    expect(res.status).toBe(200)
    abortFails = true
    const bad = await manage("/api/threads/p1/stop")
    expect(bad.status).toBe(502)
  })

  test("post sends a follow-up prompt into a persona-bound thread", async () => {
    installManageFetch()
    const res = await manage("/api/threads/p1/post", {
      message: "Stop editing; report what you changed",
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "p1", posted: true })
    const prompt = calls.find((call) =>
      call.url.endsWith("/session/p1/prompt_async"),
    )
    expect(prompt).toBeDefined()
    // Posts carry the screen/session system line like the first prompt —
    // a member briefed only through post must learn its own screen id.
    expect(JSON.parse(String(prompt?.init?.body))).toEqual({
      parts: [{ type: "text", text: "Stop editing; report what you changed" }],
      system: expect.stringContaining(
        "This thread's screen id (also your session id, for ob-thread --from) is p1.",
      ),
    })
  })

  test("post keeps the model and effort the thread was created with", async () => {
    installManageFetch()
    const res = await manage(
      "/api/threads/w1/post",
      { message: "Wrap up and report" },
      managedDb([], {
        providerId: "prov",
        modelId: "reasoner",
        effort: "high",
      }),
    )
    expect(res.status).toBe(200)
    const prompt = calls.find((call) =>
      call.url.endsWith("/session/w1/prompt_async"),
    )
    expect(JSON.parse(String(prompt?.init?.body))).toEqual({
      parts: [{ type: "text", text: "Wrap up and report" }],
      system: expect.stringContaining(
        "This thread's screen id (also your session id, for ob-thread --from) is w1.",
      ),
      model: { providerID: "prov", modelID: "reasoner" },
      variant: "high",
    })
  })

  // Hot model updates: a mutable thread_models row over a desktop whose
  // default is prov/reasoner with no saved effort.
  function modelDb(
    row: {
      providerId: string | null
      modelId: string | null
      effort: string | null
      agent?: string | null
    } | null,
  ) {
    const state = {
      row,
      saved: [] as {
        userId: string
        sessionId: string
        providerId: string | null
        modelId: string | null
        effort: string | null
        agent?: string | null
      }[],
      cleared: 0,
    }
    const useDb = {
      ...db,
      desktop: (id: string) =>
        id === "user-1"
          ? {
              opencodePassword: "pw",
              selectedProvider: "prov",
              selectedModel: "reasoner",
              thinkingEffort: null,
            }
          : null,
      threadPersona: () => null,
      threadModel: () => state.row,
      setThreadModel: (next: {
        userId: string
        sessionId: string
        providerId: string | null
        modelId: string | null
        effort: string | null
        agent?: string | null
      }) => {
        state.saved.push(next)
        state.row = {
          providerId: next.providerId,
          modelId: next.modelId,
          effort: next.effort,
          agent: next.agent ?? null,
        }
      },
      clearThreadModel: () => {
        state.cleared++
        state.row = null
      },
    } as unknown as Db
    return { useDb, state }
  }

  test("model reads the effective pick and the pinned halves", async () => {
    installManageFetch()
    const pinned = modelDb({
      providerId: "prov",
      modelId: "fast",
      effort: null,
    })
    const res = await manage(
      "/api/threads/w1/model",
      undefined,
      pinned.useDb,
      "GET",
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      model: "prov/fast",
      effort: null,
      stepCap: 512,
      thread: { model: "prov/fast", effort: null, steps: null },
    })
    const plain = modelDb(null)
    const fallback = await manage(
      "/api/threads/w1/model",
      undefined,
      plain.useDb,
      "GET",
    )
    expect(await fallback.json()).toEqual({
      id: "w1",
      model: "prov/reasoner",
      effort: null,
      stepCap: 512,
      thread: { model: null, effort: null, steps: null },
    })
  })

  test("model hot-switches the pick and drops an unsupported carried effort", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    const res = await manage(
      "/api/threads/w1/model",
      { model: "prov/fast" },
      useDb,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      model: "prov/fast",
      effort: null,
      stepCap: 512,
      thread: { model: "prov/fast", effort: null, steps: null },
      effortDropped: "high",
    })
    expect(state.saved).toEqual([
      {
        userId: "user-1",
        sessionId: "w1",
        providerId: "prov",
        modelId: "fast",
        effort: null,
        agent: null,
      },
    ])
  })

  test("model updates one half at a time and clears back to the default", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    const effortOnly = await manage(
      "/api/threads/w1/model",
      { effort: "low" },
      useDb,
    )
    expect(effortOnly.status).toBe(200)
    expect(state.row).toEqual({
      providerId: "prov",
      modelId: "reasoner",
      effort: "low",
      agent: null,
    })
    const cleared = await manage(
      "/api/threads/w1/model",
      { model: null, effort: null },
      useDb,
    )
    expect(cleared.status).toBe(200)
    expect(state.cleared).toBe(1)
    expect(state.row).toBeNull()
    expect(await cleared.json()).toEqual({
      id: "w1",
      model: "prov/reasoner",
      effort: null,
      stepCap: 512,
      thread: { model: null, effort: null, steps: null },
    })
  })

  test("model refuses bad picks and unmanaged threads without storing", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb(null)
    const badEffort = await manage(
      "/api/threads/w1/model",
      { model: "prov/fast", effort: "high" },
      useDb,
    )
    expect(badEffort.status).toBe(400)
    expect(((await badEffort.json()) as { error: string }).error).toMatch(
      /not available on prov\/fast/,
    )
    const unknown = await manage(
      "/api/threads/w1/model",
      { model: "prov/nope" },
      useDb,
    )
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { error: string }).error).toMatch(
      /unknown model "prov\/nope"/,
    )
    expect((await manage("/api/threads/w1/model", {}, useDb)).status).toBe(400)
    expect(
      (await manage("/api/threads/u1/model", { model: "prov/fast" }, useDb))
        .status,
    ).toBe(403)
    expect(state.saved).toHaveLength(0)
    expect(state.cleared).toBe(0)
  })

  test("post can switch the model for its own turn and persists the pick", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "fast",
      effort: null,
    })
    const res = await manage(
      "/api/threads/w1/post",
      { message: "Now the hard part", model: "prov/reasoner", effort: "high" },
      useDb,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      posted: true,
      model: "prov/reasoner",
      effort: "high",
    })
    const prompt = calls.find((call) =>
      call.url.endsWith("/session/w1/prompt_async"),
    )
    const sent = JSON.parse(String(prompt?.init?.body)) as {
      model?: unknown
      variant?: unknown
    }
    expect(sent.model).toEqual({ providerID: "prov", modelID: "reasoner" })
    expect(sent.variant).toBe("high")
    expect(state.row).toEqual({
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: null,
    })
  })

  test("post with a bad switch sends nothing; clearing unpins the model", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "fast",
      effort: null,
    })
    const bad = await manage(
      "/api/threads/w1/post",
      { message: "hi", model: "prov/nope" },
      useDb,
    )
    expect(bad.status).toBe(400)
    expect(calls.some((call) => call.url.includes("prompt_async"))).toBeFalse()
    expect(state.saved).toHaveLength(0)

    const cleared = await manage(
      "/api/threads/w1/post",
      { message: "back to the default", model: null },
      useDb,
    )
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({ id: "w1", posted: true })
    expect(state.cleared).toBe(1)
    const prompt = calls.find((call) =>
      call.url.endsWith("/session/w1/prompt_async"),
    )
    expect(JSON.parse(String(prompt?.init?.body))).not.toHaveProperty("model")
  })

  // A turn as opencode 1.19.6 records it (shape captured from a live
  // server): one assistant message per step, each parented to the user
  // prompt, the last one finishing the turn.
  function turn(
    agent: string,
    steps: number,
    options: { inFlight?: boolean } = {},
  ) {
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
              // the in-flight variant never completes its forced step
              ...(last && options.inFlight
                ? {}
                : { completed: started + 101 + index }),
            },
            ...(last && options.inFlight ? {} : { finish: reason }),
          },
          parts: [
            { type: "step-start" },
            last
              ? { type: "text", text: "MAX STEPS summary: did stuff." }
              : {
                  type: "tool",
                  tool: "glob",
                  state: { status: "completed" },
                },
            ...(last && options.inFlight
              ? []
              : [{ type: "step-finish", reason }]),
          ],
        }
      }),
    ]
  }

  type Pick = {
    providerId: string | null
    modelId: string | null
    effort: string | null
    agent?: string | null
  }

  function cappedDb(row: Pick | null, agentStepCap?: number) {
    return {
      ...db,
      desktop: (id: string) =>
        id === "user-1"
          ? {
              opencodePassword: "pw",
              selectedProvider: "prov",
              selectedModel: "reasoner",
              thinkingEffort: null,
              ...(agentStepCap === undefined ? {} : { agentStepCap }),
            }
          : null,
      threadPersona: () => null,
      threadModel: () => row,
    } as unknown as Db
  }

  const sent = (path = "/session/w1/prompt_async") => {
    // the newest prompt: a test may post several times
    for (let i = calls.length - 1; i >= 0; i--)
      if (calls[i].url.endsWith(path))
        return JSON.parse(String(calls[i].init?.body))
    return null
  }

  test("post --steps unlimited stamps the agent, persists it, and reports the cap (#168)", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb(null)
    const res = await manage(
      "/api/threads/w1/post",
      {
        message: "continue: collect the test receipts",
        steps: "unlimited",
      },
      useDb,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      posted: true,
      steps: "unlimited",
    })
    // the prompt itself carries the binding — opencode reads nothing else
    expect(sent()).toMatchObject({ agent: "build-unlimited" })
    expect(state.row).toEqual({
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build-unlimited",
    })
    expect(state.cleared).toBe(0)
  })

  test("post --steps default returns the thread to the capped agent", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: "build-unlimited",
    })
    const res = await manage(
      "/api/threads/w1/post",
      { message: "short wrap-up", steps: "default" },
      useDb,
    )
    expect(res.status).toBe(200)
    // the receipt echoes the pick the turn ran with, like any switch
    expect(await res.json()).toEqual({
      id: "w1",
      posted: true,
      model: "prov/reasoner",
      effort: "high",
      steps: 512,
    })
    expect(sent()).toMatchObject({
      agent: "build",
      model: { providerID: "prov", modelID: "reasoner" },
      variant: "high",
    })
    // explicit, not merely cleared: the session was created unlimited
    expect(state.row).toEqual({
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: "build",
    })
  })

  test("a steps switch composes with a model switch on the same post", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb(null)
    const res = await manage(
      "/api/threads/w1/post",
      {
        message: "now the hard part",
        model: "prov/reasoner",
        effort: "high",
        steps: "unlimited",
      },
      useDb,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "w1",
      posted: true,
      model: "prov/reasoner",
      effort: "high",
      steps: "unlimited",
    })
    expect(sent()).toMatchObject({
      agent: "build-unlimited",
      model: { providerID: "prov", modelID: "reasoner" },
      variant: "high",
    })
    expect(state.row).toEqual({
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: "build-unlimited",
    })
  })

  test("a post without --steps re-applies the stored agent on every prompt (#168)", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const bound = modelDb({
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build-unlimited",
    })
    const unlimited = await manage(
      "/api/threads/w1/post",
      { message: "continue" },
      bound.useDb,
    )
    expect(await unlimited.json()).toEqual({ id: "w1", posted: true })
    expect(sent()).toMatchObject({ agent: "build-unlimited" })
    expect(bound.state.row?.agent).toBe("build-unlimited")

    const capped = modelDb({
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build",
    })
    await manage("/api/threads/w1/post", { message: "continue" }, capped.useDb)
    expect(sent()).toMatchObject({ agent: "build" })

    // never bound: no agent is stamped, exactly as before
    const plain = modelDb(null)
    await manage("/api/threads/w1/post", { message: "continue" }, plain.useDb)
    expect(sent()).not.toHaveProperty("agent")
  })

  test("a failed post leaves the previous binding untouched", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const answering = globalThis.fetch
    globalThis.fetch = (async (url, init) =>
      String(url).endsWith("/prompt_async")
        ? new Response("nope", { status: 500 })
        : answering(url, init)) as typeof fetch
    const { useDb, state } = modelDb(null)
    const res = await manage(
      "/api/threads/w1/post",
      {
        message: "continue",
        steps: "unlimited",
      },
      useDb,
    )
    expect(res.status).toBe(502)
    expect(state.saved).toHaveLength(0)
    expect(state.row).toBeNull()
  })

  test("post refuses steps values other than unlimited and default", async () => {
    installManageFetch()
    const { useDb, state } = modelDb(null)
    for (const bad of ["512", 10, "none", true]) {
      const res = await manage(
        "/api/threads/w1/post",
        { message: "hi", steps: bad },
        useDb,
      )
      expect(res.status).toBe(400)
    }
    expect(calls.some((call) => call.url.endsWith("prompt_async"))).toBeFalse()
    expect(state.saved).toHaveLength(0)
  })

  test("post --at cannot switch steps, like the model", async () => {
    installManageFetch()
    const real = deferredDb()
    try {
      const res = await manage(
        "/api/threads/w1/post",
        {
          message: "continue",
          at: new Date(Date.now() + 3_600_000).toISOString(),
          steps: "unlimited",
        },
        real,
      )
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: "at_model_switch" })
      // Refused before anything is scheduled or sent; the switch belongs
      // on `ob-thread model` first, and the deferred prompt re-applies it.
      expect(real.cronJobs("user-1")).toEqual([])
      expect(
        calls.some((call) => call.url.endsWith("prompt_async")),
      ).toBeFalse()
    } finally {
      real.close()
    }
  })

  test("model --steps switches the binding without posting (#168)", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "fast",
      effort: null,
    })
    const unlimited = await manage(
      "/api/threads/w1/model",
      { steps: "unlimited" },
      useDb,
    )
    expect(unlimited.status).toBe(200)
    expect(await unlimited.json()).toEqual({
      id: "w1",
      model: "prov/fast",
      effort: null,
      stepCap: "unlimited",
      thread: { model: "prov/fast", effort: null, steps: "unlimited" },
    })
    expect(state.row).toEqual({
      providerId: "prov",
      modelId: "fast",
      effort: null,
      agent: "build-unlimited",
    })
    // nothing was posted: the switch applies to the thread's next turn
    expect(calls.some((call) => call.url.endsWith("prompt_async"))).toBeFalse()

    const capped = await manage(
      "/api/threads/w1/model",
      { steps: "default" },
      useDb,
    )
    expect(await capped.json()).toEqual({
      id: "w1",
      model: "prov/fast",
      effort: null,
      stepCap: 512,
      thread: { model: "prov/fast", effort: null, steps: "default" },
    })
    expect(state.row?.agent).toBe("build")

    // read back: the effective cap and the pinned binding
    const read = await manage("/api/threads/w1/model", undefined, useDb, "GET")
    expect(await read.json()).toMatchObject({ stepCap: 512 })
  })

  test("model --steps reports the user's own cap, not always 512", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const useDb = cappedDb(
      { providerId: null, modelId: null, effort: null, agent: "build" },
      1024,
    )
    const res = await manage("/api/threads/w1/model", undefined, useDb, "GET")
    expect(await res.json()).toMatchObject({
      stepCap: 1024,
      thread: { steps: "default" },
    })
  })

  test("a steps-only switch does not re-validate the stored model", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    // The stored model left the provider list since the pick was saved. A
    // model switch would be refused; lifting the cap must not be held
    // hostage to it — every prompt already carried that pick.
    const { useDb, state } = modelDb({
      providerId: "prov",
      modelId: "gone",
      effort: null,
    })
    const res = await manage(
      "/api/threads/w1/model",
      { steps: "unlimited" },
      useDb,
    )
    expect(res.status).toBe(200)
    expect(state.row).toEqual({
      providerId: "prov",
      modelId: "gone",
      effort: null,
      agent: "build-unlimited",
    })
  })

  test("model refuses a bad steps value and stores nothing", async () => {
    installManageFetch()
    const { useDb, state } = modelDb(null)
    const res = await manage("/api/threads/w1/model", { steps: 512 }, useDb)
    expect(res.status).toBe(400)
    expect(state.saved).toHaveLength(0)
  })

  test("an agent-only binding is a row of its own", async () => {
    clearModelVariants("user-1")
    installManageFetch()
    const { useDb, state } = modelDb(null)
    await manage("/api/threads/w1/model", { steps: "unlimited" }, useDb)
    expect(state.saved).toEqual([
      {
        userId: "user-1",
        sessionId: "w1",
        providerId: null,
        modelId: null,
        effort: null,
        agent: "build-unlimited",
      },
    ])
  })

  test("status reports the cap the thread runs under (#168)", async () => {
    installManageFetch({ w1: turn("build-unlimited", 1) })
    statuses = {}
    const unlimited = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(
        {
          providerId: null,
          modelId: null,
          effort: null,
          agent: "build-unlimited",
        },
        1024,
      ),
      "GET",
    )
    expect(await unlimited.json()).toMatchObject({
      state: "idle",
      stepCap: "unlimited",
    })
    const capped = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb({ providerId: null, modelId: null, effort: null }, 1024),
      "GET",
    )
    expect(await capped.json()).toMatchObject({ state: "idle", stepCap: 1024 })
    // a busy thread carries the cap too
    statuses = { w1: { type: "busy" } }
    const busy = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null),
      "GET",
    )
    expect(await busy.json()).toEqual({
      id: "w1",
      running: true,
      state: "busy",
      stepCap: 512,
    })
  })

  test("a turn that ran to the step cap is reported structurally, not guessed (#168)", async () => {
    // opencode forces one text-only step at the cap and records finish
    // "stop" with no error, so the cut turn reads as a clean `done`. The
    // measurable trace is the turn's step count reaching the cap.
    installManageFetch({ w1: turn("build", 3) })
    statuses = {}
    const cut = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    const body = (await cut.json()) as Record<string, unknown>
    expect(body.state).toBe("idle")
    expect(body.stepCapReached).toBe(true)
    expect(body.steps).toBe(3)
    // one step short of the cap: an ordinary finished turn, no claim
    installManageFetch({ w1: turn("build", 2) })
    const short = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    const shortBody = await short.json()
    expect(shortBody).toMatchObject({ state: "idle" })
    expect(shortBody).not.toHaveProperty("stepCapReached")
  })

  test("what ran beats what was stored for the step-cap check", async () => {
    statuses = {}
    // An unlimited turn cannot reach a cap, however long it ran — even when
    // the stored binding was never written (the pre-#168 shape).
    installManageFetch({ w1: turn("build-unlimited", 5) })
    const ranUnlimited = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    expect(await ranUnlimited.json()).not.toHaveProperty("stepCapReached")
    // A member started unlimited before the binding was stored ran on the
    // capped agent in fact: its messages say so, and the cut is reported.
    installManageFetch({ w1: turn("build", 5) })
    const ranCapped = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(
        {
          providerId: null,
          modelId: null,
          effort: null,
          agent: "build-unlimited",
        },
        3,
      ),
      "GET",
    )
    expect(await ranCapped.json()).toMatchObject({
      stepCap: "unlimited",
      stepCapReached: true,
    })
    // A plugin agent has a limit of its own: nothing to claim.
    installManageFetch({ w1: turn("researcher", 5) })
    const other = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    expect(await other.json()).not.toHaveProperty("stepCapReached")
  })

  test("a step-cap turn in flight is not judged", async () => {
    // The forced step is still running: the count already equals the cap
    // but the turn has not ended. Only finished turns are read.
    installManageFetch({ w1: turn("build", 3, { inFlight: true }) })
    statuses = {}
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body.running).toBe(true)
    expect(body.state).toBe("starting")
    expect(body).not.toHaveProperty("stepCapReached")
    // and a hung one — unfinished, and past the starting grace — is not
    // read as a cut either
    installManageFetch({
      w1: turn("build", 3, { inFlight: true }).map((row, index, all) =>
        index === all.length - 1
          ? { ...row, info: { ...row.info, time: { created: 1 } } }
          : row,
      ) as unknown[],
    })
    const hung = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    const hungBody = (await hung.json()) as Record<string, unknown>
    expect(hungBody.state).toBe("stalled")
    expect(hungBody).not.toHaveProperty("stepCapReached")
  })

  test("a stalled member's owned jobs are named when the desktop answers (#168)", async () => {
    installManageFetch({
      w1: [
        {
          info: { role: "user", time: { created: 1 } },
          parts: [{ type: "text", text: "go" }],
        },
      ],
    })
    statuses = {}
    processList = JSON.stringify([
      {
        id: "p-0a000000",
        name: "integration-tests",
        session: "w1",
        pid: 4242,
        cmd: "bun test",
      },
      {
        id: "p-0b000000",
        name: "someone-elses",
        session: "ses_other",
        pid: 4243,
        cmd: "bun test",
      },
      { id: "bad", name: "dropped", session: "w1", pid: 1 },
    ])
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      managedDb(),
      "GET",
    )
    expect(await res.json()).toMatchObject({
      state: "stalled",
      processes: [
        { id: "p-0a000000", name: "integration-tests", state: "running" },
      ],
    })
    expect(
      execArgs.some((args) => args[0] === "/usr/local/bin/ob-process"),
    ).toBe(true)
  })

  test("owned jobs are absent when the desktop cannot answer, and on a clean finish", async () => {
    installManageFetch({ w1: turn("build", 1) })
    statuses = {}
    // a clean finish: nothing to collect, and no desktop round trip at all
    const clean = await manage(
      "/api/threads/w1/status",
      undefined,
      managedDb(),
      "GET",
    )
    expect(await clean.json()).not.toHaveProperty("processes")
    expect(
      execArgs.some((args) => args[0] === "/usr/local/bin/ob-process"),
    ).toBeFalse()
    // a stall, but the desktop does not answer (no ob-process, or a
    // saturated exec): absent means unknown, never "none running"
    installManageFetch({
      w1: [
        {
          info: { role: "user", time: { created: Date.now() - 600_000 } },
          parts: [],
        },
      ],
    })
    const silent = await manage(
      "/api/threads/w1/status",
      undefined,
      managedDb(),
      "GET",
    )
    const silentBody = await silent.json()
    expect(silentBody).toMatchObject({ state: "stalled" })
    expect(silentBody).not.toHaveProperty("processes")
  })

  test("a step-cap cut surfaces owned jobs like a stall does", async () => {
    installManageFetch({ w1: turn("build", 3) })
    statuses = {}
    processList = "[]"
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      cappedDb(null, 3),
      "GET",
    )
    // the lookup answered and found none: an empty list is a real answer
    expect(await res.json()).toMatchObject({
      stepCapReached: true,
      processes: [],
    })
  })

  test('a listing that cannot be read is unknown, never "none running"', async () => {
    installManageFetch({
      w1: [
        {
          info: { role: "user", time: { created: Date.now() - 600_000 } },
          parts: [],
        },
      ],
    })
    statuses = {}
    // The command answered, but not with its listing: an older image's
    // text, a truncated answer, an object where the array should be.
    for (const text of ["ob-process: list: command failed", '[{"id":', "{}"]) {
      processList = text
      const res = await manage(
        "/api/threads/w1/status",
        undefined,
        managedDb(),
        "GET",
      )
      const body = await res.json()
      expect(body, text).toMatchObject({ state: "stalled" })
      expect(body, text).not.toHaveProperty("processes")
    }
  })

  test("jobs started without --session are counted, never folded into none (#168)", async () => {
    installManageFetch({
      // a prompt ten minutes old and nothing answered: a stalled turn
      w1: [
        {
          info: { role: "user", time: { created: Date.now() - 600_000 } },
          parts: [],
        },
      ],
    })
    statuses = {}
    processList = JSON.stringify([
      {
        id: "p-0c000000",
        name: "orphan",
        session: "unknown",
        pid: 9,
        cmd: "x",
      },
    ])
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      managedDb(),
      "GET",
    )
    const body = await res.json()
    expect(body).toMatchObject({ state: "stalled", processes: [] })
    expect(body.unattributedProcesses).toBe(1)
    // nothing unattributed: the count is not there at all
    processList = "[]"
    const clean = await manage(
      "/api/threads/w1/status",
      undefined,
      managedDb(),
      "GET",
    )
    const cleanBody = await clean.json()
    expect(cleanBody).toMatchObject({ processes: [] })
    expect(cleanBody).not.toHaveProperty("unattributedProcesses")
  })

  test("the owned-jobs lookup bounds the exec client itself", async () => {
    installManageFetch({
      // a prompt ten minutes old and nothing answered: a stalled turn
      w1: [
        {
          info: { role: "user", time: { created: Date.now() - 600_000 } },
          parts: [],
        },
      ],
    })
    statuses = {}
    processList = "[]"
    await manage("/api/threads/w1/status", undefined, managedDb(), "GET")
    const index = execArgs.findIndex(
      (args) => args[0] === "/usr/local/bin/ob-process",
    )
    expect(index).toBeGreaterThanOrEqual(0)
    // slightly above the 4 s wait: a saturated desktop keeps no hanging
    // `docker exec` behind the race
    expect(execTimeouts[index]).toBeGreaterThan(4_000)
    expect(execTimeouts[index]).toBeLessThanOrEqual(6_000)
  }, 20_000)

  test("a lookup that never answers is absent within the budget, not a hang", async () => {
    installManageFetch({
      // a prompt ten minutes old and nothing answered: a stalled turn
      w1: [
        {
          info: { role: "user", time: { created: Date.now() - 600_000 } },
          parts: [],
        },
      ],
    })
    statuses = {}
    hangProcessList = true
    const started = Date.now()
    const res = await manage(
      "/api/threads/w1/status",
      undefined,
      managedDb(),
      "GET",
    )
    // the 4 s budget, with slack for a loaded machine
    expect(Date.now() - started).toBeLessThan(8_000)
    const body = await res.json()
    expect(body).toMatchObject({ state: "stalled" })
    expect(body).not.toHaveProperty("processes")
    expect(body).not.toHaveProperty("unattributedProcesses")
  }, 20_000)

  test("sandbox threads cannot switch steps: the profile sets the limit", async () => {
    installManageFetch()
    const sandbox = Object.assign(managedDb(["p1"]), {
      sandboxBySession: (id: string) =>
        id === "p1" ? { id: "sbx", userId: "user-1", state: "running" } : null,
    }) as Db
    const res = await manage(
      "/api/threads/p1/model",
      { steps: "unlimited" },
      sandbox,
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "sandbox threads cannot switch model, effort, or steps",
    })
    // a sandbox status carries no desktop step cap
    const status = await manage(
      "/api/threads/p1/status",
      undefined,
      sandbox,
      "GET",
    )
    expect(await status.json()).not.toHaveProperty("stepCap")
  })

  test("post validates the message and refuses unmanaged threads", async () => {
    installManageFetch()
    expect((await manage("/api/threads/p1/post", {})).status).toBe(400)
    expect((await manage("/api/threads/p1/post", { message: "" })).status).toBe(
      400,
    )
    expect(
      (await manage("/api/threads/u1/post", { message: "hi" })).status,
    ).toBe(403)
    expect(calls.some((call) => call.url.includes("prompt_async"))).toBeFalse()
  })

  test("manage routes report a sleeping desktop before any call", async () => {
    installManageFetch()
    phase = "sleeping"
    expect((await manage("/api/threads/w1/stop")).status).toBe(409)
    expect(
      (await manage("/api/threads/w1/post", { message: "hi" })).status,
    ).toBe(409)
    expect(calls).toHaveLength(0)
  })

  function read(path: string, useDb: Db = managedDb(["p1"])) {
    return handleOpencodeRead(
      new Request(`http://control${path}`),
      new URL(`http://control${path}`),
      useDb,
      agent,
    )
  }

  test("read returns trimmed messages for a worker thread", async () => {
    installManageFetch({
      w1: [
        { info: { role: "user" }, parts: [{ type: "text", text: "go" }] },
        {
          info: { role: "assistant" },
          parts: [
            { type: "text", text: "done" },
            { type: "tool", state: { output: "x".repeat(9000) } },
          ],
        },
      ],
    })
    const res = await read("/api/opencode/session/w1/message")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      info?: { role?: string }
      parts?: { type: string; state?: { output?: string } }[]
    }[]
    expect(body).toHaveLength(2)
    expect(body[0]?.info?.role).toBe("user")
    const tool = body[1]?.parts?.find((part) => part.type === "tool")
    expect(tool?.state?.output).toContain("[truncated —")
    const upstream = calls.find((call) =>
      call.url.endsWith("/session/w1/message"),
    )
    expect(upstream).toBeDefined()
  })

  test("read pages with limit/before and never forwards them upstream", async () => {
    installManageFetch({
      w1: Array.from({ length: 6 }, (_, i) => ({
        info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
        parts: [{ type: "text", text: `t${i}` }],
      })),
    })
    const tail = await read("/api/opencode/session/w1/message?limit=2")
    expect(tail.status).toBe(200)
    const tailBody = (await tail.json()) as {
      messages: { info: { id: string } }[]
      total: number
      hasMore: boolean
      nextBefore: string | null
      startUserCount: number
    }
    expect(tailBody.messages.map((row) => row.info.id)).toEqual(["m4", "m5"])
    expect(tailBody.total).toBe(6)
    expect(tailBody.hasMore).toBe(true)
    expect(tailBody.nextBefore).toBe("m4")
    expect(tailBody.startUserCount).toBe(2)
    const older = await read(
      "/api/opencode/session/w1/message?limit=2&before=m4",
    )
    const olderBody = (await older.json()) as {
      messages: { info: { id: string } }[]
      nextBefore: string | null
    }
    expect(olderBody.messages.map((row) => row.info.id)).toEqual(["m2", "m3"])
    expect(olderBody.nextBefore).toBe("m2")
    const stale = await read("/api/opencode/session/w1/message?before=gone")
    expect(stale.status).toBe(400)
    expect(
      calls
        .filter((call) => call.url.includes("/message"))
        .every((call) => !call.url.includes("limit=")),
    ).toBe(true)
  })

  test("read serves the compact activity view and keeps the legacy array without it (#200)", async () => {
    installManageFetch({
      w1: [
        {
          info: { role: "user", time: { created: 1000 } },
          parts: [
            {
              type: "text",
              synthetic: true,
              text: "<openviking-context>profile, skills…</openviking-context>",
            },
            { type: "text", text: "do the job" },
          ],
        },
        {
          info: { role: "assistant", summary: true },
          parts: [{ type: "text", text: "compaction summary" }],
        },
        {
          info: { role: "assistant", time: { created: 2000 } },
          parts: [
            {
              type: "tool",
              tool: "bash",
              state: {
                status: "completed",
                title: "bun test",
                time: { start: 2000, end: 2400 },
                input: { command: "bun test" },
              },
            },
          ],
        },
        {
          info: { role: "assistant", time: { created: 3000 } },
          parts: [
            {
              type: "tool",
              tool: "write",
              state: {
                status: "error",
                title: "out.csv",
                time: { start: 3000, end: 3050 },
                input: { filePath: "/home/agent/workspace/out.csv" },
                error: "disk full",
              },
            },
          ],
        },
      ],
    })
    const activity = await read(
      "/api/opencode/session/w1/message?view=activity&limit=3",
    )
    expect(activity.status).toBe(200)
    expect(await activity.json()).toEqual({
      rows: [
        {
          at: 2000,
          tool: "bash",
          title: "bun test",
          status: "completed",
          ms: 400,
        },
        {
          at: 3000,
          tool: "write",
          title: "out.csv",
          status: "error",
          ms: 50,
          paths: ["/home/agent/workspace/out.csv"],
          error: "disk full",
        },
      ],
      elided: { synthetic: 0, toolOnly: 2, summary: 1 },
      total: 4,
      scanned: 3,
      dropped: 0,
    })
    // Without a limit the window is the default 40 messages.
    const whole = await read("/api/opencode/session/w1/message?view=activity")
    expect(((await whole.json()) as { scanned: number }).scanned).toBe(4)
    // No view keeps the plain-array contract `ob-thread read` is built on.
    const legacy = await read("/api/opencode/session/w1/message")
    expect(legacy.status).toBe(200)
    expect(await legacy.json()).toHaveLength(4)
    // A misspelled view is a 400, never a silent full transcript.
    const unknown = await read("/api/opencode/session/w1/message?view=bogus")
    expect(unknown.status).toBe(400)
    expect(
      calls
        .filter((call) => call.url.includes("/message"))
        .every((call) => !/[?&]view=/.test(call.url)),
    ).toBe(true)
  })

  test("read refuses plain chats, cron jobs, and unknown ids", async () => {
    installManageFetch()
    expect((await read("/api/opencode/session/u1/message")).status).toBe(403)
    expect((await read("/api/opencode/session/c1/message")).status).toBe(403)
    expect((await read("/api/opencode/session/missing/message")).status).toBe(
      404,
    )
  })

  test("read allows a persona-bound thread and reports upstream failures", async () => {
    installManageFetch({
      p1: [{ info: { role: "user" }, parts: [{ type: "text", text: "hi" }] }],
    })
    const ok = await read("/api/opencode/session/p1/message")
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as unknown[]).length).toBe(1)
    const bad = await read("/api/opencode/session/w1/message")
    expect(bad.status).toBe(502)
  })

  test("isOpencodeReadRequest matches only the agent message read", () => {
    expect(
      isOpencodeReadRequest("/api/opencode/session/s1/message", "GET"),
    ).toBe(true)
    expect(
      isOpencodeReadRequest("/api/opencode/session/s1/message", "POST"),
    ).toBe(false)
    expect(isOpencodeReadRequest("/api/opencode/session/s1", "GET")).toBe(false)
    expect(
      isOpencodeReadRequest("/api/opencode/session/s1/prompt", "GET"),
    ).toBe(false)
    expect(isOpencodeReadRequest("/api/opencode/session", "GET")).toBe(false)
  })
})
