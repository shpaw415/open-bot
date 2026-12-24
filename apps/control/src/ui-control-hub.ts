import {
  type DashboardActionKind,
  type DashboardReason,
  redactDashboardReceipt,
  unobservedDashboardAction,
} from "@open-bot/nav-dom"
import { sanitizeDashboardRoute } from "./ui-control-routes"

export type UiControlSocket = {
  send(data: string): unknown
  close?: (code?: number, reason?: string) => void
}

export type UiControlFrameInfo = {
  id: string
  pluginId: string
  title: string
  pane: "primary" | "secondary" | "modal" | "widget"
}

export type UiControlActor = {
  kind: "agent" | "companion" | "plugin" | "session"
  id: string
  label: string
  threadId?: string
}

export type ConnectedTab = {
  tabId: string
  tabInstanceId: string
  userId: string
  sessionTokenHash: string
  sessionExpiresAt: number
  ws: UiControlSocket
  primaryRoute: string
  secondaryRoute: string | null
  focusedPane: 1 | 2
  title: string
  layout: "desktop" | "mobile"
  split: boolean
  focused: boolean
  visible: boolean
  held: boolean
  activeTour: boolean
  busy: boolean
  connectedAt: number
  lastFocusedAt: number
  lastSeenAt: number
  frames: UiControlFrameInfo[]
}

export type PublicTabSummary = {
  tabId: string
  primaryRoute: string
  secondaryRoute: string | null
  focusedPane: 1 | 2
  title: string
  layout: "desktop" | "mobile"
  split: boolean
  focused: boolean
  visible: boolean
  held: boolean
  activeTour: boolean
  busy: boolean
  frames: UiControlFrameInfo[]
}

type PendingCommand = {
  requestId: string
  tabId: string
  userId: string
  op: string
  actionKind?: DashboardActionKind
  targetId?: string
  phase: "dispatched" | "confirming" | "executing"
  confirmExtended: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (result: CommandResult) => void
  cleanupAbort?: () => void
}

type QueuedCommand = {
  requestId: string
  op: string
  actor: UiControlActor
  params: Record<string, unknown>
  timeoutMs: number
  actionKind?: DashboardActionKind
  targetId?: string
  signal?: AbortSignal
  cleanupQueueAbort?: () => void
  resolve: (result: CommandResult) => void
}

export type CommandResult =
  | { ok: true; tabId: string; otherTabsCount: number; data: Record<string, unknown> }
  | {
      ok: false
      status: number
      code: DashboardReason
      dispatch: "not_sent" | "acknowledged" | "unknown"
      tabId?: string
      otherTabsCount?: number
      message: string
    }

type SocketEntry = {
  tabId: string
  userId: string
  sessionTokenHash: string
  sessionExpiresAt: number
  ws: UiControlSocket
  windowStart: number
  windowCount: number
  compatible: boolean
  current?: () => boolean
}

type ReloadWaiter = {
  userId: string
  sessionTokenHash: string
  tabInstanceId: string
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  resolve: (newTab: ConnectedTab | null) => void
}

