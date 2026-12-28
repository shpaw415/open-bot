import { expect, test } from "bun:test"
import { openDatabase, type ChromeBinding, type ChromeProfile } from "./index"

test("Chrome selection belongs to one account, survives eviction and is cleared by desktop reset", () => {
  const db = openDatabase(":memory:")
  try {
    const work: ChromeProfile = {
      userId: "one",
      id: "work",
      nonce: "random",
      label: "Work",
      normalized: "work",
      revision: 1,
      state: "ready",
      checkedAt: null,
    }
    const b: ChromeBinding = {
      userId: "one",
      sessionId: "first",
      selected: "work",
      generation: 1,
      epoch: "opaque",
      phase: "live",
      operationId: null,
    }
    db.chrome.add(work)
    expect(() => db.chrome.add({ ...work, id: "other" })).toThrow()
    expect(() => db.chrome.bind({ ...b, userId: "two" })).toThrow()
    db.chrome.bind(b)
    db.clearThreadScreen("one", "first")
    expect(db.chrome.binding("one", "first")).toEqual(b)
    expect(() => db.chrome.bind({ ...b, sessionId: "second" })).toThrow()
    db.chrome.bind({ ...b, phase: "idle" })
    db.chrome.bind({ ...b, sessionId: "second" })
    db.chrome.add({ ...work, userId: "two" })
    db.chrome.bind({ ...b, userId: "two" })
    db.chrome.update({ ...work, state: "review" })
    expect(() => db.chrome.update(work)).toThrow()
    db.resetDesktopState("one")
    expect(db.chrome.bindings("one")).toEqual([])
    expect(db.chrome.list("one")).toEqual([])
    expect(db.chrome.list("two")).toHaveLength(1)
  } finally {
    db.close()
  }
})
