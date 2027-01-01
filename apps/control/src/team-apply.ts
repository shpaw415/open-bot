import type { Db } from "@open-bot/db"
import { createHash } from "node:crypto"
import {
  desktopPhase,
  pendingRestart,
  captureOpencodeAuth,
  desktopBusy,
  desktopSharedProjectMounts,
  desktopUsesSharedViking,
  removeBrokerOpenAiAuth,
  restartOpencode,
  restoreOpenAiOauthAuth,
  startDesktop,
  stopDesktop,
  syncAgentInstructions,
  syncChatAuth,
  syncImageAuth,
  syncModel3dAuth,
  syncOpenAiBrokerConfig,
  syncOpencodeAuth,
  syncSystem1,
  syncVideoAuth,
  syncViking,
  syncWatchdogConfig,
} from "./docker"
import { basicOpencodeAuth as basic } from "./effort"
import type { EventHub } from "./events"
import {
  chatVaultSlugs,
  imageVaultSlug,
  model3dVaultSlug,
  resolveChatKeys,
  resolveDesktopProviders,
  resolveImageProvider,
  resolveModel3dProvider,
  resolveSystem1,
  resolveVideoProvider,
  resolveVikingProvider,
  system1VaultSlug,
  videoVaultSlug,
} from "./key-vault"
import {
  clearTeamOpenAiOauth,
  extractOpenAiOauthEntry,
  getTeamOpenAiOauth,
  hasDirectTeamOpenAiKey,
  openaiOauthBrokerActive,
  setTeamOpenAiOauth,
  teamOpenAiOauthPublic,
} from "./openai-oauth-broker"
import { restorePersonalOpenAiAfterBrokerCleanup } from "./provider-accounts/service"
import { TEAM_OWNER_USER_ID } from "./provider-accounts/types"
import {
  resolveUserSharedProjectMounts,
  sharedProjectMountsMatch,
} from "./shared-projects"
import { system1ProviderById } from "./system1"
import {
  getTeamOpencodeAuth,
  setTeamOpencodeAuth,
  sharedVikingActive,
  teamMode,
  teamOpencodeAuthPublic,
} from "./team"
import { vikingEmbedVaultSlug } from "./viking-embedding-catalog"
import { OPENCODE_VLM_PROVIDERS } from "./viking-models"
import {
  resolveDesktopSharedVikingMode,
  syncManagedSharedViking,
} from "./viking-shared"
import {
  resolveWatchdogConfig,
  watchdogContainerPayload,
  watchdogProviderById,
} from "./watchdog"

export type TeamApplyOptions = {
  slugs?: string[]
  configChanged?: boolean
  /** Push the shared OpenCode auth snapshot even without configChanged. */
  opencodeAuth?: boolean
  /** Only apply OpenViking (shared switch / per-desktop syncViking). */
  vikingOnly?: boolean
  /** Caller already synced/scheduled the managed shared OpenViking container. */
  skipSharedViking?: boolean
  /** Managed shared OpenViking failed to start — skip switching desktops onto it. */
  sharedVikingFailed?: boolean
}

export type TeamApplyResult = {
  userId: string
  ok: boolean
  status: "applied" | "unchanged" | "pending" | "failed"
  error?: string
}

const sharedFailures = new WeakSet<TeamApplyResult[]>()
export function teamReceipt(results: TeamApplyResult[], sharedFailed = sharedFailures.has(results)) {
  const counts = { applied: 0, unchanged: 0, pending: 0, failed: 0, sharedFailed }
  for (const result of results) counts[result.status]++
  return counts
}

