// Shared subscription usage types, parsers, local desktop cache, and
// throttled in-desktop probes for 5-hour and weekly subscription limits.
//
// Imported by both the control plane (apps/control/src/subscription-usage.ts)
// and the in-desktop cli-bridge (/opt/open-bot/cli-bridge/server.ts), so this
// module stays strictly Node/Bun stdlib + local cli-bridge helpers only.

import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { AcpClient } from "./acp"
import { antigravityLoggedIn } from "./antigravity"
import { setupTimeout } from "./session"

export type SubscriptionProviderId =
  | "openai"
  | "codex"
  | "claude-code"
  | "antigravity"

export type SubscriptionWindowId = "five_hour" | "weekly"

export type SubscriptionWindow = {
  /** Percentage of this window consumed (0..100). */
  usedPercent: number
  /** Percentage of this window left (0..100, exact complement of usedPercent). */
  remainingPercent: number
  /** Epoch ms when the window resets, or null if not reported. */
  resetsAt: number | null
  /** Window duration in minutes when reported (e.g. 300 for 5h, 10080 for 7d). */
  windowMinutes?: number | null
  /** Provider-reported status when present. */
  status?: "allowed" | "warning" | "rejected" | null
}

export type SubscriptionUsageSnapshot = {
  provider: SubscriptionProviderId
  label: string
  scope: "personal" | "team"
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  planType?: string | null
  observedAt: number
  source: "passive" | "poll"
  stale?: boolean
  error?: string | null
  accountId?: string | null
  accountRevision?: string | null
  accountLabel?: string | null
}

export const SUBSCRIPTION_PROVIDER_LABELS: Record<
  SubscriptionProviderId,
  string
> = {
  openai: "ChatGPT (OpenAI)",
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
}

export const SUBSCRIPTION_USAGE_CACHE_REL =
  "cli-bridge/subscription-usage.json"
export const ACTIVE_ACCOUNTS_MARKER_REL = "cli-bridge/active-accounts.json"

export type ActiveAccountMarkerEntry = {
  accountId: string
  revision: string
}

export function readActiveAccountMarker(
  home: string,
  provider: SubscriptionProviderId,
): ActiveAccountMarkerEntry | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(home, ".open-bot", ACTIVE_ACCOUNTS_MARKER_REL), "utf8"),
    )
    if (!isObject(parsed)) return null
    const entry = parsed[provider]
    if (
      isObject(entry) &&
      typeof entry.accountId === "string" &&
      entry.accountId &&
      typeof entry.revision === "string" &&
      entry.revision
    ) {
      return { accountId: entry.accountId, revision: entry.revision }
    }
    return null
  } catch {
    return null
  }
}

export const DEFAULT_CLAUDE_POLL_COOLDOWN_MS = 10 * 60_000
export const DEFAULT_CODEX_POLL_COOLDOWN_MS = 2 * 60_000
export const DEFAULT_AGY_POLL_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_OPENAI_POLL_COOLDOWN_MS = 2 * 60_000
export const RATE_LIMIT_BACKOFF_BASE_MS = 10 * 60_000
export const RATE_LIMIT_BACKOFF_MAX_MS = 60 * 60_000

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clampPercent(raw: number): number {
  if (!Number.isFinite(raw)) return 0
  return Math.max(0, Math.min(100, Math.round(raw * 10) / 10))
}

/**
 * Normalize either a 0..1 ratio (Anthropic utilization in some builds) or a
 * 0..100 percentage into a 0..100 used percentage.
 */
function normalizeUsedPercent(
  raw: unknown,
  opts: { allowUnitRatio?: boolean } = {},
): number | null {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN
  if (!Number.isFinite(n) || n < 0) return null
  if (opts.allowUnitRatio && n > 0 && n <= 1) {
    return clampPercent(n * 100)
  }
  return clampPercent(n)
}

