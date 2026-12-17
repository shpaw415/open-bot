import type { Db, User } from "@open-bot/db"
import {
  type DashboardActionKind,
  type DashboardReason,
  isAllowedKey,
  normalizeDashboardActionObservation,
  redactDashboardReceipt,
} from "@open-bot/nav-dom"
import { stripSecrets } from "./improvements"
import { fetchSessionStatusMap } from "./session-state"
import { fetchJson } from "./thread-queue"
import {
  buildErrorActionReceipt,
  type UiControlActor,
  type UiControlHub,
} from "./ui-control-hub"
import {
  isBlockedDashboardRoute,
  sanitizeDashboardRoute,
} from "./ui-control-routes"
import { classifyVoiceConfirmation } from "./ui-control-voice"
import { redactSecrets } from "./watchdog-rules"

export type SessionLookup = (
  userId: string,
  sessionId: string,
) => Promise<{
  id: string
  title: string
  parentID?: string
  running: boolean
} | null>

export type UiControlAuditEntry = {
  ts: number
  userId: string
  actorKind: UiControlActor["kind"]
  actorId: string
  threadId?: string
  tabId?: string
  op: string
  route?: string
  dispatch?: string
  verification?: string
  reason?: string
}

const SESSION_RE = /^ses_[\w-]{1,128}$/
const MAX_AUDIT_ENTRIES = 200
const NEGATIVE_SESSION_CACHE_TTL_MS = 60_000
const POSITIVE_SESSION_CACHE_TTL_MS = 5_000
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/mp4",
])
const RATE_WINDOW_MS = 60_000
const RATE_LIMITS = {
  read: 60,
  act: 30,
  voice: 20,
} as const

// Fast-path set of cron-run session IDs (can be populated by cron.ts too)
const cronRunSessions = new Set<string>()
export function noteCronRunSession(sessionId: string) {
  if (sessionId) cronRunSessions.add(sessionId)
}

const auditLog: UiControlAuditEntry[] = []
export function recentUiControlAudit(userId?: string): UiControlAuditEntry[] {
  return userId ? auditLog.filter((e) => e.userId === userId) : [...auditLog]
}

function recordAudit(entry: UiControlAuditEntry) {
  auditLog.push(entry)
  if (auditLog.length > MAX_AUDIT_ENTRIES) {
    auditLog.splice(0, auditLog.length - MAX_AUDIT_ENTRIES)
  }
}

type RateBucket = { windowStart: number; count: number }
const rateBuckets = new Map<string, RateBucket>()

function checkRateLimit(
  userId: string,
  bucket: keyof typeof RATE_LIMITS,
): boolean {
  const key = `${userId}:${bucket}`
  const now = Date.now()
  let row = rateBuckets.get(key)
  if (!row || now - row.windowStart >= RATE_WINDOW_MS) {
    row = { windowStart: now, count: 0 }
    rateBuckets.set(key, row)
  }
  row.count += 1
  return row.count <= RATE_LIMITS[bucket]
}

export function resetUiControlRateLimits() {
  rateBuckets.clear()
}

type CachedSession = {
  expiresAt: number
  ok: boolean
  title: string
  reason?: "cron_forbidden" | "invalid_request"
}
const sessionCache = new Map<string, CachedSession>()

export function isUiControlPath(pathname: string): boolean {
  return pathname === "/api/ui-control" || pathname.startsWith("/api/ui-control/")
}

function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  })
}

function deepRedactStrings(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]"
  if (typeof value === "string") {
    return stripSecrets(redactSecrets(value))
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactStrings(item, depth + 1))
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepRedactStrings(v, depth + 1)
    }
    return out
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

