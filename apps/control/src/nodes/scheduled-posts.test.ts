import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { scheduleDeferredPost } from "../thread-post"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopFleet } from "./fleet"
import { type PostApproval, sweepAssignedPosts } from "./scheduled-posts"
import { desktopEntry, type NodeFixture, startNode } from "./ssh-test-support"

const thread = "ses_demo"
const text = "Scheduled greeting"
function setup(path?: string) {
  const { db, store, placement, close } = fixture(path)
  account(db, "alice")
  personalMemory(db)
  const { job } = scheduleDeferredPost(
    db,
    "alice",
    thread,
    text,
    Date.now() - 100,
  )
  const grant: PostApproval = {
    generation: placement.generation,
    revision: 0,
    resume: false,
    providerID: "fixture",
    modelID: "chat",
    expiresAt: Date.now() + 110000,
    current: () => true,
  }
  const state = {
    wakes: 0,
    writes: [] as string[],
    before: (_phase: string) => {},
    status: "idle",
    messages: [
      {
        info: {
          id: "m",
          sessionID: thread,
          role: "assistant",
          time: { created: 1 },
        },
        parts: [],
      },
    ] as unknown,
  }
  const fleet: Parameters<typeof sweepAssignedPosts>[1] = {
    generationFor: () => placement.generation,
    coordinator: {
      start() {
        throw Error("unexpected resume")
      },
      async ensure() {
        state.wakes++
        store.started("node", "wake1")
        state.before("wake")
      },
      history(_target, current) {
        return {
          current,
          async read(query) {
            state.before(query.kind)
            if (query.kind === "sessions")
              return [{ id: thread, title: "demo" }]
            if (query.kind === "status")
              return { [thread]: { type: state.status } }
            return state.messages
          },
        }
      },
      async prompt(_target, current, _signal, id, body) {
        if (!current() || id !== thread) throw Error()
        state.writes.push(body)
        state.before("write")
      },
    },
  }
  const sweep = () =>
    sweepAssignedPosts(db, fleet, () => grant, new AbortController().signal)
  return { db, store, placement, close, job, grant, state, sweep, fleet }
}

test("one due occurrence claims before wake and concurrent sweeps cannot double post", async () => {
  const { db, job, close, state, sweep } = setup()
  try {
    state.before = () => {
      expect(db.dueCronJobs(Date.now())).toHaveLength(0)
    }
    const results = await Promise.all([sweep(), sweep()])
    expect(results.map((r) => r.delivered).sort()).toEqual([0, 1])
    expect(state.wakes).toBe(1)
    expect(state.writes.map((body) => JSON.parse(body))).toEqual([
      {
        agent: "build",
        model: { providerID: "fixture", modelID: "chat" },
        parts: [{ type: "text", text }],
      },
    ])
    expect(db.cronJobById(job.id, "alice")).toBeNull()
    expect(db.unreadCronNotices("alice")[0]?.summary).toContain("delivered")
  } finally {
    close()
  }
})

test("stale, expired, revoked and unsupported approvals leave the occurrence due without waking", async () => {
  const { db, close, state, sweep, grant } = setup()
  try {
    const valid = { ...grant }
    for (const changes of [
      { expiresAt: 1 },
      { providerID: "obp-rejected" },
      { generation: "other" },
      { revision: 1 },
      { current: () => false },
    ]) {
      Object.assign(grant, valid, changes)
      expect((await sweep()).unclaimed).toBe(1)
    }
    expect(db.dueCronJobs(Date.now())).toHaveLength(1)
    expect(state.wakes).toBe(0)
  } finally {
    close()
  }
})

