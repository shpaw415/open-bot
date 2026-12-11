import { afterEach, describe, expect, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import { splitForkBoundary, splitThread } from "./thread-split"

const msg = (id: string, role = "user", created?: number) => ({
  info: { id, role, ...(created === undefined ? {} : { time: { created } }) },
  parts: [],
})

describe("splitForkBoundary", () => {
  const list = [msg("m1"), msg("m2", "assistant"), msg("m3")]

  test("a middle message forks at the following raw message", () => {
    expect(splitForkBoundary(list, "m2")).toEqual({
      forkMessageId: "m3",
      copied: 2,
    })
  })

  test("the first message forks at the second", () => {
    expect(splitForkBoundary(list, "m1")).toEqual({
      forkMessageId: "m2",
      copied: 1,
    })
  })

  test("the last message needs no boundary (full copy)", () => {
    expect(splitForkBoundary(list, "m3")).toEqual({
      forkMessageId: null,
      copied: 3,
    })
  })

  test("an unknown message is missing", () => {
    expect(splitForkBoundary(list, "nope")).toBe("missing")
    expect(splitForkBoundary([], "m1")).toBe("missing")
  })

  test("a following message without an id is unreadable", () => {
    expect(splitForkBoundary([msg("m1"), { info: {}, parts: [] }], "m1")).toBe(
      "unreadable",
    )
  })
})

type BindingCall =
  | ["persona", string, string, string]
  | ["model", Record<string, unknown>]
  | ["dir", string, string, string]

function stubDb() {
  const calls: BindingCall[] = []
  const db = {
    threadPersona: (_userId: string, sessionId: string) =>
      sessionId === "s1"
        ? { userId: "u1", sessionId: "s1", personaId: "p1" }
        : null,
    setThreadPersona: (userId: string, sessionId: string, personaId: string) =>
      calls.push(["persona", userId, sessionId, personaId]),
    threadModel: (_userId: string, sessionId: string) =>
      sessionId === "s1"
        ? {
            userId: "u1",
            sessionId: "s1",
            providerId: "prov",
            modelId: "reasoner",
            effort: "high",
            agent: "build-unlimited",
          }
        : null,
    setThreadModel: (row: Record<string, unknown>) =>
      calls.push(["model", row]),
    threadDirAssignments: () => [
      { userId: "u1", sessionId: "s1", dirId: "d1" },
      { userId: "u1", sessionId: "other", dirId: "d2" },
    ],
    setThreadDir: (userId: string, sessionId: string, dirId: string) =>
      calls.push(["dir", userId, sessionId, dirId]),
  } as unknown as Db
  return { db, calls }
}

const originalFetch = globalThis.fetch
let forkCalls: { url: string; body: unknown }[] = []
let sessionRow: Record<string, unknown> = { id: "s1", title: "Chat" }
let sessionStatus = 200
let statusType: string | null = null
let forkStatus = 200
let listStatus = 200

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/session/s1/fork")) {
      forkCalls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      if (forkStatus !== 200)
        return new Response("boom", { status: forkStatus })
      return Response.json({ id: "ses_new", title: "Chat (fork #1)" })
    }
    if (url.endsWith("/session/s1/message")) {
      if (listStatus !== 200)
        return new Response("boom", { status: listStatus })
      // m3 is the boundary of a split at m2: what came after it was
      // never in that branch's history.
      return Response.json([
        msg("m1", "user", 1000),
        msg("m2", "assistant", 2000),
        msg("m3", "user", 3000),
      ])
    }
    if (url.endsWith("/session/status"))
      return Response.json(statusType ? { s1: { type: statusType } } : {})
    if (url.endsWith("/session/s1")) {
      if (sessionStatus !== 200)
        return new Response("gone", { status: sessionStatus })
      return Response.json(sessionRow)
    }
    return new Response(`unexpected ${url}`, { status: 500 })
  }) as unknown as typeof fetch
}

afterEach(() => {
  globalThis.fetch = originalFetch
  forkCalls = []
  sessionRow = { id: "s1", title: "Chat" }
  sessionStatus = 200
  statusType = null
  forkStatus = 200
  listStatus = 200
})

function split(body: Record<string, unknown>, db: Db) {
  installFetch()
  return splitThread({
    db,
    userId: "u1",
    base: "http://opencode:4096",
    headers: { authorization: "Basic x" },
    sessionId: "s1",
    body,
  })
}

