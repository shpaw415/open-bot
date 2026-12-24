import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type PlacementRequest } from "./index"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close()
})
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "open-bot-placement-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "db.sqlite")
  function open() {
    const db = openDatabase(path)
    cleanups.push(() => db.close())
    return db.placement
  }
  return { path, open, store: open() }
}

const node = {
  id: "a",
  region: "east",
  kinds: ["desktop" as const, "memory" as const],
  cpuMillis: 4000,
  memoryMiB: 8192,
  diskMiB: 1000,
  volumeSlots: 2,
}
function job(workload: string): PlacementRequest {
  return {
    generation: `wake-${workload}`,
    kind: "desktop",
    workload,
    owner: workload,
    region: "east",
    pinnedNode: null,
    cpuMillis: 2000,
    memoryMiB: 4096,
    diskMiB: 500,
    volumes: [`home-${workload}`],
  }
}
const ready = ["b", "a"]

function mixedFleet() {
  const { store } = setup()
  for (const id of ready)
    store.register({ ...node, id, kinds: ["desktop", "worker", "sandbox"] })
  store.quota("desktop", 3, 1)
  store.quota("worker", 3, 1)
  const worker = { ...job("call"), kind: "worker" as const, volumes: [] }
  return { store, worker }
}

test("Workers prefer settled desktops over transitions and idle hosts over running desktops", () => {
  const { store, worker } = mixedFleet()
  const { placement } = store.reserve(job("alice"), ["a"])
  expect(store.assess(worker, ready)).toBe("b")
  store.reserve(job("bob"), ["b"])
  store.started("b", "wake-bob")
  expect(store.assess(worker, ready)).toBe("b")
  store.observe("a", placement.generation, "running", "partial")
  expect(store.assess(worker, ready)).toBe("b")
  store.started("a", placement.generation)
  expect(store.assess(worker, ready)).toBe("a")
  const sleep = store.desktopIntent(placement, "sleeping")
  expect(store.assess(worker, ready)).toBe("b")
  store.observe("a", sleep.generation, "sleeping", "sleeping", sleep.revision)
  expect(store.assess(worker, ready)).toBe("a")
  store.desktopIntent(sleep, "running")
  expect(store.reserve(worker, ready).placement.node).toBe("b")
  store.drain("b", true)
  expect(store.reserve(worker, ["a"])).toMatchObject({
    created: false,
    placement: { node: "b" },
  })
})

test("a pending start outweighs a confirmed sleep regardless of reservation order", () => {
  for (const first of ["sleep", "start"]) {
    const { store, worker } = mixedFleet()
    store.reserve(job("alice"), ["a"])
    store.started("a", "wake-alice")
    const small = (name: string) => ({
      ...job(name),
      cpuMillis: 1000,
      memoryMiB: 2048,
      diskMiB: 250,
    })
    if (first === "start") store.reserve(small("carol"), ["b"])
    const { placement } = store.reserve(small("bob"), ["b"])
    const sleep = store.desktopIntent(placement, "sleeping")
    store.observe("b", sleep.generation, "sleeping", "sleeping", sleep.revision)
    if (first === "sleep") {
      expect(store.assess(worker, ready)).toBe("b")
      store.reserve(small("carol"), ["b"])
    }
    expect(store.assess(worker, ["b"])).toBe("b")
    expect(store.assess(worker, ready)).toBe("a")
  }
})

test("Workers avoid a reserved desktop destination until cancellation even after source stop", () => {
  const { store, worker } = mixedFleet()
  store.register({ ...node, id: "source" })
  store.reserve({ ...job("alice"), volumes: ["home", "tools"] }, ["source"])
  store.stop("source", "wake-alice")
  store.stopped("source", "wake-alice")
  const move = {
    owner: "alice",
    generation: "move-alice",
    source: "wake-alice",
    node: "source",
    destination: "a",
    revision: 0,
    home: "home",
    usrLocal: "tools",
    personalMemory: null,
  }
  store.reserveMove(move, ready)
  expect(store.assess(worker, ready)).toBe("b")
  expect(store.assess(worker, ["a"])).toBe("a")
  store.cancelMove({ ...move, destinationUnused: true })
  expect(store.assess(worker, ready)).toBe("a")
})

