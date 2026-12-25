// Control-plane multi-account OAuth profile orchestration:
// - Encrypted credential storage in ProtectedVault (never SQLite/backups)
// - Unified single-flight token refresh lock (shared with Team OpenAI broker)
// - Save-Before-Swap, cli-bridge switch fencing, non-blocking pending_drain
// - Active + standby quota polling (never wakes sleeping desktops)
// - Legacy adoption, boot reconciliation, and anti-resurrection guards

import type { Db } from "@open-bot/db"
import {
  DEFAULT_AGY_POLL_COOLDOWN_MS,
  DEFAULT_CLAUDE_POLL_COOLDOWN_MS,
  DEFAULT_CODEX_POLL_COOLDOWN_MS,
  DEFAULT_OPENAI_POLL_COOLDOWN_MS,
  RATE_LIMIT_BACKOFF_BASE_MS,
  RATE_LIMIT_BACKOFF_MAX_MS,
  SUBSCRIPTION_PROVIDER_LABELS,
  type SubscriptionUsageSnapshot,
} from "../cli-bridge/subscription-usage"
import {
  applyDesktopProviderOauth,
  captureDesktopProviderOauth,
  cleanupStaleOauthStagingDirs,
  clearDesktopProviderOauth,
  desktopBusy,
  desktopPhase,
  fenceCliBridgeProvider,
  readDesktopActiveAccountMarkers,
  refreshCliProviderModels,
  restartOpencode,
  syncCliAuth,
  syncVikingCodexAuth,
} from "../docker"
import type { EventHub } from "../events"
import { HttpError } from "../http-error"
import {
  type ProviderOauthVaultRecord,
  type ProtectedVault,
  protectedVault as defaultVault,
} from "../protected-vault"
import { teamMode } from "../team"
import {
  type CapturedDesktopBundle,
  type EphemeralAgyProbeFn,
  parseCapturedCredential,
  pollProviderAccountQuota,
  refreshProviderOauthRecord,
} from "./adapters"
import {
  type AccountSwitchResult,
  computeLimitingResetAt,
  deriveAccountStatus,
  isWindowReset,
  MAX_ACCOUNTS_PER_OWNER,
  MAX_ACCOUNTS_PER_PROVIDER,
  OAUTH_PROVIDER_IDS,
  type OauthAccountScope,
  type OauthProviderId,
  parseStoredUsage,
  type ProviderAccountErrorCode,
  type ProviderAccountSummary,
  sanitizeAccountLabel,
  snapshotToStoredUsage,
  TEAM_OWNER_USER_ID,
} from "./types"

const LEGACY_TEAM_OPENAI_KEY = "team_openai_oauth"
const STALE_AFTER_MS = 15 * 60_000
const DRAIN_MAX_MS = 10 * 60_000
const DRAIN_POLL_MS = 3_000
const HTTP_POLL_CONCURRENCY = 3

const managedSettingKey = (ownerId: string, provider: OauthProviderId) =>
  `provider_accounts_managed:${ownerId}:${provider}`
const pendingWipeKey = (userId: string, provider: OauthProviderId) =>
  `provider_pending_wipe:${userId}:${provider}`

export type TeamBrokerIntegrationHooks = {
  isTeamBrokerActive: (db: Db) => boolean
  invalidateCodexCatalog: (db: Db) => void
  applyTeamOpencodeAuth: (db: Db, hub?: EventHub) => Promise<void>
  syncSharedViking: (db: Db) => Promise<void>
}

let teamBrokerHooks: TeamBrokerIntegrationHooks = {
  isTeamBrokerActive: (db) => {
    if (teamMode(db) !== "team") return false
    if (typeof db.getTeamKey === "function" && db.getTeamKey("openai")?.apiKey)
      return false
    return (
      db.getActiveProviderOauthAccount(
        TEAM_OWNER_USER_ID,
        "team",
        "openai",
      ) !== null
    )
  },
  invalidateCodexCatalog: () => {},
  applyTeamOpencodeAuth: async () => {},
  syncSharedViking: async () => {},
}

export function configureProviderAccountTeamHooks(
  hooks: Partial<TeamBrokerIntegrationHooks>,
): void {
  teamBrokerHooks = { ...teamBrokerHooks, ...hooks }
}

export type ActiveAccountAlertHook = (
  db: Db,
  row: {
    id: string
    userId: string
    scope: OauthAccountScope
    provider: OauthProviderId
    label: string
    active: boolean
  },
  snapshot: SubscriptionUsageSnapshot,
  hub: EventHub | undefined,
  now: number,
) => void

let activeAccountAlertHook: ActiveAccountAlertHook | null = null

export function configureProviderAccountAlertHook(
  hook: ActiveAccountAlertHook | null,
): void {
  activeAccountAlertHook = hook
}

export type ProviderAccountDeps = {
  vault?: ProtectedVault
  now?: () => number
  fetchImpl?: typeof fetch
  openaiIssuer?: string
  claudeTokenUrl?: string
  whamEndpoint?: string
  claudeUsageEndpoint?: string
  agyProbe?: EphemeralAgyProbeFn
  desktopPhaseFn?: typeof desktopPhase
  desktopBusyFn?: typeof desktopBusy
  captureDesktopFn?: typeof captureDesktopProviderOauth
  applyDesktopFn?: typeof applyDesktopProviderOauth
  clearDesktopFn?: typeof clearDesktopProviderOauth
  cleanupStagingFn?: typeof cleanupStaleOauthStagingDirs
  readMarkersFn?: typeof readDesktopActiveAccountMarkers
  fenceBridgeFn?: typeof fenceCliBridgeProvider
  refreshModelsFn?: typeof refreshCliProviderModels
  syncCliAuthFn?: typeof syncCliAuth
  syncVikingCodexFn?: typeof syncVikingCodexAuth
  restartOpencodeFn?: typeof restartOpencode
  drainMaxMs?: number
  drainPollMs?: number
}

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
}

function ownerIdFor(userId: string, scope: OauthAccountScope): string {
  return scope === "team" ? TEAM_OWNER_USER_ID : userId
}

function emitAccountsChanged(
  db: Db,
  hub: EventHub | undefined,
  userId: string,
  scope: OauthAccountScope,
  includeModels = false,
): void {
  if (!hub) return
  if (scope === "team") {
    for (const u of db.listUsers()) {
      if (u.disabled) continue
      hub.emit(u.id, { type: "subscription.usage.changed" })
      if (u.role === "admin") {
        hub.emit(u.id, { type: "provider.accounts.changed" })
      }
    }
    return
  }
  hub.emit(userId, { type: "provider.accounts.changed" })
  hub.emit(userId, { type: "subscription.usage.changed" })
  if (includeModels) {
    hub.emit(userId, { type: "models.changed" })
  }
}

// ---- Single-Flight Refresh Lock & Per-(Owner,Scope,Provider) Mutex ---------

const inflightRefreshes = new Map<
  string,
  Promise<{ ok: true; record: ProviderOauthVaultRecord } | { ok: false; errorCode: ProviderAccountErrorCode }>
>()

const switchLocks = new Map<string, Promise<unknown>>()

async function withSwitchLock<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const prev = switchLocks.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(work)
  switchLocks.set(key, run)
  try {
    return await run
  } finally {
    if (switchLocks.get(key) === run) switchLocks.delete(key)
  }
}

type PendingSwitchEntry = {
  userId: string
  scope: OauthAccountScope
  provider: OauthProviderId
  targetAccountId: string
  version: number
  timer: ReturnType<typeof setTimeout> | null
}

const pendingSwitches = new Map<string, PendingSwitchEntry>()
let pendingSwitchCounter = 0

function pendingKey(
  userId: string,
  scope: OauthAccountScope,
  provider: OauthProviderId,
): string {
  return `${ownerIdFor(userId, scope)}:${scope}:${provider}`
}

export function getPendingSwitchesForUser(
  userId: string,
  includeTeam = false,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of pendingSwitches.values()) {
    if (entry.scope === "personal" && entry.userId === userId) {
      out[`personal:${entry.provider}`] = entry.targetAccountId
    } else if (includeTeam && entry.scope === "team") {
      out[`team:${entry.provider}`] = entry.targetAccountId
    }
  }
  return out
}

export function cancelPendingSwitchesForUser(userId: string): void {
  for (const [key, entry] of pendingSwitches.entries()) {
    if (entry.scope === "personal" && entry.userId === userId) {
      if (entry.timer) clearTimeout(entry.timer)
      pendingSwitches.delete(key)
    }
  }
}

export function cancelPendingSwitchForAccount(accountId: string): void {
  for (const [key, entry] of pendingSwitches.entries()) {
    if (entry.targetAccountId === accountId) {
      if (entry.timer) clearTimeout(entry.timer)
      pendingSwitches.delete(key)
    }
  }
}

export function resetProviderAccountRuntimeForTests(): void {
  for (const entry of pendingSwitches.values()) {
    if (entry.timer) clearTimeout(entry.timer)
  }
  pendingSwitches.clear()
  inflightRefreshes.clear()
  switchLocks.clear()
}

// ---- Safe Vault Read Helper (never throws HTTP 500 on missing/corrupt) -----

export function readVaultRecordSafe(
  db: Db,
  row: {
    id: string
    userId: string
    scope: OauthAccountScope
    provider: OauthProviderId
  },
  vault: ProtectedVault = defaultVault,
): ProviderOauthVaultRecord | null {
  try {
    const rec = vault.readOauthAccount(
      row.scope,
      row.userId,
      row.provider,
      row.id,
    )
    if (!rec) {
      db.updateProviderOauthAccountQuota(row.id, {
        status: "reauth_required",
        lastErrorCode: "reauth_required",
      })
      return null
    }
    return rec
  } catch {
    db.updateProviderOauthAccountQuota(row.id, {
      status: "reauth_required",
      lastErrorCode: "reauth_required",
    })
    return null
  }
}

