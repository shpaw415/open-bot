import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type CronJob, type Db, openDatabase, type User } from "@open-bot/db"
import * as docker from "./docker"
import type { EventHub } from "./events"

// bun applies mock.module process-wide: a sibling file importing docker
// through another module resolves this registration in a shared run, so
// the shape stays a superset of what any test needs. Nothing here may ever
// reach a real docker binary.
mock.module("./docker", () => ({
  containerIp: async () => "127.0.0.1",
  desktopDeathInfo: async () => null,
  desktopExec: () => {
    throw new Error("not mocked")
  },
  desktopPhase: async () => "running",
  endpoint: async () => "http://opencode:4096",
  isRunning: () => false,
  opencodeExec: () => {
    throw new Error("not mocked")
  },
  opencodeScript: () => {
    throw new Error("not mocked")
  },
  restartOpencode: async () => {
    throw new Error("not mocked")
  },
  startDesktop: async () => {},
}))

const { fireCronJob, startCronScheduler, nextRunMs } = await import("./cron")
const {
  clearDeferredPosts,
  deferredPostDecision,
  deferredPostFailure,
  newestTurnIsPost,
  parseDeferredAt,
  pendingDeferredPost,
  scheduleDeferredPost,
} = await import("./thread-post")
const screens = await import("./screens")
const { isInternalPrompt } = await import("./internal-prompt")

const user: User = {
  id: "u1",
  email: "u1@local",
  passwordHash: "x",
  role: "user",
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}

describe("parseDeferredAt", () => {
  const now = Date.parse("2026-12-08T04:00:00Z")

  test("accepts ISO with Z or an offset, a bare UTC stamp, and +Nm/+Nh", () => {
    expect(parseDeferredAt("2026-12-08T07:25:00Z", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00Z"),
    })
    expect(parseDeferredAt("2026-12-08T07:25:00.250Z", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00.250Z"),
    })
    // A printed offset names the instant it converts to.
    expect(parseDeferredAt("2026-12-08T09:25:00+02:00", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00Z"),
    })
    expect(parseDeferredAt("2026-12-08T02:25:00-0500", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00Z"),
    })
    // Zone-less forms are UTC, never the server's local time.
    expect(parseDeferredAt("2026-12-08T07:25:00", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00Z"),
    })
    expect(parseDeferredAt("2026-12-08 07:25:00", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00Z"),
    })
    expect(parseDeferredAt("2026-12-08 07:25", now)).toEqual({
      atMs: Date.parse("2026-12-08T07:25:00Z"),
    })
    expect(parseDeferredAt("+30m", now)).toEqual({ atMs: now + 30 * 60_000 })
    expect(parseDeferredAt("+2h", now)).toEqual({ atMs: now + 2 * 3_600_000 })
    expect(parseDeferredAt(" +90M ", now)).toEqual({
      atMs: now + 90 * 60_000,
    })
  })

  test("a time in the past, or nearly so, is at_in_past", () => {
    expect(parseDeferredAt("2026-12-08T03:00:00Z", now)).toMatchObject({
      code: "at_in_past",
    })
    // Under 30 s ahead the sweep would already be late.
    expect(parseDeferredAt("2026-12-08T04:00:10Z", now)).toMatchObject({
      code: "at_in_past",
    })
    expect(parseDeferredAt("+0m", now)).toMatchObject({ code: "at_in_past" })
    // The boundary itself is accepted.
    expect(parseDeferredAt("2026-12-08T04:00:30Z", now)).toEqual({
      atMs: now + 30_000,
    })
  })

  test("more than 30 days ahead is at_too_far", () => {
    expect(parseDeferredAt("2027-01-10T04:00:00Z", now)).toMatchObject({
      code: "at_too_far",
    })
    expect(parseDeferredAt("+721h", now)).toMatchObject({ code: "at_too_far" })
    // The boundary itself is accepted.
    expect(parseDeferredAt("+720h", now)).toEqual({
      atMs: now + 30 * 86_400_000,
    })
    expect(parseDeferredAt("2027-01-07T04:00:00Z", now)).toEqual({
      atMs: now + 30 * 86_400_000,
    })
  })

  test("anything that is not a recognized time is at_invalid", () => {
    for (const bad of [
      "",
      "   ",
      "tomorrow",
      "2026-12-08",
      "in 2 hours",
      "+2d",
      "2026-13-45 25:61:61",
      "2026-12-08T07:25:00+99:00",
      null,
      1765179900000,
      undefined,
    ])
      expect(parseDeferredAt(bad, now)).toMatchObject({ code: "at_invalid" })
  })

  test("every refusal names its reason", () => {
    const past = parseDeferredAt("2020-01-01T00:00:00Z", now)
    expect("error" in past && past.error).toContain("at least 30 seconds")
    const far = parseDeferredAt("2027-06-01T00:00:00Z", now)
    expect("error" in far && far.error).toContain("at most 30 days")
    const bad = parseDeferredAt("soonish", now)
    expect("error" in bad && bad.error).toContain("soonish")
  })
})