async function applyTeamChangeForUser(
  db: Db,
  userId: string,
  changed: Set<string>,
  all: boolean,
  hub: EventHub | undefined,
  pushOpencodeAuth: boolean,
  vikingOnly = false,
  sharedVikingFailed = false,
  running = true,
): Promise<Record<string, unknown>> {
  const applied: Record<string, unknown> = {}
  const touches = (slug: string) => all || changed.has(slug)
  // Resolve inside the per-desktop queue, even for jobs delayed by shared
  // Viking. Release before auth/recycle: startup may itself trigger fan-out.
  if (!vikingOnly) await serialized(userId, async () => {
    if (all) {
      try {
        applied.instructions = await syncAgentInstructions(userId, teamMode(db))
      } catch {
        applied.instructionsError = true
      }
    }
    const image = resolveImageProvider(db, userId)
    if (all || (image && touches(imageVaultSlug(image.value.provider)))) {
      try {
        applied.image = await syncImageAuth(
          userId,
          image?.value.apiKey
            ? {
                provider: image.value.provider,
                accountId: image.value.accountId,
                token: image.value.apiKey,
                model: image.value.model,
              }
            : null,
        )
      } catch {
        applied.imageError = true
      }
    }
    const video = resolveVideoProvider(db, userId)
    if (all || (video && touches(videoVaultSlug(video.value.provider)))) {
      try {
        applied.video = await syncVideoAuth(
          userId,
          video?.value.apiKey
            ? {
                provider: video.value.provider,
                accountId: video.value.accountId,
                token: video.value.apiKey,
                model: video.value.model,
              }
            : null,
        )
      } catch {
        applied.videoError = true
      }
    }
    const model3d = resolveModel3dProvider(db, userId)
    if (all || (model3d && touches(model3dVaultSlug(model3d.value.provider)))) {
      try {
        applied.model3d = await syncModel3dAuth(
          userId,
          model3d?.value.apiKey
            ? {
                provider: model3d.value.provider,
                accountId: model3d.value.accountId,
                token: model3d.value.apiKey,
                model: model3d.value.model,
              }
            : null,
        )
      } catch {
        applied.model3dError = true
      }
    }
    const system1 = resolveSystem1(db, userId)
    if (all || (system1 && touches(system1VaultSlug(system1.value.provider)))) {
      const usable = system1 && (system1.value.apiKey || !system1ProviderById(system1.value.provider)?.keyRequired)
      try {
        applied.system1 = await syncSystem1(
          userId,
          usable ? system1.value : null,
        )
      } catch {
        applied.system1Error = true
      }
    }
    const watchdog = resolveWatchdogConfig(db, userId)
    const watchdogSpec = watchdogProviderById(watchdog.value.provider)
    if (all || (watchdogSpec && touches(watchdogSpec.vaultSlug))) {
      try {
        applied.watchdog = await syncWatchdogConfig(
          userId,
          watchdogContainerPayload(watchdog.value),
        )
      } catch {
        applied.watchdogError = true
      }
    }
  })
  if (!vikingOnly) {
    const chatSlugs = chatVaultSlugs().filter((slug) => touches(slug))
    if (all || pushOpencodeAuth || chatSlugs.length || touches("openai")) {
      try {
        const appliedAuth = await pushTeamOpencodeAuth(db, userId, hub)
        if (appliedAuth?.blocked) applied.opencodeAuthError = true
        if (appliedAuth?.changed.length || appliedAuth?.brokerConfigChanged) applied.opencodeAuth = true
      } catch {
        applied.opencodeAuthError = true
      }
      if (!openaiOauthBrokerActive(db)) {
        try {
          const cleaned = await cleanupOpenAiBrokerForUser(db, userId, hub)
          if (cleaned) applied.openaiBrokerCleaned = true
        } catch {
          applied.openaiBrokerError = true
        }
      }
    }
  }
  const wantSharedViking = sharedVikingActive(db)
  if (running && (all || vikingOnly)) {
    const desktop = db.desktop(userId)
    if (desktop) {
      const currentShared = await desktopUsesSharedViking(userId).catch(
        () => null,
      )
      const desiredMounts = resolveUserSharedProjectMounts(db, userId)
      const currentMounts = await desktopSharedProjectMounts(userId).catch(
        () => null,
      )
      const vikingModeChanged =
        currentShared !== null && currentShared !== wantSharedViking
      if (currentShared === null || (all && currentMounts === null)) applied.inspectionError = true
      const mountsChanged =
        all &&
        currentMounts !== null &&
        !sharedProjectMountsMatch(currentMounts, desiredMounts)
      if (vikingModeChanged || mountsChanged) {
        if (vikingModeChanged && wantSharedViking && sharedVikingFailed) {
          applied.vikingSwitchSkipped = "shared_viking_failed"
        } else {
          const busy = await desktopBusy(userId, desktop).catch(() => true)
          if (busy) {
            applied.vikingSwitchPending = true
          } else {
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
                desiredMounts,
                auth.mode,
                db,
              )
              applied.vikingSwitched = true
              hub?.emit(userId, { type: "projects.changed" })
            } catch {
              applied.vikingSwitchError = true
            }
          }
        }
      }
    }
  }
  const viking = resolveVikingProvider(db, userId)
  const vikingSlugs = viking
    ? [
        vikingEmbedVaultSlug(viking.value.embedProvider),
        viking.value.vlmSource === "opencode"
          ? (OPENCODE_VLM_PROVIDERS[viking.value.vlmProvider.trim()]
              ?.vaultSlug ?? "")
          : "",
      ].filter(Boolean)
    : []
  if (
    running && !wantSharedViking &&
    viking &&
    (all ||
      vikingOnly ||
      (pushOpencodeAuth && viking.value.vlmSource === "opencode") ||
      vikingSlugs.some((slug) => touches(slug)))
  ) {
    const desktop = db.desktop(userId)
    if (desktop) {
      try {
        const auth = resolveDesktopProviders(db, userId)
        applied.viking = await syncViking(
          userId,
          desktop,
          auth.viking,
          auth.chatKeys,
          auth.teamOpencodeAuth,
          db,
        )
      } catch {
        applied.vikingError = true
      }
    }
  }
  return applied
}

