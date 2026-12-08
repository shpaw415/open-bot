import { beforeEach, expect, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import { lastTurnEnd, stopSourceFor } from "./delegations"

// A watchdog stop and a provider policy refusal both leave a stalled turn
// with a flagged-content lastError; `ob-thread wait` had to tell them
// apart structurally (#169).
const user = {
  id: "u1",
  email: "u1@local",
  passwordHash: "x",
  role: "user" as const,
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}
let db: Db

beforeEach(() => {
  db = openDatabase(":memory:")
  db.createUser(user)
})

function stoppedFinding(sessionId: string, at: number) {
  db.insertWatchdogFinding({
    id: `f-${sessionId}-${at}`,
    userId: user.id,
    sessionId,
    source: "response",
    category: "malicious_content",
    severity: "high",
    title: "Response matched a credential-egress pattern",
    detail: "redacted excerpt",
    fingerprint: "fp",
    hits: 1,
    status: "new",
    verdict: null,
    action: "stopped",
    createdAt: at,
    lastSeenAt: at,
  })
}

const flagged = lastTurnEnd([
  {
    info: {
      role: "assistant",
      error: {
        name: "ProviderError",
        data: { message: "content flagged for possible cybersecurity risk" },
      },
    },
    parts: [],
  },
])
const aborted = lastTurnEnd([
  { info: { role: "assistant", error: { name: "AbortError" } }, parts: [] },
])

test("a flagged-content provider error with no watchdog finding is a provider refusal", () => {
  expect(flagged.state).toBe("error")
  const stop = stopSourceFor(db, user.id, "ses-a", flagged, Date.now())
  expect(stop.source).toBe("provider")
  expect(stop.detail).toContain("cybersecurity risk")
})

test("a watchdog finding whose stop matches the turn end names the watchdog", () => {
  const endedAt = Date.now()
  stoppedFinding("ses-b", endedAt - 500)
  const stop = stopSourceFor(db, user.id, "ses-b", aborted, endedAt)
  expect(stop.source).toBe("watchdog")
  expect(stop.findingId).toBe(`f-ses-b-${endedAt - 500}`)
  expect(stop.detail).toBe("Response matched a credential-egress pattern")
  // The watchdog finding is authoritative even when the error text also
  // looks like a provider refusal.
  const both = stopSourceFor(db, user.id, "ses-b", flagged, endedAt)
  expect(both.source).toBe("watchdog")
})

test("an old watchdog stop is not blamed for a later turn", () => {
  const old = Date.now() - 2 * 60 * 60_000
  stoppedFinding("ses-c", old)
  const stop = stopSourceFor(db, user.id, "ses-c", flagged, Date.now())
  expect(stop.source).toBe("provider")
})

test("other sessions' findings and non-stop actions never attribute", () => {
  const now = Date.now()
  stoppedFinding("ses-other", now)
  expect(stopSourceFor(db, user.id, "ses-d", aborted, now).source).toBe(
    "unknown",
  )
  // Only the session's own findings count, and only action=stopped.
  const row = db.recentWatchdogFinding(user.id, "fp", now)
  expect(row?.sessionId).toBe("ses-other")
})

test("an unclassified stall stays honestly unknown", () => {
  expect(stopSourceFor(db, user.id, "ses-e", aborted, null).source).toBe(
    "unknown",
  )
})

// A usage limit is a provider stop of its own kind (#285): the turn resumes
// once the limit lifts, so it must never read as a policy refusal.
const limited = lastTurnEnd([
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
])

test("a usage limit is a provider stop with stopKind usage_limit", () => {
  expect(stopSourceFor(db, user.id, "ses-f", limited, Date.now())).toEqual({
    source: "provider",
    detail:
      "Usage limit reached for 5 hour. Your limit will reset at 2026-12-08 07:20:34",
    stopKind: "usage_limit",
  })
})

test("other stops keep their exact shape — no stopKind appears", () => {
  expect(stopSourceFor(db, user.id, "ses-f", flagged, Date.now())).toEqual({
    source: "provider",
    detail: flagged.detail,
  })
  expect(stopSourceFor(db, user.id, "ses-f", aborted, null)).toEqual({
    source: "unknown",
    detail: aborted.detail,
  })
})

test("the watchdog stays authoritative over a usage-limit error", () => {
  const endedAt = Date.now()
  stoppedFinding("ses-g", endedAt - 500)
  const stop = stopSourceFor(db, user.id, "ses-g", limited, endedAt)
  expect(stop.source).toBe("watchdog")
  expect(stop.stopKind).toBeUndefined()
})
