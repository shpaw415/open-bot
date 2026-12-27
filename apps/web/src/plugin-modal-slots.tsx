import Button from "@shpaw415/mui-lite/Button"
import {
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { pluginPathOk } from "../../../packages/plugin-kit/src/shell"
import { isTopOverlay } from "./dialog-a11y"
import { AppTileIcon } from "./icons"
import type { ModalDashboardSlotSpec } from "./plugin-embed-context"
import { EmbeddedPluginCard } from "./plugin-embeds"
import { RESERVED_EMBED_PATH_PARAMS } from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"

export const MAX_MODAL_DASHBOARD_SLOTS = 6
export const MODAL_SLOT_MIN_WIDTH = 240
export const MODAL_SLOT_MIN_HEIGHT = 180
export const MODAL_SLOT_LOAD_COOLDOWN_MS = 500
export const MODAL_SLOT_LIVE_SHIELD_MS = 350

const SLOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const TAB_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export type ParsedModalDashboardSlot = ModalDashboardSlotSpec & {
  tabKey: string
  /** Fallback card height (explicit px) when rendered in the normal-flow stack. */
  fallbackHeight: number
}

export type ParsedModalSlotLayout = {
  anchored: ParsedModalDashboardSlot[]
  fallback: ParsedModalDashboardSlot[]
  all: ParsedModalDashboardSlot[]
  excessCount: number
}

function hasReservedModalSlotParams(path: string): boolean {
  const q = path.indexOf("?")
  if (q === -1) return false
  const params = new URLSearchParams(path.slice(q + 1).split("#", 1)[0] ?? "")
  for (const key of params.keys()) {
    if (RESERVED_EMBED_PATH_PARAMS.has(key.toLowerCase())) return true
  }
  return false
}

function rectsOverlap(
  a: { top: number; left: number; width: number; height: number },
  b: { top: number; left: number; width: number; height: number },
): boolean {
  return !(
    a.left + a.width <= b.left ||
    b.left + b.width <= a.left ||
    a.top + a.height <= b.top ||
    b.top + b.height <= a.top
  )
}

/**
 * Pure validator & layout classifier for `<open-bot-dashboard>` slots reported
 * from a sandboxed modal iframe (`AgentDialog` or `PluginSurfaces`).
 *
 * - Rejects malformed entries (including malformed/reserved-param `path`) as a whole.
 * - Caps accepted slots at `MAX_MODAL_DASHBOARD_SLOTS` (6) and reports `excessCount`.
 * - Splits accepted slots into `anchored` (non-overlapping, clamped inside stage,
 *   `>= 240×180`, sorted in visual reading order) and `fallback` (normal-flow stack
 *   below the stage so narrow screens/modals never silently drop valid dashboards).
 */
export function parseModalDashboardSlots(
  raw: unknown,
  bounds: { stageWidth: number; stageHeight: number },
): ParsedModalSlotLayout {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { anchored: [], fallback: [], all: [], excessCount: 0 }
  }
  const seenIds = new Set<string>()
  const accepted: ParsedModalDashboardSlot[] = []
  let excessCount = 0
  const maxRaw = Math.min(raw.length, 24)
  for (let i = 0; i < maxRaw; i++) {
    const item = raw[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    const plugin = typeof rec.plugin === "string" ? rec.plugin.trim() : ""
    const tab = typeof rec.tab === "string" ? rec.tab.trim() : ""
    if (
      !SLOT_ID_RE.test(id) ||
      seenIds.has(id) ||
      !PLUGIN_ID_RE.test(plugin) ||
      !TAB_ID_RE.test(tab)
    ) {
      continue
    }
    let path: string | undefined
    if (rec.path !== undefined && rec.path !== null && rec.path !== "") {
      if (typeof rec.path !== "string") continue
      const trimmed = rec.path.trim()
      if (
        !pluginPathOk(trimmed) ||
        /[#<>]/.test(trimmed) ||
        hasReservedModalSlotParams(trimmed)
      ) {
        continue
      }
      path = trimmed
    }
    const rawRect = rec.rect
    if (!rawRect || typeof rawRect !== "object" || Array.isArray(rawRect)) {
      continue
    }
    const r = rawRect as Record<string, unknown>
    const top = Number(r.top)
    const left = Number(r.left)
    const width = Number(r.width)
    const height = Number(r.height)
    if (
      !Number.isFinite(top) ||
      !Number.isFinite(left) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      continue
    }
    seenIds.add(id)
    if (accepted.length >= MAX_MODAL_DASHBOARD_SLOTS) {
      excessCount += 1
      continue
    }
    const fallbackHeight = Math.max(
      240,
      Math.min(480, Math.round(height) || 320),
    )
    accepted.push({
      id,
      plugin,
      tab,
      tabKey: `${plugin}:${tab}`,
      ...(path ? { path } : {}),
      rect: {
        top: Math.round(top),
        left: Math.round(left),
        width: Math.round(width),
        height: Math.round(height),
      },
      fallbackHeight,
    })
  }
  if (raw.length > 24 && accepted.length >= MAX_MODAL_DASHBOARD_SLOTS) {
    excessCount += raw.length - 24
  }

  const stageW =
    Number.isFinite(bounds.stageWidth) && bounds.stageWidth > 0
      ? Math.round(bounds.stageWidth)
      : 0
  const stageH =
    Number.isFinite(bounds.stageHeight) && bounds.stageHeight > 0
      ? Math.round(bounds.stageHeight)
      : 0

  const anchored: ParsedModalDashboardSlot[] = []
  const fallback: ParsedModalDashboardSlot[] = []

  for (const slot of accepted) {
    if (stageW <= 0 || stageH <= 0) {
      fallback.push(slot)
      continue
    }
    const clampedLeft = Math.max(0, Math.min(stageW, slot.rect.left))
    const clampedTop = Math.max(0, Math.min(stageH, slot.rect.top))
    const clampedRight = Math.max(
      clampedLeft,
      Math.min(stageW, slot.rect.left + slot.rect.width),
    )
    const clampedBottom = Math.max(
      clampedTop,
      Math.min(stageH, slot.rect.top + slot.rect.height),
    )
    const clampedRect = {
      top: clampedTop,
      left: clampedLeft,
      width: clampedRight - clampedLeft,
      height: clampedBottom - clampedTop,
    }
    if (
      clampedRect.width < MODAL_SLOT_MIN_WIDTH ||
      clampedRect.height < MODAL_SLOT_MIN_HEIGHT ||
      anchored.some((other) => rectsOverlap(other.rect, clampedRect))
    ) {
      fallback.push(slot)
    } else {
      anchored.push({ ...slot, rect: clampedRect })
    }
  }

  // Sort anchored slots in visual reading order (top with 16px row snap, then left)
  // so keyboard Tab order matches visual order.
  anchored.sort((a, b) => {
    const rowA = Math.round(a.rect.top / 16)
    const rowB = Math.round(b.rect.top / 16)
    if (rowA !== rowB) return rowA - rowB
    return a.rect.left - b.rect.left
  })

  return {
    anchored,
    fallback,
    all: [...anchored, ...fallback],
    excessCount,
  }
}

export function modalSlotApprovalKey(
  account: string,
  slot: ParsedModalDashboardSlot,
  tab: PluginTab,
): string {
  const effectiveTarget =
    tab.kind === "app"
      ? (slot.path ?? tab.path ?? "/")
      : tab.kind === "page"
        ? (tab.dataUrl ?? "")
        : (tab.url ?? "")
  return JSON.stringify([
    account,
    slot.id,
    slot.plugin,
    slot.tab,
    tab.kind,
    effectiveTarget,
    tab.installId,
    tab.frameRevision ?? "",
  ])
}

type EffectiveSlotBox = {
  top: number
  left: number
  width: number
  height: number
  mode: "anchored" | "fallback"
  fallbackIndex: number
  approvalKey: string
}

function boxShifted(prev: EffectiveSlotBox, next: EffectiveSlotBox): boolean {
  return (
    prev.mode !== next.mode ||
    prev.fallbackIndex !== next.fallbackIndex ||
    Math.abs(prev.top - next.top) > 4 ||
    Math.abs(prev.left - next.left) > 4 ||
    Math.abs(prev.width - next.width) > 4 ||
    Math.abs(prev.height - next.height) > 4
  )
}

export type ModalSlotWorkspaceProps = {
  /** Raw slots reported by the modal iframe. */
  rawSlots: readonly unknown[]
  /** Clamped stage height in px when slots are active. */
  stageHeight: number
  /** Fallback width used before ResizeObserver reports a non-zero width (e.g. jsdom). */
  fallbackStageWidth?: number
  /** Style applied to `.ob-modal-slot-stage` when `rawSlots.length === 0`. */
  emptyStageHeight?: string | number
  /** Extra class on the scrollable body container (e.g. "ob-dialog-content"). */
  scrollBodyClassName?: string
  /** Active signed-in account ID. */
  account: string
  /** Live installed plugin tabs for `account`. */
  tabs: PluginTab[]
  /** True while plugin catalog is still loading (avoids false "disabled" flash). */
  pluginsLoading?: boolean
  /** True when the current route is protected (suppresses all slot rendering). */
  protectedRoute: boolean
  /** Whether a given slot requires explicit trusted click consent. */
  requireConsent: (slot: ParsedModalDashboardSlot) => boolean
  /** Approved keys (`modalSlotApprovalKey`) owned by parent modal state. */
  approvedKeys: ReadonlySet<string>
  /** Set of slot IDs that were previously approved (shows "Target updated" cue). */
  previouslyApprovedIds?: ReadonlySet<string>
  /** Approve a single slot key (and record slotId). */
  onApprove: (approvalKey: string, slotId: string) => void
  /** Approve an immutable snapshot of keys from the "Load all" banner. */
  onApproveAll: (frozenItems: readonly { key: string; slotId: string }[]) => void
  /** Overlay ref from parent AccessibleDialog for fail-closed `isTopOverlay` checks. */
  overlayIdRef?: MutableRefObject<symbol | null>
  /** Optional expand callback (opens full-bleed UniversalDashboardModal on top). */
  onExpandDashboard?: (tabKey: string, path?: string | null) => void
  /** Optional Escape handler relayed from `modal-embed` app frames. */
  onEscape?: () => void
  /** Desktop phase / waking / wake callback overrides (supports standalone mounts). */
  desktopPhase?: string
  waking?: boolean
  onWake?: () => Promise<boolean> | void
  /** Optional sibling layout signal (e.g. host error alert state) triggering synchronous viewport-shift & scroll-clamp checks. */
  layoutSignal?: unknown
  /** UI language (true = French). */
  fr: boolean
  /** The modal iframe / SurfaceFrame content rendered inside `.ob-modal-slot-stage`. */
  children: ReactNode
}

/**
 * Shared host-owned modal workspace for `<open-bot-dashboard>` / `<PluginDashboard>`
 * target tags across `AgentDialog` and `PluginSurfaces` path-backed modals.
 *
 * Enforces:
 * - Non-scrolling `{consentBanner}` above `.ob-modal-scroll-body` (`>= 2` unapproved slots)
 * - Scroll-clamp teleportation guard + unified viewport-relative shift detector
 * - 500ms settling cooldown on `"Load"` / `"Load all"`, 350ms interaction shield on live moves
 * - Fail-closed `overlayIdRef` + `e.isTrusted` + `[data-ob-ui-protected="true"]`
 * - Zero `z-index` on iframe wrapper (`<AppTab>` prompts stay above `z-index: 2` slot layer)
 */
export function ModalSlotWorkspace({
  rawSlots,
  stageHeight,
  fallbackStageWidth = 600,
  emptyStageHeight = "auto",
  scrollBodyClassName,
  account,
  tabs,
  pluginsLoading = false,
  protectedRoute,
  requireConsent,
  approvedKeys,
  previouslyApprovedIds,
  onApprove,
  onApproveAll,
  overlayIdRef,
  onExpandDashboard,
  onEscape,
  desktopPhase,
  waking,
  onWake,
  layoutSignal,
  fr,
  children,
}: ModalSlotWorkspaceProps) {
  const scrollBodyRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const bannerRef = useRef<HTMLDivElement | null>(null)

  const [measuredStageWidth, setMeasuredStageWidth] = useState(0)
  const [bannerHeight, setBannerHeight] = useState(0)

  // Host window resize window (250ms) exempts browser resizes from attacker
  // cooldown/shield triggers while still refreshing baselines.
  const hostResizeUntilRef = useRef(0)
  useEffect(() => {
    const onResize = () => {
      hostResizeUntilRef.current = Date.now() + 250
    }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])

  // Measure host stage width via ResizeObserver (never trust iframe width).
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const sync = () => {
      const w = el.clientWidth
      if (w > 0) setMeasuredStageWidth(w)
    }
    sync()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const effectiveStageWidth =
    measuredStageWidth > 0 ? measuredStageWidth : fallbackStageWidth
  const candidateStageHeight =
    rawSlots.length > 0 ? Math.max(180, Math.min(6000, Math.round(stageHeight))) : 0

  const parsed = useMemo(
    () =>
      protectedRoute
        ? { anchored: [], fallback: [], all: [], excessCount: 0 }
        : parseModalDashboardSlots(rawSlots, {
            stageWidth: effectiveStageWidth,
            stageHeight: candidateStageHeight,
          }),
    [protectedRoute, rawSlots, effectiveStageWidth, candidateStageHeight],
  )
  const hasValidSlots = !protectedRoute && parsed.all.length > 0
  const effectiveStageHeight = hasValidSlots ? candidateStageHeight : 0

  const tabByKey = useMemo(() => new Map(tabs.map((t) => [t.key, t])), [tabs])

  const unapprovedLiveItems = useMemo(() => {
    if (protectedRoute || pluginsLoading) return []
    const items: Array<{
      slot: ParsedModalDashboardSlot
      tab: PluginTab
      key: string
      safePath?: string
    }> = []
    for (const slot of parsed.all) {
      const tab = tabByKey.get(slot.tabKey)
      if (!tab) continue
      if (!requireConsent(slot)) continue
      const key = modalSlotApprovalKey(account, slot, tab)
      if (!approvedKeys.has(key)) {
        items.push({
          slot,
          tab,
          key,
          safePath: tab.kind === "app" ? slot.path : undefined,
        })
      }
    }
    return items
  }, [
    protectedRoute,
    pluginsLoading,
    parsed.all,
    tabByKey,
    requireConsent,
    account,
    approvedKeys,
  ])

  const showBanner = unapprovedLiveItems.length >= 2
  const bannerKeySignature = useMemo(
    () => unapprovedLiveItems.map((x) => x.key).join("\n"),
    [unapprovedLiveItems],
  )

  // Measure `{consentBanner}` height so any appearance/disappearance/resize
  // enters the unified effective box calculation.
  useLayoutEffect(() => {
    if (!showBanner) {
      setBannerHeight(0)
      return
    }
    const el = bannerRef.current
    if (!el) return
    const sync = () => {
      setBannerHeight(Math.round(el.getBoundingClientRect().height || el.offsetHeight || 0))
    }
    sync()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showBanner, bannerKeySignature])

  // Passive scroll listener tracks user scrollTop without triggering cooldowns.
  // ResizeObserver on scrollBodyRef catches non-window-resize height changes (e.g. sibling alerts).
  const prevScrollTopRef = useRef(0)
  const prevTotalContentHeightRef = useRef(0)
  const scrollClampDriftRef = useRef(0)
  const prevBannerViewportTopRef = useRef<number | null>(null)
  const prevScrollBodyClientHeightRef = useRef(0)
  const [scrollBodyResizeTick, setScrollBodyResizeTick] = useState(0)
  useEffect(() => {
    const el = scrollBodyRef.current
    if (!el) return
    prevScrollBodyClientHeightRef.current = el.clientHeight
    const onScroll = () => {
      prevScrollTopRef.current = el.scrollTop
    }
    el.addEventListener("scroll", onScroll, { passive: true })
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        const nextH = el.clientHeight
        if (nextH !== prevScrollBodyClientHeightRef.current) {
          prevScrollBodyClientHeightRef.current = nextH
          setScrollBodyResizeTick((t) => t + 1)
        }
      })
      ro.observe(el)
    }
    return () => {
      el.removeEventListener("scroll", onScroll)
      ro?.disconnect()
    }
  }, [])

  // Per-slot cooldown / live-shield expiration timestamps + re-render timer.
  const prevBoxesRef = useRef(new Map<string, EffectiveSlotBox>())
  const prevBannerSigRef = useRef("")
  const [slotCooldownUntil, setSlotCooldownUntil] = useState<
    Record<string, number>
  >({})
  const [slotShieldUntil, setSlotShieldUntil] = useState<
    Record<string, number>
  >({})
  const [bannerCooldownUntil, setBannerCooldownUntil] = useState(0)
  const [nowTick, setNowTick] = useState(() => Date.now())

  // Unified clickjacking defense: scroll-clamp + viewport shift + bannerHeight + anchored/fallback anchor-baseline shifts.
  useLayoutEffect(() => {
    void layoutSignal
    void scrollBodyResizeTick
    const now = Date.now()
    const isHostResizing = now < hostResizeUntilRef.current

    // 1. Compute scroll-clamp shift caused by content shrinking while scrolled,
    //    accumulating sub-threshold creeps in scrollClampDriftRef to defeat 4px/frame creep.
    const scrollBody = scrollBodyRef.current
    const fallbackTotalHeight = parsed.fallback.reduce(
      (sum, s) => sum + s.fallbackHeight,
      0,
    )
    const nextTotalContentHeight =
      effectiveStageHeight +
      fallbackTotalHeight +
      (parsed.excessCount > 0 ? 32 : 0)
    let scrollClampShift = 0
    let scrollBodyViewportTop = 0
    let scrollBodyViewportLeft = 0
    if (scrollBody) {
      const sbRect = scrollBody.getBoundingClientRect()
      scrollBodyViewportTop = Math.round(sbRect.top || 0)
      scrollBodyViewportLeft = Math.round(sbRect.left || 0)
      const prevTop = prevScrollTopRef.current
      if (scrollBody.scrollHeight > 0) {
        const newMaxScrollTop = Math.max(
          0,
          scrollBody.scrollHeight - scrollBody.clientHeight,
        )
        const clampedScrollTop = Math.min(prevTop, newMaxScrollTop)
        scrollClampShift = Math.abs(prevTop - clampedScrollTop)
      } else if (prevTop > 0) {
        // jsdom / pre-layout fallback
        scrollClampShift = Math.max(
          0,
          prevTotalContentHeightRef.current - nextTotalContentHeight,
        )
      }
      prevScrollTopRef.current = scrollBody.scrollTop
    }
    prevTotalContentHeightRef.current = nextTotalContentHeight
    if (isHostResizing) {
      scrollClampDriftRef.current = 0
    } else if (scrollClampShift > 0) {
      scrollClampDriftRef.current += scrollClampShift
    }

    // 2. Compute effective viewport-relative boxes for every slot.
    //    Combining scrollBody viewport top (real browsers) with bannerHeight fallback (jsdom)
    //    catches both banner height changes and centered-dialog viewport shifts.
    const baseViewportTop = scrollBodyViewportTop || bannerHeight
    const nextBoxes = new Map<string, EffectiveSlotBox>()
    for (const slot of parsed.anchored) {
      const tab = tabByKey.get(slot.tabKey)
      const approvalKey = tab ? modalSlotApprovalKey(account, slot, tab) : ""
      nextBoxes.set(slot.id, {
        top: baseViewportTop + slot.rect.top,
        left: scrollBodyViewportLeft + slot.rect.left,
        width: slot.rect.width,
        height: slot.rect.height,
        mode: "anchored",
        fallbackIndex: -1,
        approvalKey,
      })
    }
    let cumulativeFallbackTop = 0
    for (let i = 0; i < parsed.fallback.length; i++) {
      const slot = parsed.fallback[i]!
      const tab = tabByKey.get(slot.tabKey)
      const approvalKey = tab ? modalSlotApprovalKey(account, slot, tab) : ""
      nextBoxes.set(slot.id, {
        top: baseViewportTop + effectiveStageHeight + cumulativeFallbackTop,
        left: scrollBodyViewportLeft,
        width: effectiveStageWidth,
        height: slot.fallbackHeight,
        mode: "fallback",
        fallbackIndex: i,
        approvalKey,
      })
      cumulativeFallbackTop += slot.fallbackHeight
    }

    const nextCooldownUpdates: Record<string, number> = {}
    const nextShieldUpdates: Record<string, number> = {}
    let anyCooldown = false
    let anyShield = false
    const clampTriggered = !isHostResizing && scrollClampDriftRef.current > 4
    if (clampTriggered) {
      scrollClampDriftRef.current = 0
    }

    // Maintain anchor baselines per slot: only replace an anchor on new/retargeted,
    // triggered shift, or host window resize so sub-threshold <=4px/frame creeps accumulate.
    const nextAnchors = new Map<string, EffectiveSlotBox>()
    for (const [slotId, nextBox] of nextBoxes) {
      const anchor = prevBoxesRef.current.get(slotId)
      const isNewOrRetargeted =
        !anchor || anchor.approvalKey !== nextBox.approvalKey
      const shifted =
        clampTriggered ||
        (!isHostResizing && Boolean(anchor && boxShifted(anchor, nextBox)))
      if (isNewOrRetargeted || shifted) {
        nextCooldownUpdates[slotId] = now + MODAL_SLOT_LOAD_COOLDOWN_MS
        nextShieldUpdates[slotId] = now + MODAL_SLOT_LIVE_SHIELD_MS
        anyCooldown = true
        anyShield = true
        nextAnchors.set(slotId, nextBox)
      } else if (isHostResizing) {
        nextAnchors.set(slotId, nextBox)
      } else {
        nextAnchors.set(slotId, anchor!)
      }
    }
    prevBoxesRef.current = nextAnchors

    if (anyCooldown) {
      setSlotCooldownUntil((prev) => {
        const next: Record<string, number> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (nextBoxes.has(k) && v > now) next[k] = v
        }
        return { ...next, ...nextCooldownUpdates }
      })
    }
    if (anyShield) {
      setSlotShieldUntil((prev) => {
        const next: Record<string, number> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (nextBoxes.has(k) && v > now) next[k] = v
        }
        return { ...next, ...nextShieldUpdates }
      })
    }

    // Guard "Load all" banner against both list changes AND viewport vertical shifts.
    if (showBanner && bannerKeySignature) {
      const curBannerTop = bannerRef.current
        ? Math.round(bannerRef.current.getBoundingClientRect().top || 0)
        : 0
      const prevBannerTop = prevBannerViewportTopRef.current
      const bannerShifted =
        !isHostResizing &&
        prevBannerTop !== null &&
        Math.abs(curBannerTop - prevBannerTop) > 4
      if (
        bannerKeySignature !== prevBannerSigRef.current ||
        bannerShifted
      ) {
        setBannerCooldownUntil(now + MODAL_SLOT_LOAD_COOLDOWN_MS)
        prevBannerViewportTopRef.current = curBannerTop
      } else if (isHostResizing || prevBannerTop === null) {
        prevBannerViewportTopRef.current = curBannerTop
      }
    } else {
      prevBannerViewportTopRef.current = null
    }
    prevBannerSigRef.current = showBanner ? bannerKeySignature : ""
  }, [
    parsed,
    effectiveStageHeight,
    effectiveStageWidth,
    bannerHeight,
    showBanner,
    bannerKeySignature,
    tabByKey,
    account,
    layoutSignal,
    scrollBodyResizeTick,
  ])

  // Schedule timers for each distinct active cooldown/shield expiry (typically 1-2 entries)
  // and immediately advance nowTick if any rendered expiry already passed wall-clock time.
  useEffect(() => {
    const now = Date.now()
    const allExpiries = [
      bannerCooldownUntil,
      ...Object.values(slotCooldownUntil),
      ...Object.values(slotShieldUntil),
    ]
    if (allExpiries.some((t) => t > nowTick && t <= now)) {
      setNowTick(now)
      return
    }
    const distinctExpiries = Array.from(
      new Set(allExpiries.filter((t) => t > now)),
    )
    if (!distinctExpiries.length) return
    const timers = distinctExpiries.map((exp) =>
      setTimeout(() => setNowTick(Date.now()), Math.max(4, exp - now + 2)),
    )
    return () => {
      for (const timer of timers) clearTimeout(timer)
    }
  }, [bannerCooldownUntil, slotCooldownUntil, slotShieldUntil, nowTick])

  // Restore focus cleanly into a newly mounted live slot card when the user approves
  // "Load dashboard" or "Load all" (avoiding focus dropping to document.body).
  const pendingFocusSlotIdRef = useRef<string | null>(null)
  useEffect(() => {
    const targetId = pendingFocusSlotIdRef.current
    if (!targetId) return
    pendingFocusSlotIdRef.current = null
    const scrollEl = scrollBodyRef.current
    if (!scrollEl) return
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(targetId)
        : targetId.replace(/"/g, '\\"')
    const liveCard = scrollEl.querySelector<HTMLElement>(
      `[data-modal-slot-id="${escapedId}"]`,
    )
    if (liveCard) {
      const focusable = liveCard.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
      ;(focusable ?? scrollEl).focus?.()
    } else if (!document.activeElement || document.activeElement === document.body) {
      scrollEl.focus?.()
    }
  }, [approvedKeys, parsed.all])

  const canAcceptTrustedClick = useCallback(
    (event: React.MouseEvent<Element>): boolean => {
      if (!event.isTrusted) return false
      if (!event.currentTarget.closest('[data-ob-ui-protected="true"]')) {
        return false
      }
      if (overlayIdRef !== undefined) {
        return Boolean(overlayIdRef.current && isTopOverlay(overlayIdRef.current))
      }
      return true
    },
    [overlayIdRef],
  )

  const bannerSettling = bannerCooldownUntil > nowTick
  const frozenBannerItems = useMemo(
    () => unapprovedLiveItems.map((x) => ({ key: x.key, slotId: x.slot.id })),
    [unapprovedLiveItems],
  )

  const renderSlotCard = (slot: ParsedModalDashboardSlot) => {
    const tab = tabByKey.get(slot.tabKey)
    const label = tab
      ? `${tab.title} — ${tab.pluginName || tab.pluginId}`
      : slot.tabKey

    if (pluginsLoading) {
      return (
        <section
          className="ob-modal-slot-preview"
          data-ob-ui-protected="true"
          aria-label={label}
        >
          <div
            className="ob-embed-placeholder"
            role="status"
            style={{ minHeight: 0 }}
          >
            {fr
              ? "Vérification des tableaux installés…"
              : "Checking installed dashboards…"}
          </div>
        </section>
      )
    }

    if (!tab) {
      return (
        <section
          className="ob-modal-slot-preview"
          data-ob-ui-protected="true"
          aria-label={slot.tabKey}
        >
          <div className="ob-embed-placeholder" style={{ minHeight: 0 }}>
            <strong>{slot.tabKey}</strong>
            <span>
              {fr
                ? "Extension non installée ou tableau introuvable."
                : "Plugin not installed, disabled, or tab unavailable."}
            </span>
          </div>
        </section>
      )
    }

    const approvalKey = modalSlotApprovalKey(account, slot, tab)
    const needsConsent = requireConsent(slot)
    const approved = !needsConsent || approvedKeys.has(approvalKey)
    const safePath = tab.kind === "app" ? slot.path : undefined

    if (!approved) {
      const settling = (slotCooldownUntil[slot.id] ?? 0) > nowTick
      const wasUpdated = Boolean(previouslyApprovedIds?.has(slot.id))
      return (
        <section
          className="ob-modal-slot-preview"
          data-ob-ui-protected="true"
          aria-label={label}
        >
          <div className="ob-modal-slot-preview-head">
            <AppTileIcon icon={tab.icon} name={tab.title} size={22} />
            <div className="ob-embed-card-titles">
              <strong title={tab.title}>{tab.title}</strong>
              <small title={tab.pluginId}>
                {tab.pluginName || tab.pluginId} · {tab.pluginId}
              </small>
            </div>
          </div>
          {safePath && <code className="ob-chat-inline-path">{safePath}</code>}
          {wasUpdated && (
            <small className="ob-modal-slot-updated-cue" role="status">
              {fr
                ? "Cible modifiée — confirmez pour charger"
                : "Target updated — confirm to load"}
            </small>
          )}
          <div className="ob-modal-slot-preview-actions">
            <Button
              size="small"
              variant="contained"
              disabled={settling}
              onClick={(e) => {
                if (settling || !canAcceptTrustedClick(e)) return
                pendingFocusSlotIdRef.current = slot.id
                onApprove(approvalKey, slot.id)
              }}
            >
              {fr ? "Charger le tableau" : "Load dashboard"}
            </Button>
          </div>
        </section>
      )
    }

    const shielded = (slotShieldUntil[slot.id] ?? 0) > nowTick
    return (
      <section
        className="ob-modal-slot-live"
        data-ob-ui-protected="true"
        data-modal-slot-id={slot.id}
        data-shielded={shielded ? "true" : "false"}
        aria-label={label}
      >
        <EmbeddedPluginCard
          key={approvalKey}
          tab={tab}
          account={account}
          slot="modal-embed"
          entryId={`modal:${slot.id}`}
          pathOverride={safePath}
          size="half"
          desktopPhase={desktopPhase}
          waking={waking}
          onWake={onWake}
          onEscape={onEscape}
          onOpenModal={
            onExpandDashboard
              ? () => onExpandDashboard(tab.key, safePath)
              : undefined
          }
          expandLabel={fr ? "Agrandir le tableau" : "Expand dashboard"}
          fr={fr}
        />
      </section>
    )
  }

  return (
    <>
      {showBanner && (
        <div
          ref={bannerRef}
          role="region"
          aria-label={
            fr
              ? "Confirmation de chargement des tableaux de bord"
              : "Dashboard load confirmation"
          }
          className="ob-modal-slot-consent-banner"
          data-ob-ui-protected="true"
        >
          <div className="ob-modal-slot-consent-copy">
            <strong>
              {fr
                ? `${unapprovedLiveItems.length} tableaux de bord prêts à charger :`
                : `${unapprovedLiveItems.length} plugin dashboards ready to load:`}
            </strong>
            <ul className="ob-modal-slot-consent-list">
              {unapprovedLiveItems.map(({ slot, tab, safePath }) => (
                <li key={slot.id}>
                  <strong>{tab.title}</strong> ({tab.pluginName || tab.pluginId}{" "}
                  · <code>{tab.pluginId}</code>
                  {safePath ? (
                    <>
                      {" "}
                      · <code>{safePath}</code>
                    </>
                  ) : null}
                  )
                </li>
              ))}
            </ul>
          </div>
          <Button
            size="small"
            variant="contained"
            disabled={bannerSettling}
            onClick={(e) => {
              if (bannerSettling || !canAcceptTrustedClick(e)) return
              pendingFocusSlotIdRef.current = frozenBannerItems[0]?.slotId ?? null
              onApproveAll(frozenBannerItems)
            }}
          >
            {fr
              ? `Tout charger (${unapprovedLiveItems.length})`
              : `Load all (${unapprovedLiveItems.length})`}
          </Button>
        </div>
      )}
      <div
        ref={scrollBodyRef}
        tabIndex={-1}
        className={
          scrollBodyClassName
            ? `ob-modal-scroll-body ${scrollBodyClassName}`
            : "ob-modal-scroll-body"
        }
      >
        <div
          ref={stageRef}
          className="ob-modal-slot-stage"
          data-has-slots={hasValidSlots ? "true" : "false"}
          style={{
            height: hasValidSlots ? `${effectiveStageHeight}px` : emptyStageHeight,
          }}
        >
          {children}
          {parsed.anchored.length > 0 && (
            <div className="ob-modal-slot-layer">
              {parsed.anchored.map((slot) => (
                <div
                  key={slot.id}
                  className="ob-modal-slot-anchored"
                  style={{
                    top: slot.rect.top,
                    left: slot.rect.left,
                    width: slot.rect.width,
                    height: slot.rect.height,
                  }}
                >
                  {renderSlotCard(slot)}
                </div>
              ))}
            </div>
          )}
        </div>
        {parsed.fallback.length > 0 && (
          <div
            className="ob-modal-slot-fallback"
            data-ob-ui-protected="true"
          >
            <small className="ob-modal-slot-fallback-caption">
              {fr
                ? "Affiché ci-dessous pour s’adapter à la largeur"
                : "Shown below to fit this screen width"}
            </small>
            {parsed.fallback.map((slot) => (
              <div
                key={slot.id}
                className="ob-modal-slot-fallback-item"
                style={{ height: `${slot.fallbackHeight}px` }}
              >
                {renderSlotCard(slot)}
              </div>
            ))}
          </div>
        )}
        {parsed.excessCount > 0 && (
          <p
            role="status"
            className="ob-modal-slot-excess"
            data-ob-ui-protected="true"
          >
            {fr
              ? `Affichage de ${MAX_MODAL_DASHBOARD_SLOTS} tableaux sur ${MAX_MODAL_DASHBOARD_SLOTS + parsed.excessCount} (maximum ${MAX_MODAL_DASHBOARD_SLOTS} par modale).`
              : `Showing ${MAX_MODAL_DASHBOARD_SLOTS} of ${MAX_MODAL_DASHBOARD_SLOTS + parsed.excessCount} dashboards (maximum ${MAX_MODAL_DASHBOARD_SLOTS} per modal).`}
          </p>
        )}
      </div>
    </>
  )
}
