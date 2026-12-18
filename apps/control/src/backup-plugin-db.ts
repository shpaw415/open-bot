import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { PLUGIN_ID_PATTERN } from "@open-bot/plugin-kit"
import {
  decryptBuffer,
  encryptBuffer,
  gunzipBounded,
  isEncryptedBuffer,
} from "./backup-crypto"
import { pluginDbDir, sharedPluginDbDir } from "./plugin-db"

export type PluginSnapshot = {
  pluginId: string
  ownerHash?: string
  file: string
  bytes: number
  sha256: string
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
      if (!PLUGIN_ID_PATTERN.test(pluginId) || !lstatSync(source).isFile())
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

export function checkSqlite(path: string) {
  if (lstatSync(path).size < 512) throw new Error("Invalid SQLite snapshot")
  const db = new Database(path, { readonly: true })
  try {
    if (db.query("PRAGMA quick_check").values()[0]?.[0] !== "ok")
      throw new Error("Invalid SQLite snapshot")
  } finally {
    db.close()
  }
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
        !PLUGIN_ID_PATTERN.test(pluginId) ||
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
