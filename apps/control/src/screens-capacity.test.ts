import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase } from "@open-bot/db"
import { parseCouncilReceipt } from "../../web/src/council-receipt"
import { isInternalPrompt } from "./internal-prompt"
import {
  ALLOCATION_SETTLE_MS,
  cancelScreenWait,
  DISPLAY_MIN,
  drainScreenWaiters,
  enqueueScreenWait,
  ensureThreadScreen,
  ensureThreadScreenWait,
  provisionScreenPrompt,
  releaseThreadScreen,
  resetScreenWaitersForTest,
  type ScreenRuntime,
  screenProvisionState,
  screenWaitQueueFor,
  settleProvisionState,
  threadScreenCap,
} from "./screens"

const user = {
  id: "cap-user",
  email: "cap@localhost",
  passwordHash: "hash",
  role: "user" as const,
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}

type FakeCall = { script: string; args: string[] }

// The cap is env-driven (MAX_THREAD_SCREENS, default 3): a capacity
// refusal needs a full fixture roster starting at the lowest display.
const CAP = threadScreenCap()

function fullList(heldId?: string): string {
  const rows: string[] = []
  for (let slot = 0; slot < CAP; slot++) {
    const display = DISPLAY_MIN + slot
    const sessionId = `ses-${display}`
    const stamp = 100 * display
    rows.push(
      sessionId === heldId
        ? `${sessionId} ${display} ${stamp} held`
        : `${sessionId} ${display} ${stamp}`,
    )
  }
  return rows.join("\n")
}

function allSessionIds(): string[] {
  return Array.from({ length: CAP }, (_, slot) => `ses-${DISPLAY_MIN + slot}`)
}

function fakeRuntime(options: {
  listed: string
  busy: string[] | null
  held?: boolean
  readyOk?: boolean
  calls?: FakeCall[]
}): ScreenRuntime {
  return {
    run: async (_userId, _container, script, args) => {
      options.calls?.push({ script, args })
      if (script.endsWith("screen-list.sh")) return options.listed
      return ""
    },
    busy: async () => options.busy,
    held: async () => options.held === true,
    ready: async () => {
      if (options.readyOk === false) throw new Error("readiness probe failed")
    },
    persist: async () => {},
    stop: async (_userId, _sessionId, _purge, _note) => {
      options.calls?.push({ script: "screen-down.sh", args: [] })
    },
  }
}

describe("screen capacity receipts (#235/#236/#248/#250)", () => {
  let db: Db
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "screens-cap-"))
    db = openDatabase(join(root, "bot.sqlite"))
    db.createUser(user)
  })

  test("capacity carries authoritative counts and distinguishes occupied from unverified", async () => {
    // A full screen table, one held: occupied and verified.
    const occupied = fakeRuntime({
      listed: fullList(`ses-${DISPLAY_MIN + CAP - 1}`),
      busy: allSessionIds(),
    })
    await expect(
      ensureThreadScreen(db, user.id, "ses-mine", occupied),
    ).rejects.toThrow(`${CAP - 1} active + 1 held of ${CAP}`)
    const state = screenProvisionState(user.id, "ses-mine")
    expect(state.state).toBe("capacity")
    expect(state.capacity).toEqual({
      limit: CAP,
      active: CAP - 1,
      held: 1,
      unverified: false,
      reason: "occupied",
    })

    // Same liveness but the busy check failed: unverified, fail closed.
    const unverified = fakeRuntime({ listed: fullList(), busy: null })
    await expect(
      ensureThreadScreen(db, user.id, "ses-mine", unverified),
    ).rejects.toThrow("could not be verified")
    const after = screenProvisionState(user.id, "ses-mine")
    expect(after.capacity).toEqual({
      limit: CAP,
      active: CAP,
      held: 0,
      unverified: true,
      reason: "status_unverified",
    })
  })

  test("wait blocks for capacity and succeeds when a screen frees", async () => {
    let listed = fullList()
    const runtime = fakeRuntime({ listed, busy: allSessionIds() })
    // The last screen exits after the first capacity refusal: the wait
    // retry sees the freed slot and allocates it.
    const originalBusy = runtime.busy.bind(runtime) as () => Promise<
      string[] | null
    >
    const freedSession = `ses-${DISPLAY_MIN + CAP - 1}`
    const freedDisplay = DISPLAY_MIN + CAP - 1
    let busyCalls = 0
    runtime.busy = async () => {
      const result = (await originalBusy()) ?? []
      busyCalls += 1
      // The first check fails the ensure with capacity; only after that
      // refusal does the last screen exit, so the retry allocates.
      if (busyCalls >= 2) {
        listed = listed
          .split("\n")
          .filter((line) => !line.startsWith(`${freedSession} `))
          .join("\n")
        return result.filter((id) => id !== freedSession)
      }
      return result
    }
    runtime.run = async (_userId, _container, script, _args) => {
      if (script.endsWith("screen-list.sh")) return listed
      return ""
    }
    const view = await ensureThreadScreenWait(
      db,
      user.id,
      "ses-mine",
      10,
      runtime,
    )
    expect(view.display).toBe(freedDisplay)
    expect(screenProvisionState(user.id, "ses-mine").state).toBe("ready")
  }, 20_000)

  test("wait surfaces the final capacity error with the waited time", async () => {
    const runtime = fakeRuntime({
      listed: fullList(`ses-${DISPLAY_MIN + CAP - 1}`),
      busy: allSessionIds(),
    })
    let message = ""
    try {
      await ensureThreadScreenWait(db, user.id, "ses-mine", 2, runtime)
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toContain(`${CAP - 1} active + 1 held of ${CAP}`)
    expect(message).toContain("waited 2s of 2s")
  })
})

