import { expect, test } from "bun:test"
import { workerAudit } from "./audit"
import { digest, type Placement, prepare, proposal } from "./placement"
import { workerPool } from "./pool"

const source =
  "export default function handle(input, env) { return env.receipt(input) }"
const image = `sha256:${"a".repeat(64)}`
const signal = new AbortController().signal
function fixture(account = "a", ids = ["ledger"]): Placement {
  return {
    account,
    generation: "one",
    group: "test",
    members: ids.map((installation) => ({
      account,
      installation,
      authority: "grant",
      revision: "1",
      sharing: "test",
      trust: "operator-approved-local",
      source,
      digest: digest(source),
      entry: "index.js",
      input: { id: "integer" },
      target: { effect: "database.receipt" },
    })),
  }
}
function harness(options: Parameters<typeof workerPool>[2] = {}) {
  const calls: number[] = []
  const started: string[] = []
  const stopped: string[] = []
  const blocked = new Map<number, Promise<void>>()
  const faults = new Set<string>()
  const removals = new Map<string, Promise<void>>()
  const pool = workerPool("test", image, options, (_instance, _image, plan) => {
    started.push(plan.account)
    return {
      ready: Promise.resolve(),
      alive: true,
      async invoke(_slot, body) {
        const { input } = body as { input: { id: number } }
        calls.push(input.id)
        await blocked.get(input.id)
        return { effect: "database.receipt", row: input }
      },
      async retire() {
        stopped.push(plan.account)
        if (faults.has(plan.account)) throw Error("cleanup failed")
        await removals.get(plan.account)
      },
    }
  })
  return { pool, calls, started, stopped, blocked, faults, removals }
}
type Handle = ReturnType<ReturnType<typeof workerPool>["register"]>
function run(group: Handle, id: number, abort = signal) {
  return group.invoke("ledger", { id }, abort)
}

test("frozen approval requires exact identity, digest, local trust and approved sharing", () => {
  const plan = fixture()
  const m = plan.members[0]
  for (const change of [
    { account: "b" },
    { digest: "wrong" },
    { trust: "marketplace" },
    { sharing: undefined },
    { authority: "" },
    { revision: "" },
    { installation: "" },
    { entry: "../index.ts" },
  ])
    expect(() =>
      prepare({ ...plan, members: [{ ...m, ...change } as typeof m] }, image),
    ).toThrow()
  for (const code of [
    `import x from "./other.js"; ${source}`,
    "export default function x(name){return import(name)}",
    'export default function x(){return require("fs")}',
  ])
    expect(() =>
      prepare(
        { ...plan, members: [{ ...m, source: code, digest: digest(code) }] },
        image,
      ),
    ).toThrow()
  const {
    slots: [slot],
    key,
  } = prepare(plan, image)
  expect(prepare({ ...plan, generation: "next" }, image).key).not.toBe(key)
  expect(prepare(plan, `${image}x`).key).not.toBe(key)
  for (const bad of [
    null,
    { effect: "database.receipt", row: { id: 1 }, debug: 1 },
    { effect: "database.receipt", row: { id: "wrong" } },
    { effect: "file.write", row: { id: 1 } },
  ])
    expect(() => proposal(slot, bad)).toThrow()
})

test("one live registration per group and installation, even if members are reordered", async () => {
  const { pool, started, stopped } = harness({ processes: 1 })
  const plan = fixture("a", ["ledger", "orders"])
  const first = pool.register(plan)
  expect(() =>
    pool.register({ ...plan, members: [...plan.members].reverse() }),
  ).toThrow()
  expect(() => pool.register({ ...plan, generation: "next" })).toThrow()
  expect(() =>
    pool.register({
      ...plan,
      group: undefined,
      members: [{ ...plan.members[0], sharing: undefined }],
    }),
  ).toThrow()
  await first.revoke()
  const next = pool.register(plan)
  await run(next, 1)
  await first.revoke()
  await expect(run(first, 2)).rejects.toThrow()
  await pool.shutdown()
  expect(started).toEqual(["a"])
  expect(stopped).toEqual(started)
  expect(next.health()).toBe("revoked")
})

test("the next owner gets capacity even when a warm group has queued work", async () => {
  const { pool, calls, stopped } = harness({ processes: 1 })
  const a = pool.register(fixture("a"))
  const b = pool.register(fixture("b"))
  await Promise.all([run(a, 0), run(b, 1), run(a, 2), run(a, 3)])
  expect(calls).toEqual([0, 1, 2, 3])
  await pool.shutdown()
  expect(stopped).toEqual(["a", "b", "a"])
})

test("failed removal consumes its slot but leaves healthy capacity available", async () => {
  const { pool, faults } = harness({ processes: 2, deadlineMs: 500 })
  const a = pool.register(fixture("a"))
  const b = pool.register(fixture("b"))
  const c = pool.register(fixture("c"))
  await Promise.all([run(a, 0), run(b, 1)])
  faults.add("a")
  await expect(a.revoke()).rejects.toThrow()
  await run(c, 2)
  expect(b.health()).toBe("asleep")
  await expect(pool.shutdown()).rejects.toThrow()
})