// ---- Projection to Safe Summary --------------------------------------------

export type DbAccountRow = NonNullable<
  ReturnType<Db["getProviderOauthAccount"]>
>

export function toProviderAccountSummary(
  row: DbAccountRow,
  now = Date.now(),
): ProviderAccountSummary {
  const usage = parseStoredUsage(row.usageJson)
  const fiveHour = usage?.fiveHour ?? null
  const weekly = usage?.weekly ?? null
  const lastErrorCode = (row.lastErrorCode as ProviderAccountErrorCode | null) ?? null
  const status = deriveAccountStatus({
    fiveHour,
    weekly,
    lastErrorCode,
    backoffUntil: row.backoffUntil ?? null,
    now,
  })
  const weeklyRemainingPct = weekly
    ? isWindowReset(weekly, now)
      ? 100
      : weekly.remainingPercent
    : null
  const shortWindowRemainingPct = fiveHour
    ? isWindowReset(fiveHour, now)
      ? 100
      : fiveHour.remainingPercent
    : null
  const weeklyResetAt = weekly?.resetsAt ?? null
  const shortWindowResetAt = fiveHour?.resetsAt ?? null
  const resetAt = computeLimitingResetAt(fiveHour, weekly, now)
  const observedAt = usage?.observedAt ?? null
  const stale = !observedAt || now - observedAt > STALE_AFTER_MS

  return {
    accountId: row.id,
    label: row.label,
    provider: row.provider as OauthProviderId,
    scope: row.scope as OauthAccountScope,
    active: Boolean(row.active),
    planType: row.planType ?? null,
    accountHint: row.accountHint ?? null,
    weeklyRemainingPct,
    shortWindowRemainingPct,
    resetAt,
    weeklyResetAt,
    shortWindowResetAt,
    status,
    fiveHour,
    weekly,
    observedAt,
    stale,
    lastErrorCode,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt ?? null,
  }
}

export function accountSummaryToSnapshot(
  summary: ProviderAccountSummary,
  maskTeamLabel = false,
): SubscriptionUsageSnapshot | null {
  if (!summary.fiveHour && !summary.weekly) return null
  const genericLabel = SUBSCRIPTION_PROVIDER_LABELS[summary.provider]
  return {
    provider: summary.provider,
    label: maskTeamLabel ? genericLabel : genericLabel,
    scope: summary.scope,
    fiveHour: summary.fiveHour,
    weekly: summary.weekly,
    planType: summary.planType,
    observedAt: summary.observedAt ?? summary.createdAt,
    source: "poll",
    stale: summary.stale,
    ...(maskTeamLabel
      ? {}
      : {
          accountId: summary.accountId,
          accountLabel: summary.label,
        }),
  }
}

// ---- Eager Migration of Legacy Plaintext `app_settings.team_openai_oauth` --

export function migrateLegacyTeamOpenAiOauth(
  db: Db,
  vault: ProtectedVault = defaultVault,
  now = Date.now(),
): boolean {
  const raw = db.getSetting(LEGACY_TEAM_OPENAI_KEY)
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const access =
      typeof parsed?.access === "string" ? parsed.access.trim() : ""
    const refresh =
      typeof parsed?.refresh === "string" ? parsed.refresh.trim() : ""
    if (!access || !refresh) {
      db.setSetting(LEGACY_TEAM_OPENAI_KEY, "")
      return false
    }
    const expires =
      typeof parsed.expires === "number" && Number.isFinite(parsed.expires)
        ? parsed.expires
        : 0
    const accountId =
      typeof parsed.accountId === "string" && parsed.accountId.trim()
        ? parsed.accountId.trim()
        : undefined
    const parsedCred = parseCapturedCredential(
      "openai",
      {
        files: {},
        openaiEntry: {
          type: "oauth",
          access,
          refresh,
          expires,
          ...(accountId ? { accountId } : {}),
        },
      },
      now,
    )
    if (!parsedCred) {
      db.setSetting(LEGACY_TEAM_OPENAI_KEY, "")
      return false
    }
    const existing = db.findProviderOauthAccountByIdentity(
      TEAM_OWNER_USER_ID,
      "team",
      "openai",
      parsedCred.identityHash,
    )
    const id = existing?.id ?? crypto.randomUUID()
    const hasAnyActive =
      db.getActiveProviderOauthAccount(
        TEAM_OWNER_USER_ID,
        "team",
        "openai",
      ) !== null
    vault.writeOauthAccount(
      "team",
      TEAM_OWNER_USER_ID,
      "openai",
      id,
      parsedCred.record,
    )
    db.upsertProviderOauthAccount({
      id,
      userId: TEAM_OWNER_USER_ID,
      scope: "team",
      provider: "openai",
      label: existing?.label ?? "Default",
      accountHint: parsedCred.accountHint,
      identityHash: parsedCred.identityHash,
      planType: parsedCred.planType,
      active: existing ? existing.active : !hasAnyActive,
      revision: parsedCred.record.revision,
      status: existing?.status ?? "unknown",
      usageJson: existing?.usageJson ?? null,
      lastPollAt: existing?.lastPollAt ?? null,
      backoffUntil: null,
      lastErrorCode: null,
      createdAt: existing?.createdAt ?? (typeof parsed.capturedAt === "number" ? parsed.capturedAt : now),
      updatedAt: now,
      lastUsedAt: existing?.lastUsedAt ?? now,
    })
    db.setSetting(managedSettingKey(TEAM_OWNER_USER_ID, "openai"), "1")
    // Immediately retire plaintext token from SQLite so backups never capture it.
    db.setSetting(LEGACY_TEAM_OPENAI_KEY, "")
    return true
  } catch {
    return false
  }
}

// ---- Unified Single-Flight OAuth Refresh (Used by Broker & Quota Poller) ---

export async function getFreshProviderOauthRecord(
  db: Db,
  accountId: string,
  options: {
    vault?: ProtectedVault
    fetchImpl?: typeof fetch
    openaiIssuer?: string
    claudeTokenUrl?: string
    desktopPhaseFn?: typeof desktopPhase
    captureDesktopFn?: typeof captureDesktopProviderOauth
    applyDesktopFn?: typeof applyDesktopProviderOauth
    fenceBridgeFn?: typeof fenceCliBridgeProvider
    now?: () => number
    forceAfterAccess?: string
  } = {},
): Promise<
  | { ok: true; record: ProviderOauthVaultRecord; row: DbAccountRow }
  | { ok: false; errorCode: ProviderAccountErrorCode }
