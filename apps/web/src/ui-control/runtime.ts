import {
  bumpRouteEpoch,
  type DashboardAction,
  type DashboardReason,
  findObnavElement,
  hasOpenProtectedModal,
  isOccludedForProbe,
  isProtectedElement,
  probeDocument,
  redactDashboardReceipt,
  resolveEffectiveScope,
  runDomAction,
  unobservedDashboardAction,
} from "@open-bot/nav-dom"
import { api } from "../api"
import { backNav } from "../back-nav"
import { dirtyForms } from "../dirty-form"
import {
  getEventSocketBufferedAmount,
  sendEventSocket,
  subscribeEventSocket,
} from "../hooks"
import { parseSplit } from "../split"
import {
  callUiFrame,
  listUiFrames,
  matchUiFrame,
  subscribeUiFrames,
  translateFrameRect,
} from "./frames"
import {
  checkActorRateLimit,
  checkCompanionThreadBoundary,
  classifyActionRisk,
  elementAccessibleName,
  isBlockedRoute,
  isPluginRouteForbidden,
  sanitizeDashboardRoute,
  type UiActor,
} from "./guardrails"

export type ShellControlHost = {
  userId: string
  language: "en" | "fr"
  mobile: boolean
  splitOpen: boolean
  focusPane: 1 | 2
  setFocusPane: (pane: 1 | 2) => void
  navigatePrimary: (path: string, opts?: { bypassDirty?: boolean }) => boolean
  navigateSecondary: (path: string, opts?: { bypassDirty?: boolean }) => boolean
  openSplitSecondary: (path: string, opts?: { bypassDirty?: boolean }) => boolean
  historyWithBypass: (action: "back" | "forward", bypassDirty: boolean) => void
  isTourActive: () => boolean
}

export type ActivityItem = {
  id: string
  ts: number
  actor: string
  op: string
  route: string
  targetLabel?: string
  status: "ok" | "denied" | "blocked" | "inconclusive" | "held"
  detail: string
}

export type PendingConfirmation = {
  id: string
  actor: UiActor
  summary: string
  route: string
  targetLabel: string
  risk: "reversible" | "destructive"
  rect: [number, number, number, number] | null
  expiresAt: number
  voiceArmed: boolean
  voiceChecking: boolean
  resolve: (decision: "allow" | "deny" | "hold") => void
}

export type HighlightOverlayState = {
  rect: [number, number, number, number]
  mode: "click" | "type" | "select" | "confirm"
  danger?: boolean
}

export type UiControlSnapshot = {
  active: boolean
  held: boolean
  actorLabel: string
  statusText: string
  phaseAnnouncement: string
  activity: ActivityItem[]
  pendingConfirm: PendingConfirmation | null
  overlay: HighlightOverlayState | null
  busy: boolean
}

export type CompanionVoiceBridge = {
  isListening: () => boolean
  isSpeaking: () => boolean
  lastSpokeEndedAt: () => number
  notifyStatus?: (text: string) => void
}

const TAB_INSTANCE_PREFIX = "ob-tab:"
const HOLD_KEY_PREFIX = "ob-ui-hold:"
const CONFIRM_TIMEOUT_MS = 60_000
const ANIMATION_MS = 180
const MAX_ACTIVITY = 50
const POST_TTS_COOLDOWN_MS = 650

function readOrCreateTabInstanceId(): string {
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.name === "string" &&
      /^ob-tab:[0-9a-f-]{36}$/i.test(window.name)
    ) {
      return window.name
    }
    const fresh = `${TAB_INSTANCE_PREFIX}${crypto.randomUUID()}`
    if (typeof window !== "undefined") window.name = fresh
    return fresh
  } catch {
    return `${TAB_INSTANCE_PREFIX}${crypto.randomUUID()}`
  }
}

function holdStorageKey(userId: string): string {
  return `${HOLD_KEY_PREFIX}${userId}`
}

function readPersistedHold(userId: string): boolean {
  try {
    return sessionStorage.getItem(holdStorageKey(userId)) === "1"
  } catch {
    return false
  }
}

