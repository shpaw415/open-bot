import { type Db, openDatabase } from "@open-bot/db"
import { desktopPlacement } from "../desktop-placement"

export function fixture(path = ":memory:") {
  const db = openDatabase(path)
  const store = db.placement
  const { request, placement } = reserveDesktop(store)
  return { db, store, request, placement, close: () => db.close() }
}

export function reserveDesktop(store: Db["placement"]) {
  store.register({
    id: "node",
    region: "east",
    kinds: ["desktop", "worker"],
    cpuMillis: 8000,
    memoryMiB: 16384,
    diskMiB: 10000,
    volumeSlots: 10,
  })
  store.quota("desktop", 2, 1)
  store.quota("worker", 2, 1)
  const request = desktopPlacement(
    { userId: "alice", cpuCores: null, memoryMb: null },
    {
      home: "home",
      usrLocal: "local",
      personalMemory: "viking",
      pinnedNode: "node",
      region: "east",
      diskMiB: 1000,
    },
    "wake1",
  )
  const { placement } = store.reserve(request, ["node"])
  return { request, placement }
}

export function fleetFixture(path = ":memory:") {
  const first = fixture(path)
  first.store.register({
    id: "second",
    region: "east",
    kinds: ["desktop"],
    cpuMillis: 8000,
    memoryMiB: 16384,
    diskMiB: 10000,
    volumeSlots: 10,
  })
  const { placement: second } = first.store.reserve(
    {
      ...first.request,
      owner: "bob",
      workload: "bob",
      generation: "wake2",
      pinnedNode: "second",
      volumes: ["home2", "local2", "viking2"],
    },
    ["second"],
  )
  return { ...first, second }
}
