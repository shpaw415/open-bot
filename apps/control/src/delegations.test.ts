import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { Db, ThreadQueueItem } from "@open-bot/db"

import { reviewReplayErrors } from "./cli-bridge/providers"
import * as docker from "./docker"

let phase: "running" | "sleeping" = "running"

// A process-wide Docker replacement also changes the imports of unrelated
// council tests. Scope just the three desktop probes to each test.
function mockDesktop() {
  return [
    spyOn(docker, "desktopDeathInfo").mockResolvedValue(null),
    spyOn(docker, "desktopPhase").mockImplementation(async () => phase),
    spyOn(docker, "endpoint").mockResolvedValue("http://opencode:4096"),
  ]
}
let desktopSpies: ReturnType<typeof mockDesktop>

const {
  DEFERRED_POST_MARGIN_MS,
  councilClosed,
  deferredRelaunchAt,
  deferredRelaunchLine,
  formatHolderWake,
  dispatchDelegationWakes,
  eventSessionId,
  handleDelegationIdle,
  handleDelegations,
  isDelegationsPath,
  lastAssistantText,
  lastTurnEnd,
  providerResetAt,
  recordDelegation,
  resolveDelegationCreator,
  wakeableSessionRow,
} = await import("./delegations")
const { emittedAtOf, emittedAtSentence, isInternalPrompt } = await import(
  "./internal-prompt"
)
const { staleWakeLine } = await import("./stale-wake")

type WatchRow = {
  id: string
  userId: string
  kind: "council" | "persona"
  creatorSessionId: string
  subjectSessionId: string
  councilId: string | null
  createdAt: number
  wokenAt: number | null
  pending: boolean
}

function fakeDb() {
  const watches: WatchRow[] = []
  const councils: { id: string; userId: string; name: string }[] = []
  const queue: ThreadQueueItem[] = []
  const settings = new Map<string, string>()
  const db = {
    getSetting: (key: string) => settings.get(key) ?? null,
    enqueueThreadMessage: (row: Omit<ThreadQueueItem, "seq">) => {
      const item = { ...row, seq: queue.length + 1 }
      queue.push(item)
      return item
    },
    desktop: (id: string) =>
      id === "user-1" ? { opencodePassword: "pw" } : null,
    createDelegationWatch: (row: WatchRow) => {
      watches.push({ ...row })
    },
    delegationWatchesBySubject: (userId: string, sessionId: string) =>
      watches.filter(
        (row) => row.userId === userId && row.subjectSessionId === sessionId,
      ),
    delegationWatchesByCreator: (userId: string, creator: string) =>
      watches.filter(
        (row) => row.userId === userId && row.creatorSessionId === creator,
      ),
    delegationWatchesByCouncil: (userId: string, councilId: string) =>
      watches.filter(
        (row) => row.userId === userId && row.councilId === councilId,
      ),
    delegationWatchesAll: (userId: string) =>
      watches.filter((row) => row.userId === userId),
    pendingDelegationWatches: (userId: string, creator: string) =>
      watches.filter(
        (row) =>
          row.userId === userId &&
          row.creatorSessionId === creator &&
          row.pending,
      ),
    markDelegationsWoken: (userId: string, ids: string[], at: number) => {
      for (const row of watches) {
        if (row.userId === userId && ids.includes(row.id)) {
          row.wokenAt = at
          row.pending = false
        }
      }
    },
    markDelegationsPending: (userId: string, ids: string[]) => {
      for (const row of watches) {
        if (row.userId === userId && ids.includes(row.id)) row.pending = true
      }
    },
    rearmDelegation: (userId: string, sessionId: string) => {
      for (const row of watches) {
        if (
          row.userId === userId &&
          row.subjectSessionId === sessionId &&
          (row.wokenAt !== null || row.pending)
        ) {
          row.wokenAt = null
          row.pending = false
        }
      }
    },
    councilById: (id: string, userId: string) =>
      councils.find((row) => row.id === id && row.userId === userId) ?? null,
    // Queue surface the wake provenance reads/writes (#238/#239/#255).
    threadQueueHeadId: (userId: string, sessionId: string) =>
      queue.find((row) => row.userId === userId && row.sessionId === sessionId)
        ?.id ?? null,
    threadQueue: (userId: string, sessionId: string) =>
      queue.filter(
        (row) => row.userId === userId && row.sessionId === sessionId,
      ),
    deleteThreadQueueItem: (userId: string, id: string) => {
      const index = queue.findIndex(
        (row) => row.userId === userId && row.id === id,
      )
      if (index >= 0) queue.splice(index, 1)
    },
    councilMembers: (userId: string, councilId: string) =>
      watches.filter(
        (row) => row.userId === userId && row.councilId === councilId,
      ),
  } as unknown as Db
  return { db, watches, councils, queue, settings }
}

function seedCouncil(
  store: ReturnType<typeof fakeDb>,
  rows: {
    id: string
    kind?: "council" | "persona"
    creator: string
    subject: string
    councilId?: string | null
    wokenAt?: number | null
    pending?: boolean
  }[],
) {
  for (const row of rows) {
    recordDelegation(
      store.db,
      "user-1",
      row.kind ?? "council",
      row.creator,
      row.subject,
      row.councilId ?? null,
    )
    const created = store.watches.at(-1)
    if (created) {
      if (row.id) created.id = row.id
      if (row.wokenAt !== undefined) created.wokenAt = row.wokenAt
      if (row.pending !== undefined) created.pending = row.pending
    }
  }
}

test("an unavailable or malformed status map never wakes a council as finished", async () => {
  const store = fakeDb()
  seedCouncil(store, [
    { id: "w", creator: "chat1", subject: "m1", councilId: "c1" },
  ])
  globalThis.fetch = (async () =>
    Response.json({ error: "status unavailable" })) as unknown as typeof fetch
  await handleDelegationIdle(store.db, "user-1", "m1")
  expect(prompts).toHaveLength(0)
  expect(store.watches[0].wokenAt).toBeNull()
})

const originalFetch = globalThis.fetch

let statusMap: Record<string, { type: string }>
let prompts: { url: string; body: Record<string, unknown> }[]

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/session/status")) return Response.json(statusMap)
    if (url.endsWith("/session") && !url.includes("/session/"))
      return Response.json(sessions)
    const message = url.match(/\/session\/([^/]+)\/message(?:\?limit=\d+)?$/)
    if (message) return Response.json(messages[message[1]] ?? [])
    if (url.endsWith("/prompt_async") && init?.method === "POST") {
      prompts.push({
        url,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      })
      return Response.json({ ok: true })
    }
    return Response.json({})
  }) as unknown as typeof fetch
}

let sessions: { id?: unknown; title?: unknown }[]
let messages: Record<string, unknown[]>

beforeEach(() => {
  desktopSpies = mockDesktop()
  installFetch()
  statusMap = {}
  prompts = []
  sessions = []
  messages = {}
})

afterEach(() => {
  for (const spy of desktopSpies) spy.mockRestore()
  globalThis.fetch = originalFetch
  phase = "running"
})

function idleEvent(sessionId: string) {
  return {
    type: "session.idle",
    properties: { sessionID: sessionId },
  }
}

