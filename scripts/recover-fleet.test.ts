import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { basename, join } from "node:path"
import { encryptBuffer } from "../apps/control/src/backup-crypto"
import { pluginDbDir, workerLedgerId } from "../apps/control/src/plugin-db"
import { captureFleet } from "./capture-fleet"
import { capture, cleanup } from "./fleet-fixture"
import { recoverFleet } from "./recover-fleet"

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

async function recovery(mode: Parameters<typeof capture>[0] = "personal") {
  const f = capture(mode)
  const external = join(f.dir, "remote")
  if (mode === "external") {
    const proof = "independent record"
    writeFileSync(external, proof, { mode: 0o600 })
    f.input.externalRecovery = createHash("sha256").update(proof).digest("hex")
    f.save()
  }
  const home = join(f.root, "a/alice-home")
  const data = randomBytes(256 * 1024)
  writeFileSync(join(home, "data"), data)
  const mtime = Math.ceil(Date.now() / 1000) + 86400
  utimesSync(join(home, "data"), mtime, mtime)
  linkSync(join(home, "data"), join(home, "other"))
  symlinkSync("./data", join(home, "link"))
  const owner = join("plugin-db", basename(pluginDbDir("alice")))
  const ledger = join(owner, `${workerLedgerId("orders")}.sqlite`)
  mkdirSync(join(f.control, owner), { recursive: true })
  const db = new Database(join(f.control, ledger))
  db.exec(
    "CREATE TABLE orders(receipt TEXT PRIMARY KEY,fingerprint TEXT NOT NULL); INSERT INTO orders VALUES('paid','record')",
  )
  db.close()
  const sql = new Database(f.database)
  sql.run(
    "INSERT INTO worker_ledgers(installation,user_id,table_name) VALUES('orders','alice','orders')",
  )
  const id = crypto.randomUUID()
  sql.run(
    "INSERT INTO workspace_media(id,user_id,session_id,message_id,path,mime,bytes,created_at) VALUES(?,'alice','s','m','/x','image/png',4,1)",
    [id],
  )
  sql.close()
  mkdirSync(join(f.control, "workspace-media"))
  writeFileSync(join(f.control, "workspace-media", id), "data")
  const receipt = await captureFleet(f.args)
  const record = join(f.dir, "record")
  writeFileSync(record, JSON.stringify(receipt), { mode: 0o600 })
  const parent = join(f.dir, "isolated")
  mkdirSync(parent, { mode: 0o700 })
  const target = join(parent, "new")
  const args = [f.archive, f.secret, f.path, record, target]
  if (mode === "external") args.push(external)
  return {
    ...f,
    mtime,
    data,
    owner,
    ledger,
    id,
    receipt,
    record,
    parent,
    target,
    args,
    external,
  }
}

test("clean offline tree restores receipts, media, project and desktop links from the encrypted copy alone", async () => {
  const f = await recovery()
  renameSync(f.root, join(f.dir, "detached"))
  renameSync(f.control, join(f.dir, "old-control"))
  expect(await recoverFleet(f.args)).toEqual({
    ...f.receipt,
    status: "offline",
  })
  const home = join(f.target, "volumes/a/alice-home")
  expect(statSync(join(home, "data")).nlink).toBe(2)
  expect(statSync(join(home, "data")).mtimeMs).toBe(f.mtime * 1000)
  expect(readFileSync(join(home, "other")).equals(f.data)).toBeTrue()
  expect(readlinkSync(join(home, "link"))).toBe("./data")
  for (const name of ["a/ob-proj-alpha", "b/bob-mem"])
    expect(
      readFileSync(join(f.target, "volumes", name, "marker"), "utf8"),
    ).toBe("private")
  const control = join(f.target, "control")
  expect(readFileSync(join(control, "workspace-media", f.id), "utf8")).toBe(
    "data",
  )
  const ledger = new Database(join(control, f.ledger), { readonly: true })
  expect(ledger.query("SELECT * FROM orders").values()).toEqual([
    ["paid", "record"],
  ])
  ledger.close()
  const db = new Database(join(control, "open-bot.sqlite"), { readonly: true })
  expect(db.query("SELECT draining FROM placement_nodes").values()).toEqual([
    [1],
    [1],
  ])
  db.close()
  expect(readdirSync(f.parent)).toEqual(["new"])
  await expect(recoverFleet(f.args)).rejects.toThrow()
})
test("external memory requires the matching private recovery record, each restore rotates plugin generations", async () => {
  const f = await recovery("external")
  const proof = readFileSync(f.external)
  await expect(recoverFleet(f.args.slice(0, -1))).rejects.toThrow()
  writeFileSync(f.external, "different")
  await expect(recoverFleet(f.args)).rejects.toThrow()
  writeFileSync(f.external, proof)
  expect(readdirSync(f.parent)).toEqual([])
  await recoverFleet(f.args)
  const { bytes, sha256 } = f.receipt
  writeFileSync(f.record, JSON.stringify({ bytes, sha256 }))
  const second = join(f.parent, "repeat")
  expect(
    await recoverFleet([...f.args.slice(0, 4), second, f.external]),
  ).toEqual({ ...f.receipt, status: "offline" })
  const generation = (dir: string) =>
    readFileSync(join(dir, "control", f.owner, ".generation"), "utf8")
  expect(generation(f.target)).not.toEqual(generation(second))
})

