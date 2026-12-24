import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { cleanup } from "./fleet-fixture"
import { handoffStandby } from "./handoff-standby"
import { privateDirectory } from "./offline-storage"
import { promoteStandby } from "./promote-standby"
import { restoreNodeStorage } from "./restore-node-storage"
import { standbyFixture } from "./standby-fixture"
import { standbyTree } from "./standby-tree"
import { observation } from "./standby-witness"

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

async function fixture(mode: "personal" | "managed" = "managed") {
  const f = await standbyFixture(true, "", mode)
  f.receive()
  await handoffStandby(
    f.receiveArgs,
    async (_, r) => `${observation(r, "transferred")}\n`,
    f.id,
  )
  async function promote() {
    f.receive({
      action: "promote-and-rotate",
      witness: { ...f.plan.witness, identity: join(f.host, "promote") },
    })
    await promoteStandby(
      [f.file],
      async (_, r) => `${observation(r, "maintenance")}\n`,
      f.id,
    )
  }
  const destination = join(f.dir, "disk")
  mkdirSync(destination, { mode: 0o700 })
  const path = join(f.dir, "node")
  const plan = {
    action: "stage-node",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 120000,
    target: f.target,
    handoff: f.plan.handoff,
    node: "a",
    destination,
    directoryId: privateDirectory(destination),
  }
  function run(changes: Record<string, unknown> = {}, id = f.id) {
    writeFileSync(path, JSON.stringify({ ...plan, ...changes }), {
      mode: 0o600,
    })
    return restoreNodeStorage([path, f.path], id)
  }
  return {
    ...f,
    plan,
    promote,
    destination,
    run,
    nodePath: path,
    control: join(f.target, "control"),
    output: join(destination, "a"),
  }
}

test("publishes just one node including personal memory and project data, preserving hard links and symlinks", async () => {
  const f = await fixture("personal")
  await expect(f.run()).rejects.toThrow()
  await f.promote()
  const before = standbyTree(f.target)
  expect(await f.run()).toEqual({ ok: true, status: "staged", volumes: 4 })
  expect(readdirSync(f.destination)).toEqual(["a"])
  expect(readdirSync(f.output).sort()).toEqual([
    "alice-home",
    "alice-mem",
    "alice-tools",
    "ob-proj-alpha",
  ])
  const home = join(f.output, "alice-home")
  const first = join(home, "marker")
  const second = join(home, "second")
  expect(readFileSync(first, "utf8")).toBe("private")
  expect(statSync(first).ino).toBe(statSync(second).ino)
  expect(readlinkSync(join(home, "pointer"))).toBe("../alice-tools/marker")
  const verify = () => f.run({ action: "verify-node" })
  expect(await verify()).toEqual({ ok: true, status: "verified", volumes: 4 })
  await expect(f.run()).rejects.toThrow()
  rmSync(second)
  copyFileSync(first, second)
  await expect(verify()).rejects.toThrow()
  expect(standbyTree(f.target)).toBe(before)
})

test("separates Team desktops from managed memory, rejects drift and never repairs or replaces data", async () => {
  const f = await fixture()
  await f.promote()
  expect((await f.run()).volumes).toBe(5)
  expect(readdirSync(f.output).sort()).toEqual([
    "alice-home",
    "alice-tools",
    "bob-home",
    "bob-tools",
    "ob-proj-alpha",
  ])
  const destination = join(f.dir, "memory")
  mkdirSync(destination, { mode: 0o700 })
  const options = {
    node: "b",
    destination,
    directoryId: privateDirectory(destination),
  }
  expect((await f.run(options)).volumes).toBe(1)
  expect(readdirSync(join(destination, "b"))).toEqual(["ob-viking-team"])
  const marker = join(destination, "b/ob-viking-team/marker")
  const verify = () => f.run({ ...options, action: "verify-node" })
  expect((await verify()).volumes).toBe(1)
  const mode = statSync(marker).mode
  chmodSync(marker, 0o700)
  await expect(verify()).rejects.toThrow()
  chmodSync(marker, mode)
  const other = join(destination, "unexpected")
  linkSync(marker, other)
  await expect(verify()).rejects.toThrow()
  rmSync(other)
  writeFileSync(marker, "changed")
  await expect(verify()).rejects.toThrow()
  await expect(f.run(options)).rejects.toThrow()
  expect(readFileSync(marker, "utf8")).toBe("changed")
})

