// Restore an independently authenticated capture to a new offline tree only.
// No service starts, provider operations or live controller swaps belong here.
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  createDecryptStream,
  sha256File,
  verifyEncryptedFileComplete,
} from "../apps/control/src/backup-crypto"
import { checkSqlite } from "../apps/control/src/backup-plugin-db"
import {
  fields,
  operatorFile,
  operatorInput,
  parseOperatorJson,
} from "../apps/control/src/nodes/operator-files"
import { inspectFleetBackup } from "../packages/db/src/fleet-inventory"
import { pauseWorkerSnapshot } from "../packages/db/src/workers"
import { type Approval, checkFleetSources } from "./backup-fleet"
import { controlSources, verifyMedia } from "./capture-control"
import {
  archiveEnv,
  archiveKey,
  fleetFormat,
  sync,
  tarOptions,
  temporary,
} from "./fleet-archive"
import {
  canonical,
  check,
  identity,
  privateDirectory,
  storageMounts,
} from "./offline-storage"
import { reconciliation } from "./reconcile-fleet"

type Receipt = {
  sha256: string
  bytes: number
}

function recoveryInputs(args: string[], drill: boolean) {
  check(
    process.platform === "linux" && (args.length === 5 || args.length === 6),
  )
  const [archive, secret, approval, record, target, external] = args
  const parent = drill ? target : dirname(target)
  if (!drill)
    check(
      join(parent, basename(target)) === target &&
        !lstatSync(target, { throwIfNoEntry: false }),
    )
  const paths = [archive, secret, approval, record]
  if (external !== undefined) paths.push(external)
  function boundaries() {
    const files = paths.map((path) => {
      const file = canonical(path)
      check(file.isFile() && file.nlink === 1n)
      return { id: identity(file), size: file.size, ctime: file.ctimeNs }
    })
    check(new Set(files.map((f) => f.id)).size === paths.length)
    return {
      files,
      parent: privateDirectory(parent),
      mounts: storageMounts([...paths, parent]),
    }
  }
  const before = boundaries()
  const password = archiveKey(secret)
  const input = operatorFile(approval)
  const log = operatorFile(record)
  const receipt = log.value as Receipt
  check(
    receipt &&
      Number.isSafeInteger(receipt.bytes) &&
      receipt.bytes > 0 &&
      BigInt(receipt.bytes) === before.files[0].size &&
      typeof receipt.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.sha256),
  )
  const { root, ...inventory } = input.value as Approval
  check(typeof root === "string" && root.startsWith("/"))
  if (external !== undefined) {
    const recovery = operatorInput(external)
    check(
      recovery.bytes.length &&
        createHash("sha256").update(recovery.bytes).digest("hex") ===
          inventory.externalRecovery,
    )
  } else check(inventory.externalRecovery === null)
  function recheck() {
    check(
      password.current() &&
        input.current() &&
        log.current() &&
        isDeepStrictEqual(before, boundaries()),
    )
  }
  return {
    archive,
    approval,
    key: password.key,
    target,
    parent,
    inventory,
    receipt,
    recheck,
  }
}

type Inputs = ReturnType<typeof recoveryInputs>

