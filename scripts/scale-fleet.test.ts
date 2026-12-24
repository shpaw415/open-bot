import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import { openDatabase, type PlacementRequest } from "../packages/db/src"
import { placementStore } from "../packages/db/src/placement"
import { type Demand, type FleetAdapter, scaleFleet } from "./scale-fleet"
import { demandSampler, type QueueSnapshot } from "./scaling-demand"
import { previewScalingPlan } from "./scaling-plan"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})
const region = "example-east"
const healthyManual = ["local", "second"]
function desktop(owner: string): PlacementRequest {
  return desktopPlacement(
    { userId: owner, cpuCores: null, memoryMb: null },
    {
      home: `${owner}-home`,
      usrLocal: `${owner}-usr`,
      personalMemory: `${owner}-memory`,
      pinnedNode: null,
      region,
      diskMiB: 512,
    },
    `${owner}-wake`,
  )
}
const queued: Demand = { kind: "queued", request: desktop("alice") }
const idle: Demand = { kind: "idle", idleMs: 300000 }
const sample = (demand: Demand = queued) => ({
  demand,
  healthyManual,
  current: () => true,
})
function setup() {
  const root = mkdtempSync(join(tmpdir(), "ob-scaling-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, "db.sqlite")
  openDatabase(path).close()
  const raw = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../deploy/scaling.example.json"),
      "utf8",
    ),
  )
  const capacity = {
    cpuMillis: 4000,
    memoryMiB: 8192,
    diskMiB: 1024,
    volumeSlots: 3,
    kinds: ["desktop", "worker", "sandbox"],
  }
  raw.pool.capacity = capacity
  for (const node of raw.manual) node.capacity = capacity
  const text = () => JSON.stringify(raw)
  type Target = Parameters<FleetAdapter["create"]>[0]
  const creates: Target[] = []
  const deletes: Parameters<FleetAdapter["remove"]>[0][] = []
  const provider: FleetAdapter = {
    canCreate: () => true,
    async observe() {
      return { state: "empty" }
    },
    async create(target) {
      creates.push(target)
    },
    async remove(target) {
      deletes.push(target)
    },
  }
  function observe(
    state: "verified" | "detached" | "busy" | "deleted",
    machine = "vm1",
  ) {
    const target = creates[creates.length - 1]
    provider.observe = async () => ({
      ...target,
      machine,
      state,
      dedicated: true,
    })
  }
  function open() {
    const db = new Database(path)
    cleanup.push(() => db.close())
    const store = placementStore(db)
    const controller = () => scaleFleet(db, text(), "test-deploy", provider)
    return { db, store, controller, ...controller() }
  }
  const instance = open()
  const { store } = instance
  for (const m of previewScalingPlan(text()).manual) store.register(m)
  for (const kind of ["worker", "desktop", "sandbox"] as const)
    store.quota(kind, 10, 2)
  function fill() {
    for (const name of ["first", "second"])
      store.reserve(desktop(name), healthyManual)
  }
  async function expand() {
    fill()
    expect(await instance.reconcile(sample())).toBe("create")
    observe("verified")
    expect(await instance.reconcile(sample())).toBe("ready")
    return creates[0].node
  }
  return {
    ...instance,
    provider,
    creates,
    deletes,
    observe,
    raw,
    open,
    fill,
    expand,
  }
}

test("full desktop groups grow once, survive uncertain creation and require verified admission", async () => {
  const f = setup()
  expect(await f.reconcile(sample())).toBe("fits")
  expect(f.store.active()).toHaveLength(0)
  f.fill()
  f.provider.create = async (t) => {
    f.creates.push(t)
    throw Error("lost response")
  }
  await expect(f.reconcile(sample())).rejects.toThrow("lost response")
  const { node } = f.creates[0]
  expect(f.status()).toMatchObject({ node, phase: "starting" })
  f.db.close()
  const reopened = f.open()
  expect(await reopened.reconcile(sample())).toBe("unreconciled")
  f.observe("busy")
  expect(await reopened.reconcile(sample())).toBe("starting")
  expect(() => reopened.store.reserve(desktop("alice"), [node])).toThrow(
    "capacity",
  )
  f.observe("verified")
  expect(await reopened.reconcile(sample())).toBe("ready")
  expect(reopened.store.reserve(desktop("alice"), [node]).placement.node).toBe(
    node,
  )
  expect(f.creates).toHaveLength(1)
  expect(reopened.store.active()).toHaveLength(3)
})

