import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { applyPendingRestore } from "../apps/control/src/backup"
import { decryptBuffer, sha256File } from "../apps/control/src/backup-crypto"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import { pluginDbDir, workerLedgerId } from "../apps/control/src/plugin-db"
import { PluginDbEngine } from "../apps/control/src/plugin-db-engine"
import { openDatabase, siteDigest } from "../packages/db/src"
import { inspectFleetBackup } from "../packages/db/src/fleet-inventory"
import { checkFleetSources } from "./backup-fleet"
import { captureFleet } from "./capture-fleet"
import { storageMounts } from "./offline-storage"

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

function capture(mode: Parameters<typeof fixture>[0] = "personal") {
  const f = fixture(mode)
  const key = randomBytes(32).toString("hex")
  const secret = join(f.dir, "secret")
  writeFileSync(secret, `${key}\n`, { mode: 0o400 })
  const scratch = join(f.dir, "scratch")
  const output = join(f.dir, "output")
  for (const dir of [scratch, output]) mkdirSync(dir, { mode: 0o700 })
  const archive = join(output, "recovery")
  const args = [f.database, f.path, secret, scratch, archive]
  const cli = () =>
    Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "capture-fleet.ts"),
      ...args,
    ])
  function unpack() {
    const dest = join(f.dir, "recovered")
    mkdirSync(dest, { mode: 0o700 })
    const bytes = decryptBuffer(readFileSync(archive), key)
    const result = Bun.spawnSync(["/usr/bin/tar", "-xzf", "-", "-C", dest], {
      stdin: bytes,
    })
    expect(result.exitCode).toBe(0)
    return {
      dest,
      manifest: JSON.parse(readFileSync(join(dest, "manifest.json"), "utf8")),
    }
  }
  return {
    ...f,
    control: join(f.dir, "control"),
    key,
    secret,
    scratch,
    output,
    archive,
    args,
    cli,
    unpack,
  }
}

test("encrypted fleet capture preserves committed WAL receipts, both media stores, shared DB and volume links", async () => {
  const f = capture()
  const { control, database, root, archive, scratch, args, unpack } = f
  const sql = new Database(database)
  cleanup.push(() => sql.close())
  sql.run(
    "INSERT INTO worker_ledgers(installation,user_id,table_name) VALUES('order','alice','orders')",
  )
  const ledger = join(
    "plugin-db",
    basename(pluginDbDir("alice")),
    `${workerLedgerId("order")}.sqlite`,
  )
  const shared = join("plugin-db", "shared", "a".repeat(64), "books.sqlite")
  for (const file of [ledger, shared]) {
    mkdirSync(join(control, file, ".."), { recursive: true })
    const db = new Database(join(control, file))
    cleanup.push(() => db.close())
    db.exec(
      "PRAGMA journal_mode=WAL;CREATE TABLE orders(receipt TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);INSERT INTO orders VALUES('kept','record')",
    )
  }
  const id = crypto.randomUUID()
  const hash = createHash("sha256").update("data").digest("hex")
  sql.run(
    "INSERT INTO media_items(id,user_id,album_id,kind,name,title,mime,bytes,sha256,source_path,created_at) VALUES(?,'alice','album','image','a','a','image/png',4,?,'/x',1)",
    [id, hash],
  )
  sql.run(
    "INSERT INTO workspace_media(id,user_id,session_id,message_id,path,mime,bytes,created_at) VALUES(?,'alice','s','m','/x','image/png',4,1)",
    [id],
  )
  for (const dir of ["media-vault", "workspace-media"]) {
    mkdirSync(join(control, dir))
    writeFileSync(join(control, dir, id), "data")
  }
  writeFileSync(join(control, "workspace-media", `${id}.thumb`), "mini")
  for (const name of ["private-keys", ".env", "protected-v1"])
    writeFileSync(join(control, name), "independent")
  const home = join(root, "a/alice-home")
  linkSync(join(home, "marker"), join(home, "link"))
  symlinkSync("./marker", join(home, "pointer"))
  const large = randomBytes(256 * 1024)
  writeFileSync(join(home, "mémoire"), large)
  const report = await captureFleet(args)
  expect(report).toEqual({
    ...f.check(),
    bytes: statSync(archive).size,
    sha256: await sha256File(archive),
  })
  expect(statSync(archive).mode & 0o777).toBe(0o600)
  expect(readdirSync(scratch)).toEqual([])
  expect(readdirSync(f.output)).toEqual(["recovery"])
  const encrypted = readFileSync(archive)
  expect(encrypted.subarray(0, 6).toString()).toBe("OBENC1")
  expect(() => decryptBuffer(encrypted.subarray(0, -1), f.key)).toThrow()
  const { dest, manifest } = unpack()
  const { root: _, ...inventory } = f.input
  expect(manifest.inventory).toEqual(inventory)
  expect(
    readFileSync(join(dest, "volumes/a/alice-home/mémoire")).equals(large),
  ).toBeTrue()
  expect(readdirSync(dest).sort()).toEqual([
    "control",
    "manifest.json",
    "media-vault",
    "volumes",
    "workspace-media",
  ])
  expect(readdirSync(join(dest, "control")).sort()).toEqual([
    "open-bot.sqlite",
    "plugin-db",
  ])
  expect(
    readFileSync(join(dest, "workspace-media", `${id}.thumb`), "utf8"),
  ).toBe("mini")
  expect(readFileSync(join(dest, "media-vault", id), "utf8")).toBe("data")
  expect(readlinkSync(join(dest, "volumes/a/alice-home/pointer"))).toBe(
    "./marker",
  )
  expect(statSync(join(dest, "volumes/a/alice-home/link")).nlink).toBe(2)
  expect(readFileSync(join(dest, "volumes/b/bob-mem/marker"), "utf8")).toBe(
    "private",
  )
  for (const file of [ledger, shared]) {
    const copy = new Database(join(dest, "control", file), { readonly: true })
    expect(copy.query("SELECT receipt FROM orders").values()).toEqual([
      ["kept"],
    ])
    copy.close()
  }
  expect(
    inspectFleetBackup(
      join(dest, "control/open-bot.sqlite"),
      (r) => r.nodes.every((n) => n.draining) && r.ledgers.length === 1,
    ),
  ).toBeTrue()
  expect(
    inspectFleetBackup(database, (r) => r.nodes.every((n) => !n.draining)),
  ).toBeTrue()
})