export function buildWindow(input: {
  usedPercent: number
  resetsAt: number | null
  windowMinutes?: number | null
  status?: "allowed" | "warning" | "rejected" | null
}): SubscriptionWindow {
  const usedPercent = clampPercent(input.usedPercent)
  const remainingPercent = clampPercent(100 - usedPercent)
  return {
    usedPercent,
    remainingPercent,
    resetsAt:
      typeof input.resetsAt === "number" &&
      Number.isFinite(input.resetsAt) &&
      input.resetsAt > 0
        ? Math.round(input.resetsAt)
        : null,
    ...(input.windowMinutes !== undefined
      ? { windowMinutes: input.windowMinutes }
      : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  }
}

/**
 * Parse an epoch timestamp (seconds or milliseconds) or ISO-8601 string into
 * epoch milliseconds.
 */
export function parseResetTimestamp(
  raw: unknown,
  now = Date.now(),
): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Values below 1e12 are Unix seconds; above are Unix milliseconds.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim()
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric)
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    // Relative strings like "2h 15m" or "4d 3h"
    const rel = parseRelativeDurationMs(trimmed)
    if (rel !== null) return now + rel
  }
  return null
}

function parseRelativeDurationMs(text: string): number | null {
  let total = 0
  let matched = false
  for (const m of text.matchAll(/(\d+)\s*(d|day|days|j|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs)/gi)) {
    const value = Number(m[1])
    const unit = (m[2] ?? "").toLowerCase()
    if (!Number.isFinite(value)) continue
    matched = true
    if (unit.startsWith("d") || unit === "j") total += value * 86_400_000
    else if (unit.startsWith("h")) total += value * 3_600_000
    else if (unit.startsWith("m")) total += value * 60_000
    else if (unit.startsWith("s")) total += value * 1000
  }
  return matched && total > 0 ? total : null
}

function parseOptionalNumber(raw: unknown): number | null {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN
  return Number.isFinite(n) ? n : null
}

function normalizeStatus(
  raw: unknown,
): "allowed" | "warning" | "rejected" | null {
  if (typeof raw !== "string") return null
  const lower = raw.toLowerCase()
  if (lower === "rejected" || lower === "blocked" || lower === "exhausted")
    return "rejected"
  if (lower.includes("warn")) return "warning"
  if (lower === "allowed" || lower === "ok") return "allowed"
  return null
}

/**
 * Assign two generic windows (primary / secondary) to `fiveHour` vs `weekly`
 * using `windowMinutes` when available (<= 24h → 5h, > 24h → weekly), falling
 * back to primary = 5h, secondary = weekly.
 */
function assignWindows(
  primary: SubscriptionWindow | null,
  secondary: SubscriptionWindow | null,
): { fiveHour: SubscriptionWindow | null; weekly: SubscriptionWindow | null } {
  let fiveHour: SubscriptionWindow | null = null
  let weekly: SubscriptionWindow | null = null
  const candidates = [primary, secondary].filter(
    (w): w is SubscriptionWindow => w !== null,
  )
  for (const win of candidates) {
    const mins = win.windowMinutes
    if (typeof mins === "number" && mins > 0) {
      if (mins <= 1440 && !fiveHour) fiveHour = win
      else if (mins > 1440 && !weekly) weekly = win
    }
  }
  if (!fiveHour && primary && primary !== weekly) fiveHour = primary
  if (!weekly && secondary && secondary !== fiveHour) weekly = secondary
  return { fiveHour, weekly }
}

// ---- Parsers ---------------------------------------------------------------

/**
 * Parse ChatGPT/Codex backend HTTP response headers:
 * - x-codex-primary-used-percent, x-codex-primary-window-minutes,
 *   x-codex-primary-reset-at, x-codex-primary-reset-after-seconds
 * - x-codex-secondary-*
 * - x-codex-plan-type
 */
