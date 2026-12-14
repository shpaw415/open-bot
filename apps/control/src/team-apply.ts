import type { Db } from "@open-bot/db"
import {
  type ChatKeyEntry,
  captureOpencodeAuth,
  desktopBusy,
  desktopSharedProjectMounts,
  desktopUsesSharedViking,
  removeBrokerOpenAiAuth,
  restartOpencode,
  restoreOpenAiOauthAuth,
  startDesktop,
  stopDesktop,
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
  applied?: Record<string, unknown>
  error?: string
}

const softError = (message: string, marker: string) => message.includes(marker)

async function applyTeamChangeForUser(
  db: Db,
  userId: string,
  changed: Set<string>,
  all: boolean,
  hub: EventHub | undefined,
  pushOpencodeAuth: boolean,
  vikingOnly = false,
  sharedVikingFailed = false,
): Promise<Record<string, unknown>> {
  const applied: Record<string, unknown> = {}
  const touches = (slug: string) => all || changed.has(slug)
  if (!vikingOnly) {
    const image = resolveImageProvider(db, userId)
    if (image && touches(imageVaultSlug(image.value.provider))) {
      try {
        applied.image = await syncImageAuth(
          userId,
          image.value.apiKey
            ? {
                provider: image.value.provider,
                accountId: image.value.accountId,
                token: image.value.apiKey,
                model: image.value.model,
              }
            : null,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!softError(message, "missing cf-ai setup")) {
          applied.imageError = message
          console.error(`team apply image ${userId}: ${message}`)
        }
      }
    }
    const video = resolveVideoProvider(db, userId)
    if (video && touches(videoVaultSlug(video.value.provider))) {
      try {
        applied.video = await syncVideoAuth(
          userId,
          video.value.apiKey
            ? {
                provider: video.value.provider,
                accountId: video.value.accountId,
                token: video.value.apiKey,
                model: video.value.model,
              }
            : null,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!softError(message, "missing video setup")) {
          applied.videoError = message
          console.error(`team apply video ${userId}: ${message}`)
        }
      }
    }
    const model3d = resolveModel3dProvider(db, userId)
    if (model3d && touches(model3dVaultSlug(model3d.value.provider))) {
      try {
        applied.model3d = await syncModel3dAuth(
          userId,
          model3d.value.apiKey
            ? {
                provider: model3d.value.provider,
                accountId: model3d.value.accountId,
                token: model3d.value.apiKey,
                model: model3d.value.model,
              }
            : null,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!softError(message, "missing model3d setup")) {
          applied.model3dError = message
          console.error(`team apply model3d ${userId}: ${message}`)
        }
      }
    }
    const system1 = resolveSystem1(db, userId)
    if (system1 && touches(system1VaultSlug(system1.value.provider))) {
      const spec = system1ProviderById(system1.value.provider)
      const usable = Boolean(system1.value.apiKey) || !spec?.keyRequired
      try {
        applied.system1 = await syncSystem1(
          userId,
          usable ? system1.value : null,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!softError(message, "missing system1 setup")) {
          applied.system1Error = message
          console.error(`team apply system1 ${userId}: ${message}`)
        }
      }
    }
    const watchdog = resolveWatchdogConfig(db, userId)
    const watchdogSpec = watchdogProviderById(watchdog.value.provider)
    if (watchdogSpec && touches(watchdogSpec.vaultSlug)) {
      try {
        applied.watchdog = await syncWatchdogConfig(
          userId,
          watchdogContainerPayload(watchdog.value),
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!softError(message, "missing watchdog setup")) {
          applied.watchdogError = message
          console.error(`team apply watchdog ${userId}: ${message}`)
        }
      }
    }
    const chatSlugs = chatVaultSlugs().filter((slug) => touches(slug))
    if (chatSlugs.length > 0) {
      const desktop = db.desktop(userId)
      if (desktop) {
        const keys = new Map(
          resolveChatKeys(db, userId).map((item) => [item.slug, item.key]),
        )
        const entries: ChatKeyEntry[] = []
        const revoke: ChatKeyEntry[] = []
        for (const slug of chatSlugs) {
          const key = keys.get(slug) ?? ""
          if (key) entries.push({ slug, key })
          else revoke.push({ slug, key: "" })
        }
        try {
          const chat = await syncChatAuth(
            userId,
            basic(desktop.opencodePassword).authorization,
            entries,
            revoke,
          )
          applied.chat = chat
          if (chat.applied) await restartOpencode(userId, { db, desktop, hub })
        } catch (error) {
          const message = error instanceof Error ? error.message : ""
          if (!softError(message, "missing chat setup")) {
            applied.chatError = message
            console.error(`team apply chat ${userId}: ${message}`)
          }
        }
      }
    }
    if (all || pushOpencodeAuth || touches("openai")) {
      try {
        const appliedAuth = await pushTeamOpencodeAuth(db, userId, hub)
        if (appliedAuth) applied.opencodeAuth = appliedAuth
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!softError(message, "missing opencode auth setup")) {
          applied.opencodeAuthError = message
          console.error(`team apply opencode auth ${userId}: ${message}`)
        }
      }
      if (!openaiOauthBrokerActive(db)) {
        try {
          const cleaned = await cleanupOpenAiBrokerForUser(db, userId, hub)
          if (cleaned) applied.openaiBrokerCleaned = true
        } catch (error) {
          const message = error instanceof Error ? error.message : ""
          applied.openaiBrokerError = message
          console.error(
            `team apply openai broker cleanup ${userId}: ${message}`,
          )
        }
      }
    }
  }
  const wantSharedViking = sharedVikingActive(db)
  if (all || vikingOnly) {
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
              )
              applied.vikingSwitched = true
              hub?.emit(userId, { type: "projects.changed" })
            } catch (error) {
              applied.vikingSwitchError =
                error instanceof Error
                  ? error.message
                  : "desktop recycle failed"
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
    !wantSharedViking &&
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
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        applied.vikingError = message
        console.error(`team apply viking ${userId}: ${message}`)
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
  if (!isBrokerOpenAiEntry(db, captured.openai, adminLlmToken)) return captured
  const copy = { ...captured }
  delete copy.openai
  return copy
}