describe("dispatchDelegationWakes", () => {
  test("a lost idle event recovers once after the final reply", async () => {
    const { recoverCouncilCompletions } = await import("./delegations")
    const store = fakeDb()
    seedCouncil(store, [
      { id: "lost", creator: "chat", subject: "m1", councilId: "c1" },
    ])
    store.watches[0].createdAt = Date.now() - 60_000
    store.councils.push({ id: "c1", userId: "user-1", name: "example" })
    Object.assign(store.db, {
      allCouncilMembers: () => [{ sessionId: "m1", councilId: "c1" }],
      postJobsForTarget: () => [],
    })
    const sweep = () => recoverCouncilCompletions(store.db, "user-1")
    const info = {
      role: "assistant",
      finish: "tool-calls",
      time: { completed: Date.now() - 20000 },
    }
    messages.m1 = [{ info, parts: [{ type: "text", text: "result" }] }]
    await sweep()
    info.finish = "stop"
    statusMap.m1 = { type: "busy" }
    await sweep()
    expect(store.queue).toHaveLength(0)
    statusMap = {}
    await sweep()
    await sweep()
    expect(store.queue).toHaveLength(1)
    expect(store.queue[0]?.sessionId).toBe("chat")
  })
  test("recovery tells the current coordinator once and skips deferred starts", async () => {
    const { recoverMissingBriefs } = await import("./delegations")
    const store = fakeDb()
    seedCouncil(store, [
      { id: "missing", creator: "branch", subject: "m1", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "example" })
    const boot = Date.now() - 601000
    let deferred = true
    Object.assign(store.db, {
      allCouncilMembers: () => [
        { sessionId: "m1", councilId: "c1", briefAt: boot - 10 },
      ],
      postJobsForTarget: () => (deferred ? [{}] : []),
    })
    await recoverMissingBriefs(store.db, "user-1", boot)
    expect(store.queue).toHaveLength(0)
    deferred = false
    await recoverMissingBriefs(store.db, "user-1", boot)
    await recoverMissingBriefs(store.db, "user-1", boot)
    expect(store.queue).toHaveLength(1)
    expect(store.queue[0]?.text).toContain('ob-thread post m1 "<the brief>"')
    expect(store.queue[0]?.sessionId).toBe("branch")
  })
  describe("a plugin review council is resumed, never posted to (#401)", () => {
    const dir = "/home/agent/plugins-create/example"
    // Distinct subjects per test: a holder wake is remembered per session.
    const reviewStore = (one: string, two: string) => {
      const store = fakeDb()
      seedCouncil(store, [
        {
          id: `w-${one}`,
          creator: "chat1",
          subject: one,
          councilId: "plugin-review:1",
        },
        {
          id: `w-${two}`,
          creator: "chat1",
          subject: two,
          councilId: "plugin-review:1",
        },
      ])
      store.councils.push({
        id: "plugin-review:1",
        userId: "user-1",
        name: "review-example",
      })
      store.settings.set(
        "plugin_reviews:user-1",
        JSON.stringify([{ path: dir, councilId: "plugin-review:1" }]),
      )
      return store
    }
    const limit = (at: string) => [
      {
        info: {
          role: "assistant",
          error: {
            name: "APIError",
            data: { message: `Usage limit reached. Limit resets at ${at}` },
          },
        },
        parts: [],
      },
    ]
    const resume = `ob-plugin council resume ${dir}`

    for (const outcome of ["done", "stalled"]) {
      test(`#576 a partial stop defers the only wake until ${outcome}`, async () => {
        const { recoverCouncilCompletions } = await import("./delegations")
        const store = reviewStore("partial", "ready")
        for (const watch of store.watches)
          watch.createdAt = Date.now() - 150_000
        Object.assign(store.db, {
          allCouncilMembers: () => [
            { sessionId: "partial", councilId: "plugin-review:1" },
          ],
          postJobsForTarget: () => [],
        })
        const complete = {
          role: "assistant",
          finish: "stop",
          time: { completed: Date.now() - 15_000 },
        }
        messages.ready = [{ info: complete }]
        messages.partial = [
          {
            info: {
              role: "assistant",
              finish: "stop",
              time: { created: Date.now() },
            },
          },
        ]
        statusMap = { partial: { type: "idle" } }
        await handleDelegationIdle(store.db, "user-1", "partial")
        expect(store.queue).toHaveLength(0)
        statusMap = {}
        messages.partial = [
          {
            info:
              outcome === "done"
                ? complete
                : {
                    role: "assistant",
                    time: { created: Date.now() - 125_000 },
                  },
          },
        ]
        await recoverCouncilCompletions(store.db, "user-1")
        await recoverCouncilCompletions(store.db, "user-1")
        expect(store.queue).toHaveLength(1)
        expect(store.queue[0]?.text).toContain(
          outcome === "done"
            ? "All 2 members finished"
            : "Review completion unverified for partial",
        )
      })
    }

    test("#576 a replacement during the final status read invalidates an old wake", async () => {
      const store = reviewStore("old", "ready")
      const info = {
        role: "assistant",
        finish: "stop",
        time: { completed: Date.now() },
      }
      messages.old = messages.ready = [{ info }]
      const previous = globalThis.fetch
      let summaries = false
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/session")) summaries = true
        if (summaries && String(input).endsWith("/session/status")) {
          store.settings.set(
            "plugin_reviews:user-1",
            JSON.stringify([
              {
                path: dir,
                councilId: "plugin-review:1",
                members: [{ sessionId: "ready" }, { sessionId: "replacement" }],
              },
            ]),
          )
        }
        return previous(input, init)
      }) as typeof fetch
      await handleDelegationIdle(store.db, "user-1", "old")
      expect(summaries).toBe(true)
      expect(store.queue).toHaveLength(0)
    })

    test("the holder wake names resume, with and without a usage limit", async () => {
      const store = reviewStore("ra1", "ra2")
      messages = { ra1: limit("2026-12-08T07:20:34Z") }
      statusMap = { ra1: { type: "idle" }, ra2: { type: "busy" } }
      await handleDelegationIdle(store.db, "user-1", "ra1")
      const text = store.queue[0]?.text ?? ""
      expect(text).toContain(`\`${resume}\``)
      expect(text).toContain("resets at 2026-12-08T07:20:34.000Z")
      expect(text).toContain("would void its report")
      expect(text).not.toContain("ob-thread post")
      expect(text).not.toContain("continue: ...")
      const plain = reviewStore("rb1", "rb2")
      messages = {
        rb1: [
          {
            info: {
              role: "assistant",
              error: { name: "ProviderError", data: { message: "boom" } },
            },
            parts: [],
          },
        ],
      }
      statusMap = { rb1: { type: "idle" }, rb2: { type: "busy" } }
      await handleDelegationIdle(plain.db, "user-1", "rb1")
      const other = plain.queue[0]?.text ?? ""
      expect(other).toContain(`\`${resume}\``)
      expect(other).not.toContain("continue: ...")
      // The builder takes the command as given, a placeholder path included.
      expect(
        formatHolderWake(
          "r",
          "rb1",
          { state: "error", detail: "boom" },
          1,
          "",
          "ob-plugin council resume DIR",
        ),
      ).toContain("council resume DIR")
    })

    test("a watchdog stop never suggests resuming a reviewer", async () => {
      const store = reviewStore("rw1", "rw2")
      Object.assign(store.db, {
        latestStoppedWatchdogFinding: (_: string, id: string) =>
          id === "rw1"
            ? { id: "finding", title: "Stopped", lastSeenAt: Date.now() }
            : null,
      })
      messages = { rw1: limit("2026-12-08T07:20:34Z") }
      statusMap = { rw1: { type: "idle" }, rw2: { type: "busy" } }
      await handleDelegationIdle(store.db, "user-1", "rw1")
      const holder = store.queue[0]?.text ?? ""
      expect(holder).toContain("watchdog")
      expect(holder).not.toContain(resume)
      expect(holder).not.toContain("ob-thread post")
      expect(holder).not.toContain("before resuming")
      messages.rw2 = [
        {
          info: {
            role: "assistant",
            finish: "stop",
            time: { completed: Date.now() },
          },
        },
      ]
      statusMap.rw2 = { type: "idle" }
      await handleDelegationIdle(store.db, "user-1", "rw2")
      const completion = store.queue[1]?.text ?? ""
      expect(completion).toContain("watchdog")
      expect(completion).not.toContain(resume)
      expect(completion).not.toContain("--resume")
    })

    test("the never-started wake names resume", async () => {
      const { recoverMissingBriefs } = await import("./delegations")
      const store = reviewStore("rc1", "rc2")
      const boot = Date.now() - 601000
      Object.assign(store.db, {
        allCouncilMembers: () => [
          {
            sessionId: "rc1",
            councilId: "plugin-review:1",
            briefAt: boot - 10,
          },
        ],
        postJobsForTarget: () => [],
      })
      messages = { rc1: [] }
      statusMap = { rc1: { type: "idle" } }
      await recoverMissingBriefs(store.db, "user-1", boot)
      const text = store.queue[0]?.text ?? ""
      expect(text).toContain("never started")
      expect(text).toContain(`\`${resume}\``)
      expect(text).not.toContain("<the brief>")
      expect(text).not.toContain("ob-thread post")
    })

    test("the completion wake adds the resume line for a stalled reviewer; an ordinary council keeps its post", async () => {
      const store = reviewStore("rd1", "rd2")
      messages = {
        rd1: limit("2026-12-08T07:20:34Z"),
        rd2: [
          {
            info: {
              role: "assistant",
              finish: "stop",
              time: { completed: Date.now() },
            },
            parts: [],
          },
        ],
      }
      statusMap = { rd1: { type: "idle" }, rd2: { type: "idle" } }
      await handleDelegationIdle(store.db, "user-1", "rd1")
      await handleDelegationIdle(store.db, "user-1", "rd2")
      const completion = store.queue.at(-1)?.text ?? ""
      expect(completion).toContain("Automatic plugin review wake")
      expect(completion).toContain(`\`${resume}\``)
      expect(completion).not.toContain("ob-thread post")
      const ordinary = fakeDb()
      seedCouncil(ordinary, [
        { id: "w1", creator: "chat1", subject: "re1", councilId: "c1" },
        { id: "w2", creator: "chat1", subject: "re2", councilId: "c1" },
      ])
      ordinary.councils.push({
        id: "c1",
        userId: "user-1",
        name: "auth-review",
      })
      messages = {
        re1: limit("2026-12-08T07:20:34Z"),
        re2: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
      }
      statusMap = { re1: { type: "idle" }, re2: { type: "idle" } }
      await handleDelegationIdle(ordinary.db, "user-1", "re1")
      await handleDelegationIdle(ordinary.db, "user-1", "re2")
      const text = ordinary.queue.at(-1)?.text ?? ""
      expect(text).toContain("ob-thread post re1 --at 2026-12-08T07:25:34Z")
      expect(text).not.toContain("council resume")
    })

    test("deferredRelaunchLine with a resume command never offers a post", () => {
      const line = deferredRelaunchLine(
        "ses_m",
        "2026-12-08T07:20:34.000Z",
        resume,
      )
      expect(line).toContain(`\`${resume}\``)
      expect(line).not.toContain("--at")
    })

    test("#659 recoverCouncilCompletions wakes on new review_* failure codes and bound legacy bridge failures", async () => {
      const { recoverCouncilCompletions } = await import("./delegations")
      for (const [tag, errorMessage] of [
        ["auth", reviewReplayErrors.review_auth_required],
        ["rate", reviewReplayErrors.review_rate_limited],
        [
          "legacy",
          "Codex isolated review failed. Check sign-in and update the desktop image before resuming.",
        ],
      ] as const) {
        const s1 = `r659_${tag}_1`
        const s2 = `r659_${tag}_2`
        const store = reviewStore(s1, s2)
        for (const watch of store.watches)
          watch.createdAt = Date.now() - 150_000
        Object.assign(store.db, {
          allCouncilMembers: () => [
            { sessionId: s1, councilId: "plugin-review:1" },
            { sessionId: s2, councilId: "plugin-review:1" },
          ],
          postJobsForTarget: () => [],
        })
        messages[s1] = [
          {
            info: {
              role: "assistant",
              sessionID: s1,
              providerID: "codex",
              modelID: "ob-review-v1-codex-gpt-6.2",
              error: {
                name: "UnknownError",
                data: {
                  message: JSON.stringify({
                    message: errorMessage,
                    type: "cli_bridge_error",
                  }),
                },
              },
            },
            parts: [],
          },
        ]
        messages[s2] = [
          {
            info: {
              role: "assistant",
              finish: "stop",
              time: { completed: Date.now() - 15_000 },
            },
            parts: [{ type: "text", text: "Score: 10/10\nChecked: all" }],
          },
        ]
        statusMap = {}
        await recoverCouncilCompletions(store.db, "user-1")
        expect(store.queue).toHaveLength(1)
        const text = store.queue[0]?.text ?? ""
        expect(text).toContain("Automatic plugin review wake")
        expect(text).toContain(`\`${resume}\``)
      }
    })
  })
  test("a council wakes its creator only when every member is idle", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "auth-review" })
    // m1 finished cleanly and waits for m2: no completion wake yet, and
    // no holder wake either (a clean stop is not a stalled holder).
    messages = {
      m1: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
    }
    statusMap = { m1: { type: "idle" }, m2: { type: "busy" } }

    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(prompts).toHaveLength(0) // m2 is still busy: rows stay armed
    expect(store.queue).toHaveLength(0)

    statusMap = { m1: { type: "idle" }, m2: { type: "idle" } }
    const before = Date.now()
    await handleDelegationIdle(store.db, "user-1", "m2")
    const after = Date.now()
    expect(store.queue).toHaveLength(1)
    expect(store.queue[0]?.sessionId).toBe("chat1")
    expect(prompts).toHaveLength(0)
    const text = store.queue[0]?.text ?? ""
    expect(text).toContain("[council: auth-review]")
    expect(text).toContain("All 2 members finished")
    // The wake says when it was written, right after its first sentence,
    // and its queue row carries the same instant (#341). No finish time is
    // known for either member here, so none is named.
    const emittedAt = stampAfter(
      "[council: auth-review] All 2 members finished their work.",
      text,
      before,
      after,
    )
    expect(text).toContain(
      ". This is an automatic wake-up, not a user reply. Member session ids: ",
    )
    expect(text).not.toContain("Member finish time")
    expect(isInternalPrompt(text)).toBe(true)
    // The wake ends with the close-out: an assigned scope ends with the
    // council, and the completed outcome is what gets recorded (#196).
    expect(text).toContain(
      "Close the team with `ob-thread council close auth-review` once the work is delivered, and record the completed outcome",
    )
    expect(text).toContain(
      "if one was saved as memory, say now that it is released",
    )
    expect(text).toContain("m1")
    expect(text).toContain("m2")
    // The wake carries its emission-time membership snapshot (#238).
    const meta = JSON.parse(store.queue[0]?.meta ?? "null") as {
      kind: string
      councilId?: string
      membersHash?: string
      emittedAt: number
    }
    expect(meta).toMatchObject({
      kind: "delegation",
      councilId: "c1",
      emittedAt: emittedAt,
    })
    expect(meta.membersHash).toMatch(/^[a-f0-9]{64}$/)
    expect(store.watches.map((row) => row.wokenAt)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ])
  })

  test("a member that stalls while its siblings run holder-wakes the creator (#227)", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "auth-review" })
    // m1's last turn died on a provider error; m2 is still working.
    messages = {
      m1: [
        {
          info: {
            role: "assistant",
            error: { name: "ProviderError", data: { message: "boom" } },
          },
          parts: [],
        },
      ],
    }
    statusMap = { m1: { type: "idle" }, m2: { type: "busy" } }
    const before = Date.now()
    await handleDelegationIdle(store.db, "user-1", "m1")
    const after = Date.now()
    expect(store.queue).toHaveLength(1)
    const holder = store.queue[0]
    expect(holder?.sessionId).toBe("chat1")
    expect(holder?.text).toContain("went idle without a completion receipt")
    stampAfter(
      "[council: auth-review] Member m1 went idle without a completion receipt — its last turn boom.",
      holder?.text ?? "",
      before,
      after,
    )
    expect(holder?.text).toContain(
      "Z. The council is still working, so this is not the completion wake. It may hold work in progress",
    )
    expect(isInternalPrompt(holder?.text ?? "")).toBe(true)
    expect(holder?.text).toContain("Do not start a replacement writer")
    expect(holder?.text).not.toContain("All 2 members finished")
    expect(JSON.parse(holder?.meta ?? "null")).toMatchObject({
      kind: "holder",
      councilId: "c1",
      subject: "m1",
    })
    // The all-idle completion wake is still armed (rows not woken).
    expect(store.watches.every((row) => row.wokenAt === null)).toBe(true)
    // A repeated idle event for the same stalled member never re-wakes.
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(store.queue).toHaveLength(1)
    // Once every member is idle the completion wake lands beside it.
    statusMap = { m1: { type: "idle" }, m2: { type: "idle" } }
    messages = {
      ...messages,
      m2: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
    }
    await handleDelegationIdle(store.db, "user-1", "m2")
    expect(store.queue).toHaveLength(2)
    expect(store.queue[1]?.text).toContain("All 2 members finished")
  })

  test("a usage-limit stall hands over the deferred relaunch with the reset time (#285)", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "l1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "l2", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "auth-review" })
    messages = {
      l1: [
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
          },
          parts: [],
        },
      ],
    }
    statusMap = { l1: { type: "idle" }, l2: { type: "busy" } }
    await handleDelegationIdle(store.db, "user-1", "l1")
    const holder = store.queue[0]?.text ?? ""
    // One command, five minutes past the reset, is the whole next action.
    expect(holder).toContain(
      "The provider says the limit resets at 2026-12-08T07:20:34.000Z.",
    )
    expect(holder).toContain(
      'Defer the relaunch: `ob-thread post l1 --at 2026-12-08T07:25:34Z "continue: ..."`.',
    )
    // The plain post that would fail on the same limit is not suggested.
    expect(holder).not.toContain('`ob-thread post l1 "continue: ..."`')
    expect(holder).toContain("Do not start a replacement writer")
    // Once every member is idle, the completion wake carries the same line.
    statusMap = { l1: { type: "idle" }, l2: { type: "idle" } }
    messages = {
      ...messages,
      l2: [{ info: { role: "assistant", finish: "stop" }, parts: [] }],
    }
    await handleDelegationIdle(store.db, "user-1", "l2")
    const completion = store.queue[1]?.text ?? ""
    expect(completion).toContain("All 2 members finished")
    expect(completion).toContain(
      '`ob-thread post l1 --at 2026-12-08T07:25:34Z "continue: ..."`',
    )
    // The member that finished cleanly gets no deferred line.
    expect(completion).not.toContain("ob-thread post l2 --at")
  })

  test("a persona teammate stalled on a usage limit gets the deferred line too", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      {
        id: "w1",
        kind: "persona",
        creator: "chat1",
        subject: "p1",
        councilId: null,
      },
    ])
    messages = {
      p1: [
        {
          info: {
            role: "assistant",
            error: {
              name: "APIError",
              data: {
                message:
                  "Rate limit exceeded. Limit resets at 2026-12-09T01:00:00+02:00",
              },
            },
          },
          parts: [],
        },
      ],
    }
    statusMap = { p1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "p1")
    const text = store.queue[0]?.text ?? ""
    expect(text).toContain("[teammate]")
    // A printed offset is normalized to UTC before the margin is added.
    expect(text).toContain("resets at 2026-12-08T23:00:00.000Z")
    expect(text).toContain("`ob-thread post p1 --at 2026-12-08T23:05:00Z")
  })

  test("a member that is still busy blocks the wake", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c1" },
    ])
    statusMap = { m1: { type: "idle" }, m2: { type: "busy" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(prompts).toHaveLength(0)
    expect(store.queue).toHaveLength(0)
    expect(store.watches.every((row) => row.wokenAt === null)).toBe(true)
  })

  test("a second idle event never double-prompts", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    statusMap = { m1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(store.queue).toHaveLength(1)
    expect(prompts).toHaveLength(0)
  })

  test("two councils of one creator wake independently", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "a1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "a2", councilId: "c1" },
      { id: "w3", creator: "chat1", subject: "b1", councilId: "c2" },
    ])
    store.councils.push(
      { id: "c1", userId: "user-1", name: "auth-review" },
      { id: "c2", userId: "user-1", name: "perf-review" },
    )
    // perf-review's only member finishes while auth-review still runs
    statusMap = {
      a1: { type: "idle" },
      a2: { type: "busy" },
      b1: { type: "idle" },
    }
    await handleDelegationIdle(store.db, "user-1", "b1")
    expect(store.queue).toHaveLength(1)
    const first = store.queue[0]?.text ?? ""
    expect(first).toContain("[council: perf-review]")
    expect(first).not.toContain("auth-review")
    expect(
      store.watches
        .filter((row) => row.councilId === "c1")
        .every((row) => row.wokenAt === null),
    ).toBe(true)

    // auth-review finishing later wakes the same creator a second time
    statusMap = {
      a1: { type: "idle" },
      a2: { type: "idle" },
      b1: { type: "idle" },
    }
    await handleDelegationIdle(store.db, "user-1", "a2")
    expect(store.queue).toHaveLength(2)
    const second = store.queue[1]?.text ?? ""
    expect(second).toContain("[council: auth-review]")
    expect(second).toContain("All 2 members finished")
  })

  test("a busy creator gets one durable queued wake, not a running-turn prompt", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    statusMap = { m1: { type: "idle" }, chat1: { type: "busy" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(prompts).toHaveLength(0)
    expect(store.queue).toHaveLength(1)
    expect(store.watches[0]?.pending).toBe(false)
    expect(store.watches[0]?.wokenAt).not.toBeNull()

    statusMap = { m1: { type: "idle" }, chat1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "chat1")
    expect(prompts).toHaveLength(0)
    expect(store.queue).toHaveLength(1)
    expect(store.watches[0]).toMatchObject({ pending: false })
    expect(store.watches[0]?.wokenAt).not.toBeNull()
  })

  test("a nested review wakes only its author until final delivery (#369)", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "a", creator: "chat", subject: "author", councilId: "team" },
      { id: "b", creator: "chat", subject: "mate", councilId: "team" },
      {
        id: "r",
        creator: "author",
        subject: "reviewer",
        councilId: "plugin-review:1",
      },
    ])
    const idle = (id: string) => handleDelegationIdle(store.db, "user-1", id)
    statusMap = {
      author: { type: "idle" },
      mate: { type: "idle" },
      reviewer: { type: "busy" },
    }
    messages.mate = messages.author = [
      { info: { role: "assistant", finish: "stop" } },
    ]
    await idle("author")
    await idle("mate")
    expect(store.queue).toHaveLength(0)
    messages.reviewer = [
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { completed: Date.now() },
        },
      },
    ]
    statusMap.reviewer.type = "idle"
    await idle("reviewer")
    await idle("author")
    expect(store.queue.map((item) => item.sessionId)).toEqual(["author"])
    expect(store.watches[0].wokenAt).toBeNull()

    expect(store.queue[0]?.text).toContain("preliminary inspection")
    expect(store.queue[0]?.text).toContain("one targeted --resume")
    expect(store.queue[0]?.text).toContain("Never use --new-request on a wake")
    expect(store.queue[0]?.text).toContain("Never issue council continue on a wake")
    expect(store.queue[0]?.text).toContain("even at a correction pause")
    expect(store.queue[0]?.text).toContain("ob-plugin council test DIR")
    expect(store.queue[0]?.text).toContain("If paused, stop")
    expect(store.queue[0]?.text).toContain("ob-plugin validate DIR")
    store.watches.pop() // closing the review removes its reviewer watch
    await idle("author")
    for (const type of [
      "session.updated",
      "message.part.updated",
      "session.status",
    ]) {
      dispatchDelegationWakes(store.db, "user-1", {
        type,
        properties: { sessionID: "author", status: { type: "idle" } },
      })
      await idle("author")
    }
    expect(store.queue.map((item) => item.sessionId)).toEqual([
      "author",
      "chat",
    ])
  })

  test("a new busy turn on a member re-arms a delivered wake", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    statusMap = { m1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(store.watches[0]?.wokenAt).not.toBeNull()

    dispatchDelegationWakes(store.db, "user-1", {
      type: "session.status",
      properties: { sessionID: "m1", status: { type: "busy" } },
    })
    expect(store.watches[0]?.wokenAt).toBeNull()

    statusMap = { m1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(store.queue).toHaveLength(2)
  })

  test("concurrent member idle events enqueue only one council return", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c1" },
    ])
    statusMap = { m1: { type: "idle" }, m2: { type: "idle" } }
    await Promise.all([
      handleDelegationIdle(store.db, "user-1", "m1"),
      handleDelegationIdle(store.db, "user-1", "m2"),
    ])
    expect(store.queue).toHaveLength(1)
    expect(store.watches.every((row) => row.wokenAt !== null)).toBe(true)
  })

  test("concurrent councils both enqueue for the same busy creator", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c2" },
    ])
    statusMap = {
      chat1: { type: "busy" },
      m1: { type: "idle" },
      m2: { type: "idle" },
    }
    await Promise.all([
      handleDelegationIdle(store.db, "user-1", "m1"),
      handleDelegationIdle(store.db, "user-1", "m2"),
    ])
    expect(store.queue).toHaveLength(2)
    expect(store.queue.map((row) => row.text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("[council: c1]"),
        expect.stringContaining("[council: c2]"),
      ]),
    )
    expect(prompts).toHaveLength(0)
  })

  test("old pending watches move into the shared queue on parent idle", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      {
        id: "w1",
        creator: "chat1",
        subject: "m1",
        councilId: "c1",
        pending: true,
      },
    ])
    statusMap = { m1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "chat1")
    expect(store.queue).toHaveLength(1)
    expect(store.watches[0]).toMatchObject({
      pending: false,
      wokenAt: expect.any(Number),
    })
  })

  test("queue persistence failure leaves completion armed for retry", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    store.db.enqueueThreadMessage = () => {
      throw new Error("queue write failed")
    }
    statusMap = { m1: { type: "idle" } }
    await expect(
      handleDelegationIdle(store.db, "user-1", "m1"),
    ).rejects.toThrow("queue write failed")
    expect(store.watches[0]?.wokenAt).toBeNull()
  })

  test("a persona teammate wakes on its own idle with ids and reply tail", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", kind: "persona", creator: "chat1", subject: "mate1" },
    ])
    statusMap = { mate1: { type: "idle" } }
    sessions = [{ id: "mate1", title: "worker:Animate seven heroes" }]
    messages = {
      mate1: [
        {
          info: { role: "assistant" },
          parts: [
            { type: "text", text: "All seven heroes animated and saved." },
          ],
        },
      ],
    }
    const before = Date.now()
    await handleDelegationIdle(store.db, "user-1", "mate1")
    const after = Date.now()
    expect(store.queue).toHaveLength(1)
    const text = store.queue[0]?.text ?? ""
    expect(text).toContain("[teammate]")
    expect(text).toContain("mate1")
    expect(text).toContain("Animate seven heroes")
    expect(text).toContain("All seven heroes animated and saved.")
    expect(text).toContain("ob-thread read")
    stampAfter(
      '[teammate] Teammate "Animate seven heroes" (mate1) finished its current work.',
      text,
      before,
      after,
    )
    expect(isInternalPrompt(text)).toBe(true)
  })

  test("a wake read three days later is told for what it is (#341)", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    store.councils.push({
      id: "c1",
      userId: "user-1",
      name: "linked-notes-parity-18",
    })
    statusMap = { m1: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    const wake = store.queue[0]?.text ?? ""
    const emittedAt = emittedAtOf(wake) as number
    // The branch of #341: a finished turn, then the wake the split stopped
    // at, as the prompt the daemon holds.
    const branch = [
      {
        info: { role: "user", time: { created: emittedAt - 60_000 } },
        parts: [{ type: "text", text: "ship the plugin" }],
      },
      {
        info: { role: "assistant", finish: "stop", time: { created: 1 } },
        parts: [],
      },
      {
        info: { role: "user", time: { created: emittedAt } },
        parts: [{ type: "text", text: wake }],
      },
    ]
    const threeDaysLater = emittedAt + 3 * 24 * 60 * 60_000
    const line = staleWakeLine(branch, threeDaysLater)
    expect(line).toContain("Stale wake:")
    expect(line).toContain(`emitted at ${new Date(emittedAt).toISOString()}`)
    // Answered in the turn it started — the source thread: nothing to say.
    expect(
      staleWakeLine(
        [...branch, { info: { role: "assistant", finish: "stop" }, parts: [] }],
        threeDaysLater,
      ),
    ).toBe("")
  })

  test("the council wake names the members' finish time when the transcript has it", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "auth-review" })
    const done = (at: string) => ({
      created: Date.parse(at) - 60_000,
      completed: Date.parse(at),
    })
    messages = {
      m1: [
        {
          info: {
            role: "assistant",
            finish: "stop",
            time: done("2026-12-08T05:10:12Z"),
          },
          parts: [],
        },
      ],
      // A turn the desktop went down under: no finish, no completion time.
      m2: [
        {
          info: { role: "assistant", time: { created: 1 } },
          parts: [],
        },
      ],
    }
    statusMap = { m1: { type: "idle" }, m2: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    const text = store.queue[0]?.text ?? ""
    expect(text).toMatch(
      /^\[council: auth-review\] All 2 members finished their work\. Emitted at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. Member finish time: 2026-12-08T05:10:12\.000Z\. This is an automatic wake-up/,
    )
  })

  test("several known finish times are listed oldest first", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", creator: "chat1", subject: "m2", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "auth-review" })
    const done = (at: string) => ({ created: 1, completed: Date.parse(at) })
    messages = {
      m1: [
        {
          info: {
            role: "assistant",
            finish: "stop",
            time: done("2026-12-08T05:12:30Z"),
          },
          parts: [],
        },
      ],
      m2: [
        {
          info: {
            role: "assistant",
            finish: "stop",
            time: done("2026-12-08T05:10:12Z"),
          },
          parts: [],
        },
      ],
    }
    statusMap = { m1: { type: "idle" }, m2: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(store.queue[0]?.text).toContain(
      "Member finish times: 2026-12-08T05:10:12.000Z, 2026-12-08T05:12:30.000Z.",
    )
  })

  test("sessions without watch rows are ignored", async () => {
    const store = fakeDb()
    statusMap = { anyone: { type: "idle" } }
    await handleDelegationIdle(store.db, "user-1", "anyone")
    expect(prompts).toHaveLength(0)
  })

  test("unverified member status keeps the rows armed", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    statusMap = { m1: { type: "idle" } }
    globalThis.fetch = (async () =>
      new Response("boom", { status: 500 })) as unknown as typeof fetch
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(store.watches[0]?.wokenAt).toBeNull()
    expect(store.watches[0]?.pending).toBe(false)
  })

  test("a sleeping desktop skips the wake", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    phase = "sleeping"
    await handleDelegationIdle(store.db, "user-1", "m1")
    expect(prompts).toHaveLength(0)
    expect(store.watches[0]?.wokenAt).toBeNull()
  })

  test("dispatch re-arms on non-idle events and routes idle through the pump path", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", kind: "persona", creator: "chat1", subject: "mate1" },
    ])
    statusMap = { mate1: { type: "idle" } }
    dispatchDelegationWakes(store.db, "user-1", idleEvent("mate1"))
    // fire-and-forget: flush the microtask queue
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(store.queue).toHaveLength(1)
    expect(prompts).toHaveLength(0)
  })
})