export function parseCodexRateLimitHeaders(
  headers: Headers,
  now = Date.now(),
  opts: { provider?: "openai" | "codex"; scope?: "personal" | "team" } = {},
): SubscriptionUsageSnapshot | null {
  const readWindow = (
    prefix: "x-codex-primary" | "x-codex-secondary",
  ): SubscriptionWindow | null => {
    const used = normalizeUsedPercent(headers.get(`${prefix}-used-percent`))
    if (used === null) return null
    const windowMinutes = parseOptionalNumber(
      headers.get(`${prefix}-window-minutes`),
    )
    const resetAtHeader = headers.get(`${prefix}-reset-at`)
    const resetAfterSec = parseOptionalNumber(
      headers.get(`${prefix}-reset-after-seconds`),
    )
    const resetsAt =
      parseResetTimestamp(resetAtHeader, now) ??
      (resetAfterSec !== null && resetAfterSec >= 0
        ? now + Math.round(resetAfterSec * 1000)
        : null)
    return buildWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: windowMinutes ?? undefined,
      status: used >= 100 ? "rejected" : used >= 95 ? "warning" : "allowed",
    })
  }
  const primary = readWindow("x-codex-primary")
  const secondary = readWindow("x-codex-secondary")
  if (!primary && !secondary) return null
  const { fiveHour, weekly } = assignWindows(primary, secondary)
  const provider = opts.provider ?? "openai"
  const planType = headers.get("x-codex-plan-type")?.trim() || null
  return {
    provider,
    label: SUBSCRIPTION_PROVIDER_LABELS[provider],
    scope: opts.scope ?? "team",
    fiveHour,
    weekly,
    planType,
    observedAt: now,
    source: "passive",
    stale: false,
  }
}

/**
 * Parse `GET https://chatgpt.com/backend-api/wham/usage` JSON body.
 */
export function parseWhamUsagePayload(
  payload: unknown,
  now = Date.now(),
  opts: { provider?: "openai" | "codex"; scope?: "personal" | "team" } = {},
): SubscriptionUsageSnapshot | null {
  if (!isObject(payload)) return null
  const rateLimit = isObject(payload.rate_limit) ? payload.rate_limit : payload
  const readWin = (raw: unknown): SubscriptionWindow | null => {
    if (!isObject(raw)) return null
    const used = normalizeUsedPercent(
      raw.used_percent ?? raw.usedPercent ?? raw.utilization,
      { allowUnitRatio: raw.utilization !== undefined && raw.used_percent === undefined },
    )
    if (used === null) return null
    const windowSec = parseOptionalNumber(
      raw.limit_window_seconds ?? raw.window_seconds,
    )
    const windowMin =
      parseOptionalNumber(raw.window_minutes ?? raw.windowDurationMins) ??
      (windowSec !== null && windowSec > 0 ? Math.round(windowSec / 60) : null)
    const resetAfterSec = parseOptionalNumber(raw.reset_after_seconds)
    const resetsAt =
      parseResetTimestamp(raw.reset_at ?? raw.resets_at ?? raw.resetsAt, now) ??
      (resetAfterSec !== null && resetAfterSec >= 0
        ? now + Math.round(resetAfterSec * 1000)
        : null)
    return buildWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: windowMin,
      status: used >= 100 ? "rejected" : used >= 95 ? "warning" : "allowed",
    })
  }
  const primary = readWin(rateLimit.primary_window ?? rateLimit.primary)
  const secondary = readWin(rateLimit.secondary_window ?? rateLimit.secondary)
  if (!primary && !secondary) return null
  const { fiveHour, weekly } = assignWindows(primary, secondary)
  const provider = opts.provider ?? "openai"
  const planType =
    typeof payload.plan_type === "string"
      ? payload.plan_type
      : typeof payload.planType === "string"
        ? payload.planType
        : null
  return {
    provider,
    label: SUBSCRIPTION_PROVIDER_LABELS[provider],
    scope: opts.scope ?? "team",
    fiveHour,
    weekly,
    planType,
    observedAt: now,
    source: "poll",
    stale: false,
  }
}

/**
 * Parse `codex app-server` `account/rateLimits/read` response or
 * `account/rateLimits/updated` notification params.
 */