> {
  const vault = options.vault ?? defaultVault
  const nowFn = options.now ?? Date.now
  const row = db.getProviderOauthAccount(accountId)
  if (!row) return { ok: false, errorCode: "reauth_required" }
  const current = readVaultRecordSafe(db, row as Parameters<typeof readVaultRecordSafe>[1], vault)
  if (!current) return { ok: false, errorCode: "reauth_required" }

  const force =
    options.forceAfterAccess !== undefined &&
    current.oauth?.access === options.forceAfterAccess
  const expired =
    (row.provider === "openai" || row.provider === "codex") &&
    (!current.oauth?.expires || current.oauth.expires <= nowFn() + 60_000)
  const claudeExpired =
    row.provider === "claude-code" &&
    Boolean(current.oauth?.expires && current.oauth.expires <= nowFn() + 60_000)

  if (!force && !expired && !claudeExpired) {
    return { ok: true, record: current, row }
  }

  while (true) {
    const inflight = inflightRefreshes.get(accountId)
    if (inflight) {
      const awaited = await inflight
      if (
        !awaited.ok ||
        options.forceAfterAccess === undefined ||
        awaited.record.oauth?.access !== options.forceAfterAccess
      ) {
        const freshRow = db.getProviderOauthAccount(accountId) ?? row
        return awaited.ok
          ? { ok: true, record: awaited.record, row: freshRow }
          : awaited
      }
      // Loop back to re-check inflightRefreshes so only one waiter spawns
      // the follow-up forced refresh while concurrent waiters attach to it.
      continue
    }

    const run = (async () => {
      const latestRow = db.getProviderOauthAccount(accountId)
      if (!latestRow) {
        return { ok: false as const, errorCode: "reauth_required" as const }
      }
      const latest = readVaultRecordSafe(
        db,
        latestRow as Parameters<typeof readVaultRecordSafe>[1],
        vault,
      )
      if (!latest) {
        return { ok: false as const, errorCode: "reauth_required" as const }
      }
      const expectedRevision = latestRow.revision
      const stillForced =
        options.forceAfterAccess !== undefined &&
        latest.oauth?.access === options.forceAfterAccess

      // For an active personal account on a running desktop, check if the
      // desktop CLI already rotated the access token on disk before calling
      // the upstream OAuth token endpoint (prevents burning a single-use
      // refresh token out from under a live desktop session).
      if (
        !stillForced &&
        latestRow.scope === "personal" &&
        latestRow.active &&
        (latestRow.provider === "codex" ||
          latestRow.provider === "claude-code" ||
          latestRow.provider === "openai")
      ) {
        const phaseFn = options.desktopPhaseFn ?? desktopPhase
        const captureFn = options.captureDesktopFn ?? captureDesktopProviderOauth
        const isRunningDesktop =
          (await phaseFn(latestRow.userId).catch(() => "sleeping")) ===
          "running"
        if (isRunningDesktop) {
          const liveRaw = await captureFn(
            latestRow.userId,
            latestRow.provider as OauthProviderId,
          ).catch(() => null)
          const liveParsed = liveRaw
            ? parseCapturedCredential(
                latestRow.provider as OauthProviderId,
                liveRaw,
                nowFn(),
              )
            : null
          if (
            liveParsed &&
            liveParsed.identityHash === latestRow.identityHash &&
            liveParsed.record.oauth?.access &&
            liveParsed.record.oauth.expires &&
            liveParsed.record.oauth.expires > nowFn() + 60_000
          ) {
            const adoptedRecord: ProviderOauthVaultRecord = {
              ...liveParsed.record,
              revision: expectedRevision,
              updatedAt: nowFn(),
            }
            const checkRow = db.getProviderOauthAccount(accountId)
            if (!checkRow || checkRow.revision !== expectedRevision) {
              return { ok: false as const, errorCode: "reauth_required" as const }
            }
            vault.writeOauthAccount(
              latestRow.scope as OauthAccountScope,
              latestRow.userId,
              latestRow.provider as OauthProviderId,
              accountId,
              adoptedRecord,
            )
            db.updateProviderOauthAccountQuota(accountId, {
              lastErrorCode: null,
              updatedAt: nowFn(),
            })
            return { ok: true as const, record: adoptedRecord }
          }
        }
      }

      const refreshed = await refreshProviderOauthRecord(latest, {
        fetchImpl: options.fetchImpl,
        openaiIssuer: options.openaiIssuer,
        claudeTokenUrl: options.claudeTokenUrl,
        now: nowFn,
        force: stillForced,
      })
      if (!refreshed.ok) {
        if (refreshed.errorCode === "reauth_required") {
          const checkRow = db.getProviderOauthAccount(accountId)
          if (checkRow && checkRow.revision === expectedRevision) {
            db.updateProviderOauthAccountQuota(accountId, {
              status: "reauth_required",
              lastErrorCode: "reauth_required",
              updatedAt: nowFn(),
            })
          }
        }
        return refreshed
      }
      if (refreshed.rotated) {
        // Re-verify row existence and revision immediately before writing back
        // so a concurrent delete or reconnect can never be resurrected/clobbered.
        const checkRow = db.getProviderOauthAccount(accountId)
        if (!checkRow || checkRow.revision !== expectedRevision) {
          return { ok: false as const, errorCode: "reauth_required" as const }
        }
        const stableRecord: ProviderOauthVaultRecord = {
          ...refreshed.record,
          revision: expectedRevision,
        }
        vault.writeOauthAccount(
          checkRow.scope as OauthAccountScope,
          checkRow.userId,
          checkRow.provider as OauthProviderId,
          accountId,
          stableRecord,
        )
        // Intentionally preserve `row.revision` across routine OAuth token
        // refreshes so passive snapshots from the running desktop still match
        // the materialized active-accounts.json marker.
        db.updateProviderOauthAccountQuota(accountId, {
          lastErrorCode: null,
          updatedAt: nowFn(),
        })
        // If this is the active personal account on a running desktop, sync the
        // rotated refresh token back onto the desktop when idle so live CLIs do
        // not hold a revoked single-use refresh token.
        if (
          checkRow.scope === "personal" &&
          checkRow.active &&
          !(
            checkRow.provider === "openai" &&
            teamBrokerHooks.isTeamBrokerActive(db)
          )
        ) {
          const provider = checkRow.provider as OauthProviderId
          const phaseFn = options.desktopPhaseFn ?? desktopPhase
          const applyFn = options.applyDesktopFn ?? applyDesktopProviderOauth
          const fenceFn = options.fenceBridgeFn ?? fenceCliBridgeProvider
          const running =
            (await phaseFn(checkRow.userId).catch(() => "sleeping")) ===
            "running"
          if (running) {
            await withSwitchLock(
              pendingKey(checkRow.userId, "personal", provider),
              async () => {
                const stillActive = db.getProviderOauthAccount(accountId)
                if (
                  !stillActive ||
                  !stillActive.active ||
                  stillActive.revision !== expectedRevision
                ) {
                  return
                }
                if (provider !== "openai") {
                  const fence = await fenceFn(
                    checkRow.userId,
                    provider,
                    "begin",
                    false,
                  ).catch(() => ({ ok: false }))
                  if (!fence.ok) return
                  try {
                    await applyFn(checkRow.userId, provider, {
                      files: stableRecord.files,
                      ...(stableRecord.claudeOauthAccount
                        ? { claudeOauthAccount: stableRecord.claudeOauthAccount }
                        : {}),
                      marker: {
                        accountId: stillActive.id,
                        revision: stillActive.revision,
                      },
                      preserveCaches: true,
                    }).catch(() => false)
                  } finally {
                    await fenceFn(checkRow.userId, provider, "end").catch(
                      () => {},
                    )
                  }
                } else {
                  await applyFn(checkRow.userId, provider, {
                    files: stableRecord.files,
                    ...(stableRecord.openaiEntry
                      ? { openaiEntry: stableRecord.openaiEntry }
                      : {}),
                    marker: {
                      accountId: stillActive.id,
                      revision: stillActive.revision,
                    },
                    preserveCaches: true,
                  }).catch(() => false)
                }
              },
            ).catch(() => {})
          }
        }
        return { ok: true as const, record: stableRecord }
      }
      return { ok: true as const, record: refreshed.record }
    })()

    inflightRefreshes.set(accountId, run)
    try {
      const outcome = await run
      const freshRow = db.getProviderOauthAccount(accountId) ?? row
      return outcome.ok
        ? { ok: true, record: outcome.record, row: freshRow }
        : outcome
    } finally {
      if (inflightRefreshes.get(accountId) === run) {
        inflightRefreshes.delete(accountId)
      }
    }
  }
}

// ---- Active Team OpenAI Vault Accessors (For openai-oauth-broker.ts) -------

export function getActiveTeamOpenAiVaultToken(
  db: Db,
  vault: ProtectedVault = defaultVault,
): {
  accountId: string
  revision: string
  refresh: string
  access: string
  expires: number
  oauthAccountId?: string
  capturedAt: number
  refreshedAt?: number
} | null {
  migrateLegacyTeamOpenAiOauth(db, vault)
  const row = db.getActiveProviderOauthAccount(
    TEAM_OWNER_USER_ID,
    "team",
    "openai",
  )
  if (!row) return null
  const rec = readVaultRecordSafe(
    db,
    row as Parameters<typeof readVaultRecordSafe>[1],
    vault,
  )
  if (!rec?.oauth?.access || !rec.oauth.refresh) return null
  return {
    accountId: row.id,
    revision: row.revision,
    refresh: rec.oauth.refresh,
    access: rec.oauth.access,
    expires: rec.oauth.expires ?? 0,
    ...(rec.oauth.accountId ? { oauthAccountId: rec.oauth.accountId } : {}),
    capturedAt: row.createdAt,
    ...(rec.updatedAt !== row.createdAt ? { refreshedAt: rec.updatedAt } : {}),
  }
}

export function upsertTeamOpenAiOauthAccount(
  db: Db,
  token: {
    refresh: string
    access: string
    expires: number
    accountId?: string
    capturedAt?: number
  },
  options: {
    vault?: ProtectedVault
    label?: string
    activate?: boolean
    now?: number
  } = {},
): DbAccountRow | null {
  const vault = options.vault ?? defaultVault
  const now = options.now ?? Date.now()
  const parsed = parseCapturedCredential(
    "openai",
    {
      files: {},
      openaiEntry: {
        type: "oauth",
        refresh: token.refresh,
        access: token.access,
        expires: token.expires,
        ...(token.accountId ? { accountId: token.accountId } : {}),
      },
    },
    now,
  )
  if (!parsed) return null
  const existing = db.findProviderOauthAccountByIdentity(
    TEAM_OWNER_USER_ID,
    "team",
    "openai",
    parsed.identityHash,
  )
  const allTeam = db.listProviderOauthAccounts(TEAM_OWNER_USER_ID, {
    scope: "team",
    provider: "openai",
  })
  if (!existing && allTeam.length >= MAX_ACCOUNTS_PER_PROVIDER) {
    throw new HttpError(400, "maximum team accounts reached", "account_limit")
  }
  const id = existing?.id ?? crypto.randomUUID()
  const shouldActivate =
    options.activate ??
    (existing ? existing.active : allTeam.every((r) => !r.active))
  vault.writeOauthAccount(
    "team",
    TEAM_OWNER_USER_ID,
    "openai",
    id,
    parsed.record,
  )
  const label =
    sanitizeAccountLabel(options.label) ??
    existing?.label ??
    (allTeam.length === 0 ? "Default" : `Account ${allTeam.length + 1}`)
  const saved = db.upsertProviderOauthAccount({
    id,
    userId: TEAM_OWNER_USER_ID,
    scope: "team",
    provider: "openai",
    label,
    accountHint: parsed.accountHint,
    identityHash: parsed.identityHash,
    planType: parsed.planType,
    active: shouldActivate,
    revision: parsed.record.revision,
    status: existing?.status === "reauth_required" ? "unknown" : (existing?.status ?? "unknown"),
    usageJson: existing?.usageJson ?? null,
    lastPollAt: existing?.lastPollAt ?? null,
    backoffUntil: null,
    lastErrorCode: null,
    createdAt: existing?.createdAt ?? token.capturedAt ?? now,
    updatedAt: now,
    lastUsedAt: shouldActivate ? now : (existing?.lastUsedAt ?? null),
  })
  db.setSetting(managedSettingKey(TEAM_OWNER_USER_ID, "openai"), "1")
  db.setSetting(LEGACY_TEAM_OPENAI_KEY, "")
  if (shouldActivate) {
    db.setSetting("team_oauth_disconnected", "0")
    teamBrokerHooks.invalidateCodexCatalog(db)
  }
  return saved
}

export function clearActiveTeamOpenAiOauthAccounts(
  db: Db,
  now = Date.now(),
): void {
  db.clearActiveProviderOauthAccount(TEAM_OWNER_USER_ID, "team", "openai", now)
  db.setSetting(LEGACY_TEAM_OPENAI_KEY, "")
  db.setSetting("sub_usage_state:team", "")
  db.setSetting("sub_usage_latches:team", "")
  db.setSetting(managedSettingKey(TEAM_OWNER_USER_ID, "openai"), "1")
  teamBrokerHooks.invalidateCodexCatalog(db)
}

