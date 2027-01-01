import { pauseRestoredProfiles } from "./chrome-binding"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import {
  createBackup,
  loadBackupConfig,
  restoreControlDbSnapshot,
  restoreSharedProjectVolume,
  restoreUserVolumes,
  stageMediaRestoreArchives,
  withRestoreSource,
} from "./backup"
import {
  desktopPhase,
  desktopSharedProjectMounts,
  desktopVikingEndpoint,
  destroyAllSharedProjectVolumes,
  destroyDesktop,
  destroySharedViking,
  startDesktop,
  stopDesktop,
  stopSharedViking,
  withDesktopDestroyed,
  withDesktopStopped,
} from "./docker"
import { requireUnmanagedStorage } from "./disk-policy"
import { dataDir } from "./env"
import type { EventHub } from "./events"
import { resolveDesktopProviders } from "./key-vault"
import { deleteUserVault, VAULT_DIR } from "./media-vault"
import { serializePlugins } from "./pack-plugin-state"
import { randomToken } from "./passwords"
import {
  deleteAllPluginDatabases,
  deleteUserPluginDatabases,
} from "./plugin-db"
import { protectedVault } from "./protected-vault"
import {
  cancelPendingSwitchesForUser,
  resetProviderAccountRuntimeForTests,
} from "./provider-accounts/service"
import { destroyUserSandboxes } from "./sandbox"
import { passwordRequests } from "./password-manager/requests"
import { secretRequests } from "./secret-requests"
import { resolveUserSharedProjectMounts } from "./shared-projects"
import { broadcastDraftsReset } from "./thread-drafts"
import { invalidateVikingIndexCache } from "./viking-rebuild"
import { resolveDesktopSharedVikingMode } from "./viking-shared"
import { reconcileVikingUserKey } from "./viking-user"
import { deleteUserMedia } from "./workspace-snapshots"

export type ControlOp = {
  id: string
  kind: "reset" | "restore" | "factory-reset"
  userId: string | null
  state: "running" | "done" | "failed"
  error: string | null
  detail: string | null
}

const ops = new Map<string, ControlOp>()
let controlDbRestoreInFlight = false
const sharedProjectLocks = new Map<string, Promise<unknown>>()

async function withSharedProjectLock<T>(
  slug: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = sharedProjectLocks.get(slug) ?? Promise.resolve()
  const job = prev.catch(() => {}).then(fn)
  sharedProjectLocks.set(slug, job)
  try {
    return await job
  } finally {
    if (sharedProjectLocks.get(slug) === job) sharedProjectLocks.delete(slug)
  }
}

export function opState(id: string): ControlOp | null {
  return ops.get(id) ?? null
}

async function runOp(
  hub: EventHub,
  op: ControlOp,
  runner: () => Promise<string>,
  notifyUserIds: string[] = [],
) {
  try {
    op.detail = await runner()
    op.state = "done"
  } catch (error) {
    op.state = "failed"
    op.error = error instanceof Error ? error.message : "operation failed"
  }
  const recipients = new Set<string>(notifyUserIds)
  if (op.userId) recipients.add(op.userId)
  for (const recipient of recipients) {
    hub.emit(recipient, { type: "reset.result", properties: { ...op } })
  }
  setTimeout(() => ops.delete(op.id), 60 * 60 * 1000).unref?.()
}

function newOp(kind: ControlOp["kind"], userId: string | null): ControlOp {
  const op: ControlOp = {
    id: randomToken().slice(0, 16),
    kind,
    userId,
    state: "running",
    error: null,
    detail: null,
  }
  ops.set(op.id, op)
  return op
}

