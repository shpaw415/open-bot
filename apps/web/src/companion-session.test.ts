import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "https://dashboard.test/chat" })
const { startCompanion, companionTools } = await import("./companion-session")

const originalFetch = globalThis.fetch

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  jest.useRealTimers()
})

afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

const availability = {
  available: true,
  billing: "subscription" as const,
  creditsPerMinute: 10,
  maxDurationSeconds: 300,
  personality: "Laya",
  voice: "Ara",
  language: "fr" as const,
}

function createHarness(overrides: Partial<Parameters<typeof startCompanion>[0]> = {}) {
  const notices: string[] = []
  const events: [string, unknown][] = []
  const liveStates: boolean[] = []
  const onLive = (e: Event) => liveStates.push(Boolean((e as CustomEvent).detail))
  window.addEventListener("ob-companion-live", onLive)

  let realtimeOpts!: Parameters<typeof import("./companion-realtime").startRealtime>[0]
  const realtimeControls = {
    stop: mock(),
    mute: mock(),
    interrupt: mock(),
    notify: mock((text: string) => notices.push(text)),
  }
  const tourCalls: [string, Record<string, unknown>][] = []
  const tourImpl = mock(async (name: string, args: Record<string, unknown>) => {
    tourCalls.push([name, args])
    if (name === "tour_start") return { ok: true, tourId: args.id, stepId: "step1", visible: true }
    if (name === "dashboard_highlight") return { ok: true, tourId: `target.${args.target}`, visible: true }
    return { ok: true, targets: [{ id: "job.new" }], tours: [] }
  })
  const confirm = mock(async (_name: string, _desc: string) => true)

  const session = startCompanion(
    {
      availability,
      tools: true,
      maxDurationSeconds: 180,
      threadId: "ses_selected",
      emit: (type, data) => events.push([type, data]),
      confirm,
      ...overrides,
    },
    {
      realtime: (opts) => {
        realtimeOpts = opts
        return realtimeControls
      },
      tour: tourImpl as unknown as typeof import("./companion-tours").tourTool,
    },
  )

  return {
    session,
    realtimeOpts,
    realtimeControls,
    tourCalls,
    notices,
    events,
    liveStates,
    confirm,
    cleanup() {
      session.stop()
      window.removeEventListener("ob-companion-live", onLive)
    },
  }
}

test("voice agent delegates tour_create, batch-polls via agent_list, notifies on completion, triggers tour_start and streams dashboard events", async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = []
  let listCount = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    requests.push({ url, body })
    if (url === "/api/companion/tasks" && body.name === "tour_create") {
      return Response.json({ taskId: "task-1", threadId: "ses_comp", status: "running" })
    }
    if (url === "/api/companion/tasks" && body.name === "agent_list") {
      listCount++
      return Response.json({
        tasks: [{ taskId: "task-1", threadId: "ses_comp", status: listCount === 1 ? "running" : "done" }],
      })
    }
    if (url === "/api/companion/tasks" && body.name === "agent_result") {
      return Response.json({
        taskId: "task-1",
        threadId: "ses_comp",
        status: "done",
        tourId: "personal.automation-button",
        text: "I created a tour showing the automation button.",
      })
    }
    if (url === "/api/plugins/interactions") {
      return Response.json({ ok: true, requestId: "req-1" })
    }
    return Response.json({ ok: true })
  }) as unknown as typeof fetch

  const h = createHarness()
  try {
    expect(h.realtimeOpts.url).toBe("wss://dashboard.test/api/companion/ws?billing=subscription&rate=10&maxDurationSeconds=180&tools=1&thread=1")
    const navTool = (h.realtimeOpts.tools as { name: string; description: string }[]).find(t => t.name === "dashboard_navigate")!
    expect(navTool.description).toContain("/config/chat")
    expect(navTool.description).not.toContain("/config/account")
    expect(navTool.description).not.toMatch(/\/config\)/)

    h.realtimeOpts.emit("ready")
    expect(h.liveStates).toEqual([true])

    // Read-only search runs immediately without asking for confirmation.
    const search = await h.realtimeOpts.call("tour_search", { query: "automation" })
    expect(search).toMatchObject({ ok: true })
    expect(h.confirm).not.toHaveBeenCalled()

    // Delegating personalized tour creation requires confirmation and starts polling.
    const created = await h.realtimeOpts.call("tour_create", { message: "Show how to create an automation" })
    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(created).toMatchObject({ taskId: "task-1", status: "running" })
    expect(h.events.filter(([t]) => t === "task")).toHaveLength(1)

    // First poll still running -> no duplicate task emit and no completion notice.
    jest.advanceTimersByTime(3000)
    await Promise.resolve()
    await Promise.resolve()
    expect(h.notices).toHaveLength(0)
    expect(h.events.filter(([t]) => t === "task")).toHaveLength(1)

    // Second poll sees transition to done -> fetches agent_result once and notifies voice agent.
    jest.advanceTimersByTime(3000)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toContain("personal.automation-button")
    expect(h.events.some(([t, d]) => t === "task" && (d as { status: string; threadId?: string }).status === "done" && (d as { threadId?: string }).threadId === "ses_comp")).toBe(true)

    // modal_open happy path (approved -> posts to /api/plugins/interactions).
    const modal = await h.realtimeOpts.call("modal_open", { pluginId: "notes", id: "briefing", data: { count: 2 } })
    expect(modal).toEqual({ ok: true, requestId: "req-1" })
    expect(requests.at(-1)).toEqual({
      url: "/api/plugins/interactions",
      body: { op: "open", pluginId: "notes", id: "briefing", data: { count: 2 } },
    })

    // Voice agent starts the validated tour and receives confirmed dashboard tour events.
    const started = await h.realtimeOpts.call("tour_start", { id: "personal.automation-button" })
    expect(started).toMatchObject({ ok: true, tourId: "personal.automation-button" })
    window.dispatchEvent(new CustomEvent("ob-companion-tour", {
      detail: { type: "tour.started", tourId: "personal.automation-button", stepId: "step1", title: "Automations", description: "Click New" },
    }))
    window.dispatchEvent(new CustomEvent("ob-companion-tour", {
      detail: { type: "tour.step.visible", tourId: "personal.automation-button", stepId: "step1", title: "Automations", description: "Click New" },
    }))
    window.dispatchEvent(new CustomEvent("ob-companion-tour", {
      detail: { type: "tour.target.missing", tourId: "personal.automation-button", stepId: "step2", title: "Save", description: "Click Save" },
    }))
    window.dispatchEvent(new CustomEvent("ob-companion-tour", {
      detail: { type: "tour.completed", tourId: "personal.automation-button", stepId: "step2", title: "Save", description: "Done" },
    }))
    expect(h.notices.slice(1)).toEqual([
      '[Dashboard confirmed] Tour "personal.automation-button" started at step "step1" (Automations).',
      '[Dashboard confirmed] Highlight is now visible for step "step1" (Automations). Guidance: Click New',
      '[Dashboard event] The target for step "step2" (Save) is not visible on the page right now. Adapt and help the user.',
      '[Dashboard confirmed] The user completed the entire tour "personal.automation-button".',
    ])

    h.session.stop()
    expect(h.liveStates).toEqual([true, false])
    window.dispatchEvent(new CustomEvent("ob-companion-tour", {
      detail: { type: "tour.stopped", tourId: "personal.automation-button", stepId: "step2", title: "Save", description: "" },
    }))
    expect(h.notices).toHaveLength(5)
  } finally {
    h.cleanup()
  }
})

