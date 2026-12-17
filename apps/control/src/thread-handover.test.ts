import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import { delegationCreatorOf, handleDelegationIdle } from "./delegations"
import * as docker from "./docker"
import {
  forkAncestors,
  forkFamily,
  forkHandoverLine,
  forkIdentityLine,
  forkLineage,
  handOverDelegations,
  handoverWatches,
  releaseBranchDelegations,
  splitBoundaryTime,
} from "./thread-handover"
import { cleanupDeletedThread } from "./threads"

const watch = (
  id: string,
  creatorSessionId: string,
  subjectSessionId: string,
  createdAt: number,
  councilId: string | null = "c1",
) => ({
  id,
  userId: "u1",
  kind: "council" as const,
  creatorSessionId,
  subjectSessionId,
  councilId,
  createdAt,
  wokenAt: null,
  pending: false,
})

const fork = (
  sessionId: string,
  sourceSessionId: string,
  createdAt: number,
) => ({
  userId: "u1",
  sessionId,
  sourceSessionId,
  messageId: "m",
  createdAt,
})

const stamped = (id: string, created: unknown) => ({
  info: { id, role: "user", time: { created } },
  parts: [],
})

describe("splitBoundaryTime", () => {
  test("is when the first message the branch does not hold was created", () => {
    const list = [stamped("m1", 100), stamped("m2", 200), stamped("m3", 300)]
    expect(splitBoundaryTime(list, 1)).toBe(200)
    expect(splitBoundaryTime(list, 2)).toBe(300)
  })

  test("a branch holding the whole thread has no boundary", () => {
    expect(
      splitBoundaryTime([stamped("m1", 100), stamped("m2", 200)], 2),
    ).toBeNull()
    expect(splitBoundaryTime([], 0)).toBeNull()
  })

  test("an unreadable stamp is no boundary rather than a guessed one", () => {
    expect(
      splitBoundaryTime([stamped("m1", 100), stamped("m2", "soon")], 1),
    ).toBeNull()
    expect(
      splitBoundaryTime([stamped("m1", 100), { info: {}, parts: [] }], 1),
    ).toBeNull()
    expect(
      splitBoundaryTime([stamped("m1", 100), stamped("m2", NaN)], 1),
    ).toBeNull()
  })
})

describe("forkLineage", () => {
  const forks = [
    fork("branch-a", "source", 100),
    fork("branch-of-a", "branch-a", 200),
    fork("branch-b", "source", 300),
    fork("unrelated", "elsewhere", 150),
  ]

  test("walks the source down through every split", () => {
    expect([...forkLineage("source", forks)].sort()).toEqual([
      "branch-a",
      "branch-b",
      "branch-of-a",
      "source",
    ])
    expect([...forkLineage("branch-a", forks)].sort()).toEqual([
      "branch-a",
      "branch-of-a",
    ])
    expect([...forkLineage("branch-of-a", forks)]).toEqual(["branch-of-a"])
  })

  test("a thread that never split is a lineage of one, even in a loop", () => {
    expect([...forkLineage("lonely", forks)]).toEqual(["lonely"])
    const loop = [fork("a", "b", 1), fork("b", "a", 1)]
    expect([...forkLineage("a", loop)].sort()).toEqual(["a", "b"])
  })
})