/** Destroy one user's desktop and recreate its control-plane state fresh. */
export async function resetDesktop(
  db: Db,
  userId: string,
  options: { backup: boolean },
  hub?: EventHub,
): Promise<string> {
  db.assertLocalBackup()
  await requireUnmanagedStorage(db, [userId])
  if (options.backup) {
    await createBackup({
      db,
      trigger: "pre-reset",
      userIds: [userId],
      includeControlDb: false,
    })
  }
  const wasRunning = (await desktopPhase(userId)) === "running"
  db.assertLocalBackup()
  cancelPendingSwitchesForUser(userId)
  await destroyUserSandboxes(db, userId)
  await withDesktopDestroyed(userId, async (destroy) => {
    db.assertLocalBackup()
    await destroy()
    db.assertLocalBackup()
    invalidateVikingIndexCache(userId)
    deleteUserMedia(db, userId)
    deleteUserVault(db, userId)
    deleteUserPluginDatabases(userId)
    secretRequests.clear(userId)
    passwordRequests.clear(userId)
    db.resetDesktopState(userId)
    broadcastDraftsReset(hub, userId)
    db.rotateDesktopTokens(userId, {
      llmToken: randomToken(),
      opencodePassword: randomToken(),
      vikingKey: randomToken(),
    })
  })
  let restartNote = ""
  if (wasRunning) {
    const desktop = db.desktop(userId)
    const auth = resolveDesktopProviders(db, userId)
    if (desktop) {
      try {
        await startDesktop(
          userId,
          desktop,
          auth.viking,
          auth.image,
          auth.system1,
          auth.video,
          auth.model3d,
          auth.chatKeys,
          auth.teamOpencodeAuth,
          resolveDesktopSharedVikingMode(db),
          resolveUserSharedProjectMounts(db, userId),
          auth.mode,
          db,
        )
      } catch (error) {
        const msg = error instanceof Error ? error.message : "restart failed"
        restartNote = ` (desktop restart failed: ${msg})`
      }
    }
  }
  return `desktop reset${restartNote}`
}

export function startReset(
  db: Db,
  hub: EventHub,
  userId: string,
  options: { backup: boolean },
  notifyUserId?: string,
): ControlOp {
  const op = newOp("reset", userId)
  void runOp(
    hub,
    op,
    () => resetDesktop(db, userId, options, hub),
    notifyUserId ? [notifyUserId] : [],
  )
  return op
}