test("delegation and cron delivery bindings block posts before wake and during preflight", async () => {
  for (const role of ["creator", "subject", "guard"]) {
    for (const phase of ["before", "status"]) {
      const { db, close, state, sweep, job } = setup()
      try {
        function bind() {
          if (role === "guard") {
            db.createCronJob({
              ...job,
              id: "guard",
              name: "plugin:example:guard",
              runKind: "auto",
              sessionId: thread,
              targetSessionId: null,
              nextRunAt: Date.now() + 60000,
            })
            return
          }
          db.createDelegationWatch({
            id: "watch",
            userId: job.userId,
            kind: "persona",
            creatorSessionId: role === "creator" ? thread : "ses_creator",
            subjectSessionId: role === "subject" ? thread : "ses_subject",
            councilId: null,
            createdAt: Date.now(),
            wokenAt: null,
            pending: false,
          })
        }
        if (phase === "before") bind()
        else
          state.before = (step) => {
            if (step === phase) bind()
          }
        const counts = await sweep()
        expect(state.wakes).toBe(phase === "before" ? 0 : 1)
        expect(state.writes).toHaveLength(0)
        expect(phase === "before" ? counts.unclaimed : counts.uncertain).toBe(1)
        expect(db.cronJobById(job.id, job.userId)?.nextRunAt).toBe(
          phase === "before" ? job.nextRunAt : null,
        )
      } finally {
        close()
      }
    }
  }
})

test("busy, newer and already delivered turns are spent without a write", async () => {
  for (const kind of ["busy", "newer", "delivered"]) {
    const { db, close, state, sweep } = setup()
    try {
      if (kind === "busy") state.status = "busy"
      else
        state.messages = [
          {
            info: {
              sessionID: thread,
              id: "m2",
              role: "user",
              time: { created: Date.now() + 1 },
            },
            parts: [{ type: "text", text: kind === "newer" ? "new" : text }],
          },
        ]
      expect(
        (await sweep())[kind === "delivered" ? "delivered" : "skipped"],
      ).toBe(1)
      expect(state.writes).toHaveLength(0)
      expect(db.cronJobs("alice")).toHaveLength(0)
    } finally {
      close()
    }
  }
})

test("preflight failures use the bounded retry budget without sending", async () => {
  const { db, close, state, sweep, job } = setup()
  try {
    state.messages = [
      { info: { id: "m", sessionID: "ses_other", role: "user" }, parts: [] },
    ]
    expect((await sweep()).retry).toBe(1)
    const next = db.cronJobById(job.id, "alice")
    expect(next?.runCount).toBe(1)
    expect(next?.nextRunAt).toBeGreaterThan(Date.now())
    db.setCronNextRun(job.id, job.createdAt - 2)
    expect((await sweep()).retry).toBe(1)
    expect(db.cronJobById(job.id, "alice")?.runCount).toBe(2)
    db.setCronNextRun(job.id, job.createdAt - 1)
    expect((await sweep()).failed).toBe(1)
    expect(db.cronJobById(job.id, "alice")).toBeNull()
    expect(db.unreadCronNotices("alice")).toHaveLength(1)
    expect(db.unreadCronNotices("alice")[0]?.summary).toContain("3 attempts")
    expect(state.writes).toHaveLength(0)
  } finally {
    close()
  }
})

test("an approval error leaves its job due and allows the next approved job to run", async () => {
  const { db, job, close, grant, fleet, state } = setup()
  try {
    scheduleDeferredPost(db, "alice", "ses_other", "other", Date.now() - 5000)
    const result = await sweepAssignedPosts(
      db,
      fleet,
      (review) => {
        if (review.id !== job.id) throw Error("offline")
        return grant
      },
      new AbortController().signal,
    )
    expect(result).toMatchObject({ delivered: 1, unclaimed: 1 })
    expect(state.writes).toHaveLength(1)
    expect(db.dueCronJobs(Date.now()).map((row) => row.message)).toEqual([
      "other",
    ])
  } finally {
    close()
  }
})

test("an older identical message is not a receipt and undated messages cannot authorize a send", async () => {
  for (const dated of [true, false]) {
    const { state, close, sweep } = setup()
    try {
      state.messages = [
        {
          info: {
            id: "m",
            sessionID: thread,
            role: "user",
            time: dated ? { created: 1 } : undefined,
          },
          parts: [{ type: "text", text }],
        },
      ]
      expect((await sweep())[dated ? "delivered" : "retry"]).toBe(1)
      expect(state.writes).toHaveLength(dated ? 1 : 0)
    } finally {
      close()
    }
  }
})