describe("handoverWatches", () => {
  test("takes the source's delegations up to the fork boundary, not the later ones", () => {
    const watches = [
      watch("at", "source", "member-1", 500),
      watch("before", "source", "member-2", 400),
      watch("after", "source", "member-3", 501),
    ]
    expect(
      handoverWatches({
        watches,
        forks: [],
        source: "source",
        boundaryAt: 500,
      }).map((row) => row.id),
    ).toEqual(["at", "before"])
  })

  test("a branch of the whole thread takes every delegation the source holds", () => {
    const watches = [
      watch("w1", "source", "member-1", 10),
      watch("w2", "source", "member-2", 20),
    ]
    expect(
      handoverWatches({
        watches,
        forks: [],
        source: "source",
        boundaryAt: null,
      }).map((row) => row.id),
    ).toEqual(["w1", "w2"])
  })

  test("never another thread's, even one that shares the council", () => {
    const watches = [watch("w1", "stranger", "member-1", 10)]
    expect(
      handoverWatches({
        watches,
        forks: [],
        source: "source",
        boundaryAt: null,
      }),
    ).toEqual([])
  })

  test("takes what an earlier branch inherited, leaves the councils it started", () => {
    // The source was split at 300 already: `older` inherited the council
    // created at 100 and started its own at 800. A second split of the source
    // at 900 sees the first council in its history, never the second.
    const forks = [fork("older", "source", 300)]
    const watches = [
      watch("inherited", "older", "member-1", 100),
      watch("own", "older", "member-2", 800),
      watch("still-source", "source", "member-3", 50),
      watch("too-late", "source", "member-4", 950),
    ]
    expect(
      handoverWatches({
        watches,
        forks,
        source: "source",
        boundaryAt: 900,
      }).map((row) => row.id),
    ).toEqual(["inherited", "still-source"])
    // A split from before any of them existed in the history moves nothing.
    expect(
      handoverWatches({ watches, forks, source: "source", boundaryAt: 40 }),
    ).toEqual([])
  })

  test("a council an intermediate branch started never travels back up", () => {
    // source → a (300) → b (600). `a` started a council at 350 which `b`
    // inherited at its own split, and another at 450 it still runs. A second
    // split of the source finds only the council from its own history (100):
    // its history never showed `a`'s two.
    const forks = [fork("a", "source", 300), fork("b", "a", 600)]
    const watches = [
      watch("shared", "b", "member-1", 100),
      watch("started-by-a", "b", "member-2", 350),
      watch("also-a", "a", "member-3", 450),
    ]
    expect(
      handoverWatches({
        watches,
        forks,
        source: "source",
        boundaryAt: null,
      }).map((row) => row.id),
    ).toEqual(["shared"])
    // Splitting `a` instead: all three are in `a`'s history.
    expect(
      handoverWatches({ watches, forks, source: "a", boundaryAt: null }).map(
        (row) => row.id,
      ),
    ).toEqual(["shared", "started-by-a", "also-a"])
  })

  test("a watch from before a branch's own split, held by a branch below", () => {
    // source → a (split at 300) → b (split at 600): the council created at
    // 100 travelled to a, then to b. The newest split of the source finds it.
    const forks = [fork("a", "source", 300), fork("b", "a", 600)]
    const watches = [
      watch("travelled", "b", "member-1", 100),
      watch("a-own", "a", "member-2", 450),
    ]
    expect(
      handoverWatches({
        watches,
        forks,
        source: "source",
        boundaryAt: null,
      }).map((row) => row.id),
    ).toEqual(["travelled"])
  })
})

