export type DashboardActionKind = "click" | "type" | "select" | "scroll" | "key"

export const DASHBOARD_CHANGE_KINDS = [
  "target_aria",
  "control_state",
  "root_theme",
  "image_source",
  "content",
  "navigation",
  "dialog",
  "overlay",
  "scroll",
] as const
export type DashboardChangeKind = (typeof DASHBOARD_CHANGE_KINDS)[number]

export const DASHBOARD_REASONS = [
  "missing_target",
  "disabled",
  "covered",
  "unsupported_control",
  "sensitive_field",
  "value_reverted",
  "value_mismatch",
  "no_observed_change",
  "observation_unavailable",
  "preflight_unavailable",
  "held",
  "binding_changed",
  "browser_dialog_pending",
  "protected_surface",
  "blocked_route",
  "confirmation_denied",
  "confirmation_timeout",
  "confirmation_rate_limited",
  "dirty_form",
  "tour_active",
  "no_connected_tab",
  "no_compatible_tab",
  "tab_not_found",
  "tab_busy",
  "tab_disconnected",
  "cross_plugin_forbidden",
  "external_iframe_unsupported",
  "pane_hidden",
  "target_changed",
  "at_history_root",
  "cron_forbidden",
  "timeout",
  "rate_limited",
  "invalid_request",
] as const
export type DashboardReason = (typeof DASHBOARD_REASONS)[number]

export const ALLOWED_KEYS = [
  "Enter",
  "Escape",
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Space",
  "Backspace",
  "Home",
  "End",
  "PageUp",
  "PageDown",
] as const
export type AllowedKey = (typeof ALLOWED_KEYS)[number]

export function isAllowedKey(value: string): value is AllowedKey {
  return (ALLOWED_KEYS as readonly string[]).includes(value)
}

export type DashboardAction =
  | { kind: "click"; targetId: string }
  | { kind: "type"; targetId: string; text: string }
  | { kind: "select"; targetId: string; option: string }
  | { kind: "scroll"; direction: "up" | "down"; pages?: number; selector?: string }
  | { kind: "key"; key: AllowedKey }

export type DashboardActionObservation = {
  kind: DashboardActionKind
  targetId?: string
  dispatch: "not_sent" | "acknowledged" | "unknown"
  verification:
    | "observed_change"
    | "postcondition_met"
    | "inconclusive"
    | "not_attempted"
  changes: DashboardChangeKind[]
  coverage: "bounded" | "partial" | "unavailable"
  reason?: DashboardReason
  nextAction: "none" | "inspect" | "refresh_targets" | "resolve_dialog" | "wait"
}

export type DashboardPageElement = {
  id: string
  role: string
  label: string
  value: string
  editable: boolean
  actionable: boolean
  sensitive?: boolean
  expanded?: boolean
  offscreen?: boolean
  tourId?: string
  options?: string[]
  rect?: [number, number, number, number]
}

export type DashboardPageView = {
  tabId?: string
  otherTabsCount?: number
  url: string
  route?: string
  primaryRoute?: string
  secondaryRoute?: string | null
  pane?: "primary" | "secondary" | "auto"
  surface?: "pane" | "modal" | "menu" | "drawer" | "frame"
  overlayOpen?: boolean
  blocked?: boolean
  untrustedFrame?: boolean
  pluginId?: string
  title: string
  text: string
  viewport: { width: number; height: number }
  scrollY: number
  pageHeight: number
  canScrollDown: boolean
  canScrollUp: boolean
  elementsTruncated: boolean
  totalMatches?: number
  elements: DashboardPageElement[]
  action?: DashboardActionObservation
}

export type DashboardNavigationReceipt = {
  tabId?: string
  otherTabsCount?: number
  url: string
  route: string
  primaryRoute?: string
  secondaryRoute?: string | null
  pane?: "primary" | "secondary"
  title: string
  blocked?: boolean
  reloaded?: boolean
  navigation: {
    outcome: "ready" | "loading" | "reloading" | "blocked" | "failed" | "unknown"
    dispatch: "not_sent" | "acknowledged" | "unknown"
    documentChanged: boolean
    layerClosed?: boolean
    reason?: DashboardReason
    nextAction: "none" | "wait" | "inspect" | "refresh_targets"
  }
}

export function unobservedDashboardAction(
  kind: DashboardActionKind,
  targetId: string | undefined,
  notSent = false,
  reason: DashboardReason = "observation_unavailable",
): DashboardActionObservation {
  return {
    kind,
    ...(targetId ? { targetId } : {}),
    dispatch: notSent ? "not_sent" : "unknown",
    verification: notSent ? "not_attempted" : "inconclusive",
    changes: [],
    coverage: "unavailable",
    reason,
    nextAction:
      reason === "browser_dialog_pending"
        ? "resolve_dialog"
        : reason === "missing_target" || reason === "target_changed"
          ? "refresh_targets"
          : reason === "held" || reason === "tab_busy"
            ? "wait"
            : "inspect",
  }
}

export function normalizeDashboardActionObservation(
  raw: unknown,
  kind: DashboardActionKind,
  targetId?: string,
): DashboardActionObservation {
  const fallback = unobservedDashboardAction(kind, targetId)
  if (!raw || typeof raw !== "object") return fallback
  const row = raw as Record<string, unknown>
  if (
    !(["not_sent", "acknowledged", "unknown"] as unknown[]).includes(row.dispatch) ||
    !(
      [
        "observed_change",
        "postcondition_met",
        "inconclusive",
        "not_attempted",
      ] as unknown[]
    ).includes(row.verification) ||
    !(["bounded", "partial", "unavailable"] as unknown[]).includes(row.coverage)
  ) {
    return fallback
  }
  const dispatch = row.dispatch as DashboardActionObservation["dispatch"]
  const verification = row.verification as DashboardActionObservation["verification"]
  if (
    (dispatch === "not_sent") !== (verification === "not_attempted") ||
    (dispatch === "unknown" && verification !== "inconclusive") ||
    (verification === "postcondition_met" &&
      kind !== "type" &&
      kind !== "select" &&
      kind !== "scroll")
  ) {
    return fallback
  }
  const changes = DASHBOARD_CHANGE_KINDS.filter(
    (c) => Array.isArray(row.changes) && row.changes.includes(c),
  )
  if (verification === "observed_change" && changes.length === 0) return fallback
  if (
    row.coverage === "unavailable" &&
    (verification === "observed_change" || verification === "postcondition_met")
  ) {
    return fallback
  }
  const reason = DASHBOARD_REASONS.find((value) => value === row.reason)
  return {
    kind,
    ...(targetId ? { targetId } : {}),
    dispatch,
    verification,
    changes,
    coverage: row.coverage as DashboardActionObservation["coverage"],
    ...(reason ? { reason } : {}),
    nextAction:
      verification === "observed_change" || verification === "postcondition_met"
        ? "none"
        : reason === "browser_dialog_pending"
          ? "resolve_dialog"
          : reason === "missing_target" || reason === "target_changed"
            ? "refresh_targets"
            : reason === "held" || reason === "tab_busy"
              ? "wait"
              : "inspect",
  }
}

export function dashboardActionExitCode(
  action: DashboardActionObservation,
): 0 | 1 | 2 {
  return action.verification === "observed_change" ||
    action.verification === "postcondition_met"
    ? 0
    : action.dispatch === "not_sent"
      ? 1
      : 2
}
