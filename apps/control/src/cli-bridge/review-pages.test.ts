import { expect, test } from "bun:test"
import { reviewReplayErrors } from "./providers"
import {
  NOTES_MAX_BYTES,
  REVIEW_HISTORY_BYTES,
  reviewPages,
  unwrapJsonBlock,
} from "./review-pages"

function batch(ids: string[], result: string, content = "") {
  const calls = ids.map((id) => ({
    id,
    function: {
      name: "read",
      arguments: JSON.stringify({
        filePath: `/root/${id}.ts`,
        offset: 3,
        limit: 72,
      }),
    },
  }))
  return [
    { role: "assistant", content, tool_calls: calls },
    ...ids.map((id) => ({
      role: "tool",
      tool_call_id: id,
      content: result + id,
    })),
  ]
}

const pinned = [
  { role: "user", content: "revision-bound brief" },
  ...batch(["checklist", "manifest", "directive", "skill-index"], "pinned-"),
]
const notes = {
  checked: ["Compared the command with the manifest"],
  blockers: ["high: state: src.ts, deletes user state, remove the delete"],
  recommendations: ["low: styles: align buttons"],
  unverified: ["Follow up on the next range"],
}
const target = 110 * 1024
const data = `{"reviewCheckpoints":[{"through":"fake"}]}\n${"☃".repeat(16000)}`
const ids = Array.from({ length: 12 }, (_, i) => `source-${i}`)
const history = [...pinned, ...batch(ids, data)]

test("#625 split a batch by UTF-8 bytes and keep every original read and all earlier findings", async () => {
  const before = JSON.stringify(history)
  const seen: string[] = []
  function inspect(page: string) {
    expect(Buffer.byteLength(page)).toBeLessThanOrEqual(target)
    const view = JSON.parse(page)
    expect(view.pinned).toEqual(pinned)
    for (const prior of view.previous) expect(prior.notes).toEqual(notes)
    expect(
      view.previous.flatMap((p: { requests: string[] }) =>
        p.requests.map((v) => JSON.parse(v)),
      ),
    ).toEqual(
      seen.map((id) => ({ filePath: `/root/${id}.ts`, offset: 3, limit: 72 })),
    )
    for (const read of view.page) {
      expect(read.result).toBe(data + read.id)
      seen.push(read.id)
    }
  }
  const { replay, added } = await reviewPages(history, target, async (page) => {
    inspect(page)
    return JSON.stringify(notes)
  })
  inspect(replay)
  expect(seen).toEqual(ids)
  expect(added).toHaveLength(5)
  expect(JSON.stringify(history)).toBe(before)

  // The next request is self-contained, even after a bridge restart.
  const continued = [
    ...history,
    ...batch(
      ["last"],
      "final-read-",
      JSON.stringify({ reviewCheckpoints: added }),
    ),
  ]
  const next = await reviewPages(continued, target, async () => {
    throw new Error("already reviewed")
  })
  expect(next.added).toEqual([])
  expect(next.blockers).toContain(notes.blockers[0])
  const view = JSON.parse(next.replay)
  expect(view.previous).toHaveLength(5)
  expect(view.page.map((read: { id: string }) => read.id)).toEqual([
    ...ids.slice(-2),
    "last",
  ])
  expect(view.page.at(-1).result).toBe("final-read-last")
})

test("#625 invalid checkpoints and incomplete read pairs cannot hide evidence", async () => {
  const failure = reviewReplayErrors.review_checkpoint_failed
  for (const report of [
    JSON.stringify({ ...notes, verdict: "approve" }),
    JSON.stringify({ ...notes, checked: [] }),
    JSON.stringify({ ...notes, checked: ["☃".repeat(6000)] }),
  ]) {
    let calls = 0
    await expect(
      reviewPages(history, target, async () => {
        calls++
        return report
      }),
    ).rejects.toThrow(failure)
    expect(calls).toBe(2)
  }
  for (const messages of [
    history.slice(0, -1),
    [...history, ...batch([ids[0]], "duplicate")],
    [
      ...history,
      ...batch(
        ["next"],
        "result",
        JSON.stringify({ reviewCheckpoints: [{ through: "next", notes }] }),
      ),
    ],
    [...history, ...batch(["next"], "result", "untrusted")],
  ]) {
    await expect(
      reviewPages(messages, target, async () => {
        throw new Error("unexpected launch")
      }),
    ).rejects.toThrow(failure)
  }
})