// ---- Legacy Adoption & Staged Login Capture --------------------------------

export async function adoptDesktopOauthAccounts(
  db: Db,
  userId: string,
  deps: ProviderAccountDeps = {},
): Promise<boolean> {
  const vault = deps.vault ?? defaultVault
  const now = (deps.now ?? Date.now)()
  const phaseFn = deps.desktopPhaseFn ?? desktopPhase
  const captureFn = deps.captureDesktopFn ?? captureDesktopProviderOauth
  const applyFn = deps.applyDesktopFn ?? applyDesktopProviderOauth
  if ((await phaseFn(userId).catch(() => "sleeping")) !== "running") {
    return false
  }
  let adopted = false
  for (const provider of OAUTH_PROVIDER_IDS) {
    if (
      provider === "openai" &&
      teamBrokerHooks.isTeamBrokerActive(db)
    ) {
      continue
    }
    if (db.getSetting(managedSettingKey(userId, provider)) === "1") continue
    const existing = db.listProviderOauthAccounts(userId, {
      scope: "personal",
      provider,
    })
    if (existing.length > 0) {
      db.setSetting(managedSettingKey(userId, provider), "1")
      continue
    }
    const raw = await captureFn(userId, provider).catch(() => null)
    if (!raw) continue
    const parsed = parseCapturedCredential(provider, raw, now)
    if (!parsed) continue
    const id = crypto.randomUUID()
    vault.writeOauthAccount("personal", userId, provider, id, parsed.record)
    // Non-PII default label ("Default") so plugins never read user email via label.
    db.upsertProviderOauthAccount({
      id,
      userId,
      scope: "personal",
      provider,
      label: "Default",
      accountHint: parsed.accountHint,
      identityHash: parsed.identityHash,
      planType: parsed.planType,
      active: true,
      revision: parsed.record.revision,
      status: "unknown",
      usageJson: null,
      lastPollAt: null,
      backoffUntil: null,
      lastErrorCode: null,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    })
    db.setSetting(managedSettingKey(userId, provider), "1")
    await applyFn(userId, provider, {
      files: parsed.record.files,
      ...(parsed.record.claudeOauthAccount
        ? { claudeOauthAccount: parsed.record.claudeOauthAccount }
        : {}),
      ...(parsed.record.openaiEntry
        ? { openaiEntry: parsed.record.openaiEntry }
        : {}),
      marker: { accountId: id, revision: parsed.record.revision },
      preserveCaches: true,
    }).catch(() => {})
    adopted = true
  }
  return adopted
}

export async function captureLegacyLoginIntoAccount(
  db: Db,
  userId: string,
  provider: OauthProviderId,
  hub?: EventHub,
  deps: ProviderAccountDeps = {},
): Promise<DbAccountRow | null> {
  if (provider === "openai" && teamBrokerHooks.isTeamBrokerActive(db)) {
    return null
  }
  const vault = deps.vault ?? defaultVault
  const now = (deps.now ?? Date.now)()
  const captureFn = deps.captureDesktopFn ?? captureDesktopProviderOauth
  const applyFn = deps.applyDesktopFn ?? applyDesktopProviderOauth
  const raw = await captureFn(userId, provider).catch(() => null)
  if (!raw) return null
  const parsed = parseCapturedCredential(provider, raw, now)
  if (!parsed) return null
  const existing = db.findProviderOauthAccountByIdentity(
    userId,
    "personal",
    provider,
    parsed.identityHash,
  )
  const list = db.listProviderOauthAccounts(userId, {
    scope: "personal",
    provider,
  })
  const id = existing?.id ?? crypto.randomUUID()
  const label =
    existing?.label ??
    (list.length === 0 ? "Default" : `Account ${list.length + 1}`)
  vault.writeOauthAccount("personal", userId, provider, id, parsed.record)
  const saved = db.upsertProviderOauthAccount({
    id,
    userId,
    scope: "personal",
    provider,
    label,
    accountHint: parsed.accountHint,
    identityHash: parsed.identityHash,
    planType: parsed.planType,
    active: true,
    revision: parsed.record.revision,
    status: existing?.status === "reauth_required" ? "unknown" : (existing?.status ?? "unknown"),
    usageJson: existing?.usageJson ?? null,
    lastPollAt: existing?.lastPollAt ?? null,
    backoffUntil: null,
    lastErrorCode: null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastUsedAt: now,
  })
  db.setSetting(managedSettingKey(userId, provider), "1")
  db.setSetting(pendingWipeKey(userId, provider), "")
  await applyFn(userId, provider, {
    files: parsed.record.files,
    ...(parsed.record.claudeOauthAccount
      ? { claudeOauthAccount: parsed.record.claudeOauthAccount }
      : {}),
    ...(parsed.record.openaiEntry
      ? { openaiEntry: parsed.record.openaiEntry }
      : {}),
    marker: { accountId: id, revision: parsed.record.revision },
    preserveCaches: true,
  }).catch(() => {})
  emitAccountsChanged(db, hub, userId, "personal")
  return saved
}

export async function captureAndStoreStagedLogin(
  db: Db,
  input: {
    userId: string
    scope: OauthAccountScope
    provider: OauthProviderId
    stagingHome: string
    label?: string | null
    replaceAccountId?: string | null
    activateOnSuccess?: boolean
  },
  hub?: EventHub,
  deps: ProviderAccountDeps = {},
): Promise<
  | { ok: true; account: ProviderAccountSummary; note?: string }
  | { ok: false; code: string; message: string }
> {
  const vault = deps.vault ?? defaultVault
  const now = (deps.now ?? Date.now)()
  const captureFn = deps.captureDesktopFn ?? captureDesktopProviderOauth
  const ownerId = ownerIdFor(input.userId, input.scope)

  if (input.scope === "team" && input.provider !== "openai") {
    return {
      ok: false,
      code: "invalid_scope",
      message: "Team scope is only supported for OpenAI OAuth.",
    }
  }

  let replaceTarget: DbAccountRow | null = null
  if (input.replaceAccountId) {
    replaceTarget = db.getProviderOauthAccount(input.replaceAccountId)
    if (
      !replaceTarget ||
      replaceTarget.userId !== ownerId ||
      replaceTarget.scope !== input.scope ||
      replaceTarget.provider !== input.provider
    ) {
      return {
        ok: false,
        code: "not_found",
        message: "Account to reconnect was not found.",
      }
    }
  }

  const captured = await captureFn(
    input.userId,
    input.provider,
    input.stagingHome,
  ).catch(() => null)
  if (!captured) {
    return {
      ok: false,
      code: "capture_failed",
      message: "Sign-in completed without producing valid OAuth credentials.",
    }
  }
  const parsed = parseCapturedCredential(input.provider, captured, now)
  if (!parsed) {
    return {
      ok: false,
      code: "invalid_credentials",
      message: "Captured OAuth credentials were invalid or incomplete.",
    }
  }

  const matchedByIdentity = db.findProviderOauthAccountByIdentity(
    ownerId,
    input.scope,
    input.provider,
    parsed.identityHash,
  )

  if (
    replaceTarget &&
    matchedByIdentity &&
    matchedByIdentity.id !== replaceTarget.id
  ) {
    return {
      ok: false,
      code: "identity_conflict",
      message:
        "You signed into a different account that is already saved. Sign in with the original account to reconnect it.",
    }
  }

  const allOwner = db.listProviderOauthAccounts(ownerId, {
    scope: input.scope,
  })
  const providerAccounts = allOwner.filter(
    (r) => r.provider === input.provider,
  )
  const targetRow = replaceTarget ?? matchedByIdentity

  if (!targetRow) {
    if (providerAccounts.length >= MAX_ACCOUNTS_PER_PROVIDER) {
      return {
        ok: false,
        code: "account_limit",
        message: `Maximum ${MAX_ACCOUNTS_PER_PROVIDER} accounts per provider reached.`,
      }
    }
    if (allOwner.length >= MAX_ACCOUNTS_PER_OWNER) {
      return {
        ok: false,
        code: "account_limit",
        message: `Maximum ${MAX_ACCOUNTS_PER_OWNER} saved accounts reached.`,
      }
    }
  }

  const id = targetRow?.id ?? crypto.randomUUID()
  const sanitized = sanitizeAccountLabel(input.label)
  const label =
    sanitized ??
    targetRow?.label ??
    (providerAccounts.length === 0
      ? "Default"
      : `Account ${providerAccounts.length + 1}`)

  const wasActiveTeam =
    input.scope === "team" && teamBrokerHooks.isTeamBrokerActive(db)
  const hasAnyActive = providerAccounts.some((r) => r.active)
  const wantsActivate =
    input.activateOnSuccess ??
    (targetRow ? Boolean(targetRow.active) : !hasAnyActive)

  vault.writeOauthAccount(
    input.scope,
    ownerId,
    input.provider,
    id,
    parsed.record,
  )

  // Save personal `openai` without activating/materializing while Team broker
  // owns `auth.json.openai` so we never trigger `openaiBlocked`.
  const personalOpenAiUnderTeamBroker =
    input.scope === "personal" &&
    input.provider === "openai" &&
    teamBrokerHooks.isTeamBrokerActive(db)

  const stored = db.upsertProviderOauthAccount({
    id,
    userId: ownerId,
    scope: input.scope,
    provider: input.provider,
    label,
    accountHint: parsed.accountHint,
    identityHash: parsed.identityHash,
    planType: parsed.planType ?? targetRow?.planType ?? null,
    active:
      personalOpenAiUnderTeamBroker
        ? false
        : targetRow
          ? Boolean(targetRow.active)
          : false,
    revision: parsed.record.revision,
    status: "unknown",
    usageJson: targetRow?.usageJson ?? null,
    lastPollAt: null,
    backoffUntil: null,
    lastErrorCode: null,
    createdAt: targetRow?.createdAt ?? now,
    updatedAt: now,
    lastUsedAt: targetRow?.lastUsedAt ?? null,
  })!
  db.setSetting(managedSettingKey(ownerId, input.provider), "1")

  let note: string | undefined
  if (personalOpenAiUnderTeamBroker) {
    note =
      "Saved personal OpenAI account — it will apply once the Team OpenAI broker is inactive."
  } else if (wantsActivate) {
    if (input.scope === "team") {
      db.setActiveProviderOauthAccount(
        TEAM_OWNER_USER_ID,
        "team",
        "openai",
        id,
        now,
      )
      db.setSetting("team_oauth_disconnected", "0")
      teamBrokerHooks.invalidateCodexCatalog(db)
      if (!wasActiveTeam) {
        await teamBrokerHooks.applyTeamOpencodeAuth(db, hub).catch(() => {})
      } else {
        await teamBrokerHooks.syncSharedViking(db).catch(() => {})
      }
    } else {
      const switched = await activateProviderAccount(
        db,
        {
          userId: input.userId,
          scope: "personal",
          accountId: id,
          force: false,
        },
        hub,
        deps,
      )
      note = switched.note
    }
  }

  // Trigger an immediate best-effort quota poll for the newly saved account.
  await pollSingleAccount(db, id, hub, { ...deps, force: true }).catch(() => {})
  const fresh = db.getProviderOauthAccount(id) ?? stored
  emitAccountsChanged(db, hub, input.userId, input.scope)
  return {
    ok: true,
    account: toProviderAccountSummary(fresh, now),
    ...(note ? { note } : {}),
  }
}