describe("handOverDelegations", () => {
  let db: Db
  afterEach(() => db?.close())

  const queued = (
    sessionId: string,
    text: string,
    meta: string | null,
    createdAt = 1,
  ) =>
    db.enqueueThreadMessage({
      id: `q-${sessionId}-${text}`,
      userId: "u1",
      sessionId,
      text,
      files: "[]",
      meta,
      createdAt,
    })

  test("the branch takes the watches and the wake rows queued for them", () => {
    db = openDatabase(":memory:")
    db.createDelegationWatch(watch("w1", "source", "member-1", 10, "c1"))
    db.createDelegationWatch(watch("w2", "source", "member-2", 20, "c1"))
    db.createDelegationWatch(watch("w3", "source", "later", 900, "c2"))
    db.createDelegationWatch(watch("w4", "stranger", "theirs", 5, "c1"))
    // A wake deferred while its coordinator was busy travels still deferred.
    db.markDelegationsPending("u1", ["w2"])
    db.markDelegationsWoken("u1", ["w1"], 55)
    queued(
      "source",
      "held wake",
      JSON.stringify({ kind: "delegation", councilId: "c1", emittedAt: 60 }),
    )
    queued(
      "source",
      "relaunch notice",
      JSON.stringify({ kind: "notice", subject: "member-1", emittedAt: 70 }),
    )
    queued(
      "source",
      "stale update",
      JSON.stringify({ kind: "interim", subject: "member-2", emittedAt: 65 }),
    )
    queued(
      "source",
      "wake of the later council",
      JSON.stringify({ kind: "delegation", councilId: "c2", emittedAt: 950 }),
    )
    queued("source", "typed by the user", null)
    queued(
      "stranger",
      "someone else's wake",
      JSON.stringify({ kind: "delegation", councilId: "c1", emittedAt: 80 }),
    )

    const result = handOverDelegations(db, {
      userId: "u1",
      source: "source",
      branch: "branch",
      messageId: "m2",
      boundaryAt: 500,
      createdAt: 1000,
    })

    expect(result).toEqual({ watches: 2, queued: 3 })
    expect(
      db
        .delegationWatchesByCreator("u1", "branch")
        .map((row) => row.id)
        .sort(),
    ).toEqual(["w1", "w2"])
    // Wake state is the member's, not the coordinator's: it travels as it was.
    const [w1] = db.delegationWatchesBySubject("u1", "member-1")
    const [w2] = db.delegationWatchesBySubject("u1", "member-2")
    expect([w1?.wokenAt, w1?.pending]).toEqual([55, false])
    expect([w2?.wokenAt, w2?.pending]).toEqual([null, true])
    expect(
      db.delegationWatchesByCreator("u1", "source").map((row) => row.id),
    ).toEqual(["w3"])
    expect(
      db.delegationWatchesByCreator("u1", "stranger").map((row) => row.id),
    ).toEqual(["w4"])
    expect(db.threadForks("u1")).toEqual([
      {
        userId: "u1",
        sessionId: "branch",
        sourceSessionId: "source",
        messageId: "m2",
        createdAt: 1000,
      },
    ])
    // Only what names a moved delegation follows: the user's message, the
    // wake of the council that stayed and another thread's queue do not.
    expect(db.threadQueue("u1", "branch").map((row) => row.text)).toEqual([
      "held wake",
      "relaunch notice",
      "stale update",
    ])
    expect(db.threadQueue("u1", "source").map((row) => row.text)).toEqual([
      "wake of the later council",
      "typed by the user",
    ])
    expect(db.threadQueue("u1", "stranger").map((row) => row.text)).toEqual([
      "someone else's wake",
    ])
  })

  test("takes a delegation over from the earlier branch that was holding it", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("older", "source", 300))
    db.createDelegationWatch(watch("inherited", "older", "member-1", 100))
    db.createDelegationWatch(watch("own", "older", "member-2", 800, "c2"))
    db.createDelegationWatch(
      watch("still-source", "source", "member-3", 50, "c3"),
    )
    queued(
      "older",
      "wake of the inherited one",
      JSON.stringify({
        kind: "holder",
        councilId: "c1",
        subject: "member-1",
        emittedAt: 400,
      }),
    )
    queued(
      "older",
      "wake of its own council",
      JSON.stringify({ kind: "delegation", councilId: "c2", emittedAt: 900 }),
    )
    queued(
      "source",
      "wake the source never read",
      JSON.stringify({ kind: "delegation", councilId: "c3", emittedAt: 350 }),
    )

    const result = handOverDelegations(db, {
      userId: "u1",
      source: "source",
      branch: "newest",
      messageId: "m9",
      boundaryAt: null,
      createdAt: 1000,
    })

    expect(result).toEqual({ watches: 2, queued: 2 })
    expect(
      db
        .delegationWatchesByCreator("u1", "newest")
        .map((row) => row.id)
        .sort(),
    ).toEqual(["inherited", "still-source"])
    expect(
      db.delegationWatchesByCreator("u1", "older").map((row) => row.id),
    ).toEqual(["own"])
    expect(db.delegationWatchesByCreator("u1", "source")).toEqual([])
    expect(db.threadQueue("u1", "newest").map((row) => row.text)).toEqual([
      "wake of the inherited one",
      "wake the source never read",
    ])
    expect(db.threadQueue("u1", "older").map((row) => row.text)).toEqual([
      "wake of its own council",
    ])
    expect(db.threadQueue("u1", "source")).toEqual([])
    // The lineage keeps both branches below the source, oldest first.
    expect(db.threadForks("u1").map((row) => row.sessionId)).toEqual([
      "older",
      "newest",
    ])
  })

  test("a thread with nothing delegated records the split and moves nothing", () => {
    db = openDatabase(":memory:")
    queued("source", "typed by the user", null)
    expect(
      handOverDelegations(db, {
        userId: "u1",
        source: "source",
        branch: "branch",
        messageId: "m1",
        boundaryAt: 500,
        createdAt: 1000,
      }),
    ).toEqual({ watches: 0, queued: 0 })
    expect(db.threadForks("u1").map((row) => row.sessionId)).toEqual(["branch"])
    expect(db.threadQueue("u1", "source").map((row) => row.text)).toEqual([
      "typed by the user",
    ])
    expect(db.threadQueue("u1", "branch")).toEqual([])
  })

  test("the member's completion then wakes the branch, and ob-thread parent names it", async () => {
    const phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
    const endpoint = spyOn(docker, "endpoint").mockResolvedValue(
      "http://opencode:4096",
    )
    const originalFetch = globalThis.fetch
    const asked: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      asked.push(url)
      if (url.endsWith("/session/status")) return Response.json({})
      if (/\/message(?:\?limit=\d+)?$/.test(url))
        return Response.json([
          { info: { role: "assistant", finish: "stop" }, parts: [] },
        ])
      if (url.endsWith("/session")) return Response.json([])
      throw new Error(`Unexpected request: ${url}`)
    }) as typeof fetch
    try {
      db = openDatabase(":memory:")
      const desktop = db.desktop.bind(db)
      db.desktop = ((id: string) =>
        id === "u1" ? { opencodePassword: "pw" } : desktop(id)) as Db["desktop"]
      db.createDelegationWatch(watch("w1", "source", "member-1", 10, "c1"))
      expect(delegationCreatorOf(db, "u1", "member-1")).toBe("source")

      handOverDelegations(db, {
        userId: "u1",
        source: "source",
        branch: "branch",
        messageId: "m9",
        boundaryAt: null,
        createdAt: 1000,
      })
      expect(delegationCreatorOf(db, "u1", "member-1")).toBe("branch")

      await handleDelegationIdle(db, "u1", "member-1")
      expect(db.threadQueue("u1", "source")).toEqual([])
      const wakes = db.threadQueue("u1", "branch")
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.text).toContain("[council: c1]")
      expect(JSON.parse(wakes[0]?.meta ?? "{}")).toMatchObject({
        kind: "delegation",
        councilId: "c1",
      })
      expect(
        asked.every((url) => url.startsWith("http://opencode:4096/")),
      ).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
      phase.mockRestore()
      endpoint.mockRestore()
    }
  })
})

