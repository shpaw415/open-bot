import Popover from "@shpaw415/mui-lite/Popover"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import type {
  SubscriptionUsageSnapshot,
  SubscriptionWindow,
  SubscriptionWindowId,
} from "./api"
import { useBackLayer } from "./back-nav"
import { ChevronDownIcon, CloseIcon, RefreshIcon } from "./icons"
import { hasProviderLogo, ProviderLogo } from "./provider-logos"
import {
  DEFAULT_ALERT_THRESHOLD,
  formatPercent,
  formatRelativeAgo,
  formatResetClock,
  formatResetCountdown,
  isWindowReset,
  loadSubscriptionUsage,
  mostUrgentWindow,
  planBadgeLabel,
  snapshotTone,
  type UsageTone,
  useNow,
  windowLabel,
  windowTone,
} from "./subscription-usage"
import "./subscription-usage.css"

/** Non-color status glyph so warning & critical never rely on color alone (WCAG 1.4.1). */
function StatusGlyph({
  tone,
  size = 13,
}: {
  tone: UsageTone
  size?: number
}) {
  if (tone === "ok") return null
  if (tone === "warning") {
    return (
      <span className="ob-sub-status-glyph" data-tone="warning" aria-hidden="true">
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
          <path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z" />
        </svg>
      </span>
    )
  }
  return (
    <span className="ob-sub-status-glyph" data-tone="critical" aria-hidden="true">
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z" />
      </svg>
    </span>
  )
}

function WindowMeter({
  id,
  win,
  threshold,
  fr,
  now,
}: {
  id: SubscriptionWindowId
  win: SubscriptionWindow
  threshold: number
  fr: boolean
  now: number
}) {
  const pastReset = isWindowReset(win, now)
  const tone = windowTone(win, threshold, now)
  const label = windowLabel(id, fr, false)
  const remText = formatPercent(win.remainingPercent, fr)
  const usedText = formatPercent(win.usedPercent, fr)
  const countdown = formatResetCountdown(win.resetsAt, now, fr)
  const clock = formatResetClock(win.resetsAt, fr, now)
  const exhausted = !pastReset && win.remainingPercent <= 0
  const fillWidth = pastReset
    ? 100
    : Math.max(0, Math.min(100, win.remainingPercent))
  const ariaValueText = pastReset
    ? fr
      ? "Fenêtre réinitialisée — actualisez pour voir le nouveau solde"
      : "Window reset — refresh to see the updated balance"
    : fr
      ? `${remText} restant (${usedText} utilisé)${countdown ? `, réinitialisation ${countdown}` : ""}`
      : `${remText} remaining (${usedText} used)${countdown ? `, resets ${countdown}` : ""}`

  return (
    <div
      className="ob-sub-meter"
      data-tone={tone}
      data-exhausted={exhausted ? "true" : undefined}
      data-reset={pastReset ? "true" : undefined}
    >
      <div className="ob-sub-meter-top">
        <span className="ob-sub-meter-label">{label}</span>
        <span className="ob-sub-meter-value">
          <StatusGlyph tone={tone} size={13} />
          {pastReset
            ? fr
              ? "Réinitialisée"
              : "Reset"
            : exhausted
              ? fr
                ? "Épuisée (0 %)"
                : "Exhausted (0%)"
              : fr
                ? `${remText} restant`
                : `${remText} left`}
        </span>
      </div>
      <div
        className="ob-sub-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pastReset ? 100 : win.remainingPercent)}
        aria-valuetext={ariaValueText}
      >
        <div
          className={`ob-sub-fill ${fillWidth > 0 ? "is-nonzero" : ""}`}
          style={{ width: `${fillWidth}%` }}
        />
        <span
          className="ob-sub-threshold-tick"
          style={{ left: `${threshold}%` }}
          aria-hidden="true"
        />
      </div>
      <div className="ob-sub-meter-meta">
        <span>
          {pastReset
            ? fr
              ? "Nouvelle fenêtre en cours"
              : "New window active"
            : fr
              ? `${usedText} utilisé`
              : `${usedText} used`}
        </span>
        {pastReset ? (
          <span className="ob-sub-reset-note">
            {fr
              ? "Actualiser pour synchroniser"
              : "Refresh to sync"}
          </span>
        ) : countdown ? (
          <span title={clock || undefined}>
            {fr ? `Réinit. ${countdown}` : `Resets ${countdown}`}
            {clock ? ` · ${clock}` : ""}
          </span>
        ) : null}
      </div>
    </div>
  )
}

