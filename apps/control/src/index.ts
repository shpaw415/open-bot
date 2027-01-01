import { cancelBlood, startBlood, stopBlood } from "./blood"
import { pauseRestoredProfiles } from "./chrome-binding"
import { recoverChromeProfiles } from "./chrome-profiles"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { type AiConfigInput, defineAi } from "@open-bot/ai"
import { openDatabase } from "@open-bot/db"
import { configuredSites, type SiteService } from "./sites"
import { workerSupervisor } from "./workers/supervisor"
import { applyPendingRestore, startBackupScheduler } from "./backup"
import { startCronScheduler } from "./cron"
import { verifyRunningDisks } from "./disk-policy"
import {
  dispatchDelegationWakes,
  recoverCouncilCompletions,
  recoverMissingBriefs,
} from "./delegations"
import {
  containerExists,
  currentStart,
  desktopBusy,
  desktopPhase,
  isRunning,
  onDesktopAccountSync,
  onDesktopReady,
  onDesktopStopping,
  onDesktopUp,
  pluginSetupDone,
  reconnectDesktopNetworks,
  runningCount,
  sleptRecently,
  startDesktop,
  stopDesktop,
  syncAgentCap,
  syncWatchdogConfig,
} from "./docker"
import {
  aiConfigPath,
  bindHosts,
  dataDir,
  idleMinutes,
  maxDesktops,
  names,
  port,
} from "./env"
import { EventHub } from "./events"
import { sessionBusyTracker } from "./session-busy"
import { refreshPacks } from './pack-sync'
import { setFileWatchSink, stopFileWatches } from "./file-watch"
import { ensureTeamVikingOverlay, resolveDesktopProviders } from "./key-vault"
import { accountSweep, backgroundInventory } from "./maintenance"
import { startModelCatalogRefresh } from "./model-refresh"
import { startInventoryRefresh } from "./model-inventory-refresh"
import {
  invalidateCodexCatalog,
  openaiOauthBrokerActive,
} from "./openai-oauth-broker"
import {
  configureProviderAccountTeamHooks,
  migrateLegacyTeamOpenAiOauth,
  reconcileDesktopAccountsOnBoot,
} from "./provider-accounts/service"
import { bootstrapEmail, bootstrapPending } from "./admin-bootstrap"
import { randomToken } from "./passwords"
import { schedulePluginCompatSweep } from "./plugin-compat"
import { dispatchPermissionAsks } from "./permission-asks"
import { PushNotifier } from "./push-notify"
import { registerSandboxEventObserver } from "./sandbox"
import { dispatchPluginHooks, dispatchPluginLifecycle } from "./plugin-hooks"
import {
  dispatchScreenCapacityWake,
  registerScreenHub,
} from "./screens"
import { messageEvents } from "./message-events"
import { syncInference } from "./plugin-providers"
import {
  startAlwaysOnPages,
  startPluginPageSupervisor,
  sweepPageServers,
} from "./plugin-pages"
import { convertGuardCrons } from "./plugins"
import {
  drainPendingVikingSkills,
  flushPendingPluginConfigs,
  flushPendingVikingSkills,
  reapplyPluginSetup,
  resyncVikingSkillFiles,
} from "./plugins-apply"
import { reconcileSandboxes, startSandboxSweeper } from "./sandbox"
import { createServer, eventTarget } from "./server"
import { initializeSetup } from "./setup"
import {
  drainPendingSharedProjectMounts,
  resolveUserSharedProjectMounts,
} from "./shared-projects"
import { startStatsSampler } from "./stats"
import { startSubscriptionUsageMonitor } from "./subscription-usage"
import { startStuckWatch } from "./stuck"
import {
  applyTeamChange,
  captureAdminOpenAiOauthIfNeeded,
  cleanupOpenAiBrokerForUser,
  pushTeamOpencodeAuth,
} from "./team-apply"
import { remindPendingQuestions, resumeThreadAnswers } from "./thread-questions"
import {
  dispatchThreadQueueFlush,
  drainThreadQueues,
  flushThreadQueuesForUser,
} from "./thread-queue"
import {
  ensureManagedSharedViking,
  resolveDesktopSharedVikingMode,
  syncManagedSharedViking,
} from "./viking-shared"
import { resolveWatchdogConfig, watchdogContainerPayload } from "./watchdog"
import { onUpstreamEvent } from "./workspace-snapshots"

const workers = workerSupervisor(dataDir)
const restoredControl = applyPendingRestore()

const loaded = await import(pathToFileURL(aiConfigPath).href)
if (!loaded.default) {
  throw new Error(`${aiConfigPath} must export default`)
}
const ai = defineAi(loaded.default as AiConfigInput)

