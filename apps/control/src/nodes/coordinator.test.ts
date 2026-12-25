import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { desktopCoordinator } from "./coordinator"
import { fixture } from "./fixture.test-support"
import { binding, parseCommand, type State } from "./protocol"
import type { Route } from "./routes"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})
const access = {
  owner: "alice",
  generation: "wake1",
  authorized: () => true,
  service: "chat" as const,
  signal: new AbortController().signal,
}
const healthy = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
function setup(path = ":memory:") {
  const f = fixture(path)
  let closed = false
  const close = () => {
    if (!closed) f.close()
    closed = true
  }
  cleanup.push(close)
  const commands: string[] = []
  const streams: Route[] = []
  const writes: string[] = []
  const control = {
    approved: true,
    state: "partial" as State,
    reply: healthy,
    closed: 0,
    before: async () => {},
  }
  const policy = {
    approved: () => control.approved,
    password: () => "fixture",
    lifecycle: () => async (line: string) => {
      const { action } = parseCommand(line)
      commands.push(action)
      await control.before()
      if (action === "wake") control.state = "running"
      if (action === "stop") control.state = "stopped"
      return `${line} ${control.state}\n`
    },
    routes: {
      async open(request: Route) {
        streams.push(request)
        const bytes = Buffer.from(control.reply)
        const chunks = [bytes.subarray(0, bytes.length - 1), bytes.subarray(-1)]
        return {
          async read() {
            return chunks.shift() ?? null
          },
          async write(data: Uint8Array) {
            writes.push(Buffer.from(data).toString())
          },
          close() {
            control.closed++
          },
        }
      },
      shutdown() {},
    },
  }
  const client = desktopCoordinator(f.store, policy)
  return { ...f, close, control, commands, streams, writes, client, policy }
}

test("startup, manual and scheduled work repair once and check all assigned services", async () => {
  const { client, control, streams, commands, writes } = setup()
  const pass = client.reconcile()
  expect(client.reconcile()).toBe(pass)
  const [result, , stream] = await Promise.all([
    pass,
    client.ensure(access),
    client.open(access),
  ])
  expect(result).toEqual({ ready: 1, sleeping: 0, stopped: 0, unresolved: 0 })
  expect(commands).toEqual(["inspect", "wake"])
  expect(streams.map((r) => r.service)).toEqual([
    "chat",
    "screen",
    "memory",
    "chat",
  ])
  expect(control.closed).toBe(3)
  expect(writes[0]).toContain("GET /global/health HTTP/1.1\r\n")
  expect(writes[0]).toContain("Authorization: Basic b3BlbmNvZGU6Zml4dHVyZQ==")
  expect(writes[1]).toStartWith("GET /vnc.html ")
  expect(writes[2]).toStartWith("GET /health ")
  expect(writes.slice(1).join("")).not.toContain("Authorization")
  control.approved = false
  expect(streams.at(-1)?.authorized()).toBe(false)
  stream.close()
})

test("a hold monitor cannot wake a desktop or use generic application streams", async () => {
  const { client, commands, streams } = setup()
  await expect(client.open({ ...access, service: "hold" })).rejects.toThrow()
  expect(commands).toEqual([])
  expect(streams).toEqual([])
})

test("bad readiness responses never admit a caller or cause a second launch", async () => {
  const { client, commands, control, streams } = setup()
  for (const reply of [
    "HTTP/1.1 302 Found\r\nLocation: http://elsewhere\r\n\r\n",
    "HTTP/1.1 401 Unauthorized\r\n\r\n",
    "HTTP/1.1 2000 OK\r\n\r\n",
    "HTTP/1.1 200 OK\r\n",
    "HTTP/1.1 200 OK\r\nwrong\r\n\r\n",
    `HTTP/1.1 200 OK\r\nX: ${"a".repeat(16384)}\r\n\r\n`,
  ]) {
    control.reply = reply
    await expect(client.open(access)).rejects.toThrow("unavailable")
  }
  expect(streams.length).toBe(6)
  expect(control.closed).toBe(6)
  control.reply = healthy
  await client.ensure(access)
  expect(commands.filter((action) => action === "wake")).toHaveLength(1)
})

