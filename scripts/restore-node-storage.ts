// Run on the fenced maintenance standby with separately attached private
// storage. No SSH, Docker, provider mutations, mounts or scheduler writes.
import { Database } from "bun:sqlite"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  fields,
  operatorFile,
  parseOperatorJson,
} from "../apps/control/src/nodes/operator-files"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { type Approval, checkFleetSources } from "./backup-fleet"
import { transfer } from "./copy-desktop-storage"
import { binding, destinationPin } from "./fence-controller"
import { archiveEnv, fleetFormat, sync, temporary } from "./fleet-archive"
import {
  canonical,
  check,
  identity,
  inspectVolume,
  privateDirectory,
  storageMounts,
} from "./offline-storage"
import { requireSettled } from "./reconcile-fleet"
import { requirePaused } from "./recover-fleet"
import { requireRetiredAuthority } from "./standby-authority"
import { machine } from "./standby-ssh"
import { standbySnapshot, standbyTree, storageReceipt } from "./standby-tree"

type Plan = {
  action: "stage-node" | "verify-node"
  issuedAt: number
  expiresAt: number
  handoff: unknown
  target: string
  node: string
  destination: string
  directoryId: string
}

function authorize(path: string, approval: string, localId: typeof machine) {
  const input = operatorFile(path)
  fields(input.value, [
    "action",
    "issuedAt",
    "expiresAt",
    "handoff",
    "target",
    "node",
    "destination",
    "directoryId",
  ])
  const plan = input.value as Plan
  const {
    action,
    issuedAt,
    expiresAt,
    handoff,
    target,
    node,
    destination,
    directoryId,
  } = plan
  const start = Date.now()
  const mono = performance.now()
  check(
    (action === "stage-node" || action === "verify-node") &&
      Number.isSafeInteger(issuedAt) &&
      Number.isSafeInteger(expiresAt) &&
      issuedAt <= start &&
      start - issuedAt <= 300000 &&
      start < expiresAt,
  )
  const { a, prefix } = binding(handoff, "bind")
  const pin = destinationPin(prefix, target)
  check(
    typeof node === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(node),
  )
  check(
    privateDirectory(destination) === directoryId &&
      destination !== "/" &&
      destination !== target &&
      !destination.startsWith(`${target}/`) &&
      !target.startsWith(`${destination}/`),
  )
  function independent(file: string) {
    return (
      !file.startsWith(`${target}/`) &&
      !file.startsWith(`${destination}/`) &&
      canonical(file).nlink === 1n
    )
  }
  check(independent(path) && independent(approval))
  const mounts = storageMounts([destination])
  check(!mounts.some((m) => m.path.startsWith(`${destination}/`)))
  const parent = privateDirectory(dirname(target))
  const root = privateDirectory(target)
  check(localId() === a.standby)
  let last = start
  function current(reserveMs = 0) {
    const now = Date.now()
    check(
      independent(path) &&
        independent(approval) &&
        input.current() &&
        now >= last &&
        Math.max(now, start + performance.now() - mono) + reserveMs <
          expiresAt &&
        privateDirectory(dirname(target)) === parent &&
        privateDirectory(target) === root &&
        privateDirectory(destination) === directoryId &&
        isDeepStrictEqual(mounts, storageMounts([destination])),
    )
    last = now
  }
  current()
  return { plan, pin, current }
}

function requireMaintenance(database: string, pin: string, storage: string) {
  const file = canonical(database)
  check(file.isFile() && file.nlink === 1n)
  check(
    !readdirSync(dirname(database)).some((name) =>
      name.startsWith("open-bot.sqlite-"),
    ),
  )
  const db = new Database(database, { readonly: true })
  try {
    check(db.query("PRAGMA journal_mode").values()[0]?.[0] === "delete")
    const setting = db.query<{ value: string }, [string]>(
      "SELECT value FROM app_settings WHERE key=?",
    )
    const original = setting.get(`standby-maintenance:${pin}`)?.value
    check(
      original &&
        setting.get(`standby-storage:${pin}`)?.value ===
          storageReceipt(original, storage),
    )
    check(
      !db
        .query(`SELECT 1 FROM placement_nodes WHERE draining<>1
      UNION ALL SELECT 1 FROM sessions
      UNION ALL SELECT 1 FROM thread_relay_grants WHERE revoked_at IS NULL
      UNION ALL SELECT 1 FROM cron_jobs WHERE enabled<>0 LIMIT 1`)
        .get(),
    )
    requireRetiredAuthority(db)
  } finally {
    db.close()
  }
  requirePaused(database)
  requireSettled(database)
}