test("single flight startup, bounded queues, cancelled waiter and idle eviction", async () => {
  const { pool, calls, started, stopped } = harness({ perSlot: 1, idleMs: 15 })
  const group = pool.register(fixture("a", ["ledger", "peer"]))
  await expect(group.invoke("unknown", { id: 1 }, signal)).rejects.toThrow()
  await expect(
    group.invoke("ledger", { id: 1, secret: 2 }, signal),
  ).rejects.toThrow()
  expect(started).toEqual([])
  const current = run(group, 1)
  const peer = group.invoke("peer", { id: 2 }, signal)
  const abort = new AbortController()
  const queued = run(group, 3, abort.signal)
  const overflow = run(group, 4)
  abort.abort()
  await expect(overflow).rejects.toThrow()
  await expect(queued).rejects.toThrow()
  await Promise.all([current, peer])
  expect(calls).toEqual([1, 2])
  expect(started).toEqual(["a"])
  await Bun.sleep(40)
  expect(stopped).toEqual(["a"])
  expect(group.health()).toBe("asleep")
  await pool.shutdown()
})

test("reject expired replies even when the event loop cannot deliver the timeout", async () => {
  const { pool, blocked, calls } = harness({ deadlineMs: 10, backoffMs: 500 })
  const g = pool.register(fixture())
  const gate = Promise.withResolvers<void>()
  blocked.set(1, gate.promise)
  const job = run(g, 1)
  await Promise.resolve()
  gate.resolve()
  Bun.sleepSync(25)
  await expect(job).rejects.toThrow()
  await expect(run(g, 2)).rejects.toThrow()
  expect(calls).toEqual([1])
  await pool.shutdown()
})

test("retire hung processes outside the guest, reject the queue, never replay", async () => {
  const { pool, blocked, calls, stopped } = harness({ deadlineMs: 30 })
  const g = pool.register(fixture())
  const gate = Promise.withResolvers<void>()
  blocked.set(1, gate.promise)
  const results = await Promise.allSettled([run(g, 1), run(g, 2)])
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
  gate.resolve()
  await pool.shutdown()
  expect(calls).toEqual([1])
  expect(stopped).toEqual(["a"])
})

test("revoke during startup fences the pending runner before dispatch", async () => {
  const startup = Promise.withResolvers<void>()
  let calls = 0
  const pool = workerPool("test", image, {}, () => ({
    ready: startup.promise,
    alive: true,
    async invoke() {
      calls++
      return null
    },
    async retire() {
      startup.resolve()
    },
  }))
  const group = pool.register(fixture())
  const task = run(group, 1)
  expect(group.health()).toBe("starting")
  await group.revoke()
  await expect(task).rejects.toThrow()
  expect(calls).toBe(0)
  await pool.shutdown()
})

test("a revoked grant is checked again before queued work reaches the runner", async () => {
  const { pool, blocked, calls } = harness()
  const gate = Promise.withResolvers<void>()
  blocked.set(1, gate.promise)
  let authorized = true
  const group = pool.register(fixture(), () => {
    if (!authorized) throw Error("revoked")
  })
  const first = run(group, 1)
  const waiter = run(group, 2)
  await Promise.resolve()
  authorized = false
  gate.resolve()
  await first
  await expect(waiter).rejects.toThrow("Worker unavailable")
  expect(calls).toEqual([1])
  await pool.shutdown()
})

test("one stale invocation cannot dispatch or retire other callers in its group", async () => {
  const { pool, calls, started, stopped, blocked } = harness()
  const gate = Promise.withResolvers<void>()
  blocked.set(1, gate.promise)
  const group = pool.register(fixture())
  const first = run(group, 1)
  const stale = group
    .invoke("ledger", { id: 2 }, signal, () => {
      throw Error("binding changed")
    })
    .catch(() => null)
  const next = run(group, 3)
  gate.resolve()
  await first
  expect(await stale).toBeNull()
  await next
  expect(calls).toEqual([1, 3])
  expect(started).toHaveLength(1)
  expect(stopped).toHaveLength(0)
  await pool.shutdown()
})

test("a request deadline fences a runner still being created and retains its slot until removal", async () => {
  const ready = Promise.withResolvers<void>()
  const retired = Promise.withResolvers<void>()
  let launches = 0,
    invocations = 0
  const pool = workerPool(
    "test",
    image,
    { processes: 1, deadlineMs: 50, backoffMs: 0 },
    () => {
      launches++
      return {
        ready: ready.promise,
        alive: true,
        async invoke() {
          invocations++
          throw Error("late dispatch")
        },
        async retire() {
          await retired.promise
        },
      }
    },
  )
  try {
    const g = pool.register(fixture())
    await expect(g.invoke("ledger", { id: 1 }, signal)).rejects.toThrow()
    expect(g.health()).toBe("retiring")
    ready.resolve()
    await expect(g.invoke("ledger", { id: 1 }, signal)).rejects.toThrow()
    expect(launches).toBe(1)
    expect(invocations).toBe(0)
  } finally {
    ready.resolve()
    retired.resolve()
    await pool.shutdown()
  }
})