export function parseCodexAppServerRateLimits(
  payload: unknown,
  now = Date.now(),
  source: "passive" | "poll" = "passive",
): SubscriptionUsageSnapshot | null {
  if (!isObject(payload)) return null
  const root = isObject(payload.rateLimits)
    ? payload.rateLimits
    : isObject(payload.rate_limits)
      ? payload.rate_limits
      : payload
  const readWin = (raw: unknown): SubscriptionWindow | null => {
    if (!isObject(raw)) return null
    const used = normalizeUsedPercent(
      raw.usedPercent ?? raw.used_percent ?? raw.utilization,
      { allowUnitRatio: raw.utilization !== undefined && raw.usedPercent === undefined },
    )
    if (used === null) return null
    const windowMin = parseOptionalNumber(
      raw.windowDurationMins ?? raw.window_duration_mins ?? raw.windowMinutes,
    )
    const resetsAt = parseResetTimestamp(
      raw.resetsAt ?? raw.resets_at ?? raw.resetAt ?? raw.reset_at,
      now,
    )
    return buildWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: windowMin,
      status: used >= 100 ? "rejected" : used >= 95 ? "warning" : "allowed",
    })
  }
  const primary = readWin(root.primary ?? root.primary_window)
  const secondary = readWin(root.secondary ?? root.secondary_window)
  if (!primary && !secondary) return null
  const { fiveHour, weekly } = assignWindows(primary, secondary)
  const planType =
    typeof root.planType === "string"
      ? root.planType
      : typeof root.plan_type === "string"
        ? root.plan_type
        : null
  return {
    provider: "codex",
    label: SUBSCRIPTION_PROVIDER_LABELS.codex,
    scope: "personal",
    fiveHour,
    weekly,
    planType,
    observedAt: now,
    source,
    stale: false,
  }
}

/**
 * Parse a Claude Code `rate_limit_event` stream-json frame OR a
 * `GET https://api.anthropic.com/api/oauth/usage` response body.
 *
 * Handles both multi-window objects (`{ five_hour, seven_day }`) and
 * single-window event frames (`{ rateLimitType: "five_hour", utilization, resetsAt }`).
 */
export function parseClaudeRateLimitPayload(
  payload: unknown,
  now = Date.now(),
  source: "passive" | "poll" = "passive",
): SubscriptionUsageSnapshot | null {
  if (!isObject(payload)) return null
  const info = isObject(payload.rate_limit_info)
    ? payload.rate_limit_info
    : isObject(payload.rate_limits)
      ? payload.rate_limits
      : isObject(payload.rateLimits)
        ? payload.rateLimits
        : payload

  const readClaudeWin = (raw: unknown): SubscriptionWindow | null => {
    if (!isObject(raw)) return null
    const used =
      normalizeUsedPercent(raw.used_percentage ?? raw.usedPercentage) ??
      normalizeUsedPercent(raw.utilization, { allowUnitRatio: true })
    if (used === null) return null
    const resetsAt = parseResetTimestamp(
      raw.resets_at ?? raw.resetsAt ?? raw.reset_at,
      now,
    )
    const status =
      normalizeStatus(raw.status) ??
      (used >= 100 ? "rejected" : used >= 95 ? "warning" : "allowed")
    return buildWindow({ usedPercent: used, resetsAt, status })
  }

  let fiveHour = readClaudeWin(
    info.five_hour ?? info.fiveHour ?? info["5h"] ?? info.session,
  )
  let weekly = readClaudeWin(
    info.seven_day ?? info.sevenDay ?? info["7d"] ?? info.weekly,
  )

  // Single-window stream-json format:
  // { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.42, resetsAt: ... } }
  const singleType =
    typeof info.rateLimitType === "string"
      ? info.rateLimitType
      : typeof info.rate_limit_type === "string"
        ? info.rate_limit_type
        : typeof info.window === "string"
          ? info.window
          : ""
  if (singleType) {
    const win = readClaudeWin(info)
    if (win) {
      if (/5h|five_?hour|session/i.test(singleType)) fiveHour = win
      else if (/7d|seven_?day|week/i.test(singleType)) weekly = win
    }
  }

  if (!fiveHour && !weekly) return null
  return {
    provider: "claude-code",
    label: SUBSCRIPTION_PROVIDER_LABELS["claude-code"],
    scope: "personal",
    fiveHour: fiveHour ? { ...fiveHour, windowMinutes: 300 } : null,
    weekly: weekly ? { ...weekly, windowMinutes: 10080 } : null,
    observedAt: now,
    source,
    stale: false,
  }
}

/**
 * Parse `agy usage --json` (or plain-text `agy usage` fallback) into a
 * normalized Antigravity subscription snapshot.
 */
