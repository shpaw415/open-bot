import type {
  SubscriptionProviderId,
  SubscriptionUsageSnapshot,
  SubscriptionWindow,
} from "../cli-bridge/subscription-usage"

export type OauthProviderId = SubscriptionProviderId
export type OauthAccountScope = "personal" | "team"

export const OAUTH_PROVIDER_IDS: readonly OauthProviderId[] = [
  "openai",
  "codex",
  "claude-code",
  "antigravity",
] as const

export const TEAM_OWNER_USER_ID = "__team__"
export const MAX_ACCOUNTS_PER_PROVIDER = 10
export const MAX_ACCOUNTS_PER_OWNER = 32
export const MAX_VAULT_BUNDLE_BYTES = 256 * 1024
export const STAGING_HOME_RE =
  /^\/tmp\/ob-oauth-login-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ANTIGRAVITY_TOKEN_FILENAME_RE =
  /^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$/

export type ProviderAccountErrorCode =
  | "reauth_required"
  | "rate_limited"
  | "timeout"
  | "upstream_5xx"
  | "network_error"
  | "probe_unavailable"
  | "invalid_payload"

export type ProviderAccountStatus =
  | "ok"
  | "warning"
  | "critical"
  | "exhausted"
  | "reauth_required"
  | "rate_limited"
  | "error"
  | "unknown"

export type ProviderAccountSummary = {
  accountId: string
  label: string
  provider: OauthProviderId
  scope: OauthAccountScope
  active: boolean
  planType: string | null
  accountHint: string | null
  weeklyRemainingPct: number | null
  shortWindowRemainingPct: number | null
  resetAt: number | null
  weeklyResetAt: number | null
  shortWindowResetAt: number | null
  status: ProviderAccountStatus
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  observedAt: number | null
  stale: boolean
  lastErrorCode: ProviderAccountErrorCode | null
  createdAt: number
  lastUsedAt: number | null
}

/** Strict plugin-safe projection (omits accountHint, scope, and internal error codes). */
export type PluginProviderAccount = {
  accountId: string
  label: string
  provider: OauthProviderId
  active: boolean
  weeklyRemainingPct: number | null
  shortWindowRemainingPct: number | null
  resetAt: number | null
  weeklyResetAt: number | null
  shortWindowResetAt: number | null
  status: ProviderAccountStatus
  observedAt: number | null
  stale: boolean
}

export type StoredAccountUsage = {
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  observedAt: number
  source: "passive" | "poll"
}

export type AccountSwitchResult = {
  status: "completed" | "pending_drain" | "queued_for_boot"
  account: ProviderAccountSummary
  pendingSwitchAccountId?: string
  note?: string
}

export type ActiveAccountMarker = Partial<
  Record<OauthProviderId, { accountId: string; revision: string }>
>

export function isOauthProviderId(value: unknown): value is OauthProviderId {
  return (
    typeof value === "string" &&
    (OAUTH_PROVIDER_IDS as readonly string[]).includes(value)
  )
}

/**
 * Strip ASCII control characters and Unicode bidirectional override/isolate
 * marks so account labels cannot visually spoof native or plugin confirmation
 * dialogs.
 */
export function sanitizeAccountLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const cleaned = raw
    .replace(
      /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned || cleaned.length > 64) return null
  return cleaned
}

export function toPluginProviderAccount(
  summary: ProviderAccountSummary,
): PluginProviderAccount {
  return {
    accountId: summary.accountId,
    label: summary.label,
    provider: summary.provider,
    active: summary.active,
    weeklyRemainingPct: summary.weeklyRemainingPct,
    shortWindowRemainingPct: summary.shortWindowRemainingPct,
    resetAt: summary.resetAt,
    weeklyResetAt: summary.weeklyResetAt,
    shortWindowResetAt: summary.shortWindowResetAt,
    status: summary.status,
    observedAt: summary.observedAt,
    stale: summary.stale,
  }
}

export function isWindowReset(
  win: SubscriptionWindow | null | undefined,
  now: number,
): boolean {
  return Boolean(
    win?.resetsAt && Number.isFinite(win.resetsAt) && win.resetsAt <= now,
  )
}

export function parseStoredUsage(
  raw: string | null | undefined,
): StoredAccountUsage | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAccountUsage>
    if (!parsed || typeof parsed !== "object") return null
    if (typeof parsed.observedAt !== "number") return null
    return {
      fiveHour: parsed.fiveHour ?? null,
      weekly: parsed.weekly ?? null,
      observedAt: parsed.observedAt,
      source: parsed.source === "passive" ? "passive" : "poll",
    }
  } catch {
    return null
  }
}

export function deriveAccountStatus(input: {
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  lastErrorCode: ProviderAccountErrorCode | null
  backoffUntil: number | null
  now: number
}): ProviderAccountStatus {
  if (input.lastErrorCode === "reauth_required") return "reauth_required"
  if (input.backoffUntil && input.backoffUntil > input.now)
    return "rate_limited"
  const activeWindows = [input.fiveHour, input.weekly].filter(
    (w): w is SubscriptionWindow =>
      Boolean(w) && !isWindowReset(w, input.now),
  )
  if (activeWindows.some((w) => w.remainingPercent <= 0)) return "exhausted"
  if (activeWindows.some((w) => w.remainingPercent <= 5)) return "critical"
  if (activeWindows.some((w) => w.remainingPercent <= 15)) return "warning"
  if (input.fiveHour || input.weekly) return "ok"
  if (input.lastErrorCode) return "error"
  return "unknown"
}

export function computeLimitingResetAt(
  fiveHour: SubscriptionWindow | null,
  weekly: SubscriptionWindow | null,
  now: number,
): number | null {
  const fhActive = fiveHour && !isWindowReset(fiveHour, now) ? fiveHour : null
  const wkActive = weekly && !isWindowReset(weekly, now) ? weekly : null
  if (fhActive && wkActive) {
    if (wkActive.remainingPercent <= fhActive.remainingPercent) {
      return wkActive.resetsAt ?? fhActive.resetsAt ?? null
    }
    return fhActive.resetsAt ?? wkActive.resetsAt ?? null
  }
  return wkActive?.resetsAt ?? fhActive?.resetsAt ?? weekly?.resetsAt ?? fiveHour?.resetsAt ?? null
}

export function snapshotToStoredUsage(
  snapshot: SubscriptionUsageSnapshot,
  prev: StoredAccountUsage | null,
): StoredAccountUsage {
  return {
    fiveHour: snapshot.fiveHour ?? prev?.fiveHour ?? null,
    weekly: snapshot.weekly ?? prev?.weekly ?? null,
    observedAt: snapshot.observedAt,
    source: snapshot.source,
  }
}