test("late work after replacement cannot resolve a request under the same grants", async () => {
  const first = Promise.withResolvers<unknown>(),
    second = Promise.withResolvers<unknown>()
  const arrived = Promise.withResolvers<void>()
  let launches = 0
  const pool = workerPool("test", image, { backoffMs: 0 }, () => {
    const id = ++launches
    return {
      ready: Promise.resolve(),
      alive: true,
      async retire() {},
      invoke() {
        if (id === 1) {
          arrived.resolve()
          return first.promise
        }
        return second.promise
      },
    }
  })
  const plan = fixture()
  const g = pool.register(plan)
  try {
    const abort = new AbortController()
    const old = g.invoke("ledger", { id: 1 }, abort.signal)
    await arrived.promise
    abort.abort()
    await expect(old).rejects.toThrow()
    const pending = g.invoke("ledger", { id: 2 }, signal)
    first.resolve({ effect: "database.receipt", row: { id: 1 } })
    await Bun.sleep(5)
    expect(launches).toBe(2)
    second.resolve({ effect: "database.receipt", row: { id: 2 } })
    expect(await pending).toEqual({
      effect: "database.receipt",
      row: { id: 2 },
    })
  } finally {
    await pool.shutdown()
  }
})

test("a cold-start refusal cannot displace a warm peer", async () => {
  const { pool, started, stopped } = harness({ processes: 1 })
  const a = pool.register(fixture("a"))
  const b = pool.register(fixture("b"))
  try {
    await run(a, 1)
    const budget = {
      allows: (cold: boolean) => !cold,
      charge() {
        throw Error("refused launch spent budget")
      },
      waited(_ms: number) {},
    }
    await expect(
      b.invoke("ledger", { id: 2 }, signal, undefined, budget),
    ).rejects.toThrow()
    await run(a, 3)
    expect(started).toEqual(["a"])
    expect(stopped).toEqual([])
  } finally {
    await pool.shutdown()
  }
})

test("a site that loses access in the queue cannot evict a peer, spend or start", async () => {
  const { pool, started, stopped, blocked } = harness({ processes: 1 })
  const a = pool.register(fixture("a"))
  const b = pool.register(fixture("b"))
  const gate = Promise.withResolvers<void>()
  blocked.set(1, gate.promise)
  let allowed = true
  let charged = 0
  let checks = 0
  const budget = {
    allows: () => true,
    charge() {
      charged++
    },
    waited(_ms: number) {},
  }
  try {
    const current = run(a, 1)
    const pending = b.invoke(
      "ledger",
      { id: 2 },
      signal,
      () => {
        checks++
        if (!allowed) throw Error("revoked")
      },
      budget,
    )
    expect(checks).toBe(1)
    allowed = false
    gate.resolve()
    await current
    await expect(pending).rejects.toThrow()
    expect(checks).toBe(2)
    expect(charged).toBe(0)
    expect(started).toEqual(["a"])
    expect(stopped).toEqual([])
  } finally {
    gate.resolve()
    await pool.shutdown()
  }
})

test("shutdown waits for all retirements when one removal fails", async () => {
  const { pool, faults, removals } = harness()
  await Promise.all(
    ["a", "b"].map((owner) => run(pool.register(fixture(owner)), 1)),
  )
  const removal = Promise.withResolvers<void>()
  faults.add("a")
  removals.set("b", removal.promise)
  let settled = false
  const stopped = pool.shutdown().catch(() => {
    settled = true
  })
  await Bun.sleep(10)
  expect(settled).toBeFalse()
  removal.resolve()
  await stopped
  expect(settled).toBeTrue()
})

test("a cold launch belongs to the submitting request and is separate from queue time", async () => {
  const audit = workerAudit()
  const pool = workerPool("test", image, {}, () => {
    Bun.sleepSync(20)
    return {
      ready: Promise.resolve(),
      alive: true,
      async invoke(_slot, body) {
        return {
          effect: "database.receipt",
          row: (body as { input: unknown }).input,
        }
      },
      async retire() {},
    }
  })
  try {
    const group = pool.register(fixture())
    await audit.room("one", () => run(group, 1))
    await audit.room("two", () => run(group, 2))
    const [cold, warm] = audit.recent()
    expect(cold.starts).toBe(1)
    expect(cold.startupMs).toBeGreaterThanOrEqual(19)
    expect(cold.queueMs).toBeLessThan(cold.startupMs)
    expect(warm).toMatchObject({ starts: 0, startupMs: 0 })
  } finally {
    await pool.shutdown()
  }
})