test("a question arriving during preflight spends the job without a retry", async () => {
  const { db, close, state, sweep } = setup()
  try {
    state.before = (phase) => {
      if (phase === "messages")
        db.createAgentQuestion({
          id: "q",
          userId: "alice",
          source: "thread",
          runId: "run",
          threadId: thread,
          messageId: "m",
          label: "Review",
          spec: {
            kind: "approval",
            title: "Review",
            context: "Ready",
            question: "Continue?",
            options: [],
            recommended: null,
          },
          createdAt: 1,
          expiresAt: Date.now() + 60000,
        })
    }
    expect((await sweep()).skipped).toBe(1)
    expect(db.cronJobs("alice")).toHaveLength(0)
    expect(state.writes).toHaveLength(0)
    expect(db.unreadCronNotices("alice")[0]?.summary).toContain("skipped")
  } finally {
    close()
  }
})

test("fence replacement, recovery, approval withdrawal and revision drift after the wake", async () => {
  for (const action of ["replace", "recover", "revoke", "sleep"]) {
    const { db, store, placement, close, state, sweep, grant } = setup()
    try {
      let issued = true
      grant.current = () => issued
      state.before = (phase) => {
        if (phase !== "status") return
        if (action === "replace")
          scheduleDeferredPost(
            db,
            "alice",
            thread,
            "replacement",
            Date.now() + 60000,
          )
        if (action === "recover") db.recoverCronDispatches()
        if (action === "revoke") issued = false
        if (action === "sleep") store.desktopIntent(placement, "sleeping")
      }
      expect((await sweep()).uncertain).toBe(1)
      expect(state.writes).toHaveLength(0)
      if (action === "replace")
        expect(db.cronJobs("alice")[0].message).toBe("replacement")
      expect(db.unreadCronNotices("alice")).toHaveLength(0)
    } finally {
      close()
    }
  }
})

test("lost submission receipt cannot cause a second post after reopening SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-post-"))
  const path = join(dir, "pilot.db")
  try {
    const { job, close, state, sweep } = setup(path)
    try {
      state.before = (phase) => {
        if (phase === "write") throw Error("private failure")
      }
      expect((await sweep()).uncertain).toBe(1)
      expect(state.writes).toHaveLength(1)
    } finally {
      close()
    }
    const db = openDatabase(path)
    try {
      expect(db.dueCronJobs(Date.now() + 86400000)).toHaveLength(0)
      expect(db.claimCronOccurrence(job, Date.now(), null)).toBeNull()
      expect(db.cronJobById(job.id, "alice")?.lastError).toContain(
        "interrupted",
      )
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "a scheduled post resumes only its assigned SSH desktop and submits the native turn",
  async () => {
    const { db, store, placement, grant, close } = setup()
    let host: NodeFixture | undefined
    try {
      host = await startNode(placement, "scheduled")
      const fleet = desktopFleet(
        store,
        [desktopEntry(placement, host)],
        () => "fixturescheduled",
      )
      const target = { owner: "alice", generation: placement.generation }
      try {
        await fleet.coordinator.ensure(target)
        await fleet.coordinator.sleep(target, 0)
        grant.revision = 1
        const sweep = () =>
          sweepAssignedPosts(
            db,
            fleet,
            () => grant,
            new AbortController().signal,
          )
        expect((await sweep()).unclaimed).toBe(1)
        expect(store.activeByGeneration(placement.generation)?.observed).toBe(
          "sleeping",
        )
        grant.resume = true
        expect((await sweep()).delivered).toBe(1)
        expect(store.activeByGeneration(placement.generation)?.revision).toBe(2)
        const source = fleet.coordinator.history(target, () => true)
        const messages = await source?.read(
          { kind: "messages", session: thread },
          AbortSignal.timeout(5000),
        )
        expect(Array.isArray(messages)).toBe(true)
        expect((messages as { parts: unknown[] }[]).at(-1)?.parts).toEqual([
          { type: "text", text },
        ])
        expect((await sweep()).delivered).toBe(0)
      } finally {
        await fleet.coordinator.shutdown()
      }
    } finally {
      await host?.close()
      close()
    }
  },
  120000,
)
