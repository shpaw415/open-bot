import type { DashboardAction } from "@open-bot/nav-dom"
import {
  isBlockedDashboardRoute,
  normalizeDashboardPathname,
  sanitizeDashboardRoute,
} from "@open-bot/nav-dom/routes"
import { dashboardMap } from "../../../../packages/plugin-kit/src/tour-map"

export { sanitizeDashboardRoute }

export type UiActor = {
  kind: "agent" | "companion" | "plugin" | "session"
  id: string
  label: string
  threadId?: string
  pluginId?: string
  allowThread?: boolean
  companionThreadId?: string
  pluginHasMessagesRead?: boolean
}

const DESTRUCTIVE_VERBS =
  /\b(?:delete|remove|reset|revoke|uninstall|wipe|disconnect|terminate|kill|factory|restore|clear|replace|supprimer|r[ée]initialiser|r[ée]voquer|d[ée]sinstaller|effacer|vider|d[ée]connecter|restaurer|remplacer)\b/i

const WRITE_VERBS =
  /\b(?:confirm|enable|disable|allow|approve|send|publish|export|save|apply|submit|install|update|confirmer|activer|d[ée]sactiver|autoriser|approuver|envoyer|publier|exporter|enregistrer|appliquer)\b/i

export function isBlockedRoute(rawRoute: string): boolean {
  return isBlockedDashboardRoute(rawRoute)
}

const PLUGIN_ALLOWED_EXACT = new Set(["/", "/apps", "/media", "/help"])

export function isPluginRouteForbidden(
  rawRoute: string,
  callerPluginId: string,
  mode: "read" | "act",
  hasMessagesRead = false,
): "blocked_route" | "cross_plugin_forbidden" | null {
  if (isBlockedRoute(rawRoute)) return "blocked_route"
  const pathname = normalizeDashboardPathname(rawRoute)
  if (!pathname) return "blocked_route"
  const lower = pathname.toLowerCase()
  const own = callerPluginId.toLowerCase()

  if (PLUGIN_ALLOWED_EXACT.has(lower)) return null
  if (lower.startsWith("/apps/") || lower.startsWith("/media/") || lower.startsWith("/help/")) {
    return null
  }
  if (lower === "/chat" || lower.startsWith("/chat/")) {
    if (mode === "act") return "blocked_route"
    if (!hasMessagesRead) return "blocked_route"
    return null
  }

  // Own plugin PageTab or iframe route: `/<callerPluginId>:<tab>` or `/<callerPluginId>/<tab>`
  if (
    lower === `/${own}` ||
    lower.startsWith(`/${own}:`) ||
    lower.startsWith(`/${own}/`)
  ) {
    return null
  }

  // Cross-plugin PageTab or iframe route: `/<otherSlug>:<tab>` or `/<otherSlug>/<tab>`
  const pluginColonMatch = /^\/([a-z0-9][a-z0-9-]{0,63}):/.exec(lower)
  if (pluginColonMatch && pluginColonMatch[1] !== own) {
    return "cross_plugin_forbidden"
  }
  const firstSeg = lower.slice(1).split("/", 1)[0] ?? ""
  const knownCoreRoutes = new Set([
    "config",
    "projects",
    "desktop",
    "automations",
    "login",
    "setup",
    "admin",
  ])
  if (firstSeg && !knownCoreRoutes.has(firstSeg) && firstSeg !== own) {
    return "cross_plugin_forbidden"
  }

  // Default deny for everything else (including /config, /projects, /desktop, /automations)
  return "blocked_route"
}

export function checkCompanionThreadBoundary(
  actor: UiActor,
  rawRoute: string,
): "blocked_route" | "confirm_thread_switch" | null {
  if (actor.kind !== "companion") return null
  const pathname = normalizeDashboardPathname(rawRoute).toLowerCase()
  if (pathname !== "/chat" && !pathname.startsWith("/chat/")) return null
  if (actor.allowThread === false) return "blocked_route"
  if (actor.allowThread === true && actor.companionThreadId) {
    const qIdx = rawRoute.indexOf("?")
    const thread =
      qIdx >= 0 ? new URLSearchParams(rawRoute.slice(qIdx + 1)).get("thread") : null
    if (!thread || thread !== actor.companionThreadId) {
      return "confirm_thread_switch"
    }
  }
  return null
}

