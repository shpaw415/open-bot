import { describe, expect, test } from "bun:test"
import {
  delegatedBusyIds,
  parseCouncilSummaries,
  parseDelegationWatches,
  threadCouncils,
} from "./delegations"

describe("parseDelegationWatches", () => {
  test("keeps well-formed rows and drops malformed ones", () => {
    const rows = parseDelegationWatches({
      watches: [
        {
          kind: "council",
          creator: "chat1",
          subject: "m1",
          councilId: "c1",
        },
        { kind: "persona", creator: "chat2", subject: "mate1" },
        { creator: "chat3" }, // no subject
        { subject: "m2" }, // no creator
        { kind: "council", creator: "same", subject: "same" }, // self-watch
        42,
      ],
    })
    expect(rows).toEqual([
      { kind: "council", creator: "chat1", subject: "m1", councilId: "c1" },
      { kind: "persona", creator: "chat2", subject: "mate1", councilId: null },
    ])
  })

  test("a missing or non-object body is an empty list", () => {
    expect(parseDelegationWatches(null)).toEqual([])
    expect(parseDelegationWatches({})).toEqual([])
    expect(parseDelegationWatches({ watches: "nope" })).toEqual([])
  })

  test("an unknown kind falls back to council", () => {
    const rows = parseDelegationWatches({
      watches: [{ kind: "other", creator: "a", subject: "b" }],
    })
    expect(rows[0]?.kind).toBe("council")
  })
})

describe("nested councils", () => {
  const watches = parseDelegationWatches({
    watches: [
      { creator: "reviewer", subject: "check", councilId: "checks" },
      { creator: "author", subject: "reviewer", councilId: "review" },
      { creator: "chat", subject: "author", councilId: "build" },
      { creator: "other", subject: "peer", councilId: "unrelated" },
    ],
  })
  const isBusy = (id: string) => id === "check"

  test("a busy leaf reaches the nearest visible thread through idle members", () => {
    const visible = new Set(["chat", "other"])
    const busy = delegatedBusyIds(watches, isBusy, visible)
    expect(busy.has("chat")).toBe(true)
    expect(busy.has("other")).toBe(false)
    visible.add("author")
    expect(delegatedBusyIds(watches, isBusy, visible).has("chat")).toBe(false)
    expect(delegatedBusyIds(watches, () => false, visible).size).toBe(0)
  })

  test("the switcher lists descendants once with their own activity", () => {
    const input = {
      watches,
      creatorId: "chat",
      markerNames: ["review"],
      isBusy,
      councils: ["build", "review", "checks", "unrelated"].map((id) => ({
        id,
        name: id,
        members: 1,
        createdAt: 0,
      })),
    }
    const rows = threadCouncils(input)
    expect(rows.map((row) => [row.name, row.running])).toEqual([
      ["build", 0],
      ["review", 0],
      ["checks", 1],
    ])
    input.councils.splice(1, 1)
    expect(threadCouncils(input).map((row) => row.name)).toEqual(["build"])
  })
})

describe("delegatedBusyIds", () => {
  const watches = [
    {
      kind: "council" as const,
      creator: "chat1",
      subject: "m1",
      councilId: "c1",
    },
    {
      kind: "council" as const,
      creator: "chat1",
      subject: "m2",
      councilId: "c1",
    },
    {
      kind: "persona" as const,
      creator: "chat2",
      subject: "mate1",
      councilId: null,
    },
  ]

  test("a busy hidden subject lifts onto its creator", () => {
    const busy = delegatedBusyIds(
      watches,
      (id) => id === "m1",
      new Set(["chat1", "chat2"]),
    )
    expect(busy.has("chat1")).toBe(true)
    expect(busy.has("chat2")).toBe(false)
  })

  test("a visible busy subject never duplicates onto the creator", () => {
    const busy = delegatedBusyIds(
      watches,
      (id) => id === "mate1",
      new Set(["chat2", "mate1"]),
    )
    expect(busy.has("chat2")).toBe(false)
    expect(busy.size).toBe(0)
  })

  test("an all-idle council lifts nothing", () => {
    const busy = delegatedBusyIds(watches, () => false, new Set(["chat1"]))
    expect(busy.size).toBe(0)
  })

  test("no watches means no lifted rows", () => {
    expect(delegatedBusyIds([], () => true, new Set()).size).toBe(0)
  })
})

describe("threadCouncils", () => {
  const summaries = parseCouncilSummaries({
    councils: [
      { id: "c1", name: "auth-review", members: 2, createdAt: 1 },
      { id: "c2", name: "perf-review", members: 1, createdAt: 2 },
      { id: "c3", name: "other-thread-team", members: 3, createdAt: 3 },
    ],
  })
  const watches = [
    {
      kind: "council" as const,
      creator: "chat1",
      subject: "a1",
      councilId: "c1",
    },
    {
      kind: "council" as const,
      creator: "chat1",
      subject: "a2",
      councilId: "c1",
    },
    {
      kind: "council" as const,
      creator: "chat1",
      subject: "b1",
      councilId: "c2",
    },
    {
      kind: "council" as const,
      creator: "chat9",
      subject: "x1",
      councilId: "c3",
    },
    {
      kind: "persona" as const,
      creator: "chat1",
      subject: "mate1",
      councilId: null,
    },
  ]

  test("one thread lists several councils with per-team running counts", () => {
    const rows = threadCouncils({
      councils: summaries,
      watches,
      markerNames: [],
      creatorId: "chat1",
      isBusy: (id) => id === "a2" || id === "b1",
    })
    expect(rows).toEqual([
      { id: "c1", name: "auth-review", members: 2, running: 1 },
      { id: "c2", name: "perf-review", members: 1, running: 1 },
    ])
  })

  test("markers add councils the watches miss, without duplicating", () => {
    const rows = threadCouncils({
      councils: summaries,
      watches: [],
      markerNames: ["auth-review", "perf-review", "auth-review"],
      creatorId: "chat1",
      isBusy: () => true,
    })
    expect(rows.map((row) => row.name)).toEqual(["auth-review", "perf-review"])
    expect(rows[0]?.members).toBe(2)
  })

  test("before the list loads, watches and markers still produce rows", () => {
    const rows = threadCouncils({
      councils: null,
      watches,
      markerNames: ["fresh-team"],
      creatorId: "chat1",
      isBusy: (id) => id === "b1",
    })
    expect(rows.map((row) => row.name)).toEqual(["c1", "c2", "fresh-team"])
    expect(rows[1]?.running).toBe(1)
  })

  test("a closed council drops out once the loaded list lacks it", () => {
    const rows = threadCouncils({
      councils: [],
      watches,
      markerNames: ["auth-review"],
      creatorId: "chat1",
      isBusy: () => true,
    })
    expect(rows).toEqual([])
  })

  test("no open thread means no councils", () => {
    expect(
      threadCouncils({
        councils: summaries,
        watches,
        markerNames: ["auth-review"],
        creatorId: "",
        isBusy: () => true,
      }),
    ).toEqual([])
  })
})

describe("parseCouncilSummaries", () => {
  test("drops malformed rows and defaults counts", () => {
    expect(
      parseCouncilSummaries({
        councils: [
          { id: "c1", name: "auth-review", members: 2, createdAt: 5 },
          { id: "c2" },
          { name: "no-id" },
          42,
        ],
      }),
    ).toEqual([{ id: "c1", name: "auth-review", members: 2, createdAt: 5 }])
    expect(parseCouncilSummaries(null)).toEqual([])
  })
})