/** Restore one user's desktop volumes from a backup, restarting if needed. */
export async function restoreDesktopVolumes(
  db: Db,
  userId: string,
  backupId: string,
  options: { backup: boolean; passphrase?: string | null },
) {
  return withRestoreSource(backupId, async () => {
    if (options.backup) {
      await createBackup({
        db,
        trigger: "manual",
        label: `pre-restore ${backupId}`,
        userIds: [userId],
        includeControlDb: false,
      })
    }
    await requireUnmanagedStorage(db, [userId])
    const passphrase =
      options.passphrase ?? loadBackupConfig(db).encryptionPassphrase ?? null
    const wasRunning = (await desktopPhase(userId)) === "running"
    cancelPendingSwitchesForUser(userId)
    // Hold the desktop lifecycle lock across stop + extraction + plugin-db swap
    // so no concurrent startDesktop can boot containers mid-extraction.
    const restored = await serializePlugins(userId, () =>
      withDesktopStopped(userId, (stop) =>
        restoreUserVolumes(
          backupId,
          userId,
          async () => {
            await stop()
            // The archive has passed preflight. Revoke before swapping any
            // private data and stay paused even on a partial extraction.
            db.atomic(() => {
              db.assertLocalBackup()
              db.clearThreadDeletion(userId)
              pauseRestoredProfiles(db, userId)
              db.workers.pause(userId)
            })
          },
          passphrase,
        ),
      ),
    )
    if (restored.length === 0) throw new Error("nothing was restored")
    invalidateVikingIndexCache(userId)
    let restartNote = ""
    if (wasRunning) {
      const desktop = db.desktop(userId)
      const auth = resolveDesktopProviders(db, userId)
      if (desktop) {
        try {
          await startDesktop(
            userId,
            desktop,
            auth.viking,
            auth.image,
            auth.system1,
            auth.video,
            auth.model3d,
            auth.chatKeys,
            auth.teamOpencodeAuth,
            resolveDesktopSharedVikingMode(db),
            resolveUserSharedProjectMounts(db, userId),
            auth.mode,
            db,
          )
          // If personal OpenViking was restored after a desktop reset rotated
          // vikingKey, re-seed the desktop/agent user key so OpenCode doesn't 401.
          if (restored.includes("vikingData")) {
            const vkBase = await desktopVikingEndpoint(userId).catch(() => null)
            if (vkBase) {
              await reconcileVikingUserKey(vkBase, desktop.vikingKey).catch(
                (err) => {
                  const msg =
                    err instanceof Error
                      ? err.message
                      : "viking key sync failed"
                  restartNote += ` (OpenViking key sync warning: ${msg})`
                },
              )
            }
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : "restart failed"
          restartNote = ` (desktop restart failed: ${msg})`
        }
      }
    }
    return `restored ${restored.join(", ")}${restartNote}`
  })
}

// A batch shares one backup writer. Keep the source pinned between desktops.
export function startRestoreBatch(
  db: Db,
  hub: EventHub,
  userIds: string[],
  backupId: string,
  options: { backup: boolean; passphrase?: string | null },
  notifyUserId?: string,
) {
  const batch = Array.from(new Set(userIds), (userId) => ({
    userId,
    op: newOp("restore", userId),
  }))
  void withRestoreSource(backupId, async () => {
    for (const { userId, op } of batch) {
      await runOp(
        hub,
        op,
        () => restoreDesktopVolumes(db, userId, backupId, options),
        notifyUserId ? [notifyUserId] : [],
      )
    }
  })
  return batch.map(({ op }) => op.id)
}

export function startRestore(
  db: Db,
  hub: EventHub,
  userId: string,
  backupId: string,
  options: { backup: boolean; passphrase?: string | null },
  notifyUserId?: string,
): ControlOp {
  const op = newOp("restore", userId)
  void runOp(
    hub,
    op,
    () => restoreDesktopVolumes(db, userId, backupId, options),
    notifyUserId ? [notifyUserId] : [],
  )
  return op
}

export function startSharedProjectRestore(
  db: Db,
  hub: EventHub,
  adminUserId: string,
  backupId: string,
  slug: string,
  options?: { passphrase?: string | null },
): ControlOp {
  const op = newOp("restore", adminUserId)
  void runOp(hub, op, () =>
    withSharedProjectLock(slug, () =>
      withRestoreSource(backupId, async () => {
        const passphrase =
          options?.passphrase ??
          loadBackupConfig(db).encryptionPassphrase ??
          null
        const targetVol = `ob-proj-${slug}`
        const stoppedUsers: string[] = []
        let restored = false
        const restartErrors: string[] = []
        try {
          restored = await restoreSharedProjectVolume(
            backupId,
            slug,
            passphrase,
            async () => {
              // Stop any running desktops that currently mount this shared project
              // so the volume is never wiped/extracted underneath live writes.
              for (const userId of db.desktopUserIds()) {
                if ((await desktopPhase(userId)) !== "running") continue
                const mounts =
                  (await desktopSharedProjectMounts(userId).catch(
                    () => null,
                  )) ?? resolveUserSharedProjectMounts(db, userId)
                if (mounts.some((m) => m.volume === targetVol)) {
                  await stopDesktop(userId)
                  stoppedUsers.push(userId)
                }
              }
            },
          )
        } finally {
          // Always restart any desktops we stopped, even if stopping another user
          // or extracting the volume threw, without masking the primary error.
          for (const userId of stoppedUsers) {
            const desktop = db.desktop(userId)
            if (!desktop) continue
            const auth = resolveDesktopProviders(db, userId)
            try {
              await startDesktop(
                userId,
                desktop,
                auth.viking,
                auth.image,
                auth.system1,
                auth.video,
                auth.model3d,
                auth.chatKeys,
                auth.teamOpencodeAuth,
                resolveDesktopSharedVikingMode(db),
                resolveUserSharedProjectMounts(db, userId),
                auth.mode,
                db,
              )
            } catch (err) {
              restartErrors.push(
                `${userId}: ${err instanceof Error ? err.message : "restart failed"}`,
              )
            }
          }
        }
        if (!restored) {
          throw new Error(`backup ${backupId} has no shared project '${slug}'`)
        }
        return restartErrors.length
          ? `restored shared project ${slug} (restart warnings: ${restartErrors.join("; ")})`
          : `restored shared project ${slug}`
      }),
    ),
  )
  return op
}

/**
 * Wipe the whole control plane: destroy every desktop & sandbox, delete the
 * sqlite database, and exit. Compose restarts the container, which re-seeds
 * the default admin. Backups under /data/backups are kept.
 */
export async function factoryResetControl(
  db: Db,
  onStart?: () => void,
): Promise<string> {
  db.assertLocalBackup()
  await requireUnmanagedStorage(db, db.desktopUserIds())
  db.assertLocalBackup()
  onStart?.()
  const errors: string[] = []
  for (const userId of db.desktopUserIds()) {
    db.assertLocalBackup()
    try {
      await destroyUserSandboxes(db, userId)
    } catch (error) {
      errors.push(
        error instanceof Error ? error.message : "sandbox destroy failed",
      )
    }
    db.assertLocalBackup()
    try {
      await destroyDesktop(userId)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "destroy failed")
    }
  }
  db.assertLocalBackup()
  try {
    await destroySharedViking()
  } catch (error) {
    errors.push(
      error instanceof Error ? error.message : "shared viking destroy failed",
    )
  }
  db.assertLocalBackup()
  try {
    await destroyAllSharedProjectVolumes()
  } catch (error) {
    errors.push(
      error instanceof Error
        ? error.message
        : "shared project volume destroy failed",
    )
  }
  // Never discard a registration committed during asynchronous cleanup.
  db.assertLocalBackup()
  db.close()
  invalidateVikingIndexCache()
  deleteAllPluginDatabases()
  secretRequests.clear()
  passwordRequests.clear()
  resetProviderAccountRuntimeForTests()
  protectedVault.clear()
  rmSync(join(dataDir, "workspace-media"), { force: true, recursive: true })
  rmSync(join(dataDir, "workspace-media.restore"), {
    force: true,
    recursive: true,
  })
  rmSync(VAULT_DIR, { force: true, recursive: true })
  rmSync(join(dataDir, "media-vault.restore"), { force: true, recursive: true })
  for (const name of [
    "open-bot.sqlite",
    "open-bot.sqlite-wal",
    "open-bot.sqlite-shm",
    "open-bot.sqlite.restore",
    "open-bot.sqlite.pre-restore",
    "open-bot.sqlite.pre-restore-wal",
    "open-bot.sqlite.pre-restore-shm",
  ]) {
    rmSync(join(dataDir, name), { force: true })
  }
  if (errors.length > 0) throw new Error(errors.join("; "))
  return "factory reset complete"
}