export function parseAntigravityUsage(
  raw: unknown,
  now = Date.now(),
): SubscriptionUsageSnapshot | null {
  let obj: Record<string, unknown> | null = null
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isObject(parsed)) obj = parsed
      } catch {
        // fall through to text parsing
      }
    }
    if (!obj) {
      return parseAntigravityUsageText(trimmed, now)
    }
  } else if (isObject(raw)) {
    obj = raw
  }
  if (!obj) return null

  const root = isObject(obj.usage)
    ? obj.usage
    : isObject(obj.quota)
      ? obj.quota
      : isObject(obj.rate_limits)
        ? obj.rate_limits
        : obj

  const readWin = (entry: unknown): SubscriptionWindow | null => {
    if (!isObject(entry)) return null
    let used =
      normalizeUsedPercent(
        entry.used_percent ?? entry.usedPercent ?? entry.used_percentage,
      ) ??
      normalizeUsedPercent(entry.utilization, { allowUnitRatio: true })
    if (used === null) {
      const rem = normalizeUsedPercent(
        entry.remaining_percent ??
          entry.remainingPercent ??
          entry.remaining_percentage ??
          entry.remainingFraction,
        { allowUnitRatio: entry.remainingFraction !== undefined },
      )
      if (rem !== null) used = clampPercent(100 - rem)
    }
    if (used === null) return null
    const resetsAt = parseResetTimestamp(
      entry.resets_at ?? entry.resetsAt ?? entry.reset_at ?? entry.resetTime,
      now,
    )
    return buildWindow({
      usedPercent: used,
      resetsAt,
      status: used >= 100 ? "rejected" : used >= 95 ? "warning" : "allowed",
    })
  }

  const fiveHour = readWin(
    root.five_hour ?? root.fiveHour ?? root["5h"] ?? root.shortTerm ?? root.primary,
  )
  const weekly = readWin(
    root.weekly ?? root.seven_day ?? root.sevenDay ?? root["7d"] ?? root.secondary,
  )
  if (!fiveHour && !weekly) return null
  return {
    provider: "antigravity",
    label: SUBSCRIPTION_PROVIDER_LABELS.antigravity,
    scope: "personal",
    fiveHour: fiveHour ? { ...fiveHour, windowMinutes: 300 } : null,
    weekly: weekly ? { ...weekly, windowMinutes: 10080 } : null,
    observedAt: now,
    source: "poll",
    stale: false,
  }
}

function parseAntigravityUsageText(
  text: string,
  now: number,
): SubscriptionUsageSnapshot | null {
  // Strip ANSI escape codes
  const clean = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
  let fiveHour: SubscriptionWindow | null = null
  let weekly: SubscriptionWindow | null = null
  for (const line of clean.split(/\r?\n/)) {
    const is5h = /\b(5\s*h|5-?hour|session)\b/i.test(line)
    const is7d = /\b(7\s*d|7-?day|weekly|week)\b/i.test(line)
    if (!is5h && !is7d) continue
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(line)
    if (!pctMatch) continue
    const pct = clampPercent(Number(pctMatch[1]))
    const isRemaining = /\b(left|remaining|restant)\b/i.test(line)
    const used = isRemaining ? clampPercent(100 - pct) : pct
    const resetMatch =
      /reset(?:s)?\s*(?:in|at)?\s*([^)\],;]+)/i.exec(line)?.[1]?.trim() ?? null
    const resetsAt = resetMatch ? parseResetTimestamp(resetMatch, now) : null
    const win = buildWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: is5h ? 300 : 10080,
      status: used >= 100 ? "rejected" : used >= 95 ? "warning" : "allowed",
    })
    if (is5h && !fiveHour) fiveHour = win
    if (is7d && !weekly) weekly = win
  }
  if (!fiveHour && !weekly) return null
  return {
    provider: "antigravity",
    label: SUBSCRIPTION_PROVIDER_LABELS.antigravity,
    scope: "personal",
    fiveHour,
    weekly,
    observedAt: now,
    source: "poll",
    stale: false,
  }
}

// ---- Desktop Disk Cache (~/.open-bot/cli-bridge/subscription-usage.json) ---

export type DesktopUsageCache = {
  items: Partial<Record<SubscriptionProviderId, SubscriptionUsageSnapshot>>
  backoffUntil?: Partial<Record<SubscriptionProviderId, number>>
  lastPollAt?: Partial<Record<SubscriptionProviderId, number>>
}