function isBrokerOpenAiEntry(
  db: Db,
  entry: unknown,
  adminLlmToken?: string,
): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  const record = entry as { type?: unknown; key?: unknown }
  if (record.type !== "api" || typeof record.key !== "string" || !record.key) {
    return false
  }
  if (adminLlmToken && record.key === adminLlmToken) return true
  return (
    typeof db.userIdByLlmToken === "function" &&
    db.userIdByLlmToken(record.key) !== null
  )
}

export function stripBrokerOpenAiEntries(
  db: Db,
  captured: Record<string, unknown>,
  adminLlmToken?: string,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(captured).filter(([, entry]) =>
    !isBrokerOpenAiEntry(db, entry, adminLlmToken)))
}

const ownerKey = "team_openai_oauth_owner"
const captureVersion = new WeakMap<Db, symbol>()
export function invalidateTeamCapture(db: Db) {
  const version = Symbol()
  captureVersion.set(db, version)
  return () => captureVersion.get(db) === version
}

export function ingestAdminOpenAiOauth(
  db: Db,
  captured: Record<string, unknown>,
  adminLlmToken?: string,
  adminId?: string,
): void {
  const oauth = extractOpenAiOauthEntry(captured)
  if (oauth) {
    setTeamOpenAiOauth(db, oauth)
    db.setSetting(ownerKey, adminId ?? "")
    db.setSetting("team_oauth_disconnected", "0")
    return
  }
  if (isBrokerOpenAiEntry(db, captured.openai, adminLlmToken)) {
    return
  }
  // If the admin explicitly replaced OpenAI with a direct non-broker API key
  // in OpenCode auth, deactivate the OAuth broker in favor of the API key.
  // Absent `captured.openai` (e.g. after admin personal OpenAI logout) never
  // clears managed team OAuth accounts — explicit team disconnect/delete does.
  if (
    captured.openai &&
    typeof captured.openai === "object" &&
    !Array.isArray(captured.openai) &&
    (captured.openai as { type?: unknown }).type === "api" &&
    getTeamOpenAiOauth(db) &&
    (!adminId || db.getSetting(ownerKey) === adminId) &&
    !db.getTeamKey?.("openai")?.apiKey
  ) {
    clearTeamOpenAiOauth(db)
  }
}

// Resolve desired state inside the queue, including on wake. Never hold this
// lock across a desktop start (its up hook also reconciles credentials).
const writers = new Map<string, Promise<unknown>>()
async function serialized<T>(id: string, work: () => Promise<T>) {
  const job = (writers.get(id) ?? Promise.resolve()).then(work, work)
  writers.set(id, job)
  try { return await job } finally { if (writers.get(id) === job) writers.delete(id) }
}

