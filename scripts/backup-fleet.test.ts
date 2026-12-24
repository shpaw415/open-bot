import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { applyPendingRestore } from "../apps/control/src/backup"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import { pluginDbDir, workerLedgerId } from "../apps/control/src/plugin-db"
import { PluginDbEngine } from "../apps/control/src/plugin-db-engine"
import { openDatabase } from "../packages/db/src"
import { inspectFleetBackup } from "../packages/db/src/fleet-inventory"
import { checkFleetSources } from "./backup-fleet"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function fixture(mode: "personal" | "managed" | "external" = "personal") {
  const dir = mkdtempSync(join(tmpdir(), "ob-backup-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const control = join(dir, "control")
  mkdirSync(control, { mode: 0o700 })
  const database = join(control, "open-bot.sqlite")
  const db = openDatabase(database)
  cleanup.push(() => db.close())
  const root = join(dir, "mounted")
  mkdirSync(root, { mode: 0o700 })
  const nodes = ["a", "b"].map((id) => {
    db.placement.register({
      id,
      region: "east",
      kinds: ["desktop", "worker"],
      cpuMillis: 8000,
      memoryMiB: 16384,
      diskMiB: 10000,
      volumeSlots: 8,
    })
    mkdirSync(join(root, id), { mode: 0o700 })
    return { id, machine: null, policy: null }
  })
  db.placement.quota("desktop", 3, 1)
  function volume(node: string, id: string) {
    const path = join(root, node, id)
    mkdirSync(path)
    writeFileSync(join(path, "marker"), "private")
    return path
  }
  const projects = [{ projectId: "proj", volume: "ob-proj-alpha", node: "a" }]
  db.createVikingProject({
    id: "proj",
    slug: "alpha",
    name: "hidden",
    description: "",
    visibility: "restricted",
    accountId: "team",
    createdBy: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  })
  volume("a", "ob-proj-alpha")
  if (mode !== "personal")
    db.setSetting(
      "team_config",
      JSON.stringify({
        mode: "team",
        sharedViking: {
          enabled: true,
          deployment: mode,
          externalRootKey: "private",
        },
      }),
    )
  if (mode === "managed") volume("b", "ob-viking-team")
  const desktops = ["alice", "bob"].map((owner, i) => {
    db.createUser({
      id: owner,
      email: `${owner}@example.com`,
      role: "user",
      passwordHash: "private",
      disabled: false,
      mustChangePassword: false,
      createdAt: 1,
      marketplaceApiKey: null,
    })
    db.ensureDesktop({
      userId: owner,
      llmToken: "private",
      opencodePassword: "private",
      vikingKey: "private",
      selectedModel: null,
      selectedProvider: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const node = mode === "personal" && i ? "b" : "a"
    const roles = {
      home: `${owner}-home`,
      usrLocal: `${owner}-tools`,
      personalMemory: mode === "personal" ? `${owner}-mem` : null,
    }
    const generation = `gen-${owner}`
    const request = desktopPlacement(
      { userId: owner, cpuCores: null, memoryMb: null },
      {
        ...roles,
        pinnedNode: mode === "personal" ? null : node,
        region: "east",
        diskMiB: 100,
      },
      generation,
    )
    for (const v of request.volumes) volume(node, v)
    const { placement } =
      mode === "personal"
        ? db.placement.reserve(request, [node])
        : db.placement.reserveTeamDesktop(
            request,
            {
              ...roles,
              memoryMode: mode,
              projects: [
                {
                  projectId: "proj",
                  volume: "ob-proj-alpha",
                  readOnly: i === 1,
                },
              ],
            },
            [node],
          )
    db.placement.desktopIntent(placement, "sleeping")
    db.placement.observe(node, generation, "sleeping", "sleeping", 1)
    return { owner, node, generation, revision: 1, ...roles }
  })
  const input = {
    root,
    nodes,
    desktops,
    projects,
    managedMemory: mode === "managed" ? "b" : null,
    externalRecovery: mode === "external" ? "a".repeat(64) : null,
  }
  const path = join(dir, "approval")
  const save = (value: unknown = input) =>
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  save()
  const args = ["--check", database, path]
  const check = () => checkFleetSources(args)
  const cli = () =>
    Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "backup-fleet.ts"),
      ...args,
    ])
  return { db, dir, database, input, root, path, check, save, cli, volume }
}

test("checks both hosts, private storage and an archived project without printing identifiers", () => {
  const { db, cli, check, input, save, database } = fixture()
  const sql = new Database(database)
  sql.run("UPDATE viking_projects SET archived_at=10")
  sql.close()
  const summary = {
    ok: true,
    nodes: 2,
    desktops: 2,
    projects: 1,
    volumes: 7,
    ledgers: 0,
    externalMemory: false,
  }
  expect(check()).toEqual(summary)
  const result = cli()
  expect(result.exitCode).toBe(0)
  expect(result.stderr.toString()).toBe("")
  expect(JSON.parse(result.stdout.toString())).toEqual(summary)
  expect(db.placement.active()).toHaveLength(2)
  for (const change of [
    { nodes: input.nodes.slice(1) },
    { projects: [] },
    { desktops: input.desktops.slice(0, 1) },
    { desktops: [input.desktops[0], input.desktops[0]] },
  ]) {
    save({ ...input, ...change })
    expect(check).toThrow()
  }
  const failure = cli()
  expect(failure.exitCode).toBe(2)
  expect(failure.stderr.toString()).toBe("")
  expect(JSON.parse(failure.stdout.toString())).toEqual({
    ok: false,
    error: "fleet inventory unavailable",
  })
})

test("requires exact private inputs and nonempty independent exports", () => {
  const { path, root, check, save, input, volume } = fixture()
  const d = input.desktops[0]
  for (const change of [
    { node: "b" },
    { revision: 2 },
    { generation: "old" },
    { home: "../private" },
    { personalMemory: null },
    { extra: "no" },
  ]) {
    save({ ...input, desktops: [{ ...d, ...change }, input.desktops[1]] })
    expect(check).toThrow()
  }
  save()
  chmodSync(path, 0o644)
  expect(check).toThrow()
  chmodSync(path, 0o600)
  const extra = volume("b", "extra")
  expect(check).toThrow()
  rmSync(extra, { recursive: true })
  if (!d.personalMemory) throw Error("Missing fixture memory")
  const memory = join(root, d.node, d.personalMemory)
  rmSync(memory, { recursive: true })
  expect(check).toThrow()
  symlinkSync(join(root, "b", "bob-mem"), memory)
  expect(check).toThrow()
  rmSync(memory)
  mkdirSync(memory)
  expect(check).toThrow()
  linkSync(join(root, "b", "bob-mem", "marker"), join(memory, "marker"))
  expect(check).toThrow()
})

test("shared memory requires an independent recovery reference or a managed volume, and Team mount roles stay pinned", () => {
  for (const mode of ["managed", "external"] as const) {
    const { check, save, input } = fixture(mode)
    expect(check()).toMatchObject({
      volumes: mode === "managed" ? 6 : 5,
      externalMemory: mode === "external",
    })
    save({ ...input, managedMemory: null, externalRecovery: null })
    expect(check).toThrow()
    const d = input.desktops[0]
    save({
      ...input,
      desktops: [
        { ...d, home: d.usrLocal, usrLocal: d.home },
        input.desktops[1],
      ],
    })
    expect(check).toThrow()
  }
})

test("refuses pending transfers, active service holds and changes committed during inspection", () => {
  const { db, check, database, input } = fixture()
  expect(() =>
    inspectFleetBackup(database, () => db.setSetting("changed", "yes")),
  ).toThrow("Fleet changed")
  db.placement.quota("worker", 1, 1)
  db.placement.reserve(
    {
      generation: "call",
      kind: "worker",
      owner: "alice",
      workload: "order",
      cpuMillis: 50,
      memoryMiB: 128,
      diskMiB: 1,
      region: "east",
      pinnedNode: null,
      volumes: [],
    },
    ["a"],
  )
  expect(check).toThrow()
  db.placement.stop("a", "call")
  db.placement.removed("a", "call")
  expect(check().ok).toBeTrue()
  const { generation, ...roles } = input.desktops[0]
  db.placement.reserveMove(
    { ...roles, source: generation, destination: "b", generation: "move" },
    ["b"],
  )
  db.placement.stopped("a", generation)
  expect(check).toThrow()
})

test("committed moves keep their storage roles and unassigned desktops still require exports", () => {
  const { db, check, input, save, root } = fixture()
  const { generation, ...roles } = input.desktops[0]
  const { move } = db.placement.reserveMove(
    { ...roles, source: generation, destination: "b", generation: "move" },
    ["b"],
  )
  db.placement.stopped("a", generation)
  const detached = [roles.home, roles.usrLocal, roles.personalMemory ?? ""]
  for (const id of detached)
    renameSync(join(root, "a", id), join(root, "b", id))
  db.placement.commitMove(
    { ...move, sourceRemoved: true, destinationVerified: true, detached },
    ["b"],
  )
  db.placement.stop("b", "move")
  db.placement.stopped("b", "move")
  const moved = db.placement.activeByGeneration("move")
  const target = {
    ...roles,
    node: "b",
    generation: "move",
    revision: moved?.revision,
  }
  save({ ...input, desktops: [target, input.desktops[1]] })
  expect(check().volumes).toBe(7)
  save({
    ...input,
    desktops: [
      { ...target, home: roles.usrLocal, usrLocal: roles.home },
      input.desktops[1],
    ],
  })
  expect(check).toThrow()
  db.placement.removed("b", "move")
  expect(check).toThrow()
  save({
    ...input,
    desktops: [
      { ...target, generation: null, revision: null },
      input.desktops[1],
    ],
  })
  expect(check().volumes).toBe(7)
  rmSync(join(root, "b", roles.home), { recursive: true })
  expect(check).toThrow()
})

test("refuses unresolved pool operations, verifies idle VM identity and excludes retired tombstones", () => {
  const { db, check, input, save, root } = fixture()
  const journal = db.scaling
  const policy = "e".repeat(64)
  const machine = crypto.randomUUID()
  const starting = journal.next(null, { phase: "starting", policy })
  expect(check).toThrow()
  const ready = journal.next(starting, {
    phase: "ready",
    machine,
    capacity: {
      region: "east",
      kinds: ["desktop"],
      cpuMillis: 4000,
      memoryMiB: 8192,
      diskMiB: 1000,
      volumeSlots: 3,
    },
  })
  const node = join(root, ready.node)
  mkdirSync(node, { mode: 0o700 })
  const approve = (id: string) =>
    save({
      ...input,
      nodes: [...input.nodes, { id: ready.node, policy, machine: id }],
    })
  approve(crypto.randomUUID())
  expect(check).toThrow()
  approve(machine)
  expect(check().nodes).toBe(3)
  const draining = journal.next(ready, { phase: "draining" })
  expect(check).toThrow()
  const deleting = journal.next(draining, { phase: "deleting" })
  journal.next(deleting, { phase: "removed" })
  save()
  rmSync(node, { recursive: true })
  expect(check().nodes).toBe(2)
})

test("control, private ledgers and approval cannot alias a mounted input", () => {
  const { dir, database, input, path, check, save } = fixture()
  const alias = join(dir, "alias")
  for (const file of [database, path]) {
    linkSync(file, alias)
    expect(check).toThrow()
    rmSync(alias)
  }
  const target = join(dir, "control", "plugin-db")
  mkdirSync(target, { mode: 0o700 })
  save({ ...input, root: target })
  expect(check).toThrow()
  const db = new Database(database)
  db.exec("DROP TABLE worker_ledgers")
  db.close()
  save()
  expect(check).toThrow()
})

test("requires every reserved Worker ledger and rejects unclaimed private ledgers", () => {
  const { dir, database, check } = fixture()
  const owner = join(
    dir,
    "control",
    "plugin-db",
    basename(pluginDbDir("alice")),
  )
  mkdirSync(owner, { recursive: true })
  const path = join(owner, `${workerLedgerId("order")}.sqlite`)
  const ledger = new Database(path)
  ledger.exec("CREATE TABLE orders(id)")
  ledger.close()
  expect(check).toThrow()
  const db = new Database(database)
  db.run(
    "INSERT INTO worker_ledgers(installation,user_id,table_name) VALUES('order','alice','orders')",
  )
  db.close()
  expect(check).toThrow()
  rmSync(path)
  PluginDbEngine.open(path, {
    tables: [
      {
        name: "orders",
        columns: [
          { name: "receipt", type: "text", primaryKey: true },
          { name: "fingerprint", type: "text", notNull: true },
          { name: "amount", type: "integer", notNull: true },
          { name: "id", type: "text", notNull: true },
        ],
      },
    ],
  }).close()
  expect(check().ledgers).toBe(1)
  rmSync(path)
  expect(check).toThrow()
})

test("neither a staged fleet nor a newly registered target can enter a single-host boot swap", () => {
  for (const incoming of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "ob-swap-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, "open-bot.sqlite")
    for (const target of [file, `${file}.restore`]) {
      const db = openDatabase(target)
      if ((target !== file) === incoming)
        db.scaling.next(null, { phase: "starting", policy: "pending" })
      db.close()
    }
    const before = readFileSync(file)
    expect(() => applyPendingRestore(dir)).toThrow("Registered fleet")
    expect(readFileSync(file)).toEqual(before)
    expect(existsSync(`${file}.restore`)).toBeTrue()
    expect(existsSync(`${file}.pre-restore`)).toBeFalse()
  }
})