test("refuse unauthorized, absent or stale requests before SSH and omit managed memory", async () => {
  const { client, control, store, request, streams, commands } = setup()
  for (const change of [
    { owner: "bob" },
    { generation: "other" },
    { authorized: () => false },
    { signal: AbortSignal.abort() },
  ]) {
    await expect(client.open({ ...access, ...change })).rejects.toThrow()
  }
  control.approved = false
  expect((await client.reconcile()).unresolved).toBe(1)
  control.approved = true
  store.stop("node", "wake1")
  store.removed("node", "wake1")
  const next = { ...request, generation: "wake2", volumes: ["home", "local"] }
  store.reserve(next, ["node"])
  await expect(client.open(access)).rejects.toThrow()
  await expect(
    client.open({ ...access, generation: "wake2", service: "memory" }),
  ).rejects.toThrow()
  expect(commands).toEqual([])
  await client.ensure(next)
  expect(streams.map((r) => r.service)).toEqual(["chat", "screen"])
})

test("loss of one session during a shared wake does not grant a stream or cancel recovery", async () => {
  const { client, control, streams } = setup()
  let allowed = true
  control.before = async () => {
    allowed = false
  }
  const job = client.open({ ...access, authorized: () => allowed })
  const pass = client.reconcile()
  await expect(job).rejects.toThrow()
  expect((await pass).ready).toBe(1)
  expect(streams).toHaveLength(3)
})

test("interrupted stop survives reopening SQLite and keeps the reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-recovery-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "control.sqlite")
  const { client, control, commands, policy, close } = setup(path)
  control.before = async () => {
    throw Error("private node details")
  }
  await expect(client.stop(access)).rejects.toThrow(
    "Desktop supervisor unavailable",
  )
  await client.shutdown()
  close()
  const db = openDatabase(path)
  cleanup.push(() => db.close())
  const restarted = desktopCoordinator(db.placement, policy)
  control.before = async () => {}
  expect(await restarted.reconcile()).toEqual({
    ready: 0,
    sleeping: 0,
    stopped: 1,
    unresolved: 0,
  })
  expect(commands).toEqual(["stop", "stop"])
  expect(db.placement.active()[0]).toMatchObject({
    desired: "stopped",
    observed: "stopped",
  })
  await expect(restarted.ensure(access)).rejects.toThrow()
})

test("stop during inspection prevents wake and shutdown refuses more work", async () => {
  const { client, control, store, commands } = setup()
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  control.before = async () => {
    entered.resolve()
    await resume.promise
  }
  const wake = client.ensure(access)
  await entered.promise
  const stopping = client.stop(access)
  expect(store.active()[0].desired).toBe("stopped")
  resume.resolve()
  await expect(wake).rejects.toThrow()
  await stopping
  expect(commands).toEqual(["inspect", "stop"])
  await client.shutdown()
  await expect(client.reconcile()).rejects.toThrow()
  await expect(client.open(access)).rejects.toThrow()
})

test("an offline assignment does not block a different desktop and Workers are ignored", async () => {
  const { store, request, policy, commands, placement } = setup()
  const second = {
    ...request,
    generation: "other",
    owner: "bob",
    workload: "bob",
    volumes: ["otherHome", "otherLocal"],
  }
  store.reserve(second, ["node"])
  store.reserve(
    {
      ...second,
      kind: "worker",
      generation: "worker",
      volumes: [],
      cpuMillis: 1,
      memoryMiB: 1,
    },
    ["node"],
  )
  const client = desktopCoordinator(store, {
    ...policy,
    lifecycle: (_node, digest) => {
      if (digest === binding(placement)) throw Error("offline")
      return policy.lifecycle()
    },
  })
  expect(await client.reconcile()).toEqual({
    ready: 1,
    sleeping: 0,
    stopped: 0,
    unresolved: 1,
  })
  expect(commands).toEqual(["inspect", "wake"])
  expect(store.active()).toHaveLength(3)
})

