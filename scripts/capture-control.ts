// Offline only. Never archive the control directory wholesale or copy loose WAL
// files. Every database in the archive must stand on its own.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { sha256File } from "../apps/control/src/backup-crypto"
import {
  checkFleetLedgers,
  checkSqlite,
  storageId,
} from "../apps/control/src/backup-plugin-db"
import { inspectFleetBackup } from "../packages/db/src/fleet-inventory"
import { pauseWorkerSnapshot } from "../packages/db/src/workers"
import { canonical, check } from "./offline-storage"

const controlName = "open-bot.sqlite"
const plugins = "plugin-db"

function header(path: string) {
  const fd = openSync(path, "r")
  try {
    const bytes = Buffer.alloc(32)
    check(readSync(fd, bytes) === bytes.length)
    return bytes
  } finally {
    closeSync(fd)
  }
}

// SQLite can silently discard a torn final frame, then pass quick_check on
// the previous commit. Check the export before opening a SQLite connection.
// https://www.sqlite.org/fileformat2.html#the_write_ahead_log
function checkWal(path: string, size: bigint) {
  const db = header(path)
  const wal = header(`${path}-wal`)
  const page = db.readUInt16BE(16)
  const bytes = page === 1 ? 65536 : page
  check(
    db[18] === 2 && db[19] === 2 && bytes >= 512 && (bytes & (bytes - 1)) === 0,
  )
  check(
    [0x377f0682, 0x377f0683].includes(wal.readUInt32BE(0)) &&
      wal.readUInt32BE(4) === 3007000 &&
      wal.readUInt32BE(8) === bytes &&
      (size - 32n) % BigInt(24 + bytes) === 0n,
  )
}

export function controlSources(
  database: string,
  mode:
    | "standalone"
    | ((path: string, file: ReturnType<typeof canonical>) => void),
) {
  const standalone = mode === "standalone"
  const observe = standalone ? undefined : mode
  const root = dirname(database)
  check(database === join(root, controlName))
  const databases: string[] = []
  const media: string[] = []
  function entries(relative: string) {
    const path = join(root, relative)
    const dir = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!dir) return []
    check(dir.isDirectory())
    // SQLite readers can create shared memory files in these directories.
    observe?.(relative, dir)
    return readdirSync(path, { encoding: "buffer" })
      .map((name) => {
        const text = name.toString()
        check(name.equals(Buffer.from(text)))
        return text
      })
      .sort()
  }
  function regular(relative: string) {
    const path = join(root, relative)
    const file = canonical(path)
    check(file.isFile() && file.nlink === 1n)
    return file
  }
  function sqlite(relative: string) {
    const file = regular(relative)
    check(file.size >= 512n)
    observe?.(relative, file)
    databases.push(relative)
    for (const suffix of ["-shm", "-wal", "-journal"]) {
      const name = relative + suffix
      if (!lstatSync(join(root, name), { throwIfNoEntry: false })) continue
      check(!standalone && suffix !== "-journal")
      const sidecar = regular(name)
      if (suffix === "-wal" && sidecar.size > 0n) {
        checkWal(join(root, relative), sidecar.size)
        observe?.(name, sidecar)
      }
    }
  }
  function owner(dir: string, personal: boolean) {
    const names = new Set(entries(dir))
    for (const name of names) {
      const path = join(dir, name)
      if (!standalone && personal && name === ".generation") {
        regular(path)
        continue
      }
      if (name.endsWith(".sqlite")) {
        check(storageId(name.slice(0, -7), personal))
        sqlite(path)
      } else
        check(/\.sqlite-(wal|shm)$/.test(name) && names.has(name.slice(0, -4)))
    }
  }
  sqlite(controlName)
  for (const name of entries(plugins)) {
    const dir = join(plugins, name)
    if (name === "shared") {
      for (const hash of entries(dir)) {
        const path = join(dir, hash)
        if (!standalone && hash === ".generation") {
          regular(path)
          continue
        }
        check(/^[a-f0-9]{64}$/.test(hash))
        owner(path, false)
      }
    } else {
      check(/^[a-f0-9]{32}$/.test(name))
      owner(dir, true)
    }
  }
  for (const dir of ["media-vault", "workspace-media"]) {
    const files = entries(dir)
    if (files.length) media.push(dir)
    for (const name of files) {
      const path = join(dir, name)
      const file = regular(path)
      observe?.(path, file)
    }
  }
  return { root, databases, media }
}

export async function verifyMedia(snapshot: string, root: string) {
  const db = new Database(snapshot, { readonly: true })
  try {
    for (const [dir, sql] of [
      ["media-vault", "SELECT id,bytes,sha256 FROM media_items"],
      [
        "workspace-media",
        "SELECT id,bytes,NULL AS sha256 FROM workspace_media",
      ],
    ]) {
      const expected = new Set<string>()
      const path = join(root, dir)
      for (const { id, bytes, sha256 } of db
        .query<{ id: string; bytes: number; sha256: string | null }, []>(sql)
        .iterate()) {
        check(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
        const file = join(path, id)
        check(canonical(file).size === BigInt(bytes))
        if (dir === "media-vault") check((await sha256File(file)) === sha256)
        else expected.add(`${id}.thumb`)
        expected.add(id)
      }
      if (lstatSync(path, { throwIfNoEntry: false }))
        for (const name of readdirSync(path)) check(expected.has(name))
    }
  } finally {
    db.close()
  }
}

export async function snapshotControl(
  sources: ReturnType<typeof controlSources>,
  stage: string,
) {
  const dest = join(stage, "control")
  const checkpoint = createHash("sha256")
  for (const name of sources.databases) {
    const target = join(dest, name)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const db = new Database(join(sources.root, name), { readonly: true })
    try {
      db.run("VACUUM INTO ?", [target])
    } finally {
      db.close()
    }
    // Bind every committed database, including private ledgers, before the
    // copy drains nodes and rotates or removes any authority. Keep this
    // digest inside the authenticated archive, never in public diagnostics.
    checkpoint.update(JSON.stringify([name, await sha256File(target)]))
    const copy = new Database(target, { readwrite: true })
    try {
      copy.exec("PRAGMA journal_mode=DELETE")
      if (name === controlName)
        copy.exec("UPDATE placement_nodes SET draining=1")
    } finally {
      copy.close()
    }
    checkSqlite(target)
  }
  const snapshot = join(dest, controlName)
  pauseWorkerSnapshot(snapshot)
  inspectFleetBackup(snapshot, (rows) =>
    checkFleetLedgers(rows.ledgers, join(dest, plugins)),
  )
  await verifyMedia(snapshot, sources.root)
  return checkpoint.digest("hex")
}
