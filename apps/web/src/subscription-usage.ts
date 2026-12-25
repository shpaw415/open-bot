import { useCallback, useEffect, useState } from "react"
import {
  type AccountSwitchResult,
  activateProviderAccount,
  fetchProviderAccounts,
  fetchSubscriptionUsage,
  type ProviderAccountsResponse,
  type ProviderAccountSummary,
  refreshProviderAccounts,
  refreshSubscriptionUsage,
  type SubscriptionProviderId,
  type SubscriptionUsageResponse,
  type SubscriptionUsageSnapshot,
  type SubscriptionWindow,
  type SubscriptionWindowId,
} from "./api"
import { useEventStream } from "./hooks"

export const DEFAULT_ALERT_THRESHOLD = 5
export const WARNING_REMAINING_THRESHOLD = 15

export type UsageTone = "ok" | "warning" | "critical"

/** True when a cached window's reset timestamp has already passed. */
export function isWindowReset(
  win: SubscriptionWindow | null | undefined,
  now = Date.now(),
): boolean {
  return Boolean(
    win?.resetsAt && Number.isFinite(win.resetsAt) && win.resetsAt <= now,
  )
}

export function usageTone(
  remainingPercent: number,
  threshold = DEFAULT_ALERT_THRESHOLD,
): UsageTone {
  if (remainingPercent <= threshold) return "critical"
  if (remainingPercent <= WARNING_REMAINING_THRESHOLD) return "warning"
  return "ok"
}

export function windowTone(
  win: SubscriptionWindow | null | undefined,
  threshold = DEFAULT_ALERT_THRESHOLD,
  now = Date.now(),
): UsageTone {
  if (!win || isWindowReset(win, now)) return "ok"
  return usageTone(win.remainingPercent, threshold)
}

/** Worst (most urgent) active tone across a provider's 5h and weekly windows. */
export function snapshotTone(
  item: SubscriptionUsageSnapshot,
  threshold = DEFAULT_ALERT_THRESHOLD,
  now = Date.now(),
): UsageTone {
  const tones = [
    windowTone(item.fiveHour, threshold, now),
    windowTone(item.weekly, threshold, now),
  ]
  if (tones.includes("critical")) return "critical"
  if (tones.includes("warning")) return "warning"
  return "ok"
}

/** True when any non-reset window of this snapshot is exhausted (0% left). */
export function snapshotExhausted(
  item: SubscriptionUsageSnapshot,
  now = Date.now(),
): boolean {
  const active = [item.fiveHour, item.weekly].filter(
    (w): w is SubscriptionWindow => Boolean(w) && !isWindowReset(w, now),
  )
  return active.some((w) => w.remainingPercent <= 0)
}

/** Pick the single most urgent window (for ultra-compact narrow composer pills). */
export function mostUrgentWindow(
  item: SubscriptionUsageSnapshot,
  now = Date.now(),
): { id: SubscriptionWindowId; win: SubscriptionWindow } | null {
  const entries: { id: SubscriptionWindowId; win: SubscriptionWindow }[] = []
  if (item.fiveHour) entries.push({ id: "five_hour", win: item.fiveHour })
  if (item.weekly) entries.push({ id: "weekly", win: item.weekly })
  if (entries.length === 0) return null
  if (entries.length === 1) return entries[0] ?? null
  const [a, b] = entries
  if (!a || !b) return entries[0] ?? null
  const aReset = isWindowReset(a.win, now)
  const bReset = isWindowReset(b.win, now)
  if (aReset && !bReset) return b
  if (bReset && !aReset) return a
  return a.win.remainingPercent <= b.win.remainingPercent ? a : b
}

/**
 * Format a percentage cleanly: integers stay crisp ("42 %"), while low
 * fractional values below 5% keep 1 decimal ("4,5 %" / "4.5%") so alert
 * edge cases never round misleadingly.
 */
export function formatPercent(value: number, fr = true): string {
  const clamped = Math.max(0, Math.min(100, value))
  const keepDecimal =
    clamped > 0 && clamped < 5 && Math.abs(clamped % 1) >= 0.05
  const formatted = keepDecimal
    ? clamped.toFixed(1).replace(".", fr ? "," : ".")
    : String(Math.round(clamped))
  return fr ? `${formatted} %` : `${formatted}%`
}

