import { expect, test } from "bun:test"
import { reviewReplayErrors } from "./providers"
import { reviewPages } from "./review-pages"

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