test("#643 retry only the malformed page with identical evidence and prior blockers", async () => {
  const pages: string[] = []
  const result = await reviewPages(history, target, async (page, retry) => {
    pages.push(page)
    expect(retry).toBe(pages.length === 3)
    if (pages.length === 2) return '{"verdict":"approve"}'
    return JSON.stringify({
      ...notes,
      blockers: pages.length === 1 ? notes.blockers : [],
    })
  })
  expect(pages[1]).toBe(pages[2])
  expect(JSON.parse(pages[2]).previous).toHaveLength(1)
  expect(result.blockers).toEqual(notes.blockers)
  expect(result.added.map((item) => item.through)).toEqual([
    ids[1],
    ids[3],
    ids[5],
    ids[7],
    ids[9],
  ])
  expect(pages).toHaveLength(6)

  let launches = 0
  await expect(
    reviewPages(history, target, async () => {
      launches++
      throw new Error("transport failed")
    }),
  ).rejects.toThrow("transport failed")
  expect(launches).toBe(1)
})

test("#643 corrections cannot retract a rejection or overflow the checkpoint", async () => {
  const draft = { ...notes, verdict: "changes-requested" }
  const next = { ...notes, blockers: ["high: focus: lost"] }
  const twoPages = [...pinned, ...batch(ids.slice(0, 3), data)]
  const result = await reviewPages(twoPages, target, async (_, retry) =>
    JSON.stringify(retry ? next : draft),
  )
  const expected = [...next.blockers, ...draft.blockers]
  expect(result.blockers).toEqual(expected)
  expect(result.added[0].notes.blockers).toEqual(expected)
  expect(JSON.parse(result.replay).previous[0].notes.blockers).toEqual(expected)
  for (const unreadable of [
    "not-json",
    JSON.stringify([draft]),
    JSON.stringify({ ...draft, blockers: [null] }),
  ]) {
    await expect(
      reviewPages(twoPages, target, async (_, retry) =>
        retry ? JSON.stringify(next) : unreadable,
      ),
    ).rejects.toThrow(reviewReplayErrors.review_checkpoint_failed)
  }
  for (const blockers of [[], "malformed", ["☃".repeat(6000)]]) {
    await expect(
      reviewPages(twoPages, target, async (_, retry) =>
        JSON.stringify(retry ? next : { ...draft, blockers }),
      ),
    ).rejects.toThrow(reviewReplayErrors.review_checkpoint_failed)
  }
})