test("rejects inconsistent, stale, exposed and replaced inputs without publishing or leaking details", async () => {
  const f = await recovery()
  const bytes = readFileSync(f.archive)
  const report = (changes: object) =>
    writeFileSync(f.record, JSON.stringify({ ...f.receipt, ...changes }))
  for (const change of [
    { bytes: 1 },
    { sha256: "a".repeat(64) },
    { ledgers: 0 },
    { extra: true },
  ]) {
    report(change)
    await expect(recoverFleet(f.args)).rejects.toThrow()
  }
  report({})
  chmodSync(f.secret, 0o600)
  writeFileSync(f.secret, "a".repeat(64))
  await expect(recoverFleet(f.args)).rejects.toThrow()
  writeFileSync(f.secret, f.key)
  const altered = Buffer.from(bytes)
  altered[altered.length - 1] ^= 1
  writeFileSync(f.archive, altered)
  report({ sha256: createHash("sha256").update(altered).digest("hex") })
  await expect(recoverFleet(f.args)).rejects.toThrow()
  writeFileSync(f.archive, bytes)
  report({})
  chmodSync(f.record, 0o644)
  await expect(recoverFleet(f.args)).rejects.toThrow()
  chmodSync(f.record, 0o600)
  const run = recoverFleet(f.args)
  report({})
  await expect(run).rejects.toThrow()
  f.input.desktops[0].node = "b"
  f.save()
  const cli = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "recover-fleet.ts"),
    ...f.args,
  ])
  expect(cli.exitCode).toBe(2)
  expect(cli.stderr.length).toBe(0)
  expect(JSON.parse(cli.stdout.toString())).toEqual({
    ok: false,
    error: "fleet recovery unavailable",
  })
  expect(readdirSync(f.parent)).toEqual([])
})

test("rejects aliases and leaves competing destinations untouched", async () => {
  const f = await recovery()
  const alias = join(f.dir, "alias")
  symlinkSync(f.archive, alias)
  await expect(recoverFleet([alias, ...f.args.slice(1)])).rejects.toThrow()
  const dest = join(f.dir, "linked")
  symlinkSync(f.parent, dest)
  await expect(
    recoverFleet([...f.args.slice(0, 4), join(dest, "new")]),
  ).rejects.toThrow()
  const pending = recoverFleet(f.args)
  mkdirSync(f.target, { mode: 0o700 })
  await expect(pending).rejects.toThrow()
  expect(readdirSync(f.target)).toEqual([])
  expect(readdirSync(f.parent)).toEqual(["new"])
  linkSync(f.archive, join(f.dir, "extra"))
  await expect(
    recoverFleet([...f.args.slice(0, 4), join(f.parent, "test")]),
  ).rejects.toThrow()
})