async function validateAgentSession(
  db: Db,
  user: User,
  sessionId: string,
  lookup?: SessionLookup,
  bypassPositiveCache = false,
): Promise<{ ok: true; title: string } | { ok: false; code: DashboardReason; status: number; message: string }> {
  if (!SESSION_RE.test(sessionId)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "Valid --session SESSION_ID (ses_...) is required for agent UI control.",
    }
  }
  if (cronRunSessions.has(sessionId) || db.sandboxThread(user.id, sessionId)) {
    return {
      ok: false,
      status: 403,
      code: "cron_forbidden",
      message: "Cron and sandbox threads cannot control the live user dashboard.",
    }
  }
  if (db.cronJobs(user.id).some((j) => j.sessionId === sessionId)) {
    cronRunSessions.add(sessionId)
    return {
      ok: false,
      status: 403,
      code: "cron_forbidden",
      message: "Cron sessions cannot control the live user dashboard.",
    }
  }

  const cacheKey = `${user.id}:${sessionId}`
  const cached = sessionCache.get(cacheKey)
  if (cached && Date.now() < cached.expiresAt) {
    if (!cached.ok) {
      return {
        ok: false,
        status: cached.reason === "cron_forbidden" ? 403 : 400,
        code: cached.reason ?? "invalid_request",
        message:
          cached.reason === "cron_forbidden"
            ? "Cron, worker, or inactive sessions cannot control the live user dashboard."
            : "Session could not be verified.",
      }
    }
    if (!bypassPositiveCache) {
      return { ok: true, title: cached.title }
    }
  }

  if (!lookup) {
    return {
      ok: false,
      status: 503,
      code: "preflight_unavailable",
      message: "Agent session verification is unavailable.",
    }
  }

  const info = await lookup(user.id, sessionId).catch(() => null)
  if (!info || info.id !== sessionId || info.parentID || !info.running) {
    sessionCache.set(cacheKey, {
      expiresAt: Date.now() + 5_000,
      ok: false,
      title: "",
      reason: "cron_forbidden",
    })
    return {
      ok: false,
      status: 403,
      code: "cron_forbidden",
      message: "Only an active top-level user conversation may control the live dashboard.",
    }
  }
  if (info.title.startsWith("cron-run:") || info.title.startsWith("worker:")) {
    if (info.title.startsWith("cron-run:")) cronRunSessions.add(sessionId)
    sessionCache.set(cacheKey, {
      expiresAt: Date.now() + NEGATIVE_SESSION_CACHE_TTL_MS,
      ok: false,
      title: "",
      reason: "cron_forbidden",
    })
    return {
      ok: false,
      status: 403,
      code: "cron_forbidden",
      message: "Background cron and worker sessions cannot control the live user dashboard.",
    }
  }

  const cleanTitle = stripSecrets(redactSecrets(info.title || "Agent")).slice(0, 80)
  sessionCache.set(cacheKey, {
    expiresAt: Date.now() + POSITIVE_SESSION_CACHE_TTL_MS,
    ok: true,
    title: cleanTitle,
  })
  return { ok: true, title: cleanTitle }
}

export function createOpencodeSessionLookup(
  resolveUpstream: (
    userId: string,
  ) => Promise<{ base: string; headers: Record<string, string> } | null>,
): SessionLookup {
  return async (userId: string, sessionId: string) => {
    const ctx = await resolveUpstream(userId)
    if (!ctx) return null
    const [info, status] = (await Promise.all([
      fetchJson(ctx.base, ctx.headers, `/session/${sessionId}`),
      fetchSessionStatusMap(ctx.base, ctx.headers),
    ])) as [
      { id?: string; title?: string; parentID?: string } | null,
      Record<string, { type?: string }> | null,
    ]
    if (!info?.id) return null
    const state = status?.[sessionId]
    const running = Boolean(state && state.type !== "idle")
    return {
      id: info.id,
      title: info.title ?? "",
      parentID: info.parentID,
      running,
    }
  }
}