// GNU tar runs in an empty private tree. Never dereference guest symlinks,
// accept absolute paths or overwrite existing entries. Verify the extracted
// bytes against a second authenticated pass before touching the databases.
async function readArchive(
  { archive, key }: Inputs,
  dir: string,
  action: "extract" | "compare",
) {
  const options =
    action === "extract"
      ? [
          "--extract",
          // A guest clock can be ahead of this host. Compare mtimes on the
          // second pass rather than refusing an otherwise faithful restore.
          "--warning=no-timestamp",
          "--keep-old-files",
          "--same-owner",
          "--same-permissions",
          "--delay-directory-restore",
        ]
      : ["--compare"]
  let complete = false
  const stream = createDecryptStream(archive, key, undefined, () => {
    complete = true
  })
  const tar = Bun.spawn(
    [...tarOptions, "--restrict", "--gzip", "--file=-", ...options],
    {
      cwd: dir,
      env: archiveEnv,
      stdin: stream,
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  let warnings = false
  for await (const chunk of tar.stderr) if (chunk.length) warnings = true
  check((await tar.exited) === 0 && complete && !warnings)
}

function validateManifest(dir: string, { inventory, receipt }: Inputs) {
  const name = join(dir, "manifest.json")
  const file = canonical(name)
  check(file.isFile() && file.nlink === 1n && file.size <= 72n * 1024n)
  const manifest = parseOperatorJson(readFileSync(name)) as {
    format: string
    checkpoint?: string
    createdAt: number
    inventory: unknown
    summary: unknown
  }
  const legacy = manifest.format === "open-bot-fleet-v1"
  fields(manifest, [
    "format",
    "createdAt",
    "inventory",
    "summary",
    ...(legacy ? [] : ["checkpoint"]),
  ])
  const { bytes: _, sha256: __, ...summary } = receipt
  check(
    (legacy ||
      (manifest.format === fleetFormat &&
        typeof manifest.checkpoint === "string" &&
        /^[a-f0-9]{64}$/.test(manifest.checkpoint))) &&
      Number.isSafeInteger(manifest.createdAt) &&
      manifest.createdAt > 0 &&
      isDeepStrictEqual(manifest.inventory, inventory) &&
      // Early Stage 6b runbooks kept only the trusted size and digest.
      (!Object.keys(summary).length ||
        isDeepStrictEqual(manifest.summary, summary)),
  )
  return manifest
}

// The legacy pause helper tolerates databases from before these services.
// Fleet snapshots require the current tables and no retained delivery grants.
export function requirePaused(database: string) {
  const sql = new Database(database, { readonly: true })
  try {
    const live = sql
      .query(`SELECT 1 FROM worker_deployments WHERE authority IS NOT NULL OR endpoint_digest IS NOT NULL
      UNION ALL SELECT 1 FROM worker_grants
      UNION ALL SELECT 1 FROM worker_rooms_v1 WHERE period IS NOT NULL OR revision IS NOT NULL OR alarms<>0
      UNION ALL SELECT 1 FROM worker_room_alarms_v1 WHERE status<>'paused'
      UNION ALL SELECT 1 FROM hosted_sites WHERE active IS NOT NULL OR public<>0 OR token_digest IS NOT NULL
      UNION ALL SELECT 1 FROM site_domains
      UNION ALL SELECT 1 FROM site_viewers
      UNION ALL SELECT 1 FROM thread_deletions LIMIT 1`)
      .get()
    check(!live)
  } finally {
    sql.close()
  }
}

async function restoreTree(dir: string, inputs: Inputs) {
  const root = join(dir, "volumes")
  const control = join(dir, "control")
  const database = join(control, "open-bot.sqlite")
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(root, { mode: 0o700 })
  await readArchive(inputs, dir, "extract")
  inputs.recheck()
  const { summary, checkpoint, createdAt } = validateManifest(dir, inputs)
  privateDirectory(root)
  privateDirectory(control)
  const media = ["media-vault", "workspace-media"]
  for (const name of readdirSync(dir))
    check(["manifest.json", "volumes", "control", ...media].includes(name))
  for (const name of readdirSync(control))
    check(["open-bot.sqlite", "plugin-db"].includes(name))
  await readArchive(inputs, dir, "compare")
  for (const name of media) {
    const path = join(dir, name)
    if (!lstatSync(path, { throwIfNoEntry: false })) continue
    check(canonical(path).isDirectory())
    renameSync(path, join(control, name))
  }
  const sources = controlSources(database, "standalone")
  for (const file of sources.databases) checkSqlite(join(control, file))
  await verifyMedia(database, control)
  check(
    inspectFleetBackup(database, (rows) =>
      rows.nodes.every((node) => node.draining),
    ),
  )
  // Rotate authority again on every restore, including repeated rehearsals.
  pauseWorkerSnapshot(database)
  requirePaused(database)
  const plugins = join(control, "plugin-db")
  if (lstatSync(plugins, { throwIfNoEntry: false })) {
    for (const owner of readdirSync(plugins)) {
      writeFileSync(join(plugins, owner, ".generation"), randomUUID(), {
        mode: 0o600,
        flag: "wx",
      })
    }
  }
  const recovered = checkFleetSources(["--check", database, inputs.approval], {
    recoveredRoot: root,
  })
  check(isDeepStrictEqual(recovered, summary))
  return { recovered, checkpoint, createdAt }
}

// A drill uses a private scratch parent instead of a publish destination.
// Run the probe before the last source checks and discard the entire tree.
type Standby = {
  archiveSha256: string
} & (
  | {
      mode: "drill"
      run(work: string, dir: string, createdAt: number): Promise<void>
    }
  | {
      mode: "handoff"
      prepare(dir: string): () => void
      transfer(scanMs: number): Promise<() => void>
    }
)

export async function recoverFleet(args: string[], standby?: Standby) {
  const reconcile = args[0] === "--reconcile"
  const inputs = recoveryInputs(
    reconcile ? args.slice(3) : args,
    standby?.mode === "drill",
  )
  if (standby)
    check(reconcile && standby.archiveSha256 === inputs.receipt.sha256)
  const { archive, key, receipt, parent, target, recheck } = inputs
  const latest = reconcile
    ? reconciliation(
        args[1],
        args[2],
        inputs.approval,
        parent,
        inputs.inventory,
      )
    : null
  check((await sha256File(archive)) === receipt.sha256)
  await verifyEncryptedFileComplete(archive, key)
  recheck()
  return temporary(parent, async (work) => {
    const dir = join(work, "restore")
    const { recovered, checkpoint, createdAt } = await restoreTree(dir, inputs)
    if (latest) {
      check(checkpoint)
      await latest.compare(work, dir, checkpoint)
    }
    const held = standby?.mode === "handoff" ? standby.prepare(dir) : undefined
    const expected = privateDirectory(dir)
    check(
      Bun.spawnSync(["/usr/bin/sync", "-f", dir], {
        env: archiveEnv,
        stdout: "ignore",
        stderr: "ignore",
      }).exitCode === 0,
    )
    if (standby?.mode === "drill") await standby.run(work, dir, createdAt)
    const scanStart = performance.now()
    latest?.current()
    recheck()
    if (standby?.mode === "drill")
      return { ...recovered, status: "rehearsed", reconciled: true }
    if (standby?.mode === "handoff") {
      // Avoid spending the one-way transfer on a known conflict. Validate
      // everything again after SSH and before the no-replace rename.
      check(!lstatSync(target, { throwIfNoEntry: false }))
      held?.()
      const current = await standby.transfer(performance.now() - scanStart)
      latest?.current()
      recheck()
      check(privateDirectory(dir) === expected)
      held?.()
      current()
    }
    // GNU mv -n can return success for an existing destination. Check the
    // directory identity too, and never merge into a competing restore.
    const move = Bun.spawnSync(["/usr/bin/mv", "-nT", "--", dir, target], {
      env: archiveEnv,
      stdout: "ignore",
      stderr: "ignore",
    })
    check(move.exitCode === 0 && privateDirectory(target) === expected)
    sync(parent)
    return {
      ...recovered,
      bytes: receipt.bytes,
      sha256: receipt.sha256,
      status: standby?.mode === "handoff" ? "held" : "offline",
      ...(latest ? { reconciled: true } : {}),
    }
  })
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await recoverFleet(process.argv.slice(2))))
  } catch {
    console.log(
      JSON.stringify({ ok: false, error: "fleet recovery unavailable" }),
    )
    process.exitCode = 2
  }
}