export function subscriptionUsageCachePath(home: string): string {
  return join(home, ".open-bot", SUBSCRIPTION_USAGE_CACHE_REL)
}

export function readDesktopUsageCache(home: string): DesktopUsageCache {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(subscriptionUsageCachePath(home), "utf8"),
    )
    if (!isObject(parsed)) return { items: {} }
    return {
      items: isObject(parsed.items)
        ? (parsed.items as DesktopUsageCache["items"])
        : {},
      backoffUntil: isObject(parsed.backoffUntil)
        ? (parsed.backoffUntil as DesktopUsageCache["backoffUntil"])
        : {},
      lastPollAt: isObject(parsed.lastPollAt)
        ? (parsed.lastPollAt as DesktopUsageCache["lastPollAt"])
        : {},
    }
  } catch {
    return { items: {} }
  }
}

export function writeDesktopUsageCache(
  home: string,
  cache: DesktopUsageCache,
): void {
  const path = subscriptionUsageCachePath(home)
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Math.floor(Math.random() * 1e6)}.tmp`
  writeFileSync(temp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

/**
 * Merge a freshly observed snapshot into the desktop's disk cache.
 * Preserves the other window if a single-window event (like Claude Code's
 * per-window `rate_limit_event`) only reported one of `fiveHour` / `weekly`.
 */
export function recordDesktopUsageSnapshot(
  home: string,
  snapshot: SubscriptionUsageSnapshot,
): SubscriptionUsageSnapshot {
  const cache = readDesktopUsageCache(home)
  const prev = cache.items[snapshot.provider]
  // Never merge windows across different OAuth accounts after an account switch.
  const sameAccount =
    !prev ||
    ((prev.accountId ?? null) === (snapshot.accountId ?? null) &&
      (!prev.accountRevision ||
        !snapshot.accountRevision ||
        prev.accountRevision === snapshot.accountRevision))
  const base = sameAccount ? prev : undefined
  const merged: SubscriptionUsageSnapshot = {
    ...snapshot,
    fiveHour: snapshot.fiveHour ?? base?.fiveHour ?? null,
    weekly: snapshot.weekly ?? base?.weekly ?? null,
    planType: snapshot.planType ?? base?.planType ?? null,
  }
  cache.items[snapshot.provider] = merged
  try {
    writeDesktopUsageCache(home, cache)
  } catch {
    // Cache persistence must never fail a live chat turn.
  }
  return merged
}

// ---- Throttled Active Probes Inside Desktop Container ----------------------

function spawnEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  )
}

async function probeCodexUsage(opts: {
  env: Record<string, string | undefined>
  cwd?: string
  now: number
}): Promise<SubscriptionUsageSnapshot | null> {
  const bin = opts.env.OPEN_BOT_CODEX_BIN || "codex"
  const timeoutMs = Math.min(setupTimeout(opts.env), 15_000)
  const client = await AcpClient.spawn({
    argv: [bin, "app-server"],
    cwd: opts.cwd ?? opts.env.OPEN_BOT_WORKSPACE ?? opts.env.HOME ?? "/home/agent",
    env: spawnEnv(opts.env),
  })
  try {
    await client.request(
      "initialize",
      { clientInfo: { name: "open_bot_cli_bridge", version: "1" } },
      { timeoutMs },
    )
    client.notify("initialized", {})
    const account = await client.request<{ account?: unknown }>(
      "account/read",
      { refreshToken: false },
      { timeoutMs },
    )
    if (!account?.account) return null
    const limits = await client.request<unknown>(
      "account/rateLimits/read",
      {},
      { timeoutMs },
    )
    return parseCodexAppServerRateLimits(limits, opts.now, "poll")
  } finally {
    await client.close().catch(() => {})
  }
}

function readClaudeOauthToken(home: string): string | null {
  try {
    const raw = JSON.parse(
      readFileSync(join(home, ".claude", ".credentials.json"), "utf8"),
    ) as unknown
    if (!isObject(raw)) return null
    const oauth = isObject(raw.claudeAiOauth) ? raw.claudeAiOauth : raw
    const token =
      typeof oauth.accessToken === "string"
        ? oauth.accessToken.trim()
        : typeof oauth.access_token === "string"
          ? oauth.access_token.trim()
          : ""
    return token || null
  } catch {
    return null
  }
}

async function probeClaudeOauthUsage(opts: {
  home: string
  fetchImpl?: typeof fetch
  now: number
}): Promise<{ snapshot: SubscriptionUsageSnapshot | null; rateLimited?: boolean }> {
  const token = readClaudeOauthToken(opts.home)
  if (!token) return { snapshot: null }
  const fetchImpl = opts.fetchImpl ?? fetch
  const res = await fetchImpl("https://api.anthropic.com/api/oauth/usage", {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 429) return { snapshot: null, rateLimited: true }
  if (!res.ok) return { snapshot: null }
  const body: unknown = await res.json().catch(() => null)
  return { snapshot: parseClaudeRateLimitPayload(body, opts.now, "poll") }
}

function readOpencodeOpenAiOauth(
  home: string,
): { access: string; accountId?: string } | null {
  const path = join(home, ".local", "share", "opencode", "auth.json")
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (!isObject(raw)) return null
    const entry = isObject(raw.openai) ? raw.openai : null
    if (!entry || entry.type !== "oauth") return null
    const access = typeof entry.access === "string" ? entry.access.trim() : ""
    if (!access) return null
    const accountId =
      typeof entry.accountId === "string" && entry.accountId.trim()
        ? entry.accountId.trim()
        : undefined
    return { access, accountId }
  } catch {
    return null
  }
}

async function probePersonalOpenAiUsage(opts: {
  home: string
  fetchImpl?: typeof fetch
  now: number
}): Promise<{ snapshot: SubscriptionUsageSnapshot | null; rateLimited?: boolean }> {
  const oauth = readOpencodeOpenAiOauth(opts.home)
  if (!oauth) return { snapshot: null }
  const fetchImpl = opts.fetchImpl ?? fetch
  const headers: Record<string, string> = {
    Authorization: `Bearer ${oauth.access}`,
    Accept: "application/json",
    originator: "opencode",
    "user-agent": "opencode/open-bot",
  }
  if (oauth.accountId) headers["ChatGPT-Account-Id"] = oauth.accountId
  const res = await fetchImpl("https://chatgpt.com/backend-api/wham/usage", {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 429) return { snapshot: null, rateLimited: true }
  if (!res.ok) return { snapshot: null }
  const body: unknown = await res.json().catch(() => null)
  return {
    snapshot: parseWhamUsagePayload(body, opts.now, {
      provider: "openai",
      scope: "personal",
    }),
  }
}

function probeAntigravityUsage(opts: {
  home: string
  env: Record<string, string | undefined>
  cwd?: string
  now: number
}): SubscriptionUsageSnapshot | null {
  if (!antigravityLoggedIn(opts.home)) return null
  const bin = opts.env.OPEN_BOT_AGY_BIN || "agy"
  for (const args of [["usage", "--json"], ["usage"]]) {
    try {
      const proc = Bun.spawnSync([bin, ...args], {
        cwd: opts.cwd ?? opts.env.OPEN_BOT_WORKSPACE ?? opts.home,
        env: spawnEnv(opts.env),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      })
      if (proc.exitCode !== 0) continue
      const out = new TextDecoder().decode(proc.stdout)
      const parsed = parseAntigravityUsage(out, opts.now)
      if (parsed) return parsed
    } catch {
      continue
    }
  }
  return null
}

/**
 * Refresh in-desktop subscription usage snapshots, honoring per-provider
 * cooldowns and 429 backoffs so Anthropic/OpenAI usage endpoints are never
 * hammered. Passive samples captured during turns satisfy the cooldown too.
 */
export async function refreshDesktopSubscriptionUsage(opts: {
  home: string
  env: Record<string, string | undefined>
  cwd?: string
  force?: boolean
  fetchImpl?: typeof fetch
  now?: number
}): Promise<SubscriptionUsageSnapshot[]> {
  const now = opts.now ?? Date.now()
  const cache = readDesktopUsageCache(opts.home)
  const backoffUntil = { ...(cache.backoffUntil ?? {}) }
  const lastPollAt = { ...(cache.lastPollAt ?? {}) }

  const canPoll = (
    provider: SubscriptionProviderId,
    cooldownMs: number,
  ): boolean => {
    const until = backoffUntil[provider] ?? 0
    if (until > now) return false
    const existing = cache.items[provider]
    // Even on manual refresh, enforce a minimal floor for Claude OAuth usage
    // to prevent self-inflicted 429 lockouts.
    const floor =
      provider === "claude-code"
        ? opts.force
          ? 60_000
          : cooldownMs
        : opts.force
          ? 15_000
          : cooldownMs
    const lastAttempt = Math.max(
      lastPollAt[provider] ?? 0,
      existing?.observedAt ?? 0,
    )
    return now - lastAttempt >= floor
  }

  const tasks: Promise<void>[] = []
  // When the control plane manages multi-account profiles for codex,
  // claude-code, or openai (indicated by active-accounts.json), control plane
  // owns active + standby HTTP polling — skip redundant desktop polling to
  // avoid double-polling Anthropic/OpenAI and triggering 429 lockouts.
  const codexManaged = readActiveAccountMarker(opts.home, "codex") !== null
  const claudeManaged =
    readActiveAccountMarker(opts.home, "claude-code") !== null
  const openaiManaged = readActiveAccountMarker(opts.home, "openai") !== null

  if (!codexManaged && canPoll("codex", DEFAULT_CODEX_POLL_COOLDOWN_MS)) {
    lastPollAt.codex = now
    tasks.push(
      probeCodexUsage({ env: opts.env, cwd: opts.cwd, now })
        .then((snap) => {
          if (snap) cache.items.codex = { ...snap, fiveHour: snap.fiveHour ?? cache.items.codex?.fiveHour ?? null, weekly: snap.weekly ?? cache.items.codex?.weekly ?? null }
        })
        .catch(() => {}),
    )
  }

  if (!claudeManaged && canPoll("claude-code", DEFAULT_CLAUDE_POLL_COOLDOWN_MS)) {
    lastPollAt["claude-code"] = now
    tasks.push(
      probeClaudeOauthUsage({ home: opts.home, fetchImpl: opts.fetchImpl, now })
        .then(({ snapshot, rateLimited }) => {
          if (rateLimited) {
            backoffUntil["claude-code"] = now + RATE_LIMIT_BACKOFF_BASE_MS
          } else if (snapshot) {
            delete backoffUntil["claude-code"]
            const prev = cache.items["claude-code"]
            cache.items["claude-code"] = {
              ...snapshot,
              fiveHour: snapshot.fiveHour ?? prev?.fiveHour ?? null,
              weekly: snapshot.weekly ?? prev?.weekly ?? null,
            }
          }
        })
        .catch(() => {}),
    )
  }

  if (!openaiManaged && canPoll("openai", DEFAULT_OPENAI_POLL_COOLDOWN_MS)) {
    lastPollAt.openai = now
    tasks.push(
      probePersonalOpenAiUsage({ home: opts.home, fetchImpl: opts.fetchImpl, now })
        .then(({ snapshot, rateLimited }) => {
          if (rateLimited) {
            backoffUntil.openai = now + RATE_LIMIT_BACKOFF_BASE_MS
          } else if (snapshot) {
            delete backoffUntil.openai
            cache.items.openai = snapshot
          }
        })
        .catch(() => {}),
    )
  }

  if (canPoll("antigravity", DEFAULT_AGY_POLL_COOLDOWN_MS)) {
    lastPollAt.antigravity = now
    const agyMarker = readActiveAccountMarker(opts.home, "antigravity")
    tasks.push(
      Promise.resolve()
        .then(() => {
          const snap = probeAntigravityUsage({
            home: opts.home,
            env: opts.env,
            cwd: opts.cwd,
            now,
          })
          if (snap) {
            cache.items.antigravity = agyMarker
              ? {
                  ...snap,
                  accountId: agyMarker.accountId,
                  accountRevision: agyMarker.revision,
                }
              : snap
          }
        })
        .catch(() => {}),
    )
  }

  await Promise.all(tasks)
  cache.backoffUntil = backoffUntil
  cache.lastPollAt = lastPollAt
  try {
    writeDesktopUsageCache(opts.home, cache)
  } catch {
    // best-effort
  }
  return Object.values(cache.items).filter(
    (item): item is SubscriptionUsageSnapshot => Boolean(item),
  )
}