test("provider timeout on delete retains the slot until positive confirmation and never repeats", async () => {
  const f = setup()
  const node = await f.expand()
  const req = desktop("alice")
  f.store.reserve(req, [node])
  f.store.started(node, req.generation)
  expect(await f.reconcile(sample(idle))).toBe("keep")
  f.store.stop(node, req.generation)
  f.store.stopped(node, req.generation)
  expect(await f.reconcile(sample(idle))).toBe("keep")
  f.store.removed(node, req.generation)
  expect(await f.reconcile(sample({ ...idle, idleMs: 299999 }))).toBe("keep")
  expect(await f.reconcile(sample(idle))).toBe("draining")
  expect(() => f.store.drain(node, false)).toThrow()
  expect(() => f.store.reserve(desktop("bob"), [node])).toThrow("capacity")
  f.observe("busy")
  expect(await f.reconcile(sample(idle))).toBe("draining")
  expect(f.deletes).toEqual([])
  f.observe("detached", "wrong-machine")
  await expect(f.reconcile(sample(idle))).rejects.toThrow("stale")
  f.observe("detached")
  f.provider.remove = async (t) => {
    f.deletes.push(t)
    throw Error("timeout")
  }
  await expect(f.reconcile(sample(idle))).rejects.toThrow("timeout")
  const restarted = f.open()
  expect(await restarted.reconcile(sample())).toBe("deleting")
  expect(f.deletes).toHaveLength(1)
  expect(f.deletes[0]).toMatchObject({ machine: "vm1", node })
  f.observe("deleted")
  expect(await restarted.reconcile(sample())).toBe("removed")
  expect(() => f.store.drain(node, false)).toThrow()
  expect(await f.reconcile(sample())).toBe("unreconciled")
  f.provider.observe = async () => ({ state: "empty" })
  const replacement = sample({
    kind: "queued",
    request: { ...req, generation: "fresh" },
  })
  expect(await f.reconcile(replacement)).toBe("create")
  const next = f.creates[1].node
  expect(next).not.toBe(node)
  f.observe("verified")
  await expect(f.reconcile(replacement)).rejects.toThrow()
  expect(() =>
    f.store.reserve({ ...req, generation: "fresh" }, [next]),
  ).toThrow("capacity")
  f.observe("verified", "vm2")
  expect(await f.reconcile(replacement)).toBe("ready")
  expect(
    f.store.reserve({ ...req, generation: "fresh" }, [next]).placement.volumes,
  ).toEqual([...req.volumes].sort())
})

test("placement conflict, quota, oversized, pinned, blocked, missing baseline and budget prevent growth", async () => {
  const f = setup()
  f.fill()
  expect(await f.reconcile(sample({ kind: "blocked" }))).toBe("blocked")
  for (const change of [
    { pinnedNode: "local" },
    { region: "other" },
    { cpuMillis: 4500 },
    { memoryMiB: 9000 },
    { diskMiB: 2048 },
    { volumes: [] },
    { kind: "memory" as const },
  ]) {
    expect(
      await f.reconcile(
        sample({ kind: "queued", request: { ...desktop("alice"), ...change } }),
      ),
    ).toBe("ineligible")
  }
  expect(
    await f.reconcile(sample({ kind: "queued", request: desktop("first") })),
  ).toBe("conflict")
  f.store.quota("desktop", 2, 1)
  expect(await f.reconcile(sample())).toBe("quota")
  f.store.quota("desktop", 9, 1)
  f.raw.budgetMicros = 89000000
  expect(await f.controller().reconcile(sample())).toBe("budget")
  await expect(
    f.reconcile({ ...sample(), healthyManual: ["local"] }),
  ).rejects.toThrow("stale")
  f.store.drain("local", true)
  await expect(f.reconcile(sample())).rejects.toThrow("stale")
  expect(f.creates).toEqual([])
})