test("bounded rollup keeps previous compact, preserves requests and blockers, and replays across restart", async () => {
  const bigNote = (tag: string, blocker?: string) => ({
    checked: [`checked-${tag}-${"a".repeat(12 * 1024)}`],
    blockers: blocker ? [blocker] : [],
    recommendations: [`low: rec-${tag}`],
    unverified: [`follow-up-${tag}`],
  })
  const rollupTarget = 64 * 1024
  const chunk = "x".repeat(20 * 1024)
  const makeBatch = (
    batchIds: string[],
    result: string,
    content?: string | null,
  ) => [
    {
      role: "assistant",
      ...(content !== undefined ? { content } : {}),
      tool_calls: batchIds.map((id) => ({
        id,
        function: {
          name: "read",
          arguments: JSON.stringify({ filePath: `/root/${id}.ts` }),
        },
      })),
    },
    ...batchIds.map((id) => ({
      role: "tool",
      tool_call_id: id,
      content: `${result}-${id}`,
    })),
  ]

  const b1 = "high: auth: missing check on r1"
  const b2 = "high: xss: unescaped output on r4"
  const c1 = { through: "r1", notes: bigNote("r1", b1) }
  const c2 = { through: "r2", notes: bigNote("r2") }
  const c3 = { through: "r3", notes: bigNote("r3") }
  const turn1History = [
    ...pinned,
    ...makeBatch(["r1", "r2", "r3"], "small", null),
    ...makeBatch(
      ["r4", "r5"],
      chunk,
      JSON.stringify({ reviewCheckpoints: [c1, c2, c3] }),
    ),
  ]

  const rollupPayloads: string[] = []
  const pagePayloads: string[] = []
  const firstTurn = await reviewPages(
    turn1History,
    rollupTarget,
    async (page) => {
      pagePayloads.push(page)
      return JSON.stringify({
        checked: ["checked-r4"],
        blockers: [b2],
        recommendations: [],
        unverified: [],
      })
    },
    async (summary) => {
      rollupPayloads.push(summary)
      // Intentionally omit b1 to verify retainBlockers preserves it verbatim!
      return JSON.stringify({
        checked: ["consolidated r1-r3"],
        blockers: [],
        recommendations: ["low: consolidated"],
        unverified: [],
      })
    },
  )
  // Rollup fired once, shrinking previous so BOTH r4 and r5 fit in a single page (0 new checkpoints!).
  expect(rollupPayloads).toHaveLength(1)
  expect(pagePayloads).toHaveLength(0)
  expect(firstTurn.added).toHaveLength(0)
  expect(firstTurn.rollups).toHaveLength(1)
  expect(firstTurn.rollups[0].through).toBe("r3")
  expect(firstTurn.rollups[0].notes.blockers).toEqual([b1])
  expect(firstTurn.blockers).toContain(b1)
  expect(Buffer.byteLength(firstTurn.replay)).toBeLessThan(rollupTarget)
  const rollupWire = JSON.parse(rollupPayloads[0])
  expect(rollupWire.previous).toHaveLength(3)
  expect(rollupWire.previous[0].through).toBeUndefined()
  const firstView = JSON.parse(firstTurn.replay)
  expect(firstView.previous).toHaveLength(1)
  expect(firstView.previous[0].requests).toEqual([
    JSON.stringify({ filePath: "/root/r1.ts" }),
    JSON.stringify({ filePath: "/root/r2.ts" }),
    JSON.stringify({ filePath: "/root/r3.ts" }),
  ])
  expect(firstView.page.map((r: { id: string }) => r.id)).toEqual(["r4", "r5"])

  // Persist { reviewRollups } alone (no new reviewCheckpoints) and replay after restart!
  const afterRollupOnly = [
    ...turn1History,
    ...makeBatch(
      ["r6"],
      "tiny",
      JSON.stringify({ reviewRollups: firstTurn.rollups }),
    ),
  ]
  const replayedRollupOnly = await reviewPages(
    afterRollupOnly,
    rollupTarget,
    async () => {
      throw new Error("no page checkpoint expected")
    },
    async () => {
      throw new Error("no second rollup expected")
    },
  )
  expect(replayedRollupOnly.added).toEqual([])
  expect(replayedRollupOnly.rollups).toEqual([])
  expect(replayedRollupOnly.blockers).toContain(b1)
  const replayedOnlyView = JSON.parse(replayedRollupOnly.replay)
  expect(replayedOnlyView.previous).toHaveLength(1)
  expect(replayedOnlyView.page.map((r: { id: string }) => r.id)).toEqual([
    "r4",
    "r5",
    "r6",
  ])

  // Single turn executing BOTH rollup R1(through: r3, blocker b1) AND
  // checkpoint C1(through: r4, NEW blocker b2), then replaying { reviewCheckpoints, reviewRollups }
  // across restart — proves applyRollup scopes earlierBlockers to previous[0..end], never outer blockers!
  const bigChunk = "y".repeat(40 * 1024)
  const comboHistory = [
    ...pinned,
    ...makeBatch(["r1", "r2", "r3"], "small", undefined),
    ...makeBatch(
      ["r4", "r5"],
      bigChunk,
      JSON.stringify({ reviewCheckpoints: [c1, c2, c3] }),
    ),
  ]
  const combo = await reviewPages(
    comboHistory,
    rollupTarget,
    async () =>
      JSON.stringify({
        checked: ["checked-r4"],
        blockers: [b2],
        recommendations: [],
        unverified: [],
      }),
    async () =>
      JSON.stringify({
        checked: ["consolidated r1-r3"],
        blockers: [b1],
        recommendations: [],
        unverified: [],
      }),
  )
  expect(combo.rollups).toHaveLength(1)
  expect(combo.added).toHaveLength(1)
  expect(combo.added[0].through).toBe("r4")
  expect(combo.blockers).toEqual([b1, b2])

  const continuedCombo = [
    ...comboHistory,
    ...makeBatch(
      ["r6"],
      "tiny",
      JSON.stringify({
        reviewCheckpoints: combo.added,
        reviewRollups: combo.rollups,
      }),
    ),
  ]
  const replayedCombo = await reviewPages(
    continuedCombo,
    rollupTarget,
    async () => {
      throw new Error("already checkpointed")
    },
    async () => {
      throw new Error("already rolled up")
    },
  )
  expect(replayedCombo.blockers).toEqual([b1, b2])
  const comboView = JSON.parse(replayedCombo.replay)
  expect(comboView.previous).toHaveLength(2)
  expect(comboView.previous[0].notes.blockers).toEqual([b1])
  expect(comboView.previous[1].notes.blockers).toEqual([b2])
  expect(
    comboView.previous.flatMap((p: { requests: string[] }) => p.requests),
  ).toEqual([
    JSON.stringify({ filePath: "/root/r1.ts" }),
    JSON.stringify({ filePath: "/root/r2.ts" }),
    JSON.stringify({ filePath: "/root/r3.ts" }),
    JSON.stringify({ filePath: "/root/r4.ts" }),
  ])
  expect(Buffer.byteLength(replayedCombo.replay)).toBeLessThan(
    REVIEW_HISTORY_BYTES,
  )
})