describe("deferredPostDecision", () => {
  const base = {
    sessionExists: true,
    councilClosed: false,
    busy: false,
    newestTurnAt: 1_000,
    scheduledAt: 2_000,
  }

  test("an untouched idle member is delivered to", () => {
    expect(deferredPostDecision(base)).toEqual({ kind: "delivered" })
    // An unavailable status map is never read as busy.
    expect(deferredPostDecision({ ...base, busy: null })).toEqual({
      kind: "delivered",
    })
  })

  test("each skip rule sends nothing, in order of certainty", () => {
    expect(deferredPostDecision({ ...base, sessionExists: false })).toEqual({
      kind: "skipped",
      reason: "session_gone",
    })
    expect(deferredPostDecision({ ...base, councilClosed: true })).toEqual({
      kind: "skipped",
      reason: "council_closed",
    })
    expect(deferredPostDecision({ ...base, busy: true })).toEqual({
      kind: "skipped",
      reason: "busy",
    })
    expect(deferredPostDecision({ ...base, newestTurnAt: 2_001 })).toEqual({
      kind: "skipped",
      reason: "newer_turn",
    })
    // A turn that started exactly at scheduling is not newer.
    expect(deferredPostDecision({ ...base, newestTurnAt: 2_000 })).toEqual({
      kind: "delivered",
    })
  })

  test("an unreadable transcript is unverified, not permission to post", () => {
    expect(deferredPostDecision({ ...base, newestTurnAt: null })).toBe(
      "unverified",
    )
  })

  test("newestTurnIsPost recognizes the job's own prompt as the newest turn", () => {
    const own = [
      { info: { role: "assistant", error: { name: "APIError" } }, parts: [] },
      {
        info: { role: "user", time: { created: 5 } },
        parts: [{ type: "text", text: "continue: finish" }],
      },
    ]
    expect(newestTurnIsPost(own, "continue: finish")).toBe(true)
    expect(newestTurnIsPost(own, "continue: start over")).toBe(false)
    // A different text, an assistant turn, or nothing readable is not it.
    expect(
      newestTurnIsPost(
        [
          {
            info: { role: "user" },
            parts: [{ type: "text", text: "stop editing" }],
          },
        ],
        "continue: finish",
      ),
    ).toBe(false)
    expect(
      newestTurnIsPost(
        [
          {
            info: { role: "assistant" },
            parts: [{ type: "text", text: "x" }],
          },
        ],
        "x",
      ),
    ).toBe(false)
    expect(newestTurnIsPost([], "x")).toBe(false)
    expect(newestTurnIsPost(null, "x")).toBe(false)
  })
})

const originalFetch = globalThis.fetch
let db: Db
// The fake opencode: which sessions answer 404, the status map, the
// transcripts, and the HTTP status the prompt and message routes return.
let gone: Set<string>
let statusMap: Record<string, { type: string }>
let statusDown: boolean
let transcripts: Record<string, unknown[]>
let promptStatus: number
let messageStatus: number
// Runs after a prompt is recorded — a test uses it to make the prompt land
// upstream while its receipt is lost.
let onRead: (() => void) | null
let onPrompt: (() => void) | null
let calls: { url: string; init?: RequestInit }[]
let landed: Record<string, unknown>[]
let events: string[]

const hub = {
  emit: (_id: string, event: { type?: string }) => {
    events.push(event.type ?? "")
  },
} as unknown as EventHub