describe("forkHandoverLine", () => {
  let db: Db
  afterEach(() => db?.close())

  test("a branch holding inherited delegations is told they report here", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("branch", "source", 1000))
    db.createDelegationWatch(watch("inherited", "branch", "member-1", 10))
    db.createDelegationWatch(watch("own", "branch", "member-2", 1500))
    const line = forkHandoverLine(db, "u1", "branch")
    expect(line).toContain("forked from another thread")
    expect(line).toContain("handed over to THIS thread")
    // Only the inherited one is named: the branch's own members are its own.
    expect(line).toContain("(members member-1)")
    expect(line).not.toContain("member-2")
    expect(line).toContain("Your session id is branch")
    expect(line).toContain("ob-thread parent <member> names this one")
  })

  test("the source is told which branch holds them now", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("branch", "source", 1000))
    db.createDelegationWatch(watch("inherited", "branch", "member-1", 10))
    const line = forkHandoverLine(db, "u1", "source")
    expect(line).toContain(
      "A branch of this conversation (branch) now coordinates",
    )
    expect(line).toContain("— member-1.")
    expect(line).toContain("go to that branch, not here")
    // An unrelated thread, and the branch's own members, say nothing.
    expect(forkHandoverLine(db, "u1", "stranger")).toBe("")
  })

  test("a branch that only ever started its own delegations says nothing", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("branch", "source", 1000))
    db.createDelegationWatch(watch("own", "branch", "member-2", 1500))
    expect(forkHandoverLine(db, "u1", "branch")).toBe("")
    expect(forkHandoverLine(db, "u1", "source")).toBe("")
  })

  test("nothing is said once nothing inherited remains", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("branch", "source", 1000))
    db.createDelegationWatch(watch("inherited", "branch", "member-1", 10))
    expect(forkHandoverLine(db, "u1", "branch")).not.toBe("")
    db.deleteDelegationWatches("u1", "member-1")
    expect(forkHandoverLine(db, "u1", "branch")).toBe("")
    expect(forkHandoverLine(db, "u1", "source")).toBe("")
  })

  test("the holder is named through a chain of splits", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("a", "source", 100))
    db.setThreadFork(fork("b", "a", 200))
    db.createDelegationWatch(watch("travelled", "b", "member-1", 50))
    expect(forkHandoverLine(db, "u1", "source")).toContain("(b)")
    expect(forkHandoverLine(db, "u1", "a")).toContain("(b)")
    expect(forkHandoverLine(db, "u1", "b")).toContain("Your session id is b")
  })

  test("a council an intermediate branch started is not the original's to name", () => {
    // source → a (100) → b (200): `a` started member-2 at 150 and `b` took
    // it over. The source never knew that council; `a` did.
    db = openDatabase(":memory:")
    db.setThreadFork(fork("a", "source", 100))
    db.setThreadFork(fork("b", "a", 200))
    db.createDelegationWatch(watch("started-by-a", "b", "member-2", 150))
    expect(forkHandoverLine(db, "u1", "source")).toBe("")
    expect(forkHandoverLine(db, "u1", "a")).toContain("— member-2.")
    // The branch holding it is told it reports there all the same.
    expect(forkHandoverLine(db, "u1", "b")).toContain("(members member-2)")
  })

  test("two branches holding inherited delegations are both named", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("a", "source", 100))
    db.setThreadFork(fork("b", "source", 200))
    db.createDelegationWatch(watch("wa", "a", "member-1", 10))
    db.createDelegationWatch(watch("wb", "b", "member-2", 20))
    const line = forkHandoverLine(db, "u1", "source")
    expect(line).toContain(
      "Branches of this conversation (a, b) now coordinate",
    )
    expect(line).toContain("— member-1, member-2.")
  })

  test("a control plane without the lineage table is silent", () => {
    expect(forkHandoverLine({} as Db, "u1", "branch")).toBe("")
  })
})