export async function handleUiControl(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: UiControlHub,
  options: {
    agent: boolean
    expectedOrigin?: string
    holdOpen?: () => void
    sessionLookup?: SessionLookup
    fetchImpl?: typeof fetch
  },
): Promise<Response> {
  if (!options.agent) {
    if (user.mustChangePassword) {
      return jsonNoStore({ error: "password_change_required", code: "blocked_route" }, 403)
    }
    const origin = req.headers.get("origin")
    if (req.method === "POST") {
      if (!options.expectedOrigin || origin !== options.expectedOrigin) {
        return jsonNoStore({ error: "invalid_origin", code: "invalid_request" }, 403)
      }
    } else if (req.method === "GET") {
      if (origin && options.expectedOrigin && origin !== options.expectedOrigin) {
        return jsonNoStore({ error: "invalid_origin", code: "invalid_request" }, 403)
      }
      const secFetchSite = req.headers.get("sec-fetch-site")
      if (
        !origin &&
        secFetchSite &&
        secFetchSite !== "same-origin" &&
        secFetchSite !== "none"
      ) {
        return jsonNoStore({ error: "invalid_origin", code: "invalid_request" }, 403)
      }
    }
  }

  const sub = url.pathname.slice("/api/ui-control".length)

  // GET /api/ui-control/tabs
  if (req.method === "GET" && sub === "/tabs") {
    if (!checkRateLimit(user.id, "read")) {
      return jsonNoStore({ error: "rate_limited", code: "rate_limited" }, 429)
    }
    const querySession = url.searchParams.get("session")?.trim() || ""
    if (options.agent && querySession) {
      options.holdOpen?.()
      const check = await validateAgentSession(db, user, querySession, options.sessionLookup)
      if (!check.ok) {
        return jsonNoStore({ error: check.message, code: check.code, dispatch: "not_sent" }, check.status)
      }
    }
    const tabs = hub.listTabs(user.id)
    return jsonNoStore({
      tabs,
      ...(tabs.length === 0 && hub.hasLegacySockets(user.id)
        ? { code: "no_compatible_tab", hint: "Refresh the dashboard tab to enable UI control." }
        : {}),
    })
  }

  // GET /api/ui-control/state
  if (req.method === "GET" && sub === "/state") {
    if (!checkRateLimit(user.id, "read")) {
      return jsonNoStore({ error: "rate_limited", code: "rate_limited" }, 429)
    }
    const querySession = url.searchParams.get("session")?.trim() || ""
    if (options.agent && querySession) {
      options.holdOpen?.()
      const check = await validateAgentSession(db, user, querySession, options.sessionLookup)
      if (!check.ok) {
        return jsonNoStore({ error: check.message, code: check.code, dispatch: "not_sent" }, check.status)
      }
    }
    const requestedTabId = url.searchParams.get("tabId") || undefined
    const resolved = hub.resolveTab(user.id, requestedTabId)
    if (!resolved.ok) {
      return jsonNoStore(
        { error: resolved.message, code: resolved.code, dispatch: "not_sent" },
        resolved.status,
      )
    }
    const { tab, otherTabsCount } = resolved
    return jsonNoStore({
      tabId: tab.tabId,
      otherTabsCount,
      primaryRoute: tab.primaryRoute,
      secondaryRoute: tab.secondaryRoute,
      focusedPane: tab.focusedPane,
      title: tab.title,
      layout: tab.layout,
      split: tab.split,
      focused: tab.focused,
      visible: tab.visible,
      held: tab.held,
      activeTour: tab.activeTour,
      busy: tab.busy || hub.isInflight(tab.tabId),
      frames: tab.frames,
    })
  }

  if (req.method !== "POST") {
    return jsonNoStore({ error: "method_not_allowed" }, 405)
  }

  const body = await req.json().catch(() => null)
  if (!isRecord(body)) {
    return jsonNoStore({ error: "invalid_json", code: "invalid_request" }, 400)
  }

  // POST /api/ui-control/voice-confirm (browser session cookie ONLY — Companion/Dashboard)
  if (sub === "/voice-confirm") {
    if (options.agent) {
      return jsonNoStore({ error: "dashboard_only", code: "invalid_request" }, 403)
    }
    if (!checkRateLimit(user.id, "voice")) {
      return jsonNoStore({ error: "rate_limited", code: "rate_limited" }, 429)
    }
    const actionSummary = typeof body.actionSummary === "string" ? body.actionSummary : ""
    const risk = body.risk === "destructive" ? "destructive" : "reversible"
    const transcript = typeof body.transcript === "string" ? body.transcript : undefined
    const challengeWord =
      typeof body.challengeWord === "string" ? body.challengeWord : undefined
    let audio: {
      content_type: "audio/wav" | "audio/webm" | "audio/ogg" | "audio/mpeg" | "audio/mp4"
      base64: string
    } | undefined
    if (body.audio !== undefined) {
      if (
        !isRecord(body.audio) ||
        typeof body.audio.content_type !== "string" ||
        !ALLOWED_AUDIO_MIMES.has(body.audio.content_type) ||
        typeof body.audio.base64 !== "string"
      ) {
        return jsonNoStore({ error: "invalid_audio", code: "invalid_request" }, 400)
      }
      audio = {
        content_type: body.audio.content_type as
          | "audio/wav"
          | "audio/webm"
          | "audio/ogg"
          | "audio/mpeg"
          | "audio/mp4",
        base64: body.audio.base64,
      }
    }
    options.holdOpen?.()
    const result = await classifyVoiceConfirmation(
      db,
      user,
      { actionSummary, risk, transcript, audio, challengeWord },
      options.fetchImpl,
    )
    recordAudit({
      ts: Date.now(),
      userId: user.id,
      actorKind: "companion",
      actorId: user.id,
      op: "voice-confirm",
      verification: result.decision,
      reason: result.reason,
    })
    return jsonNoStore(result)
  }

  const isMutating =
    sub === "/navigate" ||
    sub === "/history" ||
    sub === "/act" ||
    sub === "/release"
  const isRead = sub === "/read"
  if (!isMutating && !isRead) {
    return jsonNoStore({ error: "not_found" }, 404)
  }

  if (!checkRateLimit(user.id, isRead ? "read" : "act")) {
    return jsonNoStore(
      { error: "rate_limited", code: "rate_limited", dispatch: "not_sent" },
      429,
    )
  }

  const tabId = typeof body.tabId === "string" && body.tabId.trim() ? body.tabId.trim() : undefined
  const sessionId =
    typeof body.session === "string" && body.session.trim()
      ? body.session.trim()
      : ""

  // Server-derived actor identity (never trust client-supplied actor fields)
  let actor: UiControlActor = options.agent
    ? { kind: "agent", id: user.id, label: "Agent" }
    : { kind: "session", id: user.id, label: "Dashboard" }

  if (options.agent) {
    options.holdOpen?.()
    const check = await validateAgentSession(
      db,
      user,
      sessionId,
      options.sessionLookup,
      isMutating,
    )
    if (!check.ok) {
      recordAudit({
        ts: Date.now(),
        userId: user.id,
        actorKind: "agent",
        actorId: user.id,
        threadId: sessionId || undefined,
        op: sub.slice(1),
        dispatch: "not_sent",
        reason: check.code,
      })
      return jsonNoStore(
        { error: check.message, code: check.code, dispatch: "not_sent" },
        check.status,
      )
    }
    actor = {
      kind: "agent",
      id: user.id,
      label: check.title ? `Agent · ${check.title}` : "Agent",
      threadId: sessionId,
    }
  }

  // Resolve target tab for server-side route policy check
  const resolvedTab = hub.resolveTab(user.id, tabId)
  if (!resolvedTab.ok) {
    return jsonNoStore(
      {
        error: resolvedTab.message,
        code: resolvedTab.code,
        dispatch: "not_sent",
      },
      resolvedTab.status,
    )
  }
  const targetTab = resolvedTab.tab
  const pane: "primary" | "secondary" | "auto" =
    body.pane === "primary" || body.pane === "secondary" ? body.pane : "auto"
  const activeRouteForPane =
    pane === "secondary"
      ? targetTab.secondaryRoute
      : pane === "primary"
        ? targetTab.primaryRoute
        : targetTab.focusedPane === 2 && targetTab.secondaryRoute
          ? targetTab.secondaryRoute
          : targetTab.primaryRoute

  // Server-side route validation for /navigate
  if (sub === "/navigate") {
    const rawPath = typeof body.path === "string" ? body.path : ""
    const rawBlocked = isBlockedDashboardRoute(rawPath)
    const cleanPath = sanitizeDashboardRoute(rawPath, { rejectSplit: true })
    if (rawBlocked || !cleanPath || isBlockedDashboardRoute(cleanPath)) {
      const code: DashboardReason = rawBlocked ? "blocked_route" : cleanPath ? "blocked_route" : "invalid_request"
      recordAudit({
        ts: Date.now(),
        userId: user.id,
        actorKind: actor.kind,
        actorId: actor.id,
        threadId: actor.threadId,
        tabId: targetTab.tabId,
        op: "navigate",
        route: cleanPath ?? undefined,
        dispatch: "not_sent",
        reason: code,
      })
      return jsonNoStore(
        {
          tabId: targetTab.tabId,
          otherTabsCount: resolvedTab.otherTabsCount,
          blocked: code === "blocked_route",
          route: cleanPath ?? "",
          navigation: {
            outcome: "blocked",
            dispatch: "not_sent",
            documentChanged: false,
            reason: code,
            nextAction: "inspect",
          },
        },
        code === "blocked_route" ? 403 : 400,
      )
    }

    options.holdOpen?.()
    const res = await hub.dispatch({
      userId: user.id,
      tabId: targetTab.tabId,
      op: "navigate",
      actor,
      params: {
        path: cleanPath,
        pane: pane === "secondary" ? "secondary" : "primary",
        force: body.force === true,
      },
      timeoutMs: 12_000,
      signal: req.signal,
    })
    return finishCommandResponse(user.id, actor, "navigate", cleanPath, res)
  }

  // Server-side default-deny check when current pane is already on a blocked route
  if (
    (sub === "/read" || sub === "/act") &&
    activeRouteForPane &&
    isBlockedDashboardRoute(activeRouteForPane)
  ) {
    recordAudit({
      ts: Date.now(),
      userId: user.id,
      actorKind: actor.kind,
      actorId: actor.id,
      threadId: actor.threadId,
      tabId: targetTab.tabId,
      op: sub.slice(1),
      route: activeRouteForPane,
      dispatch: "not_sent",
      reason: "blocked_route",
    })
    return jsonNoStore(
      {
        tabId: targetTab.tabId,
        otherTabsCount: resolvedTab.otherTabsCount,
        blocked: true,
        route: activeRouteForPane,
        elements: [],
        text: "",
        code: "blocked_route",
        dispatch: "not_sent",
      },
      403,
    )
  }

  // /read
  if (sub === "/read") {
    const selector =
      typeof body.selector === "string" && body.selector.length <= 200
        ? body.selector
        : undefined
    const name =
      typeof body.name === "string" && body.name.length <= 120
        ? body.name
        : undefined
    const frame =
      body.frame === true || (typeof body.frame === "string" && body.frame.length <= 120)
        ? body.frame
        : undefined
    options.holdOpen?.()
    const res = await hub.dispatch({
      userId: user.id,
      tabId: targetTab.tabId,
      op: "read",
      actor,
      params: {
        pane,
        ...(frame !== undefined ? { frame } : {}),
        ...(selector ? { selector } : {}),
        ...(name ? { name } : {}),
        includeText: body.includeText !== false,
      },
      timeoutMs: 8_000,
      signal: req.signal,
    })
    return finishCommandResponse(
      user.id,
      actor,
      "read",
      activeRouteForPane ?? targetTab.primaryRoute,
      res,
    )
  }

  // /history (back | forward | reload)
  if (sub === "/history") {
    const histAction = body.action
    if (histAction !== "back" && histAction !== "forward" && histAction !== "reload") {
      return jsonNoStore(
        { error: "action must be back, forward, or reload", code: "invalid_request", dispatch: "not_sent" },
        400,
      )
    }
    options.holdOpen?.()
    const res = await hub.dispatch({
      userId: user.id,
      tabId: targetTab.tabId,
      op: "history",
      actor,
      params: {
        action: histAction,
        force: body.force === true,
      },
      timeoutMs: 12_000,
      signal: req.signal,
    })
    if (
      res.ok &&
      histAction === "reload" &&
      isRecord(res.data.navigation) &&
      res.data.navigation.outcome === "reloading"
    ) {
      // Start the 10s reload reconnect budget AFTER the tab acknowledges reloading
      // (so dirty-form confirmation time does not consume the reload window).
      const reconnected = await hub.waitForReload(
        targetTab.userId,
        targetTab.sessionTokenHash,
        targetTab.tabInstanceId,
        10_000,
        req.signal,
      )
      if (reconnected) {
        const clean = deepRedactStrings({
          tabId: reconnected.tabId,
          otherTabsCount: Math.max(0, hub.listTabs(user.id).length - 1),
          reloaded: true,
          route: reconnected.primaryRoute,
          primaryRoute: reconnected.primaryRoute,
          secondaryRoute: reconnected.secondaryRoute,
          title: reconnected.title,
          navigation: {
            outcome: "ready",
            dispatch: "acknowledged",
            documentChanged: true,
            nextAction: "none",
          },
        })
        recordAudit({
          ts: Date.now(),
          userId: user.id,
          actorKind: actor.kind,
          actorId: actor.id,
          threadId: actor.threadId,
          tabId: reconnected.tabId,
          op: "history:reload",
          route: reconnected.primaryRoute,
          dispatch: "acknowledged",
          verification: "ready",
        })
        return jsonNoStore(clean)
      }
      recordAudit({
        ts: Date.now(),
        userId: user.id,
        actorKind: actor.kind,
        actorId: actor.id,
        threadId: actor.threadId,
        tabId: targetTab.tabId,
        op: "history:reload",
        route: targetTab.primaryRoute,
        dispatch: "acknowledged",
        verification: "loading",
        reason: "timeout",
      })
      return jsonNoStore({
        tabId: targetTab.tabId,
        otherTabsCount: res.otherTabsCount,
        reloaded: false,
        navigation: {
          outcome: "loading",
          dispatch: "acknowledged",
          documentChanged: false,
          nextAction: "wait",
        },
      })
    }
    return finishCommandResponse(
      user.id,
      actor,
      `history:${histAction}`,
      targetTab.primaryRoute,
      res,
    )
  }

  // /release
  if (sub === "/release") {
    options.holdOpen?.()
    const res = await hub.dispatch({
      userId: user.id,
      tabId: targetTab.tabId,
      op: "release",
      actor,
      params: {},
      timeoutMs: 3_000,
      signal: req.signal,
    })
    return finishCommandResponse(user.id, actor, "release", targetTab.primaryRoute, res)
  }

  // /act (click | type | select | scroll | key | wait)
  const rawAct = isRecord(body.action) ? body.action : body
  const kind = rawAct.kind
  const frame =
    body.frame === true || (typeof body.frame === "string" && body.frame.length <= 120)
      ? body.frame
      : undefined

  if (kind === "wait") {
    const rawTimeoutSec = Number(rawAct.timeoutSec ?? rawAct.timeout ?? 10)
    const timeoutSec = Number.isFinite(rawTimeoutSec)
      ? Math.min(60, Math.max(1, rawTimeoutSec))
      : 10
    const waitRouteRaw = typeof rawAct.route === "string" ? rawAct.route : undefined
    const waitRoute =
      waitRouteRaw !== undefined
        ? sanitizeDashboardRoute(waitRouteRaw, { rejectSplit: true })
        : undefined
    if (
      rawAct.route !== undefined &&
      (!waitRoute ||
        (waitRouteRaw !== undefined && isBlockedDashboardRoute(waitRouteRaw)) ||
        isBlockedDashboardRoute(waitRoute))
    ) {
      return jsonNoStore(
        { error: "blocked_or_invalid_route", code: "blocked_route", dispatch: "not_sent" },
        403,
      )
    }
    options.holdOpen?.()
    const res = await hub.dispatch({
      userId: user.id,
      tabId: targetTab.tabId,
      op: "wait",
      actor,
      params: {
        pane,
        ...(frame !== undefined ? { frame } : {}),
        ...(typeof rawAct.selector === "string" ? { selector: rawAct.selector.slice(0, 200) } : {}),
        ...(typeof rawAct.name === "string" ? { name: rawAct.name.slice(0, 120) } : {}),
        ...(waitRoute ? { route: waitRoute } : {}),
        timeoutMs: timeoutSec * 1000,
      },
      timeoutMs: timeoutSec * 1000 + 5_000,
      signal: req.signal,
    })
    return finishCommandResponse(
      user.id,
      actor,
      "wait",
      activeRouteForPane ?? targetTab.primaryRoute,
      res,
    )
  }

  if (
    kind !== "click" &&
    kind !== "type" &&
    kind !== "select" &&
    kind !== "scroll" &&
    kind !== "key"
  ) {
    return jsonNoStore(
      { error: "unsupported_action", code: "invalid_request", dispatch: "not_sent" },
      400,
    )
  }

  const targetId =
    typeof rawAct.targetId === "string" ? rawAct.targetId.trim() : undefined
  if ((kind === "click" || kind === "type" || kind === "select") && !targetId) {
    return jsonNoStore(
      { error: "targetId_required", code: "invalid_request", dispatch: "not_sent" },
      400,
    )
  }
  if (kind === "type" && typeof rawAct.text !== "string") {
    return jsonNoStore(
      { error: "text_required", code: "invalid_request", dispatch: "not_sent" },
      400,
    )
  }
  if (kind === "select" && typeof rawAct.option !== "string") {
    return jsonNoStore(
      { error: "option_required", code: "invalid_request", dispatch: "not_sent" },
      400,
    )
  }
  if (kind === "scroll" && rawAct.direction !== "up" && rawAct.direction !== "down") {
    return jsonNoStore(
      { error: "direction_required", code: "invalid_request", dispatch: "not_sent" },
      400,
    )
  }
  if (kind === "key" && (typeof rawAct.key !== "string" || !isAllowedKey(rawAct.key))) {
    return jsonNoStore(
      { error: "key_not_allowed", code: "invalid_request", dispatch: "not_sent" },
      400,
    )
  }

  const actionPayload: Record<string, unknown> = { kind }
  if (targetId) actionPayload.targetId = targetId
  if (kind === "type") actionPayload.text = (rawAct.text as string).slice(0, 8_000)
  if (kind === "select") actionPayload.option = (rawAct.option as string).slice(0, 200)
  if (kind === "scroll") {
    actionPayload.direction = rawAct.direction
    if (typeof rawAct.pages === "number" && Number.isFinite(rawAct.pages)) {
      actionPayload.pages = Math.min(5, Math.max(0.25, rawAct.pages))
    }
    if (typeof rawAct.selector === "string") {
      actionPayload.selector = rawAct.selector.slice(0, 200)
    }
  }
  if (kind === "key") actionPayload.key = rawAct.key

  options.holdOpen?.()
  const res = await hub.dispatch({
    userId: user.id,
    tabId: targetTab.tabId,
    op: "act",
    actor,
    params: {
      pane,
      ...(frame !== undefined ? { frame } : {}),
      action: actionPayload,
    },
    timeoutMs: 15_000,
    actionKind: kind,
    targetId,
    signal: req.signal,
  })
  return finishCommandResponse(
    user.id,
    actor,
    `act:${kind}`,
    activeRouteForPane ?? targetTab.primaryRoute,
    res,
    kind,
    targetId,
  )
}