test("rollup overflow retries once with all blockers preserved, and skips gracefully when blockers exceed 240 KiB", async () => {
  const b1 = "high: b1: " + "k".repeat(4 * 1024)
  const b2 = "high: b2: " + "m".repeat(4 * 1024)
  const mkNotes = (pad: number, blockers: string[]) => ({
    checked: ["c-" + "a".repeat(pad)],
    blockers,
    recommendations: [],
    unverified: [],
  })
  const makeBatch = (batchIds: string[], result: string, content = "") => [
    {
      role: "assistant",
      content,
      tool_calls: batchIds.map((id) => ({
        id,
        function: {
          name: "read",
          arguments: JSON.stringify({ filePath: `/root/${id}.ts` }),
        },
      })),
    },
    ...batchIds.map((id) => ({
      role: "tool",
      tool_call_id: id,
      content: result,
    })),
  ]
  const c1 = { through: "r1", notes: mkNotes(10 * 1024, [b1]) }
  const c2 = { through: "r2", notes: mkNotes(10 * 1024, [b2]) }
  const c3 = { through: "r3", notes: mkNotes(14 * 1024, []) }
  const hist = [
    ...pinned,
    ...makeBatch(["r1", "r2", "r3"], "ok"),
    ...makeBatch(
      ["r4"],
      "ok",
      JSON.stringify({ reviewCheckpoints: [c1, c2, c3] }),
    ),
  ]
  // Limit = blockersBytes (~8 KiB) + 16 KiB = ~24 KiB.
  // Attempt 1 omits b1 & b2 and uses 18 KiB of checked + new blocker b3 -> after retaining
  // b1 & b2 total is ~26 KiB > ~24 KiB -> triggers single retry carrying b1, b2, AND b3!
  const b3 = "high: b3: discovered during rollup"
  let calls = 0
  const ok = await reviewPages(
    hist,
    64 * 1024,
    async () => {
      throw new Error("no page checkpoint")
    },
    async (_, retry) => {
      calls++
      if (!retry) {
        return JSON.stringify({
          checked: ["x".repeat(18 * 1024)],
          blockers: [b3],
          recommendations: [],
          unverified: [],
        })
      }
      return JSON.stringify({
        checked: ["concise"],
        blockers: [],
        recommendations: [],
        unverified: [],
      })
    },
  )
  expect(calls).toBe(2)
  expect(ok.rollups[0].notes.blockers).toEqual([b3, b1, b2])

  // Persistent oversized attempt 2 fails closed with review_checkpoint_failed
  let failCalls = 0
  await expect(
    reviewPages(
      hist,
      64 * 1024,
      async () => {
        throw new Error("no page checkpoint")
      },
      async () => {
        failCalls++
        return JSON.stringify({
          checked: ["x".repeat(20 * 1024)],
          blockers: [],
          recommendations: [],
          unverified: [],
        })
      },
    ),
  ).rejects.toThrow(reviewReplayErrors.review_checkpoint_failed)
  expect(failCalls).toBe(2)

  // Graceful skip when uniqueBlockers > 240 KiB (blockersBytes + NOTES_MAX_BYTES > 256 KiB)
  const hugeCheckpoints = Array.from({ length: 20 }, (_, i) => ({
    through: `h${i}`,
    notes: {
      checked: [`ok-${i}`],
      blockers: [`blocker-${i}-${"b".repeat(13 * 1024)}`],
      recommendations: [],
      unverified: [],
    },
  }))
  const hugeHist = [
    ...pinned,
    ...makeBatch(
      hugeCheckpoints.slice(0, 10).map((c) => c.through),
      "ok",
    ),
    ...makeBatch(
      hugeCheckpoints.slice(10).map((c) => c.through),
      "ok",
    ),
    ...makeBatch(
      ["last"],
      "ok",
      JSON.stringify({ reviewCheckpoints: hugeCheckpoints }),
    ),
  ]
  let rollupCalls = 0
  const skipped = await reviewPages(
    hugeHist,
    320 * 1024,
    async () => {
      throw new Error("no page checkpoint")
    },
    async () => {
      rollupCalls++
      return JSON.stringify(notes)
    },
  )
  expect(rollupCalls).toBe(0)
  expect(skipped.rollups).toEqual([])
  expect(skipped.blockers).toHaveLength(20)
  expect(NOTES_MAX_BYTES).toBe(16 * 1024)
})

