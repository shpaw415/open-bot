import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { desktopSupervisor } from "./controller"
import { fixture } from "./fixture.test-support"
import { parseHostReply } from "./host-separation"
import { binding, command } from "./protocol"
import { type Engine, supervise } from "./supervisor"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
function setup() {
  const f = fixture()
  const dir = mkdtempSync(join(tmpdir(), "ob-supervise-"))
  cleanups.push(f.close, () => rmSync(dir, { recursive: true, force: true }))
  const grant = {
    binding: binding(f.placement),
    memory: "a".repeat(64),
    agent: "b".repeat(64),
    screen: "c".repeat(64),
  }
  const save = () =>
    writeFileSync(join(dir, "grant.json"), JSON.stringify(grant))
  save()
  writeFileSync(join(dir, "lifecycle.lock"), grant.binding)
  const up = new Set<string>()
  const changes: string[] = []
  const engine: Engine = {
    running: (id) => up.has(id),
    change(id, action) {
      if (action === "start") up.add(id)
      else up.delete(id)
      changes.push(`${action} ${id[0]}`)
    },
  }
  const execute = (line: string) => supervise(dir, line, engine)
  return { ...f, dir, execute, changes, grant, save, engine, up }
}

test("host checks require a running group under its armed revision and cannot mutate it", () => {
  const { execute, placement, engine, grant, changes, up, dir } = setup()
  const suffix = ` hosts ${"e".repeat(64)}`
  const request = command(placement, "inspect").line
  const line = request + suffix
  const identity = {
    machine: "1".repeat(32),
    boot: "11111111-1111-4111-8111-111111111111",
    daemon: "aaaabbbb-cccc-dddd-eeee-000000000000",
  }
  let reads = 0
  engine.identity = () => {
    reads++
    return identity
  }
  expect(() => execute(line)).toThrow()
  for (const id of [grant.agent, grant.memory, grant.screen]) up.add(id)
  for (const bad of [
    command(placement, "stop").line + suffix,
    command(placement, "wake").line + suffix,
    command({ ...placement, revision: 1 }, "sleep").line + suffix,
    `${request} 2${suffix}`,
    `${line}a`,
    line.slice(0, -1),
    command({ ...placement, node: "other" }, "inspect").line + suffix,
  ])
    expect(() => execute(bad)).toThrow()
  expect(reads).toBe(0)
  const result = execute(line)
  expect(parseHostReply(line, result)).toHaveLength(3)
  for (const value of Object.values(identity))
    expect(result).not.toContain(value)
  const lock = join(dir, "lifecycle.lock")
  writeFileSync(lock, `${grant.binding}..`)
  expect(() => execute(line)).toThrow()
  const updated = `${request} 2${suffix}`
  expect(parseHostReply(updated, execute(updated))).toHaveLength(3)
  writeFileSync(lock, `${grant.binding}..X`)
  expect(() => execute(updated)).toThrow()
  expect(reads).toBe(2)
  expect(changes).toEqual([])
})

test("concurrent manual, scheduled and recovery wakes share one launch, stop keeps capacity", async () => {
  const { store, placement, request, changes, execute } = setup()
  let calls = 0
  const client = desktopSupervisor(store, (node, scope) => {
    expect(node).toBe("node")
    expect(scope).toBe(binding(placement))
    return async (line) => {
      calls++
      return execute(line)
    }
  })
  await Promise.all([
    client.wake("wake1"),
    client.wake("wake1"),
    client.wake("wake1"),
  ])
  expect(calls).toBe(1)
  expect(await client.wake("wake1")).toBe("running")
  expect(changes).toEqual(["start a", "start b", "start c"])
  expect(store.active()[0].observed).toBe("running")
  expect(await client.stop("wake1")).toBe("stopped")
  expect(await client.stop("wake1")).toBe("stopped")
  expect(changes.slice(3)).toEqual(["stop c", "stop b", "stop a"])
  expect(store.active()[0]).toMatchObject({
    desired: "stopped",
    observed: "stopped",
  })
  expect(() =>
    store.reserve({ ...request, generation: "wake2" }, ["node"]),
  ).toThrow("conflict")
  expect(() => execute(command(placement, "wake").line)).toThrow()
  store.removed("node", "wake1")
  store.reserve({ ...request, generation: "wake2" }, ["node"])
  expect(() => store.stopped("node", "wake1")).toThrow("stale")
  await expect(client.wake("wake1")).rejects.toThrow()
  await expect(client.wake("wake2")).rejects.toThrow()
  expect(store.active()[0].observed).toBe("pending")
})