test("a peer that checked the same empty pool cannot dispatch a second create", async () => {
  const f = setup()
  f.fill()
  const peer = f.open()
  const pending = Promise.withResolvers<void>()
  f.provider.observe = async () => {
    await pending.promise
    return { state: "empty" }
  }
  const first = f.reconcile(sample())
  const second = peer.reconcile(sample())
  pending.resolve()
  const outcomes = await Promise.allSettled([first, second])
  expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  expect(f.creates).toHaveLength(1)
  expect(peer.status()).toEqual(f.status())
})

test("authority is rechecked after inventory and before commit, including warm starts", async () => {
  const f = setup()
  f.raw.pool.warm = 1
  const warm = f.controller()
  f.provider.observe = async () => ({ state: "unknown" })
  expect(await warm.reconcile(sample(idle))).toBe("unknown")
  f.provider.observe = async () => ({ state: "empty" })
  for (const cut of [1, 2, 3]) {
    let calls = 0
    await expect(
      warm.reconcile({ ...sample(idle), current: () => ++calls < cut }),
    ).rejects.toThrow("stale")
    expect(warm.status()).toBeNull()
  }
  expect(await warm.reconcile(sample(idle))).toBe("create")
  await expect(f.reconcile(sample())).rejects.toThrow("stale")
  f.observe("verified")
  expect(await warm.reconcile(sample(idle))).toBe("ready")
  expect(await warm.reconcile(sample(idle))).toBe("keep")
  expect(f.creates).toHaveLength(1)
})

test("an inbound desktop move prevents a seemingly empty node from draining", async () => {
  const f = setup()
  const node = await f.expand()
  const source = desktop("first")
  f.store.stop("local", source.generation)
  f.store.stopped("local", source.generation)
  const move = {
    node: "local",
    generation: "transfer",
    source: source.generation,
    revision: 0,
    owner: "first",
    destination: node,
    home: "first-home",
    usrLocal: "first-usr",
    personalMemory: "first-memory",
  }
  f.store.reserveMove(move, [node])
  expect(await f.reconcile(sample(idle))).toBe("keep")
  f.store.cancelMove({ ...move, destinationUnused: true })
  expect(await f.reconcile(sample(idle))).toBe("draining")
})

test("provider calls require an independent commit even if a transaction opens during inspection", async () => {
  const f = setup()
  f.fill()
  let preflights = 0
  f.provider.beforeCommit = () => {
    expect(f.db.inTransaction).toBeFalse()
    preflights++
    return true
  }
  f.db.exec("BEGIN")
  await expect(f.reconcile(sample())).rejects.toThrow("stale")
  f.db.exec("ROLLBACK")
  f.provider.observe = async () => {
    f.db.exec("BEGIN")
    return { state: "empty" }
  }
  await expect(f.reconcile(sample())).rejects.toThrow("stale")
  f.db.exec("ROLLBACK")
  expect(f.status()).toBeNull()
  expect(f.creates).toEqual([])
  expect(preflights).toBe(0)
  const peer = f.open()
  f.provider.observe = async () => ({ state: "empty" })
  f.provider.create = async (t) => {
    expect(f.db.inTransaction).toBeFalse()
    expect(peer.status()).toMatchObject({ node: t.node, phase: "starting" })
    f.creates.push(t)
  }
  expect(await f.reconcile(sample())).toBe("create")
  expect(preflights).toBe(1)
  expect(f.creates).toHaveLength(1)
})

test("a booting machine binds the operation across restarts, even before preflight", async () => {
  const f = setup()
  f.fill()
  await f.reconcile(sample())
  f.observe("busy")
  expect(await f.reconcile(sample())).toBe("starting")
  expect(f.status()?.machine).toBe("vm1")
  const second = f.open()
  f.observe("verified", "another-machine")
  await expect(second.reconcile(sample())).rejects.toThrow("stale")
  f.provider.observe = async () => ({ ...f.creates[0], state: "never-created" })
  await expect(second.reconcile(sample())).rejects.toThrow("stale")
  f.observe("verified")
  expect(await second.reconcile(sample())).toBe("ready")
})