describe("handleDelegations", () => {
  const user = { id: "user-1" } as never

  test("lists creator → subject pairs for the caller only", () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", kind: "persona", creator: "chat2", subject: "mate1" },
    ])
    // another user's row must stay out
    recordDelegation(store.db, "user-2", "council", "other", "row", null)
    const res = handleDelegations(
      new Request("http://x/api/delegations"),
      new URL("http://x/api/delegations"),
      store.db,
      user,
    ) as Response
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
  })

  test("body shape carries kind, creator, subject, councilId", async () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
      { id: "w2", kind: "persona", creator: "chat2", subject: "mate1" },
    ])
    const res = handleDelegations(
      new Request("http://x/api/delegations"),
      new URL("http://x/api/delegations"),
      store.db,
      user,
    ) as Response
    const body = (await res.json()) as {
      watches: {
        kind: string
        creator: string
        subject: string
        councilId: string | null
      }[]
    }
    expect(body.watches).toEqual([
      { kind: "council", creator: "chat1", subject: "m1", councilId: "c1" },
      { kind: "persona", creator: "chat2", subject: "mate1", councilId: null },
    ])
  })

  test("an empty watch list is an empty array, not an error", async () => {
    const store = fakeDb()
    const res = handleDelegations(
      new Request("http://x/api/delegations"),
      new URL("http://x/api/delegations"),
      store.db,
      user,
    ) as Response
    expect(await res.json()).toEqual({ watches: [] })
  })

  test("non-GET or foreign paths return null for the dispatcher", () => {
    const store = fakeDb()
    expect(
      handleDelegations(
        new Request("http://x/api/delegations", { method: "POST" }),
        new URL("http://x/api/delegations"),
        store.db,
        user,
      ),
    ).toBeNull()
    expect(
      handleDelegations(
        new Request("http://x/api/other"),
        new URL("http://x/api/other"),
        store.db,
        user,
      ),
    ).toBeNull()
  })

  test("path matcher matches exactly /api/delegations", () => {
    expect(isDelegationsPath("/api/delegations")).toBe(true)
    expect(isDelegationsPath("/api/delegations/extra")).toBe(false)
    expect(isDelegationsPath("/api/delegation")).toBe(false)
  })
})