const db = openDatabase(join(dataDir, "open-bot.sqlite"))
// A retired website request must never appear as a generic question or
// deliver an old private answer after an upgrade or restore.
db.retireWebsiteQuestions()
if (restoredControl)
  db.atomic(() => {
    for (const owner of db.listUsers()) pauseRestoredProfiles(db, owner.id)
    db.setSetting("desktop-login-holds-v1", "[]")
  })
// A failed Docker preflight can abort startup. Complete the one-time restore
// safeguards first, before the next boot loses the restoredControl flag.
await verifyRunningDisks(db)
// Eagerly migrate any legacy plaintext `app_settings.team_openai_oauth` into
// ProtectedVault before serving HTTP requests or creating control DB backups.
migrateLegacyTeamOpenAiOauth(db)
configureProviderAccountTeamHooks({
  isTeamBrokerActive: (database) => openaiOauthBrokerActive(database),
  invalidateCodexCatalog: (database) => invalidateCodexCatalog(database),
  applyTeamOpencodeAuth: async (database, eventHub) => {
    await applyTeamChange(database, eventHub, { opencodeAuth: true })
  },
  syncSharedViking: async (database) => {
    await syncManagedSharedViking(database)
  },
})
onDesktopAccountSync((userId) => reconcileDesktopAccountsOnBoot(db, userId))
let sites: SiteService | undefined
let servers: ReturnType<typeof createServer>[] = []
let exiting: Promise<never> | undefined
async function shutdown(): Promise<never> {
  // Allow a pending Docker create and its removal to finish under the lease.
  setTimeout(() => process.exit(1), 135_000)
  const results = await Promise.allSettled([
    ...servers.map(async (server) => server.stop(true)),
    Promise.resolve().then(() => sites?.close()),
    stopBlood(),
    stopFileWatches(),
    workers.shutdown(),
  ])
  if (results.some((result) => result.status === "rejected")) {
    console.warn("Control shutdown incomplete")
    process.exit(1)
  }
  process.exit(0)
}
function stop() {
  exiting ??= shutdown()
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)

await startBlood(db)
const workerStatus = await workers.start(db)
if (exiting) await exiting
if (workerStatus === "ready")
  console.log("Worker supervisor ready. Production ingress remains closed.")
else if (workerStatus !== "disabled")
  console.warn(`Worker supervisor unavailable during ${workerStatus}. Ingress closed.`)
// A first sign-in may happen long after an invitation was accepted.
if (!db.getSetting('guided_tours_since')) db.setSetting('guided_tours_since',String(Date.now()))
ensureTeamVikingOverlay(db)

db.atomic(() => {
  if (db.userCount() !== 0) return
  const id = crypto.randomUUID()
  db.createUser({
    id,
    email: bootstrapEmail,
    passwordHash: bootstrapPending,
    role: "admin",
    createdAt: Date.now(),
    mustChangePassword: true,
    disabled: false,
  })
  initializeSetup(db, id)
  db.ensureDesktop({
    userId: id,
    llmToken: randomToken(),
    opencodePassword: randomToken(),
    vikingKey: randomToken(),
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  })
})