test("assistant.content null/undefined compatibility and tampered/malformed rollup replay rejection", async () => {
  const failure = reviewReplayErrors.review_checkpoint_failed
  const makeMsg = (id: string, content: unknown) => [
    {
      role: "assistant",
      ...(content !== "__omit__" ? { content: content as string | null } : {}),
      tool_calls: [
        {
          id,
          function: {
            name: "read",
            arguments: JSON.stringify({ filePath: `/root/${id}.ts` }),
          },
        },
      ],
    },
    { role: "tool", tool_call_id: id, content: "z".repeat(40 * 1024) },
  ]
  // content: null and undefined both replay cleanly on paged history
  const withNulls = [
    ...pinned,
    ...makeMsg("n1", null),
    ...makeMsg("n2", "__omit__"),
    ...makeMsg("n3", ""),
  ]
  const res = await reviewPages(withNulls, 64 * 1024, async () =>
    JSON.stringify(notes),
  )
  expect(res.added).toHaveLength(2)

  // Non-string present assistant.content values fail closed
  for (const badContent of [{}, [], 123, false, 0]) {
    const badHist = [
      ...pinned,
      ...makeMsg("n1", badContent),
      ...makeMsg("n2", null),
    ]
    await expect(
      reviewPages(badHist, 64 * 1024, async () => JSON.stringify(notes)),
    ).rejects.toThrow(failure)
  }

  // Tampered or malformed persisted assistant.content cases fail closed
  const cp1 = { through: "n1", notes }
  const cp2 = { through: "n2", notes: { ...notes, blockers: [] } }
  const baseTwo = [...pinned, ...makeMsg("n1", null), ...makeMsg("n2", null)]
  for (const badSaved of [
    JSON.stringify({ reviewCheckpoints: [cp1, cp2], reviewRollups: [] }),
    JSON.stringify({ reviewCheckpoints: [cp1], extra: true }),
    "```json\n" + JSON.stringify({ reviewCheckpoints: [cp1] }) + "\n```",
    JSON.stringify({ reviewCheckpoints: [{ ...cp1, extra: 1 }] }),
    JSON.stringify({
      reviewCheckpoints: [cp1, cp2],
      reviewRollups: [{ through: "n2", notes, extra: 1 }],
    }),
    JSON.stringify({
      reviewCheckpoints: [cp1, cp2],
      reviewRollups: [{ through: "n1", notes }],
    }),
    JSON.stringify({
      reviewCheckpoints: [cp1, cp2],
      reviewRollups: [{ through: "n2", notes: { ...notes, blockers: [] } }],
    }),
    JSON.stringify({}),
  ]) {
    const tampered = [...baseTwo, ...makeMsg("n3", badSaved)]
    await expect(
      reviewPages(tampered, 64 * 1024, async () => JSON.stringify(notes)),
    ).rejects.toThrow(failure)
  }
})