describe("forkIdentityLine", () => {
  let db: Db
  afterEach(() => db?.close())

  test("warns any forked branch about stale ancestor session ids even with no active watches", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("branch", "source", 1000))
    const line = forkIdentityLine(db, "u1", "branch")
    expect(line).toContain("Forked thread:")
    expect(line).toContain("split from source")
    expect(line).toContain("own session id branch")
    expect(line).toContain("never reuse source for --from or --session")
    expect(forkIdentityLine(db, "u1", "source")).toBe("")
    expect(forkIdentityLine(db, "u1", "stranger")).toBe("")
  })

  test("lists all ancestor ids across multi-level splits and computes connected fork family", () => {
    db = openDatabase(":memory:")
    db.setThreadFork(fork("a", "source", 100))
    db.setThreadFork(fork("b", "a", 200))
    db.setThreadFork(fork("c", "source", 300))
    const forks = db.threadForks("u1")
    expect(forkAncestors("b", forks)).toEqual(["a", "source"])
    expect([...forkFamily("b", forks)].sort()).toEqual([
      "a",
      "b",
      "c",
      "source",
    ])
    expect([...forkFamily("stranger", forks)]).toEqual(["stranger"])
    const line = forkIdentityLine(db, "u1", "b")
    expect(line).toContain("split from a")
    expect(line).toContain("a, source")
    expect(line).toContain("always pass b")
  })

  test("a control plane without the lineage table is silent", () => {
    expect(forkIdentityLine({} as Db, "u1", "branch")).toBe("")
  })
})

// The daemon the release verifies the source against: a running desktop
// whose endpoint answers on a local port.
let releaseDb: Db
let releaseFetch = () => {}
function setupRelease(sourceStatus: number | "down") {
  releaseDb = openDatabase(":memory:")
  const desktop = releaseDb.desktop.bind(releaseDb)
  releaseDb.desktop = ((id: string) =>
    id === "u1" ? { opencodePassword: "pw" } : desktop(id)) as Db["desktop"]
  const phase = spyOn(docker, "desktopPhase").mockResolvedValue(
    sourceStatus === "down" ? "sleeping" : "running",
  )
  const endpoint = spyOn(docker, "endpoint").mockResolvedValue(
    "http://opencode:4096",
  )
  const originalFetch = globalThis.fetch
  const asked: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input))
    return new Response(null, {
      status: sourceStatus === "down" ? 503 : sourceStatus,
    })
  }) as typeof fetch
  releaseFetch = () => {
    globalThis.fetch = originalFetch
    phase.mockRestore()
    endpoint.mockRestore()
  }
  return { asked }
}