test("a post-commit stop never retries create or remove even when dispatch did not start", async () => {
  const f = setup()
  f.fill()
  let checks = 0
  await expect(
    f.reconcile({ ...sample(), current: () => ++checks < 4 }),
  ).rejects.toThrow("stale")
  expect(f.status()?.phase).toBe("starting")
  expect(await f.reconcile(sample())).toBe("unreconciled")
  expect(f.creates).toEqual([])
  f.provider.observe = async (t) => {
    if (!t) throw Error()
    return { ...t, state: "never-created" }
  }
  expect(await f.reconcile(sample())).toBe("removed")
  f.provider.observe = async () => ({ state: "empty" })
  expect(await f.reconcile(sample())).toBe("create")
  f.observe("verified")
  expect(await f.reconcile(sample())).toBe("ready")
  expect(await f.reconcile(sample(idle))).toBe("draining")
  f.observe("detached")
  checks = 0
  await expect(
    f.reconcile({ ...sample(idle), current: () => ++checks < 4 }),
  ).rejects.toThrow("stale")
  expect(await f.open().reconcile(sample(idle))).toBe("deleting")
  expect(f.deletes).toEqual([])
  f.observe("deleted")
  expect(await f.reconcile(sample(idle))).toBe("removed")
})

test("only a complete eligible sandbox or Worker group can grow the pool", async () => {
  for (const kind of ["sandbox", "worker"] as const) {
    const f = setup()
    f.fill()
    const request = job(kind)
    expect(
      await f.reconcile(
        sample({ kind: "queued", request: { ...request, cpuMillis: 100 } }),
      ),
    ).toBe("ineligible")
    expect(await f.reconcile(sample({ kind: "queued", request }))).toBe(
      "create",
    )
    expect(f.store.active()).toHaveLength(2)
    expect(JSON.stringify(f.creates)).not.toContain(request.generation)
    expect(JSON.stringify(f.status())).not.toContain("alice")
  }
})

test("an unplanned host or unsupported pool size prevents creation", async () => {
  const f = setup()
  f.fill()
  const plan = previewScalingPlan(JSON.stringify(f.raw))
  f.store.register({ ...plan.manual[0], id: "extra" })
  await expect(f.reconcile(sample())).rejects.toThrow("stale")
  expect(f.creates).toEqual([])
  f.raw.pool.max = 2
  expect(() => f.controller()).toThrow("stale")
  f.raw.pool.max = 1
  f.raw.manual.pop()
  expect(() => f.controller()).toThrow("stale")
})

const waits = { sandboxWaitMs: 3000, workerWaitMs: 500 }
function capacityWait(request: PlacementRequest) {
  return {
    reason: "capacity" as const,
    request,
    enteredAt: 0,
    capacitySince: 0,
    deadline: 30000,
  }
}
function job(kind: "sandbox" | "worker"): PlacementRequest {
  const generation = crypto.randomUUID()
  return {
    ...desktop("alice"),
    kind,
    generation,
    workload: generation,
    cpuMillis: kind === "worker" ? 2000 : 1000,
    memoryMiB: kind === "worker" ? 512 : 1024,
    volumes: kind === "worker" ? [] : [`scratch-${generation}`],
  }
}
function snapshot(
  observedAt: number,
  ...pending: QueueSnapshot["pending"]
): QueueSnapshot {
  return {
    observedAt,
    pending,
    current: () => true,
    idle: null,
    manual: healthyManual.map((id) => ({ id, availableMiB: 8192 })),
  }
}