function ownsGrant(db: Db, id: string) {
  if (db.userById?.(id)?.role !== "admin") return false
  const owner = db.getSetting(ownerKey)
  return owner === id
}

export async function cleanupOpenAiBrokerForUser(db: Db, userId: string, hub?: EventHub) {
  return serialized(userId, () => cleanupBroker(db, userId, hub))
}

async function cleanupBroker(
  db: Db,
  userId: string,
  hub?: EventHub,
): Promise<boolean> {
  if (openaiOauthBrokerActive(db)) return false
  const desktop = db.desktop(userId)
  if (!desktop) return false
  const debt = `team_cleanup_restart:${userId}`
  const retry = db.getSetting(debt) === "1"
  db.setSetting(debt, "1")
  let authChanged = false
  if (desktop?.llmToken) {
    const removed = await removeBrokerOpenAiAuth(userId, desktop.llmToken)
    authChanged = removed
    if (teamMode(db) === "personal") {
      // Restore the user's own active personal OpenAI OAuth account (never
      // copy a team account onto a personal desktop).
      const restored = await restorePersonalOpenAiAfterBrokerCleanup(
        db,
        userId,
      ).catch(() => false)
      if (restored) authChanged = true
    }
  }
  const configChanged = await syncOpenAiBrokerConfig(userId, false)
  if (!configChanged && !authChanged && !retry) {
    db.setSetting(debt, "")
    return false
  }
  if (!pendingRestart(userId)) await restartOpencode(userId, { db, desktop, hub, strict: true })
  if (!pendingRestart(userId)) db.setSetting(debt, "")
  return true
}

// Freeze the pre-journal baseline once, before any replacement or first
// reconcile. Later saves are not evidence of what an old image installed.
const legacyKey = (id: string) => `team_auth_legacy:${id}`
export function stageLegacyTeamAuth(db: Db) {
  if (db.getSetting("team_auth_baseline_v1")) return
  if (teamMode(db) === "team") {
    const prior = Object.entries(getTeamOpencodeAuth(db)?.entries ?? {})
    for (const slug of chatVaultSlugs()) {
      const key = db.getTeamKey?.(slug)?.apiKey
      if (key) prior.push([slug, { type: "api", key }])
    }
    for (const user of db.listUsers()) {
      if (user.role !== "user" || !db.desktop(user.id)) continue
      const evidence = new Set<string>()
      for (const [provider, entry] of prior) {
        const key = (entry as {key?: unknown}).key
        if (typeof key !== "string" || !key || db.getUserKey(user.id, provider)?.apiKey === key) continue
        evidence.add(createHash("sha256").update(`${provider}\0${key}`).digest("hex"))
      }
      if (evidence.size) db.setSetting(legacyKey(user.id), JSON.stringify([...evidence]))
    }
  }
  db.setSetting("team_auth_baseline_v1", "1")
}

export async function pushTeamOpencodeAuth(db: Db, userId: string, hub?: EventHub) {
  return serialized(userId, () => reconcileAuth(db, userId, hub))
}