describe("resolveDelegationCreator", () => {
  function installSessionFetch(options?: {
    rows?: Record<string, unknown>
    sessions?: unknown[]
    status?: Record<string, { type: string }>
  }) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/session/status"))
        return Response.json(options?.status ?? {})
      if (url === "http://opencode:4096/session")
        return Response.json(options?.sessions ?? [])
      const match = url.match(/\/session\/([^/]+)$/)
      if (match) {
        const row = options?.rows?.[match[1] ?? ""]
        return row ? Response.json(row) : new Response("nope", { status: 404 })
      }
      return Response.json({})
    }) as unknown as typeof fetch
  }

  const ctx = {
    base: "http://opencode:4096",
    headers: { authorization: "Basic dGVzdA==" },
  }

  test("a valid --from wins without touching status", async () => {
    installSessionFetch({ rows: { chat1: { id: "chat1", title: "Chat" } } })
    const out = await resolveDelegationCreator(ctx.base, ctx.headers, "chat1")
    expect(out).toEqual({ creator: "chat1", warning: null })
  })

  test("cron-run:, subagent, and unknown sessions are not wakeable; an explicit worker: anchors a nested wake (#3)", async () => {
    installSessionFetch({
      rows: {
        w1: { id: "w1", title: "worker:job" },
        c1: { id: "c1", title: "cron-run:nightly" },
        sub: { id: "sub", title: "worker:sub", parentID: "w1" },
      },
    })
    // Explicitly named managed worker: a council member delegating a
    // reviewer wakes on its own session.
    expect(await resolveDelegationCreator(ctx.base, ctx.headers, "w1")).toEqual(
      { creator: "w1", warning: null },
    )
    for (const id of ["c1", "sub", "missing"]) {
      const out = await resolveDelegationCreator(ctx.base, ctx.headers, id)
      expect(out.creator).toBeNull()
      expect(out.warning).toMatch(/--from ignored/)
    }
  })

  test("inference picks the single busy top-level chat", async () => {
    installSessionFetch({
      status: { chat1: { type: "busy" }, w1: { type: "busy" } },
      sessions: [
        { id: "chat1", title: "Chat" },
        { id: "w1", title: "worker:other" },
      ],
    })
    const out = await resolveDelegationCreator(ctx.base, ctx.headers, "")
    expect(out).toEqual({ creator: "chat1", warning: null })
  })

  test("inference refuses ambiguity and quiet desktops", async () => {
    installSessionFetch({
      status: { chat1: { type: "busy" }, chat2: { type: "busy" } },
      sessions: [
        { id: "chat1", title: "One" },
        { id: "chat2", title: "Two" },
      ],
    })
    expect(
      (await resolveDelegationCreator(ctx.base, ctx.headers, "")).creator,
    ).toBeNull()
    installSessionFetch({ status: {} })
    expect(
      (await resolveDelegationCreator(ctx.base, ctx.headers, "")).creator,
    ).toBeNull()
  })

  test("authoritative callerSessionId overrides a stale --from copied from history", async () => {
    installSessionFetch({
      rows: {
        orig: { id: "orig", title: "Original" },
        fork: { id: "fork", title: "Original (fork #1)" },
        sub: { id: "sub", title: "Subagent", parentID: "fork" },
      },
    })
    const direct = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "orig",
      {
        callerSessionId: "fork",
      },
    )
    expect(direct.creator).toBe("fork")
    expect(direct.redirected).toBe(true)
    expect(direct.warning).toContain("did not match the running session (fork)")

    const fromSub = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "orig",
      {
        callerSessionId: "sub",
      },
    )
    expect(fromSub.creator).toBe("fork")
    expect(fromSub.redirected).toBe(true)

    const omitted = await resolveDelegationCreator(ctx.base, ctx.headers, "", {
      callerSessionId: "fork",
    })
    expect(omitted).toEqual({ creator: "fork", warning: null })

    const matching = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "fork",
      {
        callerSessionId: "fork",
      },
    )
    expect(matching).toEqual({ creator: "fork", warning: null })
  })

  test("fork-lineage check redirects an idle ancestor --from to the sole active forked branch", async () => {
    const forkDb = {
      threadForks: () => [
        {
          userId: "u1",
          sessionId: "fork1",
          sourceSessionId: "orig",
          messageId: "m1",
          createdAt: 100,
        },
        {
          userId: "u1",
          sessionId: "fork2",
          sourceSessionId: "fork1",
          messageId: "m2",
          createdAt: 200,
        },
      ],
    } as unknown as Db
    installSessionFetch({
      rows: {
        orig: { id: "orig", title: "Original" },
        fork1: { id: "fork1", title: "Original (fork #1)" },
        fork2: { id: "fork2", title: "Original (fork #2)" },
      },
      status: { fork2: { type: "busy" } },
    })
    const redirected = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "orig",
      { db: forkDb, userId: "u1" },
    )
    expect(redirected.creator).toBe("fork2")
    expect(redirected.redirected).toBe(true)
    expect(redirected.warning).toContain("fork2")

    installSessionFetch({
      rows: {
        orig: { id: "orig", title: "Original" },
        fork1: { id: "fork1", title: "Original (fork #1)" },
        fork2: { id: "fork2", title: "Original (fork #2)" },
      },
      status: { orig: { type: "busy" }, fork2: { type: "busy" } },
    })
    const activeOrig = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "orig",
      { db: forkDb, userId: "u1" },
    )
    expect(activeOrig).toEqual({ creator: "orig", warning: null })

    installSessionFetch({
      rows: {
        orig: { id: "orig", title: "Original" },
        fork1: { id: "fork1", title: "Original (fork #1)" },
        fork2: { id: "fork2", title: "Original (fork #2)" },
      },
      status: { fork1: { type: "busy" }, fork2: { type: "busy" } },
    })
    const ambiguous = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "orig",
      { db: forkDb, userId: "u1" },
    )
    expect(ambiguous.creator).toBeNull()
    expect(ambiguous.warning).toContain("multiple related forked threads")

    installSessionFetch({
      rows: { orig: { id: "orig", title: "Original" } },
      status: {},
    })
    const allIdle = await resolveDelegationCreator(
      ctx.base,
      ctx.headers,
      "orig",
      { db: forkDb, userId: "u1" },
    )
    expect(allIdle).toEqual({ creator: "orig", warning: null })
  })
})

