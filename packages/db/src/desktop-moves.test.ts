import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type DesktopMove,
  type DesktopMoveReceipt,
  openDatabase,
  type PlacementRequest,
} from "./index"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

const node = {
  id: "a",
  region: "east",
  kinds: ["desktop" as const, "worker" as const],
  cpuMillis: 4000,
  memoryMiB: 8192,
  diskMiB: 500,
  volumeSlots: 3,
}
const request: PlacementRequest = {
  generation: "first",
  kind: "desktop",
  workload: "alice",
  owner: "alice",
  pinnedNode: null,
  region: "east",
  cpuMillis: 4000,
  memoryMiB: 8192,
  diskMiB: 500,
  volumes: ["viking", "home", "tools"],
}
const move: DesktopMove = {
  source: "first",
  generation: "second",
  node: "a",
  destination: "b",
  owner: "alice",
  revision: 1,
  home: "home",
  usrLocal: "tools",
  personalMemory: "viking",
}
const receipt: DesktopMoveReceipt = {
  ...move,
  sourceRemoved: true,
  detached: request.volumes,
  destinationVerified: true,
}
const other: PlacementRequest = {
  ...request,
  kind: "worker",
  workload: "api",
  owner: "bob",
  generation: "other",
  volumes: ["state"],
}
const ready = ["b"]
function setup(input = request) {
  const dir = mkdtempSync(join(tmpdir(), "ob-handoff-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "db.sqlite")
  function open() {
    const db = openDatabase(path)
    cleanup.push(() => db.close())
    return db.placement
  }
  const store = open()
  store.register(node)
  store.register({ ...node, id: "b" })
  store.quota("desktop", 1, 1)
  store.quota("worker", 1, 1)
  const { placement } = store.reserve(input, ["a"])
  function sleep() {
    store.desktopIntent(placement, "sleeping")
    return store.observe("a", "first", "sleeping", "sleeping", 1)
  }
  return { path, store, open, sleep }
}

test("a cold move holds capacity on both nodes, one quota and all volume IDs across restart", () => {
  const { store, open, sleep } = setup()
  const sleeping = sleep()
  expect(store.reserveMove(move, ready)).toEqual({
    created: true,
    move: { ...move, state: "reserved" },
  })
  const fresh = open()
  expect(fresh.pendingMoves()).toEqual([{ ...move, state: "reserved" }])
  expect(fresh.reserveMove(move, []).created).toBe(false)
  expect(fresh.active()).toEqual([{ ...sleeping, desired: "stopped" }])
  expect(fresh.activeByGeneration("second")).toBeUndefined()
  expect(() => fresh.desktopIntent(sleeping, "running")).toThrow("stale")
  expect(() => fresh.removed("a", "first")).toThrow("conflict")
  for (const id of ["a", "b"])
    expect(() => fresh.reserve(other, [id])).toThrow("capacity")
  expect(() => fresh.reserve({ ...other, volumes: ["home"] }, ready)).toThrow(
    "conflict",
  )
  expect(() =>
    fresh.reserve({ ...other, generation: "second" }, ready),
  ).toThrow("conflict")
  expect(() =>
    fresh.reserveMove({ ...move, generation: "another" }, ready),
  ).toThrow("conflict")
  expect(() => fresh.commitMove(receipt, ready)).toThrow("stale")
  fresh.observe("a", "first", "stopped", "stopped", 1)
  expect(() => fresh.commitMove(receipt, ready)).toThrow("stale")
  fresh.stopped("a", "first")
  expect(store.commitMove(receipt, ready)).toEqual({
    created: true,
    move: { ...move, state: "committed" },
  })
  const reopened = open()
  expect(reopened.active()).toEqual([
    {
      ...sleeping,
      desired: "running",
      observed: "pending",
      node: "b",
      generation: "second",
      revision: 0,
    },
  ])
  expect(reopened.pendingMoves()).toEqual([])
  expect(reopened.commitMove(receipt, []).created).toBe(false)
  expect(reopened.reserveMove(move, []).move.state).toBe("committed")
  expect(() =>
    reopened.cancelMove({ ...move, destinationUnused: true }),
  ).toThrow("stale")
  expect(reopened.reserve(request, []).placement.observed).toBe("removed")
  expect(() => reopened.started("a", "first")).toThrow("stale")
  expect(() => reopened.reserve(other, ["b"])).toThrow("capacity")
  expect(reopened.reserve(other, ["a"]).created).toBe(true)
})

test("live, unconfirmed, pinned, stale and incompatible sources cannot move", () => {
  const { store } = setup()
  expect(() => store.reserveMove({ ...move, revision: 0 }, ready)).toThrow(
    "stale",
  )
  store.desktopIntent(store.active()[0], "sleeping")
  expect(() => store.reserveMove(move, ready)).toThrow("stale")
  const sleeping = store.observe("a", "first", "sleeping", "sleeping", 1)
  for (const override of [
    { source: "missing" },
    { node: "wrong" },
    { revision: 0 },
    { owner: "bob" },
    { generation: "first" },
    { home: "foreign" },
    { personalMemory: null },
    { home: "tools" },
    { destination: "a" },
  ])
    expect(() => store.reserveMove({ ...move, ...override }, ready)).toThrow()
  expect(() => store.reserveMove(move, [])).toThrow("capacity")
  for (const spec of [
    { region: "west" },
    { kinds: ["worker" as const] },
    { volumeSlots: 2 },
    { diskMiB: 499 },
    { cpuMillis: 3999 },
    { memoryMiB: 8191 },
  ]) {
    const id = `bad${Object.keys(spec)[0]}`
    store.register({ ...node, ...spec, id })
    expect(() => store.reserveMove({ ...move, destination: id }, [id])).toThrow(
      "capacity",
    )
  }
  store.drain("b", true)
  expect(() => store.reserveMove(move, ready)).toThrow("capacity")
  expect(store.active()).toEqual([sleeping])
  expect(store.pendingMoves()).toEqual([])
  const pinned = setup({ ...request, pinnedNode: "a" })
  pinned.sleep()
  expect(() => pinned.store.reserveMove(move, ready)).toThrow("stale")
})

test("commit rechecks the exact move, stop, storage attestations, quota, destination eligibility and availability", () => {
  const { store, sleep } = setup()
  sleep()
  store.reserveMove(move, ready)
  store.stopped("a", "first")
  for (const override of [
    { owner: "bob" },
    { node: "b" },
    { destination: "c" },
    { revision: 3 },
    { source: "other" },
    { home: "tools", usrLocal: "home" },
    { detached: ["home", "tools"] },
    { detached: ["home", "tools", "tools"] },
    { detached: ["home", "tools", "foreign"] },
    { sourceRemoved: false },
    { destinationVerified: false },
  ])
    expect(() =>
      store.commitMove(
        { ...receipt, ...override } as DesktopMoveReceipt,
        ready,
      ),
    ).toThrow()
  store.observe("a", "first", "stopped", "partial", 1)
  expect(() => store.commitMove(receipt, ready)).toThrow("stale")
  store.stopped("a", "first")
  store.quota("desktop", 0, 0)
  expect(() => store.commitMove(receipt, ready)).toThrow("quota")
  store.quota("desktop", 1, 1)
  expect(() => store.commitMove(receipt, [])).toThrow("capacity")
  store.drain("b", true)
  expect(() => store.commitMove(receipt, ready)).toThrow("capacity")
  expect(store.pendingMoves()).toHaveLength(1)
  expect(store.active()[0].observed).toBe("stopped")
  store.drain("b", false)
  expect(store.commitMove(receipt, ready).created).toBe(true)
})

test("cancelling releases only the target and permanently consumes its generation", () => {
  const { store, sleep, open } = setup({
    ...request,
    volumes: ["home", "tools"],
  })
  sleep()
  const plan = { ...move, personalMemory: null }
  store.reserveMove(plan, ready)
  store.stopped("a", "first")
  const cancel = { ...plan, destinationUnused: true as const }
  expect(() => store.cancelMove({ ...cancel, owner: "bob" })).toThrow(
    "conflict",
  )
  expect(() =>
    store.cancelMove({ ...cancel, destinationUnused: false as never }),
  ).toThrow("invalid")
  expect(store.cancelMove(cancel).state).toBe("cancelled")
  const next = open()
  expect(next.cancelMove(cancel).state).toBe("cancelled")
  expect(next.reserveMove(plan, ready).move.state).toBe("cancelled")
  expect(() => next.commitMove({ ...receipt, ...plan }, ready)).toThrow("stale")
  expect(() => next.reserve({ ...other, generation: "second" }, ready)).toThrow(
    "conflict",
  )
  expect(next.active()[0]).toMatchObject({
    desired: "stopped",
    observed: "stopped",
  })
  expect(() => next.reserve(other, ["a"])).toThrow("capacity")
  next.register({ ...node, id: "c" })
  expect(next.reserve(other, ready).created).toBe(true)
  const retry = { ...plan, destination: "c", generation: "third" }
  expect(next.reserveMove(retry, ["c"]).created).toBe(true)
  expect(
    next.commitMove({ ...receipt, ...retry, detached: ["tools", "home"] }, [
      "c",
    ]).created,
  ).toBe(true)
})

test("an interrupted destination insert rolls back source removal and keeps the hold", () => {
  const { store, path, sleep, open } = setup()
  sleep()
  store.reserveMove(move, ready)
  store.stopped("a", "first")
  const raw = new Database(path)
  try {
    raw.exec(
      "CREATE TRIGGER interrupt BEFORE INSERT ON placements BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    )
    expect(() => store.commitMove(receipt, ready)).toThrow("interrupted")
    raw.exec("DROP TRIGGER interrupt")
  } finally {
    raw.close()
  }
  const next = open()
  expect(next.pendingMoves()).toHaveLength(1)
  expect(next.active()[0]).toMatchObject({ node: "a", observed: "stopped" })
  expect(next.commitMove(receipt, ready).created).toBe(true)
})

test("an ordinary reservation racing a move cannot take the same last slot", async () => {
  const { path, sleep, store } = setup()
  const source = sleep()
  const children = [
    ["reserve", other],
    ["reserveMove", move],
  ].map(([method, input]) =>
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
      try{db.placement.${method}(${JSON.stringify(input)},["b"])}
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
      children.map(async (p) =>
        expect((await p.stdout.getReader().read()).done).toBe(false),
      ),
    )
    for (const p of children) p.stdin.end()
    const codes = await Promise.all(children.map((p) => p.exited))
    expect([...codes].sort()).toEqual([0, 2])
    if (codes[0] === 0) {
      expect(store.pendingMoves()).toEqual([])
      expect(store.activeByGeneration("first")).toEqual(source)
    } else {
      expect(store.active()).toHaveLength(1)
      expect(store.pendingMoves()).toEqual([{ ...move, state: "reserved" }])
    }
  } finally {
    for (const p of children) if (p.exitCode === null) p.kill()
    await Promise.all(children.map((p) => p.exited))
  }
}, 15000)

test("a later move must preserve the first verified mount roles across restarts", () => {
  const { store, open, sleep } = setup()
  sleep()
  store.reserveMove(move, ready)
  store.stopped("a", "first")
  store.commitMove(receipt, ready)
  const next = open()
  expect(next.moveByGeneration("second")).toEqual({
    ...move,
    state: "committed",
  })
  const row = next.started("b", "second")
  next.desktopIntent(row, "sleeping")
  const asleep = next.observe("b", "second", "sleeping", "sleeping", 1)
  const back = {
    ...move,
    source: "second",
    generation: "third",
    node: "b",
    destination: "a",
  }
  for (const swapped of [
    { home: "viking", personalMemory: "home" },
    { home: "tools", usrLocal: "home" },
    { personalMemory: "tools", usrLocal: "viking" },
  ])
    expect(() => next.reserveMove({ ...back, ...swapped }, ["a"])).toThrow(
      "conflict",
    )
  expect(next.active()).toEqual([asleep])
  expect(next.pendingMoves()).toEqual([])
  expect(next.moveByGeneration("third")).toBeNull()
  expect(next.reserveMove(back, ["a"]).created).toBe(true)
  next.stopped("b", "second")
  expect(next.commitMove({ ...receipt, ...back }, ["a"]).created).toBe(true)
  expect(next.active()[0]).toMatchObject({ node: "a", generation: "third" })
  expect(next.commitMove(receipt, []).created).toBe(false)
  expect(next.active()[0].generation).toBe("third")
})