/**
 * Locale-aware relative timestamp ("à l’instant" / "just now", "il y a 2 min"
 * / "2 minutes ago") for both French and English views.
 */
export function formatRelativeAgo(
  ts: number | null | undefined,
  now = Date.now(),
  fr = true,
): string {
  if (!ts || !Number.isFinite(ts)) return ""
  const rtf = new Intl.RelativeTimeFormat(fr ? "fr-CA" : "en-US", {
    numeric: "auto",
  })
  const minutes = Math.max(0, Math.round((now - ts) / 60_000))
  if (minutes < 1) return fr ? "à l’instant" : "just now"
  if (minutes < 60) return rtf.format(-minutes, "minute")
  const hours = Math.round(minutes / 60)
  if (hours < 24) return rtf.format(-hours, "hour")
  const days = Math.round(hours / 24)
  if (days < 7) return rtf.format(-days, "day")
  return new Date(ts).toLocaleDateString(fr ? "fr-CA" : "en-US", {
    day: "numeric",
    month: "short",
  })
}

/**
 * Human countdown to a window reset: "dans 2 h 14" / "in 2h 14m",
 * "dans 3 j 5 h" / "in 3d 5h", or "bientôt" / "soon".
 * Returns "" when `resetsAt` is missing or already in the past.
 */
export function formatResetCountdown(
  resetsAt: number | null,
  now = Date.now(),
  fr = true,
): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return ""
  const diffMs = resetsAt - now
  if (diffMs <= 0) return ""
  if (diffMs <= 60_000) return fr ? "bientôt" : "soon"
  const totalMinutes = Math.round(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days >= 1) {
    return hours > 0
      ? fr
        ? `dans ${days} j ${hours} h`
        : `in ${days}d ${hours}h`
      : fr
        ? `dans ${days} j`
        : `in ${days}d`
  }
  if (hours >= 1) {
    return minutes > 0
      ? fr
        ? `dans ${hours} h ${String(minutes).padStart(2, "0")}`
        : `in ${hours}h ${minutes}m`
      : fr
        ? `dans ${hours} h`
        : `in ${hours}h`
  }
  return fr ? `dans ${minutes} min` : `in ${minutes}m`
}

