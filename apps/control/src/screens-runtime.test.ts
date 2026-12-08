import { expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import {
  ensureThreadScreen,
  reconcileLostScreens,
  releaseThreadScreen,
  SCREEN_LOST_GRACE_MS,
  type ScreenProvisionState,
  type ScreenRuntime,
  screenProvisionLine,
  screenProvisionState,
  threadScreenCap,
} from "./screens"

function fixture() {
  const user = `screen-test-${crypto.randomUUID()}`
  const rows = new Map<
    string,
    { sessionId: string; display: number; lastActiveAt: number }
  >()
  let alive: { sessionId: string; display: number; held?: boolean }[] = []
  const calls: string[] = []
  const receipts: ScreenProvisionState[] = []
  const db = {
    threadScreen: (_: string, id: string) => rows.get(id) ?? null,
    threadScreens: () => [...rows.values()],
    upsertThreadScreen: (row: {
      sessionId: string
      display: number
      lastActiveAt: number
    }) => rows.set(row.sessionId, row),
    clearThreadScreen: (_: string, id: string) => rows.delete(id),
  } as unknown as Db
  const runtime: ScreenRuntime = {
    async run(_user, _role, script, args) {
      calls.push(`${script} ${args.join(" ")}`)
      if (script.endsWith("screen-list.sh"))
        return alive
          .map(
            (row) =>
              `${row.sessionId} ${row.display} 1 ${row.held ? "held" : ""}`,
          )
          .join("\n")
      if (script.endsWith("screen-up.sh")) {
        alive = alive.filter((row) => row.sessionId !== args[0])
        alive.push({ sessionId: args[0], display: Number(args[1]) })
      }
      if (script.endsWith("screen-down.sh"))
        alive = alive.filter((row) => row.sessionId !== args[0])
      return "ok"
    },
    busy: async () => [],
    held: async () => false,
    ready: async () => {},
    persist: async (_, state) => {
      receipts.push(state)
    },
    stop: async (_user, _sessionId, _purge, _note) => {
      calls.push("stop (fake)")
    },
  }
  return {
    user,
    db,
    rows,
    calls,
    receipts,
    runtime,
    setAlive: (value: typeof alive) => {
      alive = value
    },
  }
}

test("concurrent screen ensures share one verified allocation and report progress", async () => {
  const f = fixture()
  const gate = Promise.withResolvers<void>()
  f.runtime.ready = async () => {
    expect(f.rows.has("ses_test")).toBe(false)
    await gate.promise
  }
  const first = ensureThreadScreen(f.db, f.user, "ses_test", f.runtime)
  const second = ensureThreadScreen(f.db, f.user, "ses_test", f.runtime)
  expect(first).toBe(second)
  expect(screenProvisionState(f.user, "ses_test").state).toBe("allocating")
  gate.resolve()
  const ready = await first
  expect(ready.display).toBe(2)
  expect(f.calls.filter((call) => call.includes("/screen-up.sh"))).toHaveLength(
    1,
  )
  expect(f.receipts.map((row) => row.state)).toEqual(["allocating", "ready"])
  expect(screenProvisionState(f.user, "ses_test").state).toBe("ready")
})

test("capacity fails without evicting protected screens even when physical displays remain", async () => {
  const f = fixture()
  const alive = Array.from({ length: threadScreenCap() }, (_, i) => ({
    sessionId: `ses_busy${i}`,
    display: i + 2,
  }))
  f.setAlive(alive)
  f.runtime.busy = async () => alive.map((row) => row.sessionId)
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_waiting", f.runtime),
  ).rejects.toMatchObject({ status: 429, code: "screen_capacity" })
  expect(f.calls.some((call) => /screen-(?:up|down)\.sh/.test(call))).toBe(
    false,
  )
  expect(screenProvisionState(f.user, "ses_waiting").state).toBe("capacity")
  expect(screenProvisionLine(f.user, "ses_waiting")).toContain(
    "screen_capacity",
  )
  expect(screenProvisionLine(f.user, "ses_waiting")).not.toContain(
    "will answer",
  )
})

test("held screens are never evicted or repaired behind the user", async () => {
  const f = fixture()
  f.setAlive(
    Array.from({ length: threadScreenCap() }, (_, i) => ({
      sessionId: `ses_held${i}`,
      display: i + 2,
      held: true,
    })),
  )
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_waiting", f.runtime),
  ).rejects.toMatchObject({ code: "screen_capacity" })
  f.runtime.held = async () => true
  const held = await ensureThreadScreen(f.db, f.user, "ses_held0", f.runtime)
  expect(held.held).toBe(true)
  expect(screenProvisionState(f.user, "ses_held0").state).toBe("held")
  expect(f.calls.some((call) => /screen-(?:up|down)\.sh/.test(call))).toBe(
    false,
  )
})