// ---- Safe 1-Click Account Switch & Non-Blocking `pending_drain` ------------

async function saveBeforeSwap(
  db: Db,
  userId: string,
  provider: OauthProviderId,
  outgoing: DbAccountRow,
  deps: ProviderAccountDeps,
): Promise<void> {
  const vault = deps.vault ?? defaultVault
  const captureFn = deps.captureDesktopFn ?? captureDesktopProviderOauth
  const now = (deps.now ?? Date.now)()
  const liveRaw = await captureFn(userId, provider).catch(() => null)
  if (!liveRaw) return
  const liveParsed = parseCapturedCredential(provider, liveRaw, now)
  if (!liveParsed) return
  // Strictly require exact identityHash match so a mismatched manual desktop
  // login can never clobber outgoing account A's vault slot.
  if (liveParsed.identityHash !== outgoing.identityHash) return
  const existing = readVaultRecordSafe(
    db,
    outgoing as Parameters<typeof readVaultRecordSafe>[1],
    vault,
  )
  // Never overwrite a strictly newer control-plane rotated OAuth token with an
  // older token that happened to remain on disk.
  if (
    existing?.oauth?.expires &&
    liveParsed.record.oauth?.expires &&
    liveParsed.record.oauth.expires <= existing.oauth.expires &&
    existing.oauth.access !== liveParsed.record.oauth.access
  ) {
    return
  }
  const unchanged =
    existing &&
    JSON.stringify(existing.files) === JSON.stringify(liveParsed.record.files) &&
    JSON.stringify(existing.openaiEntry ?? null) ===
      JSON.stringify(liveParsed.record.openaiEntry ?? null) &&
    JSON.stringify(existing.claudeOauthAccount ?? null) ===
      JSON.stringify(liveParsed.record.claudeOauthAccount ?? null)
  if (unchanged) return
  const preservedRecord: ProviderOauthVaultRecord = {
    ...liveParsed.record,
    revision: outgoing.revision,
  }
  vault.writeOauthAccount(
    "personal",
    userId,
    provider,
    outgoing.id,
    preservedRecord,
  )
  db.updateProviderOauthAccountQuota(outgoing.id, {
    accountHint: liveParsed.accountHint ?? outgoing.accountHint,
    planType: liveParsed.planType ?? outgoing.planType,
    updatedAt: now,
  })
}

async function commitDesktopMaterialization(
  db: Db,
  userId: string,
  targetRow: DbAccountRow,
  targetRecord: ProviderOauthVaultRecord,
  hub: EventHub | undefined,
  deps: ProviderAccountDeps,
): Promise<void> {
  const provider = targetRow.provider as OauthProviderId
  const applyFn = deps.applyDesktopFn ?? applyDesktopProviderOauth
  const refreshModelsFn = deps.refreshModelsFn ?? refreshCliProviderModels
  const syncCliFn = deps.syncCliAuthFn ?? syncCliAuth
  const syncVikingFn = deps.syncVikingCodexFn ?? syncVikingCodexAuth
  const restartFn = deps.restartOpencodeFn ?? restartOpencode

  const applied = await applyFn(userId, provider, {
    files: targetRecord.files,
    ...(targetRecord.claudeOauthAccount
      ? { claudeOauthAccount: targetRecord.claudeOauthAccount }
      : {}),
    ...(targetRecord.openaiEntry
      ? { openaiEntry: targetRecord.openaiEntry }
      : {}),
    marker: { accountId: targetRow.id, revision: targetRow.revision },
  })
  if (!applied) {
    throw new HttpError(
      502,
      "Could not materialize account credentials onto the desktop.",
      "materialize_failed",
    )
  }

  const desktop = db.desktop(userId)
  if (provider === "codex" || provider === "antigravity" || provider === "claude-code") {
    await refreshModelsFn(userId, provider).catch(() => false)
    if (desktop) {
      await syncCliFn(userId, basicAuth(desktop.opencodePassword)).catch(() => null)
    }
    if (desktop && (provider === "codex" || provider === "antigravity")) {
      await restartFn(userId, { db, desktop, hub }).catch(() => {})
    }
  } else if (provider === "openai") {
    await syncVikingFn(userId).catch(() => false)
    if (desktop) {
      await restartFn(userId, { db, desktop, hub }).catch(() => {})
    }
  }
}

function scheduleDeferredSwitch(
  db: Db,
  userId: string,
  provider: OauthProviderId,
  targetAccountId: string,
  hub: EventHub | undefined,
  deps: ProviderAccountDeps,
): void {
  const key = pendingKey(userId, "personal", provider)
  const existing = pendingSwitches.get(key)
  if (existing?.timer) clearTimeout(existing.timer)
  const version = ++pendingSwitchCounter
  const deadline = (deps.now ?? Date.now)() + (deps.drainMaxMs ?? DRAIN_MAX_MS)
  const pollMs = deps.drainPollMs ?? DRAIN_POLL_MS

  const entry: PendingSwitchEntry = {
    userId,
    scope: "personal",
    provider,
    targetAccountId,
    version,
    timer: null,
  }
  pendingSwitches.set(key, entry)

  const tick = () => {
    void (async () => {
      const current = pendingSwitches.get(key)
      if (!current || current.version !== version) return
      const user = db.userById(userId)
      if (!user || user.disabled) {
        pendingSwitches.delete(key)
        return
      }
      const target = db.getProviderOauthAccount(current.targetAccountId)
      if (
        !target ||
        target.userId !== userId ||
        target.scope !== "personal" ||
        target.provider !== provider
      ) {
        pendingSwitches.delete(key)
        return
      }

      const phaseFn = deps.desktopPhaseFn ?? desktopPhase
      const running =
        (await phaseFn(userId).catch(() => "sleeping")) === "running"
      if (!running) {
        await withSwitchLock(key, async () => {
          const check = pendingSwitches.get(key)
          if (!check || check.version !== version) return
          const freshUser = db.userById(userId)
          if (!freshUser || freshUser.disabled) {
            pendingSwitches.delete(key)
            return
          }
          const rec = readVaultRecordSafe(
            db,
            target as Parameters<typeof readVaultRecordSafe>[1],
            deps.vault ?? defaultVault,
          )
          pendingSwitches.delete(key)
          if (!rec) return
          db.setActiveProviderOauthAccount(
            userId,
            "personal",
            provider,
            target.id,
            (deps.now ?? Date.now)(),
          )
          db.setSetting(pendingWipeKey(userId, provider), "")
          emitAccountsChanged(db, hub, userId, "personal")
        })
        return
      }

      const forceNow = (deps.now ?? Date.now)() >= deadline
      const result = await activateProviderAccount(
        db,
        {
          userId,
          scope: "personal",
          accountId: current.targetAccountId,
          force: forceNow,
          expectedPendingVersion: version,
        },
        hub,
        deps,
      ).catch(() => null)
      if (!result || result.status !== "pending_drain") {
        if (pendingSwitches.get(key)?.version === version) {
          pendingSwitches.delete(key)
        }
        return
      }
      const still = pendingSwitches.get(key)
      if (still && still.version === version) {
        still.timer = setTimeout(tick, pollMs)
        still.timer.unref?.()
      }
    })()
  }

  entry.timer = setTimeout(tick, pollMs)
  entry.timer.unref?.()
}