const middlewareEvents = messageEvents(db, (user, event) => hub.emit(user, event))
function notifyMiddleware(user: string, event: import("./events").HubEvent) {
  void middlewareEvents(user, event).catch(() => {})
}
const pushNotifier = new PushNotifier(db, (userId) => eventTarget(db, userId))
registerSandboxEventObserver((userId, event, upstream) => {
  pushNotifier.observeUpstream(userId, event, upstream)
})
const hub: EventHub = new EventHub(
  (userId) => eventTarget(db, userId),
  (userId, event) => {
    onUpstreamEvent(db, userId, event)
    dispatchPluginHooks(db, userId, event)
    notifyMiddleware(userId, event)
    dispatchDelegationWakes(db, userId, event, hub)
    dispatchThreadQueueFlush(db, hub, userId, event)
    dispatchPermissionAsks(db, hub, userId, event)
    dispatchScreenCapacityWake(db, hub, userId, event)
    pushNotifier.observeUpstream(userId, event)
  },
  notifyMiddleware,
  undefined,
  (userId, event) => {
    pushNotifier.observeEmitted(userId, event)
  },
)
pushNotifier.setPresenceLookup(hub)
registerScreenHub(hub)
function scheduleBriefRecovery(userId: string) {
  const boot = Date.now()
  const attempt = async (remaining: number) => {
    if (await recoverMissingBriefs(db, userId, boot, hub).catch(() => false))
      return
    if (remaining > 0)
      setTimeout(() => void attempt(remaining - 1), 60_000).unref()
    else console.warn("Council launch check unavailable")
  }
  setTimeout(() => void attempt(2), 600_000).unref()
}
setInterval(()=>refreshPacks(db,hub),60000).unref()
onDesktopStopping((userId) => {
  cancelBlood(userId)
  sessionBusyTracker.clearUser(userId)
  pushNotifier.clearUser(userId)
  return dispatchPluginLifecycle(db, userId, "desktop.stop")
})
onDesktopReady(async (userId) => {
  hub.ensurePump(userId)
  await refreshPacks(db,hub,userId)
  scheduleBriefRecovery(userId)
  flushThreadQueuesForUser(db, hub, userId)
  // The boot re-apply rewrites setup state and the applied init log; a finished
  // run refreshes any Plugins page watching this desktop.
  return reapplyPluginSetup(db, userId).then(() => {
    void dispatchPluginLifecycle(db, userId, "desktop.start")
    void schedulePluginCompatSweep(db, userId, hub)
    hub.emit(userId, { type: "plugins.changed" })
  })
})
// Config syncs deferred while the desktop slept (vault keys, plugin settings)
// land the moment it is running again — create or wake. The watchdog config
// rides along: every wake recreates the container, and the daemon picks the
// refreshed file up on its next mtime poll.
onDesktopUp(async (userId) => {
  await syncInference(db, userId, undefined, hub).catch(() => console.warn("Plugin provider sync deferred"))
  await syncAgentCap(userId, db.desktop(userId)?.agentStepCap ?? null, {
    db,
    hub,
  }).catch((error: unknown) => {
    console.error(
      `agent cap sync failed for ${userId}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  })
  await flushPendingPluginConfigs(db, userId)
  // Skill saves parked pending while OpenViking was quota-blocked sync
  // upstream first (#135), then the mirror resync sees the full set.
  await flushPendingVikingSkills(db, userId).catch((error: unknown) => {
    console.error(
      `pending skill sync failed for ${userId}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  })
  // Skill-loader mirrors: skills saved while the mirror write failed (or
  // before it existed) become discoverable again on wake (#15/#19).
  await resyncVikingSkillFiles(db, userId).catch((error: unknown) => {
    console.error(
      `viking skill file sync failed for ${userId}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  })
  const resolved = resolveWatchdogConfig(db, userId)
  await syncWatchdogConfig(
    userId,
    watchdogContainerPayload(resolved.value),
  ).catch((error: unknown) => {
    console.error(
      `watchdog config sync failed for ${userId}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  })
  // Team mode: the shared OpenCode provider auth rides every (re)create, so
  // a merged provider is usable the moment the desktop is back.
  try {
    const account = db.userById(userId)
    if (
      account?.role === "admin" &&
      (await captureAdminOpenAiOauthIfNeeded(db, userId))
    ) {
      await applyTeamChange(db, hub, { opencodeAuth: true })
    } else {
      await pushTeamOpencodeAuth(db, userId, hub)
      if (!openaiOauthBrokerActive(db)) {
        await cleanupOpenAiBrokerForUser(db, userId, hub)
      }
    }
  } catch (error: unknown) {
    console.error(
      `opencode auth sync failed for ${userId}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  }
  // Last, because it waits: always-on page servers come up with the
  // desktop once the boot re-apply has put their payload files back and the
  // config files above are current. Nothing else in this hook waits on it,
  // and the supervisor's tick is the backstop for a start it could not make.
  await pluginSetupDone(userId)
  await startAlwaysOnPages(db, userId, hub).catch((error: unknown) => {
    console.error(
      `always-on page servers failed for ${userId}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  })
})
// Discover running desktops after a restart without a pump and a recovery
// timer per sleeping account. The minute sweep retries failed inventories
// and picks up external starts. Normal wakes use onDesktopReady immediately.
function syncDesktopObservers(state: Awaited<ReturnType<typeof backgroundInventory>>) {
  for (const { userId } of db.activeDesktops(0)) {
    const running = state(userId) === "running"
    if (currentStart(userId)) continue
    if (hub.reconcileBackground(userId, running)) scheduleBriefRecovery(userId)
  }
}
void backgroundInventory().then(syncDesktopObservers).catch(console.error)
// Page-server lifecycle: the lazy idle sweep and the always-on supervisor,
// which also adopts the servers a control-plane restart left running.
startPluginPageSupervisor(db, hub)
void sweepPageServers(hub).catch(() => {})
setFileWatchSink((userId, properties) => {
  hub.emit(userId, { type: "project.files", properties })
})
sites = await configuredSites(db)
if (exiting) await exiting
recoverChromeProfiles(db)
servers = bindHosts.flatMap((host) => {
  try {
    const server = createServer(db, ai, host, hub, { sites })
    console.log(`open-bot listening on http://${host}:${server.port ?? port}`)
    return [server]
  } catch (error) {
    console.error(
      `bind ${host}:${port} failed: ${error instanceof Error ? error.message : error}`,
    )
    return []
  }
})
if (servers.length === 0) {
  sites?.close()
  await workers.shutdown()
  throw new Error("open-bot failed to bind any address")
}

convertGuardCrons(db, hub)
void reconcileSandboxes(db, hub)
startSandboxSweeper(db, hub)
startCronScheduler(db, hub)
startStuckWatch(db, hub)
startModelCatalogRefresh(db, hub)
startInventoryRefresh(db)
startBackupScheduler(db)
startStatsSampler(db, hub)
startSubscriptionUsageMonitor(db, hub)
void reconnectDesktopNetworks().then(() =>
  ensureManagedSharedViking(db).catch((error: unknown) => {
    console.error(
      `shared viking boot ensure failed: ${
        error instanceof Error ? error.message : error
      }`,
    )
  }),
)

// Backstop for the persisted message queue: the idle-driven flush is
// single-shot, so one missed session.idle or failed send would strand a
// queue until the next desktop sleep/wake. The drain re-runs the
// self-gated flush for every queued session on a timer.
setInterval(() => drainThreadQueues(db, hub), 30_000)
setInterval(() => {
  void drainPendingSharedProjectMounts(db, hub).catch(console.error)
}, 30_000)
// Answers the answer route could not deliver yet (the agent's turn still
// running, a desktop waking): read again until delivered or given up.
setInterval(() => resumeThreadAnswers(db, hub), 10_000)
// A request the user has not answered is raised again in open dashboards,
// so an agent that waits is not forgotten.
setInterval(() => remindPendingQuestions(db, hub), 60_000)
const recoverCompletions = accountSweep((id) => recoverCouncilCompletions(db, id, hub))
const checkPlugins = accountSweep((id) => schedulePluginCompatSweep(db, id, hub))
setInterval(() => {
  void recoverCompletions(db.delegationRecoveryUsers()).catch(console.error)
}, 30_000)

const RESTART_COOLDOWN_MS = 5 * 60_000
setInterval(() => {
  void drainPendingVikingSkills(db, (userId) =>
    hub.emit(userId, { type: "catalog.changed" }),
  )
}, 60_000)
const restartAttempts = new Map<string, number>()

// Every minute: stop desktops idle past the cutoff (never mid-turn), and
// restart desktops whose containers crashed while the user was still active.
let sweepingDesktops = false
setInterval(() => {
  if (sweepingDesktops) return
  sweepingDesktops = true
  void (async () => {
    const state = await backgroundInventory()
    syncDesktopObservers(state)
    const running = db.enabledPluginUsers().filter(({ userId }) => state(userId) === "running")
    void checkPlugins(running).catch(console.error)
    const cutoff = Date.now() - idleMinutes * 60 * 1000
    try {
      for (const row of db.idleDesktops(cutoff)) {
        if (state(row.userId) !== "running") continue
        if ((await desktopPhase(row.userId)) !== "running") continue
        if (await desktopBusy(row.userId, db.desktop(row.userId))) continue
        // The busy probe takes seconds: the user may have come back during
        // it, so re-read lastActive instead of trusting the query snapshot.
        // A stop racing returning requests wedged the desktop in "starting"
        // for minutes (2026-10-23).
        const fresh = db.desktop(row.userId)
        if (fresh && Date.now() - fresh.lastActiveAt < 60_000) continue
        await stopDesktop(row.userId)
      }
    } catch {
      return
    }
    try {
      for (const row of db.activeDesktops(cutoff)) {
        const status = state(row.userId)
        if (!status || status === "running") continue
        if (currentStart(row.userId)) continue
        if (sleptRecently(row.userId)) continue
        const last = restartAttempts.get(row.userId) ?? 0
        if (Date.now() - last < RESTART_COOLDOWN_MS) continue
        const n = names(row.userId)
        // A stopped-but-existing container is a crash; a missing one was
        // never started and must stay on demand.
        if (
          (await isRunning(n.opencode)) ||
          !(await containerExists(n.opencode))
        )
          continue
        const desktop = db.desktop(row.userId)
        if (!desktop) continue
        restartAttempts.set(row.userId, Date.now())
        if ((await runningCount()) >= maxDesktops) continue
        const auth = resolveDesktopProviders(db, row.userId)
        console.log(`restarting crashed desktop for user ${row.userId}`)
        startDesktop(
          row.userId,
          desktop,
          auth.viking,
          auth.image,
          auth.system1,
          auth.video,
          auth.model3d,
          auth.chatKeys,
          auth.teamOpencodeAuth,
          resolveDesktopSharedVikingMode(db),
          resolveUserSharedProjectMounts(db, row.userId),
          auth.mode,
          db,
        ).catch((error: unknown) => {
          console.error(
            `desktop restart failed: ${
              error instanceof Error ? error.message : error
            }`,
          )
        })
      }
    } catch (error) {
      console.error(
        `desktop restart sweep failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  })().catch(console.error).finally(() => {
    sweepingDesktops = false
  })
}, 60_000)