test("Worker preference cannot override pins, readiness or capacity", () => {
  const { store, worker } = mixedFleet()
  store.register({ ...node, id: "c", kinds: ["worker"] })
  const all = [...ready, "c"]
  expect(store.assess(worker, all)).toBe("c")
  store.reserve(job("alice"), ["a"])
  expect(store.assess({ ...worker, pinnedNode: "a" }, all)).toBe("a")
  store.drain("c", true)
  expect(store.assess(worker, all)).toBe("b")
  expect(store.assess(worker, ["a"])).toBe("a")
  expect(() => store.assess({ ...worker, cpuMillis: 2001 }, ["a"])).toThrow(
    "capacity",
  )
  store.quota("sandbox", 1, 1)
  expect(store.assess({ ...worker, kind: "sandbox" }, ready)).toBe("a")
  store.drain("b", true)
  expect(store.reserve(worker, all).placement.node).toBe("a")
})

test("new desktops avoid unsettled Worker calls without releasing stopped reservations", () => {
  const { store, worker } = mixedFleet()
  store.reserve(worker, ["a"])
  const desktop = job("alice")
  expect(store.assess(desktop, ready)).toBe("b")
  store.started("a", worker.generation)
  expect(store.assess({ ...desktop, pinnedNode: "a" }, ready)).toBe("a")
  expect(store.assess(desktop, ready)).toBe("b")
  store.stop("a", worker.generation)
  expect(store.assess(desktop, ready)).toBe("b")
  store.stopped("a", worker.generation)
  expect(store.assess({ ...desktop, cpuMillis: 2001 }, ready)).toBe("b")
  expect(store.reserve(desktop, ready).placement.node).toBe("a")
})

test("pending reservations replay across database handles", () => {
  const { store, path, open } = setup()
  store.register(node)
  store.quota("desktop", 3, 1)
  const request = { ...job("alice"), volumes: ["memory", "home"] }
  const first = store.reserve(request, ready)
  expect(first.created).toBe(true)
  expect(first.placement).toMatchObject({
    desired: "running",
    observed: "pending",
    node: "a",
  })
  const other = open()
  expect(other.active()).toEqual([first.placement])
  expect(
    other.reserve({ ...request, volumes: ["home", "memory"] }, []),
  ).toEqual({ ...first, created: false })
  for (const change of [
    { owner: "bob" },
    { pinnedNode: "a" },
    { volumes: ["home"] },
    { cpuMillis: 1 },
    { region: "other" },
  ])
    expect(() => other.reserve({ ...request, ...change }, ready)).toThrow(
      "conflict",
    )
  const raw = new Database(path)
  try {
    expect(raw.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    })
  } finally {
    raw.close()
  }
})

test("lost node, late replies, and stop intent never free storage before confirmation", () => {
  const { store, open } = setup()
  store.register(node)
  store.register({ ...node, id: "b" })
  store.quota("desktop", 5, 5)
  store.quota("memory", 5, 5)
  const request = job("alice")
  const key = request.generation
  store.reserve(request, ready)
  expect(() => store.started("b", key)).toThrow("stale")
  expect(() => store.removed("a", key)).toThrow("stale")
  expect(store.started("a", key).observed).toBe("running")
  store.stop("a", key)
  const other = open()
  expect(other.active()[0]).toMatchObject({
    desired: "stopped",
    observed: "running",
  })
  expect(() => other.started("a", key)).toThrow("stale")
  const next = { ...request, generation: "new" }
  expect(() => other.reserve({ ...next, volumes: [] }, ["b"])).toThrow(
    "conflict",
  )
  expect(() => other.reserve({ ...next, kind: "memory" }, ["b"])).toThrow(
    "conflict",
  )
  expect(() => other.removed("b", key)).toThrow("stale")
  other.removed("a", key)
  const replacement = other.reserve(next, ["b"])
  expect(replacement.placement.node).toBe("b")
  store.removed("a", key)
  expect(store.reserve(request, ready)).toMatchObject({
    created: false,
    placement: { observed: "removed" },
  })
  expect(store.active()).toEqual([replacement.placement])
  store.stop("b", "new")
  store.removed("b", "new")
  expect(store.active()).toEqual([])
})

