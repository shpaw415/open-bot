import { expect, test } from "bun:test"
import { type FleetTurn, fleetFollowups } from "./fleet-followups"

const login = { digest: "d".repeat(64), tokenHash: "e".repeat(64), revision: 2 }
const turn = {
  id: "1".repeat(32),
  thread: "ses_example",
  providerID: "fixture",
  modelID: "chat",
  textHash: "a".repeat(64),
}
const next = { ...turn, id: "2".repeat(32), textHash: "b".repeat(64) }
const file = { ...login, previousId: turn.id, turn: next }

function fixture(claimed?: () => void) {
  const ids = new Set([turn.id])
  const approved: FleetTurn[] = []
  const chain = fleetFollowups(
    turn,
    login,
    ([id]) => {
      if (ids.has(id)) throw new Error("Spent reservation")
      ids.add(id)
      claimed?.()
    },
    (value) => approved.push(value),
  )
  return { chain, approved, ids }
}

test("each successor must independently approve uploads on a provisioned desktop", () => {
  const attachment = {
    filename: "one.txt",
    mime: "text/plain",
    size: 1,
    sha256: "9".repeat(64),
  }
  const withFile = { ...next, attachments: [attachment] }
  const first = fixture()
  first.chain.acknowledge(first.chain.submitted(first.chain.key()))
  expect(() =>
    first.chain.extend(() => ({
      value: { ...file, turn: withFile },
      current: () => true,
    })),
  ).toThrow()
  expect(first.ids.size).toBe(1)
  const approved: FleetTurn[] = []
  const chain = fleetFollowups(
    { ...turn, attachments: [attachment] },
    { ...login, uploads: true },
    () => {},
    (value) => approved.push(value),
  )
  chain.acknowledge(chain.submitted(chain.key()))
  chain.extend(() => ({ value: file, current: () => true }))
  expect(approved[0]).not.toHaveProperty("attachments")
  chain.acknowledge(chain.submitted(chain.key()))
  const third = { ...withFile, id: "3".repeat(32) }
  chain.extend(() => ({
    value: { ...file, previousId: next.id, turn: third },
    current: () => true,
  }))
  expect(approved).toEqual([next, third])
})

test("only confirmed submissions permit a successor and a stale key cannot confirm it", () => {
  const { chain, approved } = fixture()
  let reads = 0
  const read = (previous: string) => {
    reads++
    expect(previous).toBe(turn.id)
    return { value: file, current: () => true }
  }
  const first = chain.key()
  chain.extend(read)
  chain.acknowledge("other")
  chain.extend(read)
  expect(reads).toBe(0)
  const receipt = chain.submitted(first)
  chain.acknowledge(first)
  chain.extend(read)
  expect(reads).toBe(0)
  chain.acknowledge(receipt)
  chain.extend(() => null)
  chain.extend(read)
  expect(chain.key()).not.toBe(first)
  expect(() => chain.submitted(first)).toThrow()
  chain.submitted(chain.key())
  chain.acknowledge(receipt)
  chain.extend(read)
  expect(reads).toBe(1)
  expect(approved).toEqual([next])
})

test("follow-ups cannot replace login, placement, model, thread or approval fields", () => {
  for (const change of [
    { previousId: "0".repeat(32) },
    { digest: "f".repeat(64) },
    { revision: 3 },
    { tokenHash: "a".repeat(64) },
    { expiresAt: Date.now() + 1000 },
    { turn: null },
    ...[
      { thread: "ses_other" },
      { providerID: "other" },
      { modelID: "other" },
      { id: "../invalid" },
      { id: turn.id },
      { textHash: "bad" },
      { attachments: [] },
    ].map((patch) => ({ turn: { ...next, ...patch } })),
  ]) {
    const { chain, approved, ids } = fixture()
    chain.acknowledge(chain.submitted(chain.key()))
    expect(() =>
      chain.extend(() => ({
        value: { ...file, ...change },
        current: () => true,
      })),
    ).toThrow()
    expect(approved).toBeEmpty()
    expect(ids.size).toBe(1)
  }
})

test("issued IDs stay spent across owners even if a disk receipt disappears", () => {
  const reserved = new Set([turn.id, next.id])
  let attempted = false
  const chain = fleetFollowups(
    turn,
    login,
    () => {
      attempted = true
    },
    () => {},
    reserved,
  )
  chain.acknowledge(chain.submitted(chain.key()))
  expect(() =>
    chain.extend(() => ({ value: file, current: () => true })),
  ).toThrow()
  expect(attempted).toBeFalse()
})

test("losing the operator file during reservation spends the ID without granting a send", () => {
  let live = true
  const { chain, approved, ids } = fixture(() => {
    live = false
  })
  chain.acknowledge(chain.submitted(chain.key()))
  expect(() =>
    chain.extend(() => ({ value: file, current: () => live })),
  ).toThrow()
  expect(ids.has(next.id)).toBeTrue()
  expect(approved).toBeEmpty()
  expect(chain.current()).toBeFalse()
})

test("a login keeps prior approvals live and cannot grow beyond eight follow-ups", () => {
  const { chain, approved } = fixture()
  let live = true
  let last = turn.id
  for (let i = 2; i <= 10; i++) {
    chain.acknowledge(chain.submitted(chain.key()))
    chain.extend((previousId) => {
      expect(previousId).toBe(last)
      last = i.toString(16).repeat(32)
      return {
        value: { ...file, previousId, turn: { ...next, id: last } },
        current: () => i !== 2 || live,
      }
    })
  }
  expect(approved).toHaveLength(8)
  expect(chain.current()).toBeTrue()
  live = false
  expect(chain.current()).toBeFalse()
})

test("a first draft cannot submit or bypass receipts for any of the eight follow-ups", () => {
  const { id, thread, providerID, modelID } = turn
  const claimed = new Set([id])
  const approved: FleetTurn[] = []
  const chain = fleetFollowups(
    { id, thread, providerID, modelID, reviewFirst: true },
    login,
    ([value]) => claimed.add(value),
    (value) => approved.push(value),
  )
  const first = chain.key()
  expect(() => chain.submitted(first)).toThrow()
  expect(chain.canReview(first, "")).toBe(false)
  expect(chain.canReview(first, "forged")).toBe(false)
  expect(chain.canReview("different", null)).toBe(false)
  let proof: string | null = null
  for (let index = 0; index < 9; index++) {
    const key = chain.key()
    expect(chain.canReview(key, proof)).toBe(true)
    const nextKey = chain.review(key, proof, turn.textHash, () => true)
    expect(nextKey).not.toBe(key)
    expect(chain.canReview(first, null)).toBe(false)
    expect(chain.canReview(nextKey, null)).toBe(false)
    expect(() => chain.submitted(key)).toThrow()
    proof = chain.submitted(nextKey)
    expect(chain.canReview(nextKey, null)).toBe(false)
  }
  expect(chain.canReview(chain.key(), proof)).toBe(false)
  expect(claimed.size).toBe(10)
  expect(approved).toHaveLength(9)
  for (const value of approved) {
    expect(value).toMatchObject({
      thread,
      providerID,
      modelID,
      textHash: turn.textHash,
    })
    expect(value).not.toHaveProperty("reviewFirst")
  }
})