function installFetch() {
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    options?: RequestInit,
  ) => {
    const url = String(input)
    const init = options
    calls.push({ url, init })
    if (url.endsWith("/session/status"))
      return statusDown
        ? new Response("down", { status: 503 })
        : Response.json(statusMap)
    if (url.endsWith("/prompt_async")) {
      landed.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      onPrompt?.()
      return new Response("prompt", { status: promptStatus })
    }
    const message = url.match(/\/session\/([^/]+)\/message$/)
    if (message) {
      onRead?.()
      if (messageStatus !== 200)
        return new Response("nope", { status: messageStatus })
      return Response.json(transcripts[message[1] ?? ""] ?? [])
    }
    const session = url.match(/\/session\/([^/]+)$/)
    if (session && (!init?.method || init.method === "GET"))
      return gone.has(session[1] ?? "")
        ? new Response("nope", { status: 404 })
        : Response.json({ id: session[1], title: "worker:Research" })
    return Response.json({})
  }) as unknown as typeof fetch
}

function stalledTranscript(createdAt: number) {
  return [
    {
      info: { role: "user", time: { created: createdAt - 60_000 } },
      parts: [{ type: "text", text: "Map the OAuth paths" }],
    },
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
        time: { created: createdAt - 59_000, completed: createdAt - 58_000 },
      },
      parts: [],
    },
  ]
}

/** A council member stalled on a usage limit, its relaunch scheduled. */
function scheduled(
  message = "continue: finish the report",
  path = ":memory:",
): CronJob {
  db = openDatabase(path)
  db.createUser(user)
  db.ensureDesktop({
    userId: "u1",
    llmToken: "tok",
    opencodePassword: "pw",
    vikingKey: "v",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  db.createCouncil({
    id: "c1",
    userId: "u1",
    name: "auth-review",
    createdAt: 1,
  })
  db.setCouncilMember({
    councilId: "c1",
    userId: "u1",
    sessionId: "member",
    role: "Researcher",
    createdAt: 1,
  })
  db.createDelegationWatch({
    id: "w1",
    userId: "u1",
    kind: "council",
    creatorSessionId: "coordinator",
    subjectSessionId: "member",
    councilId: "c1",
    createdAt: 1,
    // The stall already woke the coordinator once.
    wokenAt: 1,
    pending: false,
  })
  const { job } = scheduleDeferredPost(db, "u1", "member", message, 5_000)
  transcripts = { member: stalledTranscript(job.createdAt) }
  // The coordinator is busy, so the lazy queue flush sends nothing.
  statusMap = { member: { type: "idle" }, coordinator: { type: "busy" } }
  return job
}

const promptsTo = (sessionId: string) =>
  calls.filter(
    (call) =>
      call.url.endsWith(`/session/${sessionId}/prompt_async`) &&
      call.init?.method === "POST",
  )

let startDesktop: ReturnType<typeof spyOn>

beforeEach(() => {
  gone = new Set()
  statusMap = {}
  statusDown = false
  transcripts = {}
  promptStatus = 200
  messageStatus = 200
  onPrompt = null
  onRead = null
  calls = []
  landed = []
  events = []
  installFetch()
  // Spied on top of the module mock: whichever registration a shared run
  // ends on, firing a job never reaches a real desktop.
  startDesktop = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
})

afterEach(() => {
  setSystemTime()
  globalThis.fetch = originalFetch
  startDesktop.mockRestore()
  db?.close()
})

describe("scheduling a deferred post", () => {
  test("stores a one-shot post row aimed at the member", () => {
    scheduled()
    const job = db.cronJobs("u1")[0]
    expect(job).toMatchObject({
      kind: "at",
      runKind: "post",
      targetSessionId: "member",
      message: "continue: finish the report",
      deleteAfterRun: true,
      enabled: true,
      atMs: 5_000,
      nextRunAt: 5_000,
      sessionId: null,
      script: null,
    })
    expect(job?.name).toBe("deferred-post member")
    // The scheduler's own listing sees it due at its time.
    expect(db.dueCronJobs(4_999).map((row) => row.id)).not.toContain(job?.id)
    expect(db.dueCronJobs(5_000).map((row) => row.id)).toContain(job?.id)
  })

  test("a second --at for the same member replaces the pending one", () => {
    scheduled("first idea")
    const first = db.cronJobs("u1")[0]
    const second = scheduleDeferredPost(
      db,
      "u1",
      "member",
      "corrected text",
      9_000,
    )
    expect(second.replaced).toBe(true)
    expect(db.cronJobById(first?.id ?? "", "u1")).toBeNull()
    const rows = db.postJobsForTarget("u1", "member")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: second.job.id,
      message: "corrected text",
      atMs: 9_000,
      nextRunAt: 9_000,
    })
    // Another member keeps its own slot.
    const other = scheduleDeferredPost(db, "u1", "other", "continue", 9_000)
    expect(other.replaced).toBe(false)
    expect(db.postJobsForTarget("u1", "member")).toHaveLength(1)
    expect(db.postJobsForTarget("u1", "other")).toHaveLength(1)
  })

  test("a failed replacement rolls back both the deletion and the new post", () => {
    const original = scheduled("keep this message")
    const insert = db.createCronJob.bind(db)
    const fail = spyOn(db, "createCronJob").mockImplementationOnce((job) => {
      insert(job)
      throw new Error("write failed")
    })
    try {
      expect(() =>
        scheduleDeferredPost(db, "u1", "member", "new message", 9_000),
      ).toThrow("write failed")
    } finally {
      fail.mockRestore()
    }
    expect(db.postJobsForTarget("u1", "member")).toEqual([original])
    expect(db.dueCronJobs(5_000).map((row) => row.id)).toContain(original.id)
  })

  test("the pending post reads back as a preview, and clearing drops it", () => {
    const long = `continue: ${"detail ".repeat(60)}`
    scheduled(long)
    const job = db.cronJobs("u1")[0]
    const view = pendingDeferredPost(db, "u1", "member")
    expect(view).toEqual({
      jobId: job?.id,
      at: "1970-01-01T00:00:05.000Z",
      atMs: 5_000,
      text: expect.stringContaining("continue: detail"),
    })
    expect(view?.text).toHaveLength(160)
    expect(pendingDeferredPost(db, "u1", "nobody")).toBeNull()
    expect(clearDeferredPosts(db, "u1", "member")).toBe(1)
    expect(pendingDeferredPost(db, "u1", "member")).toBeNull()
    expect(clearDeferredPosts(db, "u1", "member")).toBe(0)
  })
})

