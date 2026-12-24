// Control-plane subscription usage store, ≤5% remaining alert engine,
// team OpenAI OAuth broker capture/polling, and passive desktop cache
// collection (never wakes a sleeping desktop).

import type { Db } from "@open-bot/db"
import { readBoundedJson } from "./body-limit"
import {
  buildWindow,
  parseCodexRateLimitHeaders,
  parseWhamUsagePayload,
  RATE_LIMIT_BACKOFF_BASE_MS,
  SUBSCRIPTION_PROVIDER_LABELS,
  type SubscriptionProviderId,
  type SubscriptionUsageSnapshot,
  type SubscriptionWindow,
  type SubscriptionWindowId,
} from "./cli-bridge/subscription-usage"
import { desktopPhase, fetchDesktopSubscriptionUsage } from "./docker"
import type { EventHub } from "./events"
import { backgroundInventory, monitorInterval } from "./maintenance"
import {
  getFreshOpenAiAccess,
  openaiOauthBrokerActive,
  teamOpenAiGrant,
} from "./openai-oauth-broker"

export const LOW_REMAINING_THRESHOLD = 5
export const RECOVERY_REMAINING_THRESHOLD = 10
export const STALE_AFTER_MS = 15 * 60_000
const TEAM_POLL_COOLDOWN_MS = 5 * 60_000
const TEAM_FORCE_COOLDOWN_MS = 30_000
const MONITOR_INTERVAL_MS = 2 * 60_000
const DESKTOP_ACTIVE_POLL_TTL_MS = 10 * 60_000

const TEAM_STATE_KEY = "sub_usage_state:team"
const userStateKey = (userId: string) => `sub_usage_state:${userId}`
const TEAM_LATCH_KEY = "sub_usage_latches:team"
const userLatchKey = (userId: string) => `sub_usage_latches:${userId}`

export type SubscriptionAlertLatch = {
  resetsAt: number | null
  alertedAt: number
}

export type SubscriptionAlertNotice = {
  provider: SubscriptionProviderId
  label: string
  scope: "personal" | "team"
  window: SubscriptionWindowId
  remainingPercent: number
  usedPercent: number
  resetsAt: number | null
  observedAt: number
}

export type SubscriptionUsageResponse = {
  items: SubscriptionUsageSnapshot[]
  thresholdPercent: number
  refreshedAt: number
}

type StoredSnapshots = Partial<
  Record<SubscriptionProviderId, SubscriptionUsageSnapshot>
>
type StoredLatches = Record<string, SubscriptionAlertLatch>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readJsonSetting<T>(db: Db, key: string, fallback: T): T {
  const raw = db.getSetting(key)
  if (!raw) return fallback
  try {
    const parsed: unknown = JSON.parse(raw)
    return isObject(parsed) ? (parsed as T) : fallback
  } catch {
    return fallback
  }
}

function writeJsonSetting(db: Db, key: string, value: unknown): void {
  db.setSetting(key, JSON.stringify(value))
}

function usageWindow(raw: unknown): SubscriptionWindow | null {
  if (
    !isObject(raw) ||
    typeof raw.usedPercent !== "number" ||
    !Number.isFinite(raw.usedPercent)
  )
    return null
  const status = raw.status
  return buildWindow({
    usedPercent: raw.usedPercent,
    resetsAt: typeof raw.resetsAt === "number" ? raw.resetsAt : null,
    windowMinutes:
      typeof raw.windowMinutes === "number" &&
      Number.isFinite(raw.windowMinutes)
        ? raw.windowMinutes
        : null,
    status:
      status === "allowed" || status === "warning" || status === "rejected"
        ? status
        : null,
  })
}

// Desktop cache data is supplied by a separate process. Project its counters
// before storing, returning or broadcasting anything, including legacy rows.
function usageSnapshot(
  raw: unknown,
  scope: SubscriptionUsageSnapshot["scope"],
  now: number,
): SubscriptionUsageSnapshot | null {
  if (
    !isObject(raw) ||
    typeof raw.provider !== "string" ||
    !Object.hasOwn(SUBSCRIPTION_PROVIDER_LABELS, raw.provider) ||
    typeof raw.observedAt !== "number" ||
    !Number.isSafeInteger(raw.observedAt) ||
    raw.observedAt < 0 ||
    raw.observedAt > now + STALE_AFTER_MS ||
    (raw.source !== "poll" && raw.source !== "passive")
  )
    return null
  const provider = raw.provider as SubscriptionProviderId
  const fiveHour = usageWindow(raw.fiveHour)
  const weekly = usageWindow(raw.weekly)
  if (!fiveHour && !weekly) return null
  return {
    provider,
    scope,
    fiveHour,
    weekly,
    label: SUBSCRIPTION_PROVIDER_LABELS[provider],
    observedAt: raw.observedAt,
    source: raw.source,
    planType:
      typeof raw.planType === "string" && /^[\w .+-]{1,64}$/.test(raw.planType)
        ? raw.planType
        : null,
  }
}