export function ingestAdminOpenAiOauth(
  db: Db,
  captured: Record<string, unknown>,
  adminLlmToken?: string,
): void {
  const oauth = extractOpenAiOauthEntry(captured)
  if (oauth) {
    setTeamOpenAiOauth(db, oauth)
    return
  }
  if (isBrokerOpenAiEntry(db, captured.openai, adminLlmToken)) {
    return
  }
  if (getTeamOpenAiOauth(db)) {
    clearTeamOpenAiOauth(db)
  }
}

export async function cleanupOpenAiBrokerForUser(
  db: Db,
  userId: string,
  hub?: EventHub,
): Promise<boolean> {
  const desktop = db.desktop(userId)
  const configChanged = await syncOpenAiBrokerConfig(userId, false)
  let authChanged = false
  if (desktop?.llmToken) {
    const account = db.userById?.(userId)
    const savedOauth =
      teamMode(db) === "personal" && account?.role === "admin"
        ? getTeamOpenAiOauth(db)
        : null
    if (savedOauth) {
      const restored = await restoreOpenAiOauthAuth(
        userId,
        savedOauth,
        desktop.llmToken,
      )
      if (restored) {
        clearTeamOpenAiOauth(db)
        authChanged = true
      } else {
        authChanged = await removeBrokerOpenAiAuth(userId, desktop.llmToken)
      }
    } else {
      authChanged = await removeBrokerOpenAiAuth(userId, desktop.llmToken)
    }
  }
  if ((configChanged || authChanged) && desktop) {
    await restartOpencode(userId, { db, desktop, hub })
  }
  return configChanged || authChanged
}