export function SubscriptionUsageMeters({
  item,
  threshold = DEFAULT_ALERT_THRESHOLD,
  fr = true,
  grid = false,
  now,
}: {
  item: SubscriptionUsageSnapshot
  threshold?: number
  fr?: boolean
  grid?: boolean
  now?: number
}) {
  const liveNow = useNow(30_000, now === undefined)
  const currentNow = now ?? liveNow
  if (!item.fiveHour && !item.weekly) return null
  return (
    <div className={`ob-sub-meters ${grid ? "is-grid" : ""}`}>
      {item.fiveHour ? (
        <WindowMeter
          id="five_hour"
          win={item.fiveHour}
          threshold={threshold}
          fr={fr}
          now={currentNow}
        />
      ) : null}
      {item.weekly ? (
        <WindowMeter
          id="weekly"
          win={item.weekly}
          threshold={threshold}
          fr={fr}
          now={currentNow}
        />
      ) : null}
    </div>
  )
}

function FreshnessText({
  observedAt,
  stale,
  now,
  fr,
}: {
  observedAt: number
  stale?: boolean
  now: number
  fr: boolean
}) {
  const ago = formatRelativeAgo(observedAt, now, fr)
  if (stale) {
    return (
      <span>
        {fr
          ? `En cache${ago ? ` · ${ago}` : ""}`
          : `Cached${ago ? ` · ${ago}` : ""}`}
      </span>
    )
  }
  return (
    <span>
      {fr
        ? `Mis à jour ${ago || "à l’instant"}`
        : `Updated ${ago || "just now"}`}
    </span>
  )
}

/**
 * Compact pill placed in the chat composer row next to the model picker.
 * Uses a portaled `mui-lite/Popover` so `.ob-composer-actions`'s overflow
 * clipping and container containment can never hide or trap it.
 */