export async function activateProviderAccount(
  db: Db,
  input: {
    userId: string
    scope: OauthAccountScope
    accountId: string
    force?: boolean
    expectedPendingVersion?: number
  },
  hub?: EventHub,
  deps: ProviderAccountDeps = {},
): Promise<AccountSwitchResult> {
  const vault = deps.vault ?? defaultVault
  const nowFn = deps.now ?? Date.now
  const ownerId = ownerIdFor(input.userId, input.scope)
  const initialRow = db.getProviderOauthAccount(input.accountId)
  if (
    !initialRow ||
    initialRow.userId !== ownerId ||
    initialRow.scope !== input.scope
  ) {
    throw new HttpError(404, "Account not found", "account_not_found")
  }
  const provider = initialRow.provider as OauthProviderId
  const key = pendingKey(input.userId, input.scope, provider)

  return withSwitchLock(key, async () => {
    if (
      input.expectedPendingVersion !== undefined &&
      pendingSwitches.get(key)?.version !== input.expectedPendingVersion
    ) {
      return {
        status: "completed" as const,
        account: toProviderAccountSummary(initialRow, nowFn()),
      }
    }

    const row = db.getProviderOauthAccount(input.accountId)
    if (!row || row.userId !== ownerId || row.scope !== input.scope) {
      throw new HttpError(404, "Account not found", "account_not_found")
    }
    const targetRecord = readVaultRecordSafe(
      db,
      row as Parameters<typeof readVaultRecordSafe>[1],
      vault,
    )
    if (!targetRecord) {
      throw new HttpError(
        409,
        "Account credentials must be reconnected before switching.",
        "reauth_required",
      )
    }

    // Team OpenAI broker path
    if (input.scope === "team") {
      if (provider !== "openai") {
        throw new HttpError(400, "Team scope supports OpenAI only", "invalid_scope")
      }
      const wasActive = teamBrokerHooks.isTeamBrokerActive(db)
      const activated = db.setActiveProviderOauthAccount(
        TEAM_OWNER_USER_ID,
        "team",
        "openai",
        row.id,
        nowFn(),
      )!
      db.setSetting("team_oauth_disconnected", "0")
      db.setSetting(managedSettingKey(TEAM_OWNER_USER_ID, "openai"), "1")
      teamBrokerHooks.invalidateCodexCatalog(db)
      if (!wasActive) {
        await teamBrokerHooks.applyTeamOpencodeAuth(db, hub).catch(() => {})
      } else {
        await teamBrokerHooks.syncSharedViking(db).catch(() => {})
      }
      emitAccountsChanged(db, hub, input.userId, "team")
      return {
        status: "completed" as const,
        account: toProviderAccountSummary(activated, nowFn()),
      }
    }

    // Block personal OpenAI activation while Team OpenAI broker owns auth.json.openai
    if (provider === "openai" && teamBrokerHooks.isTeamBrokerActive(db)) {
      throw new HttpError(
        409,
        "Personal OpenAI is paused while the Team OpenAI broker is active.",
        "team_broker_active",
      )
    }

    const phaseFn = deps.desktopPhaseFn ?? desktopPhase
    const running =
      (await phaseFn(input.userId).catch(() => "sleeping")) === "running"
    if (!running) {
      const existingPending = pendingSwitches.get(key)
      if (existingPending?.timer) clearTimeout(existingPending.timer)
      pendingSwitches.delete(key)
      const activated = db.setActiveProviderOauthAccount(
        input.userId,
        "personal",
        provider,
        row.id,
        nowFn(),
      )!
      db.setSetting(pendingWipeKey(input.userId, provider), "")
      emitAccountsChanged(db, hub, input.userId, "personal")
      return {
        status: "queued_for_boot" as const,
        account: toProviderAccountSummary(activated, nowFn()),
        note: "Switched — applies next time your desktop starts.",
      }
    }

    // Running desktop: check busy state & fence CLI provider turns
    const fenceFn = deps.fenceBridgeFn ?? fenceCliBridgeProvider
    const busyFn = deps.desktopBusyFn ?? desktopBusy
    let fenced = false

    if (provider === "openai") {
      const desktop = db.desktop(input.userId)
      const busy = !input.force && desktop ? await busyFn(input.userId, desktop) : false
      if (busy) {
        if (input.expectedPendingVersion === undefined) {
          scheduleDeferredSwitch(db, input.userId, provider, row.id, hub, deps)
          emitAccountsChanged(db, hub, input.userId, "personal")
        }
        return {
          status: "pending_drain" as const,
          account: toProviderAccountSummary(row, nowFn()),
          pendingSwitchAccountId: row.id,
          note: "Queued — switching once active chats finish.",
        }
      }
    } else {
      const fenceRes = await fenceFn(
        input.userId,
        provider,
        "begin",
        Boolean(input.force),
      )
      if (!fenceRes.ok) {
        if (fenceRes.busy) {
          if (input.expectedPendingVersion === undefined) {
            scheduleDeferredSwitch(
              db,
              input.userId,
              provider,
              row.id,
              hub,
              deps,
            )
            emitAccountsChanged(db, hub, input.userId, "personal")
          }
          return {
            status: "pending_drain" as const,
            account: toProviderAccountSummary(row, nowFn()),
            pendingSwitchAccountId: row.id,
            note: "Queued — switching once active chats finish.",
          }
        }
        if (!input.force) {
          throw new HttpError(
            503,
            "CLI bridge is temporarily unavailable; try switching again shortly.",
            "bridge_unavailable",
          )
        }
      } else {
        fenced = true
      }
    }

    try {
      const existingPending = pendingSwitches.get(key)
      if (existingPending?.timer) clearTimeout(existingPending.timer)
      pendingSwitches.delete(key)

      // Save-Before-Swap: preserve rotated refresh tokens from outgoing active account.
      const outgoing = db.getActiveProviderOauthAccount(
        input.userId,
        "personal",
        provider,
      )
      if (outgoing && outgoing.id !== row.id) {
        await saveBeforeSwap(db, input.userId, provider, outgoing, deps)
      }

      const activated = db.setActiveProviderOauthAccount(
        input.userId,
        "personal",
        provider,
        row.id,
        nowFn(),
      )!
      db.setSetting(pendingWipeKey(input.userId, provider), "")
      db.setSetting(managedSettingKey(input.userId, provider), "1")

      try {
        await commitDesktopMaterialization(
          db,
          input.userId,
          activated,
          targetRecord,
          hub,
          deps,
        )
      } catch (err) {
        // Roll back SQLite active flag if desktop materialization failed so DB
        // and desktop volume never diverge into split-brain state.
        if (outgoing && outgoing.id !== row.id) {
          db.setActiveProviderOauthAccount(
            input.userId,
            "personal",
            provider,
            outgoing.id,
            nowFn(),
          )
        } else if (!outgoing) {
          db.clearActiveProviderOauthAccount(
            input.userId,
            "personal",
            provider,
            nowFn(),
          )
        }
        throw err
      }
      emitAccountsChanged(db, hub, input.userId, "personal", true)
      return {
        status: "completed" as const,
        account: toProviderAccountSummary(activated, nowFn()),
      }
    } finally {
      if (fenced && provider !== "openai") {
        await fenceFn(input.userId, provider, "end").catch(() => {})
      }
    }
  })
}

// ---- Rename & Delete -------------------------------------------------------

export function renameProviderAccount(
  db: Db,
  input: {
    userId: string
    scope: OauthAccountScope
    accountId: string
    label: string
  },
  hub?: EventHub,
  now = Date.now(),
): ProviderAccountSummary {
  const clean = sanitizeAccountLabel(input.label)
  if (!clean) {
    throw new HttpError(
      400,
      "Label must be 1–64 valid characters.",
      "invalid_label",
    )
  }
  const ownerId = ownerIdFor(input.userId, input.scope)
  const updated = db.renameProviderOauthAccount(
    ownerId,
    input.scope,
    input.accountId,
    clean,
    now,
  )
  if (!updated) {
    throw new HttpError(404, "Account not found", "account_not_found")
  }
  emitAccountsChanged(db, hub, input.userId, input.scope)
  return toProviderAccountSummary(updated, now)
}

export async function deleteProviderAccount(
  db: Db,
  input: {
    userId: string
    scope: OauthAccountScope
    accountId: string
  },
  hub?: EventHub,
  deps: ProviderAccountDeps = {},
): Promise<{ deleted: true; wasActive: boolean }> {
  const vault = deps.vault ?? defaultVault
  const now = (deps.now ?? Date.now)()
  const ownerId = ownerIdFor(input.userId, input.scope)
  const row = db.getProviderOauthAccount(input.accountId)
  if (!row || row.userId !== ownerId || row.scope !== input.scope) {
    throw new HttpError(404, "Account not found", "account_not_found")
  }
  const provider = row.provider as OauthProviderId
  const key = pendingKey(input.userId, input.scope, provider)

  return withSwitchLock(key, async () => {
    const fresh = db.getProviderOauthAccount(input.accountId)
    if (!fresh || fresh.userId !== ownerId || fresh.scope !== input.scope) {
      throw new HttpError(404, "Account not found", "account_not_found")
    }
    cancelPendingSwitchForAccount(fresh.id)
    const wasActive = Boolean(fresh.active)
    vault.deleteOauthAccount(input.scope, ownerId, provider, fresh.id)
    db.deleteProviderOauthAccount(ownerId, input.scope, fresh.id)
    db.setSetting(managedSettingKey(ownerId, provider), "1")

    if (input.scope === "team") {
      if (wasActive) {
        db.setSetting("team_oauth_disconnected", "1")
        db.setSetting("sub_usage_state:team", "")
        db.setSetting("sub_usage_latches:team", "")
        teamBrokerHooks.invalidateCodexCatalog(db)
        await teamBrokerHooks.applyTeamOpencodeAuth(db, hub).catch(() => {})
      }
      emitAccountsChanged(db, hub, input.userId, "team")
      return { deleted: true as const, wasActive }
    }

    if (wasActive) {
      const phaseFn = deps.desktopPhaseFn ?? desktopPhase
      const clearFn = deps.clearDesktopFn ?? clearDesktopProviderOauth
      const syncCliFn = deps.syncCliAuthFn ?? syncCliAuth
      const restartFn = deps.restartOpencodeFn ?? restartOpencode
      const running =
        (await phaseFn(input.userId).catch(() => "sleeping")) === "running"
      if (running) {
        if (!(provider === "openai" && teamBrokerHooks.isTeamBrokerActive(db))) {
          await clearFn(input.userId, provider).catch(() => false)
          const desktop = db.desktop(input.userId)
          if (desktop) {
            if (provider !== "openai") {
              await syncCliFn(
                input.userId,
                basicAuth(desktop.opencodePassword),
              ).catch(() => null)
            }
            await restartFn(input.userId, { db, desktop, hub }).catch(() => {})
          }
        }
        db.setSetting(pendingWipeKey(input.userId, provider), "")
      } else {
        db.setSetting(pendingWipeKey(input.userId, provider), "1")
      }
    }

    emitAccountsChanged(db, hub, input.userId, "personal", wasActive)
    return { deleted: true as const, wasActive }
  })
}