function seedBranch(db: Db) {
  db.setThreadFork(fork("branch", "source", 1000))
  db.createDelegationWatch(watch("inherited", "branch", "member-1", 10))
  db.createDelegationWatch(watch("own", "branch", "member-2", 1500, "c2"))
  const queued = (id: string, text: string, meta: string) =>
    db.enqueueThreadMessage({
      id,
      userId: "u1",
      sessionId: "branch",
      text,
      files: "[]",
      meta,
      createdAt: 1,
    })
  queued(
    "q1",
    "wake of the inherited one",
    JSON.stringify({ kind: "delegation", councilId: "c1", emittedAt: 20 }),
  )
  queued(
    "q2",
    "wake of its own council",
    JSON.stringify({ kind: "delegation", councilId: "c2", emittedAt: 1600 }),
  )
}

const ids = (db: Db, creator: string) =>
  db.delegationWatchesByCreator("u1", creator).map((row) => row.id)

describe("releaseBranchDelegations", () => {
  afterEach(() => {
    releaseFetch()
    releaseDb?.close()
  })

  test("a deleted branch gives back what it inherited to a source still there", async () => {
    const { asked } = setupRelease(200)
    seedBranch(releaseDb)
    await releaseBranchDelegations(releaseDb, "u1", "branch")
    expect(ids(releaseDb, "source")).toEqual(["inherited"])
    expect(ids(releaseDb, "branch")).toEqual(["own"])
    expect(
      releaseDb.threadQueue("u1", "source").map((row) => row.text),
    ).toEqual(["wake of the inherited one"])
    expect(
      releaseDb.threadQueue("u1", "branch").map((row) => row.text),
    ).toEqual(["wake of its own council"])
    expect(asked).toEqual(["http://opencode:4096/session/source"])
  })

  test("nothing goes back to a source that is gone", async () => {
    setupRelease(404)
    seedBranch(releaseDb)
    await releaseBranchDelegations(releaseDb, "u1", "branch")
    expect(ids(releaseDb, "source")).toEqual([])
    expect(ids(releaseDb, "branch")).toEqual(["inherited", "own"])
    expect(
      releaseDb.threadQueue("u1", "branch").map((row) => row.text),
    ).toEqual(["wake of the inherited one", "wake of its own council"])
  })

  test("nothing goes back while the source cannot be verified", async () => {
    const { asked } = setupRelease("down")
    seedBranch(releaseDb)
    await releaseBranchDelegations(releaseDb, "u1", "branch")
    expect(ids(releaseDb, "source")).toEqual([])
    expect(asked).toEqual([])
  })

  test("deleting the branch hands back before its own rows are dropped", async () => {
    setupRelease(200)
    seedBranch(releaseDb)
    await cleanupDeletedThread(releaseDb, "u1", "branch")
    expect(ids(releaseDb, "source")).toEqual(["inherited"])
    expect(
      releaseDb.threadQueue("u1", "source").map((row) => row.text),
    ).toEqual(["wake of the inherited one"])
    // The council the branch started goes the way of every deleted
    // coordinator's, and the branch leaves the lineage.
    expect(releaseDb.threadQueue("u1", "branch")).toEqual([])
    expect(releaseDb.threadForks("u1")).toEqual([])
    expect(releaseDb.delegationWatchesAll("u1").map((row) => row.id)).toEqual([
      "inherited",
    ])
  })

  test("a thread that is not a branch, or holds nothing inherited, asks nothing", async () => {
    const { asked } = setupRelease(200)
    await releaseBranchDelegations(releaseDb, "u1", "plain")
    releaseDb.setThreadFork(fork("branch", "source", 1000))
    releaseDb.createDelegationWatch(watch("own", "branch", "member-2", 1500))
    await releaseBranchDelegations(releaseDb, "u1", "branch")
    expect(asked).toEqual([])
    expect(ids(releaseDb, "branch")).toEqual(["own"])
  })
})