export function SubscriptionUsagePill({
  item,
  threshold = DEFAULT_ALERT_THRESHOLD,
  refreshing = false,
  error = "",
  compact = false,
  disabled = false,
  onRefresh,
  onManage,
  fr = true,
  defaultOpen = false,
  now: fixedNow,
}: {
  item: SubscriptionUsageSnapshot | null
  threshold?: number
  refreshing?: boolean
  error?: string
  /** Narrow composer (mobile / docked chat): show only the most urgent window on the pill. */
  compact?: boolean
  /** True when the composer is folded slim — auto-closes the popover. */
  disabled?: boolean
  onRefresh?: () => void
  onManage?: () => void
  fr?: boolean
  /** For tests or controlled previews. */
  defaultOpen?: boolean
  now?: number
}) {
  const [open, setOpen] = useState(defaultOpen)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const resetReloadedRef = useRef<string>("")
  const dialogId = useId()
  const liveNow = useNow(30_000, fixedNow === undefined && Boolean(item))
  const now = fixedNow ?? liveNow

  const closePopover = useCallback(() => {
    setOpen(false)
    window.requestAnimationFrame(() => triggerRef.current?.focus())
  }, [])

  useBackLayer(open, closePopover, { name: "subscription-usage" })

  // Folded slim composer must never leave an orphaned popover open.
  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  // Move focus into the dialog on open for keyboard & screen-reader users.
  useEffect(() => {
    if (!open) return
    const frame = window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  // Trigger a single debounced background sync when a visible window's reset passes.
  useEffect(() => {
    if (!item || fixedNow !== undefined) return
    const resetSig = [
      isWindowReset(item.fiveHour, now) ? item.fiveHour?.resetsAt : "",
      isWindowReset(item.weekly, now) ? item.weekly?.resetsAt : "",
    ]
      .filter(Boolean)
      .join(",")
    if (resetSig && resetReloadedRef.current !== resetSig) {
      resetReloadedRef.current = resetSig
      void loadSubscriptionUsage()
    }
  }, [item, now, fixedNow])

  if (!item || (!item.fiveHour && !item.weekly)) return null

  const tone = snapshotTone(item, threshold, now)
  const badge = planBadgeLabel(item, fr)
  const lowAlert = tone === "critical"
  const activeError = error || item.error || ""

  const urgent = mostUrgentWindow(item, now)
  const showFiveHour = Boolean(item.fiveHour) && (!compact || urgent?.id === "five_hour")
  const showWeekly = Boolean(item.weekly) && (!compact || urgent?.id === "weekly")

  const fiveHourTone = windowTone(item.fiveHour, threshold, now)
  const weeklyTone = windowTone(item.weekly, threshold, now)

  const summaryParts: string[] = []
  const ariaParts: string[] = []
  if (item.fiveHour) {
    const reset = isWindowReset(item.fiveHour, now)
    const val = reset
      ? fr
        ? "réinit."
        : "reset"
      : formatPercent(item.fiveHour.remainingPercent, fr)
    const w = windowLabel("five_hour", fr, true)
    summaryParts.push(`${w} ${val}`)
    ariaParts.push(
      reset
        ? `${w} ${fr ? "réinitialisée" : "reset"}`
        : `${w} ${val} ${fr ? "restant" : "remaining"}`,
    )
  }
  if (item.weekly) {
    const reset = isWindowReset(item.weekly, now)
    const val = reset
      ? fr
        ? "réinit."
        : "reset"
      : formatPercent(item.weekly.remainingPercent, fr)
    const w = windowLabel("weekly", fr, true)
    summaryParts.push(`${w} ${val}`)
    ariaParts.push(
      reset
        ? `${w} ${fr ? "réinitialisée" : "reset"}`
        : `${w} ${val} ${fr ? "restant" : "remaining"}`,
    )
  }
  const ariaLabel = fr
    ? `Limites d’abonnement ${item.label} : ${ariaParts.join(", ")}${lowAlert ? " — seuil d’alerte atteint" : ""}`
    : `${item.label} subscription limits: ${ariaParts.join(", ")}${lowAlert ? " — alert threshold reached" : ""}`
  const tooltip = fr
    ? `${item.label} · ${summaryParts.join(" · ")} — cliquer pour les détails`
    : `${item.label} · ${summaryParts.join(" · ")} — click for details`

  const popoverBody = (
    <div
      id={dialogId}
      role="dialog"
      aria-label={
        fr
          ? `Utilisation de l’abonnement ${item.label}`
          : `${item.label} subscription usage`
      }
      className="ob-sub-popover"
    >
      <div className="ob-sub-pop-head">
        {hasProviderLogo(item.provider) ? (
          <ProviderLogo id={item.provider} size={20} />
        ) : null}
        <div className="ob-sub-pop-title">
          <strong>{item.label}</strong>
          {badge || lowAlert ? (
            <div className="ob-sub-badges">
              {badge ? <span className="ob-sub-badge">{badge}</span> : null}
              {lowAlert ? (
                <span className="ob-sub-badge" data-tone="critical">
                  <StatusGlyph tone="critical" size={11} />
                  {fr ? `≤ ${threshold} %` : `≤ ${threshold}%`}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="ob-sub-pop-actions">
          {onRefresh ? (
            <button
              type="button"
              className="ob-sub-icon-btn"
              disabled={refreshing}
              aria-label={
                fr
                  ? "Actualiser les limites d’abonnement"
                  : "Refresh subscription limits"
              }
              title={fr ? "Actualiser" : "Refresh"}
              onClick={onRefresh}
            >
              <RefreshIcon
                width={16}
                height={16}
                className={refreshing ? "ob-sub-spin" : undefined}
              />
            </button>
          ) : null}
          <button
            ref={closeBtnRef}
            type="button"
            className="ob-sub-icon-btn"
            aria-label={fr ? "Fermer" : "Close"}
            title={fr ? "Fermer" : "Close"}
            onClick={closePopover}
          >
            <CloseIcon width={16} height={16} />
          </button>
        </div>
      </div>

      {lowAlert ? (
        <div className="ob-sub-alert-banner" role="alert">
          <StatusGlyph tone="critical" size={15} />
          <span>
            {fr
              ? `Seuil critique atteint (≤ ${threshold} % restant). Envisagez de changer de modèle ou de mettre en pause les tâches lourdes.`
              : `Critical threshold reached (≤ ${threshold}% remaining). Consider switching models or pausing heavy jobs.`}
          </span>
        </div>
      ) : null}

      {activeError ? (
        <div className="ob-sub-error-note" role="status" aria-live="polite">
          <span>
            {fr
              ? "Actualisation impossible — affichage des dernières données."
              : "Could not refresh — showing last known data."}
          </span>
          {onRefresh ? (
            <button
              type="button"
              className="ob-sub-link-btn"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {fr ? "Réessayer" : "Retry"}
            </button>
          ) : null}
        </div>
      ) : null}

      <SubscriptionUsageMeters
        item={item}
        threshold={threshold}
        fr={fr}
        now={now}
      />

      <div className="ob-sub-threshold-legend">
        <span className="ob-sub-legend-swatch" aria-hidden="true" />
        <span>
          {fr
            ? `Repère rouge : seuil d’alerte à ${threshold} % restant`
            : `Red marker: alert threshold at ${threshold}% remaining`}
        </span>
      </div>

      <div className="ob-sub-pop-foot">
        <FreshnessText
          observedAt={item.observedAt}
          stale={item.stale}
          now={now}
          fr={fr}
        />
        {onManage ? (
          <button
            type="button"
            className="ob-sub-link-btn"
            onClick={() => {
              setOpen(false)
              onManage()
            }}
          >
            {fr ? "Services IA →" : "AI accounts →"}
          </button>
        ) : null}
      </div>
    </div>
  )

  return (
    <div className="ob-sub-pill-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="ob-sub-pill"
        data-tone={tone}
        title={tooltip}
        aria-haspopup="dialog"
        aria-expanded={open && !disabled}
        aria-controls={open && !disabled ? dialogId : undefined}
        aria-label={ariaLabel}
        onClick={() => setOpen((prev) => !prev)}
      >
        {tone === "ok" ? (
          <span className="ob-sub-pill-dot" aria-hidden="true" />
        ) : (
          <StatusGlyph tone={tone} size={13} />
        )}
        {showFiveHour && item.fiveHour ? (
          <span className="ob-sub-pill-metric" data-tone={fiveHourTone}>
            <span className="ob-sub-pill-tag">
              {windowLabel("five_hour", fr, true)}
            </span>
            <span>
              {isWindowReset(item.fiveHour, now)
                ? fr
                  ? "réinit."
                  : "reset"
                : formatPercent(item.fiveHour.remainingPercent, fr)}
            </span>
          </span>
        ) : null}
        {showFiveHour && showWeekly ? (
          <span className="ob-sub-pill-sep" aria-hidden="true">
            ·
          </span>
        ) : null}
        {showWeekly && item.weekly ? (
          <span className="ob-sub-pill-metric" data-tone={weeklyTone}>
            <span className="ob-sub-pill-tag">
              {windowLabel("weekly", fr, true)}
            </span>
            <span>
              {isWindowReset(item.weekly, now)
                ? fr
                  ? "réinit."
                  : "reset"
                : formatPercent(item.weekly.remainingPercent, fr)}
            </span>
          </span>
        ) : null}
        <span className="ob-sub-pill-chevron" aria-hidden="true">
          <ChevronDownIcon width={14} height={14} />
        </span>
      </button>

      {open && !disabled ? (
        typeof document !== "undefined" && triggerRef.current ? (
          <Popover
            open
            disableScrollLock
            className="ob-sub-popover-root"
            anchorEl={triggerRef.current}
            anchorOrigin={{ vertical: -8, horizontal: "right" }}
            transformOrigin={{ vertical: "bottom", horizontal: "right" }}
            marginThreshold={16}
            onClose={closePopover}
            slotProps={{
              paper: { className: "ob-sub-popover-paper" },
            }}
          >
            {popoverBody}
          </Popover>
        ) : (
          popoverBody
        )
      ) : null}
    </div>
  )
}

/**
 * Home dashboard section showing 5h & weekly limits for connected subscription
 * providers. Returns null when no subscription usage data exists so API-key
 * users see zero clutter.
 */
export function DashboardSubscriptionSection({
  items,
  threshold = DEFAULT_ALERT_THRESHOLD,
  refreshing = false,
  error = "",
  onRefresh,
  onManage,
  fr = true,
  now: fixedNow,
}: {
  items: readonly SubscriptionUsageSnapshot[]
  threshold?: number
  refreshing?: boolean
  error?: string
  onRefresh?: () => void
  onManage?: () => void
  fr?: boolean
  now?: number
}) {
  const liveNow = useNow(30_000, fixedNow === undefined && items.length > 0)
  const now = fixedNow ?? liveNow

  if (items.length === 0) return null

  return (
    <section aria-label={fr ? "Limites d’abonnement" : "Subscription limits"}>
      <div className="dash-head">
        <h2>{fr ? "Limites d’abonnement" : "Subscription limits"}</h2>
        <div className="dash-actions">
          {onRefresh ? (
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
              aria-label={
                fr
                  ? "Actualiser les limites d’abonnement"
                  : "Refresh subscription limits"
              }
            >
              <RefreshIcon
                width={15}
                height={15}
                className={refreshing ? "ob-sub-spin" : undefined}
              />
              {refreshing
                ? fr
                  ? "Actualisation…"
                  : "Refreshing…"
                : fr
                  ? "Actualiser"
                  : "Refresh"}
            </button>
          ) : null}
          {onManage ? (
            <button type="button" onClick={onManage}>
              {fr ? "Services IA →" : "AI accounts →"}
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div
          className="ob-sub-error-note"
          role="status"
          aria-live="polite"
          style={{ marginBottom: 10 }}
        >
          <span>
            {fr
              ? "Actualisation des limites impossible — affichage des dernières données en cache."
              : "Could not refresh subscription limits — showing cached data."}
          </span>
          {onRefresh ? (
            <button
              type="button"
              className="ob-sub-link-btn"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {fr ? "Réessayer" : "Retry"}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="ob-sub-dash-grid">
        {items.map((item) => {
          const tone = snapshotTone(item, threshold, now)
          const badge = planBadgeLabel(item, fr)
          return (
            <article
              key={`${item.scope}:${item.provider}`}
              className="ob-sub-dash-card"
              data-tone={tone}
            >
              <div className="ob-sub-dash-head">
                {hasProviderLogo(item.provider) ? (
                  <ProviderLogo id={item.provider} size={18} />
                ) : null}
                <strong title={item.label}>{item.label}</strong>
                <div className="ob-sub-badges">
                  {badge ? <span className="ob-sub-badge">{badge}</span> : null}
                  {tone === "critical" ? (
                    <span className="ob-sub-badge" data-tone="critical">
                      <StatusGlyph tone="critical" size={11} />
                      {fr ? `≤ ${threshold} %` : `≤ ${threshold}%`}
                    </span>
                  ) : tone === "warning" ? (
                    <span className="ob-sub-badge" data-tone="warning">
                      <StatusGlyph tone="warning" size={11} />
                      {fr ? "Bas" : "Low"}
                    </span>
                  ) : null}
                </div>
              </div>
              {item.error ? (
                <div className="ob-sub-error-note" role="status">
                  <span>{item.error}</span>
                </div>
              ) : null}
              <SubscriptionUsageMeters
                item={item}
                threshold={threshold}
                fr={fr}
                now={now}
              />
              <div className="ob-sub-meter-meta">
                <FreshnessText
                  observedAt={item.observedAt}
                  stale={item.stale}
                  now={now}
                  fr={fr}
                />
                <span className="ob-sub-threshold-legend">
                  <span className="ob-sub-legend-swatch" aria-hidden="true" />
                  {fr ? `Alerte ≤ ${threshold} %` : `Alert ≤ ${threshold}%`}
                </span>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
