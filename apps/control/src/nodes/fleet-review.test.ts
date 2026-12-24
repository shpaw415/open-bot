import { expect, test } from "bun:test"
import { displayDraft } from "../../../../scripts/fleet-review"
import { sha256 } from "../passwords"
import { type FleetTurn, fleetFollowups } from "./fleet-followups"
import { fleetReview, type ReviewDraft } from "./fleet-review"

const destination = {
  thread: "ses_demo",
  providerID: "fixture",
  modelID: "chat",
}
const turn = { ...destination, id: "1".repeat(32), textHash: "f".repeat(64) }

function fixture(
  review: ReviewDraft,
  onClaim?: () => void,
  now?: () => number,
) {
  const claimed: string[] = []
  const approved: FleetTurn[] = []
  const chain = fleetFollowups(
    turn,
    { tokenHash: "e".repeat(64), digest: "d".repeat(64), revision: 1 },
    ([id]) => {
      claimed.push(id)
      onClaim?.()
    },
    (value) => approved.push(value),
  )
  const stop = new AbortController()
  let active = true
  const retire = () => {
    active = false
  }
  const propose = fleetReview(review, stop.signal, now)
  const send = (
    body = '{"text":"hello"}',
    extra: Record<string, string> = {},
    signal?: AbortSignal,
  ) =>
    propose(
      new Request("http://127.0.0.1/fleet/review", {
        method: "POST",
        signal,
        body,
        headers: {
          "content-type": "application/json",
          "x-ob-thread": turn.thread,
          "x-ob-turn": key,
          "x-ob-receipt": proof,
          ...extra,
        },
      }),
      "alice",
      turn,
      chain,
      () => active,
      retire,
    )
  const key = chain.key()
  const proof = chain.submitted(key)
  return { send, chain, approved, claimed, retire, stop, active: () => active }
}

test("only the current receipt, key and exact plain text can reach the terminal", async () => {
  const { send, approved, claimed } = fixture(async () => {
    return true
  })
  for (const headers of [
    "x-ob-thread",
    "x-ob-turn",
    "x-ob-receipt",
    "content-type",
  ])
    expect((await send(undefined, { [headers]: "other" })).status).toBe(409)
  for (const text of [
    "",
    "  ",
    "@helper/task",
    "🌍".repeat(257),
    "\u001b",
    "\u202e",
    "\ud800",
  ]) {
    expect((await send(JSON.stringify({ text }))).status).toBe(400)
  }
  for (const body of [
    '{"text":"one","text":"two"}',
    '{"text":"one","files":[]}',
    "null",
    "bad",
    " ".repeat(8193),
  ]) {
    expect((await send(body)).status).toBe(400)
  }
  expect(approved).toBeEmpty()
  expect(claimed).toBeEmpty()
})

test("one decision authorizes only the original draft and consumes the previous receipt", async () => {
  const decisions: Parameters<ReviewDraft>[0][] = []
  const { send, approved, claimed, chain } = fixture(async (draft) => {
    decisions.push(draft)
    return decisions.length === 2
  })
  expect((await send()).status).toBe(409)
  expect(claimed).toBeEmpty()
  const text = "Merci 🌍\nEncore"
  const result = await send(JSON.stringify({ text }))
  expect(result.status).toBe(204)
  expect(result.headers.get("x-ob-turn")).toBe(chain.key())
  expect(claimed).toHaveLength(1)
  expect(claimed[0]).toMatch(/^[a-f0-9]{32}$/)
  expect(approved).toEqual([
    { ...destination, id: claimed[0], textHash: sha256(JSON.stringify(text)) },
  ])
  expect((await send()).status).toBe(409)
  expect(decisions).toEqual(
    ["hello", text].map((text) => ({ ...destination, owner: "alice", text })),
  )
})

test("revocation, shutdown, and concurrent requests cannot spend a pending decision", async () => {
  for (const loss of ["logout", "stop"]) {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<boolean>()
    const { send, retire, stop, claimed } = fixture(async () => {
      entered.resolve()
      return release.promise
    })
    const request = send()
    await entered.promise
    expect((await send()).status).toBe(409)
    if (loss === "stop") stop.abort()
    else retire()
    release.resolve(true)
    expect((await request).status).toBe(409)
    expect(claimed).toBeEmpty()
  }
})

test("a disconnected browser releases the terminal without spending the receipt", async () => {
  const browser = new AbortController()
  const entered = Promise.withResolvers<void>()
  let decisions = 0
  const { send, claimed, approved } = fixture(async (_, signal) => {
    if (++decisions === 1) {
      entered.resolve()
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      )
    }
    // Even a positive decision racing the disconnect must be discarded.
    return true
  })
  const first = send(undefined, {}, browser.signal)
  await entered.promise
  browser.abort()
  expect((await first).status).toBe(409)
  expect(claimed).toBeEmpty()
  expect(approved).toBeEmpty()
  expect((await send()).status).toBe(204)
  expect(decisions).toBe(2)
  expect(claimed).toHaveLength(1)
})

test("a delayed timer cannot authorize a late decision or a slow reservation", async () => {
  for (const delay of ["decision", "claim"]) {
    let clock = 0
    const { send, claimed, approved, active } = fixture(
      async () => {
        if (delay === "decision") clock += 30000
        return true
      },
      () => {
        clock += 30001
      },
      () => clock,
    )
    expect((await send()).status).toBe(delay === "decision" ? 409 : 403)
    expect(claimed).toHaveLength(delay === "decision" ? 0 : 1)
    expect(active()).toBe(delay === "decision")
    expect(approved).toBeEmpty()
  }
})

test("lost durable reservation retires access and cannot be retried", async () => {
  const { send, active, claimed, approved } = fixture(
    async () => true,
    () => {
      throw Error("Uncertain claim")
    },
  )
  expect((await send()).status).toBe(403)
  expect(active()).toBeFalse()
  expect((await send()).status).toBe(409)
  expect(claimed).toHaveLength(1)
  expect(approved).toBeEmpty()
})

test("terminal review keeps the same total limit even with fresh receipts", () => {
  const { chain, approved } = fixture(async () => true)
  const current = fleetFollowups(
    turn,
    { tokenHash: "e", digest: "d", revision: 0 },
    () => {},
    (value) => approved.push(value),
  )
  for (let i = 0; i < 8; i++) {
    const key = current.key()
    current.review(key, current.submitted(key), turn.textHash, () => true)
  }
  const proof = current.submitted(current.key())
  expect(current.canReview(current.key(), proof)).toBeFalse()
  expect(() =>
    current.review(current.key(), proof, turn.textHash, () => true),
  ).toThrow()
  expect(chain.canReview(chain.key(), proof)).toBeFalse()
  expect(approved).toHaveLength(8)
})

test("terminal rendering is single-line escaped JSON including the model and owner", () => {
  const draft = {
    ...destination,
    owner: "a\nb",
    modelID: "\x1b[2J",
    text: "Hi 🌍\n\u202e\u007f",
  }
  const line = displayDraft(draft)
  expect(line).toMatch(/^[\x20-\x7e]+$/)
  expect(JSON.parse(line)).toEqual(draft)
})