// The stamp an internal prompt carries right after its first sentence
// (#341): an ISO instant inside the window the prompt was written in.
function stampAfter(
  firstSentence: string,
  text: string,
  before: number,
  after: number,
) {
  expect(text.startsWith(`${firstSentence} Emitted at `)).toBe(true)
  const at = emittedAtOf(text)
  expect(at).not.toBeNull()
  expect(at as number).toBeGreaterThanOrEqual(before)
  expect(at as number).toBeLessThanOrEqual(after)
  return at as number
}

describe("internal prompts say when they were emitted (#341)", () => {
  test("every internal prompt the control plane writes opens on a listed prefix", () => {
    const table = [
      "[council: linked-notes-parity-18] All 1 member finished their work. This is an automatic wake-up, not a user reply.",
      "[council: auth-review] All 2 members finished their work. Emitted at 2026-12-08T05:13:44.000Z. This is…",
      '[teammate] Teammate "Animate seven heroes" (ses_1) finished its current work.\nLast reply:\ndone',
      "[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn was aborted. The council is still working…",
      '[council: auth-review] Deferred relaunch delivered: member ses_1 was posted "continue" and is working again.',
      "[teammate] Deferred relaunch skipped: the member's session no longer exists (member ses_1) — no prompt was sent.",
      "[council: auth-review] Deferred relaunch FAILED: member ses_1 could not be posted (500).",
      "[teammate update from ses_1] the contract is settled",
      "[screen] This thread's screen was re-provisioned: The previous screen was evicted. The browser is new…",
    ]
    for (const text of table) {
      expect(isInternalPrompt(text)).toBe(true)
      // Surrounding whitespace is not part of the text.
      expect(isInternalPrompt(`\n  ${text}\n`)).toBe(true)
    }
  })

  test("a person's message that quotes a wake further down is not one", () => {
    expect(
      isInternalPrompt(
        "I got this:\n[council: c1] All 1 member finished their work.",
      ),
    ).toBe(false)
    expect(
      isInternalPrompt(
        're: [teammate] Teammate "x" (s) finished its current work.',
      ),
    ).toBe(false)
    // The marker the agent ends a reply with is not a prompt prefix.
    expect(isInternalPrompt("![council: c1](open-bot://council/c1)")).toBe(
      false,
    )
    // The prefix with other words after it is a person's bracket.
    expect(isInternalPrompt("[council: c1] close that team")).toBe(false)
    expect(isInternalPrompt("[screen] share the screen")).toBe(false)
    expect(isInternalPrompt("[teammate] ping")).toBe(false)
  })

  test("empty or unreadable text is not an internal prompt", () => {
    for (const text of ["", "   ", "\n"])
      expect(isInternalPrompt(text)).toBe(false)
  })

  test("the sentence builder and emittedAtOf are each other's inverse", () => {
    const at = Date.parse("2026-12-08T05:13:44.123Z")
    expect(emittedAtSentence(at)).toBe("Emitted at 2026-12-08T05:13:44.123Z.")
    expect(emittedAtOf(emittedAtSentence(at))).toBe(at)
    expect(
      emittedAtOf(
        "[teammate] Teammate x finished. Emitted at 2026-12-08T05:13:44Z. more",
      ),
    ).toBe(Date.parse("2026-12-08T05:13:44Z"))
  })

  test("emittedAtOf reads the first stamp only, and refuses what is not one", () => {
    // A worker's update may quote a wake of its own: the control plane's
    // stamp, the first one, is the one that dates the prompt.
    expect(
      emittedAtOf(
        "[teammate update from s] Emitted at 2026-12-11T02:00:00.000Z. I was woken: [council: c] All 1 member finished their work. Emitted at 2026-12-08T05:13:44.000Z.",
      ),
    ).toBe(Date.parse("2026-12-11T02:00:00Z"))
    // Written before the stamp, or not a stamp at all.
    expect(
      emittedAtOf("[council: c] All 1 member finished their work."),
    ).toBeNull()
    expect(emittedAtOf("")).toBeNull()
    expect(emittedAtOf("Emitted at yesterday.")).toBeNull()
    expect(emittedAtOf("Emitted at 2026-13-45T99:99:99Z.")).toBeNull()
    // The stamp sits by the first sentence: one repeated far below the
    // quoted replies is not the prompt's.
    expect(
      emittedAtOf(`${"x".repeat(5000)} Emitted at 2026-12-11T02:00:00.000Z.`),
    ).toBeNull()
  })
})