function readSnapshots(
  db: Db,
  key: string,
  scope: SubscriptionUsageSnapshot["scope"],
  now: number,
) {
  const raw = readJsonSetting<StoredSnapshots>(db, key, {})
  const stored: StoredSnapshots = {}
  for (const provider of Object.keys(
    SUBSCRIPTION_PROVIDER_LABELS,
  ) as SubscriptionProviderId[]) {
    const item = raw[provider]
    if (item?.provider !== provider || item.scope !== scope) continue
    const snapshot = usageSnapshot(item, scope, now)
    if (snapshot) stored[provider] = snapshot
  }
  return stored
}

function mergeSnapshot(
  prev: SubscriptionUsageSnapshot | undefined,
  next: SubscriptionUsageSnapshot,
): SubscriptionUsageSnapshot {
  if (!prev) return next
  // Never overwrite a newer observation with an older cached one.
  if (next.observedAt < prev.observedAt) return prev
  return {
    ...next,
    fiveHour: next.fiveHour ?? prev.fiveHour,
    weekly: next.weekly ?? prev.weekly,
    planType: next.planType ?? prev.planType ?? null,
  }
}

function snapshotSignature(s: SubscriptionUsageSnapshot | undefined): string {
  if (!s) return ""
  return JSON.stringify([
    s.fiveHour?.usedPercent ?? null,
    s.fiveHour?.resetsAt ?? null,
    s.weekly?.usedPercent ?? null,
    s.weekly?.resetsAt ?? null,
    s.planType ?? null,
  ])
}

/**
 * Pure threshold + hysteresis evaluator for 5-hour and weekly windows.
 *
 * Fires once per `(scope, provider, window, resetsAt)` when remaining <= 5%.
 * Clears the latch once remaining rises above 10% (rolling recovery) or when
 * `resetsAt` advances to a new reset cycle.
 */
export function evaluateWindowAlerts(
  snapshot: SubscriptionUsageSnapshot,
  latches: StoredLatches,
  now = Date.now(),
  threshold = LOW_REMAINING_THRESHOLD,
): {
  notices: SubscriptionAlertNotice[]
  nextLatches: StoredLatches
  changed: boolean
} {
  const nextLatches: StoredLatches = { ...latches }
  const notices: SubscriptionAlertNotice[] = []
  let changed = false

  const pairs: [SubscriptionWindowId, SubscriptionWindow | null][] = [
    ["five_hour", snapshot.fiveHour],
    ["weekly", snapshot.weekly],
  ]

  for (const [windowId, win] of pairs) {
    if (!win) continue
    const key = `${snapshot.scope}:${snapshot.provider}:${windowId}`
    const existing = nextLatches[key]
    const fallbackExpiryMs =
      windowId === "five_hour" ? 5 * 3_600_000 : 7 * 86_400_000

    if (win.remainingPercent <= threshold) {
      const sameCycle =
        existing &&
        (win.resetsAt !== null && existing.resetsAt !== null
          ? Math.abs(existing.resetsAt - win.resetsAt) < 60_000
          : now - existing.alertedAt < fallbackExpiryMs)

      if (!sameCycle) {
        nextLatches[key] = { resetsAt: win.resetsAt, alertedAt: now }
        changed = true
        notices.push({
          provider: snapshot.provider,
          label:
            snapshot.label || SUBSCRIPTION_PROVIDER_LABELS[snapshot.provider],
          scope: snapshot.scope,
          window: windowId,
          remainingPercent: win.remainingPercent,
          usedPercent: win.usedPercent,
          resetsAt: win.resetsAt,
          observedAt: snapshot.observedAt,
        })
      }
    } else if (
      existing &&
      win.remainingPercent > RECOVERY_REMAINING_THRESHOLD
    ) {
      delete nextLatches[key]
      changed = true
    } else if (
      existing &&
      existing.resetsAt !== null &&
      existing.resetsAt <= now
    ) {
      delete nextLatches[key]
      changed = true
    }
  }

  return { notices, nextLatches, changed }
}

function emitNoticeToUsers(
  hub: EventHub | undefined,
  userIds: string[],
  notice: SubscriptionAlertNotice,
): void {
  if (!hub) return
  for (const userId of userIds) {
    hub.emit(userId, {
      type: "subscription.notice",
      properties: notice,
    })
  }
}