test("reply lost during wake can be reconciled after controller restart without launching twice", async () => {
  const { store, execute, changes } = setup()
  const lost = desktopSupervisor(store, () => async (line) => {
    execute(line)
    throw Error("lost")
  })
  await expect(lost.wake("wake1")).rejects.toThrow()
  expect(store.active()[0].observed).toBe("pending")
  const recovered = desktopSupervisor(
    store,
    () => async (line) => execute(line),
  )
  expect(await recovered.inspect("wake1")).toBe("running")
  expect(store.active()[0].observed).toBe("running")
  expect(changes).toHaveLength(3)
})

test("stop persists before an in-flight wake returns, and rejects the stale result", async () => {
  const { store, execute } = setup()
  const received = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  const client = desktopSupervisor(store, () => async (line) => {
    const result = execute(line)
    received.resolve()
    await reply.promise
    return result
  })
  const first = client.wake("wake1")
  await received.promise
  const stopped = client.stop("wake1")
  expect(store.active()[0].desired).toBe("stopped")
  await expect(client.wake("wake1")).rejects.toThrow()
  reply.resolve()
  await expect(first).rejects.toThrow()
  expect(await stopped).toBe("stopped")
})

test("partial failure, failed cleanup and a delayed wake cannot revive retired containers", async () => {
  const { engine, execute, placement, up, grant } = setup()
  const mutate = engine.change
  engine.change = (id, action) => {
    if (id === grant.agent) throw Error("unavailable")
    mutate(id, action)
  }
  expect(() => execute(command(placement, "wake").line)).toThrow()
  expect(up.size).toBe(1)
  expect(execute(command(placement, "inspect").line)).toEndWith(" partial\n")
  engine.change = () => {
    throw Error("offline")
  }
  expect(() => execute(command(placement, "stop").line)).toThrow()
  engine.change = mutate
  expect(() => execute(command(placement, "wake").line)).toThrow()
  expect(execute(command(placement, "stop").line)).toEndWith(" stopped\n")
})

test("strict requests, matching operator grant, and fresh response required", async () => {
  const { store, placement, grant, save, execute, changes } = setup()
  const line = command(placement, "wake").line
  for (const bad of [
    `${line} extra`,
    `${line}\n`,
    line.replace("wake", "run"),
    command({ ...placement, node: "other" }, "wake").line,
    command({ ...placement, volumes: ["home", "tools"] }, "wake").line,
  ])
    expect(() => execute(bad)).toThrow()
  grant.agent = grant.screen
  save()
  expect(() => execute(line)).toThrow()
  expect(changes).toEqual([])
  for (const reply of [`${line} running\n`, "running\n", ""]) {
    const client = desktopSupervisor(store, () => async () => reply)
    await expect(client.wake("wake1")).rejects.toThrow()
  }
  expect(store.active()[0].observed).toBe("pending")
})

test("observed drift and an unfenced stop cannot be confused with retirement", async () => {
  const { store, execute, grant, up } = setup()
  const client = desktopSupervisor(store, () => async (line) => execute(line))
  await client.wake("wake1")
  up.delete(grant.agent)
  expect(await client.inspect("wake1")).toBe("partial")
  expect(store.active()[0].observed).toBe("partial")
  up.clear()
  store.stop("node", "wake1")
  expect(await client.inspect("wake1")).toBe("stopped")
  expect(store.active()[0].observed).toBe("inactive")
  await client.stop("wake1")
  await client.inspect("wake1")
  expect(store.active()[0].observed).toBe("stopped")
})