async function reconcileAuth(
  db: Db,
  userId: string,
  hub?: EventHub,
): Promise<{changed: string[]; blocked?: boolean; brokerConfigChanged?: boolean} | null> {
  const team = teamMode(db) === "team"
  const snapshot = team ? getTeamOpencodeAuth(db) : null
  const entries: Record<string, unknown> = { ...(snapshot?.entries ?? {}) }
  const keys = (team ? db.getTeamKey : db.getUserKey) ? resolveChatKeys(db, userId) : []
  if (team) {
    for (const {slug, key} of keys) entries[slug] = {type: "api", key}
  }
  const brokerActive = openaiOauthBrokerActive(db)
  const desktop = db.desktop(userId)
  if (Object.values(entries).some(entry => isBrokerOpenAiEntry(db, entry, desktop?.llmToken)))
    throw new Error("invalid shared credential")
  if (brokerActive && !desktop?.llmToken) throw new Error("missing broker binding")
  if (brokerActive && desktop?.llmToken) {
    entries.openai = { type: "api", key: desktop.llmToken }
  }
  const marker = `team_auth_managed:${userId}`
  stageLegacyTeamAuth(db)
  const pending = db.getSetting(legacyKey(userId))
  // Membership was established when the baseline was frozen. Promotion
  // neither transfers ownership of old copies nor expands that evidence.
  const legacy: string[] = pending ? JSON.parse(pending) : []
  if (pending && (!Array.isArray(legacy) || !legacy.length || legacy.some(h => typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h))))
    throw new Error("unresolved legacy ownership")
  // A personal vault entry may have been added while this desktop slept.
  const personalHashes = new Set((pending ? db.getUserKeys(userId) : []).map(({slug, apiKey}) =>
    createHash("sha256").update(`${slug}\0${apiKey}`).digest("hex")))
  const distributing = Object.keys(entries).length > 0
  const reconcile = distributing || db.getSetting(marker) === "1" || legacy.length > 0
  const debt = `team_auth_restart:${userId}`
  const retry = db.getSetting(debt) === "1"
  if (!desktop || (!retry && !reconcile && (team || !keys.length))) return null
  if (distributing) db.setSetting(marker, "1")
  // A lost helper receipt may mean the file changed. Retry the reload even
  // when the next verified reconciliation reports no file delta.
  db.setSetting(debt, "1")
  let configChanged = false
  // Never install a desktop bearer while OpenCode still targets a public URL.
  if (brokerActive) configChanged = await syncOpenAiBrokerConfig(userId, true)
  const grant = brokerActive && ownsGrant(db, userId)
    ? getTeamOpenAiOauth(db) : null
  const result = reconcile ? await syncOpencodeAuth(userId, entries,
    grant ? createHash("sha256").update(grant.refresh).digest("hex") : undefined,
    legacy.filter(hash => !personalHashes.has(hash))) : { changed: [] as string[] }
  if (pending && db.getSetting(legacyKey(userId)) === pending) db.setSetting(legacyKey(userId), "")
  if ((brokerActive && result.openaiBlocked) || (!brokerActive && team && hasDirectTeamOpenAiKey(db))) {
    configChanged = await syncOpenAiBrokerConfig(userId, false) || configChanged
  }
  if (!team && keys.length) {
    const hasPersonalOauth = Boolean(
      db.getActiveProviderOauthAccount(userId, "personal", "openai"),
    )
    const personal = await syncChatAuth(
      userId,
      basic(desktop.opencodePassword).authorization,
      keys.filter(({ slug }) => !hasPersonalOauth || slug !== "openai"),
    )
    result.changed.push(...personal.changed)
  }
  if (result.changed.length > 0 || configChanged || retry) {
    if (!pendingRestart(userId)) await restartOpencode(userId, { db, desktop, hub, strict: true })
  }
  if (!pendingRestart(userId)) db.setSetting(debt, "")
  if (reconcile && !distributing) db.setSetting(marker, "0")
  return configChanged || retry ? { ...result, brokerConfigChanged: true } : result
}

export async function captureAdminOpenAiOauthIfNeeded(
  db: Db,
  adminUserId: string,
): Promise<boolean> {
  if (teamMode(db) !== "team") return false
  if (getTeamOpenAiOauth(db) || hasDirectTeamOpenAiKey(db)) return false
  if (db.getSetting("team_oauth_disconnected") === "1") return false
  if (
    db.getSetting(`provider_accounts_managed:${TEAM_OWNER_USER_ID}:openai`) ===
    "1"
  ) {
    return false
  }
  const version = captureVersion.get(db)
  const captured = await captureOpencodeAuth(adminUserId).catch(() => null)
  if (!captured || version !== captureVersion.get(db) || teamMode(db) !== "team" ||
      getTeamOpenAiOauth(db) || hasDirectTeamOpenAiKey(db)) return false
  const oauth = extractOpenAiOauthEntry(captured)
  if (!oauth) return false
  setTeamOpenAiOauth(db, oauth)
  db.setSetting(ownerKey, adminUserId)
  return true
}

