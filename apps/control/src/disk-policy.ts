import { closeSync, constants, fstatSync, openSync } from "node:fs"
import type { Db } from "@open-bot/db"
import {
  checkDiskContainers,
  inspectDisk,
  requireOrdinaryVolumes,
} from "./disk-storage"
import { names } from "./env"
import { HttpError } from "./http-error"

export const DISK_CAP_KEY = "desktop_disk_max_gb"
export const MAX_DISK_CAP_GB = 1_000_000
export const DISK_POLICY_KEY = "desktop_disk_policy"
export type DiskPolicy = "monitor" | "warn" | "block"

export function validPolicy(value: unknown): value is DiskPolicy {
  return value === "monitor" || value === "warn" || value === "block"
}
export function diskPolicy(db: Db): DiskPolicy {
  const value = db.getSetting(DISK_POLICY_KEY) ?? "monitor"
  if (!validPolicy(value)) throw Error("Invalid desktop disk policy")
  return value
}
export function desktopDiskMaxGb(db: Db) {
  const value = Number(db.getSetting(DISK_CAP_KEY))
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.floor(value), MAX_DISK_CAP_GB)
}
export function effectiveDiskMaxGb(
  userGb: number | null | undefined,
  hostGb: number,
) {
  const user = userGb != null && userGb > 0 ? Math.floor(userGb) : 0
  if (user > 0) return Math.min(user, MAX_DISK_CAP_GB)
  return hostGb
}

export function diskLimit(db: Db, id: string) {
  const policy = diskPolicy(db)
  const gb = effectiveDiskMaxGb(db.desktop(id)?.diskGb, desktopDiskMaxGb(db))
  return { policy, gb, hard: policy === "block" ? gb : 0 }
}

// The control process and recycle can both create desktops. Hold a shared
// lock across launch (including heal) and an exclusive one across validation
// and commit. Use a separate inode, never lock or close SQLite's own file.
export async function withDiskLock<T>(
  db: Db,
  exclusive: boolean,
  run: () => Promise<T>,
) {
  const file = db.currentFile()
  if (!file || process.platform !== "linux") return run()
  const fd = openSync(
    `${file}.disk.lock`,
    constants.O_CREAT |
      constants.O_RDWR |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  )
  try {
    const stat = fstatSync(fd)
    const lock = Bun.spawnSync(
      ["/usr/bin/flock", "-n", exclusive ? "-x" : "-s", "0"],
      {
        stdin: fd,
        stdout: "ignore",
        stderr: "ignore",
        timeout: 2000,
      },
    )
    if (!stat.isFile() || stat.nlink !== 1 || lock.exitCode !== 0)
      throw new HttpError(
        409,
        "Desktop storage is busy. Retry after the current start or settings change.",
        "disk_busy",
      )
    db.currentFile()
    return await run()
  } finally {
    closeSync(fd)
  }
}

type Change =
  | { userId: string; diskGb: number | null }
  | { desktopDiskMaxGb?: number; desktopDiskPolicy?: DiskPolicy }

function changes(db: Db, change: Change) {
  const policy = diskPolicy(db)
  const host = desktopDiskMaxGb(db)
  const next =
    "userId" in change ? policy : (change.desktopDiskPolicy ?? policy)
  const defaultGb =
    "userId" in change ? host : (change.desktopDiskMaxGb ?? host)
  const ids = "userId" in change ? [change.userId] : db.desktopUserIds().sort()
  const affected = []
  for (const id of ids) {
    const desktop = db.desktop(id)
    if (!desktop)
      throw new HttpError(409, "Desktop record missing", "disk_missing")
    const before =
      policy === "block" ? effectiveDiskMaxGb(desktop.diskGb, host) : 0
    const override = "userId" in change ? change.diskGb : desktop.diskGb
    const after = next === "block" ? effectiveDiskMaxGb(override, defaultGb) : 0
    if (before !== after) affected.push({ id, before, after })
  }
  return { policy, host, next, defaultGb, affected }
}

function uniqueOwner(db: Db, id: string) {
  const key = names(id).key
  if (
    db
      .desktopUserIds()
      .some((other) => other !== id && names(other).key === key)
  )
    throw new HttpError(
      409,
      "Desktop volume identity is not unique",
      "disk_identity",
    )
}

export async function changeDiskSettings(
  db: Db,
  change: Change,
  retired: () => boolean | undefined,
  commit: () => void,
) {
  return withDiskLock(db, true, async () => {
    const plan = changes(db, change)
    if (plan.next === "block") {
      if (process.platform !== "linux")
        throw new HttpError(
          409,
          "Block requires a Linux controller and prepared desktop disks.",
          "disk_unsupported",
        )
      db.assertLocalBackup()
    }
    for (const { id, after } of plan.affected) {
      if (retired()) throw new HttpError(403, "admin only", "admin_only")
      await checkDiskContainers(id, after, true)
      if (after) {
        uniqueOwner(db, id)
        await inspectDisk(id, after)
      }
    }
    db.currentFile()
    db.atomic(() => {
      if (retired()) throw new HttpError(403, "admin only", "admin_only")
      if (JSON.stringify(plan) !== JSON.stringify(changes(db, change)))
        throw new HttpError(
          409,
          "Desktop limits changed. Refresh and try again.",
          "disk_conflict",
        )
      if (plan.next === "block") db.assertLocalBackup()
      commit()
    })
  })
}

export function withDesktopDisk<T>(
  db: Db,
  id: string,
  start: (gb: number) => Promise<T>,
) {
  return withDiskLock(db, false, async () => {
    if (!db.desktop(id)) throw Error("Desktop record missing")
    const { hard } = diskLimit(db, id)
    if (hard) {
      db.assertLocalBackup()
      uniqueOwner(db, id)
      await checkDiskContainers(id, hard, false)
      await inspectDisk(id, hard)
    }
    return start(hard)
  })
}

// A restored database can have different limits from a still-running daemon.
// Check before adopting any live writer, without waking sleeping accounts.
export async function verifyRunningDisks(db: Db) {
  if (diskPolicy(db) !== "block") return
  await withDiskLock(db, false, async () => {
    db.assertLocalBackup()
    for (const id of db.desktopUserIds()) {
      const { hard } = diskLimit(db, id)
      if (hard && (await checkDiskContainers(id, hard, false))) {
        uniqueOwner(db, id)
        await inspectDisk(id, hard)
      }
    }
  })
}

// Missing registrations can also mean a managed disk is offline. Refuse to
// restore into replacement volumes or erase the account in that state.
export async function requireUnmanagedStorage(db: Db, ids: string[]) {
  if (diskPolicy(db) === "block" && ids.some((id) => diskLimit(db, id).hard))
    throw new HttpError(
      409,
      "This desktop has a hard disk limit. Migrate its storage offline before deleting, resetting or restoring it.",
      "disk_managed",
    )
  await requireOrdinaryVolumes(ids)
}
