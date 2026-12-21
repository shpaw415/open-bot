import { expect, test } from "bun:test"
import { workerAudit } from "./audit"
import { digest, type Placement, prepare, proposal } from "./placement"
import { workerPool } from "./pool"
import { workerLimits, workerResources } from "./resources"

const source =
  "export default function handle(input, env) { return env.receipt(input) }"
const image = `sha256:${"a".repeat(64)}`
const signal = new AbortController().signal
function fixture(account = "a", ids = ["ledger"], group = "test"): Placement {
  return {
    account,
    generation: "one",
    group,
    members: ids.map((installation) => ({
      account,
      installation,
      authority: "grant",
      revision: "1",
      sharing: group,
      trust: "operator-approved-local",
      source,
      digest: digest(source),
      entry: "index.js",
      input: { id: "integer" },
      target: { effect: "database.receipt" },
    })),
  }
}
function harness(
  options: Parameters<typeof workerPool>[2] = {},
  resources = workerResources(),
) {
  const calls: number[] = []
  const started: string[] = []
  const stopped: string[] = []
  const blocked = new Map<number, Promise<void>>()
  const faults = new Set<string>()
  const removals = new Map<string, Promise<void>>()
  const pool = workerPool(
    "test",
    image,
    options,
    (_instance, _image, plan) => {
      started.push(plan.account)
      return {
        memoryBytes: () => 3145728,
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
    },
    resources,
  )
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

test("control and owner queue and output limits survive pool churn until the rolling minute expires", async () => {
  let now = 0
  const resources = workerResources(() => now)
  const tickets = Array.from({ length: workerLimits.queue }, (_, i) =>
    resources.queue(String(Math.floor(i / workerLimits.perOwner)), () => {}),
  )
  expect(() => resources.queue("next", () => {})).toThrow()
  tickets.pop()?.leave()
  expect(() => resources.queue("0", () => {})).toThrow()
  for (const ticket of tickets) ticket.leave()
  const h = harness({}, resources)
  const group = h.pool.register(fixture())
  try {
    for (let i = 0; i < workerLimits.framesPerMinute; i++) {
      const owner = ["a", "b", "c", "d"][
        Math.floor(i / workerLimits.framesPerOwner)
      ]
      if (i === workerLimits.framesPerOwner) {
        await expect(run(group, 1)).rejects.toThrow()
        expect(resources.allows("b")).toBeTrue()
        now = 1000
      }
      expect(resources.allows(owner)).toBeTrue()
      resources.charge(owner)
    }
    now = 59999
    expect(resources.allows("new")).toBeFalse()
    expect(h.started).toEqual([])
    now = 60000
    await run(group, 2)
    expect(resources.allows("b")).toBeFalse()
  } finally {
    await h.pool.shutdown()
  }
})

for (const ownerLimit of [true, false])
  test(`a cold pool drains a busy group without interrupting peers at the ${ownerLimit ? "owner" : "control"} limit`, async () => {
    const resources = workerResources()
    const a = harness({}, resources),
      b = harness({}, resources)
    const gate = Promise.withResolvers<void>(),
      retiring = Promise.withResolvers<void>()
    a.blocked.set(1, gate.promise)
    a.removals.set("a", retiring.promise)
    const first = a.pool.register(fixture("a", ["ledger", "peer"]))
    const groups = ownerLimit
      ? [a.pool.register(fixture("a", ["second"], "second"))]
      : ["b", "c", "d"].map((owner) => a.pool.register(fixture(owner)))
    const cold = b.pool.register(fixture(ownerLimit ? "a" : "e"))
    try {
      const active = [
        run(first, 1),
        ...groups.map((g) =>
          g.invoke(ownerLimit ? "second" : "ledger", { id: 1 }, signal),
        ),
      ]
      const waiting = run(cold, 3)
      const refill = first.invoke("peer", { id: 2 }, signal)
      await Bun.sleep(2)
      expect(a.calls).not.toContain(2)
      expect(a.stopped).toEqual([])
      gate.resolve()
      await Promise.all(active)
      await Bun.sleep(2)
      expect(a.stopped).toEqual(["a"])
      expect(b.started).toEqual([])
      expect(resources.usage("a").workingBytes).toBeNull()
      retiring.resolve()
      await Promise.all([waiting, refill])
      expect(b.calls).toEqual([3])
      expect(a.calls).toContain(2)
    } finally {
      gate.resolve()
      retiring.resolve()
      await Promise.all([a.pool.shutdown(), b.pool.shutdown()])
    }
  })

test("an owner drain leaves unrelated idle capacity available and cancellation unblocks refill", async () => {
  const resources = workerResources()
  const a = harness({}, resources),
    b = harness({}, resources),
    c = harness({}, resources)
  const gate = Promise.withResolvers<void>()
  a.blocked.set(1, gate.promise)
  b.blocked.set(1, gate.promise)
  const first = a.pool.register(fixture("a", ["ledger", "peer"]))
  const second = b.pool.register(fixture("a"))
  const abort = new AbortController()
  try {
    const active = Promise.all([run(first, 1), run(second, 1)])
    await Promise.all([
      run(a.pool.register(fixture("b")), 2),
      run(b.pool.register(fixture("b")), 2),
    ])
    const cold = run(c.pool.register(fixture("a")), 3, abort.signal)
    await run(c.pool.register(fixture("c")), 4)
    expect(c.calls).toEqual([4])
    abort.abort()
    await expect(cold).rejects.toThrow()
    await first.invoke("peer", { id: 5 }, signal)
    expect(a.calls).toContain(5)
    gate.resolve()
    await active
  } finally {
    gate.resolve()
    await Promise.all([a.pool.shutdown(), b.pool.shutdown(), c.pool.shutdown()])
  }
})

test("a revoked group cannot displace an idle owner or launch its old source", async () => {
  const h = harness({ processes: 1 })
  try {
    await run(h.pool.register(fixture("a")), 1)
    const stale = h.pool.register(fixture("b"), () => {
      throw Error("revoked")
    })
    await expect(run(stale, 2)).rejects.toThrow()
    expect(h.started).toEqual(["a"])
    expect(h.stopped).toEqual([])
  } finally {
    await h.pool.shutdown()
  }
})

test("a stalled removal stays charged but cannot block an unrelated idle replacement", async () => {
  const resources = workerResources()
  const h = harness({}, resources)
  const other = harness({ deadlineMs: 500 }, resources)
  const removal = Promise.withResolvers<void>()
  h.removals.set("a", removal.promise)
  const groups = ["a", "b", "c", "d"].map((account) =>
    h.pool.register(fixture(account)),
  )
  try {
    await Promise.all(groups.map((g) => run(g, 1)))
    const retiring = groups[0].revoke()
    await run(other.pool.register(fixture("e")), 2)
    expect(groups[0].health()).toBe("revoked")
    expect(h.stopped).toEqual(["a", "b"])
    expect(other.calls).toEqual([2])
    removal.resolve()
    await retiring
  } finally {
    removal.resolve()
    await Promise.all([h.pool.shutdown(), other.pool.shutdown()])
  }
})

test("a failed launch spends its frame and releases its runner reservation", async () => {
  const resources = workerResources()
  for (let i = 1; i < workerLimits.framesPerOwner; i++) resources.charge("a")
  const pool = workerPool(
    "test",
    image,
    {},
    () => {
      throw Error("unavailable")
    },
    resources,
  )
  const other = harness({}, resources)
  try {
    await expect(run(pool.register(fixture()), 1)).rejects.toThrow()
    await expect(run(other.pool.register(fixture()), 2)).rejects.toThrow()
    expect(other.started).toEqual([])
    for (const owner of ["b", "c", "d", "e"])
      await run(other.pool.register(fixture(owner)), 1)
    expect(other.stopped).toEqual([])
  } finally {
    await Promise.all([pool.shutdown(), other.pool.shutdown()])
  }
})

test("owner operations count shared capacity once and refuse excess starts before eviction", async () => {
  let now = 0
  const resources = workerResources(() => now)
  const h = harness({ processes: 1 }, resources)
  try {
    const group = h.pool.register(fixture("a", ["ledger", "peer"]))
    const blocked = h.pool.register(fixture("b"))
    await run(group, 1)
    await group.invoke("peer", { id: 2 }, signal)
    expect(resources.usage("a")).toMatchObject({
      calls: 2,
      starts: 1,
      reservations: 1,
      reservedMiB: 512,
      workingBytes: 3145728,
      queued: 0,
      failures: 0,
    })
    for (let i = 0; i < workerLimits.startsPerOwner; i++)
      resources.charge("b", true, 25)(i !== 0)
    await expect(run(blocked, 3)).rejects.toThrow()
    expect(resources.usage("b")).toMatchObject({
      maxQueueMs: 25,
      failures: 1,
      workingBytes: 0,
      reservations: 0,
      refusals: { starts: 1 },
    })
    expect(resources.usage("a").refusals.starts).toBe(0)
    expect(h.stopped).toEqual([])
    expect(resources.allows("b", false)).toBeTrue()
    now = 60000
    expect(resources.usage("b")).toMatchObject({
      calls: 0,
      starts: 0,
      maxQueueMs: 0,
      failures: 0,
      refusals: { starts: 0 },
    })
    await run(blocked, 4)
    expect(h.stopped).toEqual(["a"])
  } finally {
    await h.pool.shutdown()
  }
})

test("a retired unhealthy group stays identifiable while an independent group serves", async () => {
  const resources = workerResources()
  const h = harness({}, resources)
  const bad = h.pool.register(fixture())
  const good = h.pool.register(fixture("a", ["other"], "other"))
  const stop = new AbortController()
  const gate = Promise.withResolvers<void>()
  h.blocked.set(4, gate.promise)
  try {
    const active = run(bad, 4, stop.signal)
    const queued = run(bad, 5)
    expect(resources.usage("a").queued).toBe(1)
    stop.abort()
    await Promise.all([
      expect(active).rejects.toThrow(),
      expect(queued).rejects.toThrow(),
    ])
    await good.invoke("other", { id: 1 }, signal)
    expect(resources.usage("a")).toMatchObject({
      queued: 0,
      failures: 1,
      calls: 2,
      starts: 2,
    })
    expect(bad.recentFailure()).toBeTrue()
    expect(good.recentFailure()).toBeFalse()
    await bad.revoke()
    await good.invoke("other", { id: 2 }, signal)
    expect(good.health()).toBe("running")
  } finally {
    gate.resolve()
    await h.pool.shutdown()
  }
})

test("a runner fault identifies the invoking job and retired peer without error text", async () => {
  const { pool, blocked, calls } = harness()
  const gate = Promise.withResolvers<void>()
  blocked.set(1, gate.promise)
  const audit = workerAudit()
  try {
    const group = pool.register(fixture())
    const invoke = (id: number) => audit.room(String(id), () => run(group, id))
    const both = Promise.allSettled([invoke(1), invoke(2)])
    await Bun.sleep(1)
    expect(calls).toEqual([1])
    gate.reject(Error("private transport detail"))
    expect((await both).every((r) => r.status === "rejected")).toBeTrue()
    const entries = audit.recent()
    expect(entries.map((e) => e.stage).sort()).toEqual(["invoke", "retired"])
    expect(
      entries.every((e) => e.status === 503 && (e.elapsedMs ?? -1) >= 0),
    ).toBeTrue()
    expect(JSON.stringify(entries)).not.toContain("private transport detail")
  } finally {
    await pool.shutdown()
  }
})