export function formatResetClock(
  resetsAt: number | null,
  fr = true,
  now = Date.now(),
): string {
  if (!resetsAt || !Number.isFinite(resetsAt) || resetsAt <= now) return ""
  const locale = fr ? "fr-CA" : "en-US"
  const date = new Date(resetsAt)
  const sameDay = date.toDateString() === new Date(now).toDateString()
  if (sameDay) {
    return date.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
    })
  }
  return date.toLocaleString(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function windowLabel(
  id: SubscriptionWindowId,
  fr = true,
  compact = false,
): string {
  if (id === "five_hour") {
    return compact ? (fr ? "5 h" : "5h") : fr ? "Limite de 5 heures" : "5-hour limit"
  }
  return compact
    ? fr
      ? "7 j"
      : "7d"
    : fr
      ? "Limite hebdomadaire"
      : "Weekly limit"
}

function capitalizePlan(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

/**
 * Deduplicated plan/scope badge label ("Équipe", "Plus", "Équipe · Plus",
 * never "Team · Team" or "Équipe · Team").
 */
export function planBadgeLabel(
  item: SubscriptionUsageSnapshot,
  fr = true,
): string | null {
  const plan = item.planType ? capitalizePlan(item.planType) : ""
  if (item.scope === "team") {
    const teamWord = fr ? "Équipe" : "Team"
    if (!plan || /^(team|équipe|equipe)$/i.test(plan)) return teamWord
    return `${teamWord} · ${plan}`
  }
  return plan || null
}

/**
 * Match an active chat model key ("provider/model") to its subscription
 * snapshot. Prefers `personal` if both scopes exist for the same provider.
 */
export function activeProviderUsage(
  items: readonly SubscriptionUsageSnapshot[],
  modelKey: string | null | undefined,
): SubscriptionUsageSnapshot | null {
  if (!modelKey || items.length === 0) return null
  const provider = modelKey.split("/")[0]?.trim() as
    | SubscriptionProviderId
    | undefined
  if (!provider) return null
  return (
    items.find(
      (item) => item.provider === provider && item.scope === "personal",
    ) ??
    items.find((item) => item.provider === provider) ??
    null
  )
}

export type LowRemainingAlert = {
  id: string
  provider: SubscriptionProviderId
  label: string
  scope: "personal" | "team"
  window: SubscriptionWindowId
  remainingPercent: number
  usedPercent: number
  resetsAt: number | null
  exhausted: boolean
}

export function lowRemainingAlerts(
  items: readonly SubscriptionUsageSnapshot[],
  threshold = DEFAULT_ALERT_THRESHOLD,
  now = Date.now(),
): LowRemainingAlert[] {
  const out: LowRemainingAlert[] = []
  for (const item of items) {
    const windows: [SubscriptionWindowId, SubscriptionWindow | null][] = [
      ["five_hour", item.fiveHour],
      ["weekly", item.weekly],
    ]
    for (const [window, win] of windows) {
      if (!win || isWindowReset(win, now) || win.remainingPercent > threshold)
        continue
      out.push({
        id: `sub-${item.scope}-${item.provider}-${window}`,
        provider: item.provider,
        label: item.label,
        scope: item.scope,
        window,
        remainingPercent: win.remainingPercent,
        usedPercent: win.usedPercent,
        resetsAt: win.resetsAt,
        exhausted: win.remainingPercent <= 0,
      })
    }
  }
  return out.sort((a, b) => a.remainingPercent - b.remainingPercent)
}

/**
 * Lightweight ticking clock so countdowns and "updated ago" labels stay fresh
 * while a surface is open/visible, without ticking in background tabs.
 */
export function useNow(intervalMs = 30_000, active = true): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const tick = () => {
      if (typeof document === "undefined" || !document.hidden) {
        setNow(Date.now())
      }
    }
    const timer = window.setInterval(tick, intervalMs)
    const onVis = () => {
      if (!document.hidden) setNow(Date.now())
    }
    document.addEventListener("visibilitychange", onVis)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVis)
    }
  }, [intervalMs, active])
  return now
}

// ---- Shared Reactive Store (single-flight across Composer / Home / Providers)

type StoreState = {
  data: SubscriptionUsageResponse | null
  loading: boolean
  refreshing: boolean
  error: string
  lastStatusAt: number | null
}

const emptyStore: StoreState = {
  data: null,
  loading: false,
  refreshing: false,
  error: "",
  lastStatusAt: null,
}
let store = emptyStore
let pending: {
  controller: AbortController
  refresh: boolean
  request: Promise<SubscriptionUsageResponse | null>
} | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // isolate subscriber errors
    }
  }
}

export function resetSubscriptionUsageStore() {
  pending?.controller.abort()
  pending = null
  store = emptyStore
  emit()
}

// A refresh includes the latest passive data. Readers can join it, but an
// earlier passive read must never overwrite a refresh or a new session.
function requestUsage(refresh: boolean) {
  if (pending && (!refresh || pending.refresh)) return pending.request
  pending?.controller.abort()
  const controller = new AbortController()
  const read = refresh ? refreshSubscriptionUsage : fetchSubscriptionUsage
  const request = read(controller.signal)
    .then((data) => {
      if (controller.signal.aborted) return null
      store = { ...emptyStore, data, lastStatusAt: Date.now() }
      return data
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted) return null
      store = {
        ...store,
        loading: false,
        refreshing: false,
        error: err instanceof Error ? err.message : "failed",
      }
      return null
    })
    .finally(() => {
      if (pending?.controller !== controller) return
      pending = null
      emit()
    })
  pending = { controller, refresh, request }
  store = {
    ...store,
    loading: !refresh && !store.data,
    refreshing: refresh,
    error: "",
  }
  emit()
  return request
}

export function loadSubscriptionUsage() {
  return requestUsage(false)
}

export function triggerSubscriptionUsageRefresh() {
  return requestUsage(true)
}