describe("splitThread", () => {
  test("splits at a middle message and copies the bindings", async () => {
    const { db, calls } = stubDb()
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({
      id: "ses_new",
      title: "Chat (fork #1)",
      sourceId: "s1",
      messageId: "m2",
      copiedMessages: 2,
      // No delegation store on this stub: nothing to hand over, never an error.
      delegations: { watches: 0, queued: 0 },
    })
    // Fork is exclusive: the boundary is the message AFTER the selected one.
    expect(forkCalls).toEqual([
      {
        url: "http://opencode:4096/session/s1/fork",
        body: { messageID: "m3" },
      },
    ])
    expect(calls).toEqual([
      ["persona", "u1", "ses_new", "p1"],
      [
        "model",
        {
          userId: "u1",
          sessionId: "ses_new",
          providerId: "prov",
          modelId: "reasoner",
          effort: "high",
          // the fork continues the conversation on the same step cap (#168)
          agent: "build-unlimited",
        },
      ],
      ["dir", "u1", "ses_new", "d1"],
    ])
  })

  test("a value opencode would refuse is never copied as the step-cap binding", async () => {
    const { db, calls } = stubDb()
    db.threadModel = ((_userId: string, sessionId: string) =>
      sessionId === "s1"
        ? {
            userId: "u1",
            sessionId: "s1",
            providerId: "prov",
            modelId: "reasoner",
            effort: null,
            agent: "plugin-agent",
          }
        : null) as typeof db.threadModel
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(201)
    expect(calls).toContainEqual([
      "model",
      {
        userId: "u1",
        sessionId: "ses_new",
        providerId: "prov",
        modelId: "reasoner",
        effort: null,
      },
    ])
  })

  test("splitting at the last message forks with no boundary", async () => {
    const { db } = stubDb()
    const res = await split({ messageId: "m3" }, db)
    expect(res.status).toBe(201)
    expect(forkCalls[0]?.body).toEqual({})
    expect((await res.json()).copiedMessages).toBe(3)
  })

  test("accepts the messageID spelling", async () => {
    const { db } = stubDb()
    const res = await split({ messageID: "m1" }, db)
    expect(res.status).toBe(201)
    expect(forkCalls[0]?.body).toEqual({ messageID: "m2" })
  })

  test("a missing or blank messageId is a 400 and never forks", async () => {
    const { db } = stubDb()
    expect((await split({}, db)).status).toBe(400)
    expect((await split({ messageId: "  " }, db)).status).toBe(400)
    expect((await split({ messageId: 7 }, db)).status).toBe(400)
    expect(forkCalls).toEqual([])
  })

  test("an unknown message is a 400 and never forks", async () => {
    const { db } = stubDb()
    const res = await split({ messageId: "gone" }, db)
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("message_not_found")
    expect(forkCalls).toEqual([])
  })

  test("a busy thread is a 409 and never forks", async () => {
    statusType = "busy"
    const { db } = stubDb()
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("thread_busy")
    expect(forkCalls).toEqual([])
  })

  test("a subagent session cannot be split", async () => {
    sessionRow = { id: "s1", title: "Helper", parentID: "root" }
    const { db } = stubDb()
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("not_top_level")
  })

  test("hidden worker:/cron-run: threads cannot be split", async () => {
    const { db } = stubDb()
    sessionRow = { id: "s1", title: "worker:job" }
    expect((await (await split({ messageId: "m2" }, db)).json()).code).toBe(
      "hidden_thread",
    )
    sessionRow = { id: "s1", title: "cron-run:nightly" }
    expect((await split({ messageId: "m2" }, db)).status).toBe(400)
    expect(forkCalls).toEqual([])
  })

  test("a missing thread is a 404", async () => {
    sessionStatus = 404
    const { db } = stubDb()
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(404)
    expect(forkCalls).toEqual([])
  })

  test("upstream failures are 502s", async () => {
    const { db } = stubDb()
    listStatus = 500
    expect((await split({ messageId: "m2" }, db)).status).toBe(502)
    listStatus = 200
    forkStatus = 500
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe("fork_failed")
  })

  test("the branch takes over the delegations its history shows", async () => {
    const db = openDatabase(":memory:")
    const watch = (
      id: string,
      subject: string,
      councilId: string,
      at: number,
    ) =>
      db.createDelegationWatch({
        id,
        userId: "u1",
        kind: "council",
        creatorSessionId: "s1",
        subjectSessionId: subject,
        councilId,
        createdAt: at,
        wokenAt: null,
        pending: false,
      })
    // A council the copied messages show, one the source started after the
    // fork point, and another thread's.
    watch("shown", "member-a", "c1", 2500)
    watch("later", "member-b", "c2", 3500)
    db.createDelegationWatch({
      id: "theirs",
      userId: "u1",
      kind: "council",
      creatorSessionId: "other",
      subjectSessionId: "member-x",
      councilId: "c1",
      createdAt: 100,
      wokenAt: null,
      pending: false,
    })
    const queued = (id: string, text: string, meta: string | null) =>
      db.enqueueThreadMessage({
        id,
        userId: "u1",
        sessionId: "s1",
        text,
        files: "[]",
        meta,
        createdAt: 1,
      })
    queued(
      "held",
      "wake nobody read",
      JSON.stringify({ kind: "delegation", councilId: "c1", emittedAt: 2600 }),
    )
    queued("typed", "typed by the user", null)

    installFetch()
    const res = await splitThread({
      db,
      userId: "u1",
      base: "http://opencode:4096",
      headers: { authorization: "Basic x" },
      sessionId: "s1",
      body: { messageId: "m2" },
    })
    expect(res.status).toBe(201)
    expect((await res.json()).delegations).toEqual({ watches: 1, queued: 1 })

    expect(
      db.delegationWatchesByCreator("u1", "ses_new").map((row) => row.id),
    ).toEqual(["shown"])
    expect(
      db.delegationWatchesByCreator("u1", "s1").map((row) => row.id),
    ).toEqual(["later"])
    expect(
      db.delegationWatchesByCreator("u1", "other").map((row) => row.id),
    ).toEqual(["theirs"])
    expect(db.threadForks("u1")).toEqual([
      {
        userId: "u1",
        sessionId: "ses_new",
        sourceSessionId: "s1",
        messageId: "m2",
        createdAt: expect.any(Number),
      },
    ])
    expect(db.threadQueue("u1", "ses_new").map((row) => row.text)).toEqual([
      "wake nobody read",
    ])
    expect(db.threadQueue("u1", "s1").map((row) => row.text)).toEqual([
      "typed by the user",
    ])
    db.close()
  })

  test("a branch of the whole thread takes the source's latest council too", async () => {
    const db = openDatabase(":memory:")
    db.createDelegationWatch({
      id: "latest",
      userId: "u1",
      kind: "council",
      creatorSessionId: "s1",
      subjectSessionId: "member-b",
      councilId: "c2",
      createdAt: 3500,
      wokenAt: null,
      pending: false,
    })
    installFetch()
    const res = await splitThread({
      db,
      userId: "u1",
      base: "http://opencode:4096",
      headers: { authorization: "Basic x" },
      sessionId: "s1",
      body: { messageId: "m3" },
    })
    expect(res.status).toBe(201)
    expect((await res.json()).delegations).toEqual({ watches: 1, queued: 0 })
    expect(
      db.delegationWatchesByCreator("u1", "ses_new").map((row) => row.id),
    ).toEqual(["latest"])
    db.close()
  })

  test("a failing handover never fails the split", async () => {
    const { db, calls } = stubDb()
    db.threadForks = () => {
      throw new Error("lineage unreadable")
    }
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(201)
    expect((await res.json()).delegations).toEqual({ watches: 0, queued: 0 })
    // The other bindings were still copied.
    expect(calls.map((call) => call[0])).toEqual(["persona", "model", "dir"])
  })

  test("no bindings are written when the source has none", async () => {
    const calls: BindingCall[] = []
    const db = {
      threadPersona: () => null,
      setThreadPersona: () => calls.push(["persona", "", "", ""]),
      threadModel: () => null,
      setThreadModel: (row: Record<string, unknown>) =>
        calls.push(["model", row]),
      threadDirAssignments: () => [],
      setThreadDir: () => calls.push(["dir", "", "", ""]),
    } as unknown as Db
    const res = await split({ messageId: "m2" }, db)
    expect(res.status).toBe(201)
    expect(calls).toEqual([])
  })
})