export type RiskAssessment = {
  risk: "none" | "reversible" | "destructive"
  needsConfirm: boolean
  label: string
  summary: string
}

export function elementAccessibleName(el: Element | null): string {
  if (!el) return ""
  return (
    el.getAttribute("aria-label") ||
    (el as HTMLElement).innerText ||
    el.textContent ||
    el.getAttribute("placeholder") ||
    el.getAttribute("name") ||
    el.tagName.toLowerCase()
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
}

export function classifyActionRisk(
  route: string,
  el: Element | null,
  action: DashboardAction,
  actor: UiActor,
  labelOverride?: string,
): RiskAssessment {
  const label = (labelOverride ?? elementAccessibleName(el))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
  const pathname = normalizeDashboardPathname(route).toLowerCase()
  const verbDesc =
    action.kind === "click"
      ? `Click "${label || action.targetId}"`
      : action.kind === "type"
        ? `Type into "${label || action.targetId}"`
        : action.kind === "select"
          ? `Select "${action.option}" in "${label || action.targetId}"`
          : action.kind === "key"
            ? `Press ${action.key}`
            : `Scroll ${action.direction}`
  const summary = `${verbDesc} on ${pathname || "/"}`

  // Plugins ALWAYS confirm every mutation outside their own frame (including scroll!).
  if (actor.kind === "plugin") {
    return { risk: "destructive", needsConfirm: true, label, summary }
  }

  if (action.kind === "scroll") {
    return { risk: "none", needsConfirm: false, label, summary }
  }

  const isExplicitReadSafe = Boolean(el?.closest('[data-ob-ui-safe="read"]'))
  const tourId =
    el?.getAttribute("data-ob-tour") ||
    el?.closest("[data-ob-tour]")?.getAttribute("data-ob-tour") ||
    ""
  const tourMeta = tourId ? dashboardMap.get(tourId) : undefined

  const isMarkedDestructive =
    Boolean(el?.closest('[data-destructive="true"]')) ||
    Boolean(el?.classList.contains("MUI_Button_color_error")) ||
    Boolean(el?.getAttribute("data-ob-ui-risk") === "confirm") ||
    DESTRUCTIVE_VERBS.test(label)

  if (isMarkedDestructive) {
    return { risk: "destructive", needsConfirm: true, label, summary }
  }

  // Structural default-confirm on any allowed /config/* or /automations mutation
  if (
    (pathname.startsWith("/config") || pathname.startsWith("/automations")) &&
    !isExplicitReadSafe
  ) {
    return { risk: "destructive", needsConfirm: true, label, summary }
  }

  if (tourMeta?.risk === "sensitive" || WRITE_VERBS.test(label)) {
    return { risk: "destructive", needsConfirm: true, label, summary }
  }

  // Voice Companion mutations confirm (reversible unless matched destructive above)
  if (actor.kind === "companion") {
    return { risk: "reversible", needsConfirm: true, label, summary }
  }

  return { risk: "none", needsConfirm: false, label, summary }
}

// In-process rate limiting (covers Companion & Plugins as well as Agent)
const RATE_WINDOW_MS = 60_000
const buckets = new Map<string, { start: number; count: number }>()

export function checkActorRateLimit(
  actorKey: string,
  bucket: "read" | "act" | "confirm",
  isPlugin = false,
): boolean {
  const limit =
    bucket === "read" ? 60 : bucket === "confirm" ? 4 : isPlugin ? 20 : 30
  const key = `${actorKey}:${bucket}`
  const now = Date.now()
  let row = buckets.get(key)
  if (!row || now - row.start >= RATE_WINDOW_MS) {
    row = { start: now, count: 0 }
    buckets.set(key, row)
  }
  row.count += 1
  return row.count <= limit
}

export function resetGuardrailRateLimits() {
  buckets.clear()
}