// ---- Boot Reconciliation Hook (Called from docker.ts startDesktopInner) ----

export async function reconcileDesktopAccountsOnBoot(
  db: Db,
  userId: string,
  deps: ProviderAccountDeps = {},
): Promise<{ changed: boolean }> {
  const vault = deps.vault ?? defaultVault
  const clearFn = deps.clearDesktopFn ?? clearDesktopProviderOauth
  const applyFn = deps.applyDesktopFn ?? applyDesktopProviderOauth
  const cleanupStagingFn = deps.cleanupStagingFn ?? cleanupStaleOauthStagingDirs
  const readMarkersFn = deps.readMarkersFn ?? readDesktopActiveAccountMarkers
  const refreshModelsFn = deps.refreshModelsFn ?? refreshCliProviderModels
  let changed = false

  // 0. Clean any stale /tmp/ob-oauth-login-* staging dirs on warm starts.
  await cleanupStagingFn(userId).catch(() => {})

  // 1. Execute any pending wipes from active-account deletions while sleeping.
  for (const provider of OAUTH_PROVIDER_IDS) {
    if (db.getSetting(pendingWipeKey(userId, provider)) !== "1") continue
    if (provider === "openai" && teamBrokerHooks.isTeamBrokerActive(db)) {
      db.setSetting(pendingWipeKey(userId, provider), "")
      continue
    }
    if (await clearFn(userId, provider).catch(() => false)) {
      db.setSetting(pendingWipeKey(userId, provider), "")
      changed = true
    }
  }

  // 2. Reconcile active personal accounts against desktop volume markers.
  const markers: Record<
    string,
    { accountId: string; revision: string; hasCredentialFile?: boolean }
  > = await readMarkersFn(userId).catch(() => ({}))
  for (const provider of OAUTH_PROVIDER_IDS) {
    // Never write personal OpenAI into auth.json while Team broker is active.
    if (provider === "openai" && teamBrokerHooks.isTeamBrokerActive(db)) {
      continue
    }
    const active = db.getActiveProviderOauthAccount(
      userId,
      "personal",
      provider,
    )
    if (!active) continue
    const marker = markers[provider]
    if (
      marker &&
      marker.accountId === active.id &&
      marker.revision === active.revision &&
      marker.hasCredentialFile !== false
    ) {
      continue
    }
    const rec = readVaultRecordSafe(
      db,
      active as Parameters<typeof readVaultRecordSafe>[1],
      vault,
    )
    if (!rec) {
      // Missing vault key/blob (e.g., DB restored without protected-v1): mark
      // reauth_required without blindly wiping an unrelated live credential.
      continue
    }
    const ok = await applyFn(userId, provider, {
      files: rec.files,
      ...(rec.claudeOauthAccount
        ? { claudeOauthAccount: rec.claudeOauthAccount }
        : {}),
      ...(rec.openaiEntry ? { openaiEntry: rec.openaiEntry } : {}),
      marker: { accountId: active.id, revision: active.revision },
    }).catch(() => false)
    if (ok) {
      if (provider !== "openai") {
        await refreshModelsFn(userId, provider).catch(() => false)
      }
      changed = true
    }
  }

  // 3. First-time legacy adoption for any unmanaged providers on this desktop.
  await adoptDesktopOauthAccounts(db, userId, deps).catch(() => false)

  return { changed }
}

/** Called by `cleanupBroker` when switching `team -> personal` to restore active personal OpenAI. */
export async function restorePersonalOpenAiAfterBrokerCleanup(
  db: Db,
  userId: string,
  deps: ProviderAccountDeps = {},
): Promise<boolean> {
  const active = db.getActiveProviderOauthAccount(userId, "personal", "openai")
  if (!active) return false
  const rec = readVaultRecordSafe(
    db,
    active as Parameters<typeof readVaultRecordSafe>[1],
    deps.vault ?? defaultVault,
  )
  if (!rec?.openaiEntry) return false
  const applyFn = deps.applyDesktopFn ?? applyDesktopProviderOauth
  return applyFn(userId, "openai", {
    files: rec.files,
    openaiEntry: rec.openaiEntry,
    marker: { accountId: active.id, revision: active.revision },
  }).catch(() => false)
}

/** Sync personal logout (`POST /api/providers/logout`) with DB & desktop marker. */
export async function handleLegacyPersonalLogout(
  db: Db,
  userId: string,
  provider: OauthProviderId,
  hub?: EventHub,
  deps: ProviderAccountDeps = {},
): Promise<void> {
  const key = pendingKey(userId, "personal", provider)
  await withSwitchLock(key, async () => {
    const existing = pendingSwitches.get(key)
    if (existing?.timer) clearTimeout(existing.timer)
    pendingSwitches.delete(key)
    db.clearActiveProviderOauthAccount(
      userId,
      "personal",
      provider,
      (deps.now ?? Date.now)(),
    )
    db.setSetting(managedSettingKey(userId, provider), "1")
    const clearFn = deps.clearDesktopFn ?? clearDesktopProviderOauth
    await clearFn(userId, provider).catch(() => false)
    emitAccountsChanged(db, hub, userId, "personal")
  })
}

// ---- Active + Standby Quota Polling & Passive Attribution ------------------

function cooldownFor(
  provider: OauthProviderId,
  active: boolean,
  force: boolean,
): number {
  if (force) {
    if (provider === "claude-code") return 60_000
    if (provider === "antigravity") return 30_000
    return 15_000
  }
  if (provider === "claude-code") return DEFAULT_CLAUDE_POLL_COOLDOWN_MS
  if (provider === "antigravity") {
    return active ? DEFAULT_AGY_POLL_COOLDOWN_MS : 10 * 60_000
  }
  return active
    ? Math.min(DEFAULT_OPENAI_POLL_COOLDOWN_MS, DEFAULT_CODEX_POLL_COOLDOWN_MS)
    : 5 * 60_000
}

function nextBackoffMs(
  prevUntil: number | null | undefined,
  prevPollAt: number | null | undefined,
): number {
  const prevWindow =
    prevUntil && prevPollAt && prevUntil > prevPollAt
      ? prevUntil - prevPollAt
      : 0
  if (prevWindow <= 0) return RATE_LIMIT_BACKOFF_BASE_MS
  return Math.min(RATE_LIMIT_BACKOFF_MAX_MS, prevWindow * 2)
}

