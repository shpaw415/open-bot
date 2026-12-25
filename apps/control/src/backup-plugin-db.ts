import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { PLUGIN_ID_PATTERN } from "@open-bot/plugin-kit"
import {
  decryptBuffer,
  encryptBuffer,
  gunzipBounded,
  isEncryptedBuffer,
} from "./backup-crypto"
import {
  pluginDbDir,
  pluginDbRoot,
  sharedPluginDbDir,
  workerLedgerId,
} from "./plugin-db"

export type PluginSnapshot = {
  pluginId: string
  ownerHash?: string
  file: string
  bytes: number
  sha256: string
}

// An underscore keeps Worker ledgers outside every valid desktop plugin ID.
// Only private user inventories may carry these host-derived names.
export function storageId(id: string, privateDb: boolean) {
  return (
    PLUGIN_ID_PATTERN.test(id) ||
    (privateDb && /^worker_[a-f0-9]{64}$/.test(id))
  )
}
const ownerPattern = /^[a-f0-9]{64}$/
const digest = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex")
const filename = (id: string, owner?: string) =>
  `plugin-${owner ? `${owner}-` : ""}${id}.sqlite.gz`

function entries(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isDirectory()) throw new Error("Invalid plugin database directory")
  return readdirSync(dir).sort()
}

export function snapshotPlugins(
  destination: string,
  userId?: string,
  passphrase?: string | null,
) {
  const result: PluginSnapshot[] = []
  function capture(dir: string, ownerHash?: string) {
    for (const name of entries(dir)) {
      if (!name.endsWith(".sqlite")) continue
      const pluginId = name.slice(0, -7)
      const source = join(dir, name)
      if (
        !storageId(pluginId, userId !== undefined) ||
        !lstatSync(source).isFile()
      )
        throw new Error("Invalid plugin database file")
      const file = filename(pluginId, ownerHash)
      const tmp = join(destination, `${file}.tmp`)
      const db = new Database(source, { readonly: true })
      try {
        db.run("PRAGMA busy_timeout = 5000")
        db.run("VACUUM INTO ?", [tmp])
      } finally {
        db.close()
      }
      const gz = Bun.gzipSync(readFileSync(tmp))
      rmSync(tmp, { force: true })
      const data = passphrase ? encryptBuffer(gz, passphrase) : gz
      writeFileSync(join(destination, file), data, { mode: 0o600 })
      result.push({
        pluginId,
        ownerHash,
        file,
        bytes: data.length,
        sha256: digest(data),
      })
    }
  }
  if (userId !== undefined) capture(pluginDbDir(userId))
  else {
    const shared = sharedPluginDbDir()
    for (const owner of entries(shared)) {
      if (owner === ".generation") continue
      if (!ownerPattern.test(owner))
        throw new Error("Invalid shared database owner")
      capture(join(shared, owner), owner)
    }
  }
  return result
}

export function checkFile(path: string, bytes: number) {
  const stat = lstatSync(path)
  if (!stat.isFile() || bytes <= 0 || stat.size !== bytes)
    throw new Error(`Invalid backup file: ${path}`)
}

export function checkSqlite(path: string, receiptTable?: string) {
  if (lstatSync(path).size < 512) throw new Error("Invalid SQLite snapshot")
  const db = new Database(path, { readonly: true })
  try {
    if (db.query("PRAGMA quick_check").values()[0]?.[0] !== "ok")
      throw new Error("Invalid SQLite snapshot")
    if (receiptTable !== undefined) {
      const table = db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(receiptTable)
      const columns = db
        .query<
          { name: string; type: string; required: number; pk: number },
          [string]
        >(
          'SELECT name, type, "notnull" AS required, pk FROM pragma_table_info(?)',
        )
        .all(receiptTable)
      if (
        !table ||
        columns.filter((c) => c.pk).length !== 1 ||
        !columns.some(
          (c) => c.name === "receipt" && c.type === "TEXT" && c.pk === 1,
        ) ||
        !columns.some(
          (c) =>
            c.name === "fingerprint" && c.type === "TEXT" && c.required === 1,
        )
      )
        throw changed()
    }
  } finally {
    db.close()
  }
}

// Control and private databases restore separately. A restored reservation
// permits recovery to a fresh host, even when no live file exists yet.
function reservedLedgers(control: string) {
  const db = new Database(control, { readonly: true })
  try {
    const files = new Set<string>()
    if (
      db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_ledgers'",
        )
        .get()
    ) {
      for (const { installation, user_id } of db
        .query<{ installation: string; user_id: string }, []>(
          "SELECT installation,user_id FROM worker_ledgers",
        )
        .iterate()) {
        files.add(
          join(
            basename(pluginDbDir(user_id)),
            `${workerLedgerId(installation)}.sqlite`,
          ),
        )
      }
    }
    return files
  } finally {
    db.close()
  }
}
const ledgerFiles = (dir: string) =>
  entries(dir).filter((name) => /^worker_[a-f0-9]{64}\.sqlite$/.test(name))