test("each queue uses its own capacity wait and the original Worker deadline", async () => {
  const f = setup()
  f.fill()
  let now = 2499
  const sample = demandSampler(waits, () => now)
  const worker = { ...capacityWait(job("worker")), capacitySince: 2000 }
  const sandbox = capacityWait(job("sandbox"))
  const read = () => sample(snapshot(now, sandbox, worker))
  expect(read().input.demand.kind).toBe("blocked")
  now++
  const result = read()
  expect(result.waiting).toEqual({
    desktop: { count: 0, oldestMs: 0 },
    sandbox: { count: 1, oldestMs: 2500 },
    worker: { count: 1, oldestMs: 500 },
  })
  expect(result.input.demand).toMatchObject({ requests: [worker.request] })
  now = 3000
  expect(read().input.demand).toMatchObject({
    requests: [sandbox.request, worker.request],
  })
  now = 10000
  const fresh = read()
  expect(fresh.waiting.worker.count).toBe(0)
  expect(fresh.input.demand).toMatchObject({ requests: [sandbox.request] })
  expect(await f.reconcile(fresh.input)).toBe("create")
})

test("physical memory can limit a whole desktop even when a smaller job fits", async () => {
  const f = setup()
  const sample = demandSampler(waits, () => 500)
  const req = desktop("alice")
  const view = snapshot(
    500,
    { reason: "provider" },
    capacityWait(job("worker")),
    capacityWait({ ...desktop("pinned"), pinnedNode: "local" }),
    { ...capacityWait(req), capacitySince: 500 },
  )
  view.manual[0].availableMiB = req.memoryMiB - 1
  view.manual[1].availableMiB = req.memoryMiB
  expect(await f.reconcile(sample(view).input)).toBe("blocked")
  view.manual[1].availableMiB--
  const { input } = sample(view)
  view.manual[0].availableMiB = 8192
  req.pinnedNode = "local"
  expect(await f.reconcile(input)).toBe("create")
  f.observe("busy")
  expect(await f.reconcile(sample(view).input)).toBe("starting")
  expect(f.creates).toHaveLength(1)
  expect(f.store.active()).toHaveLength(0)
})

test("denials, pending short waits and real quota or conflicts cannot trigger spend", async () => {
  const f = setup()
  const sample = demandSampler(waits, () => 500)
  f.fill()
  const view = snapshot(
    500,
    { reason: "policy" },
    { reason: "quota" },
    { reason: "database" },
    { reason: "provider" },
    { reason: "storage" },
    capacityWait(job("sandbox")),
  )
  view.idle = { node: null, epoch: 1 }
  expect(await f.reconcile(sample(view).input)).toBe("blocked")
  view.pending.push(
    capacityWait(desktop("first")),
    capacityWait(desktop("third")),
  )
  f.provider.observe = async () => {
    f.store.quota("desktop", 2, 1)
    return { state: "empty" }
  }
  expect(await f.reconcile(sample(view).input)).toBe("blocked")
  view.pending.push(capacityWait(job("worker")))
  expect(await f.reconcile(sample(view).input)).toBe("create")
  expect(f.creates).toHaveLength(1)
})

test("stale samples cannot start a machine after inventory", async () => {
  const f = setup()
  f.fill()
  for (const cut of [
    "replace",
    "bad",
    "cancel",
    "timeout",
    "reverse",
    "expiry",
  ]) {
    let now = 3000
    const sample = demandSampler(waits, () => now)
    const view = snapshot(
      now,
      capacityWait(job(cut === "timeout" ? "sandbox" : "worker")),
    )
    let allowed = true
    view.current = () => allowed
    const { input } = sample(view)
    f.provider.observe = async () => {
      if (cut === "replace") sample(snapshot(now))
      if (cut === "bad")
        expect(() => sample({ ...view, manual: [] })).toThrow("stale")
      if (cut === "cancel") allowed = false
      if (cut === "timeout") now += 15000
      if (cut === "reverse") now--
      if (cut === "expiry") now = 10000
      return { state: "empty" }
    }
    await expect(f.reconcile(input)).rejects.toThrow("stale")
    allowed = true
    now = 3000
    expect(input.current()).toBeFalse()
    expect(f.status()).toBeNull()
  }
  expect(f.creates).toEqual([])
})

