import { expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { isInternalPrompt } from "./internal-prompt"
import {
  ensureThreadScreen,
  reconcileLostScreens,
  releaseThreadScreen,
  setScreenHold,
  SCREEN_LOST_GRACE_MS,
  type ScreenProvisionState,
  type ScreenRuntime,
  screenPromptContext,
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
  const settings = new Map<string, string>()
  const queued: string[] = []
  const lost: {
    id: string
    name: string
    session: string
    lastPhase: string | null
    relaunch: string
  }[] = []
  const db = {
    threadScreen: (_: string, id: string) => rows.get(id) ?? null,
    threadScreens: () => [...rows.values()],
    upsertThreadScreen: (row: {
      sessionId: string
      display: number
      lastActiveAt: number
    }) => rows.set(row.sessionId, row),
    clearThreadScreen: (_: string, id: string) => rows.delete(id),
    enqueueThreadMessage: (row: { text: string }) => {
      queued.push(row.text)
      return row
    },
    getSetting: (key: string) => settings.get(key) ?? null,
    setSetting: (key: string, value: string) => settings.set(key, value),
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
    lost: async (_user, sessionId) =>
      lost
        .filter((job) => job.session === sessionId)
        .map(({ session: _s, ...job }) => job),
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
    queued,
    get notices(): string[] {
      return JSON.parse(settings.get(`screen_notices:${user}`) ?? "[]").map(
        ([, text]: [string, string]) => text,
      )
    },
    lost,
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

test("a release already in progress invalidates a queued VNC takeover", async () => {
  const f = fixture()
  const id = "ses_release_first"
  const screen = await ensureThreadScreen(f.db, f.user, id, f.runtime)
  const stopping = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  f.runtime.stop = async () => {
    stopping.resolve()
    await resume.promise
  }
  const release = releaseThreadScreen(f.db, f.user, id, f.runtime)
  await stopping.promise
  let wrote = false
  const take = setScreenHold(f.user, id, screen, f.db, undefined, async () => {
    wrote = true
    return { code: 0, stderr: "", stdout: "" }
  })
  resume.resolve()
  await release
  await expect(take).rejects.toMatchObject({ code: "screen_changed" })
  expect(wrote).toBe(false)
})

test("a release admitted during takeover rechecks the hold before teardown", async () => {
  const f = fixture()
  const id = "ses_take_first"
  const screen = await ensureThreadScreen(f.db, f.user, id, f.runtime)
  const starting = Promise.withResolvers<void>()
  const probed = Promise.withResolvers<void>()
  let held = false
  f.runtime.held = async () => {
    probed.resolve()
    return held
  }
  const take = setScreenHold(f.user, id, screen, f.db, undefined, async () => {
    starting.resolve()
    await probed.promise
    held = true
    return { code: 0, stderr: "", stdout: "" }
  })
  await starting.promise
  const release = releaseThreadScreen(f.db, f.user, id, f.runtime)
  await take
  await expect(release).rejects.toMatchObject({ code: "screen_held" })
  expect(f.calls).not.toContain("stop (fake)")
  expect(f.rows.get(id)?.display).toBe(screen.display)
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
  return Object.assign(f, { cap, alive })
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

test("a healthy screen stays ready while it is re-ensured (#288)", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_keep", f.runtime)
  expect(screenProvisionState(f.user, "ses_keep").state).toBe("ready")
  const before = f.receipts.length
  f.runtime.ready = async () => {
    // Mid-check, a reader must still see the working screen as ready.
    expect(screenProvisionState(f.user, "ses_keep").state).toBe("ready")
  }
  await ensureThreadScreen(f.db, f.user, "ses_keep", f.runtime)
  expect(f.receipts.slice(before).map((row) => row.state)).toEqual([
    "ready",
    "ready",
  ])
  // A healthy re-ensure is not a replacement.
  expect(f.notices).toHaveLength(0)
})

test("replacing a lost screen saves the cause and lost jobs for the next prompt (#288)", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_gone", f.runtime)
  expect(f.notices).toHaveLength(0)
  // The desktop restarts under the session: its screen is gone from the
  // listing (row and ready receipt remain), and a background job died.
  f.setAlive([])
  f.lost.push({
    id: "p-abcdef01",
    name: "c12-qualification-04",
    session: "ses_gone",
    lastPhase: "phase-2",
    relaunch: "ob-process relaunch p-abcdef01",
  })
  await ensureThreadScreen(f.db, f.user, "ses_gone", f.runtime)
  expect(f.notices).toHaveLength(1)
  const notice = f.notices[0]
  expect(notice).toContain("[screen]")
  // The notice says when it was written, right after its first sentence
  // (#341).
  expect(notice).toMatch(
    /^\[screen\] This thread's screen was re-provisioned: The desktop restarted or the screen crashed under the previous one\. Emitted at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\./,
  )
  expect(isInternalPrompt(notice)).toBe(true)
  expect(notice).toContain("restarted or the screen crashed")
  expect(notice).toContain("about:blank")
  expect(notice).toContain("c12-qualification-04 (p-abcdef01)")
  expect(notice).toContain("last phase: phase-2")
  expect(notice).toContain("`ob-process relaunch p-abcdef01`")
  // Jobs of other sessions never leak into this thread's notice (the job
  // was there before the replacement, or the assertion proves nothing).
  const other = fixture()
  await ensureThreadScreen(other.db, other.user, "ses_gone", other.runtime)
  other.setAlive([])
  other.lost.push(
    {
      id: "p-abcdef02",
      name: "mine",
      session: "ses_gone",
      lastPhase: null,
      relaunch: "x",
    },
    {
      id: "p-other001",
      name: "theirs",
      session: "ses_other",
      lastPhase: null,
      relaunch: "x",
    },
  )
  await ensureThreadScreen(other.db, other.user, "ses_gone", other.runtime)
  expect(other.notices).toHaveLength(1)
  expect(other.notices[0]).toContain("mine (p-abcdef02)")
  expect(other.notices[0]).not.toContain("theirs")
})

test("a replacement that fails after the browser started is still noticed, once (#288)", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_late", f.runtime)
  f.setAlive([])
  // screen-up succeeds, then readiness times out: the browser is up, the
  // ensure fails, and the next ensure finds the screen "already there".
  f.runtime.ready = async () => {
    throw new HttpError(504, "browser not ready", "screen_failed")
  }
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_late", f.runtime),
  ).rejects.toThrow()
  expect(f.notices).toHaveLength(0)
  f.runtime.ready = async () => {}
  await ensureThreadScreen(f.db, f.user, "ses_late", f.runtime)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("restarted or the screen crashed")
  // delivered once: a healthy re-ensure never repeats it
  await ensureThreadScreen(f.db, f.user, "ses_late", f.runtime)
  expect(f.notices).toHaveLength(1)
})

test("a screen that read ready while dead reads allocating while it is replaced", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_dead", f.runtime)
  expect(screenProvisionState(f.user, "ses_dead").state).toBe("ready")
  f.setAlive([])
  const seen: string[] = []
  f.runtime.ready = async () => {
    seen.push(screenProvisionState(f.user, "ses_dead").state)
  }
  await ensureThreadScreen(f.db, f.user, "ses_dead", f.runtime)
  expect(seen).toEqual(["allocating"])
  expect(screenProvisionState(f.user, "ses_dead").state).toBe("ready")
})