export function startFactoryReset(
  db: Db,
  hub: EventHub,
  adminUserId: string,
  options: { backup: boolean },
): ControlOp {
  const op = newOp("factory-reset", adminUserId)
  let resetStarted = false
  void runOp(hub, op, async () => {
    if (options.backup) {
      await createBackup({
        db,
        trigger: "manual",
        label: "pre-factory-reset",
        userIds: db.desktopUserIds(),
        includeControlDb: true,
      })
    }
    db.assertLocalBackup()
    await factoryResetControl(db, () => {
      resetStarted = true
    })
    return "factory reset complete"
  }).finally(() => {
    if (!resetStarted) return
    // Give the response time to reach the dashboard before the process dies.
    setTimeout(() => process.exit(op.state === "failed" ? 1 : 0), 1500)
  })
  return op
}

/** Restore the control database from a backup; takes effect on next boot. */
export function startControlDbRestore(
  db: Db,
  hub: EventHub,
  adminUserId: string,
  backupId: string,
  options?: { passphrase?: string | null },
): ControlOp {
  const op = newOp("restore", adminUserId)
  void runOp(hub, op, async () => {
    if (
      controlDbRestoreInFlight ||
      existsSync(join(dataDir, "open-bot.sqlite.restore"))
    ) {
      throw new Error("Control restore already pending")
    }
    controlDbRestoreInFlight = true
    try {
      return await withRestoreSource(backupId, async () => {
        const passphrase =
          options?.passphrase ??
          loadBackupConfig(db).encryptionPassphrase ??
          null
        await stageMediaRestoreArchives(backupId, passphrase)
        try {
          restoreControlDbSnapshot(backupId, passphrase)
        } catch (error) {
          rmSync(join(dataDir, "media-vault.restore"), {
            recursive: true,
            force: true,
          })
          rmSync(join(dataDir, "workspace-media.restore"), {
            recursive: true,
            force: true,
          })
          throw error
        }
        // Stop running desktops and shared Viking before restarting so live
        // containers never keep stale tokens/mounts across the DB swap.
        for (const userId of db.desktopUserIds()) {
          if ((await desktopPhase(userId)) === "running") {
            await stopDesktop(userId).catch(() => {})
          }
        }
        await stopSharedViking().catch(() => {})
        setTimeout(() => process.exit(0), 1500)
        return "control database staged; control plane restarts now"
      })
    } finally {
      controlDbRestoreInFlight = false
    }
  })
  return op
}