test("idle needs five uninterrupted minutes on the same ready node", async () => {
  const f = setup()
  const node = await f.expand()
  let now = 0
  const sample = demandSampler(waits, () => now)
  const idle = { node, epoch: 1 }
  const read = () => sample({ ...snapshot(now), idle }).input
  expect(read().demand).toMatchObject({ idleMs: 0 })
  now += 15000
  expect(read().demand).toMatchObject({ idleMs: 0 })
  now += 5000
  idle.epoch++
  expect(read().demand).toMatchObject({ idleMs: 0 })
  for (let i = 0; i < 29; i++) {
    now += 10000
    read()
  }
  expect(await f.reconcile(read())).toBe("keep")
  now += 10000
  const full = read()
  expect(full.demand).toMatchObject({ idleMs: 300000 })
  expect(
    await f.reconcile({
      ...full,
      demand: { kind: "idle", node: "other", idleMs: 300000 },
    }),
  ).toBe("keep")
  expect(await f.reconcile(full)).toBe("draining")
})

test("invalid timing, duplicate generations and incomplete telemetry fail closed", async () => {
  const sample = demandSampler(waits, () => 16000)
  const worker = capacityWait(job("worker"))
  const view = snapshot(16000, worker)
  for (const invalid of [
    snapshot(1000),
    snapshot(16001),
    snapshot(16000, worker, worker),
    snapshot(16000, { ...worker, capacitySince: Infinity }),
    snapshot(16000, ...Array(65).fill({ reason: "other" })),
    { ...view, manual: [view.manual[0], view.manual[0]] },
    { ...view, manual: [view.manual[0], { id: "second", availableMiB: -1 }] },
  ])
    expect(() => sample(invalid)).toThrow("stale")
  expect(() => demandSampler({ ...waits, workerWaitMs: 10000 })).toThrow(
    "stale",
  )
  const f = setup()
  view.manual[1].id = "unknown"
  await expect(f.reconcile(sample(view).input)).rejects.toThrow("stale")
})

test("older host telemetry neither backdates idle nor hides fresh work", () => {
  let now = 10000
  const sample = demandSampler(waits, () => now)
  const desktopWake = {
    ...capacityWait(desktop("alice")),
    enteredAt: 9900,
    capacitySince: 9900,
  }
  const fresh = sample(snapshot(0, capacityWait(job("worker")), desktopWake))
  expect(fresh.input.demand).toMatchObject({ requests: [desktopWake.request] })
  expect(fresh.waiting.desktop).toEqual({ count: 1, oldestMs: 100 })
  expect(fresh.waiting.worker.count).toBe(0)
  const idle = { node: "pool-test", epoch: 0 }
  const read = (hostTime: number) =>
    sample({ ...snapshot(hostTime), idle }).input.demand
  now = 14999
  expect(read(0)).toMatchObject({ idleMs: 0 })
  expect(read(now)).toMatchObject({ idleMs: 0 })
  now++
  expect(read(now)).toMatchObject({ idleMs: 1 })
  now += 14999
  expect(read(15000)).toMatchObject({ idleMs: 15000 })
  now++
  expect(read(now)).toMatchObject({ idleMs: 0 })
})

test("the authority callback cannot carry a Worker past its deadline", () => {
  let now = 9999
  const sample = demandSampler(waits, () => now)
  const view = snapshot(now, capacityWait(job("worker")))
  let crossDeadline = false
  view.current = () => {
    if (crossDeadline) now++
    return true
  }
  const { input } = sample(view)
  crossDeadline = true
  expect(input.current()).toBeFalse()
})

test("the spend check also fences warm starts and rolls back expired approvals", async () => {
  const f = setup()
  f.raw.pool.warm = 1
  const warm = f.controller()
  f.provider.canCreate = () => false
  expect(await warm.reconcile(sample(idle))).toBe("budget")
  expect(warm.status()).toBeNull()
  for (const stop of [2, 3]) {
    let calls = 0
    f.provider.canCreate = () => ++calls < stop
    await expect(warm.reconcile(sample(idle))).rejects.toThrow("stale")
    expect(warm.status()?.phase).toBe(stop === 2 ? undefined : "starting")
    expect(f.creates).toEqual([])
  }
})
