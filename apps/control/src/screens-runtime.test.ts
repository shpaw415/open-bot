import { expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import {
  ensureThreadScreen,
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