function writePersistedHold(userId: string, held: boolean) {
  try {
    if (held) sessionStorage.setItem(holdStorageKey(userId), "1")
    else sessionStorage.removeItem(holdStorageKey(userId))
  } catch {}
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

function currentRoutes(): { primaryRoute: string; secondaryRoute: string | null } {
  if (typeof location === "undefined") return { primaryRoute: "/", secondaryRoute: null }
  const params = new URLSearchParams(location.search)
  const secondary = parseSplit(location.search)
  params.delete("split")
  const qs = params.toString()
  return {
    primaryRoute: qs ? `${location.pathname}?${qs}` : location.pathname,
    secondaryRoute: secondary || null,
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
  } catch {
    return false
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sameOriginLinkRoute(el: Element | null): string | null {
  const anchor = el?.closest("a[href]") as HTMLAnchorElement | null
  if (!anchor) return null
  const href = anchor.getAttribute("href")
  if (!href || href.startsWith("#")) return null
  try {
    const parsed = new URL(href, location.href)
    if (parsed.origin !== location.origin) return null
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return null
  }
}

function elementIsDisabled(el: Element): boolean {
  return (
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute("aria-disabled") === "true" ||
    Boolean(el.closest("fieldset[disabled]"))
  )
}

function checkActorRouteAccess(
  actor: UiActor,
  route: string,
  mode: "read" | "act",
): "blocked_route" | "cross_plugin_forbidden" | "confirm_thread_switch" | null {
  if (isBlockedRoute(route)) return "blocked_route"
  if (actor.kind === "plugin" && actor.pluginId) {
    const pluginErr = isPluginRouteForbidden(
      route,
      actor.pluginId,
      mode,
      actor.pluginHasMessagesRead,
    )
    if (pluginErr) return pluginErr
  }
  const compErr = checkCompanionThreadBoundary(actor, route)
  if (compErr) return compErr
  return null
}

class UiControlRuntime {
  private host: ShellControlHost | null = null
  private voiceBridge: CompanionVoiceBridge | null = null
  private tabInstanceId = readOrCreateTabInstanceId()
  private tabId: string | null = null
  private active = false
  private held = false
  private busy = false
  private actorLabel = ""
  private statusText = ""
  private phaseAnnouncement = ""
  private activity: ActivityItem[] = []
  private pendingConfirm: PendingConfirmation | null = null
  private pendingConfirmOpenedAt = 0
  private overlay: HighlightOverlayState | null = null
  private consecutiveDenials = 0
  private activeRequestId: string | null = null
  private activeActorKind: UiActor["kind"] | null = null
  private activeAbort: AbortController | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private frameThrottleTimer: ReturnType<typeof setTimeout> | null = null
  private lastSentSplit: boolean | null = null
  private lastSentFocus: 1 | 2 | null = null
  private lastSentMobile: boolean | null = null
  private listeners = new Set<() => void>()
  private cachedSnapshot: UiControlSnapshot | null = null
  private socketUnsub: (() => void) | null = null
  private framesUnsub: (() => void) | null = null
  private domCleanup: (() => void) | null = null

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot(): UiControlSnapshot {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = {
        active: this.active,
        held: this.held,
        actorLabel: this.actorLabel,
        statusText: this.statusText,
        phaseAnnouncement: this.phaseAnnouncement,
        activity: this.activity,
        pendingConfirm: this.pendingConfirm,
        overlay: this.overlay,
        busy: this.busy,
      }
    }
    return this.cachedSnapshot
  }

  isBusy(): boolean {
    return this.busy || Boolean(this.pendingConfirm)
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private emit() {
    this.cachedSnapshot = null
    for (const fn of [...this.listeners]) {
      try {
        fn()
      } catch {}
    }
  }

  private announcePhase(text: string) {
    this.phaseAnnouncement = text
    this.emit()
  }

  private pushActivity(item: Omit<ActivityItem, "id" | "ts">) {
    this.activity = [
      { id: crypto.randomUUID(), ts: Date.now(), ...item },
      ...this.activity,
    ].slice(0, MAX_ACTIVITY)
    this.emit()
  }

  bindVoiceBridge(bridge: CompanionVoiceBridge | null): () => void {
    this.voiceBridge = bridge
    if (this.pendingConfirm) {
      const nextArmed = this.canUseVoiceConfirm()
      if (this.pendingConfirm.voiceArmed !== nextArmed) {
        this.pendingConfirm = {
          ...this.pendingConfirm,
          voiceArmed: nextArmed,
        }
        this.emit()
      }
    }
    return () => {
      if (this.voiceBridge === bridge) {
        this.voiceBridge = null
        if (this.pendingConfirm?.voiceArmed) {
          this.pendingConfirm = { ...this.pendingConfirm, voiceArmed: false }
          this.emit()
        }
      }
    }
  }

  private canUseVoiceConfirm(): boolean {
    return Boolean(this.voiceBridge?.isListening())
  }

  // Called by Companion when `conversation.item.input_audio_transcription.completed` fires.
  // `speechStartedAt` guards against utterances spoken BEFORE the dialog opened!
  async handleCompanionUserTranscript(
    transcript: string,
    speechStartedAt?: number,
  ): Promise<boolean> {
    const confirm = this.pendingConfirm
    if (!confirm || confirm.voiceChecking || !this.voiceBridge?.isListening()) return false
    if (this.voiceBridge.isSpeaking()) return false
    const now = Date.now()
    if (now - this.voiceBridge.lastSpokeEndedAt() < POST_TTS_COOLDOWN_MS) {
      return false
    }
    if (typeof speechStartedAt === "number" && Number.isFinite(speechStartedAt)) {
      if (speechStartedAt < this.pendingConfirmOpenedAt + 300) return false
    } else if (now < this.pendingConfirmOpenedAt + 1200) {
      return false
    }
    const trimmed = transcript.trim()
    if (!trimmed) return false

    this.pendingConfirm = { ...confirm, voiceChecking: true }
    this.emit()
    try {
      const res = await api<{
        available: boolean
        decision: "APPROVE" | "DENY" | "HOLD" | "UNCLEAR"
      }>("/api/ui-control/voice-confirm", {
        method: "POST",
        credentials: "same-origin",
        referrerPolicy: "no-referrer",
        body: JSON.stringify({
          actionSummary: confirm.summary,
          risk: confirm.risk,
          transcript: trimmed,
        }),
      })
      if (this.pendingConfirm?.id !== confirm.id) return false
      if (res.decision === "APPROVE") {
        this.resolveConfirmation(confirm.id, "allow")
        return true
      }
      if (res.decision === "DENY") {
        this.resolveConfirmation(confirm.id, "deny")
        return true
      }
      if (res.decision === "HOLD") {
        this.resolveConfirmation(confirm.id, "hold")
        return true
      }
    } catch {
      // Fail closed to UNCLEAR — keep confirmation open for click.
    }
    if (this.pendingConfirm?.id === confirm.id) {
      this.pendingConfirm = { ...this.pendingConfirm, voiceChecking: false }
      this.emit()
    }
    return false
  }

  /** Abort any active operation/confirmation belonging to a disconnecting caller (e.g. Companion hangup). */
  releaseActor(kind: UiActor["kind"]) {
    if (this.pendingConfirm && this.pendingConfirm.actor.kind === kind) {
      const cur = this.pendingConfirm
      this.pendingConfirm = null
      this.overlay = null
      cur.resolve("deny")
      this.emit()
    }
    if (this.activeActorKind === kind) {
      this.activeAbort?.abort()
      if (!this.held) {
        this.clearIdleTimer()
        this.active = false
        this.statusText = ""
        this.overlay = null
        this.emit()
      }
    }
  }

  bindHost(host: ShellControlHost): () => void {
    this.host = host
    this.held = readPersistedHold(host.userId)
    this.lastSentSplit = host.splitOpen
    this.lastSentFocus = host.focusPane
    this.lastSentMobile = host.mobile
    this.setupListeners()
    return () => {
      if (this.host !== host) return
      this.host = null
      this.clearIdleTimer()
      this.activeAbort?.abort()
      if (this.pendingConfirm) {
        const cur = this.pendingConfirm
        this.pendingConfirm = null
        cur.resolve("deny")
      }
      this.busy = false
      this.active = false
      this.overlay = null
      this.teardownListeners()
      this.emit()
    }
  }

  notifyHostStateChanged() {
    if (!this.host) return
    if (
      this.lastSentSplit !== this.host.splitOpen ||
      this.lastSentFocus !== this.host.focusPane ||
      this.lastSentMobile !== this.host.mobile
    ) {
      this.lastSentSplit = this.host.splitOpen
      this.lastSentFocus = this.host.focusPane
      this.lastSentMobile = this.host.mobile
      this.sendState()
    }
  }

  notifyRouteChanged() {
    bumpRouteEpoch(window)
    this.sendState()
  }

  private setupListeners() {
    this.teardownListeners()
    // subscribeEventSocket immediately calls onOpen() if the socket is already open!
    this.socketUnsub = subscribeEventSocket({
      onOpen: () => this.sendHello(),
      onUiEvent: (ev) => this.onSocketEvent(ev),
    })
    this.framesUnsub = subscribeUiFrames(() => {
      if (this.frameThrottleTimer) return
      this.frameThrottleTimer = setTimeout(() => {
        this.frameThrottleTimer = null
        this.sendState()
      }, 250)
    })

    const onFocusChange = () => this.sendState()
    let lastEscapeAt = 0
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        e.isTrusted &&
        !e.defaultPrevented &&
        (this.active || this.busy) &&
        !this.held &&
        !this.host?.isTourActive() &&
        !this.pendingConfirm
      ) {
        const now = Date.now()
        if (now - lastEscapeAt <= 600) {
          lastEscapeAt = 0
          this.setHold(true, true)
        } else {
          lastEscapeAt = now
        }
      }
    }
    window.addEventListener("focus", onFocusChange)
    window.addEventListener("blur", onFocusChange)
    document.addEventListener("visibilitychange", onFocusChange)
    window.addEventListener("keydown", onKeyDown)
    this.domCleanup = () => {
      window.removeEventListener("focus", onFocusChange)
      window.removeEventListener("blur", onFocusChange)
      document.removeEventListener("visibilitychange", onFocusChange)
      window.removeEventListener("keydown", onKeyDown)
    }
  }

  private teardownListeners() {
    this.socketUnsub?.()
    this.socketUnsub = null
    this.framesUnsub?.()
    this.framesUnsub = null
    this.domCleanup?.()
    this.domCleanup = null
    if (this.frameThrottleTimer) {
      clearTimeout(this.frameThrottleTimer)
      this.frameThrottleTimer = null
    }
  }

  private sendHello() {
    if (!this.host) return
    const { primaryRoute, secondaryRoute } = currentRoutes()
    sendEventSocket({
      type: "ui.hello",
      properties: {
        v: 1,
        tabInstanceId: this.tabInstanceId,
        primaryRoute,
        secondaryRoute,
        focusedPane: this.host.focusPane,
        title: document.title || "Open-bot",
        layout: this.host.mobile ? "mobile" : "desktop",
        split: this.host.splitOpen,
        focused: document.hasFocus(),
        visible: document.visibilityState === "visible",
        held: this.held,
        activeTour: this.host.isTourActive(),
        busy: this.isBusy(),
        frames: listUiFrames(),
      },
    })
  }

  sendState() {
    if (!this.host) return
    const { primaryRoute, secondaryRoute } = currentRoutes()
    sendEventSocket({
      type: "ui.state",
      properties: {
        primaryRoute,
        secondaryRoute,
        focusedPane: this.host.focusPane,
        title: document.title || "Open-bot",
        layout: this.host.mobile ? "mobile" : "desktop",
        split: this.host.splitOpen,
        focused: document.hasFocus(),
        visible: document.visibilityState === "visible",
        held: this.held,
        activeTour: this.host.isTourActive(),
        busy: this.isBusy(),
        frames: listUiFrames(),
      },
    })
  }

  setHold(next: boolean, fromStop = false) {
    this.held = next
    if (this.host) writePersistedHold(this.host.userId, next)
    if (next) {
      this.clearIdleTimer()
      this.active = true
      this.overlay = null
      this.activeAbort?.abort()
      if (this.pendingConfirm) {
        const current = this.pendingConfirm
        this.pendingConfirm = null
        current.resolve("hold")
      }
      sendEventSocket({
        type: fromStop ? "ui.stop" : "ui.hold",
        properties: { held: true },
      })
      this.announcePhase("Agent control paused. You have control.")
    } else {
      this.consecutiveDenials = 0
      this.clearIdleTimer()
      if (!this.busy && !this.pendingConfirm) {
        this.active = false
        this.statusText = ""
      }
      sendEventSocket({ type: "ui.hold", properties: { held: false } })
      this.announcePhase("Agent control resumed.")
    }
    this.emit()
  }

  dismissBanner() {
    if (this.busy || this.pendingConfirm || this.held) return
    this.clearIdleTimer()
    this.active = false
    this.statusText = ""
    this.emit()
  }

  resolveConfirmation(id: string, decision: "allow" | "deny" | "hold") {
    const current = this.pendingConfirm
    if (!current || current.id !== id) return
    this.pendingConfirm = null
    this.overlay = null
    try {
      document
        .querySelector<HTMLDialogElement>("dialog.ob-uc-dialog-shell[open]")
        ?.close()
    } catch {}
    if (decision === "hold") {
      this.setHold(true, true)
      current.resolve("hold")
      return
    }
    if (decision === "deny") {
      this.consecutiveDenials += 1
      if (this.consecutiveDenials >= 2) {
        this.setHold(true, false)
      }
    } else {
      this.consecutiveDenials = 0
    }
    this.emit()
    current.resolve(decision)
  }

  private onSocketEvent(ev: { type: string; properties: Record<string, unknown> }) {
    if (ev.type === "ui.welcome") {
      if (typeof ev.properties.tabId === "string") {
        this.tabId = ev.properties.tabId
      }
      if (typeof ev.properties.reassignTabInstanceId === "string") {
        this.tabInstanceId = ev.properties.reassignTabInstanceId
        try {
          window.name = this.tabInstanceId
        } catch {}
      }
      return
    }
    if (ev.type === "ui.cancel") {
      if (ev.properties.requestId === this.activeRequestId) {
        this.activeAbort?.abort()
        if (this.pendingConfirm) {
          const cur = this.pendingConfirm
          this.pendingConfirm = null
          this.overlay = null
          this.consecutiveDenials += 1
          if (this.consecutiveDenials >= 2) {
            this.setHold(true, false)
          }
          cur.resolve("deny")
          this.emit()
        }
      }
      return
    }
    if (ev.type === "ui.cmd") {
      void this.handleRemoteCommand(ev.properties)
    }
  }

  private async handleRemoteCommand(props: Record<string, unknown>) {
    const requestId = typeof props.requestId === "string" ? props.requestId : ""
    const op = typeof props.op === "string" ? props.op : ""
    const params =
      props.params && typeof props.params === "object"
        ? (props.params as Record<string, unknown>)
        : {}
    const timeoutMs =
      typeof props.timeoutMs === "number" && Number.isFinite(props.timeoutMs)
        ? props.timeoutMs
        : 12_000
    const rawActor =
      props.actor && typeof props.actor === "object"
        ? (props.actor as Record<string, unknown>)
        : {}
    const actor: UiActor = {
      kind:
        rawActor.kind === "agent" ||
        rawActor.kind === "companion" ||
        rawActor.kind === "plugin"
          ? rawActor.kind
          : "session",
      id: typeof rawActor.id === "string" ? rawActor.id : "remote",
      label: typeof rawActor.label === "string" ? rawActor.label : "Agent",
      threadId: typeof rawActor.threadId === "string" ? rawActor.threadId : undefined,
    }

    if (!requestId) return
    if (this.isBusy()) {
      sendEventSocket({
        type: "ui.reply",
        properties: {
          requestId,
          receipt: {
            code: "tab_busy",
            dispatch: "not_sent",
            action: unobservedDashboardAction("click", undefined, true, "tab_busy"),
          },
        },
      })
      return
    }

    this.activeRequestId = requestId
    const receipt = await this.execute(actor, op, params, timeoutMs, requestId)
    if (this.activeRequestId === requestId) this.activeRequestId = null
    sendEventSocket({
      type: "ui.reply",
      properties: { requestId, receipt: redactDashboardReceipt(receipt) },
    })
  }

  // Unified in-process entrypoint for Voice Companion and window.openbot.ui
  async runLocal(
    actor: UiActor,
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      return {
        code: "preflight_unavailable",
        dispatch: "not_sent",
        action: unobservedDashboardAction("click", undefined, true, "preflight_unavailable"),
      }
    }
    if (this.isBusy()) {
      return {
        code: "tab_busy",
        dispatch: "not_sent",
        action: unobservedDashboardAction("click", undefined, true, "tab_busy"),
      }
    }
    const raw = await this.execute(actor, op, params, timeoutMs, undefined, signal)
    return redactDashboardReceipt(raw)
  }

  private async execute(
    actor: UiActor,
    op: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    requestId?: string,
    callerSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const host = this.host
    if (!host) {
      return { code: "no_connected_tab", dispatch: "not_sent" }
    }

    const actorKey = `${actor.kind}:${actor.pluginId ?? actor.id}`
    const isReadOp = op === "read" || op === "state" || op === "wait"
    if (!checkActorRateLimit(actorKey, isReadOp ? "read" : "act", actor.kind === "plugin")) {
      return {
        code: "rate_limited",
        dispatch: "not_sent",
        action: unobservedDashboardAction("click", undefined, true, "rate_limited"),
      }
    }

    if (op === "release") {
      this.clearIdleTimer()
      this.active = false
      this.statusText = ""
      this.overlay = null
      this.emit()
      this.announcePhase("Agent released dashboard control.")
      return { ok: true, released: true }
    }

    const { primaryRoute: rawPrimary, secondaryRoute: rawSecondary } = currentRoutes()
    const primaryRoute =
      sanitizeDashboardRoute(rawPrimary, { preserveSetup: true }) ?? "/"
    const secondaryRoute = rawSecondary
      ? sanitizeDashboardRoute(rawSecondary, { preserveSetup: true })
      : null

    if (op === "state") {
      const allFrames = listUiFrames()
      if (actor.kind === "plugin" && actor.pluginId) {
        const filterRoute = (r: string | null): string | null => {
          if (!r) return null
          const err = isPluginRouteForbidden(
            r,
            actor.pluginId!,
            "read",
            actor.pluginHasMessagesRead,
          )
          if (err) return "[blocked]"
          if (
            (r.startsWith("/chat?") || r === "/chat") &&
            !actor.pluginHasMessagesRead
          ) {
            return "[blocked]"
          }
          return r
        }
        const safePrimary = filterRoute(primaryRoute) ?? "/"
        const safeSecondary = filterRoute(secondaryRoute)
        return {
          tabId: this.tabId ?? undefined,
          primaryRoute: safePrimary,
          secondaryRoute: safeSecondary,
          focusedPane: host.focusPane,
          title:
            safePrimary === "[blocked]" ? "Open-bot" : document.title || "Open-bot",
          layout: host.mobile ? "mobile" : "desktop",
          split: host.splitOpen,
          focused: document.hasFocus(),
          visible: document.visibilityState === "visible",
          held: this.held,
          activeTour: host.isTourActive(),
          busy: this.isBusy(),
          frames: allFrames.filter((f) => f.pluginId === actor.pluginId),
        }
      }
      const maskCompanionRoute = (r: string | null): string | null => {
        if (!r) return null
        if (isBlockedRoute(r)) return "[blocked]"
        if (actor.kind === "companion" && checkCompanionThreadBoundary(actor, r)) {
          return "[blocked]"
        }
        return r
      }
      const outPrimary =
        actor.kind === "companion" ? (maskCompanionRoute(primaryRoute) ?? "/") : primaryRoute
      const outSecondary =
        actor.kind === "companion" ? maskCompanionRoute(secondaryRoute) : secondaryRoute
      const hideTitle =
        isBlockedRoute(primaryRoute) || outPrimary === "[blocked]"
      return {
        tabId: this.tabId ?? undefined,
        primaryRoute: outPrimary,
        secondaryRoute: outSecondary,
        focusedPane: host.focusPane,
        title: hideTitle ? "Open-bot" : document.title || "Open-bot",
        layout: host.mobile ? "mobile" : "desktop",
        split: host.splitOpen,
        focused: document.hasFocus(),
        visible: document.visibilityState === "visible",
        held: this.held,
        activeTour: host.isTourActive(),
        busy: this.isBusy(),
        frames: allFrames,
      }
    }

    // Mutating operations respect Hold and Active Guided Tour
    if (!isReadOp) {
      if (this.held) {
        this.pushActivity({
          actor: actor.label,
          op,
          route: primaryRoute,
          status: "held",
          detail: "refused: held",
        })
        return {
          code: "held",
          dispatch: "not_sent",
          action: unobservedDashboardAction("click", undefined, true, "held"),
        }
      }
      if (host.isTourActive()) {
        return {
          code: "tour_active",
          dispatch: "not_sent",
          action: unobservedDashboardAction("click", undefined, true, "tour_active"),
        }
      }
    }

    const paneArg =
      params.pane === "primary" || params.pane === "secondary" ? params.pane : "auto"
    const resolvedPaneNum: 1 | 2 =
      paneArg === "secondary"
        ? 2
        : paneArg === "primary"
          ? 1
          : host.splitOpen && host.focusPane === 2
            ? 2
            : 1
    const paneRoute =
      resolvedPaneNum === 2 && secondaryRoute ? secondaryRoute : primaryRoute
    const allowTopOverlay = actor.kind !== "plugin"

    // Check blocked route / plugin boundary / companion thread boundary
    if (op !== "navigate" && op !== "history") {
      const accessErr = checkActorRouteAccess(
        actor,
        paneRoute,
        isReadOp ? "read" : "act",
      )
      if (accessErr) {
        return {
          blocked: true,
          route: paneRoute,
          elements: [],
          text: "",
          code: accessErr === "confirm_thread_switch" ? "blocked_route" : accessErr,
          dispatch: "not_sent",
        }
      }
    }

    const controller = new AbortController()
    const onCallerAbort = () => controller.abort()
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
    this.activeAbort = controller
    this.activeActorKind = actor.kind
    this.busy = true
    this.clearIdleTimer()
    const wasActive = this.active
    if (!isReadOp) {
      this.active = true
      this.actorLabel = actor.label
      if (!wasActive) this.announcePhase(`${actor.label} started controlling this tab.`)
    }
    this.sendState()
    this.emit()

    const localDeadline = nowMs() + timeoutMs
    const emitProgress = (phase: "confirming" | "executing") => {
      if (requestId) {
        sendEventSocket({
          type: "ui.progress",
          properties: { requestId, phase },
        })
      }
    }

    try {
      // NAVIGATE
      if (op === "navigate") {
        const rawPath = typeof params.path === "string" ? params.path.trim() : ""
        const rawBlocked = isBlockedRoute(rawPath)
        const path = sanitizeDashboardRoute(rawPath, { rejectSplit: true })
        if (rawBlocked || !path || isBlockedRoute(path)) {
          return {
            blocked: true,
            route: path ?? "",
            navigation: {
              outcome: "blocked",
              dispatch: "not_sent",
              documentChanged: false,
              reason: rawBlocked ? "blocked_route" : "invalid_request",
              nextAction: "inspect",
            },
          }
        }
        if (actor.kind === "plugin" && actor.pluginId) {
          const pluginErr = isPluginRouteForbidden(
            path,
            actor.pluginId,
            "act",
            actor.pluginHasMessagesRead,
          )
          if (pluginErr) {
            return {
              blocked: true,
              route: path,
              navigation: {
                outcome: "blocked",
                dispatch: "not_sent",
                documentChanged: false,
                reason: pluginErr,
                nextAction: "inspect",
              },
            }
          }
        }
        const compNavErr = checkCompanionThreadBoundary(actor, path)
        if (compNavErr === "blocked_route") {
          return {
            blocked: true,
            route: path,
            navigation: {
              outcome: "blocked",
              dispatch: "not_sent",
              documentChanged: false,
              reason: "blocked_route",
              nextAction: "inspect",
            },
          }
        }

        const force = params.force === true
        let bypassDirty = false
        if (dirtyForms.hasDirty()) {
          if (!force) {
            return {
              route: paneRoute,
              navigation: {
                outcome: "blocked",
                dispatch: "not_sent",
                documentChanged: false,
                reason: "dirty_form",
                nextAction: "inspect",
              },
            }
          }
          const approved = await this.requestConfirmation(
            actor,
            `Leave unsaved form and navigate to ${path}`,
            paneRoute,
            path,
            "destructive",
            null,
            emitProgress,
            controller.signal,
          )
          if (approved !== "allow") {
            const reason: DashboardReason =
              approved === "hold"
                ? "held"
                : approved === "rate_limited"
                  ? "confirmation_rate_limited"
                  : "confirmation_denied"
            return {
              route: paneRoute,
              navigation: {
                outcome: "blocked",
                dispatch: "not_sent",
                documentChanged: false,
                reason,
                nextAction: "inspect",
              },
            }
          }
          bypassDirty = true
        } else if (actor.kind === "plugin" || compNavErr === "confirm_thread_switch") {
          const approved = await this.requestConfirmation(
            actor,
            `Navigate to ${path}`,
            paneRoute,
            path,
            actor.kind === "plugin" ? "destructive" : "reversible",
            null,
            emitProgress,
            controller.signal,
          )
          if (approved !== "allow") {
            const reason: DashboardReason =
              approved === "hold"
                ? "held"
                : approved === "rate_limited"
                  ? "confirmation_rate_limited"
                  : "confirmation_denied"
            return {
              route: paneRoute,
              navigation: {
                outcome: "blocked",
                dispatch: "not_sent",
                documentChanged: false,
                reason,
                nextAction: "inspect",
              },
            }
          }
        }

        emitProgress("executing")
        this.statusText = `Navigating to ${path}…`
        this.emit()

        const wantSecondary = params.pane === "secondary"
        let ok = false
        if (wantSecondary) {
          if (!host.splitOpen) {
            ok = host.openSplitSecondary(path, { bypassDirty })
          } else {
            ok = host.navigateSecondary(path, { bypassDirty })
          }
          if (host.mobile) host.setFocusPane(2)
        } else {
          ok = host.navigatePrimary(path, { bypassDirty })
          if (host.mobile && host.splitOpen) host.setFocusPane(1)
        }
        await waitMs(40)
        bumpRouteEpoch(window)
        const after = currentRoutes()
        const afterPrimary =
          sanitizeDashboardRoute(after.primaryRoute, { preserveSetup: true }) ?? "/"
        const afterSecondary = after.secondaryRoute
          ? sanitizeDashboardRoute(after.secondaryRoute, { preserveSetup: true })
          : null
        this.sendState()
        this.pushActivity({
          actor: actor.label,
          op: "navigate",
          route: path,
          status: ok ? "ok" : "inconclusive",
          detail: ok ? "ready" : "navigation_blocked",
        })
        return {
          url: location.href,
          route: wantSecondary ? afterSecondary ?? path : afterPrimary,
          primaryRoute: afterPrimary,
          secondaryRoute: afterSecondary,
          pane: wantSecondary ? "secondary" : "primary",
          title: document.title || "Open-bot",
          navigation: {
            outcome: ok ? "ready" : "failed",
            dispatch: "acknowledged",
            documentChanged: ok,
            nextAction: ok ? "none" : "inspect",
          },
        }
      }

      // HISTORY (back | forward | reload)
      if (op === "history") {
        const histAction = params.action as "back" | "forward" | "reload"
        const force = params.force === true
        let bypassDirty = false
        if (dirtyForms.hasDirty()) {
          if (!force) {
            return {
              route: primaryRoute,
              navigation: {
                outcome: "blocked",
                dispatch: "not_sent",
                documentChanged: false,
                reason: "dirty_form",
                nextAction: "inspect",
              },
            }
          }
          const approved = await this.requestConfirmation(
            actor,
            `Discard unsaved changes and ${histAction}`,
            primaryRoute,
            histAction,
            "destructive",
            null,
            emitProgress,
            controller.signal,
          )
          if (approved !== "allow") {
            const reason: DashboardReason =
              approved === "hold"
                ? "held"
                : approved === "rate_limited"
                  ? "confirmation_rate_limited"
                  : "confirmation_denied"
            return {
              route: primaryRoute,
              navigation: {
                outcome: "blocked",
                dispatch: "not_sent",
                documentChanged: false,
                reason,
                nextAction: "inspect",
              },
            }
          }
          bypassDirty = true
        }

        if (histAction === "reload") {
          emitProgress("executing")
          writePersistedHold(host.userId, this.held)
          setTimeout(async () => {
            const deadline = Date.now() + 300
            while (getEventSocketBufferedAmount() > 0 && Date.now() < deadline) {
              await waitMs(15)
            }
            await waitMs(50)
            window.location.reload()
          }, 10)
          return {
            url: location.href,
            route: primaryRoute,
            title: document.title || "Open-bot",
            navigation: {
              outcome: "reloading",
              dispatch: "acknowledged",
              documentChanged: false,
              nextAction: "wait",
            },
          }
        }

        if (histAction === "back" && backNav.host().canGoBackInApp?.() === false) {
          return {
            url: location.href,
            route: primaryRoute,
            title: document.title || "Open-bot",
            navigation: {
              outcome: "blocked",
              dispatch: "not_sent",
              documentChanged: false,
              reason: "at_history_root",
              nextAction: "inspect",
            },
          }
        }

        emitProgress("executing")
        const beforeUrl = location.pathname + location.search
        const beforeLayers = Array.isArray(history.state?.obLayers)
          ? history.state.obLayers.length
          : 0
        if (histAction === "back") {
          host.historyWithBypass("back", bypassDirty)
        } else {
          host.historyWithBypass("forward", bypassDirty)
        }
        await waitMs(80)
        const afterUrl = location.pathname + location.search
        const afterLayers = Array.isArray(history.state?.obLayers)
          ? history.state.obLayers.length
          : 0
        const after = currentRoutes()
        const afterPrimary =
          sanitizeDashboardRoute(after.primaryRoute, { preserveSetup: true }) ?? "/"
        const afterSecondary = after.secondaryRoute
          ? sanitizeDashboardRoute(after.secondaryRoute, { preserveSetup: true })
          : null
        const primaryErr = checkActorRouteAccess(actor, afterPrimary, "read")
        const secondaryErr = afterSecondary
          ? checkActorRouteAccess(actor, afterSecondary, "read")
          : null
        if (primaryErr || secondaryErr) {
          const code: DashboardReason =
            primaryErr === "cross_plugin_forbidden" ||
            secondaryErr === "cross_plugin_forbidden"
              ? "cross_plugin_forbidden"
              : "blocked_route"
          return {
            blocked: true,
            route: primaryErr ? afterPrimary : afterSecondary ?? afterPrimary,
            elements: [],
            text: "",
            navigation: {
              outcome: "blocked",
              dispatch: "acknowledged",
              documentChanged: beforeUrl !== afterUrl,
              reason: code,
              nextAction: "inspect",
            },
          }
        }
        const layerClosed = beforeUrl === afterUrl && afterLayers < beforeLayers
        this.sendState()
        return {
          url: location.href,
          route: afterPrimary,
          primaryRoute: afterPrimary,
          secondaryRoute: afterSecondary,
          title: document.title || "Open-bot",
          navigation: {
            outcome: beforeUrl !== afterUrl || layerClosed ? "ready" : "unknown",
            dispatch: "acknowledged",
            documentChanged: beforeUrl !== afterUrl,
            ...(layerClosed ? { layerClosed: true } : {}),
            nextAction: beforeUrl !== afterUrl || layerClosed ? "none" : "inspect",
          },
        }
      }

      // Resolve target pane root (with mobile hidden-pane & missing secondary-pane check)
      const paneEl =
        resolvedPaneNum === 2
          ? document.getElementById("ob-main-2")
          : document.getElementById("ob-main")
      if (resolvedPaneNum === 2 && !paneEl) {
        return {
          paneHidden: true,
          focusedPane: host.focusPane,
          code: "pane_hidden",
          dispatch: "not_sent",
        }
      }
      if (paneEl?.hasAttribute("hidden")) {
        if (host.mobile && paneArg !== "auto") {
          host.setFocusPane(resolvedPaneNum)
          await waitMs(30)
        } else {
          return {
            paneHidden: true,
            focusedPane: host.focusPane,
            code: "pane_hidden",
            dispatch: "not_sent",
          }
        }
      }
      const scopeRoot: Element | Document = paneEl ?? document
      const scopeKey = resolvedPaneNum === 2 ? "secondary" : "primary"

      // Frame bridge path (--frame / --frame=MATCH)
      if (params.frame !== undefined) {
        if (actor.kind === "plugin") {
          return {
            code: "cross_plugin_forbidden",
            dispatch: "not_sent",
            action: unobservedDashboardAction("click", undefined, true, "cross_plugin_forbidden"),
          }
        }
        const frame = matchUiFrame(
          params.frame === true ? true : String(params.frame),
          paneArg,
        )
        if (!frame) {
          return {
            code: "external_iframe_unsupported",
            dispatch: "not_sent",
            action: unobservedDashboardAction(
              "click",
              undefined,
              true,
              "external_iframe_unsupported",
            ),
          }
        }
        if (op === "read") {
          const remaining = localDeadline - nowMs()
          if (remaining <= 0) {
            return { code: "timeout", dispatch: "not_sent" }
          }
          return await callUiFrame(
            frame,
            "read",
            {
              selector: params.selector,
              name: params.name,
              includeText: params.includeText !== false,
            },
            Math.max(500, remaining),
          )
        }
        if (op === "wait") {
          const waitMsLimit = Math.min(60_000, Math.max(500, Number(params.timeoutMs ?? 10_000)))
          const waitEnd = Math.min(localDeadline, nowMs() + waitMsLimit)
          const wantSelector = typeof params.selector === "string" ? params.selector : null
          const wantName = typeof params.name === "string" ? params.name : null
          while (nowMs() < waitEnd && !controller.signal.aborted) {
            if (hasOpenProtectedModal(document)) {
              return {
                matched: false,
                blocked: true,
                code: "protected_surface",
                dispatch: "not_sent",
              }
            }
            const view = await callUiFrame(
              frame,
              "read",
              { selector: wantSelector, name: wantName, includeText: false },
              Math.min(2_000, Math.max(500, waitEnd - nowMs())),
            )
            const els = Array.isArray(view.elements) ? view.elements : []
            if (els.length > 0 || (!wantSelector && !wantName && !view.action)) {
              return { matched: true, untrustedFrame: true, pluginId: frame.pluginId, elements: els }
            }
            await waitMs(150)
          }
          return {
            matched: false,
            untrustedFrame: true,
            pluginId: frame.pluginId,
            code: "timeout",
            dispatch: "acknowledged",
          }
        }
        if (op === "act") {
          const act = params.action as DashboardAction
          if (!act || typeof act !== "object") {
            return {
              action: unobservedDashboardAction("click", undefined, true, "invalid_request"),
            }
          }
          if (localDeadline <= nowMs()) {
            return {
              untrustedFrame: true,
              pluginId: frame.pluginId,
              action: unobservedDashboardAction(
                act.kind,
                "targetId" in act ? act.targetId : undefined,
                true,
                "preflight_unavailable",
              ),
            }
          }
          const targetId = "targetId" in act ? act.targetId : undefined
          let frameLabel = ""
          let frameRole = ""
          let translated: [number, number, number, number] | null = null
          if (targetId) {
            const rectReply = await callUiFrame(frame, "rect", { targetId }, 2_000)
            if (rectReply.found === false) {
              return {
                untrustedFrame: true,
                pluginId: frame.pluginId,
                action: unobservedDashboardAction(act.kind, targetId, true, "missing_target"),
              }
            }
            frameLabel = typeof rectReply.label === "string" ? rectReply.label : ""
            frameRole = typeof rectReply.role === "string" ? rectReply.role : ""
            const rawRect = Array.isArray(rectReply.rect)
              ? (rectReply.rect as [number, number, number, number])
              : null
            translated = rawRect ? translateFrameRect(frame, rawRect) : null
          }

          const risk = classifyActionRisk(paneRoute, null, act, actor, frameLabel)
          if (risk.needsConfirm) {
            const decision = await this.requestConfirmation(
              actor,
              `${risk.summary} (${frame.title})`,
              paneRoute,
              risk.label || targetId || act.kind,
              risk.risk === "destructive" ? "destructive" : "reversible",
              translated,
              emitProgress,
              controller.signal,
            )
            if (decision !== "allow") {
              const reason: DashboardReason =
                decision === "hold"
                  ? "held"
                  : decision === "rate_limited"
                    ? "confirmation_rate_limited"
                    : "confirmation_denied"
              this.pushActivity({
                actor: actor.label,
                op: act.kind,
                route: paneRoute,
                targetLabel: risk.label || targetId,
                status: decision === "hold" ? "held" : "denied",
                detail: `frame(${frame.pluginId}) refused: ${reason}`,
              })
              return {
                untrustedFrame: true,
                pluginId: frame.pluginId,
                action: unobservedDashboardAction(act.kind, targetId, true, reason),
              }
            }
            // Post-approval TOCTOU check for iframe target
            await waitMs(0)
            if (this.held || controller.signal.aborted || hasOpenProtectedModal(document)) {
              return {
                untrustedFrame: true,
                pluginId: frame.pluginId,
                action: unobservedDashboardAction(act.kind, targetId, true, "target_changed"),
              }
            }
            if (targetId) {
              const verifyReply = await callUiFrame(frame, "rect", { targetId }, 2_000)
              const afterLabel = typeof verifyReply.label === "string" ? verifyReply.label : ""
              const afterRole = typeof verifyReply.role === "string" ? verifyReply.role : ""
              if (
                verifyReply.found === false ||
                afterLabel !== frameLabel ||
                afterRole !== frameRole
              ) {
                return {
                  untrustedFrame: true,
                  pluginId: frame.pluginId,
                  action: unobservedDashboardAction(act.kind, targetId, true, "target_changed"),
                }
              }
            }
          }

          if (translated) {
            await this.playVisualCue(
              translated,
              act.kind === "type" ? "type" : act.kind === "select" ? "select" : "click",
              controller.signal,
            )
          }
          if (this.held || controller.signal.aborted || hasOpenProtectedModal(document)) {
            return {
              untrustedFrame: true,
              pluginId: frame.pluginId,
              action: unobservedDashboardAction(
                act.kind,
                targetId,
                true,
                this.held ? "held" : "protected_surface",
              ),
            }
          }

          emitProgress("executing")
          const frameTimeout = risk.needsConfirm ? 10_000 : localDeadline - nowMs()
          if (frameTimeout <= 0) {
            return {
              untrustedFrame: true,
              pluginId: frame.pluginId,
              action: unobservedDashboardAction(act.kind, targetId, true, "preflight_unavailable"),
            }
          }
          const frameRes = await callUiFrame(
            frame,
            "act",
            act as unknown as Record<string, unknown>,
            Math.max(500, frameTimeout),
            act.kind,
            targetId,
          )
          const obs = (frameRes.action ?? {}) as { verification?: string; dispatch?: string; reason?: string }
          const verified =
            obs.verification === "observed_change" || obs.verification === "postcondition_met"
          this.pushActivity({
            actor: actor.label,
            op: act.kind,
            route: paneRoute,
            targetLabel: risk.label || targetId,
            status: verified
              ? "ok"
              : obs.dispatch === "not_sent"
                ? "blocked"
                : "inconclusive",
            detail: `frame(${frame.pluginId}): ${verified ? obs.verification : obs.reason ?? "inconclusive"}`,
          })
          return frameRes
        }
      }

      // READ
      if (op === "read") {
        if (hasOpenProtectedModal(document)) {
          return {
            blocked: true,
            route: paneRoute,
            elements: [],
            text: "",
            code: "protected_surface",
            dispatch: "not_sent",
          }
        }
        const view = probeDocument(document, {
          scopeRoot,
          scopeKey,
          pane: paneArg,
          allowTopOverlay,
          selector: typeof params.selector === "string" ? params.selector : null,
          name: typeof params.name === "string" ? params.name : null,
          includeText: params.includeText !== false,
        })
        return {
          ...view,
          route: paneRoute,
          primaryRoute,
          secondaryRoute,
          pane: scopeKey,
        }
      }

      // WAIT
      if (op === "wait") {
        const waitMsLimit = Math.min(60_000, Math.max(500, Number(params.timeoutMs ?? 10_000)))
        const waitEnd = Math.min(localDeadline, nowMs() + waitMsLimit)
        const rawWantRoute = typeof params.route === "string" ? params.route : null
        let wantRoute: string | null = null
        if (rawWantRoute !== null) {
          const cleanWant = sanitizeDashboardRoute(rawWantRoute, { rejectSplit: true })
          const wantErr =
            !cleanWant || isBlockedRoute(rawWantRoute)
              ? "blocked_route"
              : checkActorRouteAccess(actor, cleanWant, "read")
          if (wantErr) {
            return {
              matched: false,
              blocked: true,
              code: wantErr === "cross_plugin_forbidden" ? "cross_plugin_forbidden" : "blocked_route",
              dispatch: "not_sent",
            }
          }
          wantRoute = cleanWant
        }
        const wantSelector = typeof params.selector === "string" ? params.selector : null
        const wantName = typeof params.name === "string" ? params.name : null
        while (nowMs() < waitEnd && !controller.signal.aborted) {
          if (hasOpenProtectedModal(document)) {
            return {
              matched: false,
              blocked: true,
              route: paneRoute,
              code: "protected_surface",
              dispatch: "not_sent",
            }
          }
          const cur = currentRoutes()
          const rawCurRoute =
            resolvedPaneNum === 2 && cur.secondaryRoute ? cur.secondaryRoute : cur.primaryRoute
          const curRoute =
            sanitizeDashboardRoute(rawCurRoute, { preserveSetup: true }) ?? "/"
          const curErr = checkActorRouteAccess(actor, curRoute, "read")
          if (curErr) {
            return {
              matched: false,
              blocked: true,
              route: curRoute,
              code: curErr === "cross_plugin_forbidden" ? "cross_plugin_forbidden" : "blocked_route",
              dispatch: "not_sent",
            }
          }
          const routeOk = !wantRoute || curRoute.startsWith(wantRoute)
          if (routeOk) {
            if (!wantSelector && !wantName) {
              return { matched: true, route: curRoute }
            }
            const view = probeDocument(document, {
              scopeRoot,
              scopeKey,
              pane: paneArg,
              allowTopOverlay,
              selector: wantSelector,
              name: wantName,
              includeText: false,
            })
            if (view.elements.length > 0) {
              return { matched: true, route: curRoute, elements: view.elements }
            }
          }
          await waitMs(150)
        }
        return {
          matched: false,
          route: paneRoute,
          code: "timeout",
          dispatch: "acknowledged",
        }
      }

      // ACT (click | type | select | scroll | key)
      if (op === "act") {
        const action = params.action as DashboardAction
        if (!action || typeof action !== "object") {
          return {
            action: unobservedDashboardAction("click", undefined, true, "invalid_request"),
          }
        }
        const effectiveScope = resolveEffectiveScope(
          document,
          scopeRoot,
          paneArg,
          allowTopOverlay,
        ).scopeRoot
        const targetId = "targetId" in action ? action.targetId : undefined
        const targetEl = targetId
          ? findObnavElement(document, targetId, effectiveScope, scopeKey) ??
            (effectiveScope !== scopeRoot
              ? findObnavElement(document, targetId, scopeRoot, scopeKey)
              : null)
          : document.activeElement

        if (targetId && !targetEl) {
          return {
            route: paneRoute,
            action: unobservedDashboardAction(action.kind, targetId, true, "missing_target"),
          }
        }
        if (hasOpenProtectedModal(document) || isProtectedElement(targetEl)) {
          return {
            route: paneRoute,
            action: unobservedDashboardAction(action.kind, targetId, true, "protected_surface"),
          }
        }

        // Cross-pane key protection: activeElement outside effectiveScope cannot receive keys.
        if (
          action.kind === "key" &&
          targetEl &&
          targetEl !== document.body &&
          targetEl !== document.documentElement &&
          effectiveScope instanceof Element &&
          !effectiveScope.contains(targetEl)
        ) {
          return {
            route: paneRoute,
            action: unobservedDashboardAction("key", undefined, true, "missing_target"),
          }
        }

        // Pre-click link guard: refuse clicking links pointing to blocked/forbidden routes!
        if (action.kind === "click") {
          const linkRoute = sameOriginLinkRoute(targetEl)
          if (linkRoute) {
            const linkErr = checkActorRouteAccess(actor, linkRoute, "act")
            if (linkErr === "blocked_route" || linkErr === "cross_plugin_forbidden") {
              return {
                blocked: true,
                route: paneRoute,
                action: unobservedDashboardAction("click", targetId, true, linkErr),
              }
            }
          }
        }

        const risk = classifyActionRisk(paneRoute, targetEl, action, actor)
        let actionDeadline = localDeadline
        if (risk.needsConfirm) {
          const snapshotBefore = targetEl
            ? {
                el: targetEl,
                route: paneRoute,
                label: risk.label,
                role: targetEl.getAttribute("role") || targetEl.tagName.toLowerCase(),
              }
            : null
          const box = targetEl?.getBoundingClientRect()
          const rect: [number, number, number, number] | null =
            box && box.width > 0 && box.height > 0
              ? [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)]
              : null
          const decision = await this.requestConfirmation(
            actor,
            risk.summary,
            paneRoute,
            risk.label || targetId || action.kind,
            risk.risk === "destructive" ? "destructive" : "reversible",
            rect,
            emitProgress,
            controller.signal,
          )
          if (decision !== "allow") {
            const reason: DashboardReason =
              decision === "hold"
                ? "held"
                : decision === "rate_limited"
                  ? "confirmation_rate_limited"
                  : "confirmation_denied"
            this.pushActivity({
              actor: actor.label,
              op: action.kind,
              route: paneRoute,
              targetLabel: risk.label,
              status: decision === "hold" ? "held" : "denied",
              detail: `refused: ${reason}`,
            })
            return {
              route: paneRoute,
              action: unobservedDashboardAction(action.kind, targetId, true, reason),
            }
          }

          actionDeadline = nowMs() + 10_000
          // Yield a macrotask so React closes the Top-Layer confirmation <dialog> before TOCTOU.
          await waitMs(0)

          // Complete post-approval TOCTOU re-verification (connection, identity, route, label, role, disabled, occlusion, activeElement)
          const nowRoutes = currentRoutes()
          const rawAfter =
            resolvedPaneNum === 2 && nowRoutes.secondaryRoute
              ? nowRoutes.secondaryRoute
              : nowRoutes.primaryRoute
          const afterRoute =
            sanitizeDashboardRoute(rawAfter, { preserveSetup: true }) ?? "/"
          const reResolvedScope = resolveEffectiveScope(
            document,
            scopeRoot,
            paneArg,
            allowTopOverlay,
          ).scopeRoot
          const reFound = targetId
            ? findObnavElement(document, targetId, reResolvedScope, scopeKey) ??
              (reResolvedScope !== scopeRoot
                ? findObnavElement(document, targetId, scopeRoot, scopeKey)
                : null)
            : null
          const afterLabel = snapshotBefore ? elementAccessibleName(snapshotBefore.el) : ""
          const afterRole = snapshotBefore
            ? snapshotBefore.el.getAttribute("role") || snapshotBefore.el.tagName.toLowerCase()
            : ""
          if (
            this.held ||
            controller.signal.aborted ||
            nowMs() >= actionDeadline ||
            hasOpenProtectedModal(document) ||
            (snapshotBefore &&
              (!snapshotBefore.el.isConnected ||
                (targetId && reFound !== snapshotBefore.el) ||
                (action.kind === "key" &&
                  snapshotBefore.el !== document.body &&
                  document.activeElement !== snapshotBefore.el) ||
                afterRoute !== snapshotBefore.route ||
                afterLabel !== snapshotBefore.label ||
                afterRole !== snapshotBefore.role ||
                elementIsDisabled(snapshotBefore.el) ||
                isOccludedForProbe(snapshotBefore.el, document) ||
                isProtectedElement(snapshotBefore.el)))
          ) {
            return {
              route: afterRoute,
              action: unobservedDashboardAction(action.kind, targetId, true, "target_changed"),
            }
          }
        }

        emitProgress("executing")
        this.statusText = `${risk.summary}…`
        this.emit()

        const observation = await runDomAction(document, action, {
          scopeRoot,
          scopeKey,
          pane: paneArg,
          allowTopOverlay,
          localDeadline: actionDeadline,
          isAborted: () => controller.signal.aborted || this.held,
          beforeDispatch: async (el) => {
            const r = el.getBoundingClientRect()
            if (r.width > 0 && r.height > 0) {
              await this.playVisualCue(
                [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
                action.kind === "type"
                  ? "type"
                  : action.kind === "select"
                    ? "select"
                    : "click",
                controller.signal,
              )
            }
          },
        })

        // Post-action route & protected-surface re-check (never scrape a newly navigated blocked route!)
        const postRoutes = currentRoutes()
        const postPrimary =
          sanitizeDashboardRoute(postRoutes.primaryRoute, { preserveSetup: true }) ?? "/"
        const postSecondary = postRoutes.secondaryRoute
          ? sanitizeDashboardRoute(postRoutes.secondaryRoute, { preserveSetup: true })
          : null
        const postPaneRoute =
          resolvedPaneNum === 2 && postSecondary ? postSecondary : postPrimary
        const postAccessErr = checkActorRouteAccess(actor, postPaneRoute, "read")
        const postBlocked = Boolean(postAccessErr || hasOpenProtectedModal(document))

        const view = postBlocked
          ? {
              blocked: true,
              url: location.href,
              title: "Open-bot",
              text: "",
              viewport: { width: window.innerWidth, height: window.innerHeight },
              scrollY: 0,
              pageHeight: 0,
              canScrollDown: false,
              canScrollUp: false,
              elementsTruncated: false,
              elements: [],
            }
          : probeDocument(document, {
              scopeRoot,
              scopeKey,
              pane: paneArg,
              allowTopOverlay,
            })

        const verified =
          observation.verification === "observed_change" ||
          observation.verification === "postcondition_met"
        this.pushActivity({
          actor: actor.label,
          op: action.kind,
          route: postPaneRoute,
          targetLabel: risk.label || targetId,
          status: verified
            ? "ok"
            : observation.dispatch === "not_sent"
              ? "blocked"
              : "inconclusive",
          detail: verified
            ? action.kind === "type"
              ? "postcondition_met (text omitted)"
              : observation.verification
            : observation.reason ?? "inconclusive",
        })
        return {
          ...view,
          route: postPaneRoute,
          primaryRoute: postPrimary,
          secondaryRoute: postSecondary,
          pane: scopeKey,
          action: observation,
        }
      }

      return { code: "invalid_request", dispatch: "not_sent" }
    } finally {
      callerSignal?.removeEventListener("abort", onCallerAbort)
      this.busy = false
      this.overlay = null
      this.activeAbort = null
      this.activeActorKind = null
      if (!this.held && this.active) {
        this.statusText = ""
        this.clearIdleTimer()
        this.idleTimer = setTimeout(() => {
          if (!this.busy && !this.held && !this.pendingConfirm) {
            this.active = false
            this.emit()
          }
        }, 15_000)
      }
      this.sendState()
      this.emit()
    }
  }

  private async playVisualCue(
    rect: [number, number, number, number],
    mode: "click" | "type" | "select",
    signal: AbortSignal,
  ) {
    if (signal.aborted || this.held) return
    this.overlay = { rect, mode }
    this.emit()
    const duration = prefersReducedMotion() ? 40 : ANIMATION_MS
    await waitMs(duration)
    if (signal.aborted || this.held) {
      this.overlay = null
      this.emit()
    }
  }

  private requestConfirmation(
    actor: UiActor,
    summary: string,
    route: string,
    targetLabel: string,
    risk: "reversible" | "destructive",
    rect: [number, number, number, number] | null,
    emitProgress: (phase: "confirming" | "executing") => void,
    signal: AbortSignal,
  ): Promise<"allow" | "deny" | "hold" | "rate_limited"> {
    const actorKey = `${actor.kind}:${actor.pluginId ?? actor.id}`
    if (!checkActorRateLimit(actorKey, "confirm", actor.kind === "plugin")) {
      return Promise.resolve("rate_limited")
    }
    emitProgress("confirming")
    const id = crypto.randomUUID()
    const expiresAt = Date.now() + CONFIRM_TIMEOUT_MS
    this.pendingConfirmOpenedAt = Date.now()
    if (rect) {
      this.overlay = { rect, mode: "confirm", danger: risk === "destructive" }
    }
    this.statusText = `Waiting for confirmation: ${summary}`
    this.announcePhase(`Confirmation requested: ${summary}`)
    if (this.voiceBridge?.notifyStatus) {
      this.voiceBridge.notifyStatus(
        risk === "destructive"
          ? "Please confirm or deny this destructive action on your screen."
          : "Please confirm or deny this action on your screen.",
      )
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingConfirm?.id !== id) return
        this.resolveConfirmation(id, "deny")
      }, CONFIRM_TIMEOUT_MS)

      const onAbort = () => {
        if (this.pendingConfirm?.id !== id) return
        clearTimeout(timer)
        this.pendingConfirm = null
        this.overlay = null
        this.emit()
        resolve("deny")
      }
      signal.addEventListener("abort", onAbort, { once: true })

      this.pendingConfirm = {
        id,
        actor,
        summary,
        route,
        targetLabel,
        risk,
        rect,
        expiresAt,
        voiceArmed: this.canUseVoiceConfirm(),
        voiceChecking: false,
        resolve: (decision) => {
          clearTimeout(timer)
          signal.removeEventListener("abort", onAbort)
          resolve(decision)
        },
      }
      this.emit()
    })
  }
}

export const uiController = new UiControlRuntime()

export function isUiControlBusy(): boolean {
  return uiController.isBusy()
}