test("a concurrent manual inspection cannot starve recovery of a larger fleet", async () => {
  const { store, client, request, control, commands } = setup()
  store.quota("desktop", 10, 1)
  store.register({
    id: "fleet",
    region: "east",
    kinds: ["desktop"],
    cpuMillis: 40000,
    memoryMiB: 64000,
    diskMiB: 10000,
    volumeSlots: 30,
  })
  for (let i = 1; i < 10; i++) {
    const owner = `bob${i}`
    store.reserve(
      {
        ...request,
        owner,
        workload: owner,
        generation: owner,
        pinnedNode: "fleet",
        volumes: [`home${i}`, `local${i}`],
      },
      ["fleet"],
    )
  }
  const rows = store.active()
  const release = Promise.withResolvers<void>()
  const full = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  control.state = "running"
  control.before = async () => {
    peak = Math.max(peak, ++active)
    if (active === 4) full.resolve()
    await release.promise
    active--
  }
  const manual = client.ensure(rows[0])
  const pass = client.reconcile()
  await full.promise
  await expect(client.ensure(rows[1])).rejects.toThrow()
  release.resolve()
  await manual
  expect(await pass).toEqual({
    ready: 10,
    sleeping: 0,
    stopped: 0,
    unresolved: 0,
  })
  expect(peak).toBe(4)
  expect(commands).toEqual(Array(10).fill("inspect"))
})

test("withdrawn operator approval blocks repair after inspection", async () => {
  const { client, control, commands, streams } = setup()
  control.before = async () => {
    control.approved = false
  }
  await expect(client.open(access)).rejects.toThrow()
  expect(commands).toEqual(["inspect"])
  expect(streams).toHaveLength(0)
})

test("shutdown waits for a dispatched inspection and prevents further actions", async () => {
  const { client, control, commands } = setup()
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  control.before = async () => {
    entered.resolve()
    await resume.promise
  }
  const wake = client.ensure(access)
  await entered.promise
  let done = false
  const shutdown = client.shutdown().then(() => {
    done = true
  })
  await Bun.sleep(5)
  expect(done).toBe(false)
  resume.resolve()
  await expect(wake).rejects.toThrow()
  await shutdown
  expect(commands).toEqual(["inspect"])
})

test("sleep supersedes an in-flight wake, shares the node command and closes access immediately", async () => {
  const { client, control, commands, store, placement } = setup()
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  control.before = async () => {
    if (commands.at(-1) === "wake") {
      entered.resolve()
      await gate.promise
    }
    if (commands.at(-1) === "sleep") control.state = "stopped"
  }
  const wake = client.ensure(placement)
  await entered.promise
  const sleep = client.sleep(placement, 0)
  const duplicate = client.sleep(placement, 1)
  expect(store.active()[0].desired).toBe("sleeping")
  expect(client.history(placement, () => true)).toBeNull()
  expect(() => client.start(placement, 1)).toThrow()
  gate.resolve()
  await expect(wake).rejects.toThrow()
  await Promise.all([sleep, duplicate])
  expect(commands).toEqual(["inspect", "wake", "sleep"])
  expect(store.active()[0].observed).toBe("sleeping")
})

test("readiness cannot survive a full revision change between observations", async () => {
  const { client, store, placement } = setup()
  await client.ensure(placement)
  const source = client.history(placement, () => true)
  const asleep = store.desktopIntent(placement, "sleeping")
  store.observe("node", "wake1", "sleeping", "sleeping", 1)
  store.desktopIntent(asleep, "running")
  store.observe("node", "wake1", "running", "running", 2)
  expect(source?.current()).toBeFalse()
  expect(client.status(placement)).toEqual({ phase: "sleeping" })
  await client.ensure(placement)
  expect(client.status(placement)).toEqual({ phase: "running" })
})

