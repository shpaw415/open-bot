import { existsSync } from "node:fs"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  endpoint,
  isRunning,
  onDesktopReady,
  pluginSetupDone,
  startDesktop,
  stopDesktop,
} from "./docker"
import { computerImage, dataDir, names, opencodeImage } from "./env"
import { stopFileWatch } from "./file-watch"
import {
  allSame,
  containerImageIdentity,
  imageIdentity,
  sameImage,
} from "./image-identity"
import { ensureTeamVikingOverlay, resolveDesktopProviders } from "./key-vault"
import { reapplyPluginSetup } from "./plugins-apply"
import { fetchSessionStatusMap } from "./session-state"
import { resolveUserSharedProjectMounts } from "./shared-projects"
import {
  captureAdminOpenAiOauthIfNeeded,
  pushTeamOpencodeAuth,
} from "./team-apply"
import {
  resolveDesktopSharedVikingMode,
  syncManagedSharedViking,
} from "./viking-shared"

if (!existsSync("/.dockerenv") && process.env.OPEN_BOT_IN_DOCKER !== "1") {
  console.error("recycle runs inside the open-bot container")
  process.exit(1)
}

const db = openDatabase(join(dataDir, "open-bot.sqlite"))
ensureTeamVikingOverlay(db)
for (const admin of db
  .listUsers()
  .filter((user) => user.role === "admin" && !user.disabled)) {
  if (await captureAdminOpenAiOauthIfNeeded(db, admin.id)) break
}
await syncManagedSharedViking(db).catch((error: unknown) => {
  console.error(
    `shared viking sync failed: ${error instanceof Error ? error.message : error}`,
  )
})
onDesktopReady((userId) => reapplyPluginSetup(db, userId))
// --force restarts busy desktops too: in-flight runs die with the container,
// sessions survive on the volume. For updates that must land now.
const force = process.argv.includes("--force")

// The restart exists to move a desktop onto a newly built image. A desktop
// already running the built opencode and computer images is kept running:
// BuildKit gives a fully cached rebuild a new image ID, so "new" is judged by
// content (layers and configuration), and an unreadable answer restarts.
// --force ignores this like it ignores a busy desktop.
const builtOpencode = force ? null : imageIdentity(opencodeImage)
const builtComputer = force ? null : imageIdentity(computerImage)
const runsBuiltImages = (userId: string) =>
  allSame([
    sameImage(builtOpencode, containerImageIdentity(names(userId).opencode)),
    sameImage(builtComputer, containerImageIdentity(names(userId).computer)),
  ])

function busyIds(status: unknown): string[] {
  if (!status || typeof status !== "object") return []
  return Object.entries(status as Record<string, { type?: string }>).flatMap(
    ([id, row]) => (row?.type && row.type !== "idle" ? [id] : []),
  )
}

let restarted = 0
let failed = 0
let skipped = 0
let kept = 0
const restartedIds: string[] = []
for (const userId of db.desktopUserIds()) {
  const desktop = db.desktop(userId)
  if (!desktop) continue
  if (!(await isRunning(names(userId).opencode))) continue
  if (runsBuiltImages(userId)) {
    kept += 1
    console.log(
      `${names(userId).opencode} already runs the built images, kept running`,
    )
    continue
  }
  try {
    const base = await endpoint(userId, "opencode", 4096)
    const status = await fetchSessionStatusMap(base, {
      authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
    })
    if (status === null && !force)
      throw new Error("session status is unverified")
    if (busyIds(status).length > 0 && !force) {
      skipped += 1
      console.log(`busy ${names(userId).opencode}, skipped until idle`)
      continue
    }
  } catch {
    if (!force) {
      skipped += 1
      console.log(
        `status unverified for ${names(userId).opencode}, skipped until idle can be confirmed`,
      )
      continue
    }
  }
  console.log(`restarting ${names(userId).opencode}`)
  db.touchDesktop(userId)
  try {
    await stopDesktop(userId)
    const auth = resolveDesktopProviders(db, userId)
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
    )
    await pushTeamOpencodeAuth(db, userId).catch(() => null)
    db.touchDesktop(userId)
    restartedIds.push(userId)
    restarted += 1
    console.log(`restarted ${names(userId).opencode}`)
  } catch (error) {
    failed += 1
    console.error(
      `failed ${names(userId).opencode}: ${error instanceof Error ? error.message : error}`,
    )
  }
  // startDesktop spawned a file watcher in this process; kill it or Bun will
  // wait on its stdout pipe forever and recycle never exits.
  stopFileWatch(userId)
}

if (restarted === 0 && failed === 0 && skipped === 0 && kept === 0)
  console.log("no running desktops")
if (kept > 0 && restarted === 0 && skipped === 0)
  console.log("running desktops already use the built images")
if (skipped > 0)
  console.log("busy desktops keep the old image until their next idle restart")

// The desktop start fires the plugin boot re-apply in this process; it wipes
// and reinstalls everything a plugin kept outside the /home and /usr/local
// volumes. Wait for it, or process.exit below kills it mid-run and the
// plugin installation does not survive the update.
for (const userId of restartedIds) {
  const name = names(userId).opencode
  console.log(`waiting for plugin re-apply on ${name}`)
  await pluginSetupDone(userId)
}

process.exit(failed > 0 ? 1 : 0)