function finishCommandResponse(
  userId: string,
  actor: UiControlActor,
  op: string,
  route: string,
  res: Awaited<ReturnType<UiControlHub["dispatch"]>>,
  actionKind?: DashboardActionKind,
  targetId?: string,
): Response {
  if (!res.ok) {
    recordAudit({
      ts: Date.now(),
      userId,
      actorKind: actor.kind,
      actorId: actor.id,
      threadId: actor.threadId,
      tabId: res.tabId,
      op,
      route,
      dispatch: res.dispatch,
      reason: res.code,
    })
    return jsonNoStore(
      {
        error: res.message,
        code: res.code,
        dispatch: res.dispatch,
        ...(res.tabId ? { tabId: res.tabId } : {}),
        ...(res.otherTabsCount !== undefined ? { otherTabsCount: res.otherTabsCount } : {}),
        ...(actionKind
          ? { action: buildErrorActionReceipt(actionKind, targetId, res.code, res.dispatch) }
          : {}),
      },
      res.status,
    )
  }

  const redacted = deepRedactStrings(redactDashboardReceipt(res.data)) as Record<
    string,
    unknown
  >
  if (actionKind && redacted.action !== undefined) {
    redacted.action = normalizeDashboardActionObservation(
      redacted.action,
      actionKind,
      targetId,
    )
  }
  const actObs = isRecord(redacted.action) ? redacted.action : null
  const navObs = isRecord(redacted.navigation) ? redacted.navigation : null
  recordAudit({
    ts: Date.now(),
    userId,
    actorKind: actor.kind,
    actorId: actor.id,
    threadId: actor.threadId,
    tabId: res.tabId,
    op,
    route: typeof redacted.route === "string" ? redacted.route : route,
    dispatch:
      typeof actObs?.dispatch === "string"
        ? actObs.dispatch
        : typeof navObs?.dispatch === "string"
          ? navObs.dispatch
          : undefined,
    verification:
      typeof actObs?.verification === "string"
        ? actObs.verification
        : typeof navObs?.outcome === "string"
          ? navObs.outcome
          : undefined,
    reason:
      typeof actObs?.reason === "string"
        ? actObs.reason
        : typeof navObs?.reason === "string"
          ? navObs.reason
          : undefined,
  })
  return jsonNoStore({
    ...redacted,
    tabId: res.tabId,
    otherTabsCount: res.otherTabsCount,
  })
}