describe("allocation settle and release (#263/#264/#252)", () => {
  let db: Db
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "screens-settle-"))
    db = openDatabase(join(root, "bot.sqlite"))
    db.createUser(user)
  })

  test("a stale allocating receipt settles to failed at read time", () => {
    const aged = {
      sessionId: "ses-stuck",
      state: "allocating" as const,
      updatedAt: Date.now() - ALLOCATION_SETTLE_MS - 1000,
    }
    const settled = settleProvisionState(aged, false, Date.now())
    expect(settled).toMatchObject({
      state: "failed",
      code: "screen_allocation_stuck",
    })
    expect(settled.message).toContain("never reached ready")
    // Fresh and inflight allocating receipts stay as-is.
    const fresh = settleProvisionState(
      { ...aged, updatedAt: Date.now() },
      false,
      Date.now(),
    )
    expect(fresh.state).toBe("allocating")
    const inflight = settleProvisionState(aged, true, Date.now())
    expect(inflight.state).toBe("allocating")
  })

  test("the settle bound stays generous but bounded", async () => {
    const runtime = fakeRuntime({ listed: "", busy: [], readyOk: true })
    await ensureThreadScreen(db, user.id, "ses-ok", runtime)
    expect(screenProvisionState(user.id, "ses-ok").state).toBe("ready")
    expect(ALLOCATION_SETTLE_MS).toBeGreaterThan(20_000)
    expect(ALLOCATION_SETTLE_MS).toBeLessThan(5 * 60_000)
  })

  test("an allocation says what it waits for and for how long (#305)", async () => {
    const gate = () => {
      let open!: () => void
      const promise = new Promise<void>((resolve) => {
        open = resolve
      })
      return { promise, open }
    }
    const firstUp = gate()
    const secondUp = gate()
    const secondReady = gate()
    let ups = 0
    const base = fakeRuntime({ listed: "", busy: [] })
    const runtime: ScreenRuntime = {
      ...base,
      run: async (userId, container, script, args) => {
        // One allocation runs screen-up.sh then vnc-up.sh: gate the first
        // script of each allocation, so the count is allocations, not calls.
        if (script.endsWith("screen-up.sh")) {
          ups += 1
          await (ups === 1 ? firstUp.promise : secondUp.promise)
        }
        return base.run(userId, container, script, args)
      },
      ready: async (userId, display) => {
        if (ups >= 2) await secondReady.promise
        await base.ready(userId, display)
      },
    }
    // The first allocation holds the user's lock inside its screen-up.
    const first = ensureThreadScreen(db, user.id, "ses-first", runtime)
    await Bun.sleep(20)
    expect(screenProvisionState(user.id, "ses-first")).toMatchObject({
      state: "allocating",
      step: "starting",
      queuedAhead: 0,
    })
    // The second queues behind it and says so.
    const second = ensureThreadScreen(db, user.id, "ses-second", runtime)
    const queued = screenProvisionState(user.id, "ses-second")
    expect(queued).toMatchObject({
      state: "allocating",
      step: "queued",
      queuedAhead: 1,
    })
    expect(queued.waitingSeconds).toBe(0)
    firstUp.open()
    await first
    expect(screenProvisionState(user.id, "ses-first").state).toBe("ready")
    await Bun.sleep(20)
    expect(screenProvisionState(user.id, "ses-second")).toMatchObject({
      state: "allocating",
      step: "starting",
      queuedAhead: 1,
    })
    secondUp.open()
    await Bun.sleep(20)
    expect(screenProvisionState(user.id, "ses-second")).toMatchObject({
      state: "allocating",
      step: "readiness",
    })
    secondReady.open()
    await second
    // A finished allocation carries no step: only the wait is described.
    const done = screenProvisionState(user.id, "ses-second")
    expect(done.state).toBe("ready")
    expect(done.step).toBeUndefined()
    expect(done.waitingSeconds).toBeUndefined()
  })

  test("a healthy screen re-ensured never reads as an allocation in a step", async () => {
    const runtime = fakeRuntime({ listed: "", busy: [] })
    await ensureThreadScreen(db, user.id, "ses-healthy", runtime)
    const before = screenProvisionState(user.id, "ses-healthy")
    expect(before.state).toBe("ready")
    const again = ensureThreadScreen(db, user.id, "ses-healthy", runtime)
    await Bun.sleep(20)
    const during = screenProvisionState(user.id, "ses-healthy")
    await again
    // #288: the re-ensure's own calls mark no step, so the receipt stays
    // `ready` from before the check to after it.
    for (const seen of [before, during])
      expect(seen).toMatchObject({ state: "ready" })
    expect(during.step).toBeUndefined()
  })

  test("release refuses held and unallocated screens, frees owned ones", async () => {
    const calls: FakeCall[] = []
    db.upsertThreadScreen({
      userId: user.id,
      sessionId: "ses-own",
      display: 2,
      rfbPort: 5902,
      lastActiveAt: Date.now(),
    })
    const held = fakeRuntime({
      listed: "ses-own 2 100 held",
      busy: [],
      held: true,
    })
    await expect(
      releaseThreadScreen(db, user.id, "ses-own", held),
    ).rejects.toThrow("user holds this screen")

    const missing = fakeRuntime({ listed: "", busy: [] })
    await expect(
      releaseThreadScreen(db, user.id, "ses-ghost", missing),
    ).rejects.toThrow("nothing to release")

    const runtime = fakeRuntime({ listed: "ses-own 2 100", busy: [], calls })
    const result = await releaseThreadScreen(db, user.id, "ses-own", runtime)
    expect(result).toEqual({ released: true, keptData: true })
    // Processes stop without --purge: thread data is kept (#252).
    const down = calls.find((call) => call.script === "screen-down.sh")
    expect(down).toBeDefined()
    expect(db.threadScreen(user.id, "ses-own")).toBeNull()
    expect(screenProvisionState(user.id, "ses-own").code).toBe(
      "screen_released",
    )
  })

  test("released capacity is immediately allocatable", async () => {
    db.upsertThreadScreen({
      userId: user.id,
      sessionId: "ses-a",
      display: DISPLAY_MIN,
      rfbPort: 5900 + DISPLAY_MIN,
      lastActiveAt: Date.now(),
    })
    let listed = `ses-a ${DISPLAY_MIN} 100`
    const runtime = fakeRuntime({ listed, busy: [] })
    runtime.run = async (_userId, _container, script, _args) => {
      if (script.endsWith("screen-list.sh")) return listed
      return ""
    }
    runtime.stop = async (_userId, sessionId, _purge, _note) => {
      listed = listed
        .split("\n")
        .filter((line) => !line.startsWith(`${sessionId} `))
        .join("\n")
    }
    await releaseThreadScreen(db, user.id, "ses-a", runtime)
    const view = await ensureThreadScreen(db, user.id, "ses-b", runtime)
    expect(view.display).toBe(DISPLAY_MIN)
  })
})