function emitUsageChanged(hub: EventHub | undefined, userIds: string[]): void {
  if (!hub) return
  for (const userId of userIds) {
    hub.emit(userId, { type: "subscription.usage.changed" })
  }
}

/**
 * Record one or more personal subscription snapshots for a user, persist them,
 * evaluate ≤5% alert latches, and emit live SSE events if anything changed.
 */
export function recordPersonalSubscriptionSnapshots(
  db: Db,
  userId: string,
  snapshots: SubscriptionUsageSnapshot[],
  hub?: EventHub,
  now = Date.now(),
): SubscriptionAlertNotice[] {
  if (snapshots.length === 0) return []
  const stateKey = userStateKey(userId)
  const latchKey = userLatchKey(userId)
  const stored = readSnapshots(db, stateKey, "personal", now)
  let latches = readJsonSetting<StoredLatches>(db, latchKey, {})
  let stateChanged = false
  let latchesChanged = false
  const fired: SubscriptionAlertNotice[] = []

  for (const raw of snapshots) {
    const normalized = usageSnapshot(raw, "personal", now)
    if (!normalized) continue
    const prev = stored[normalized.provider]
    const merged = mergeSnapshot(prev, normalized)
    if (merged === prev) continue
    if (
      !prev ||
      merged.observedAt !== prev.observedAt ||
      snapshotSignature(merged) !== snapshotSignature(prev)
    ) {
      stored[normalized.provider] = merged
      stateChanged = true
    }
    const evaluated = evaluateWindowAlerts(merged, latches, now)
    if (evaluated.changed) {
      latches = evaluated.nextLatches
      latchesChanged = true
    }
    fired.push(...evaluated.notices)
  }

  if (stateChanged) writeJsonSetting(db, stateKey, stored)
  if (latchesChanged) writeJsonSetting(db, latchKey, latches)
  if (stateChanged) emitUsageChanged(hub, [userId])
  for (const notice of fired) {
    emitNoticeToUsers(hub, [userId], notice)
  }
  return fired
}

/**
 * Record a shared team subscription snapshot (e.g., team OpenAI OAuth broker),
 * persist it, evaluate ≤5% alert latches, and broadcast to active users.
 */
export function recordTeamSubscriptionSnapshot(
  db: Db,
  snapshot: SubscriptionUsageSnapshot,
  hub?: EventHub,
  now = Date.now(),
): SubscriptionAlertNotice[] {
  const normalized = usageSnapshot(snapshot, "team", now)
  if (!normalized) return []
  const stored = readSnapshots(db, TEAM_STATE_KEY, "team", now)
  const prev = stored[normalized.provider]
  const merged = mergeSnapshot(prev, normalized)
  if (merged === prev) return []
  const changed =
    !prev ||
    merged.observedAt !== prev.observedAt ||
    snapshotSignature(merged) !== snapshotSignature(prev)
  if (changed) {
    stored[normalized.provider] = merged
    writeJsonSetting(db, TEAM_STATE_KEY, stored)
  }
  const latches = readJsonSetting<StoredLatches>(db, TEAM_LATCH_KEY, {})
  const evaluated = evaluateWindowAlerts(merged, latches, now)
  if (evaluated.changed) {
    writeJsonSetting(db, TEAM_LATCH_KEY, evaluated.nextLatches)
  }
  if (!hub || (!changed && !evaluated.notices.length)) return evaluated.notices
  const recipients = db.enabledUserIds()
  if (changed) emitUsageChanged(hub, recipients)
  for (const notice of evaluated.notices) {
    emitNoticeToUsers(hub, recipients, notice)
  }
  return evaluated.notices
}

/**
 * Passive capture hook called by `handleOpenAiBroker` on every upstream
 * response from `chatgpt.com/backend-api/codex/responses` (including 429s).
 */
export function captureTeamOpenAiRateLimitHeaders(
  db: Db,
  headers: Headers,
  hub?: EventHub,
  now = Date.now(),
): SubscriptionUsageSnapshot | null {
  const parsed = parseCodexRateLimitHeaders(headers, now, {
    provider: "openai",
    scope: "team",
  })
  if (!parsed) return null
  recordTeamSubscriptionSnapshot(db, parsed, hub, now)
  return parsed
}

// ---- Throttled Team OpenAI OAuth Active Poll (`wham/usage`) ----------------

const teamPollState = new WeakMap<
  Db,
  { grant: AbortSignal; lastAttemptAt: number; backoffUntil: number }
>()

