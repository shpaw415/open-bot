import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { desktopPlacement } from "./desktop-placement"

function request(userId: string, generation: string) {
  const desktop = {
    userId,
    cpuCores: null,
    memoryMb: null,
    llmToken: "never copy",
  }
  return desktopPlacement(
    desktop,
    {
      home: `home-${userId}`,
      usrLocal: `local-${userId}`,
      personalMemory: `memory-${userId}`,
      pinnedNode: null,
      region: "east",
      diskMiB: 1000,
    },
    generation,
  )
}

test("two desktops fit on separate nodes, an old generation cannot start after reassignment", () => {
  const db = openDatabase(":memory:")
  try {
    const registry = db.placement
    const ready = ["a", "b"]
    for (const id of ready)
      registry.register({
        id,
        kinds: ["desktop"],
        cpuMillis: 3500,
        memoryMiB: 6144,
        diskMiB: 1000,
        volumeSlots: 3,
        region: "east",
      })
    registry.quota("desktop", 3, 1)
    const a = registry.reserve(request("alice", "wake-a"), ready).placement
    const b = registry.reserve(request("bob", "wake-b"), ready).placement
    expect([a.node, b.node]).toEqual(ready)
    expect(a.volumes).toEqual(["home-alice", "local-alice", "memory-alice"])
    expect(a).not.toHaveProperty("llmToken")
    expect(a).toMatchObject({ cpuMillis: 3500, memoryMiB: 6144 })
    expect(() => registry.reserve(request("carol", "wake-c"), ready)).toThrow(
      "capacity",
    )
    registry.drain("a", true)
    for (const row of [a, b]) {
      registry.started(row.node, row.generation)
      registry.stop(row.node, row.generation)
      registry.removed(row.node, row.generation)
    }
    const moved = registry.reserve(
      request("alice", "wake-again"),
      ready,
    ).placement
    expect(moved.node).toBe("b")
    expect(moved.volumes).toEqual(a.volumes)
    expect(() => registry.started(a.node, a.generation)).toThrow("stale")
  } finally {
    db.close()
  }
})

test("team OpenViking is reserved separately and fractional CPUs round up", () => {
  const desktop = { userId: "bob", cpuCores: 1.2501, memoryMb: 2048 }
  const storage = {
    home: "h",
    usrLocal: "tools",
    personalMemory: null,
    region: "east",
    pinnedNode: "local",
    diskMiB: 500,
  }
  expect(desktopPlacement(desktop, storage, "wake")).toMatchObject({
    cpuMillis: 1751,
    memoryMiB: 2560,
    pinnedNode: "local",
    diskMiB: 500,
    volumes: ["h", "tools"],
  })
  expect(
    desktopPlacement({ ...desktop, cpuCores: 2.007 }, storage, "exact")
      .cpuMillis,
  ).toBe(2507)
  for (const bad of [{ cpuCores: 0 }, { memoryMb: -1 }]) {
    expect(() =>
      desktopPlacement({ ...desktop, ...bad }, storage, "wake"),
    ).toThrow("Invalid desktop limits")
  }
})