const MAX_SOCKETS_PER_USER = 16
const MAX_QUEUE_PER_TAB = 4
const MAX_INBOUND_BYTES = 128 * 1024
const MAX_REPLY_BYTES = 64 * 1024
const MAX_INBOUND_PER_SEC = 30
const CONFIRM_EXTENSION_MS = 75_000
const TAB_INSTANCE_RE = /^ob-tab:[0-9a-f-]{36}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function clampString(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

function sanitizeFrames(raw: unknown): UiControlFrameInfo[] {
  if (!Array.isArray(raw)) return []
  const out: UiControlFrameInfo[] = []
  for (const item of raw.slice(0, 16)) {
    if (!isRecord(item)) continue
    const id = clampString(item.id, 120)
    const pluginId = clampString(item.pluginId, 120)
    if (!id || !pluginId) continue
    const pane =
      item.pane === "secondary" || item.pane === "modal" || item.pane === "widget"
        ? item.pane
        : "primary"
    out.push({
      id,
      pluginId,
      title: clampString(item.title, 120),
      pane,
    })
  }
  return out
}

export class UiControlHub {
  private sockets = new Map<UiControlSocket, SocketEntry>()
  private userSockets = new Map<string, Set<SocketEntry>>()
  private tabs = new Map<string, ConnectedTab>()
  private inflight = new Map<string, PendingCommand>() // keyed by tabId
  private queues = new Map<string, QueuedCommand[]>() // keyed by tabId
  private reloadWaiters = new Set<ReloadWaiter>()

  canAttach(userId: string): boolean {
    const existing = this.userSockets.get(userId)
    if (!existing || existing.size < MAX_SOCKETS_PER_USER) return true
    // Reclaim revoked tabs before refusing a new login at the cap.
    for (const entry of existing) {
      if (!this.active(entry.ws)) return true
    }
    return false
  }

  attachSocket(
    ws: UiControlSocket,
    meta: {
      tabId: string
      userId: string
      sessionTokenHash: string
      sessionExpiresAt: number
      current?: () => boolean
    },
  ): boolean {
    if (!this.canAttach(meta.userId)) return false
    const entry: SocketEntry = {
      ...meta,
      ws,
      windowStart: Date.now(),
      windowCount: 0,
      compatible: false,
    }
    this.sockets.set(ws, entry)
    let set = this.userSockets.get(meta.userId)
    if (!set) {
      set = new Set()
      this.userSockets.set(meta.userId, set)
    }
    set.add(entry)
    return true
  }

  detachSocket(ws: UiControlSocket) {
    const entry = this.sockets.get(ws)
    if (!entry) return
    this.sockets.delete(ws)
    const set = this.userSockets.get(entry.userId)
    if (set) {
      set.delete(entry)
      if (set.size === 0) this.userSockets.delete(entry.userId)
    }
    const tab = this.tabs.get(entry.tabId)
    if (tab) {
      this.tabs.delete(entry.tabId)
      this.failTabCommands(entry.tabId, "tab_disconnected")
    }
  }

  revokeSession(sessionTokenHash: string) {
    if (!sessionTokenHash) return
    for (const entry of [...this.sockets.values()]) {
      if (entry.sessionTokenHash !== sessionTokenHash) continue
      try {
        entry.ws.close?.(1008, "session_revoked")
      } catch {}
      this.detachSocket(entry.ws)
    }
  }

  revokeUser(userId: string) {
    const set = this.userSockets.get(userId)
    if (!set) return
    for (const entry of [...set]) {
      try {
        entry.ws.close?.(1008, "session_revoked")
      } catch {}
      this.detachSocket(entry.ws)
    }
  }

  private active(ws: UiControlSocket) {
    const entry = this.sockets.get(ws)
    if (!entry) return false
    const expired = Date.now() >= entry.sessionExpiresAt
    try {
      if (!expired && (!entry.current || entry.current())) return true
    } catch {}
    this.detachSocket(ws)
    try {
      ws.close?.(1008, expired ? "session_expired" : "session_revoked")
    } catch {}
    return false
  }

  listTabs(userId: string): PublicTabSummary[] {
    const out: ConnectedTab[] = []
    for (const entry of this.userSockets.get(userId) ?? []) {
      const tab = this.tabs.get(entry.tabId)
      if (tab && this.active(tab.ws)) out.push(tab)
    }
    out.sort((a, b) => {
      const score = (t: ConnectedTab) =>
        (t.visible && t.focused ? 4 : t.visible ? 2 : 0)
      const diff = score(b) - score(a)
      if (diff !== 0) return diff
      if (b.lastFocusedAt !== a.lastFocusedAt) return b.lastFocusedAt - a.lastFocusedAt
      return a.tabId.localeCompare(b.tabId)
    })
    return out.map((t) => ({
      tabId: t.tabId,
      primaryRoute: t.primaryRoute,
      secondaryRoute: t.secondaryRoute,
      focusedPane: t.focusedPane,
      title: t.title,
      layout: t.layout,
      split: t.split,
      focused: t.focused,
      visible: t.visible,
      held: t.held,
      activeTour: t.activeTour,
      busy: t.busy || this.inflight.has(t.tabId),
      frames: t.frames,
    }))
  }

  isInflight(tabId: string): boolean {
    return this.inflight.has(tabId)
  }

  hasLegacySockets(userId: string): boolean {
    const set = this.userSockets.get(userId)
    if (!set || set.size === 0) return false
    let hasLiveLegacy = false
    for (const entry of set) {
      if (!this.active(entry.ws)) continue
      if (entry.compatible) return false
      hasLiveLegacy = true
    }
    return hasLiveLegacy
  }

  resolveTab(
    userId: string,
    requestedTabId?: string,
  ):
    | { ok: true; tab: ConnectedTab; otherTabsCount: number }
    | { ok: false; status: number; code: DashboardReason; message: string } {
    const all = this.listTabs(userId)
    if (requestedTabId) {
      const found = this.tabs.get(requestedTabId)
      if (!found || found.userId !== userId) {
        return {
          ok: false,
          status: 404,
          code: "tab_not_found",
          message: "Requested dashboard tab is not connected.",
        }
      }
      return {
        ok: true,
        tab: found,
        otherTabsCount: Math.max(0, all.length - 1),
      }
    }
    if (all.length === 0) {
      if (this.hasLegacySockets(userId)) {
        return {
          ok: false,
          status: 409,
          code: "no_compatible_tab",
          message:
            "Dashboard tab is connected with an older client bundle; refresh the dashboard tab.",
        }
      }
      return {
        ok: false,
        status: 409,
        code: "no_connected_tab",
        message: "No open dashboard tab is connected for this user.",
      }
    }
    const chosen = this.tabs.get(all[0].tabId)!
    return {
      ok: true,
      tab: chosen,
      otherTabsCount: Math.max(0, all.length - 1),
    }
  }

  handleClientFrame(ws: UiControlSocket, raw: string | ArrayBuffer | Uint8Array): boolean {
    const entry = this.sockets.get(ws)
    if (!entry || !this.active(ws)) return false

    const bytes =
      typeof raw === "string"
        ? Buffer.byteLength(raw, "utf8")
        : raw.byteLength
    if (bytes > MAX_INBOUND_BYTES) {
      try {
        ws.close?.(1009, "frame_too_large")
      } catch {}
      this.detachSocket(ws)
      return false
    }

    const now = Date.now()
    if (now - entry.windowStart >= 1000) {
      entry.windowStart = now
      entry.windowCount = 0
    }
    entry.windowCount += 1
    if (entry.windowCount > MAX_INBOUND_PER_SEC) {
      try {
        ws.close?.(1008, "rate_limited")
      } catch {}
      this.detachSocket(ws)
      return false
    }

    const text =
      typeof raw === "string" ? raw : new TextDecoder().decode(raw)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return false
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return false
    const props = isRecord(parsed.properties) ? parsed.properties : parsed

    switch (parsed.type) {
      case "ui.hello":
        return this.onHello(entry, props)
      case "ui.state":
        return this.onState(entry, props)
      case "ui.progress":
        return this.onProgress(entry, props)
      case "ui.reply":
        return this.onReply(entry, props, bytes)
      case "ui.hold":
        return this.onHold(entry, props)
      case "ui.stop":
        return this.onStop(entry)
      default:
        return false
    }
  }

  private onHello(entry: SocketEntry, props: Record<string, unknown>): boolean {
    if (props.v !== 1) return false
    entry.compatible = true
    const now = Date.now()
    const rawInstance =
      typeof props.tabInstanceId === "string" &&
      TAB_INSTANCE_RE.test(props.tabInstanceId)
        ? props.tabInstanceId
        : `ob-tab:${crypto.randomUUID()}`

    // Duplicate-tab collision check: if another active non-reloading tab owns rawInstance, reassign.
    let hasReloadWaiter = false
    for (const waiter of this.reloadWaiters) {
      if (
        waiter.userId === entry.userId &&
        waiter.sessionTokenHash === entry.sessionTokenHash &&
        waiter.tabInstanceId === rawInstance
      ) {
        hasReloadWaiter = true
        break
      }
    }
    let tabInstanceId = rawInstance
    let reassignTabInstanceId: string | undefined
    if (!hasReloadWaiter) {
      for (const peer of this.userSockets.get(entry.userId) ?? []) {
        if (
          peer !== entry &&
          this.tabs.get(peer.tabId)?.tabInstanceId === rawInstance &&
          this.active(peer.ws)
        ) {
          tabInstanceId = `ob-tab:${crypto.randomUUID()}`
          reassignTabInstanceId = tabInstanceId
          break
        }
      }
    }

    const primaryRoute =
      sanitizeDashboardRoute(String(props.primaryRoute ?? "/"), {
        preserveSetup: true,
      }) ?? "/"
    const secondaryRoute =
      typeof props.secondaryRoute === "string" && props.secondaryRoute
        ? sanitizeDashboardRoute(props.secondaryRoute, { preserveSetup: true })
        : null
    const focused = props.focused === true
    const visible = props.visible !== false
    const tab: ConnectedTab = {
      tabId: entry.tabId,
      tabInstanceId,
      userId: entry.userId,
      sessionTokenHash: entry.sessionTokenHash,
      sessionExpiresAt: entry.sessionExpiresAt,
      ws: entry.ws,
      primaryRoute,
      secondaryRoute,
      focusedPane: props.focusedPane === 2 ? 2 : 1,
      title: clampString(props.title, 200),
      layout: props.layout === "mobile" ? "mobile" : "desktop",
      split: props.split === true || Boolean(secondaryRoute),
      focused,
      visible,
      held: props.held === true,
      activeTour: props.activeTour === true,
      busy: props.busy === true,
      connectedAt: now,
      lastFocusedAt: focused ? now : 0,
      lastSeenAt: now,
      frames: sanitizeFrames(props.frames),
    }
    this.tabs.set(entry.tabId, tab)
    this.send(entry.ws, "ui.welcome", {
      tabId: entry.tabId,
      serverProtocol: 1,
      ...(reassignTabInstanceId ? { reassignTabInstanceId } : {}),
    })

    // Resolve any pending reload correlation waiter bound to (userId, sessionTokenHash, tabInstanceId)
    for (const waiter of [...this.reloadWaiters]) {
      if (
        waiter.userId === tab.userId &&
        waiter.sessionTokenHash === tab.sessionTokenHash &&
        waiter.tabInstanceId === tab.tabInstanceId
      ) {
        clearTimeout(waiter.timer)
        waiter.cleanupAbort?.()
        this.reloadWaiters.delete(waiter)
        waiter.resolve(tab)
      }
    }
    return true
  }

  private onState(entry: SocketEntry, props: Record<string, unknown>): boolean {
    const tab = this.tabs.get(entry.tabId)
    if (!tab) return false
    const now = Date.now()
    tab.lastSeenAt = now
    if (typeof props.primaryRoute === "string") {
      const clean = sanitizeDashboardRoute(props.primaryRoute, {
        preserveSetup: true,
      })
      if (clean) tab.primaryRoute = clean
    }
    if (props.secondaryRoute === null) {
      tab.secondaryRoute = null
    } else if (typeof props.secondaryRoute === "string") {
      tab.secondaryRoute = sanitizeDashboardRoute(props.secondaryRoute, {
        preserveSetup: true,
      })
    }
    if (props.focusedPane === 1 || props.focusedPane === 2) {
      tab.focusedPane = props.focusedPane
    }
    if (typeof props.title === "string") tab.title = clampString(props.title, 200)
    if (props.layout === "desktop" || props.layout === "mobile") {
      tab.layout = props.layout
    }
    if (typeof props.split === "boolean") tab.split = props.split
    if (typeof props.visible === "boolean") tab.visible = props.visible
    if (typeof props.focused === "boolean") {
      tab.focused = props.focused
      if (props.focused) tab.lastFocusedAt = now
    }
    if (typeof props.held === "boolean") tab.held = props.held
    if (typeof props.activeTour === "boolean") tab.activeTour = props.activeTour
    if (typeof props.busy === "boolean") tab.busy = props.busy
    if (Array.isArray(props.frames)) tab.frames = sanitizeFrames(props.frames)
    return true
  }

  private onProgress(entry: SocketEntry, props: Record<string, unknown>): boolean {
    const pending = this.inflight.get(entry.tabId)
    if (!pending || props.requestId !== pending.requestId) return false
    const phase = props.phase
    if (phase !== "confirming" && phase !== "executing") return false
    pending.phase = phase
    if (phase === "confirming" && !pending.confirmExtended) {
      pending.confirmExtended = true
      clearTimeout(pending.timer)
      pending.timer = setTimeout(() => {
        this.timeoutPending(entry.tabId, pending.requestId)
      }, CONFIRM_EXTENSION_MS)
    }
    return true
  }

  private onReply(
    entry: SocketEntry,
    props: Record<string, unknown>,
    bytes: number,
  ): boolean {
    const pending = this.inflight.get(entry.tabId)
    if (!pending || props.requestId !== pending.requestId) return false
    if (bytes > MAX_REPLY_BYTES) {
      this.settlePending(entry.tabId, {
        ok: false,
        status: 502,
        code: "observation_unavailable",
        dispatch: pending.phase === "confirming" ? "not_sent" : "unknown",
        tabId: entry.tabId,
        message: "Dashboard reply exceeded maximum payload size.",
      })
      return true
    }
    const receipt = isRecord(props.receipt) ? { ...props.receipt } : {}
    if (Array.isArray(receipt.elements) && receipt.elements.length > 24) {
      receipt.elements = receipt.elements.slice(0, 24)
      receipt.elementsTruncated = true
    }
    if (typeof receipt.text === "string" && receipt.text.length > 4000) {
      receipt.text = receipt.text.slice(0, 4000)
    }
    const sanitized = redactDashboardReceipt(receipt)
    const otherTabsCount = Math.max(0, this.listTabs(entry.userId).length - 1)
    this.settlePending(entry.tabId, {
      ok: true,
      tabId: entry.tabId,
      otherTabsCount,
      data: sanitized,
    })
    return true
  }

  private onHold(entry: SocketEntry, props: Record<string, unknown>): boolean {
    const tab = this.tabs.get(entry.tabId)
    if (!tab) return false
    tab.held = props.held === true
    if (tab.held) {
      this.rejectQueued(entry.tabId, "held", "User took control of this tab.")
    }
    return true
  }

  private onStop(entry: SocketEntry): boolean {
    const tab = this.tabs.get(entry.tabId)
    if (!tab) return false
    tab.held = true
    this.rejectQueued(entry.tabId, "held", "User stopped remote control.")
    const pending = this.inflight.get(entry.tabId)
    if (pending && pending.phase === "confirming") {
      this.send(entry.ws, "ui.cancel", { requestId: pending.requestId })
      this.settlePending(entry.tabId, {
        ok: false,
        status: 409,
        code: "held",
        dispatch: "not_sent",
        tabId: entry.tabId,
        message: "User stopped remote control.",
      })
    } else if (pending) {
      this.send(entry.ws, "ui.cancel", { requestId: pending.requestId })
    }
    return true
  }

  waitForReload(
    userId: string,
    sessionTokenHash: string,
    tabInstanceId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ConnectedTab | null> {
    if (signal?.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const waiter: ReloadWaiter = {
        userId,
        sessionTokenHash,
        tabInstanceId,
        resolve,
        timer: setTimeout(() => {
          waiter.cleanupAbort?.()
          this.reloadWaiters.delete(waiter)
          resolve(null)
        }, Math.max(500, Math.min(10_000, timeoutMs))),
      }
      if (signal) {
        const onAbort = () => {
          clearTimeout(waiter.timer)
          this.reloadWaiters.delete(waiter)
          resolve(null)
        }
        signal.addEventListener("abort", onAbort, { once: true })
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort)
      }
      this.reloadWaiters.add(waiter)
    })
  }

  dispatch(input: {
    userId: string
    tabId?: string
    op: string
    actor: UiControlActor
    params: Record<string, unknown>
    timeoutMs: number
    actionKind?: DashboardActionKind
    targetId?: string
    signal?: AbortSignal
  }): Promise<CommandResult> {
    const resolved = this.resolveTab(input.userId, input.tabId)
    if (!resolved.ok) {
      return Promise.resolve({
        ok: false,
        status: resolved.status,
        code: resolved.code,
        dispatch: "not_sent",
        message: resolved.message,
      })
    }
    const { tab, otherTabsCount } = resolved
    if (tab.held && input.op !== "read" && input.op !== "state" && input.op !== "release") {
      return Promise.resolve({
        ok: false,
        status: 409,
        code: "held",
        dispatch: "not_sent",
        tabId: tab.tabId,
        otherTabsCount,
        message: "The user has paused agent control on this tab.",
      })
    }
    if (tab.busy && !this.inflight.has(tab.tabId)) {
      return Promise.resolve({
        ok: false,
        status: 409,
        code: "tab_busy",
        dispatch: "not_sent",
        tabId: tab.tabId,
        otherTabsCount,
        message: "Tab is busy with another in-page action or confirmation.",
      })
    }

    const queue = this.queues.get(tab.tabId) ?? []
    if (this.inflight.has(tab.tabId) && queue.length >= MAX_QUEUE_PER_TAB) {
      return Promise.resolve({
        ok: false,
        status: 429,
        code: "tab_busy",
        dispatch: "not_sent",
        tabId: tab.tabId,
        otherTabsCount,
        message: "Too many queued UI commands for this tab.",
      })
    }

    return new Promise((resolve) => {
      const item: QueuedCommand = {
        requestId: crypto.randomUUID(),
        op: input.op,
        actor: input.actor,
        params: input.params,
        timeoutMs: input.timeoutMs,
        actionKind: input.actionKind,
        targetId: input.targetId,
        signal: input.signal,
        resolve,
      }
      if (!this.inflight.has(tab.tabId)) {
        this.startCommand(tab, item)
      } else {
        if (item.signal) {
          const onQueuedAbort = () => {
            const q = this.queues.get(tab.tabId)
            if (!q) return
            const idx = q.indexOf(item)
            if (idx >= 0) {
              q.splice(idx, 1)
              if (q.length === 0) this.queues.delete(tab.tabId)
              item.resolve({
                ok: false,
                status: 499,
                code: "preflight_unavailable",
                dispatch: "not_sent",
                tabId: tab.tabId,
                message: "Caller aborted while queued.",
              })
            }
          }
          item.signal.addEventListener("abort", onQueuedAbort, { once: true })
          item.cleanupQueueAbort = () =>
            item.signal?.removeEventListener("abort", onQueuedAbort)
        }
        queue.push(item)
        this.queues.set(tab.tabId, queue)
      }
    })
  }

  private startCommand(tab: ConnectedTab, item: QueuedCommand) {
    item.cleanupQueueAbort?.()
    item.cleanupQueueAbort = undefined
    if (!this.active(tab.ws)) {
      item.resolve({
        ok: false,
        status: 401,
        code: "tab_disconnected",
        dispatch: "not_sent",
        tabId: tab.tabId,
        message: "Dashboard tab session is no longer active.",
      })
      return
    }
    if (item.signal?.aborted) {
      item.resolve({
        ok: false,
        status: 499,
        code: "preflight_unavailable",
        dispatch: "not_sent",
        tabId: tab.tabId,
        message: "Caller aborted before dispatch.",
      })
      this.drainQueue(tab.tabId)
      return
    }

    const timer = setTimeout(() => {
      this.timeoutPending(tab.tabId, item.requestId)
    }, item.timeoutMs)

    const onAbort = () => {
      const current = this.inflight.get(tab.tabId)
      if (!current || current.requestId !== item.requestId) return
      if (!this.active(tab.ws)) return
      try {
        this.send(tab.ws, "ui.cancel", { requestId: item.requestId })
      } catch {}
      this.settlePending(tab.tabId, {
        ok: false,
        status: 499,
        code: "timeout",
        dispatch: current.phase === "confirming" ? "not_sent" : "unknown",
        tabId: tab.tabId,
        message: "Caller disconnected while command was in progress.",
      })
    }
    item.signal?.addEventListener("abort", onAbort, { once: true })

    const pending: PendingCommand = {
      requestId: item.requestId,
      tabId: tab.tabId,
      userId: tab.userId,
      op: item.op,
      actionKind: item.actionKind,
      targetId: item.targetId,
      phase: "dispatched",
      confirmExtended: false,
      timer,
      resolve: item.resolve,
      cleanupAbort: () => item.signal?.removeEventListener("abort", onAbort),
    }
    this.inflight.set(tab.tabId, pending)

    try {
      this.send(tab.ws, "ui.cmd", {
        requestId: item.requestId,
        actor: item.actor,
        op: item.op,
        params: item.params,
        timeoutMs: item.timeoutMs,
      })
    } catch {
      this.settlePending(tab.tabId, {
        ok: false,
        status: 502,
        code: "tab_disconnected",
        dispatch: "not_sent",
        tabId: tab.tabId,
        message: "Failed to deliver command to tab socket.",
      })
    }
  }

  private timeoutPending(tabId: string, requestId: string) {
    const pending = this.inflight.get(tabId)
    if (!pending || pending.requestId !== requestId) return
    const tab = this.tabs.get(tabId)
    if (tab) {
      if (!this.active(tab.ws)) return
      try {
        this.send(tab.ws, "ui.cancel", { requestId })
      } catch {}
    }
    this.settlePending(tabId, {
      ok: false,
      status: 504,
      code: pending.phase === "confirming" ? "confirmation_timeout" : "timeout",
      dispatch: pending.phase === "confirming" ? "not_sent" : "unknown",
      tabId,
      message:
        pending.phase === "confirming"
          ? "Confirmation timed out waiting for user approval."
          : "Timed out waiting for dashboard tab response.",
    })
  }

  private settlePending(tabId: string, result: CommandResult) {
    const pending = this.inflight.get(tabId)
    if (!pending) return
    clearTimeout(pending.timer)
    pending.cleanupAbort?.()
    this.inflight.delete(tabId)
    pending.resolve(result)
    this.drainQueue(tabId)
  }

  private drainQueue(tabId: string) {
    const queue = this.queues.get(tabId)
    if (!queue || queue.length === 0) {
      this.queues.delete(tabId)
      return
    }
    const tab = this.tabs.get(tabId)
    if (!tab) {
      this.failTabCommands(tabId, "tab_disconnected")
      return
    }
    const next = queue.shift()!
    if (queue.length === 0) this.queues.delete(tabId)
    this.startCommand(tab, next)
  }

  private rejectQueued(tabId: string, code: DashboardReason, message: string) {
    const queue = this.queues.get(tabId)
    if (!queue) return
    this.queues.delete(tabId)
    for (const item of queue) {
      item.cleanupQueueAbort?.()
      item.resolve({
        ok: false,
        status: 409,
        code,
        dispatch: "not_sent",
        tabId,
        message,
      })
    }
  }

  private failTabCommands(tabId: string, code: DashboardReason) {
    const pending = this.inflight.get(tabId)
    if (pending) {
      this.settlePending(tabId, {
        ok: false,
        status: 502,
        code,
        dispatch: pending.phase === "confirming" ? "not_sent" : "unknown",
        tabId,
        message: "Dashboard tab disconnected before completing command.",
      })
    }
    this.rejectQueued(tabId, code, "Dashboard tab disconnected.")
  }

  private send(
    ws: UiControlSocket,
    type: string,
    properties: Record<string, unknown>,
  ) {
    ws.send(JSON.stringify({ type, properties }))
  }
}

export function buildErrorActionReceipt(
  kind: DashboardActionKind,
  targetId: string | undefined,
  code: DashboardReason,
  dispatch: "not_sent" | "acknowledged" | "unknown",
) {
  return unobservedDashboardAction(kind, targetId, dispatch === "not_sent", code)
}

const activeHubs = new Set<UiControlHub>()

export function registerUiControlHub(hub: UiControlHub): () => void {
  activeHubs.add(hub)
  return () => {
    activeHubs.delete(hub)
  }
}

export function revokeUiControlSession(sessionTokenHash: string) {
  for (const hub of activeHubs) hub.revokeSession(sessionTokenHash)
}

export function revokeUiControlUser(userId: string) {
  for (const hub of activeHubs) hub.revokeUser(userId)
}