const changed = () => Error("Worker ledger inventory changed")

// A control-only rollback cannot orphan newer private files. Recheck at
// startup in case another ledger was opened after restore preflight.
export function checkControlLedgers(control: string, root = pluginDbRoot()) {
  checkReservedFiles(root, reservedLedgers(control))
}

function checkReservedFiles(root: string, reserved: ReadonlySet<string>) {
  for (const owner of entries(root)) {
    if (!/^[a-f0-9]{32}$/.test(owner)) continue
    for (const file of ledgerFiles(join(root, owner))) {
      if (!reserved.has(join(owner, file))) throw changed()
    }
  }
}

// Offline fleet inspection requires both directions of the inventory. A
// reservation alone cannot establish that an absent ledger was never used.
export function checkFleetLedgers(
  ledgers: readonly { installation: string; owner: string; table: string }[],
  root: string,
) {
  const reserved = new Set<string>()
  for (const { installation, owner, table } of ledgers) {
    const file = join(
      basename(pluginDbDir(owner)),
      `${workerLedgerId(installation)}.sqlite`,
    )
    if (reserved.has(file)) throw changed()
    reserved.add(file)
    const path = join(root, file)
    const stat = lstatSync(path)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      realpathSync.native(path) !== path
    )
      throw changed()
    checkSqlite(path, table)
  }
  checkReservedFiles(root, reserved)
  return reserved.size
}

// Check inside the private restore fence before touching any volumes.
export function checkLedgerInventory(
  stage: string,
  user: string,
  control: string,
) {
  const live = pluginDbDir(user)
  const incoming = new Set(ledgerFiles(stage))
  if (ledgerFiles(live).some((file) => !incoming.has(file))) throw changed()
  if (!incoming.size) return
  const reserved = reservedLedgers(control)
  for (const file of incoming)
    if (!reserved.has(join(basename(live), file))) throw changed()
}

// Missing inventory is a legacy backup. An explicit [] restores an empty set.
export function stagePlugins(
  source: string,
  snapshots: PluginSnapshot[] | undefined,
  userId?: string,
  passphrase?: string | null,
) {
  if (snapshots === undefined) return null
  if (!Array.isArray(snapshots)) throw new Error("Invalid plugin inventory")
  const live = userId === undefined ? sharedPluginDbDir() : pluginDbDir(userId)
  mkdirSync(dirname(live), { recursive: true })
  const stage = mkdtempSync(`${live}.stage-`)
  try {
    const seen = new Set<string>()
    for (const { pluginId, ownerHash, file, bytes, sha256 } of snapshots) {
      if (
        typeof pluginId !== "string" ||
        !storageId(pluginId, userId !== undefined) ||
        (userId === undefined
          ? typeof ownerHash !== "string" || !ownerPattern.test(ownerHash)
          : ownerHash !== undefined) ||
        file !== filename(pluginId, ownerHash) ||
        seen.has(file)
      )
        throw new Error("Invalid plugin snapshot manifest")
      seen.add(file)
      const path = join(source, file)
      checkFile(path, bytes)
      const data = readFileSync(path)
      if (digest(data) !== sha256)
        throw new Error("Plugin snapshot checksum mismatch")
      const payload = isEncryptedBuffer(data)
        ? decryptBuffer(data, passphrase ?? "")
        : data
      const dir = ownerHash ? join(stage, ownerHash) : stage
      mkdirSync(dir, { recursive: true })
      const target = join(dir, `${pluginId}.sqlite`)
      writeFileSync(target, gunzipBounded(payload))
      checkSqlite(target)
    }
    writeFileSync(join(stage, ".generation"), crypto.randomUUID())
    return stage
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

// Move the entire old set (including any stale WAL/SHM) out of the way.
export function installPlugins(
  stage: string,
  live: string,
  options?: { keepPreRestore?: boolean },
) {
  const old = options?.keepPreRestore
    ? `${live}.pre-restore`
    : `${live}.old-${crypto.randomUUID()}`
  const prior = existsSync(live)
  if (prior) {
    if (options?.keepPreRestore) rmSync(old, { recursive: true, force: true })
    renameSync(live, old)
  }
  try {
    renameSync(stage, live)
  } catch (error) {
    if (prior) renameSync(old, live)
    throw error
  }
  if (prior && !options?.keepPreRestore) {
    rmSync(old, { recursive: true, force: true })
  }
}