test("a spent one-shot script keeps its posted output and thread, but empty success stays quiet", async () => {
  const template = scheduled()
  const script = spyOn(docker, "opencodeScript")
  try {
    for (const stdout of ["", "x".repeat(9000)]) {
      const job: CronJob = {
        ...template,
        id: `script-${stdout.length}`,
        name: "Daily report",
        runKind: "script",
        script: "report",
        sessionId: "delivery",
        targetSessionId: null,
      }
      db.createCronJob(job)
      script.mockResolvedValue({
        code: 0,
        stdout,
        stderr: "",
        timedOut: false,
        spawnError: null,
      })
      expect(await fireCronJob(db, job, false, hub)).toBeNull()
      expect(db.cronJobById(job.id, job.userId)).toBeNull()
      const results = db.claimCronNotices(job.userId)
      if (!stdout) expect(results).toEqual([])
      else
        expect(results).toMatchObject([
          { summary: stdout, deliverySessionId: "delivery" },
        ])
    }
  } finally {
    script.mockRestore()
  }
})

function scriptJob() {
  const job: CronJob = {
    ...scheduled(),
    id: "daily",
    runKind: "script",
    script: "report",
    sessionId: "delivery",
    targetSessionId: null,
  }
  db.createCronJob(job)
  return job
}

for (const reason of [
  "deleted",
  "edited",
  "disabled",
  "rotated",
  "reclaimed",
]) {
  test(`a job ${reason} during startup cannot dispatch the old script`, async () => {
    const job = scriptJob()
    const script = spyOn(docker, "opencodeScript")
    startDesktop.mockImplementation(async () => {
      if (reason === "deleted") db.deleteCronJob(job.id, job.userId)
      if (reason === "edited")
        db.updateCronJob(job.id, job.userId, { script: "revised" })
      if (reason === "disabled") db.setDisabled(job.userId, true)
      if (reason === "rotated")
        db.rotateDesktopTokens(job.userId, {
          llmToken: "new",
          opencodePassword: "new",
          vikingKey: "new",
        })
      if (reason === "reclaimed") db.recoverCronDispatches()
    })
    try {
      const error = await fireCronJob(db, job, false, hub)
      expect(script).not.toHaveBeenCalled()
      expect(error).toContain("changed")
      expect(landed).toEqual([])
      expect(db.cronJobById(job.id, job.userId)?.runCount ?? 0).toBe(0)
      expect(db.recoverCronDispatches()).toBe(0)
    } finally {
      script.mockRestore()
    }
  })
}