describe("#377 bounded capacity wait queue and screen-free notifications", () => {
  let db: Db

  beforeEach(() => {
    db = openDatabase(":memory:")
    db.createUser(user)
  })

  afterEach(() => {
    resetScreenWaitersForTest()
  })

  test("provisionScreenPrompt queues one bounded wait on capacity, deduplicates, and notifies when a slot frees", async () => {
    const cap = threadScreenCap()
    let busyIds = Array.from({ length: cap }, (_, i) => `ses-busy-${i}`)
    let listed = busyIds
      .map((id, i) => `${id} ${DISPLAY_MIN + i} ${100 + i}`)
      .join("\n")
    for (let i = 0; i < cap; i++) {
      db.upsertThreadScreen({
        userId: user.id,
        sessionId: `ses-busy-${i}`,
        display: DISPLAY_MIN + i,
        rfbPort: 5900 + DISPLAY_MIN + i,
        lastActiveAt: Date.now() - (cap - i) * 1000,
      })
    }
    const runtime = fakeRuntime({ listed, busy: busyIds })
    runtime.busy = async () => [...busyIds]
    runtime.run = async (_u, _c, script) => {
      if (script.endsWith("screen-list.sh")) return listed
      return ""
    }
    runtime.stop = async (_u, sessionId) => {
      listed = listed
        .split("\n")
        .filter((line) => !line.startsWith(`${sessionId} `))
        .join("\n")
    }

    const line = await provisionScreenPrompt(
      db,
      user.id,
      "ses-wait-1",
      4000,
      runtime,
    )
    expect(line).toContain("A bounded wait is queued (position 1")
    expect(screenProvisionState(user.id, "ses-wait-1").waitQueue?.position).toBe(1)

    // Repeat enqueue for the same session deduplicates without taking another slot.
    const dup = enqueueScreenWait(db, user.id, "ses-wait-1", { runtime })
    expect(dup.position).toBe(1)
    expect(screenWaitQueueFor(user.id)).toHaveLength(1)

    // Second session enters position 2 (FIFO).
    const second = enqueueScreenWait(db, user.id, "ses-wait-2", { runtime })
    expect(second.position).toBe(2)

    // One busy sibling goes idle (becomes evictable) -> draining allocates to ses-wait-1 only and queues notice.
    busyIds = busyIds.slice(1)
    const woken = await drainScreenWaiters(db, user.id, runtime)
    expect(woken).toEqual(["ses-wait-1"])
    expect(db.threadScreen(user.id, "ses-wait-1")).not.toBeNull()
    expect(screenWaitQueueFor(user.id)).toHaveLength(1)
    expect(screenWaitQueueFor(user.id)[0]?.position).toBe(1)

    const queued = db.threadQueue(user.id, "ses-wait-1")
    expect(queued).toHaveLength(1)
    expect(queued[0]?.text).toContain(
      "[screen] A screen slot freed up and is ready for this thread.",
    )
    expect(isInternalPrompt(queued[0]?.text ?? "")).toBe(true)
    expect(parseCouncilReceipt(queued[0]?.text ?? "", "fr")).toEqual({
      title: "Écran",
      label: `Écran alloué · :${DISPLAY_MIN}`,
      tone: "success",
    })

    expect(cancelScreenWait(user.id, "ses-wait-2")).toBe(true)
    expect(screenWaitQueueFor(user.id)).toHaveLength(0)
  })

  test("bounded wait timeout enqueues a timeout notice and removes the waiter", async () => {
    const cap = threadScreenCap()
    const busyIds = Array.from({ length: cap }, (_, i) => `ses-busy-${i}`)
    const listed = busyIds
      .map((id, i) => `${id} ${DISPLAY_MIN + i} ${100 + i}`)
      .join("\n")
    const runtime = fakeRuntime({ listed, busy: busyIds })
    enqueueScreenWait(db, user.id, "ses-timeout", { waitSeconds: 1, runtime })
    expect(screenWaitQueueFor(user.id)).toHaveLength(1)
    await Bun.sleep(1150)
    expect(screenWaitQueueFor(user.id)).toHaveLength(0)
    const queued = db.threadQueue(user.id, "ses-timeout")
    expect(queued).toHaveLength(1)
    expect(queued[0]?.text).toContain(
      "[screen] Bounded screen wait timed out without a free slot.",
    )
    expect(isInternalPrompt(queued[0]?.text ?? "")).toBe(true)
    expect(parseCouncilReceipt(queued[0]?.text ?? "", "en")).toEqual({
      title: "Screen",
      label: "Wait timed out · no free screen",
      tone: "warning",
    })
  })
})