describe("wake helpers", () => {
  test("wakeableSessionRow rejects hidden prefixes and subagents", () => {
    expect(wakeableSessionRow({ id: "s", title: "Chat" })).toBe(true)
    expect(wakeableSessionRow({ id: "s", title: "worker:job" })).toBe(false)
    expect(wakeableSessionRow({ id: "s", title: "cron-run:x" })).toBe(false)
    expect(
      wakeableSessionRow({ id: "s", title: "worker:sub", parentID: "p" }),
    ).toBe(false)
    expect(wakeableSessionRow({ id: "s", title: 42 })).toBe(false)
    expect(wakeableSessionRow({ title: "Chat" })).toBe(false)
  })

  test("eventSessionId reads sessionID then info.id", () => {
    expect(eventSessionId({ properties: { sessionID: "a" } })).toBe("a")
    expect(eventSessionId({ properties: { info: { id: "b" } } })).toBe("b")
    expect(eventSessionId({ properties: {} })).toBeNull()
  })

  test("lastAssistantText returns the newest assistant text, tail-capped", () => {
    const messages = [
      { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
      {
        info: { role: "assistant" },
        parts: [{ type: "tool" }, { type: "text", text: "working" }],
      },
      { info: { role: "assistant" }, parts: [{ type: "tool" }] },
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "x".repeat(500) }],
      },
    ]
    const out = lastAssistantText(messages)
    expect(out).toHaveLength(400)
    expect(out.startsWith("x")).toBe(true)
    expect(lastAssistantText([])).toBe("")
    expect(lastAssistantText(null)).toBe("")
    expect(lastAssistantText([{ info: { role: "user" } }])).toBe("")
  })

  test("lastTurnEnd separates a finished turn from a cut or errored one", () => {
    const msg = (info: Record<string, unknown>, text = "done") => [
      {
        info: { role: "assistant", ...info },
        parts: [{ type: "text", text }],
      },
    ]
    expect(lastTurnEnd(msg({ finish: "stop" }))).toEqual({
      state: "done",
      detail: "",
    })
    expect(lastTurnEnd(msg({ finish: "length" })).state).toBe("cut")
    expect(lastTurnEnd(msg({ finish: "length" })).detail).toContain("length")
    expect(lastTurnEnd(msg({ finish: "tool-calls" })).state).toBe("cut")
    expect(
      lastTurnEnd(
        msg({ error: { name: "ProviderError", data: { message: "quota" } } }),
      ),
    ).toEqual({ state: "error", detail: "quota" })
    expect(
      lastTurnEnd(msg({ error: { name: "MessageAbortedError" } })).state,
    ).toBe("cut")
    expect(lastTurnEnd([]).state).toBe("empty")
    expect(lastTurnEnd(null).state).toBe("unknown")
    expect(lastTurnEnd(msg({})).state).toBe("unknown")
  })

  test("providerResetAt reads the provider's reset stamp as an ISO instant (#285)", () => {
    // The stamp providers print carries no zone: read as UTC.
    expect(
      providerResetAt(
        "Usage limit reached for 5 hour. Your limit will reset at 2026-12-08 07:20:34",
      ),
    ).toBe("2026-12-08T07:20:34.000Z")
    expect(providerResetAt("Limit resets at 2026-12-08T07:20Z")).toBe(
      "2026-12-08T07:20:00.000Z",
    )
    expect(providerResetAt("resets at 2026-12-08 07:20:34Z")).toBe(
      "2026-12-08T07:20:34.000Z",
    )
    // A printed offset is honored: 01:00+02:00 is 23:00Z the day before.
    expect(providerResetAt("reset at 2026-12-09T01:00:00+02:00")).toBe(
      "2026-12-08T23:00:00.000Z",
    )
    expect(providerResetAt("reset at 2026-12-08 07:20-0500")).toBe(
      "2026-12-08T12:20:00.000Z",
    )
    // No stamp, a relative promise, or an impossible date is no reset time.
    expect(providerResetAt("The usage limit has been reached")).toBeNull()
    expect(providerResetAt("Rate limit reached. Try again in 12m")).toBeNull()
    // Month 13 would roll over silently inside Date.UTC.
    expect(providerResetAt("reset at 2026-13-45 25:61:61")).toBeNull()
    // A zone offset past ±23:59 is a typo, not a zone.
    expect(providerResetAt("reset at 2026-12-08 07:20:34+99:00")).toBeNull()
    expect(providerResetAt("")).toBeNull()
  })

  test("a reset stamp past the detail clip survives in the clipped detail", () => {
    const error = (message: string) => [
      {
        info: {
          role: "assistant",
          error: { name: "APIError", data: { message } },
        },
        parts: [],
      },
    ]
    const beyond = lastTurnEnd(
      error(`${"x".repeat(170)}. Your limit will reset at 2026-12-08 07:20:34`),
    )
    expect(beyond.state).toBe("error")
    expect(beyond.detail.startsWith(`${"x".repeat(159)}…`)).toBe(true)
    expect(providerResetAt(beyond.detail)).toBe("2026-12-08T07:20:34.000Z")
    // A message with no stamp clips exactly as it did before.
    expect(lastTurnEnd(error("y".repeat(200))).detail).toBe(
      `${"y".repeat(159)}…`,
    )
    // A stamp inside the kept head is not repeated after the cut.
    const inside = lastTurnEnd(
      error(`reset at 2026-12-08 07:20:34 ${"z".repeat(200)}`),
    )
    expect(inside.detail).toHaveLength(160)
    expect(inside.detail.match(/reset at/g)).toHaveLength(1)
    expect(providerResetAt(inside.detail)).toBe("2026-12-08T07:20:34.000Z")
  })

  test("the deferred relaunch is scheduled five minutes past the reset", () => {
    expect(DEFERRED_POST_MARGIN_MS).toBe(5 * 60_000)
    expect(deferredRelaunchAt("2026-12-08T07:20:34.000Z")).toBe(
      "2026-12-08T07:25:34Z",
    )
    expect(deferredRelaunchLine("ses_m", "2026-12-08T07:20:34.000Z")).toBe(
      'The provider says the limit resets at 2026-12-08T07:20:34.000Z. Defer the relaunch: `ob-thread post ses_m --at 2026-12-08T07:25:34Z "continue: ..."`.',
    )
  })

  test("councilClosed is the one test the queue flush and a deferred relaunch share", () => {
    const store = fakeDb()
    seedCouncil(store, [
      { id: "w1", creator: "chat1", subject: "m1", councilId: "c1" },
    ])
    store.councils.push({ id: "c1", userId: "user-1", name: "auth-review" })
    expect(councilClosed(store.db, "user-1", "c1")).toBe(false)
    // A missing row with surviving watches is an inconsistency, not a closure.
    store.councils.length = 0
    expect(councilClosed(store.db, "user-1", "c1")).toBe(false)
    store.watches.length = 0
    expect(councilClosed(store.db, "user-1", "c1")).toBe(true)
  })
})