test("a manual run of a paused job still works but cannot publish after deletion", async () => {
  const job = scriptJob()
  const paused = db.updateCronJob(job.id, job.userId, { enabled: false })
  if (!paused) throw new Error("missing fixture")
  const script = spyOn(docker, "opencodeScript").mockImplementation(
    async () => {
      db.deleteCronJob(job.id, job.userId)
      return {
        code: 0,
        stdout: "discarded",
        stderr: "",
        timedOut: false,
        spawnError: null,
      }
    },
  )
  try {
    const error = await fireCronJob(db, paused, true, hub)
    expect(script).toHaveBeenCalledTimes(1)
    expect(landed).toEqual([])
    expect(db.claimCronNotices(job.userId)).toEqual([])
    expect(error).toContain("changed")
  } finally {
    script.mockRestore()
  }
})

describe("fireCronJob with a deferred post", () => {
  test("a council closed during screen preparation cannot receive the relaunch", async () => {
    const job = scheduled()
    const screen = spyOn(screens, "provisionScreenPrompt").mockImplementation(
      async () => {
        db.deleteDelegationWatches("u1", "member")
        db.deleteCouncil("c1", "u1")
        return "screen"
      },
    )
    try {
      expect(await fireCronJob(db, job, false, hub)).toBeNull()
      expect(screen).toHaveBeenCalledTimes(1)
      expect(landed).toEqual([])
      expect(db.claimCronNotices("u1")[0]?.summary).toContain(
        "member's council was closed",
      )
    } finally {
      screen.mockRestore()
    }
  })
  test("a member waiting on a new question during setup is not relaunched", async () => {
    const job = scheduled()
    const screen = spyOn(screens, "provisionScreenPrompt").mockImplementation(
      async () => {
        db.createAgentQuestion({
          id: "question",
          source: "thread",
          runId: "member",
          threadId: "member",
          userId: "u1",
          messageId: "asked",
          label: "Report",
          spec: {
            kind: "approval",
            title: "Review",
            context: "Ready",
            question: "Proceed?",
            options: [],
            recommended: null,
          },
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        })
        return "screen"
      },
    )
    try {
      expect(await fireCronJob(db, job, false, hub)).toBeNull()
      expect(screen).toHaveBeenCalledTimes(1)
      expect(landed).toEqual([])
      expect(db.claimCronNotices("u1")[0]?.summary).toContain(
        "waiting for the user's answer",
      )
    } finally {
      screen.mockRestore()
    }
  })

  test("replacement during a transcript read cancels the original relaunch", async () => {
    const job = scheduled()
    onRead = () => {
      scheduleDeferredPost(db, job.userId, "member", "revised", 8000)
    }
    const error = await fireCronJob(db, job, false, hub)
    expect(landed).toEqual([])
    expect(error).toContain("changed")
    expect(db.claimCronNotices(job.userId)).toEqual([])
    expect(db.cronJobs(job.userId)).toMatchObject([
      { message: "revised", nextRunAt: 8000, runCount: 0 },
    ])
  })

  test("a failed wake cannot retry over an edited deferred post", async () => {
    const job = scheduled()
    startDesktop.mockImplementation(async () => {
      db.updateCronJob(job.id, job.userId, { message: "new", nextRunAt: 8000 })
      throw new Error("offline")
    })
    expect(await fireCronJob(db, job, false, hub)).toContain("changed")
    expect(db.cronJobById(job.id, job.userId)).toMatchObject({
      message: "new",
      nextRunAt: 8000,
      runCount: 0,
    })
  })

  test("a prelude failure re-arms the deferred post instead of stranding it", async () => {
    // A prelude throw (desktop capacity, missing image) used to leave the
    // row past due forever: no retry, no notice, `--scheduled` said none.
    const job = scheduled()
    startDesktop.mockRejectedValue(new Error("desktop capacity reached (429)"))
    const first = await fireCronJob(db, job, false, hub)
    expect(first).toContain("attempt 1 of 3 failed")
    expect(first).toContain("retrying in 2 min")
    const armed = db.cronJobById(job.id, "u1")
    if (!armed) throw new Error("re-armed row missing")
    expect(armed.nextRunAt ?? 0).toBeGreaterThan(Date.now() - 1000)
    // Once the desktop can start, the re-armed row delivers like a direct post.
    startDesktop.mockResolvedValue(undefined)
    expect(await fireCronJob(db, armed, false, hub)).toContain("no longer due")
    setSystemTime(armed.nextRunAt ?? 0)
    expect(await fireCronJob(db, armed, false, hub)).toBeNull()
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(promptsTo("member")).toHaveLength(1)
    // Three prelude failures give up with a failed outcome and no stranded row.
    const job2 = scheduled()
    startDesktop.mockRejectedValue(new Error("desktop capacity reached (429)"))
    let last: string | null = ""
    for (let fire = 0; fire < 3; fire++) {
      const current = db.cronJobById(job2.id, "u1")
      if (!current) throw new Error("pending post row missing")
      setSystemTime(Math.max(Date.now(), current.nextRunAt ?? 0))
      last = await fireCronJob(db, current, false, hub)
    }
    // The give-up return is the bare error; the counted outcome is what is
    // recorded and what the coordinator reads.
    expect(last).toBe("desktop capacity reached (429)")
    expect(db.cronJobById(job2.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0].summary).toContain("3 attempts")
  })

  test("delivers the stored message like a direct post, then reports", async () => {
    const job = scheduled()
    expect(await fireCronJob(db, job, false, hub)).toBeNull()
    // Exactly what `ob-thread post` sends: the text and the persona +
    // screen line (no model pick is stored for this member).
    expect(landed).toEqual([
      {
        parts: [{ type: "text", text: "continue: finish the report" }],
        system: expect.stringContaining(
          "This thread's screen id (also your session id, for ob-thread --from) is member.",
        ),
      },
    ])
    expect(String(landed[0]?.system)).not.toContain("ob-password request")
    // One prompt went out, to the member only.
    expect(promptsTo("member")).toHaveLength(1)
    expect(promptsTo("coordinator")).toHaveLength(0)
    // The one-shot row is gone; its outcome notice outlives it.
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]).toMatchObject({
      jobId: job.id,
      jobName: "deferred-post member",
      runSessionId: null,
      summary:
        'deferred relaunch delivered — member member was posted "continue: finish the report"',
    })
    // The coordinator learns the relaunch went out, on a row the flush keeps.
    const queued = db.threadQueue("u1", "coordinator")
    expect(queued).toHaveLength(1)
    expect(queued[0]?.text).toContain("[council: auth-review]")
    expect(queued[0]?.text).toContain("Deferred relaunch delivered")
    // The notice says when the outcome was written, right after its first
    // sentence (#341).
    expect(queued[0]?.text).toMatch(
      /^\[council: auth-review\] Deferred relaunch delivered: .* and is working again\. Emitted at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. Its completion wake follows/,
    )
    expect(isInternalPrompt(queued[0]?.text ?? "")).toBe(true)
    expect(JSON.parse(queued[0]?.meta ?? "null")).toMatchObject({
      kind: "notice",
      subject: "member",
      councilId: "c1",
    })
    // The relaunched turn must wake the coordinator again when it ends.
    expect(db.delegationWatchesBySubject("u1", "member")[0]?.wokenAt).toBeNull()
    expect(events).toEqual(["cron.notices", "queue.changed", "cron.changed"])
  })

  test("applies the member's stored model and effort", async () => {
    const job = scheduled()
    db.setThreadModel({
      userId: "u1",
      sessionId: "member",
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    expect(await fireCronJob(db, job, false)).toBeNull()
    expect(landed[0]).toMatchObject({
      model: { providerID: "prov", modelID: "reasoner" },
      variant: "high",
    })
  })

  test("skips and deletes the job when the member's session is gone", async () => {
    const job = scheduled()
    gone.add("member")
    expect(await fireCronJob(db, job, false, hub)).toBeNull()
    expect(landed).toHaveLength(0)
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch skipped (the member's session no longer exists",
    )
    const skipped = db.threadQueue("u1", "coordinator")[0]?.text ?? ""
    expect(skipped).toContain("Deferred relaunch skipped")
    expect(skipped).toMatch(
      /^\[council: auth-review\] Deferred relaunch skipped: .* — no prompt was sent\. Emitted at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. This is an automatic notice/,
    )
    expect(isInternalPrompt(skipped)).toBe(true)
  })

  test("skips when the member's council was closed but its session survived", async () => {
    const job = scheduled()
    // What a close leaves behind when the session itself is still served:
    // no council row, no watches, a stale membership row.
    db.deleteDelegationWatches("u1", "member")
    db.deleteCouncil("c1", "u1")
    db.setCouncilMember({
      councilId: "c1",
      userId: "u1",
      sessionId: "member",
      role: "Researcher",
      createdAt: 1,
    })
    expect(await fireCronJob(db, job, false)).toBeNull()
    expect(landed).toHaveLength(0)
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch skipped (the member's council was closed)",
    )
    // No coordinator is recorded for a closed council: nothing to wake.
    expect(db.threadQueue("u1", "coordinator")).toHaveLength(0)
  })

  test("skips when the member is already running", async () => {
    const job = scheduled()
    statusMap = { ...statusMap, member: { type: "busy" } }
    expect(await fireCronJob(db, job, false)).toBeNull()
    expect(landed).toHaveLength(0)
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch skipped (the member is already running",
    )
  })

  test("skips when a newer turn started after the relaunch was scheduled", async () => {
    const job = scheduled()
    transcripts = {
      member: [
        ...stalledTranscript(job.createdAt),
        {
          // Someone posted "continue" by hand in the meantime.
          info: { role: "user", time: { created: job.createdAt + 1 } },
          parts: [{ type: "text", text: "continue: picked up elsewhere" }],
        },
      ],
    }
    expect(await fireCronJob(db, job, false)).toBeNull()
    expect(landed).toHaveLength(0)
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch skipped (the member started a newer turn",
    )
  })

  test("a status route that is down still delivers on transcript evidence", async () => {
    const job = scheduled()
    statusDown = true
    expect(await fireCronJob(db, job, false)).toBeNull()
    expect(landed).toHaveLength(1)
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch delivered",
    )
  })

  test("an unreadable transcript is retried, never posted into blind", async () => {
    const job = scheduled()
    messageStatus = 500
    const error = await fireCronJob(db, job, false)
    expect(error).toContain("attempt 1 of 3 failed")
    expect(error).toContain("message list failed (500)")
    expect(landed).toHaveLength(0)
    // The row stays, re-armed two minutes out, with the attempt recorded.
    const kept = db.cronJobById(job.id, "u1")
    expect(kept).toMatchObject({
      runCount: 1,
      targetSessionId: "member",
      lastError: error,
    })
    expect(kept?.nextRunAt).toBeGreaterThanOrEqual(Date.now() + 60_000)
    expect(db.recentCronNotices("u1", 20)).toHaveLength(0)
    expect(db.threadQueue("u1", "coordinator")).toHaveLength(0)
  })

  test("a failed prompt is retried twice, then reported as failed", async () => {
    const job = scheduled()
    promptStatus = 500
    const first = await fireCronJob(db, job, false)
    expect(first).toContain("attempt 1 of 3 failed (prompt failed (500))")
    expect(db.cronJobById(job.id, "u1")?.nextRunAt).not.toBeNull()

    // Two attempts already spent: the third failure is the last. The
    // scheduler always fires a fresh row, so re-read it like dueCronJobs.
    db.recordCronRun(job.id, "prompt failed (500)")
    const third = db.cronJobById(job.id, "u1") as CronJob
    expect(third.runCount).toBe(2)
    setSystemTime(third.nextRunAt ?? 0)
    const last = await fireCronJob(db, third, false, hub)
    expect(last).toBe("prompt failed (500)")
    expect(landed).toHaveLength(2)
    expect(db.cronJobById(job.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch failed (3 attempts, last error: prompt failed (500))",
    )
    const queued = db.threadQueue("u1", "coordinator")[0]?.text ?? ""
    expect(queued).toContain("Deferred relaunch FAILED")
    expect(queued).toMatch(
      /^\[council: auth-review\] Deferred relaunch FAILED: .*\)\. Emitted at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. Post it directly/,
    )
    expect(isInternalPrompt(queued)).toBe(true)
    expect(queued).toContain(
      'ob-thread post member --at <time> "continue: ..."',
    )
  })

  test("a retry that lost its receipt never posts a second time", async () => {
    const job = scheduled()
    // The prompt lands upstream, but its receipt is lost.
    promptStatus = 500
    onPrompt = () => {
      transcripts = {
        ...transcripts,
        member: [
          ...(transcripts.member ?? []),
          {
            info: { role: "user", time: { created: Date.now() } },
            parts: [{ type: "text", text: "continue: finish the report" }],
          },
        ],
      }
    }
    expect(await fireCronJob(db, job, false)).toContain("attempt 1 of 3")
    const rearmed = db.cronJobById(job.id, "u1")
    expect(rearmed?.nextRunAt).not.toBeNull()
    promptStatus = 200
    setSystemTime(rearmed?.nextRunAt ?? 0)
    expect(await fireCronJob(db, rearmed as CronJob, false)).toBeNull()
    // The second attempt found its own prompt and posted nothing more.
    expect(landed).toHaveLength(1)
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch delivered",
    )
    expect(db.cronJobById(job.id, "u1")).toBeNull()
  })

  test("a post job with no target is spent without touching opencode", async () => {
    const job = scheduled()
    db.deleteCronJob(job.id, "u1")
    db.createCronJob({ ...job, targetSessionId: null })
    const bare = db.cronJobs("u1")[0] as CronJob
    expect(await fireCronJob(db, bare, false)).toBeNull()
    expect(landed).toHaveLength(0)
    expect(calls.some((call) => call.url.includes("/session/member"))).toBe(
      false,
    )
    expect(db.cronJobById(bare.id, "u1")).toBeNull()
    expect(db.recentCronNotices("u1", 20)[0]?.summary).toContain(
      "deferred relaunch skipped (the job names no target session)",
    )
  })
})