test("requires a current private plan, independent inventory, local standby, pinned directory and exclusive controller", async () => {
  const f = await fixture()
  await f.promote()
  const alias = join(f.dir, "alias")
  symlinkSync(f.destination, alias)
  for (const change of [
    { action: "start" },
    { action: "verify-node" },
    { node: "../control" },
    { node: "c" },
    { issuedAt: Date.now() - 301000 },
    { expiresAt: Date.now() },
    { directoryId: "1:2" },
    { destination: alias },
    { destination: f.target, directoryId: privateDirectory(f.target) },
    { handoff: { ...f.plan.handoff, archiveSha256: "0".repeat(64) } },
  ])
    await expect(f.run(change)).rejects.toThrow()
  await expect(f.run({}, () => crypto.randomUUID())).rejects.toThrow()
  const lease = lockSidecar(join(f.control, ".worker-instance.lock"), "inspect")
  try {
    await expect(f.run()).rejects.toThrow()
  } finally {
    lease.release()
  }
  writeFileSync(f.path, JSON.stringify({ ...f.input, managedMemory: "a" }))
  await expect(f.run()).rejects.toThrow()
  writeFileSync(f.path, JSON.stringify(f.input))
  const nested = join(f.control, "private-input")
  for (const file of [f.path, f.nodePath]) {
    const runWith = (name: string) =>
      restoreNodeStorage(
        file === f.path ? [f.nodePath, name] : [name, f.path],
        f.id,
      )
    copyFileSync(file, nested)
    await expect(runWith(nested)).rejects.toThrow()
    rmSync(nested)
    const extra = join(f.dir, "additional-link")
    linkSync(file, extra)
    await expect(runWith(extra)).rejects.toThrow()
    rmSync(extra)
    const aliasDir = join(f.dir, "link-to-parent")
    symlinkSync(f.dir, aliasDir)
    await expect(
      runWith(join(aliasDir, file === f.path ? "approval" : "node")),
    ).rejects.toThrow()
    rmSync(aliasDir)
  }
  chmodSync(f.nodePath, 0o644)
  await expect(f.run()).rejects.toThrow()
  const cli = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "restore-node-storage.ts"),
    f.nodePath,
    f.path,
  ])
  expect(cli.exitCode).toBe(2)
  expect(cli.stderr.length).toBe(0)
  expect(cli.stdout.toString()).toBe('{"ok":false,"status":"unavailable"}\n')
  expect(readdirSync(f.destination)).toEqual([])
})

test("rejects changes on another node made after promotion, even with unchanged file size", async () => {
  const f = await fixture()
  await f.promote()
  writeFileSync(join(f.target, "volumes/b/ob-viking-team/marker"), "changed")
  await expect(f.run()).rejects.toThrow()
  expect(readdirSync(f.destination)).toEqual([])
})

test("refuses unexpected sidecars, resumed jobs, restored grants and invalid recovery records", async () => {
  const f = await fixture()
  await f.promote()
  const path = join(f.control, "open-bot.sqlite")
  const wal = `${path}-wal`
  writeFileSync(wal, "invalid")
  await expect(f.run()).rejects.toThrow()
  expect(readFileSync(wal, "utf8")).toBe("invalid")
  rmSync(wal)
  const update = (sql: string) => {
    const db = new Database(path)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }
  update("UPDATE cron_jobs SET enabled=1")
  await expect(f.run()).rejects.toThrow()
  update("UPDATE cron_jobs SET enabled=0")
  update(
    "INSERT INTO app_settings(key,value,updated_at) VALUES ('ai_grants:alice','{}',1)",
  )
  await expect(f.run()).rejects.toThrow()
  update("DELETE FROM app_settings WHERE key='ai_grants:alice'")
  const baseline = readFileSync(path)
  for (const change of [
    "DELETE FROM app_settings WHERE key='managed_service_generation'",
    "UPDATE app_settings SET value=lower(hex(zeroblob(32))) WHERE key GLOB 'standby-maintenance:*'",
    "DELETE FROM app_settings WHERE key GLOB 'standby-storage:*'",
  ]) {
    update(change)
    await expect(f.run()).rejects.toThrow()
    writeFileSync(path, baseline)
  }
  expect(readdirSync(f.destination)).toEqual([])
  expect((await f.run()).status).toBe("staged")
})

test("rejects changed witness details or a missing startup hold after promotion", async () => {
  const f = await fixture()
  await f.promote()
  const marker = join(f.control, ".standby-hold")
  const contents = JSON.parse(readFileSync(marker, "utf8"))
  writeFileSync(marker, JSON.stringify({ ...contents, host: "0".repeat(64) }))
  await expect(f.run()).rejects.toThrow()
  rmSync(marker)
  await expect(f.run()).rejects.toThrow()
  expect(readdirSync(f.destination)).toEqual([])
})

test("expiry after copying removes private scratch and never publishes the node", async () => {
  const f = await fixture()
  await f.promote()
  let copied = false
  const clock = spyOn(performance, "now").mockImplementation(() => {
    copied ||= readdirSync(f.destination).some(
      (name) =>
        name.startsWith(".capture-") &&
        existsSync(join(f.destination, name, "node/alice-home/marker")),
    )
    return copied ? 130000 : 0
  })
  try {
    await expect(f.run()).rejects.toThrow()
  } finally {
    clock.mockRestore()
  }
  expect(copied).toBe(true)
  expect(readdirSync(f.destination)).toEqual([])
})