test("persistent drains, live inventory, pin, region, and role all restrict placement", () => {
  const { store, open } = setup()
  store.register(node)
  store.register({ ...node, id: "b" })
  store.quota("desktop", 3, 3)
  store.quota("worker", 3, 3)
  store.drain("a", true)
  const other = open()
  other.register({ ...node, kinds: ["memory", "desktop"] })
  expect(() => other.register({ ...node, cpuMillis: 1 })).toThrow("conflict")
  expect(() => other.drain("missing", true)).toThrow("stale")
  const req = job("alice")
  expect(() => other.reserve(req, [])).toThrow("capacity")
  for (const override of [
    { pinnedNode: "a" },
    { region: "west" },
    { kind: "worker" as const },
  ])
    expect(() => other.reserve({ ...req, ...override }, ready)).toThrow(
      "capacity",
    )
  expect(other.reserve(req, ready).placement.node).toBe("b")
  store.drain("a", false)
  expect(other.reserve(job("bob"), ready).placement.node).toBe("a")
})

test("shared quotas across nodes fail closed, count stopping work and never evict", () => {
  const { store } = setup()
  store.register(node)
  store.register({ ...node, id: "b" })
  const a = job("alice")
  expect(() => store.reserve(a, ready)).toThrow("quota")
  store.quota("desktop", 2, 1)
  store.reserve(a, ready)
  store.stop("a", a.generation)
  expect(() =>
    store.reserve({ ...job("second"), owner: "alice" }, ["b"]),
  ).toThrow("quota")
  store.reserve(job("bob"), ["b"])
  expect(() => store.reserve(job("carol"), ready)).toThrow("quota")
  store.quota("desktop", 0, 0)
  expect(store.active()).toHaveLength(2)
})

test("all resource dimensions bind across workload kinds, including pending starts", () => {
  const { store } = setup()
  store.register(node)
  store.quota("desktop", 5, 5)
  store.quota("memory", 5, 5)
  store.reserve(job("alice"), ready)
  const second = { ...job("bob"), kind: "memory" as const }
  for (const over of [
    { cpuMillis: 2001 },
    { memoryMiB: 4097 },
    { diskMiB: 501 },
    { volumes: ["x", "y"] },
  ])
    expect(() => store.reserve({ ...second, ...over }, ready)).toThrow(
      "capacity",
    )
  expect(store.reserve(second, ready).created).toBe(true)
})

test("malformed requests cannot inflate capacity or leak reservations", () => {
  const { store } = setup()
  expect(() => store.register({ ...node, volumeSlots: -1 })).toThrow("invalid")
  store.register(node)
  store.quota("desktop", 5, 5)
  for (const bad of [
    { cpuMillis: 0 },
    { memoryMiB: Infinity },
    { diskMiB: -1 },
    { cpuMillis: 1.5 },
    { volumes: ["v", "v"] },
    { workload: "a\0b" },
    { generation: "" },
    { diskMiB: 2 ** 40 },
  ])
    expect(() => store.reserve({ ...job("a"), ...bad }, ready)).toThrow(
      "invalid",
    )
  expect(store.active()).toEqual([])
})