test("conflicting bindings fail closed and readiness failures never publish a ready row", async () => {
  const f = fixture()
  f.setAlive([
    { sessionId: "ses_a", display: 2 },
    { sessionId: "ses_b", display: 2 },
  ])
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_a", f.runtime),
  ).rejects.toMatchObject({ code: "screen_binding_conflict" })
  expect(f.calls.some((call) => call.includes("screen-up.sh"))).toBe(false)
  f.setAlive([])
  f.runtime.ready = async () => {
    throw new HttpError(504, "not ready", "screen_not_ready")
  }
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_new", f.runtime),
  ).rejects.toMatchObject({ code: "screen_not_ready" })
  expect(f.rows.has("ses_new")).toBe(false)
  expect(screenProvisionState(f.user, "ses_new")).toMatchObject({
    state: "failed",
    code: "screen_not_ready",
  })
  f.runtime.ready = async () => {}
  await ensureThreadScreen(f.db, f.user, "ses_new", f.runtime)
  expect(screenProvisionState(f.user, "ses_new").state).toBe("ready")
})

function fullDesktop() {
  const f = fixture()
  const cap = threadScreenCap()
  const alive = Array.from({ length: cap }, (_, i) => ({
    sessionId: `ses_idle${i}`,
    display: i + 2,
  }))
  f.setAlive(alive)
  for (const [index, row] of alive.entries()) {
    f.rows.set(row.sessionId, {
      sessionId: row.sessionId,
      display: row.display,
      lastActiveAt: (index + 1) * 1000,
    })
  }
  return { ...f, cap, alive }
}

test("an LRU eviction persists the evicted session's downgrade and clears its row (#289)", async () => {
  const f = fullDesktop()
  const view = await ensureThreadScreen(f.db, f.user, "ses_new", f.runtime)
  // The least recently active idle screen gave up its display.
  expect(view.display).toBe(2)
  expect(f.rows.has("ses_idle0")).toBe(false)
  expect(screenProvisionState(f.user, "ses_idle0")).toMatchObject({
    state: "unallocated",
    code: "screen_evicted",
  })
  expect(f.receipts).toContainEqual(
    expect.objectContaining({
      sessionId: "ses_idle0",
      state: "unallocated",
      code: "screen_evicted",
    }),
  )
  expect(
    f.receipts.filter((row) => row.sessionId === "ses_idle0"),
  ).toHaveLength(1)
})

test("one failed eviction keeps its screen alive, its row, and is named in the capacity receipt", async () => {
  const f = fullDesktop()
  const run = f.runtime.run
  f.runtime.run = async (user, role, script, args) => {
    if (script.endsWith("screen-down.sh") && args[0] === "ses_idle0")
      throw new HttpError(502, "desktop exec timed out", "screen_failed")
    return run(user, role, script, args)
  }
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_new", f.runtime),
  ).rejects.toMatchObject({ status: 429, code: "screen_capacity" })
  expect(f.rows.has("ses_idle0")).toBe(true)
  expect(f.receipts.some((row) => row.code === "screen_evicted")).toBe(false)
  expect(screenProvisionLine(f.user, "ses_new")).toContain(
    "1 idle screen(s) could not be evicted",
  )
})

test("a stored allocation that stays unlisted is retired only after the grace", async () => {
  const f = fixture()
  f.rows.set("ses_gone", { sessionId: "ses_gone", display: 4, lastActiveAt: 1 })
  const firstSeen = Date.now()
  // First observation only starts the clock: a screen that is merely
  // starting is unlisted for a few seconds.
  await ensureThreadScreen(f.db, f.user, "ses_new", f.runtime)
  expect(f.rows.has("ses_gone")).toBe(true)
  expect(f.receipts.some((row) => row.sessionId === "ses_gone")).toBe(false)
  const later = firstSeen + SCREEN_LOST_GRACE_MS
  expect(
    await reconcileLostScreens(f.db, f.user, [], later - 1, f.runtime),
  ).toEqual([])
  // Coming back on the listing clears the clock…
  expect(
    await reconcileLostScreens(
      f.db,
      f.user,
      [{ sessionId: "ses_gone" }],
      later,
      f.runtime,
    ),
  ).toEqual([])
  // …so the loss has to hold for a full grace from scratch.
  expect(
    await reconcileLostScreens(
      f.db,
      f.user,
      [{ sessionId: "ses_new" }],
      later,
      f.runtime,
    ),
  ).toEqual([])
  expect(
    await reconcileLostScreens(
      f.db,
      f.user,
      [{ sessionId: "ses_new" }],
      later + SCREEN_LOST_GRACE_MS,
      f.runtime,
    ),
  ).toEqual(["ses_gone"])
  expect(f.rows.has("ses_gone")).toBe(false)
  expect(screenProvisionState(f.user, "ses_gone")).toMatchObject({
    state: "unallocated",
    code: "screen_lost",
  })
  expect(screenProvisionLine(f.user, "ses_gone")).toContain(
    "ob-thread screen ses_gone --ensure",
  )
})

test("releasing a screen persists its receipt", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_mine", f.runtime)
  await releaseThreadScreen(f.db, f.user, "ses_mine", f.runtime)
  expect(f.receipts.at(-1)).toMatchObject({
    sessionId: "ses_mine",
    state: "unallocated",
    code: "screen_released",
  })
})