export async function refreshTeamOpenAiUsage(
  db: Db,
  hub?: EventHub,
  options: {
    force?: boolean
    fetchImpl?: typeof fetch
    now?: () => number
    endpoint?: string
  } = {},
): Promise<SubscriptionUsageSnapshot | null> {
  if (!openaiOauthBrokerActive(db)) return null
  const nowFn = options.now ?? Date.now
  const now = nowFn()
  const grant = teamOpenAiGrant(db)
  const prev = teamPollState.get(db)
  const cooldown = options.force
    ? TEAM_FORCE_COOLDOWN_MS
    : TEAM_POLL_COOLDOWN_MS
  if (
    prev?.grant === grant &&
    (prev.backoffUntil > now || now - prev.lastAttemptAt < cooldown)
  )
    return null
  const state = { grant, lastAttemptAt: now, backoffUntil: 0 }
  teamPollState.set(db, state)
  const current = () =>
    teamPollState.get(db) === state &&
    !grant.aborted &&
    openaiOauthBrokerActive(db)

  try {
    const token = await getFreshOpenAiAccess(db, {
      fetchImpl: options.fetchImpl,
      now: nowFn,
    })
    if (!current()) return null
    const fetchImpl = options.fetchImpl ?? fetch
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token.access}`,
      Accept: "application/json",
      originator: "opencode",
      "user-agent": "opencode/open-bot",
    }
    if (token.accountId) headers["ChatGPT-Account-Id"] = token.accountId
    const res = await fetchImpl(
      options.endpoint ?? "https://chatgpt.com/backend-api/wham/usage",
      {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.any([grant, AbortSignal.timeout(10_000)]),
      },
    )
    if (!res.ok || !current()) {
      void res.body?.cancel().catch(() => {})
      if (res.status === 429)
        state.backoffUntil = now + RATE_LIMIT_BACKOFF_BASE_MS
      return null
    }
    const body = await readBoundedJson(res, 256 * 1024)
    if (!current()) return null
    const snapshot = parseWhamUsagePayload(body, now, {
      provider: "openai",
      scope: "team",
    })
    if (!snapshot) return null
    recordTeamSubscriptionSnapshot(db, snapshot, hub, now)
    return snapshot
  } catch {
    return null
  }
}

// ---- Read & Refresh APIs (Never wake sleeping desktops) --------------------

function applyStaleness(
  snapshot: SubscriptionUsageSnapshot,
  desktopRunning: boolean,
  now: number,
): SubscriptionUsageSnapshot {
  const aged = now - snapshot.observedAt > STALE_AFTER_MS
  const stale = snapshot.scope === "personal" ? !desktopRunning || aged : aged
  return { ...snapshot, stale }
}

async function syncDesktopUsage(
  db: Db,
  userId: string,
  hub: EventHub | undefined,
  now: number,
  refresh: boolean,
  fetchFn = fetchDesktopSubscriptionUsage,
) {
  // Reset rotates desktop credentials and deletion removes them. A poll
  // started on the old desktop must not repopulate the cleared settings.
  const token = db.desktop(userId)?.llmToken
  const live = await fetchFn(userId, refresh).catch(() => null)
  if (!live?.length || db.desktop(userId)?.llmToken !== token) return
  const user = db.userById(userId)
  if (user && !user.disabled) {
    recordPersonalSubscriptionSnapshots(db, userId, live, hub, now)
  }
}

/**
 * Sync the latest passive cache from a running desktop into SQLite and return
 * all merged snapshots visible to `userId` (team broker + personal desktop).
 * Never wakes a sleeping desktop.
 */
export async function readSubscriptionUsage(
  db: Db,
  userId: string,
  hub?: EventHub,
  options: {
    now?: number
    desktopPhaseFn?: typeof desktopPhase
    fetchDesktopFn?: typeof fetchDesktopSubscriptionUsage
  } = {},
): Promise<SubscriptionUsageResponse> {
  const now = options.now ?? Date.now()
  const phaseFn = options.desktopPhaseFn ?? desktopPhase
  const fetchFn = options.fetchDesktopFn ?? fetchDesktopSubscriptionUsage
  const running = (await phaseFn(userId).catch(() => "sleeping")) === "running"

  if (running) await syncDesktopUsage(db, userId, hub, now, false, fetchFn)

  return buildUsageResponse(db, userId, running, now)
}

/**
 * User-initiated throttled refresh: refreshes the team broker (if active) and
 * asks a running desktop's cli-bridge to poll connected subscription CLIs.
 * Never wakes a sleeping desktop.
 */
export async function refreshSubscriptionUsage(
  db: Db,
  userId: string,
  hub?: EventHub,
  options: {
    now?: number
    desktopPhaseFn?: typeof desktopPhase
    fetchDesktopFn?: typeof fetchDesktopSubscriptionUsage
    fetchImpl?: typeof fetch
  } = {},
): Promise<SubscriptionUsageResponse> {
  const now = options.now ?? Date.now()
  const phaseFn = options.desktopPhaseFn ?? desktopPhase
  const fetchFn = options.fetchDesktopFn ?? fetchDesktopSubscriptionUsage
  const running = (await phaseFn(userId).catch(() => "sleeping")) === "running"

  const tasks: Promise<unknown>[] = []
  if (openaiOauthBrokerActive(db)) {
    tasks.push(
      refreshTeamOpenAiUsage(db, hub, {
        force: true,
        fetchImpl: options.fetchImpl,
        now: () => now,
      }),
    )
  }
  if (running) {
    tasks.push(
      syncDesktopUsage(db, userId, hub, now, true, fetchFn).catch(() => {}),
    )
  }
  await Promise.all(tasks)
  return buildUsageResponse(db, userId, running, now)
}

/** Read only the team-scoped subscription usage (for Admin → Usage). */
export function readTeamSubscriptionUsage(
  db: Db,
  now = Date.now(),
): SubscriptionUsageSnapshot[] {
  if (!openaiOauthBrokerActive(db)) return []
  const stored = readSnapshots(db, TEAM_STATE_KEY, "team", now)
  return Object.values(stored)
    .filter((item): item is SubscriptionUsageSnapshot => Boolean(item))
    .map((item) => applyStaleness(item, true, now))
}

function buildUsageResponse(
  db: Db,
  userId: string,
  desktopRunning: boolean,
  now: number,
): SubscriptionUsageResponse {
  const items = readTeamSubscriptionUsage(db, now)
  const sharedOpenAi = items.some((item) => item.provider === "openai")
  const personalStored = readSnapshots(
    db,
    userStateKey(userId),
    "personal",
    now,
  )
  for (const entry of Object.values(personalStored)) {
    if (!entry) continue
    // In team broker mode, avoid duplicating team OpenAI OAuth with a stale
    // personal OpenAI OAuth entry.
    if (entry.provider === "openai" && sharedOpenAi) continue
    items.push(applyStaleness(entry, desktopRunning, now))
  }

  // Sort most urgent (lowest remaining %) first, then alphabetically.
  items.sort((a, b) => {
    const minA = Math.min(
      a.fiveHour?.remainingPercent ?? 100,
      a.weekly?.remainingPercent ?? 100,
    )
    const minB = Math.min(
      b.fiveHour?.remainingPercent ?? 100,
      b.weekly?.remainingPercent ?? 100,
    )
    if (minA !== minB) return minA - minB
    return a.label.localeCompare(b.label)
  })

  return {
    items,
    thresholdPercent: LOW_REMAINING_THRESHOLD,
    refreshedAt: now,
  }
}

// ---- Background Monitor ----------------------------------------------------

export function startSubscriptionUsageMonitor(
  db: Db,
  hub?: EventHub,
  intervalMs = MONITOR_INTERVAL_MS,
) {
  const desktopLastActivePoll = new Map<string, number>()
  return monitorInterval(async () => {
    const now = Date.now()
    // 1. Poll shared Team OpenAI OAuth broker if active and stale.
    if (openaiOauthBrokerActive(db)) {
      const team = readTeamSubscriptionUsage(db, now)
      const newest = team[0]?.observedAt ?? 0
      if (now - newest >= DESKTOP_ACTIVE_POLL_TTL_MS) {
        await refreshTeamOpenAiUsage(db, hub, { force: false })
      }
    }
    // 2. Sync running desktops' passive cli-bridge cache (never wakes
    // sleeping desktops). Trigger a throttled active poll only every 10m.
    const active = new Set(db.activeDesktops(0).map((row) => row.userId))
    for (const id of desktopLastActivePoll.keys()) {
      if (!active.has(id)) desktopLastActivePoll.delete(id)
    }
    if (!active.size) return
    const state = await backgroundInventory()
    for (const userId of active) {
      if (state(userId) !== "running") continue
      if ((await desktopPhase(userId).catch(() => "sleeping")) !== "running")
        continue
      const lastPoll = desktopLastActivePoll.get(userId) ?? 0
      const shouldPoll = now - lastPoll >= DESKTOP_ACTIVE_POLL_TTL_MS
      if (shouldPoll) desktopLastActivePoll.set(userId, now)
      await syncDesktopUsage(db, userId, hub, now, shouldPoll)
    }
  }, intervalMs)
}