test("tolerates >12 uncheckpointed reads across turns while still capping >=25 checkpoints, and unwraps single JSON fences strictly", async () => {
  const failure = reviewReplayErrors.review_checkpoint_failed
  // 18 reads across 2 batches (each 40 KiB, target 50 KiB -> 17 checkpoints + 1 final page) succeed
  const eighteenIds = Array.from({ length: 18 }, (_, i) => `m-${i}`)
  const eighteenHist = [
    ...pinned,
    ...batch(eighteenIds.slice(0, 9), "q".repeat(40 * 1024)),
    ...batch(eighteenIds.slice(9), "q".repeat(40 * 1024)),
  ]
  const ok18 = await reviewPages(eighteenHist, 50 * 1024, async () =>
    JSON.stringify(notes),
  )
  expect(ok18.added).toHaveLength(17)

  // 26 single-read pages (requiring 25 checkpoints > MAX_STEP_CHECKPOINTS = 24) fail closed
  const twentySixIds = Array.from({ length: 26 }, (_, i) => `z-${i}`)
  const twentySixHist = [
    ...pinned,
    ...batch(twentySixIds.slice(0, 12), "q".repeat(40 * 1024)),
    ...batch(twentySixIds.slice(12, 24), "q".repeat(40 * 1024)),
    ...batch(twentySixIds.slice(24), "q".repeat(40 * 1024)),
  ]
  await expect(
    reviewPages(twentySixHist, 50 * 1024, async () => JSON.stringify(notes)),
  ).rejects.toThrow(failure)

  // unwrapJsonBlock accepts single ```json / ``` fences (even with blank lines)
  const rawJson = JSON.stringify(notes)
  expect(unwrapJsonBlock(`\`\`\`json\n${rawJson}\n\`\`\``)).toBe(rawJson)
  expect(unwrapJsonBlock(`\`\`\`JSON  \r\n\n${rawJson}\n\r\n  \`\`\``)).toBe(
    rawJson,
  )
  expect(unwrapJsonBlock(`\`\`\`\n${rawJson}\n\`\`\``)).toBe(rawJson)
  // Rejects prose around fence, multiple fences, jsonl info-string, and single-line fences
  for (const bad of [
    `Here you go:\n\`\`\`json\n${rawJson}\n\`\`\``,
    `\`\`\`json\n${rawJson}\n\`\`\`\nextra`,
    `\`\`\`json\n${rawJson}\n\`\`\`\n\`\`\`json\n${rawJson}\n\`\`\``,
    `\`\`\`jsonl\n${rawJson}\n\`\`\``,
    `\`\`\`json${rawJson}\`\`\``,
  ]) {
    expect(unwrapJsonBlock(bad)).toBe(bad.trim())
  }

  // Fenced valid checkpoint succeeds in pageNotes; prose-wrapped fails closed with 0 retries
  const twoPages = [...pinned, ...batch(ids.slice(0, 3), data)]
  const fencedOk = await reviewPages(
    twoPages,
    target,
    async () => `\`\`\`json\n${rawJson}\n\`\`\``,
  )
  expect(fencedOk.added).toHaveLength(1)

  let proseCalls = 0
  await expect(
    reviewPages(twoPages, target, async () => {
      proseCalls++
      return `Notes:\n\`\`\`json\n${rawJson}\n\`\`\``
    }),
  ).rejects.toThrow(failure)
  expect(proseCalls).toBe(1)
})