test("a slow inspection cannot race a stop or swallow a subsequent inspection", async () => {
  const { store, execute } = setup()
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const calls: string[] = []
  const client = desktopSupervisor(store, () => async (line) => {
    calls.push(line.split(" ")[3])
    const result = execute(line)
    entered.resolve()
    await gate.promise
    return result
  })
  const inspect = client.inspect("wake1")
  await entered.promise
  const stop = client.stop("wake1")
  const check = client.inspect("wake1")
  await Bun.sleep(0)
  expect(calls).toEqual(["inspect"])
  gate.resolve()
  await expect(inspect).rejects.toThrow()
  await expect(stop).resolves.toBe("stopped")
  await expect(check).resolves.toBe("stopped")
  expect(calls).toEqual(["inspect", "stop", "inspect"])
})

test("a failed screen stop does not leave the agent and memory behind", async () => {
  const { store, grant, engine, execute, up } = setup()
  const client = desktopSupervisor(store, () => async (line) => execute(line))
  await client.wake("wake1")
  const mutate = engine.change
  engine.change = (id, action) => {
    if (id === grant.screen) throw Error("unavailable")
    mutate(id, action)
  }
  await expect(client.stop("wake1")).rejects.toThrow()
  expect([...up]).toEqual([grant.screen])
  expect(store.active()[0].desired).toBe("stopped")
  engine.change = mutate
  expect(await client.stop("wake1")).toBe("stopped")
})

test("inspection never creates a missing lifecycle lock", () => {
  const { dir, placement, execute, changes } = setup()
  const path = join(dir, "lifecycle.lock")
  rmSync(path)
  expect(() => execute(command(placement, "inspect").line)).toThrow()
  expect(existsSync(path)).toBe(false)
  expect(changes).toEqual([])
})

test("a lost sidecar never grants another wake", () => {
  const { dir, placement, execute } = setup()
  rmSync(join(dir, "lifecycle.lock"))
  expect(() => execute(command(placement, "wake").line)).toThrow()
  expect(execute(command(placement, "stop").line)).toEndWith(" stopped\n")
})

test("node rejects old lifecycle and service requests after sleep, resume and retirement", async () => {
  const { dir, placement, store, execute, changes } = setup()
  const { routeTarget } = await import("./serve-route")
  const { routeCommand } = await import("./route-protocol")
  const client = desktopSupervisor(store, () => async (line) => execute(line))
  await client.wake("wake1")
  const route = routeTarget(dir, routeCommand(placement, "chat").line, "chat")
  const sleeping = store.desktopIntent(placement, "sleeping")
  await client.sleep("wake1")
  expect(() => route.check()).toThrow()
  expect(() => execute(command(placement, "wake").line)).toThrow()
  expect(changes).toEqual([
    "start a",
    "start b",
    "start c",
    "stop c",
    "stop b",
    "stop a",
  ])
  await client.sleep("wake1")
  await client.inspect("wake1")
  expect(store.active()[0].observed).toBe("sleeping")
  const resumed = store.desktopIntent(sleeping, "running")
  await client.wake("wake1")
  expect(() => route.check()).toThrow()
  expect(() => execute(command(sleeping, "sleep").line)).toThrow()
  const fresh = routeTarget(dir, routeCommand(resumed, "chat").line, "chat")
  fresh.check()
  expect(changes.length).toBe(9)
  await client.stop("wake1")
  expect(() => fresh.check()).toThrow()
  expect(() => execute(command(resumed, "wake").line)).toThrow()
  expect(() =>
    execute(command({ ...resumed, revision: 3 }, "sleep").line),
  ).toThrow()
})

test("a lost resume can be superseded by sleep without permitting the delayed wake", async () => {
  const { store, placement, execute, changes } = setup()
  const client = desktopSupervisor(store, () => async (line) => execute(line))
  const asleep = store.desktopIntent(placement, "sleeping")
  await client.sleep("wake1")
  const resume = store.desktopIntent(asleep, "running")
  store.desktopIntent(resume, "sleeping")
  await client.sleep("wake1")
  expect(() => execute(command(resume, "wake").line)).toThrow()
  expect(changes).toEqual([])
})