test("independent processes contest the final slot under the same write lock", async () => {
  const { store, path } = setup()
  store.register({ ...node, cpuMillis: 2000 })
  store.quota("desktop", 5, 5)
  const children = ["alice", "bob"].map((name) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
    import {openDatabase,PlacementError} from "./index.ts"
    const db=openDatabase(${JSON.stringify(path)})
    console.log("ready")
    await Bun.stdin.text()
    try {db.placement.reserve(${JSON.stringify(job(name))},["a"])}
    catch(e){if(!(e instanceof PlacementError && e.code==="capacity"))throw e;process.exitCode=2}
    finally{db.close()}
  `,
      ],
      {
        cwd: import.meta.dir,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      },
    ),
  )
  try {
    await Promise.all(
      children.map(async (p) => {
        const result = await p.stdout.getReader().read()
        expect(result.done).toBe(false)
      }),
    )
    for (const p of children) p.stdin.end()
    expect((await Promise.all(children.map((p) => p.exited))).sort()).toEqual([
      0, 2,
    ])
    expect(store.active()).toHaveLength(1)
  } finally {
    for (const p of children) if (p.exitCode === null) p.kill()
    await Promise.all(children.map((p) => p.exited))
  }
})

test("retries compare only canonical persisted fields, including zero budgets", () => {
  const { store, open } = setup()
  const spec = { ...node, diskMiB: -0, volumeSlots: -0, traceId: "local" }
  store.register(spec)
  store.quota("desktop", 1, 1)
  const request = {
    ...job("alice"),
    diskMiB: -0,
    volumes: [],
    traceId: "first",
  }
  expect(store.reserve(request, ready).created).toBe(true)
  const again = open()
  again.register(spec)
  const retry = { ...request, traceId: "second" }
  expect(again.reserve(retry, []).created).toBe(false)
  expect(again.active()[0]).not.toHaveProperty("traceId")
})

test("sleep persists across reopen without releasing a reservation or accepting stale observations", () => {
  const { store, open } = setup()
  store.register(node)
  store.quota("desktop", 2, 1)
  const request = job("alice")
  const { placement } = store.reserve(request, ["a"])
  const asleep = store.desktopIntent(placement, "sleeping")
  const other = open()
  expect(other.active()).toEqual([asleep])
  expect(other.reserve(request, ["a"]).placement).toEqual(asleep)
  expect(() =>
    other.reserve({ ...request, generation: "other" }, ["a"]),
  ).toThrow()
  expect(() => other.desktopIntent(asleep, "running")).toThrow("stale")
  expect(() => other.removed("a", request.generation)).toThrow("stale")
  expect(() =>
    other.observe("a", request.generation, "running", "running", 0),
  ).toThrow("stale")
  store.observe("a", request.generation, "sleeping", "sleeping", 1)
  const resumed = other.desktopIntent(asleep, "running")
  expect(resumed).toMatchObject({
    revision: 2,
    observed: "pending",
    desired: "running",
    volumes: request.volumes,
  })
  expect(() => store.desktopIntent(placement, "sleeping")).toThrow("stale")
  expect(() =>
    store.observe("a", request.generation, "running", "running", 0),
  ).toThrow("stale")
  expect(() => store.started("a", request.generation)).toThrow("stale")
  store.stop("a", request.generation)
  expect(() => other.desktopIntent(resumed, "running")).toThrow("stale")
  expect(() => other.desktopIntent(resumed, "sleeping")).toThrow("stale")
})

test("only desktop placements participate in sleep", () => {
  const { store } = setup()
  store.register(node)
  store.quota("memory", 2, 1)
  const { placement } = store.reserve({ ...job("alice"), kind: "memory" }, [
    "a",
  ])
  expect(() => store.desktopIntent(placement, "sleeping")).toThrow("stale")
})

test("shared project identities survive restart, exclude private storage and stay pinned until removal", () => {
  const { store, open } = setup()
  for (const id of ready) store.register({ ...node, id, volumeSlots: 8 })
  store.quota("desktop", 4, 1)
  const request = {
    ...job("alice"),
    pinnedNode: "a",
    volumes: ["home", "tools"],
  }
  const mount = { projectId: "alpha", volume: "ob-proj-alpha", readOnly: false }
  const storage = {
    home: "home",
    usrLocal: "tools",
    personalMemory: null,
    memoryMode: "managed" as const,
    projects: [mount],
  }
  const invalid = [
    { ...storage, home: "other" },
    { ...storage, memoryMode: "personal" as const },
    { ...storage, projects: [] },
    { ...storage, projects: [mount, mount] },
    { ...storage, projects: [mount, { ...mount, projectId: "other" }] },
    { ...storage, projects: [{ ...mount, volume: "tools" }] },
    { ...storage, projects: [{ ...mount, volume: "ob-proj-admin" }] },
  ]
  for (const value of invalid)
    expect(() => store.reserveTeamDesktop(request, value, ready)).toThrow(
      "invalid",
    )
  expect(() =>
    store.reserveTeamDesktop({ ...request, pinnedNode: null }, storage, ready),
  ).toThrow("invalid")
  store.reserveTeamDesktop(request, storage, ready)
  const other = open()
  const next = { ...job("bob"), pinnedNode: "b", volumes: ["h", "t"] }
  const copy = { ...storage, home: "h", usrLocal: "t" }
  expect(() => other.reserve(request, ready)).toThrow("conflict")
  expect(() =>
    other.reserve({ ...next, volumes: [mount.volume] }, ready),
  ).toThrow("conflict")
  for (const change of [{ projectId: "other" }, { volume: "ob-proj-other" }]) {
    expect(() =>
      other.reserveTeamDesktop(
        { ...next, pinnedNode: "a" },
        { ...copy, projects: [{ ...mount, ...change }] },
        ready,
      ),
    ).toThrow("conflict")
  }
  store.stop("a", request.generation)
  store.stopped("a", request.generation)
  expect(() => other.reserveTeamDesktop(next, copy, ready)).toThrow("conflict")
  store.removed("a", request.generation)
  expect(() =>
    other.reserve({ ...next, volumes: [mount.volume] }, ready),
  ).toThrow("conflict")
  expect(other.reserveTeamDesktop(next, copy, ready).created).toBe(true)
})

test("unmounted project names cannot become private claims, historical retries stay idempotent", () => {
  const { store, path } = setup()
  store.register({ ...node, kinds: ["desktop", "worker"] })
  store.quota("worker", 2, 1)
  store.quota("desktop", 2, 1)
  expect(() =>
    store.reserve(
      { ...job("alice"), volumes: ["ob-team-x11-test", "tools"] },
      ready,
    ),
  ).toThrow("conflict")
  const named = { ...job("alice"), volumes: ["ob-proj-alpha", "tools"] }
  for (const kind of ["desktop", "worker"] as const)
    expect(() => store.reserve({ ...named, kind }, ready)).toThrow("conflict")
  store.reserve(job("alice"), ready)
  const old = new Database(path)
  try {
    old
      .query("UPDATE placements SET volumes = ? WHERE generation = ?")
      .run(JSON.stringify(named.volumes), named.generation)
  } finally {
    old.close()
  }
  const replay = store.reserve(named, [])
  expect(replay.created).toBe(false)
  store.desktopIntent(replay.placement, "sleeping")
  store.observe("a", named.generation, "sleeping", "sleeping", 1)
  expect(() =>
    store.reserveMove(
      {
        owner: "alice",
        generation: "replacement",
        source: named.generation,
        node: "a",
        destination: "b",
        revision: 1,
        home: "ob-proj-alpha",
        usrLocal: "tools",
        personalMemory: null,
      },
      ready,
    ),
  ).toThrow("conflict")
  expect(store.pendingMoves()).toEqual([])
})
