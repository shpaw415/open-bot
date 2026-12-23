import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { binding } from "./nodes/protocol"
import { displayVolume } from "./nodes/team-grant"
import {
  reserveTeamDesktops,
  type TeamDesktopPlan,
  teamDesktopCurrent,
} from "./team-desktop-placement"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function mount(projectId: string, readOnly = false) {
  return { projectId, volume: `ob-proj-${projectId}`, readOnly }
}
function plan(
  owner: string,
  ...projects: TeamDesktopPlan["storage"]["projects"]
): TeamDesktopPlan {
  return {
    owner,
    generation: `generation-${owner}`,
    region: "east",
    diskMiB: 500,
    storage: {
      home: `home-${owner}`,
      usrLocal: `tools-${owner}`,
      personalMemory: `memory-${owner}`,
      memoryMode: "personal",
      projects,
    },
  }
}
const alice = plan("alice", mount("alpha"))
const bob = plan("bob", mount("beta"), mount("alpha", true))
const carol = plan("carol", mount("beta"))
const dan = plan("dan", mount("gamma"))
const hosts = ["alpha", "beta", "gamma"].map((projectId) => ({
  projectId,
  volume: `ob-proj-${projectId}`,
  node: projectId === "gamma" ? "b" : "a",
}))

function setup(slots = 11) {
  const dir = mkdtempSync(join(tmpdir(), "ob-project-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  function open() {
    const db = openDatabase(join(dir, "control.sqlite"))
    cleanup.push(() => db.close())
    return db
  }
  const db = open()
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  for (const id of ["a", "b"])
    db.placement.register({
      id,
      region: "east",
      kinds: ["desktop"],
      cpuMillis: 14000,
      memoryMiB: 24576,
      diskMiB: 2000,
      volumeSlots: slots,
    })
  db.placement.quota("desktop", 4, 1)
  for (const { projectId: id } of hosts)
    db.createVikingProject({
      id,
      slug: id,
      accountId: `proj_${id}`,
      name: "private project title",
      description: "",
      visibility: "restricted",
      createdBy: null,
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
    })
  for (const { owner: id, storage } of [alice, bob, carol, dan]) {
    db.createUser({
      id,
      email: `${id}@example.com`,
      passwordHash: "unused",
      createdAt: 1,
      mustChangePassword: false,
      role: "user",
      disabled: false,
      marketplaceApiKey: null,
    })
    db.ensureDesktop({
      userId: id,
      llmToken: "secret",
      opencodePassword: "secret",
      vikingKey: "secret",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    for (const { projectId, readOnly } of storage.projects)
      db.setVikingProjectMember({
        projectId,
        userId: id,
        role: readOnly ? "viewer" : "editor",
        addedAt: 1,
        addedBy: null,
      })
  }
  const reserve = (...plans: TeamDesktopPlan[]) =>
    reserveTeamDesktops(db, plans, hosts, ["a", "b"])
  return { db, open, reserve, path: join(dir, "control.sqlite") }
}

test("overlapping projects share one slot per local volume and unrelated users can land elsewhere", () => {
  const { db, open, reserve } = setup()
  const rows = reserve(alice, bob, carol, dan).map((r) => r.placement)
  expect(rows.map((r) => r.node)).toEqual(["a", "a", "a", "b"])
  expect(rows[1].teamStorage?.projects).toEqual([
    mount("alpha", true),
    mount("beta"),
  ])
  expect(rows[1].volumes).toEqual(["home-bob", "memory-bob", "tools-bob"])
  expect(JSON.stringify(rows)).not.toContain("secret")
  expect(JSON.stringify(rows)).not.toContain("private project title")
  expect(() => binding(rows[0])).toThrow("unavailable")
  const other = open()
  expect(reserveTeamDesktops(other, [alice, bob], hosts, [])).toEqual(
    rows.slice(0, 2).map((placement) => ({ created: false, placement })),
  )
  expect(db.placement.active()).toHaveLength(4)
})

test("a bridge through an offline viewer blocks split hosts even if only one writer requests a desktop", () => {
  const { db } = setup()
  const split = hosts.map((h) =>
    h.projectId === "beta" ? { ...h, node: "b" } : h,
  )
  expect(() => reserveTeamDesktops(db, [alice], split, ["a", "b"])).toThrow(
    "conflict",
  )
  expect(() =>
    reserveTeamDesktops(db, [alice], hosts.slice(0, 1), ["a"]),
  ).toThrow("stale")
  db.setDisabled("bob", true)
  expect(
    reserveTeamDesktops(db, [alice, carol], split, ["a", "b"]).map(
      (r) => r.placement.node,
    ),
  ).toEqual(["a", "b"])
})

test("capacity, quota, stale approval and duplicate requests roll back the whole batch", () => {
  const { db, reserve } = setup(10)
  expect(() => reserve(alice, bob, carol)).toThrow("capacity")
  db.placement.quota("desktop", 1, 1)
  expect(() => reserve(alice, bob)).toThrow("quota")
  db.placement.quota("desktop", 4, 1)
  expect(() =>
    reserve(alice, plan("bob", mount("alpha"), mount("beta"))),
  ).toThrow("stale")
  expect(() => reserve(alice, alice)).toThrow("invalid")
  expect(() =>
    reserveTeamDesktops(db, [alice], [...hosts, hosts[0]], ["a"]),
  ).toThrow("invalid")
  expect(() => reserveTeamDesktops(db, [alice], hosts, ["b"])).toThrow(
    "capacity",
  )
  db.placement.drain("a", true)
  expect(() => reserve(alice)).toThrow("capacity")
  expect(db.placement.active()).toEqual([])
})

test("a retained placement blocks conflicting hosts, remapped private roles and stale permissions", () => {
  const { db, reserve } = setup()
  const [{ placement }] = reserve(alice)
  expect(() =>
    reserveTeamDesktops(
      db,
      [carol],
      hosts.map((h) => ({ ...h, node: "b" })),
      ["b"],
    ),
  ).toThrow("conflict")
  expect(() =>
    reserve({
      ...alice,
      storage: {
        ...alice.storage,
        home: alice.storage.usrLocal,
        usrLocal: alice.storage.home,
      },
    }),
  ).toThrow("conflict")
  db.updateVikingProject("alpha", { archivedAt: 2 })
  expect(() => reserve(bob)).toThrow("conflict")
  db.removeVikingProjectMember("alpha", "alice")
  expect(() => reserve(bob)).toThrow("conflict")
  expect(() => reserve(alice)).toThrow("stale")
  expect(db.placement.active()).toEqual([placement])
})

test("team pack grants, admins, company access and archived projects match the dashboard mounts", () => {
  const { db, reserve } = setup()
  db.setSetting("pack_grants:alice", JSON.stringify([["beta", "editor"]]))
  db.updateVikingProject("beta", { archivedAt: 2 })
  db.updateVikingProject("gamma", { visibility: "company" })
  db.setRole("dan", "admin")
  const reviewed = plan(
    "alice",
    mount("alpha"),
    mount("beta", true),
    mount("gamma", true),
  )
  expect(() => reserve(reviewed)).toThrow("conflict")
  const inventory = hosts.map((h) => ({ ...h, node: "a" }))
  const admin = plan("dan", mount("alpha"), mount("beta", true), mount("gamma"))
  expect(
    reserveTeamDesktops(db, [reviewed, admin], inventory, ["a"]),
  ).toHaveLength(2)
})

test("Team memory is optional, changes of deployment or stale account state require new review", () => {
  const { db, reserve } = setup()
  const managed = () =>
    db.setSetting(
      "team_config",
      JSON.stringify({
        mode: "team",
        sharedViking: { enabled: true, deployment: "managed" },
      }),
    )
  managed()
  expect(() => reserve(alice)).toThrow("stale")
  const shared: TeamDesktopPlan = {
    ...alice,
    storage: { ...alice.storage, personalMemory: null, memoryMode: "managed" },
  }
  const [{ placement }] = reserve(shared)
  expect(placement.volumes).toHaveLength(2)
  expect(placement.memoryMiB).toBe(4608)
  db.setSetting(
    "team_config",
    JSON.stringify({
      mode: "team",
      sharedViking: {
        enabled: true,
        deployment: "external",
        externalRootKey: "secret",
        externalUrl: "https://example.com",
      },
    }),
  )
  expect(() => reserve(shared)).toThrow("conflict")
  const [external] = reserve({
    ...dan,
    storage: { ...dan.storage, personalMemory: null, memoryMode: "external" },
  })
  expect(JSON.stringify(external)).not.toContain("secret")
  db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
  expect(() => reserve(alice)).toThrow("stale")
  managed()
  db.setDisabled("alice", true)
  expect(() => reserve(shared)).toThrow("stale")
})

test("renewals stop only on changes to the live member, storage, pinned project or placement", () => {
  const { db, reserve } = setup()
  const [{ placement }] = reserve(alice)
  const current = () => teamDesktopCurrent(db, placement, hosts)
  expect(current()).toBe(true)
  expect(teamDesktopCurrent(db, placement, [])).toBe(false)
  expect(
    teamDesktopCurrent(
      db,
      placement,
      hosts.map((h) => ({ ...h, node: "b" })),
    ),
  ).toBe(false)
  db.setDisabled("alice", true)
  expect(current()).toBe(false)
  db.setDisabled("alice", false)
  db.removeVikingProjectMember("alpha", "bob")
  expect(current()).toBe(true)
  db.updateVikingProject("alpha", { archivedAt: 2 })
  expect(current()).toBe(false)
  db.updateVikingProject("alpha", { archivedAt: null })
  expect(current()).toBe(true)
  db.placement.stop(placement.node, placement.generation)
  expect(current()).toBe(false)
})

test("a retained legacy private claim blocks the same display name", () => {
  const { db, reserve, path } = setup()
  const [{ placement }] = reserve(alice, bob)
  const legacy = new Database(path)
  try {
    legacy
      .query("UPDATE placements SET volumes = ? WHERE generation = ?")
      .run(JSON.stringify([displayVolume(alice.generation)]), bob.generation)
  } finally {
    legacy.close()
  }
  expect(teamDesktopCurrent(db, placement, hosts)).toBe(false)
})