test("a scheduled post survives controller loss after delivery without replay", async () => {
  const childDir = process.env.TEST_CRON_CRASH_DIR
  if (childDir) {
    const job = scheduled(undefined, join(childDir, "control.sqlite"))
    onPrompt = () => {
      writeFileSync(join(childDir, "received"), job.id, { flag: "wx" })
      // Simulate loss after the upstream accepted the request, before any
      // local result, cleanup, or acknowledgement could be persisted.
      process.kill(process.pid, "SIGKILL")
    }
    await fireCronJob(db, job)
    throw Error("Expected the controller to stop at dispatch")
  }

  const dir = mkdtempSync(join(tmpdir(), "ob-cron-"))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "test",
        import.meta.path,
        "-t",
        "a scheduled post survives controller loss",
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TEST_CRON_CRASH_DIR: dir,
        },
        timeout: 15000,
        stderr: "inherit",
      },
    )
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    const jobId = readFileSync(join(dir, "received"), "utf8")
    db = openDatabase(join(dir, "control.sqlite"))
    const timer = startCronScheduler(db)
    clearInterval(timer)
    expect(db.cronJobById(jobId, "u1")).toMatchObject({
      nextRunAt: null,
      runCount: 0,
      lastError: expect.stringContaining("interrupted"),
    })
    expect(db.dueCronJobs(Date.now())).toEqual([])
    const stale = db.updateCronJob(jobId, "u1", {
      enabled: true,
      nextRunAt: 5000,
    })
    if (!stale) throw Error("Missing interrupted post")
    expect(stale.nextRunAt).toBeNull()
    expect(await fireCronJob(db, { ...stale, nextRunAt: 5000 })).toContain(
      "no longer due",
    )
    expect(startDesktop).not.toHaveBeenCalled()
    expect(landed).toHaveLength(0)
    expect(db.recoverCronDispatches()).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20000)

test("restarting after a deferred retry preserves the attempt count and time across enable changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-retry-"))
  try {
    const path = join(dir, "control.sqlite")
    const job = scheduled(undefined, path)
    expect(db.claimCronOccurrence(job, 5000, null)).toBeString()
    deferredPostFailure(db, job, "busy", hub, 5000)
    db.close()
    db = openDatabase(path)
    expect(db.recoverCronDispatches()).toBe(1)
    for (const enabled of [false, true]) {
      const changed = db.updateCronJob(job.id, job.userId, {
        enabled,
        nextRunAt: nextRunMs(job),
      })
      expect(changed).toMatchObject({ runCount: 1, nextRunAt: 125000 })
      expect(db.dueCronJobs(124999)).toHaveLength(0)
      expect(db.dueCronJobs(125000)).toHaveLength(enabled ? 1 : 0)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