test("only restarts list jobs; screen changes silently enrich one matching prompt", async () => {
  // Eviction and release stop the screen's processes, not the user's jobs:
  // an old restart tombstone must not read as "died with it".
  const f = fullDesktop()
  await ensureThreadScreen(f.db, f.user, "ses_new", f.runtime)
  f.lost.push({
    id: "p-oldjob01",
    name: "old-restart-job",
    session: "ses_idle0",
    lastPhase: "x",
    relaunch: "x",
  })
  await ensureThreadScreen(f.db, f.user, "ses_idle0", f.runtime)
  expect(f.notices.at(-1)).toContain("evicted to free capacity")
  expect(f.notices.at(-1)).not.toContain("old-restart-job")

  const g = fixture()
  const emitted: { type: string }[] = []
  const hub = {
    emit: (_user: string, event: { type: string }) => {
      emitted.push(event)
    },
  } as unknown as EventHub
  await ensureThreadScreen(g.db, g.user, "ses_hub", g.runtime, hub)
  g.setAlive([])
  await ensureThreadScreen(g.db, g.user, "ses_hub", g.runtime, hub)
  expect(g.notices).toHaveLength(1)
  expect(g.queued).toEqual([])
  expect(emitted.map((event) => event.type)).not.toContain("queue.changed")
  const prompt = (id: string) => screenPromptContext(g.db, g.user, id, "base")
  expect(prompt("ses_other")).toBe("base")
  expect(prompt("ses_hub")).toContain("base\n[screen]")
  expect(prompt("ses_hub")).toBe("base")
})

test("an evicted screen names its cause in the notice", async () => {
  const f = fullDesktop()
  await ensureThreadScreen(f.db, f.user, "ses_new", f.runtime)
  // ses_idle0 was the LRU victim of that allocation (real eviction path).
  await ensureThreadScreen(f.db, f.user, "ses_idle0", f.runtime)
  expect(f.notices.at(-1)).toContain("evicted to free capacity")
})

test("a released screen names its cause, and the notice never fails the ensure", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_rel", f.runtime)
  await releaseThreadScreen(f.db, f.user, "ses_rel", f.runtime)
  // The real release tears the screen down (the fixture's stop is a stub).
  f.setAlive([])
  // A release stops the screen's processes, not the user's jobs: the
  // lookup is not even called (a tombstone must not read as "died with it").
  let lookups = 0
  f.runtime.lost = async () => {
    lookups += 1
    throw new Error("desktop cannot answer")
  }
  const view = await ensureThreadScreen(f.db, f.user, "ses_rel", f.runtime)
  expect(view.display).toBeGreaterThanOrEqual(2)
  expect("replaced" in view).toBe(false)
  expect(f.notices.at(-1)).toContain("released")
  expect(lookups).toBe(0)
})