export async function pushTeamOpencodeAuth(
  db: Db,
  userId: string,
  hub?: EventHub,
): Promise<Record<string, unknown> | null> {
  if (teamMode(db) !== "team") return null
  const snapshot = getTeamOpencodeAuth(db)
  const entries: Record<string, unknown> = { ...(snapshot?.entries ?? {}) }
  const brokerActive = openaiOauthBrokerActive(db)
  const desktop = db.desktop(userId)
  if (brokerActive && desktop?.llmToken) {
    entries.openai = { type: "api", key: desktop.llmToken }
  }
  if (Object.keys(entries).length === 0) return null
  let configChanged = false
  if (brokerActive) {
    configChanged = await syncOpenAiBrokerConfig(userId, true)
  } else if (hasDirectTeamOpenAiKey(db)) {
    configChanged = await syncOpenAiBrokerConfig(userId, false)
  }
  const result = await syncOpencodeAuth(userId, entries)
  if (result.changed.length > 0 || configChanged) {
    if (desktop) await restartOpencode(userId, { db, desktop, hub })
  }
  return configChanged ? { ...result, brokerConfigChanged: true } : result
}

export async function captureAdminOpenAiOauthIfNeeded(
  db: Db,
  adminUserId: string,
): Promise<boolean> {
  if (teamMode(db) !== "team") return false
  if (getTeamOpenAiOauth(db) || hasDirectTeamOpenAiKey(db)) return false
  const captured = await captureOpencodeAuth(adminUserId).catch(() => null)
  if (!captured) return false
  const oauth = extractOpenAiOauthEntry(captured)
  if (!oauth) return false
  setTeamOpenAiOauth(db, oauth)
  return true
}

export async function disconnectTeamOpenAiOauth(db: Db, hub?: EventHub) {
  clearTeamOpenAiOauth(db)
  const results = await applyTeamChange(db, hub, { opencodeAuth: true })
  return {
    openaiOauth: teamOpenAiOauthPublic(getTeamOpenAiOauth(db)),
    applied: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
  }
}

export async function refreshTeamOpencodeAuth(
  db: Db,
  adminUserId: string,
  hub?: EventHub,
) {
  if (teamMode(db) !== "team") return null
  const captured = await captureOpencodeAuth(adminUserId)
  if (!captured) return null
  const adminDesktop = db.desktop(adminUserId)
  ingestAdminOpenAiOauth(db, captured, adminDesktop?.llmToken)
  const cleaned = stripBrokerOpenAiEntries(db, captured, adminDesktop?.llmToken)
  const snapshot = setTeamOpencodeAuth(db, cleaned)
  const results = await applyTeamChange(db, hub, { opencodeAuth: true })
  return {
    ...teamOpencodeAuthPublic(snapshot),
    openaiOauth: teamOpenAiOauthPublic(getTeamOpenAiOauth(db)),
    applied: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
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
    await syncManagedSharedViking(db).catch((error: unknown) => {
      sharedVikingFailed = true
      console.error(
        `team apply shared viking: ${error instanceof Error ? error.message : error}`,
      )
    })
  }
  const targets = db
    .listUsers()
    .filter((user) => !user.disabled && db.desktop(user.id))
  return Promise.all(
    targets.map(async (user): Promise<TeamApplyResult> => {
      try {
        const applied = await applyTeamChangeForUser(
          db,
          user.id,
          changed,
          all,
          hub,
          opts.opencodeAuth === true,
          vikingOnly,
          sharedVikingFailed,
        )
        return { userId: user.id, ok: true, applied }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "team apply failed"
        console.error(`team apply ${user.id}: ${message}`)
        return { userId: user.id, ok: false, error: message }
      }
    }),
  )
}

export function teamKeysPublic(db: Db) {
  return db.getTeamKeys().map((key) => ({
    slug: key.slug,
    hasKey: key.apiKey !== "",
  }))
}