export async function pollSingleAccount(
  db: Db,
  accountId: string,
  hub?: EventHub,
  options: ProviderAccountDeps & { force?: boolean } = {},
): Promise<ProviderAccountSummary | null> {
  const vault = options.vault ?? defaultVault
  const nowFn = options.now ?? Date.now
  const now = nowFn()
  const row = db.getProviderOauthAccount(accountId)
  if (!row) return null
  if (row.scope === "team" && teamMode(db) !== "team") return null
  if (row.lastErrorCode === "reauth_required" && !options.force) {
    return toProviderAccountSummary(row, now)
  }
  if (row.backoffUntil && row.backoffUntil > now) {
    return toProviderAccountSummary(row, now)
  }
  const usage = parseStoredUsage(row.usageJson)
  const lastTouch = Math.max(row.lastPollAt ?? 0, usage?.observedAt ?? 0)
  const cooldown = cooldownFor(
    row.provider as OauthProviderId,
    Boolean(row.active),
    Boolean(options.force),
  )
  if (lastTouch > 0 && now - lastTouch < cooldown) {
    return toProviderAccountSummary(row, now)
  }

  // On a running desktop, cli-bridge already polls active personal Antigravity
  // directly inside the desktop container (avoiding redundant ephemeral Docker
  // probes and keeping rotated tokens in sync with the running desktop).
  if (
    row.provider === "antigravity" &&
    row.scope === "personal" &&
    row.active &&
    !options.agyProbe
  ) {
    const phaseFn = options.desktopPhaseFn ?? desktopPhase
    if ((await phaseFn(row.userId).catch(() => "sleeping")) === "running") {
      return toProviderAccountSummary(row, now)
    }
  }

  const prevBackoffUntil = row.backoffUntil
  const prevPollAt = row.lastPollAt
  const expectedRevision = row.revision
  db.updateProviderOauthAccountQuota(row.id, { lastPollAt: now, updatedAt: now })

  const fresh = await getFreshProviderOauthRecord(db, row.id, {
    vault,
    fetchImpl: options.fetchImpl,
    openaiIssuer: options.openaiIssuer,
    claudeTokenUrl: options.claudeTokenUrl,
    desktopPhaseFn: options.desktopPhaseFn,
    captureDesktopFn: options.captureDesktopFn,
    applyDesktopFn: options.applyDesktopFn,
    fenceBridgeFn: options.fenceBridgeFn,
    now: nowFn,
  })
  if (!fresh.ok) {
    const backoffUntil =
      fresh.errorCode === "rate_limited"
        ? now + nextBackoffMs(prevBackoffUntil, prevPollAt)
        : prevBackoffUntil ?? null
    const updated = db.updateProviderOauthAccountQuota(row.id, {
      status:
        fresh.errorCode === "reauth_required"
          ? "reauth_required"
          : fresh.errorCode === "rate_limited"
            ? "rate_limited"
            : "error",
      lastErrorCode: fresh.errorCode,
      backoffUntil,
      updatedAt: now,
    })
    if (updated) {
      emitAccountsChanged(
        db,
        hub,
        row.userId,
        row.scope as OauthAccountScope,
      )
      return toProviderAccountSummary(updated, now)
    }
    return null
  }

  // Serialize Antigravity ephemeral probes + rotated token writes under the
  // per-account single-flight lock so concurrent polls/switches never collide.
  const runPoll = async () => {
    let result = await pollProviderAccountQuota(fresh.record, {
      scope: row.scope as OauthAccountScope,
      fetchImpl: options.fetchImpl,
      whamEndpoint: options.whamEndpoint,
      claudeUsageEndpoint: options.claudeUsageEndpoint,
      agyProbe: options.agyProbe,
      now: nowFn,
    })

    // Retry once on 401 by forcing a single-flight OAuth token refresh.
    if (
      !result.ok &&
      result.reauthRequired &&
      fresh.record.oauth?.refresh &&
      fresh.record.oauth?.access
    ) {
      const retried = await getFreshProviderOauthRecord(db, row.id, {
        vault,
        fetchImpl: options.fetchImpl,
        openaiIssuer: options.openaiIssuer,
        claudeTokenUrl: options.claudeTokenUrl,
        desktopPhaseFn: options.desktopPhaseFn,
        captureDesktopFn: options.captureDesktopFn,
        applyDesktopFn: options.applyDesktopFn,
        fenceBridgeFn: options.fenceBridgeFn,
        now: nowFn,
        forceAfterAccess: fresh.record.oauth.access,
      })
      if (retried.ok) {
        result = await pollProviderAccountQuota(retried.record, {
          scope: row.scope as OauthAccountScope,
          fetchImpl: options.fetchImpl,
          whamEndpoint: options.whamEndpoint,
          claudeUsageEndpoint: options.claudeUsageEndpoint,
          agyProbe: options.agyProbe,
          now: nowFn,
        })
      }
    }

    // Always persist rotated Antigravity token files even if quota stdout
    // failed to parse, after re-verifying row existence + revision.
    if (result.updatedRecord) {
      const checkRow = db.getProviderOauthAccount(row.id)
      if (checkRow && checkRow.revision === expectedRevision) {
        const stableRecord: ProviderOauthVaultRecord = {
          ...result.updatedRecord,
          revision: expectedRevision,
        }
        vault.writeOauthAccount(
          checkRow.scope as OauthAccountScope,
          checkRow.userId,
          checkRow.provider as OauthProviderId,
          row.id,
          stableRecord,
        )
      }
    }
    return result
  }

  let polled: Awaited<ReturnType<typeof pollProviderAccountQuota>>
  if (row.provider === "antigravity") {
    while (inflightRefreshes.has(row.id)) {
      await inflightRefreshes.get(row.id)
    }
    let capturedResult: Awaited<ReturnType<typeof pollProviderAccountQuota>> = {
      ok: false,
      errorCode: "probe_unavailable",
    }
    const probeLock = (async () => {
      capturedResult = await runPoll()
      return {
        ok: true as const,
        record: capturedResult.updatedRecord ?? fresh.record,
      }
    })()
    inflightRefreshes.set(row.id, probeLock)
    try {
      await probeLock
    } finally {
      if (inflightRefreshes.get(row.id) === probeLock) {
        inflightRefreshes.delete(row.id)
      }
    }
    polled = capturedResult
  } else {
    polled = await runPoll()
  }

  if (!polled.ok) {
    const backoffUntil = polled.rateLimited
      ? now + nextBackoffMs(prevBackoffUntil, prevPollAt)
      : prevBackoffUntil ?? null
    const updated = db.updateProviderOauthAccountQuota(row.id, {
      status: polled.reauthRequired
        ? "reauth_required"
        : polled.rateLimited
          ? "rate_limited"
          : deriveAccountStatus({
              fiveHour: usage?.fiveHour ?? null,
              weekly: usage?.weekly ?? null,
              lastErrorCode: polled.errorCode,
              backoffUntil,
              now,
            }),
      lastErrorCode: polled.errorCode,
      backoffUntil,
      updatedAt: now,
    })
    if (updated) {
      emitAccountsChanged(db, hub, row.userId, row.scope as OauthAccountScope)
      return toProviderAccountSummary(updated, now)
    }
    return null
  }

  const nextUsage = snapshotToStoredUsage(polled.snapshot, usage)
  const nextStatus = deriveAccountStatus({
    fiveHour: nextUsage.fiveHour,
    weekly: nextUsage.weekly,
    lastErrorCode: null,
    backoffUntil: null,
    now,
  })
  const updated = db.updateProviderOauthAccountQuota(row.id, {
    usageJson: JSON.stringify(nextUsage),
    planType: polled.snapshot.planType ?? row.planType ?? null,
    status: nextStatus,
    backoffUntil: null,
    lastErrorCode: null,
    updatedAt: now,
  })
  if (updated) {
    if (updated.active && activeAccountAlertHook) {
      activeAccountAlertHook(
        db,
        {
          id: updated.id,
          userId: updated.userId,
          scope: updated.scope as OauthAccountScope,
          provider: updated.provider as OauthProviderId,
          label: updated.label,
          active: Boolean(updated.active),
        },
        {
          ...polled.snapshot,
          accountId: updated.id,
          accountRevision: updated.revision,
          accountLabel: updated.label,
        },
        hub,
        now,
      )
    }
    emitAccountsChanged(db, hub, row.userId, row.scope as OauthAccountScope)
    return toProviderAccountSummary(updated, now)
  }
  return null
}

async function runBounded<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (index < items.length) {
        const cur = items[index++]
        if (cur !== undefined) await worker(cur)
      }
    },
  )
  await Promise.all(runners)
}

export async function refreshAccountsQuota(
  db: Db,
  filter: {
    userId?: string
    includeTeam?: boolean
    includeActiveTeam?: boolean
    provider?: OauthProviderId
    accountId?: string
    force?: boolean
  },
  hub?: EventHub,
  deps: ProviderAccountDeps = {},
): Promise<void> {
  const rows: DbAccountRow[] = []
  if (filter.accountId) {
    const one = db.getProviderOauthAccount(filter.accountId)
    if (one) rows.push(one)
  } else if (filter.userId) {
    rows.push(
      ...db.listProviderOauthAccounts(filter.userId, {
        scope: "personal",
        ...(filter.provider ? { provider: filter.provider } : {}),
      }),
    )
    if (filter.includeTeam && teamMode(db) === "team") {
      rows.push(
        ...db.listProviderOauthAccounts(TEAM_OWNER_USER_ID, {
          scope: "team",
          ...(filter.provider ? { provider: filter.provider } : {}),
        }),
      )
    } else if (
      filter.includeActiveTeam &&
      teamMode(db) === "team" &&
      (!filter.provider || filter.provider === "openai")
    ) {
      const activeTeam = db.getActiveProviderOauthAccount(
        TEAM_OWNER_USER_ID,
        "team",
        "openai",
      )
      if (activeTeam) rows.push(activeTeam)
    }
  } else {
    const activeUsers = new Set(
      db
        .listUsers()
        .filter((u) => !u.disabled)
        .map((u) => u.id),
    )
    const isTeam = teamMode(db) === "team"
    for (const row of db.listAllProviderOauthAccounts()) {
      if (row.scope === "team") {
        if (isTeam) rows.push(row)
      } else if (activeUsers.has(row.userId)) {
        rows.push(row)
      }
    }
  }

  const httpRows = rows.filter((r) => r.provider !== "antigravity")
  const agyRows = rows.filter((r) => r.provider === "antigravity")

  await Promise.all([
    runBounded(httpRows, HTTP_POLL_CONCURRENCY, async (r) => {
      await pollSingleAccount(db, r.id, hub, { ...deps, force: filter.force }).catch(
        () => {},
      )
    }),
    runBounded(agyRows, 1, async (r) => {
      await pollSingleAccount(db, r.id, hub, { ...deps, force: filter.force }).catch(
        () => {},
      )
    }),
  ])
}

/**
 * Attribute a passive rate-limit snapshot (from desktop `cli-bridge` or
 * control-plane `handleOpenAiBroker`) strictly to the matching account row.
 */
export function recordPassiveAccountSnapshot(
  db: Db,
  input: {
    userId: string
    scope: OauthAccountScope
    accountId: string
    accountRevision?: string | null
    snapshot: SubscriptionUsageSnapshot
  },
  hub?: EventHub,
  now = Date.now(),
): DbAccountRow | null {
  const ownerId = ownerIdFor(input.userId, input.scope)
  const row = db.getProviderOauthAccount(input.accountId)
  if (
    !row ||
    row.userId !== ownerId ||
    row.scope !== input.scope ||
    row.provider !== input.snapshot.provider
  ) {
    return null
  }
  if (input.accountRevision && row.revision !== input.accountRevision) {
    return null
  }
  const prev = parseStoredUsage(row.usageJson)
  if (prev && input.snapshot.observedAt < prev.observedAt) return row
  const nextUsage = snapshotToStoredUsage(input.snapshot, prev)
  const status = deriveAccountStatus({
    fiveHour: nextUsage.fiveHour,
    weekly: nextUsage.weekly,
    lastErrorCode: null,
    backoffUntil: null,
    now,
  })
  const updated = db.updateProviderOauthAccountQuota(row.id, {
    usageJson: JSON.stringify(nextUsage),
    planType: input.snapshot.planType ?? row.planType ?? null,
    status,
    backoffUntil: null,
    lastErrorCode: null,
    updatedAt: now,
  })
  if (updated) {
    emitAccountsChanged(db, hub, input.userId, input.scope)
  }
  return updated
}

export function listVisibleProviderAccounts(
  db: Db,
  user: { id: string; role: string },
  options: { provider?: OauthProviderId; now?: number } = {},
): ProviderAccountSummary[] {
  const now = options.now ?? Date.now()
  const rows: DbAccountRow[] = [
    ...db.listProviderOauthAccounts(user.id, {
      scope: "personal",
      ...(options.provider ? { provider: options.provider } : {}),
    }),
  ]
  if (user.role === "admin" && teamMode(db) === "team") {
    rows.push(
      ...db.listProviderOauthAccounts(TEAM_OWNER_USER_ID, {
        scope: "team",
        ...(options.provider ? { provider: options.provider } : {}),
      }),
    )
  }
  return rows.map((row) => toProviderAccountSummary(row, now))
}