test("a desktop that cannot say which jobs died is said so, and the notice still goes", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_busydesk", f.runtime)
  f.setAlive([])
  // The lookup runs on a restart — and throws, or answers "nothing known".
  f.runtime.lost = async () => {
    throw new Error("desktop cannot answer")
  }
  const view = await ensureThreadScreen(f.db, f.user, "ses_busydesk", f.runtime)
  expect(view.display).toBeGreaterThanOrEqual(2)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("restarted or the screen crashed")
  expect(f.notices[0]).toContain("could not be read")
  expect(f.notices[0]).toContain("ob-process lost --session ses_busydesk")
  // No job is claimed either way: the count line is absent.
  expect(f.notices[0]).not.toContain("background job(s)")
  // And the same for a lookup that answers null.
  f.setAlive([])
  f.runtime.lost = async () => null
  await ensureThreadScreen(f.db, f.user, "ses_busydesk", f.runtime)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("could not be read")
})

test("the notice is owed through a capacity refusal, to the allocation that finally replaces (#288)", async () => {
  const f = fullDesktop()
  await ensureThreadScreen(f.db, f.user, "ses_new", f.runtime)
  // ses_idle0 was the LRU victim of that allocation (real eviction path):
  // its row is gone and its receipt says why.
  expect(screenProvisionState(f.user, "ses_idle0")).toMatchObject({
    state: "unallocated",
    code: "screen_evicted",
  })
  // It comes back while the desktop is full and everything on it is busy:
  // refused for capacity, which overwrites the receipt's code — the
  // evidence the next attempt would have read.
  const alive = (
    await f.runtime.run(f.user, "opencode", "/opt/open-bot/screen-list.sh", [])
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[0])
  f.runtime.busy = async () => alive
  await expect(
    ensureThreadScreen(f.db, f.user, "ses_idle0", f.runtime),
  ).rejects.toMatchObject({ status: 429, code: "screen_capacity" })
  expect(screenProvisionState(f.user, "ses_idle0")).toMatchObject({
    state: "capacity",
    code: "screen_capacity",
  })
  expect(f.notices).toHaveLength(0)
  // Capacity frees up: the allocation replaces the lost screen, and the
  // notice owed since the eviction is delivered — once.
  f.runtime.busy = async () => []
  await ensureThreadScreen(f.db, f.user, "ses_idle0", f.runtime)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("evicted to free capacity")
  await ensureThreadScreen(f.db, f.user, "ses_idle0", f.runtime)
  expect(f.notices).toHaveLength(1)
})

test("a tombstone is named with the restart that killed it, not with the next one", async () => {
  const f = fixture()
  await ensureThreadScreen(f.db, f.user, "ses_twice", f.runtime)
  f.setAlive([])
  f.lost.push({
    id: "p-abcdef03",
    name: "job-of-restart-one",
    session: "ses_twice",
    lastPhase: null,
    relaunch: "x",
  })
  await ensureThreadScreen(f.db, f.user, "ses_twice", f.runtime)
  expect(f.notices.at(-1)).toContain("job-of-restart-one")
  screenPromptContext(f.db, f.user, "ses_twice", "base")
  // The desktop restarts again; the first restart's tombstone is still
  // on disk and must not read as a job this restart killed.
  f.setAlive([])
  await ensureThreadScreen(f.db, f.user, "ses_twice", f.runtime)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("restarted or the screen crashed")
  expect(f.notices[0]).not.toContain("job-of-restart-one")
})

test("lazy prompt and both cron paths preserve notices and identity without claiming a slot", async () => {
  const {provisionScreenPrompt} = await import("./screens")
  const {threadSessionIdFromSystem} = await import("./cli-bridge/providers")
  const f=fixture()
  f.db.setSetting("screen_notices:"+f.user, JSON.stringify([["ses_lazy","test notice"]]))
  for (const cron of [false,true]) {
    for (const hold of ["held","unverified","free"] as const) {
      const text=await provisionScreenPrompt(f.db,f.user,"ses_lazy",10,f.runtime,undefined,
        {cron,modes:async()=>({screens:"lazy",blood:"ready"}),checkHold:async()=>hold})
      expect(threadSessionIdFromSystem(text)).toBe("ses_lazy")
      expect(text.includes("test notice")).toBe(!cron && hold==="held")
      expect(text).toContain("ob-blood")
      expect(text).not.toContain("ob-password request")
      expect(text).toContain("Never use ob-password in background work")
      expect(text).not.toContain("computer::5902")
      if(hold==="held") expect(text).toContain("The user holds")
      if(hold==="unverified") expect(text).toContain("Hold status unknown")
    }
  }
  expect(f.calls).toEqual([])
  expect(f.receipts).toEqual([])
  expect(screenProvisionState(f.user,"ses_lazy").state).toBe("unallocated")
  await provisionScreenPrompt(f.db,f.user,"ses_lazy",1000,f.runtime,undefined,
    {cron:true,modes:async()=>({screens:"incompatible",blood:"disabled"})})
  expect(f.calls.filter(x=>x.includes("screen-up"))).toHaveLength(1)
})