function reservedMove() {
  const f = setup()
  const { store, request } = f
  store.register({
    id: "destination",
    region: "east",
    kinds: ["desktop"],
    cpuMillis: 4000,
    memoryMiB: 8192,
    diskMiB: 2000,
    volumeSlots: 3,
  })
  const { placement } = store.reserve(
    {
      ...request,
      owner: "bob",
      workload: "bob",
      pinnedNode: null,
      generation: "source",
      volumes: ["profile", "tools"],
    },
    ["node"],
  )
  store.desktopIntent(placement, "sleeping")
  store.observe("node", "source", "sleeping", "sleeping", 1)
  const { move } = store.reserveMove(
    {
      owner: "bob",
      node: "node",
      source: "source",
      revision: 1,
      generation: "replacement",
      destination: "destination",
      home: "profile",
      usrLocal: "tools",
      personalMemory: null,
    },
    ["destination"],
  )
  return { ...f, move }
}

test("a targeted retry joins one terminal stop without waking unrelated desktops or releasing the hold", async () => {
  const { store, client, move, commands, streams, placement } = reservedMove()
  await Promise.all([client.retryMoveStop(move), client.retryMoveStop(move)])
  expect(commands).toEqual(["stop"])
  expect(streams).toEqual([])
  expect(store.activeByGeneration(placement.generation)).toEqual(placement)
  expect(store.activeByGeneration(move.source)?.observed).toBe("stopped")
  expect(store.pendingMoves()).toEqual([move])
  expect(store.activeByGeneration(move.generation)).toBeUndefined()
})

test("wrong move, storage roles or missing approval fail before any lifecycle command", async () => {
  const { client, move, commands, control } = reservedMove()
  for (const change of [
    { owner: "alice" },
    { revision: 3 },
    { source: "wake1" },
    { generation: "other" },
    { node: "other" },
    { destination: "other" },
    { home: move.usrLocal, usrLocal: move.home },
    { personalMemory: "viking" },
    { state: "cancelled" as const },
  ])
    await expect(client.retryMoveStop({ ...move, ...change })).rejects.toThrow(
      "unavailable",
    )
  control.approved = false
  await expect(client.retryMoveStop(move)).rejects.toThrow("unavailable")
  expect(commands).toEqual([])
})

test("withdrawing the grant in flight discards a stop reply until an approved retry", async () => {
  const { client, move, store, commands, control } = reservedMove()
  control.before = async () => {
    control.approved = false
  }
  await expect(client.retryMoveStop(move)).rejects.toThrow("unavailable")
  expect(store.activeByGeneration(move.source)?.observed).toBe("sleeping")
  control.approved = true
  control.before = async () => {}
  await client.retryMoveStop(move)
  expect(commands).toEqual(["stop", "stop"])
})

test("cancellation during an irrevocable stop never reports the move recovered", async () => {
  const { client, move, store, commands, control } = reservedMove()
  control.before = async () => {
    store.cancelMove({ ...move, destinationUnused: true })
  }
  await expect(client.retryMoveStop(move)).rejects.toThrow("unavailable")
  await expect(client.retryMoveStop(move)).rejects.toThrow("unavailable")
  expect(store.activeByGeneration(move.source)).toMatchObject({
    desired: "stopped",
    observed: "stopped",
  })
  expect(store.pendingMoves()).toEqual([])
  expect(commands).toEqual(["stop"])
})

test("passive readiness never inspects, wakes or repairs, including on failed health", async () => {
  const { store, placement, policy, streams, commands, control } = setup()
  const reader = desktopCoordinator(store, { ...policy, probeOnly: true })
  try {
    await expect(reader.ensure(access)).rejects.toThrow()
    expect(streams).toHaveLength(0)
    const row = store.started(placement.node, placement.generation)
    await reader.ensure(access)
    expect(reader.status(access).phase).toBe("running")
    expect(streams.map((r) => r.service)).toEqual(["chat", "screen", "memory"])
    control.reply = "HTTP/1.1 503 Down\r\n\r\n"
    await expect(reader.ensure(access)).rejects.toThrow()
    expect(reader.status(access).phase).toBe("sleeping")
    expect(commands).toEqual([])
    expect(store.activeByGeneration(placement.generation)).toEqual(row)
  } finally {
    await reader.shutdown()
  }
})