test("CLI captures Team memory or an external recovery digest and refuses overwrite without disclosures", () => {
  for (const mode of ["external", "managed"] as const) {
    const f = capture(mode)
    const result = f.cli()
    expect(result.stderr.length).toBe(0)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual({
      ...f.check(),
      bytes: statSync(f.archive).size,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    const { manifest, dest } = f.unpack()
    expect(manifest.inventory.externalRecovery).toBe(f.input.externalRecovery)
    expect(existsSync(join(dest, "volumes/b/ob-viking-team/marker"))).toBe(
      mode === "managed",
    )
    expect(existsSync(join(dest, "volumes/a/ob-proj-alpha/marker"))).toBeTrue()
    const before = readFileSync(f.archive)
    const failed = f.cli()
    expect(failed.exitCode).toBe(2)
    expect(failed.stderr.length).toBe(0)
    expect(JSON.parse(failed.stdout.toString())).toEqual({
      ok: false,
      error: "fleet capture unavailable",
    })
    expect(readFileSync(f.archive)).toEqual(before)
  }
})

test("capture rejects overlapping directories, exposed or aliased keys and unsafe SQLite sidecars", async () => {
  const f = capture()
  const { database, path, secret, scratch, archive, args, output, root } = f
  for (const dir of [output, root, join(root, "a"), f.control]) {
    await expect(
      captureFleet([database, path, secret, dir, archive]),
    ).rejects.toThrow()
  }
  await expect(
    captureFleet([...args.slice(0, 4), join(root, "a", "out")]),
  ).rejects.toThrow()
  chmodSync(secret, 0o644)
  await expect(captureFleet(args)).rejects.toThrow()
  chmodSync(secret, 0o600)
  writeFileSync(secret, "short")
  await expect(captureFleet(args)).rejects.toThrow()
  writeFileSync(secret, f.key)
  const alias = join(f.dir, "alias")
  linkSync(secret, alias)
  await expect(captureFleet(args)).rejects.toThrow()
  rmSync(alias)
  symlinkSync(secret, alias)
  await expect(
    captureFleet([database, path, alias, scratch, archive]),
  ).rejects.toThrow()
  const dir = join(f.control, "plugin-db", "a".repeat(32))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "test.sqlite")
  const db = new Database(file)
  db.exec("CREATE TABLE logs(id)")
  db.close()
  symlinkSync(secret, `${file}-wal`)
  await expect(captureFleet(args)).rejects.toThrow()
  rmSync(file)
  await expect(captureFleet(args)).rejects.toThrow()
  expect(readdirSync(scratch)).toEqual([])
  expect(readdirSync(output)).toEqual([])
})

test("missing, altered, linked and unregistered media block publication", async () => {
  const f = capture()
  const id = crypto.randomUUID()
  const sql = new Database(f.database)
  sql.run(
    "INSERT INTO media_items(id,user_id,album_id,kind,name,title,mime,bytes,sha256,source_path,created_at) VALUES(?,'alice','album','image','a','a','image/png',4,?,'/x',1)",
    [id, createHash("sha256").update("data").digest("hex")],
  )
  sql.close()
  const dir = join(f.control, "media-vault")
  const file = join(dir, id)
  mkdirSync(dir)
  await expect(captureFleet(f.args)).rejects.toThrow()
  writeFileSync(file, "oops")
  await expect(captureFleet(f.args)).rejects.toThrow()
  rmSync(file)
  symlinkSync(f.secret, file)
  await expect(captureFleet(f.args)).rejects.toThrow()
  rmSync(file)
  writeFileSync(file, "data")
  writeFileSync(join(dir, "unclaimed"), "data")
  await expect(captureFleet(f.args)).rejects.toThrow()
  expect(readdirSync(f.scratch)).toEqual([])
  expect(readdirSync(f.output)).toEqual([])
})

test("rechecks approval, key, source metadata and control commits before exclusive publication", async () => {
  const f = capture()
  const { args, db, root, key, secret, scratch, output, archive } = f
  for (const change of [
    () => f.save(),
    () => {
      chmodSync(secret, 0o600)
      writeFileSync(secret, key)
    },
    () => writeFileSync(join(root, "a/alice-home/marker"), "changed"),
    () => db.setSetting("change", "during-capture"),
    () => writeFileSync(archive, "other"),
  ]) {
    const pending = captureFleet(args)
    expect(readdirSync(scratch)).toHaveLength(1)
    change()
    await expect(pending).rejects.toThrow()
    expect(readdirSync(scratch)).toEqual([])
    expect(readdirSync(output)).toEqual(existsSync(archive) ? ["recovery"] : [])
  }
  expect(readFileSync(archive, "utf8")).toBe("other")
})
test("only the snapshot loses Worker and live site authority", async () => {
  const { db, database, args, unpack } = capture()
  const live = new Database(database)
  cleanup.push(() => live.close())
  live.exec(
    "INSERT INTO worker_deployments VALUES('worker','bundle','revision','authority','endpoint')",
  )
  const site = db.sites.create("alice", "Site")
  const token = "a".repeat(64)
  db.sites.token("alice", site, token)
  const bytes = Buffer.from("page")
  const files = [
    {
      path: "index.html",
      bytes,
      digest: createHash("sha256").update(bytes).digest("hex"),
    },
  ]
  const build = db.sites.upload("alice", site, {
    name: "public",
    spaFallback: false,
    files,
    digest: siteDigest("public", false, files),
  })
  db.sites.activate("alice", site, 1, build, true)
  await captureFleet(args)
  const copy = new Database(join(unpack().dest, "control/open-bot.sqlite"), {
    readonly: true,
  })
  cleanup.push(() => copy.close())
  const authority = (sql: Database) =>
    sql
      .query(
        "SELECT authority,endpoint_digest,active,public,token_digest FROM worker_deployments CROSS JOIN hosted_sites",
      )
      .values()
  expect(authority(copy)).toEqual([[null, null, null, 0, null]])
  expect(authority(live)).toEqual([["authority", "endpoint", build, 1, token]])
})

test("an export disappearing before tar runs cannot publish a partial archive", async () => {
  const f = capture()
  const pending = captureFleet(f.args)
  renameSync(join(f.root, "b"), join(f.dir, "offline"))
  await expect(pending).rejects.toThrow()
  expect(readdirSync(f.output)).toEqual([])
  expect(readdirSync(f.scratch)).toEqual([])
})
test("a torn WAL cannot silently drop a reserved Worker receipt", async () => {
  const f = capture()
  const sql = new Database(f.database)
  sql.run(
    "INSERT INTO worker_ledgers(installation,user_id,table_name) VALUES('order','alice','orders')",
  )
  sql.close()
  const source = join(f.dir, "original")
  const ledger = new Database(source)
  cleanup.push(() => ledger.close())
  ledger.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE orders(receipt TEXT PRIMARY KEY, fingerprint TEXT NOT NULL); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO orders VALUES('receipt','hash')",
  )
  const dir = join(f.control, "plugin-db", basename(pluginDbDir("alice")))
  mkdirSync(dir, { recursive: true })
  const target = join(dir, `${workerLedgerId("order")}.sqlite`)
  copyFileSync(source, target)
  const wal = readFileSync(`${source}-wal`)
  expect(wal.length).toBeGreaterThan(32)
  for (const truncated of [wal.subarray(0, 31), wal.subarray(0, -1)]) {
    writeFileSync(`${target}-wal`, truncated)
    await expect(captureFleet(f.args)).rejects.toThrow()
    expect(existsSync(`${target}-shm`)).toBeFalse()
    expect(readdirSync(f.output)).toEqual([])
  }
  writeFileSync(`${target}-wal`, wal)
  expect((await captureFleet(f.args)).ledgers).toBe(1)
})
test("mount checks include parents, descendants and replacement IDs without tracking unrelated workloads", () => {
  const roots = ["/mnt/control", "/data/exports", "/private/backup key"]
  const table = [
    "1 0 0:1 / / rw - ext4 source rw",
    "2 1 0:2 / /mnt rw - ext4 source rw",
    "3 1 0:3 / /data/exports/a/home ro - ext4 source ro",
    "4 1 0:4 / /private/backup\\040key ro - ext4 source ro",
  ].join("\n")
  const selected = storageMounts(roots, table)
  expect(selected.map((m) => m.path)).toEqual([
    "/",
    "/mnt",
    "/data/exports/a/home",
    "/private/backup key",
  ])
  expect(
    storageMounts(
      roots,
      `${table}\n5 1 0:5 / /data/exports-other rw - ext4 source rw`,
    ),
  ).toEqual(selected)
  expect(storageMounts(roots, table.replace("3 1 0:3", "6 1 0:3"))).not.toEqual(
    selected,
  )
})