function verify(source: string, dir: string) {
  const before = standbyTree(dir)
  const names = readdirSync(source).sort()
  check(names.length && isDeepStrictEqual(readdirSync(dir).sort(), names))
  const excluded = new Set<string>()
  for (const name of names) {
    const from = join(source, name)
    const to = join(dir, name)
    check(
      isDeepStrictEqual(
        inspectVolume(from, excluded),
        inspectVolume(to, excluded),
      ),
    )
  }
  transfer([`${source}/`], dir, true)
  return { digest: before, volumes: names.length }
}

export type VerifiedNode = {
  database: string
  inventory: Omit<Approval, "root">
  node: string
  output: string
  current: (reserveMs?: number) => void
  verify: () => void
}

export async function restoreNodeStorage(
  args: string[],
  localId = machine,
  inspect?: (verified: VerifiedNode) => Promise<() => void>,
) {
  check(process.platform === "linux" && args.length === 2)
  const [path, approval] = args
  const { plan, pin, current } = authorize(path, approval, localId)
  const { target, node, destination, directoryId, action } = plan
  check(!inspect || action === "verify-node")
  const root = join(target, "volumes")
  const control = join(target, "control")
  const database = join(control, "open-bot.sqlite")
  const source = join(root, node)
  const output = join(destination, node)
  privateDirectory(control)
  const marker = operatorFile(join(control, ".standby-hold"))
  fields(marker.value, ["pin", "host", "client"])
  check((marker.value as { pin: string }).pin === pin)
  const inventory = operatorFile(approval)
  const { root: _, ...approved } = inventory.value as Approval
  const lock = join(control, ".worker-instance.lock")
  const lease = lockSidecar(lock, "inspect")
  try {
    check(lease.stat.size === 0n)
    const { tree, storage } = standbySnapshot(target)
    const manifest = join(target, "manifest.json")
    const info = canonical(manifest)
    check(info.isFile() && info.nlink === 1n && info.size <= 72n * 1024n)
    const contents = parseOperatorJson(readFileSync(manifest)) as {
      format: string
      inventory: unknown
    }
    check(
      contents.format === fleetFormat &&
        isDeepStrictEqual(contents.inventory, approved),
    )
    check(approved.nodes.some((n) => n.id === node))
    requireMaintenance(database, pin, storage)
    checkFleetSources(["--check", database, approval], {
      recoveredRoot: root,
      exclude: [directoryId],
    })
    privateDirectory(source)
    check(readdirSync(source).length > 0)

    const dbFile = canonical(database)
    function held(reserveMs = 0) {
      const file = canonical(database)
      check(
        identity(file) === identity(dbFile) &&
          file.ctimeNs === dbFile.ctimeNs &&
          marker.current() &&
          inventory.current() &&
          identity(canonical(lock)) === identity(lease.stat),
      )
      current(reserveMs)
    }
    function stable() {
      check(standbyTree(target) === tree)
      held()
    }
    stable()
    if (action === "verify-node") {
      check(isDeepStrictEqual(readdirSync(destination), [node]))
      const { volumes, digest } = verify(source, output)
      function verified() {
        stable()
        check(standbyTree(output) === digest)
        check(isDeepStrictEqual(readdirSync(destination), [node]))
        held()
      }
      verified()
      if (inspect) {
        const checkInputs = await inspect({
          database,
          inventory: approved,
          node,
          output,
          current: held,
          verify: verified,
        })
        verified()
        checkInputs()
      }
      return { ok: true, status: "verified", volumes } as const
    }
    check(readdirSync(destination).length === 0)
    const staged = await temporary(destination, async (work) => {
      const dir = join(work, "node")
      mkdirSync(dir, { mode: 0o700 })
      current()
      transfer([`${source}/`], dir, false)
      const expected = privateDirectory(dir)
      check(
        Bun.spawnSync(["/usr/bin/sync", "-f", "--", dir], {
          env: archiveEnv,
          stdout: "ignore",
          stderr: "ignore",
        }).exitCode === 0,
      )
      current()
      const { volumes, digest } = verify(source, dir)
      stable()
      check(standbyTree(dir) === digest)
      current()
      check(isDeepStrictEqual(readdirSync(destination), [basename(work)]))
      const moved = Bun.spawnSync(["/usr/bin/mv", "-nT", "--", dir, output], {
        env: archiveEnv,
        stdout: "ignore",
        stderr: "ignore",
      })
      check(moved.exitCode === 0 && privateDirectory(output) === expected)
      return { volumes, digest }
    })
    sync(destination)
    check(standbyTree(output) === staged.digest)
    check(isDeepStrictEqual(readdirSync(destination), [node]))
    current()
    return { ok: true, status: "staged", volumes: staged.volumes } as const
  } finally {
    lease.release()
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await restoreNodeStorage(process.argv.slice(2))))
  } catch {
    console.log(JSON.stringify({ ok: false, status: "unavailable" }))
    process.exitCode = 2
  }
}