test("revalidates missing volume, ledger, media, standalone databases and draining state inside authenticated input", async () => {
  const f = await recovery()
  const { dest } = f.unpack()
  const db = join(dest, "control/open-bot.sqlite")
  async function repack() {
    const tar = Bun.spawnSync([
      "/usr/bin/tar",
      "--format=pax",
      "-czf",
      "-",
      "-C",
      dest,
      "manifest.json",
      "control",
      "workspace-media",
      "volumes/a",
      "volumes/b",
    ])
    expect(tar.exitCode).toBe(0)
    const cipher = encryptBuffer(tar.stdout, f.key)
    writeFileSync(f.archive, cipher)
    writeFileSync(
      f.record,
      JSON.stringify({
        ...f.receipt,
        bytes: cipher.length,
        sha256: createHash("sha256").update(cipher).digest("hex"),
      }),
    )
    return recoverFleet(f.args)
  }
  for (const path of [
    join(dest, "volumes/a/alice-home"),
    join(dest, "control", f.ledger),
    join(dest, "workspace-media", f.id),
  ]) {
    const outside = join(f.dir, "removed")
    renameSync(path, outside)
    await expect(repack()).rejects.toThrow()
    renameSync(outside, path)
  }
  const thumb = join(dest, "workspace-media", `${f.id}.thumb`)
  symlinkSync(f.id, thumb)
  await expect(repack()).rejects.toThrow()
  renameSync(thumb, join(f.dir, "link"))
  writeFileSync(`${db}-wal`, "")
  await expect(repack()).rejects.toThrow()
  renameSync(`${db}-wal`, join(f.dir, "removed"))
  const sql = new Database(db)
  sql.run("UPDATE placement_nodes SET draining=0")
  await expect(repack()).rejects.toThrow()
  expect(readdirSync(f.parent)).toEqual([])
  sql.exec(
    "UPDATE placement_nodes SET draining=1; INSERT INTO worker_deployments VALUES('worker','bundle','revision','authority','endpoint')",
  )
  sql.close()
  expect((await repack()).status).toBe("offline")
  const restored = new Database(join(f.target, "control/open-bot.sqlite"), {
    readonly: true,
  })
  expect(
    restored
      .query("SELECT authority,endpoint_digest FROM worker_deployments")
      .values(),
  ).toEqual([[null, null]])
  restored.close()
})

test.skipIf(process.env.TEST_FLEET_RECOVERY !== "1")(
  "restores on a clean disconnected Linux container with only the bundle and recovery set",
  async () => {
    const image = process.env.TEST_FLEET_RECOVERY_IMAGE ?? ""
    expect(image).toMatch(/^sha256:[a-f0-9]{64}$/)
    const f = await recovery("managed")
    const inputs = join(f.dir, "inputs")
    mkdirSync(inputs, { mode: 0o700 })
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "recover-fleet.ts")],
      outdir: inputs,
      target: "bun",
    })
    expect(build.success).toBeTrue()
    for (const file of f.args.slice(0, 4))
      copyFileSync(file, join(inputs, basename(file)))
    const result = Bun.spawnSync([
      "docker",
      "run",
      "--pull=never",
      "--rm",
      "--network=none",
      "--read-only",
      "--user",
      `${String(process.getuid?.())}:${String(process.getgid?.())}`,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--mount",
      `type=bind,src=${inputs},dst=/inputs,readonly`,
      "--mount",
      `type=bind,src=${f.parent},dst=/out`,
      "--entrypoint",
      "/usr/local/bin/bun",
      image,
      "--no-env-file",
      "/inputs/recover-fleet.js",
      "/inputs/recovery",
      "/inputs/secret",
      "/inputs/approval",
      "/inputs/record",
      "/out/new",
    ])
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual({
      ...f.receipt,
      status: "offline",
    })
    expect(
      readFileSync(join(f.target, "volumes/b/ob-viking-team/marker"), "utf8"),
    ).toBe("private")
    const db = new Database(join(f.target, "control", f.ledger), {
      readonly: true,
    })
    expect(db.query("SELECT receipt FROM orders").values()).toEqual([["paid"]])
    db.close()
  },
)