test("read-only thread works without tools; plugin calls disable all tools/threads; sensitive denials block execution", async () => {
  const sentBodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body ?? "{}")))
    return Response.json({ ok: true, text: "user: hi" })
  }) as unknown as typeof fetch

  // 1. Read-only thread without general tools: thread_context/summary work, agent_ask/thread_message blocked.
  const readOnly = createHarness({ tools: false, threadId: "ses_selected" })
  try {
    expect(readOnly.realtimeOpts.url).toBe("wss://dashboard.test/api/companion/ws?billing=subscription&rate=10&maxDurationSeconds=180&thread=1")
    expect((readOnly.realtimeOpts.tools as { name: string }[]).map(t => t.name)).toEqual(["thread_context", "thread_summary"])
    await readOnly.realtimeOpts.call("thread_context", { threadId: "ses_other" })
    expect(sentBodies).toEqual([{ name: "thread_context", args: {}, threadId: "ses_selected" }])
    expect(await readOnly.realtimeOpts.call("agent_ask", { message: "nope" })).toEqual({ ok: false, error: "tools_disabled" })
    expect(await readOnly.realtimeOpts.call("thread_message", { message: "nope" })).toEqual({ ok: false, error: "tools_disabled" })
  } finally {
    readOnly.cleanup()
  }

  // 2. Plugin call NEVER enables tools or thread access even if passed.
  const pluginCall = createHarness({ pluginId: "notes", tools: true, threadId: "ses_selected" })
  try {
    expect(pluginCall.realtimeOpts.url).toBe("wss://dashboard.test/api/companion/ws?billing=subscription&rate=10&maxDurationSeconds=180&pluginId=notes")
    expect(pluginCall.realtimeOpts.tools).toEqual([])
    expect(await pluginCall.realtimeOpts.call("thread_context", {})).toEqual({ ok: false, error: "thread_not_shared" })
    expect(await pluginCall.realtimeOpts.call("memory_recall", { query: "secret" })).toEqual({ ok: false, error: "tools_disabled" })
  } finally {
    pluginCall.cleanup()
  }

  // 3. Denied sensitive tools never issue requests.
  sentBodies.length = 0
  const denied = createHarness({ confirm: mock(async () => false) })
  try {
    for (const [name, args] of [
      ["agent_ask", { message: "Check my inbox" }],
      ["thread_message", { message: "Hello" }],
      ["memory_remember", { fact: "Likes tea" }],
      ["modal_open", { pluginId: "notes", id: "briefing" }],
      ["agent_cancel", { taskId: "t1" }],
    ] as const) {
      expect(await denied.realtimeOpts.call(name, { ...args })).toEqual({ ok: false, error: "denied_by_user" })
    }
    expect(sentBodies).toHaveLength(0)
  } finally {
    denied.cleanup()
  }

  expect(companionTools(false, false)).toEqual([])
  expect(companionTools(true, false).some(t => t.name === "thread_context")).toBe(false)
})