export function useSubscriptionUsage(enabled = true) {
  const [snap, setSnap] = useState<StoreState>(emptyStore)
  const { subscribe } = useEventStream(enabled)

  useEffect(() => {
    const onChange = () => setSnap(store)
    listeners.add(onChange)
    onChange()
    if (enabled) void loadSubscriptionUsage()
    return () => {
      listeners.delete(onChange)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    return subscribe((event) => {
      if (
        event.type === "subscription.usage.changed" ||
        event.type === "subscription.notice"
      ) {
        void loadSubscriptionUsage()
      }
    })
  }, [enabled, subscribe])

  const refresh = useCallback(() => {
    void triggerSubscriptionUsageRefresh()
  }, [])

  const reload = useCallback(() => {
    void loadSubscriptionUsage()
  }, [])

  return {
    items: snap.data?.items ?? [],
    thresholdPercent: snap.data?.thresholdPercent ?? DEFAULT_ALERT_THRESHOLD,
    refreshedAt: snap.data?.refreshedAt ?? null,
    loading: snap.loading,
    refreshing: snap.refreshing,
    error: snap.error,
    lastStatusAt: snap.lastStatusAt,
    refresh,
    reload,
  }
}

// ---- Multi-Account OAuth Profiles Reactive Store ---------------------------

type AccountsStoreState = {
  data: ProviderAccountsResponse | null
  loading: boolean
  refreshing: boolean
  switchingId: string | null
  error: string
  notice: string
}

let accountsStore: AccountsStoreState = {
  data: null,
  loading: false,
  refreshing: false,
  switchingId: null,
  error: "",
  notice: "",
}
let inflightAccountsLoad: Promise<ProviderAccountsResponse | null> | null = null
let inflightAccountsRefresh: Promise<ProviderAccountsResponse | null> | null =
  null
const accountListeners = new Set<() => void>()

function emitAccounts() {
  for (const listener of [...accountListeners]) {
    try {
      listener()
    } catch {
      // isolate subscriber errors
    }
  }
}

export function resetProviderAccountsStore() {
  accountsStore = {
    data: null,
    loading: false,
    refreshing: false,
    switchingId: null,
    error: "",
    notice: "",
  }
  inflightAccountsLoad = null
  inflightAccountsRefresh = null
  emitAccounts()
}

export function seedProviderAccountsStore(
  data: ProviderAccountsResponse | null,
) {
  accountsStore = {
    data,
    loading: false,
    refreshing: false,
    switchingId: null,
    error: "",
    notice: "",
  }
  emitAccounts()
}

export function loadProviderAccounts(): Promise<ProviderAccountsResponse | null> {
  if (inflightAccountsLoad) return inflightAccountsLoad
  accountsStore = {
    ...accountsStore,
    loading: accountsStore.data === null,
    error: "",
  }
  emitAccounts()
  const req = fetchProviderAccounts()
    .then((data) => {
      accountsStore = {
        ...accountsStore,
        data,
        loading: false,
        error: "",
      }
      emitAccounts()
      return data
    })
    .catch((err: unknown) => {
      accountsStore = {
        ...accountsStore,
        loading: false,
        error: err instanceof Error ? err.message : "failed",
      }
      emitAccounts()
      return null
    })
    .finally(() => {
      if (inflightAccountsLoad === req) inflightAccountsLoad = null
    })
  inflightAccountsLoad = req
  return req
}

export function triggerProviderAccountsRefresh(): Promise<ProviderAccountsResponse | null> {
  if (inflightAccountsRefresh) return inflightAccountsRefresh
  accountsStore = { ...accountsStore, refreshing: true, error: "" }
  emitAccounts()
  const req = refreshProviderAccounts()
    .then((data) => {
      accountsStore = {
        ...accountsStore,
        data,
        loading: false,
        refreshing: false,
        error: "",
      }
      emitAccounts()
      return data
    })
    .catch((err: unknown) => {
      accountsStore = {
        ...accountsStore,
        refreshing: false,
        error: err instanceof Error ? err.message : "failed",
      }
      emitAccounts()
      return null
    })
    .finally(() => {
      if (inflightAccountsRefresh === req) inflightAccountsRefresh = null
    })
  inflightAccountsRefresh = req
  return req
}

export const PROVIDER_DISPLAY_LABELS: Record<SubscriptionProviderId, string> = {
  openai: "ChatGPT (OpenAI)",
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
}

export function providerDisplayLabel(provider: SubscriptionProviderId): string {
  return PROVIDER_DISPLAY_LABELS[provider] ?? provider
}

export function formatAccountSwitchError(err: unknown, fr = true): string {
  const code =
    err && typeof err === "object" && "body" in err
      ? String((err as { body?: { code?: unknown } }).body?.code ?? "")
      : ""
  const msg = err instanceof Error ? err.message : ""
  if (code === "team_broker_active" || msg.includes("team_broker_active") || msg.includes("Team OpenAI broker")) {
    return fr
      ? "OpenAI personnel est en pause tant que le courtier OpenAI d’équipe est actif."
      : "Personal OpenAI is paused while the Team OpenAI broker is active."
  }
  if (code === "reauth_required" || msg.includes("reauth_required")) {
    return fr
      ? "Ce compte nécessite une reconnexion avant de pouvoir être activé."
      : "This account requires re-authentication before it can be activated."
  }
  if (code === "bridge_unavailable" || msg.includes("bridge_unavailable")) {
    return fr
      ? "Le pont CLI est temporairement indisponible ; réessayez dans quelques secondes."
      : "CLI bridge is temporarily unavailable; try switching again shortly."
  }
  if (msg) return msg
  return fr
    ? "Impossible de changer de compte pour le moment."
    : "Could not switch account right now."
}

export async function switchProviderAccountNow(
  accountId: string,
  opts?: { force?: boolean; fr?: boolean },
): Promise<AccountSwitchResult | null> {
  const fr = opts?.fr ?? true
  accountsStore = {
    ...accountsStore,
    switchingId: accountId,
    error: "",
    notice: "",
  }
  emitAccounts()
  try {
    const result = await activateProviderAccount(accountId, {
      force: opts?.force,
    })
    const notice =
      result.status === "queued_for_boot"
        ? fr
          ? "Compte changé — actif au prochain démarrage de l’environnement."
          : "Switched — applies next time your desktop starts."
        : result.status === "pending_drain"
          ? fr
            ? "En file d’attente — changement dès la fin des discussions en cours."
            : "Queued — switching once active chats finish."
          : ""
    accountsStore = {
      ...accountsStore,
      switchingId: null,
      error: "",
      notice,
    }
    emitAccounts()
    void loadProviderAccounts()
    void loadSubscriptionUsage()
    return result
  } catch (err: unknown) {
    accountsStore = {
      ...accountsStore,
      switchingId: null,
      error: formatAccountSwitchError(err, fr),
    }
    emitAccounts()
    return null
  }
}

export function useProviderAccounts(enabled = true) {
  const [snap, setSnap] = useState<AccountsStoreState>(() => accountsStore)
  const { subscribe } = useEventStream(enabled)

  useEffect(() => {
    const onChange = () => setSnap(accountsStore)
    accountListeners.add(onChange)
    onChange()
    if (enabled) void loadProviderAccounts()
    return () => {
      accountListeners.delete(onChange)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    return subscribe((event) => {
      if (
        event.type === "provider.accounts.changed" ||
        event.type === "subscription.usage.changed"
      ) {
        void loadProviderAccounts()
      }
    })
  }, [enabled, subscribe])

  const refresh = useCallback(() => {
    void triggerProviderAccountsRefresh()
  }, [])

  const reload = useCallback(() => {
    void loadProviderAccounts()
  }, [])

  const switchAccount = useCallback(
    (accountId: string, opts?: { force?: boolean; fr?: boolean }) =>
      switchProviderAccountNow(accountId, opts),
    [],
  )

  return {
    accounts: (snap.data?.accounts ?? []) as ProviderAccountSummary[],
    pendingSwitches: snap.data?.pendingSwitches ?? {},
    thresholdPercent: snap.data?.thresholdPercent ?? DEFAULT_ALERT_THRESHOLD,
    refreshedAt: snap.data?.refreshedAt ?? null,
    loading: snap.loading,
    refreshing: snap.refreshing,
    switchingId: snap.switchingId,
    error: snap.error,
    notice: snap.notice,
    refresh,
    reload,
    switchAccount,
  }
}