export async function disconnectTeamOpenAiOauth(db: Db, hub?: EventHub) {
  invalidateTeamCapture(db)
  db.setSetting("team_oauth_disconnected", "1")
  clearTeamOpenAiOauth(db)
  const results = await applyTeamChange(db, hub, { opencodeAuth: true })
  return {
    openaiOauth: teamOpenAiOauthPublic(getTeamOpenAiOauth(db)),
    ...teamReceipt(results),
  }
}

export async function refreshTeamOpencodeAuth(
  db: Db,
  adminUserId: string,
  hub?: EventHub,
  options?: { allowSleeping?: boolean; authorized?: () => boolean },
) {
  if (teamMode(db) !== "team") return null
  const current = invalidateTeamCapture(db)
  const authorized = options?.authorized
  const captured = await serialized(adminUserId, async () => {
    if (authorized && !authorized()) return null
    return captureOpencodeAuth(adminUserId, options)
  }).catch(() => null)
  if (
    !captured ||
    !current() ||
    teamMode(db) !== "team" ||
    (authorized && !authorized())
  )
    return null
  const adminDesktop = db.desktop(adminUserId)
  ingestAdminOpenAiOauth(db, captured, adminDesktop?.llmToken, adminUserId)
  const cleaned = stripBrokerOpenAiEntries(db, captured, adminDesktop?.llmToken)
  for (const {slug, key} of typeof db.getTeamKey === "function" ? resolveChatKeys(db, adminUserId) : []) {
    if ((cleaned[slug] as {key?: unknown})?.key === key) delete cleaned[slug]
  }
  stageLegacyTeamAuth(db)
  const snapshot = setTeamOpencodeAuth(db, cleaned)
  const results = await applyTeamChange(db, hub, { opencodeAuth: true })
  return {
    ...teamOpencodeAuthPublic(snapshot),
    openaiOauth: teamOpenAiOauthPublic(getTeamOpenAiOauth(db)),
    ...teamReceipt(results),
  }
}

export async function applyTeamChange(
  db: Db,
  hub: EventHub | undefined,
  opts: TeamApplyOptions = {},
): Promise<TeamApplyResult[]> {
  const changed = new Set(opts.slugs ?? [])
  const all = opts.configChanged === true
  const vikingOnly = opts.vikingOnly === true
  let sharedVikingFailed = opts.sharedVikingFailed === true
  if (
    !opts.skipSharedViking &&
    (all || vikingOnly || opts.opencodeAuth || changed.size > 0)
  ) {
    await syncManagedSharedViking(db).catch(() => {
      sharedVikingFailed = true
    })
  }
  const targets = db
    .listUsers()
    .filter((user) => !user.disabled && db.desktop(user.id))
  const results = await Promise.all(
    targets.map(async (user): Promise<TeamApplyResult> => {
      const outcome = (status: TeamApplyResult["status"]): TeamApplyResult => ({
        userId: user.id, status, ok: status === "applied" || status === "unchanged",
        ...(status === "failed" ? {error: "apply_failed"} : {}),
      })
      try {
        // Passive sync helpers independently check container liveness. Allow
        // them during startup (including the admin's OAuth capture hook), but
        // never recycle a sleeping/starting desktop or count it as applied.
        const phase = await desktopPhase(user.id)
        if (phase === "sleeping") return outcome("pending")
        const running = phase === "running"
        const applied = await applyTeamChangeForUser(
          db,
          user.id,
          changed,
          all,
          hub,
          opts.opencodeAuth === true,
          vikingOnly,
          sharedVikingFailed,
          running,
        )
        if (!running || await desktopPhase(user.id) !== "running") return outcome("pending")
        if (sharedVikingFailed || Object.keys(applied).some(k => /Error$|Skipped$/.test(k))) return outcome("failed")
        if (pendingRestart(user.id) || applied.vikingSwitchPending ||
          Object.entries(applied).some(([k,v]) => k !== "viking" && v === false)) return outcome("pending")
        return outcome(Object.values(applied).some(Boolean) ? "applied" : "unchanged")
      } catch {
        return outcome("failed")
      }
    }),
  )
  if (sharedVikingFailed) sharedFailures.add(results)
  return results
}

export function teamKeysPublic(db: Db) {
  return db.getTeamKeys().map((key) => ({
    slug: key.slug,
    hasKey: key.apiKey !== "",
  }))
}
