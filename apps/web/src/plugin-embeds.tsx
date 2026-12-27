import Button from "@shpaw415/mui-lite/Button"
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import { flushSync } from "react-dom"
import type {
  EmbedSlot,
  ModalSize,
} from "../../../packages/plugin-kit/src/shell"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { ApiHttpError, api, ensureDesktopReady } from "./api"
import { usePaneNav } from "./back-nav"
import {
  isTopOverlay,
  overlayDepth,
  subscribeOverlayDepth,
  useOverlayA11y,
  useOverlayDepth,
} from "./dialog-a11y"
import { useEventStream, useMobile } from "./hooks"
import {
  AddIcon,
  AppTileIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  DashboardIcon,
  DeleteIcon,
  FullscreenIcon,
  MoreVertIcon,
  OpenInNewIcon,
  PushPinIcon,
  RefreshIcon,
  SplitScreenIcon,
} from "./icons"
import {
  type DashboardModalRequest,
  type DashboardModalTile,
  type DockEdge,
  type EmbedBodySlot,
  type EmbedCardHeight,
  type EmbedCardWidth,
  type EmbedEntry,
  type EmbedLayout,
  isProtectedEmbedRoute,
  PluginEmbedsContext,
  type PluginEmbedsContextValue,
  usePluginEmbeds,
  usePluginEmbedsOptional,
} from "./plugin-embed-context"
import {
  AppTab,
  isSafeHttpsIframeUrl,
  PageTab,
  type PluginTab,
} from "./plugin-tabs"
import { stripReservedEmbedPathParams } from "./plugin-panel"
import { ResourcePane } from "./plugin-resources"
import { usePluginsOptional } from "./plugin-ui"
import "./plugin-embeds.css"

const ENDPOINT = "/api/plugins/embed-layout"
const HOME_MAX = 6
const DOCK_MAX = 6
const CHAT_GLOBAL_MAX = 4
const CHAT_THREAD_MAX = 4
const CHAT_THREAD_TOTAL_MAX = 20

const EMPTY_LAYOUT: EmbedLayout = {
  v: 1,
  dockEdge: "bottom",
  dockSize: "medium",
  entries: [],
}

function makeEntryId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `emb_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`
  }
  return `emb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function showEmbedToast(message: string) {
  window.dispatchEvent(
    new CustomEvent("ob-plugin-command-toast", { detail: message }),
  )
}

function useNearViewport(
  ref: React.RefObject<HTMLElement | null>,
  enabled: boolean,
): boolean {
  const [seen, setSeen] = useState(!enabled)
  useEffect(() => {
    if (!enabled) {
      setSeen(true)
      return
    }
    const el = ref.current
    if (!el || typeof IntersectionObserver === "undefined") {
      setSeen(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true)
          observer.disconnect()
        }
      },
      { rootMargin: "200px" },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref, enabled])
  return seen
}

export function PluginEmbedsProvider({
  account,
  tabs,
  fullUrl,
  mustChangePassword,
  onDesk,
  fr,
  openFullApp,
  openInSplit,
  children,
}: {
  account: string
  tabs: PluginTab[]
  fullUrl: string
  mustChangePassword: boolean
  onDesk: boolean
  fr: boolean
  openFullApp: (tabKey: string, path?: string | null) => boolean
  openInSplit: (
    tabKey: string,
    path?: string | null,
    fromPane?: 1 | 2,
  ) => boolean
  children: ReactNode
}) {
  const { subscribe } = useEventStream(Boolean(account))
  const [state, setState] = useState<{
    account: string
    layout: EmbedLayout
    revision: number
    loading: boolean
  }>(() => ({
    account,
    layout: EMPTY_LAYOUT,
    revision: 0,
    loading: Boolean(account),
  }))
  const [dockOpen, setDockOpen] = useState(false)
  const [modal, setModal] = useState<DashboardModalRequest | null>(null)
  const [picker, setPicker] = useState<{
    slot: EmbedSlot
    threadId?: string
  } | null>(null)
  const [desktopPhase, setDesktopPhase] = useState("stopped")
  const [waking, setWaking] = useState(false)

  const accountRef = useRef(account)
  accountRef.current = account
  const stateRef = useRef(state)
  stateRef.current = state
  const liveTabKeysRef = useRef(new Set<string>())
  liveTabKeysRef.current = new Set(tabs.map((t) => t.key))
  const openFullAppRef = useRef(openFullApp)
  openFullAppRef.current = openFullApp
  const openInSplitRef = useRef(openInSplit)
  openInSplitRef.current = openInSplit
  const stableOpenFullApp = useCallback(
    (tabKey: string, path?: string | null) =>
      openFullAppRef.current(tabKey, path),
    [],
  )
  const stableOpenInSplit = useCallback(
    (tabKey: string, path?: string | null, fromPane?: 1 | 2) =>
      openInSplitRef.current(tabKey, path, fromPane),
    [],
  )
  const wakingRef = useRef(false)
  const mutationEpochRef = useRef(0)
  const inFlightSavesRef = useRef(0)
  const pendingSseRevRef = useRef(0)
  const saveChain = useRef(Promise.resolve())
  const dismissedAtRef = useRef(new Map<string, number>())

  // Synchronously discard stale account state when account changes.
  if (state.account !== account) {
    const fresh = {
      account,
      layout: EMPTY_LAYOUT,
      revision: 0,
      loading: Boolean(account),
    }
    stateRef.current = fresh
    setState(fresh)
    setDockOpen(false)
    setModal(null)
    setPicker(null)
    setDesktopPhase("stopped")
    setWaking(false)
    wakingRef.current = false
    mutationEpochRef.current += 1
    inFlightSavesRef.current = 0
    pendingSseRevRef.current = 0
    saveChain.current = Promise.resolve()
  }

  useEffect(() => {
    dismissedAtRef.current.clear()
  }, [account])

  const protectedForModal = isProtectedEmbedRoute(fullUrl, mustChangePassword, {
    allowDesk: true,
  })
  const protectedForDock = isProtectedEmbedRoute(fullUrl, mustChangePassword, {
    allowDesk: false,
  })

  // Auto-close modal, picker or dock when navigating onto a protected route.
  useEffect(() => {
    if (protectedForModal && modal) setModal(null)
  }, [protectedForModal, modal])
  useEffect(() => {
    if (protectedForModal && picker) setPicker(null)
  }, [protectedForModal, picker])
  useEffect(() => {
    if (protectedForDock && dockOpen) setDockOpen(false)
  }, [protectedForDock, dockOpen])

  const applyAccountState = useCallback(
    (
      next: {
        account: string
        layout: EmbedLayout
        revision: number
        loading: boolean
      },
    ) => {
      if (accountRef.current !== next.account) return
      stateRef.current = next
      setState(next)
    },
    [],
  )

  // Load account embed layout + sync on sibling-tab SSE updates.
  const fetchLayout = useCallback(
    async (force = false) => {
      if (!account) return
      const startEpoch = mutationEpochRef.current
      try {
        const res = await api<{ layout: EmbedLayout; revision: number }>(
          ENDPOINT,
          { signal: AbortSignal.timeout(10_000) },
        )
        if (accountRef.current !== account) return
        const nextRev = typeof res.revision === "number" ? res.revision : 0
        if (
          !force &&
          (mutationEpochRef.current !== startEpoch ||
            inFlightSavesRef.current > 0 ||
            nextRev < stateRef.current.revision)
        ) {
          return
        }
        applyAccountState({
          account,
          layout: res.layout ?? EMPTY_LAYOUT,
          revision: nextRev,
          loading: false,
        })
      } catch {
        if (accountRef.current === account) {
          const next = { ...stateRef.current, loading: false }
          stateRef.current = next
          setState(next)
        }
      }
    },
    [account, applyAccountState],
  )

  useEffect(() => {
    void fetchLayout()
  }, [fetchLayout])

  // Passive desktop phase observation (never wakes desktop).
  const probeDesktop = useCallback(() => {
    if (!account || (typeof document !== "undefined" && document.hidden)) return
    void api<{ phase: string }>("/api/desktop", {
      signal: AbortSignal.timeout(8_000),
    })
      .then((res) => {
        if (accountRef.current !== account) return
        if (typeof res?.phase === "string") setDesktopPhase(res.phase)
      })
      .catch(() => {})
  }, [account])

  useEffect(() => {
    probeDesktop()
    const onVisibility = () => {
      if (!document.hidden) probeDesktop()
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [probeDesktop])

  const commitLayout = useCallback(
    async (
      mutate: (current: EmbedLayout) => EmbedLayout | null,
    ): Promise<boolean> => {
      if (!account) return false
      let ok = false
      const run = async () => {
        const snapshot = stateRef.current
        if (snapshot.account !== account || accountRef.current !== account) return
        const next = mutate(snapshot.layout)
        if (!next) return
        mutationEpochRef.current += 1
        inFlightSavesRef.current += 1
        applyAccountState({ ...snapshot, layout: next })
        try {
          const saved = await api<{ layout: EmbedLayout; revision: number }>(
            ENDPOINT,
            {
              method: "PUT",
              body: JSON.stringify({
                layout: next,
                revision: snapshot.revision,
              }),
              signal: AbortSignal.timeout(10_000),
            },
          )
          applyAccountState({
            account,
            layout: saved.layout,
            revision: saved.revision,
            loading: false,
          })
          ok = true
        } catch (err) {
          if (err instanceof ApiHttpError && err.status === 409) {
            const body = err.body as
              | { layout?: EmbedLayout; revision?: number }
              | undefined
            if (body?.layout && typeof body.revision === "number") {
              applyAccountState({
                account,
                layout: body.layout,
                revision: body.revision,
                loading: false,
              })
              const retried = mutate(body.layout)
              if (retried) {
                try {
                  const saved = await api<{
                    layout: EmbedLayout
                    revision: number
                  }>(ENDPOINT, {
                    method: "PUT",
                    body: JSON.stringify({
                      layout: retried,
                      revision: body.revision,
                    }),
                    signal: AbortSignal.timeout(10_000),
                  })
                  applyAccountState({
                    account,
                    layout: saved.layout,
                    revision: saved.revision,
                    loading: false,
                  })
                  ok = true
                  return
                } catch {
                  /* fall through to reload */
                }
              } else {
                return
              }
            }
            await fetchLayout(true)
            return
          }
          // Roll back optimistic state on error.
          applyAccountState({
            ...snapshot,
            layout: snapshot.layout,
            revision: snapshot.revision,
          })
          showEmbedToast(
            err instanceof Error
              ? err.message
              : fr
                ? "Impossible d’enregistrer la disposition."
                : "Could not save dashboard layout.",
          )
        } finally {
          if (accountRef.current === account) {
            inFlightSavesRef.current = Math.max(0, inFlightSavesRef.current - 1)
            if (
              inFlightSavesRef.current === 0 &&
              pendingSseRevRef.current > stateRef.current.revision
            ) {
              pendingSseRevRef.current = 0
              void fetchLayout(false)
            }
          }
        }
      }
      saveChain.current = saveChain.current.then(run, run)
      await saveChain.current
      return ok
    },
    [account, applyAccountState, fetchLayout, fr],
  )

  // SSE: layout sync across tabs, desktop up/down, deleted thread pin cleanup.
  useEffect(() => {
    if (!account) return
    return subscribe((event) => {
      if (event.type === "plugin-embed-layout.changed") {
        const rev = (event.properties as { revision?: number } | undefined)
          ?.revision
        if (inFlightSavesRef.current > 0) {
          pendingSseRevRef.current = Math.max(
            pendingSseRevRef.current,
            typeof rev === "number" ? rev : stateRef.current.revision + 1,
          )
          return
        }
        if (typeof rev !== "number" || rev > stateRef.current.revision) {
          void fetchLayout(false)
        }
        return
      }
      if (event.type === "opencode.up") {
        setDesktopPhase("running")
        setWaking(false)
        wakingRef.current = false
        return
      }
      if (event.type === "opencode.down") {
        setDesktopPhase("stopped")
        return
      }
      if (event.type === "session.deleted") {
        const props = event.properties as
          | { info?: { id?: string }; sessionId?: string; id?: string }
          | undefined
        const deletedId = props?.info?.id ?? props?.sessionId ?? props?.id
        if (
          typeof deletedId === "string" &&
          deletedId &&
          stateRef.current.layout.entries.some((e) => e.threadId === deletedId)
        ) {
          void commitLayout((cur) => {
            if (!cur.entries.some((e) => e.threadId === deletedId)) return null
            return {
              ...cur,
              entries: cur.entries.filter((e) => e.threadId !== deletedId),
            }
          })
        }
      }
    })
  }, [account, subscribe, fetchLayout, commitLayout])

  const wakeDesktop = useCallback(async () => {
    if (!account || wakingRef.current) return false
    const startAccount = account
    wakingRef.current = true
    setWaking(true)
    try {
      await ensureDesktopReady()
      if (accountRef.current !== startAccount) return false
      setDesktopPhase("running")
      return true
    } catch {
      if (accountRef.current === startAccount) {
        showEmbedToast(
          fr
            ? "Impossible de démarrer le bureau."
            : "Could not wake the desktop.",
        )
      }
      return false
    } finally {
      if (accountRef.current === startAccount) {
        wakingRef.current = false
        setWaking(false)
      }
    }
  }, [account, fr])

  const openModal = useCallback(
    (request: DashboardModalRequest): boolean => {
      if (protectedForModal) return false
      const liveSet = new Set(tabs.map((t) => t.key))
      if (!liveSet.has(request.tabKey)) return false
      const cleanPrimaryPath = stripReservedEmbedPathParams(request.path) ?? null
      const seen = new Set<string>([
        JSON.stringify([request.tabKey, cleanPrimaryPath ?? ""]),
      ])
      const cleanExtra: DashboardModalTile[] = []
      if (!request.openedByPluginId && Array.isArray(request.extraTabs)) {
        for (const item of request.extraTabs) {
          if (cleanExtra.length >= 3) break
          if (!item || !liveSet.has(item.tabKey)) continue
          const cleanPath = stripReservedEmbedPathParams(item.path) ?? null
          const dedupeKey = JSON.stringify([item.tabKey, cleanPath ?? ""])
          if (seen.has(dedupeKey)) continue
          seen.add(dedupeKey)
          cleanExtra.push({
            id: makeEntryId(),
            tabKey: item.tabKey,
            path: cleanPath,
          })
        }
      }
      setModal({
        ...request,
        path: cleanPrimaryPath,
        extraTabs: cleanExtra.length ? cleanExtra : undefined,
      })
      return true
    },
    [protectedForModal, tabs],
  )

  const closeModal = useCallback(() => {
    setModal((prev) => {
      if (prev?.openedByPluginId) {
        dismissedAtRef.current.set(prev.openedByPluginId, Date.now())
      }
      return null
    })
  }, [])

  const lastDismissedAt = useCallback((pluginId: string) => {
    return dismissedAtRef.current.get(pluginId) ?? 0
  }, [])

  const pin = useCallback<PluginEmbedsContextValue["pin"]>(
    async (slot, tabKey, opts) => {
      return commitLayout((cur) => {
        const threadId = slot === "chat" ? opts?.threadId : undefined
        const exists = cur.entries.some(
          (e) =>
            e.slot === slot &&
            e.tabKey === tabKey &&
            (e.threadId ?? "") === (threadId ?? ""),
        )
        if (exists) return null
        let entries = [...cur.entries]
        if (slot === "home") {
          if (entries.filter((e) => e.slot === "home").length >= HOME_MAX) {
            showEmbedToast(
              fr
                ? `Maximum ${HOME_MAX} tableaux épinglés sur l’accueil.`
                : `Maximum ${HOME_MAX} pinned dashboards on Home.`,
            )
            return null
          }
        } else if (slot === "dock") {
          if (entries.filter((e) => e.slot === "dock").length >= DOCK_MAX) {
            showEmbedToast(
              fr
                ? `Maximum ${DOCK_MAX} tableaux dans le panneau.`
                : `Maximum ${DOCK_MAX} pinned dashboards in the dock.`,
            )
            return null
          }
        } else if (slot === "chat") {
          if (!threadId) {
            if (
              entries.filter((e) => e.slot === "chat" && !e.threadId).length >=
              CHAT_GLOBAL_MAX
            ) {
              showEmbedToast(
                fr
                  ? `Maximum ${CHAT_GLOBAL_MAX} tableaux globaux dans le chat.`
                  : `Maximum ${CHAT_GLOBAL_MAX} global pinned dashboards in Chat.`,
              )
              return null
            }
          } else {
            if (
              entries.filter(
                (e) => e.slot === "chat" && e.threadId === threadId,
              ).length >= CHAT_THREAD_MAX
            ) {
              showEmbedToast(
                fr
                  ? `Maximum ${CHAT_THREAD_MAX} tableaux pour cette conversation.`
                  : `Maximum ${CHAT_THREAD_MAX} pinned dashboards for this conversation.`,
              )
              return null
            }
            // LRU eviction of oldest thread-scoped pin from another thread when hitting total cap.
            const threadEntries = entries.filter(
              (e) => e.slot === "chat" && Boolean(e.threadId),
            )
            if (threadEntries.length >= CHAT_THREAD_TOTAL_MAX) {
              const victim = threadEntries.find((e) => e.threadId !== threadId)
              if (!victim) return null
              entries = entries.filter((e) => e.id !== victim.id)
            }
          }
        }
        const cleanPath = stripReservedEmbedPathParams(opts?.path)
        const entry: EmbedEntry = {
          id: makeEntryId(),
          slot,
          tabKey,
          ...(cleanPath ? { path: cleanPath } : {}),
          ...(threadId ? { threadId } : {}),
          ...(slot === "home" ? { size: opts?.size ?? "half" } : {}),
          height: opts?.height ?? "medium",
          collapsed: false,
        }
        return { ...cur, entries: [...entries, entry] }
      })
    },
    [commitLayout, fr],
  )

  const unpin = useCallback(
    (entryId: string) =>
      commitLayout((cur) => {
        if (!cur.entries.some((e) => e.id === entryId)) return null
        return {
          ...cur,
          entries: cur.entries.filter((e) => e.id !== entryId),
        }
      }),
    [commitLayout],
  )

  const move = useCallback(
    (entryId: string, delta: -1 | 1) =>
      commitLayout((cur) => {
        const target = cur.entries.find((e) => e.id === entryId)
        if (!target) return null
        const liveKeys = liveTabKeysRef.current
        const sameBucket = cur.entries.filter(
          (e) =>
            e.slot === target.slot &&
            (e.threadId ?? "") === (target.threadId ?? "") &&
            (e.id === entryId || liveKeys.size === 0 || liveKeys.has(e.tabKey)),
        )
        const idx = sameBucket.findIndex((e) => e.id === entryId)
        const swapIdx = idx + delta
        if (idx === -1 || swapIdx < 0 || swapIdx >= sameBucket.length) {
          return null
        }
        const other = sameBucket[swapIdx]!
        const a = cur.entries.findIndex((e) => e.id === target.id)
        const b = cur.entries.findIndex((e) => e.id === other.id)
        const next = [...cur.entries]
        next[a] = other
        next[b] = target
        return { ...cur, entries: next }
      }),
    [commitLayout],
  )

  const updateEntry = useCallback<PluginEmbedsContextValue["updateEntry"]>(
    (entryId, patch) =>
      commitLayout((cur) => {
        const idx = cur.entries.findIndex((e) => e.id === entryId)
        if (idx === -1) return null
        const next = [...cur.entries]
        next[idx] = { ...next[idx]!, ...patch }
        return { ...cur, entries: next }
      }),
    [commitLayout],
  )

  const setDockEdge = useCallback(
    (edge: DockEdge) =>
      commitLayout((cur) =>
        cur.dockEdge === edge ? null : { ...cur, dockEdge: edge },
      ),
    [commitLayout],
  )

  const setDockSize = useCallback(
    (size: EmbedCardHeight) =>
      commitLayout((cur) =>
        cur.dockSize === size ? null : { ...cur, dockSize: size },
      ),
    [commitLayout],
  )

  const toggleDock = useCallback(() => {
    if (protectedForDock) return
    setDockOpen((prev) => !prev)
  }, [protectedForDock])

  // Ctrl+Shift+. / Cmd+Shift+. toggles the Global Dock (outside plugin Alt+Shift+[A-Z0-9]).
  useEffect(() => {
    if (protectedForDock) return
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        !event.shiftKey ||
        (!event.ctrlKey && !event.metaKey) ||
        overlayDepth() > 0
      ) {
        return
      }
      if (event.code !== "Period" && event.key !== "." && event.key !== ">") {
        return
      }
      const target = event.target
      if (
        target instanceof Element &&
        target.closest(
          'input, textarea, select, [contenteditable], [role="textbox"], .monaco-editor, .xterm',
        )
      ) {
        return
      }
      event.preventDefault()
      if (!event.repeat) setDockOpen((prev) => !prev)
    }
    const onCustomToggle = () => setDockOpen((prev) => !prev)
    window.addEventListener("keydown", onKey)
    window.addEventListener("ob-toggle-embed-dock", onCustomToggle)
    return () => {
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("ob-toggle-embed-dock", onCustomToggle)
    }
  }, [protectedForDock])

  const openPicker = useCallback(
    (slot: EmbedSlot, threadId?: string) => {
      if (protectedForModal) return
      setPicker({ slot, threadId })
    },
    [protectedForModal],
  )

  const ctx = useMemo<PluginEmbedsContextValue>(
    () => ({
      account,
      protectedForModal,
      layout: state.layout,
      revision: state.revision,
      loading: state.loading,
      desktopPhase,
      waking,
      wakeDesktop,
      dockOpen: !protectedForDock && dockOpen,
      setDockOpen: (open) => {
        if (!protectedForDock || !open) setDockOpen(open)
      },
      toggleDock,
      modal: protectedForModal ? null : modal,
      openModal,
      closeModal,
      lastDismissedAt,
      pin,
      unpin,
      move,
      updateEntry,
      setDockEdge,
      setDockSize,
      openPicker,
      openFullApp: stableOpenFullApp,
      openInSplit: stableOpenInSplit,
      onDesk,
      fr,
    }),
    [
      account,
      state.layout,
      state.revision,
      state.loading,
      desktopPhase,
      waking,
      wakeDesktop,
      protectedForDock,
      dockOpen,
      toggleDock,
      protectedForModal,
      modal,
      openModal,
      closeModal,
      lastDismissedAt,
      pin,
      unpin,
      move,
      updateEntry,
      setDockEdge,
      setDockSize,
      openPicker,
      stableOpenFullApp,
      stableOpenInSplit,
      onDesk,
      fr,
    ],
  )

  return (
    <PluginEmbedsContext.Provider value={ctx}>
      {children}
      {ctx.modal && (
        <UniversalDashboardModal
          account={account}
          tabs={tabs}
          request={ctx.modal}
        />
      )}
      {picker && (
        <EmbedPickerDialog
          slot={picker.slot}
          threadId={picker.threadId}
          tabs={tabs}
          onClose={() => setPicker(null)}
        />
      )}
    </PluginEmbedsContext.Provider>
  )
}

export function EmbeddedPluginBody({
  tab,
  account,
  slot,
  entryId,
  pathOverride,
  active = true,
  desktopPhase,
  waking,
  onWake,
  onEscape,
  refreshNonce,
  fr,
}: {
  tab: PluginTab
  account: string
  slot: EmbedBodySlot
  entryId: string
  pathOverride?: string | null
  active?: boolean
  desktopPhase: string
  waking: boolean
  onWake?: () => Promise<boolean> | void
  onEscape?: () => void
  refreshNonce: number
  fr: boolean
}) {
  const effectiveTab = useMemo(
    () =>
      tab.kind === "app" && pathOverride
        ? { ...tab, path: pathOverride }
        : tab,
    [tab, pathOverride],
  )
  const asleep = desktopPhase !== "running"
  if (!active) {
    return (
      <div className="ob-embed-placeholder">
        {fr ? "En pause" : "Paused"}
      </div>
    )
  }
  if (effectiveTab.kind === "iframe") {
    if (!isSafeHttpsIframeUrl(effectiveTab.url)) {
      return (
        <div className="ob-embed-placeholder" role="alert">
          {fr
            ? "URL externe invalide (HTTPS requis)."
            : "Invalid external URL (HTTPS required)."}
        </div>
      )
    }
    return (
      <iframe
        key={`${effectiveTab.key}:${refreshNonce}`}
        title={effectiveTab.title}
        src={effectiveTab.url}
        sandbox="allow-scripts allow-forms allow-popups"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; midi 'none'"
        referrerPolicy="no-referrer"
        style={{ width: "100%", height: "100%", border: "none", display: "block" }}
      />
    )
  }
  if (effectiveTab.kind === "page") {
    return (
      <PageTab
        key={`${effectiveTab.key}:${refreshNonce}`}
        tab={effectiveTab}
        passive
        embedded
        enabled={active}
        desktopAsleep={asleep}
        waking={waking}
        onWake={onWake}
        fr={fr}
      />
    )
  }
  if (asleep) {
    return (
      <div className="ob-embed-placeholder">
        <span>
          {fr
            ? "Bureau en veille — démarrez-le pour charger ce tableau de bord."
            : "Desktop is sleeping — wake it to load this dashboard."}
        </span>
        {onWake && (
          <Button
            size="small"
            variant="outlined"
            disabled={waking}
            onClick={(e) => {
              if (!e.isTrusted) return
              void onWake()
            }}
          >
            {waking
              ? fr
                ? "Démarrage…"
                : "Waking…"
              : fr
                ? "Démarrer et charger"
                : "Wake & Load"}
          </Button>
        )}
      </div>
    )
  }
  return (
    <AppTab
      key={`${effectiveTab.key}:${effectiveTab.path ?? "/"}:${refreshNonce}`}
      tab={effectiveTab}
      identity={account}
      passive
      waking={waking}
      onWake={onWake}
      surface={{
        kind: "embed",
        id: entryId,
        slot,
        ...(slot === "modal-embed" && onEscape ? { onEscape } : {}),
      }}
    />
  )
}

export function EmbeddedPluginCard({
  tab,
  account,
  slot,
  entryId,
  pathOverride,
  size = "half",
  height = "medium",
  collapsed = false,
  lazy = false,
  canMovePrev = false,
  canMoveNext = false,
  desktopPhase: desktopPhaseProp,
  waking: wakingProp,
  onWake: onWakeProp,
  onEscape,
  expandLabel,
  onToggleCollapse,
  onToggleWidth,
  onCycleHeight,
  onMovePrev,
  onMoveNext,
  onOpenModal,
  onFocusSingle,
  onOpenSplit,
  onOpenFull,
  onRemove,
  fr,
}: {
  tab: PluginTab
  account: string
  slot: EmbedBodySlot
  entryId: string
  pathOverride?: string | null
  size?: EmbedCardWidth
  height?: EmbedCardHeight
  collapsed?: boolean
  lazy?: boolean
  canMovePrev?: boolean
  canMoveNext?: boolean
  desktopPhase?: string
  waking?: boolean
  onWake?: () => Promise<boolean> | void
  onEscape?: () => void
  expandLabel?: string
  onToggleCollapse?: () => void
  onToggleWidth?: () => void
  onCycleHeight?: () => void
  onMovePrev?: () => void
  onMoveNext?: () => void
  onOpenModal?: () => void
  onFocusSingle?: () => void
  onOpenSplit?: () => void
  onOpenFull?: () => void
  onRemove?: () => void
  fr: boolean
}) {
  const embeds = usePluginEmbedsOptional()
  const { active: paneActive } = usePaneNav()
  const mobile = useMobile()
  const cardRef = useRef<HTMLDivElement | null>(null)
  const near = useNearViewport(cardRef, lazy && !collapsed)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const visible = (paneActive || !mobile) && !collapsed && near

  const runAction = (fn?: () => void) => () => {
    setMenuOpen(false)
    fn?.()
  }

  const secondaryCount =
    1 +
    (onToggleWidth ? 1 : 0) +
    (onCycleHeight ? 1 : 0) +
    (onMovePrev ? 1 : 0) +
    (onMoveNext ? 1 : 0) +
    (onOpenSplit && !mobile && !embeds?.onDesk ? 1 : 0) +
    (onOpenFull ? 1 : 0) +
    (onRemove ? 1 : 0)
  const collapseSecondary = secondaryCount > 1

  const secondaryControls = (
    <>
      {onToggleWidth && (
        <button
          type="button"
          className="ob-embed-icon-btn ob-embed-card-width-toggle"
          aria-label={
            size === "full"
              ? fr
                ? "Demi-largeur"
                : "Half width"
              : fr
                ? "Pleine largeur"
                : "Full width"
          }
          title={
            size === "full"
              ? fr
                ? "Demi-largeur"
                : "Half width"
              : fr
                ? "Pleine largeur"
                : "Full width"
          }
          onClick={runAction(onToggleWidth)}
        >
          {size === "full" ? "½" : "⇔"}
        </button>
      )}
      {onCycleHeight && (
        <button
          type="button"
          className="ob-embed-icon-btn"
          aria-label={fr ? "Changer la hauteur" : "Cycle height"}
          title={fr ? "Changer la hauteur" : "Cycle height"}
          onClick={runAction(onCycleHeight)}
        >
          <DashboardIcon width={15} height={15} />
        </button>
      )}
      {onMovePrev && (
        <button
          type="button"
          className="ob-embed-icon-btn"
          disabled={!canMovePrev}
          aria-label={fr ? "Déplacer avant" : "Move earlier"}
          title={fr ? "Déplacer avant" : "Move earlier"}
          onClick={runAction(onMovePrev)}
        >
          ←
        </button>
      )}
      {onMoveNext && (
        <button
          type="button"
          className="ob-embed-icon-btn"
          disabled={!canMoveNext}
          aria-label={fr ? "Déplacer après" : "Move later"}
          title={fr ? "Déplacer après" : "Move later"}
          onClick={runAction(onMoveNext)}
        >
          →
        </button>
      )}
      <button
        type="button"
        className="ob-embed-icon-btn"
        aria-label={fr ? "Actualiser" : "Refresh"}
        title={fr ? "Actualiser" : "Refresh"}
        onClick={() => {
          setMenuOpen(false)
          setRefreshNonce((n) => n + 1)
        }}
      >
        <RefreshIcon width={15} height={15} />
      </button>
      {onOpenSplit && !mobile && !embeds?.onDesk && (
        <button
          type="button"
          className="ob-embed-icon-btn"
          aria-label={fr ? "Ouvrir en écran partagé" : "Open in split"}
          title={fr ? "Ouvrir en écran partagé" : "Open in split"}
          onClick={runAction(onOpenSplit)}
        >
          <SplitScreenIcon width={15} height={15} />
        </button>
      )}
      {onOpenFull && (
        <button
          type="button"
          className="ob-embed-icon-btn"
          aria-label={fr ? "Ouvrir l’application complète" : "Open full app"}
          title={fr ? "Ouvrir l’application complète" : "Open full app"}
          onClick={runAction(onOpenFull)}
        >
          <OpenInNewIcon width={15} height={15} />
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          className="ob-embed-icon-btn"
          aria-label={fr ? "Retirer" : "Remove"}
          title={fr ? "Retirer" : "Remove"}
          onClick={runAction(onRemove)}
        >
          <CloseIcon width={15} height={15} />
        </button>
      )}
    </>
  )

  return (
    <div
      ref={cardRef}
      className="ob-embed-card"
      data-ob-ui-protected="true"
      data-size={size}
      data-collapsed={collapsed ? "true" : "false"}
      data-slot={slot}
    >
      <div className="ob-embed-card-head">
        {onToggleCollapse && (
          <button
            type="button"
            className="ob-embed-icon-btn"
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? fr
                  ? "Déplier"
                  : "Expand"
                : fr
                  ? "Réduire"
                  : "Collapse"
            }
            onClick={onToggleCollapse}
          >
            {collapsed ? (
              <ChevronRightIcon width={16} height={16} />
            ) : (
              <ChevronDownIcon width={16} height={16} />
            )}
          </button>
        )}
        <div className="ob-embed-card-meta">
          <AppTileIcon icon={tab.icon} name={tab.title} size={18} />
          <div className="ob-embed-card-titles">
            <strong title={tab.title}>{tab.title}</strong>
            <small title={tab.pluginName || tab.pluginId}>
              {tab.pluginName || tab.pluginId}
            </small>
          </div>
        </div>
        <div className="ob-embed-card-actions">
          {(onOpenModal || onFocusSingle) && (
            <button
              type="button"
              className="ob-embed-icon-btn"
              aria-label={
                expandLabel ??
                (onFocusSingle
                  ? fr
                    ? "Afficher seul"
                    : "Focus single view"
                  : fr
                    ? "Ouvrir en modale"
                    : "Open in modal")
              }
              title={
                expandLabel ??
                (onFocusSingle
                  ? fr
                    ? "Afficher seul"
                    : "Focus single view"
                  : fr
                    ? "Ouvrir en modale"
                    : "Open in modal")
              }
              onClick={onFocusSingle ?? onOpenModal}
            >
              <FullscreenIcon width={15} height={15} />
            </button>
          )}
          {collapseSecondary ? (
            <>
              <span className="ob-embed-card-secondary">
                {secondaryControls}
              </span>
              <button
                type="button"
                className="ob-embed-icon-btn ob-embed-card-overflow-btn"
                aria-label={fr ? "Plus d’actions" : "More actions"}
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((o) => !o)}
              >
                <MoreVertIcon width={15} height={15} />
              </button>
            </>
          ) : (
            secondaryControls
          )}
        </div>
      </div>
      {collapseSecondary && menuOpen && (
        <div className="ob-embed-card-menu">{secondaryControls}</div>
      )}
      {!collapsed && (
        <div
          className="ob-embed-card-body"
          data-slot={slot}
          data-height={height}
        >
          <EmbeddedPluginBody
            tab={tab}
            account={account}
            slot={slot}
            entryId={entryId}
            pathOverride={pathOverride}
            active={visible}
            desktopPhase={desktopPhaseProp ?? embeds?.desktopPhase ?? "stopped"}
            waking={wakingProp ?? embeds?.waking ?? false}
            onWake={
              onWakeProp ?? (embeds ? () => embeds.wakeDesktop() : undefined)
            }
            onEscape={onEscape}
            refreshNonce={refreshNonce}
            fr={fr}
          />
        </div>
      )}
    </div>
  )
}

export function HomeEmbeddedBoard({
  account,
  tabs,
}: {
  account: string
  tabs: PluginTab[]
}) {
  const embeds = usePluginEmbedsOptional()
  const fromPane = useContext(ResourcePane)
  if (!embeds) return null
  const { fr } = embeds
  const byKey = new Map(tabs.map((t) => [t.key, t]))
  const pinned = embeds.layout.entries.filter((e) => e.slot === "home")
  const livePinned = pinned.flatMap((entry) => {
    const tab = byKey.get(entry.tabKey)
    return tab ? [{ entry, tab }] : []
  })
  const cycleHeight = (cur?: EmbedCardHeight): EmbedCardHeight =>
    cur === "compact" ? "medium" : cur === "tall" ? "compact" : "tall"

  if (!tabs.length && !livePinned.length) return null

  return (
    <section
      className="ob-embed-board"
      data-ob-ui-protected="true"
      aria-label={fr ? "Tableaux de bord épinglés" : "Pinned dashboards"}
    >
      <div className="dash-head">
        <h2>{fr ? "Tableaux de bord épinglés" : "Pinned dashboards"}</h2>
        <div className="dash-actions">
          <button
            type="button"
            onClick={() => embeds.openPicker("home")}
          >
            + {fr ? "Épingler un tableau" : "Pin dashboard"}
          </button>
        </div>
      </div>
      {livePinned.length ? (
        <div className="ob-embed-board-grid">
          {livePinned.map(({ entry, tab }, idx) => (
            <EmbeddedPluginCard
              key={entry.id}
              tab={tab}
              account={account}
              slot="home"
              entryId={entry.id}
              pathOverride={entry.path}
              size={entry.size ?? "half"}
              height={entry.height ?? "medium"}
              collapsed={Boolean(entry.collapsed)}
              lazy
              canMovePrev={idx > 0}
              canMoveNext={idx < livePinned.length - 1}
              onToggleCollapse={() =>
                void embeds.updateEntry(entry.id, {
                  collapsed: !entry.collapsed,
                })
              }
              onToggleWidth={() =>
                void embeds.updateEntry(entry.id, {
                  size: entry.size === "full" ? "half" : "full",
                })
              }
              onCycleHeight={() =>
                void embeds.updateEntry(entry.id, {
                  height: cycleHeight(entry.height),
                })
              }
              onMovePrev={() => void embeds.move(entry.id, -1)}
              onMoveNext={() => void embeds.move(entry.id, 1)}
              onOpenModal={() =>
                embeds.openModal({ tabKey: tab.key, path: entry.path })
              }
              onOpenSplit={() =>
                embeds.openInSplit(tab.key, entry.path, fromPane)
              }
              onOpenFull={() => embeds.openFullApp(tab.key, entry.path)}
              onRemove={() => void embeds.unpin(entry.id)}
              fr={fr}
            />
          ))}
        </div>
      ) : (
        <p style={{ margin: 0, color: "var(--ob-muted)", fontSize: "0.86rem" }}>
          {fr
            ? "Épinglez le tableau de bord de n’importe quelle extension pour l’afficher directement ici."
            : "Pin any installed plugin dashboard to view it live right here."}
        </p>
      )}
    </section>
  )
}

export function ChatEmbeddedDrawer({
  account,
  tabs,
  threadId,
  open,
  onClose,
}: {
  account: string
  tabs: PluginTab[]
  threadId: string
  open: boolean
  onClose: () => void
}) {
  const embeds = usePluginEmbedsOptional()
  const fromPane = useContext(ResourcePane)
  const mobile = useMobile()
  const panelBaseId = useId()
  const [selectedId, setSelectedId] = useState("")
  if (!embeds || !open) return null
  const { fr } = embeds
  const byKey = new Map(tabs.map((t) => [t.key, t]))
  const pinned = embeds.layout.entries.filter(
    (e) =>
      e.slot === "chat" && (!e.threadId || (threadId && e.threadId === threadId)),
  )
  const live = pinned.flatMap((entry) => {
    const tab = byKey.get(entry.tabKey)
    return tab ? [{ entry, tab }] : []
  })
  const active = live.find((x) => x.entry.id === selectedId) ?? live[0] ?? null
  const activeIdx = active ? live.findIndex((x) => x.entry.id === active.entry.id) : -1
  const onTabListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (live.length < 2) return
    let nextIdx = -1
    if (event.key === "ArrowRight") nextIdx = (activeIdx + 1) % live.length
    else if (event.key === "ArrowLeft") nextIdx = (activeIdx - 1 + live.length) % live.length
    else if (event.key === "Home") nextIdx = 0
    else if (event.key === "End") nextIdx = live.length - 1
    if (nextIdx === -1) return
    event.preventDefault()
    const nextEntry = live[nextIdx]!.entry
    setSelectedId(nextEntry.id)
    document.getElementById(`${panelBaseId}-tab-${nextEntry.id}`)?.focus()
  }

  return (
    <section
      className="ob-chat-embed-drawer"
      data-ob-ui-protected="true"
      aria-label={fr ? "Tableaux de bord du chat" : "Chat dashboards"}
    >
      <div className="ob-chat-embed-bar">
        <div className="ob-chat-embed-tabs">
          {live.length > 0 && (
            <div
              className="ob-embed-tablist"
              role="tablist"
              aria-label={fr ? "Tableaux épinglés du chat" : "Pinned chat dashboards"}
              onKeyDown={onTabListKeyDown}
            >
              {live.map(({ entry, tab }) => {
                const isSelected = active?.entry.id === entry.id
                return (
                  <button
                    key={entry.id}
                    id={`${panelBaseId}-tab-${entry.id}`}
                    type="button"
                    role="tab"
                    tabIndex={isSelected ? 0 : -1}
                    className="ob-chat-embed-pill"
                    aria-selected={isSelected}
                    aria-controls={`${panelBaseId}-panel`}
                    onClick={() => setSelectedId(entry.id)}
                  >
                    <AppTileIcon icon={tab.icon} name={tab.title} size={14} />
                    <span>{tab.title}</span>
                    {entry.threadId ? (
                      <small style={{ color: "var(--ob-muted)" }}>
                        · {fr ? "fil" : "thread"}
                      </small>
                    ) : null}
                  </button>
                )
              })}
            </div>
          )}
          <button
            type="button"
            className="ob-chat-embed-pill"
            onClick={() => embeds.openPicker("chat", threadId || undefined)}
          >
            <AddIcon width={14} height={14} />
            <span>{fr ? "Épingler" : "Pin"}</span>
          </button>
        </div>
        <button
          type="button"
          className="ob-embed-icon-btn"
          aria-label={fr ? "Masquer les tableaux" : "Hide dashboards"}
          onClick={onClose}
        >
          <CloseIcon width={15} height={15} />
        </button>
      </div>
      {active ? (
        <div
          id={`${panelBaseId}-panel`}
          role="tabpanel"
          aria-labelledby={`${panelBaseId}-tab-${active.entry.id}`}
        >
          <EmbeddedPluginCard
            key={active.entry.id}
            tab={active.tab}
            account={account}
            slot="chat"
            entryId={active.entry.id}
            pathOverride={active.entry.path}
            size="full"
            height={mobile ? "compact" : active.entry.height ?? "medium"}
            onCycleHeight={
              mobile
                ? undefined
                : () =>
                    void embeds.updateEntry(active.entry.id, {
                      height:
                        active.entry.height === "compact"
                          ? "medium"
                          : active.entry.height === "tall"
                            ? "compact"
                            : "tall",
                    })
            }
            onOpenModal={() =>
              embeds.openModal({
                tabKey: active.tab.key,
                path: active.entry.path,
              })
            }
            onOpenSplit={() =>
              embeds.openInSplit(active.tab.key, active.entry.path, fromPane)
            }
            onOpenFull={() =>
              embeds.openFullApp(active.tab.key, active.entry.path)
            }
            onRemove={() => void embeds.unpin(active.entry.id)}
            fr={fr}
          />
        </div>
      ) : (
        <div className="ob-embed-placeholder" style={{ minHeight: 84 }}>
          <span>
            {fr
              ? "Aucun tableau de bord épinglé pour ce chat."
              : "No plugin dashboards pinned to Chat yet."}
          </span>
          <Button
            size="small"
            variant="outlined"
            onClick={() => embeds.openPicker("chat", threadId || undefined)}
          >
            {fr ? "Épingler un tableau" : "Pin dashboard"}
          </Button>
        </div>
      )}
    </section>
  )
}

export function PluginEmbedDock({
  account,
  tabs,
  edge,
}: {
  account: string
  tabs: PluginTab[]
  /** When set, only renders on desktop matching that edge ("bottom" or "right"). On mobile, only "bottom" renders the modal sheet. */
  edge: DockEdge
}) {
  const embeds = usePluginEmbedsOptional()
  const mobile = useMobile()
  const overlayCount = useOverlayDepth()
  const dockBaseId = useId()
  const [selectedId, setSelectedId] = useState("")
  const [refreshNonce, setRefreshNonce] = useState(0)
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const asideRef = useRef<HTMLElement | null>(null)

  const shouldRenderMobileSheet = Boolean(
    mobile && edge === "bottom" && embeds?.dockOpen,
  )
  const closeDockRef = useRef<() => void>(() => {})
  closeDockRef.current = () => embeds?.setDockOpen(false)
  const closeDock = useCallback(() => closeDockRef.current(), [])
  useOverlayA11y(shouldRenderMobileSheet, closeDock, sheetRef, false, {
    backName: "embed-dock",
  })

  // Synchronously toggle `inert` on the desktop dock before `useOverlayA11y`
  // restores focus to a Dock trigger button when an overlay closes.
  useEffect(() => {
    const sync = () => {
      const el = asideRef.current
      if (el) el.inert = overlayDepth() > 0
    }
    sync()
    return subscribeOverlayDepth(sync)
  }, [embeds?.dockOpen, embeds?.layout.dockEdge, mobile, edge])

  if (!embeds || !embeds.dockOpen) return null
  if (mobile && edge !== "bottom") return null
  if (!mobile && embeds.layout.dockEdge !== edge) return null

  const { fr } = embeds
  const byKey = new Map(tabs.map((t) => [t.key, t]))
  const pinned = embeds.layout.entries.filter((e) => e.slot === "dock")
  const live = pinned.flatMap((entry) => {
    const tab = byKey.get(entry.tabKey)
    return tab ? [{ entry, tab }] : []
  })
  const active = live.find((x) => x.entry.id === selectedId) ?? live[0] ?? null
  const activeIdx = active ? live.findIndex((x) => x.entry.id === active.entry.id) : -1
  const onDockTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (live.length < 2) return
    let nextIdx = -1
    if (event.key === "ArrowRight") nextIdx = (activeIdx + 1) % live.length
    else if (event.key === "ArrowLeft") nextIdx = (activeIdx - 1 + live.length) % live.length
    else if (event.key === "Home") nextIdx = 0
    else if (event.key === "End") nextIdx = live.length - 1
    if (nextIdx === -1) return
    event.preventDefault()
    const nextEntry = live[nextIdx]!.entry
    setSelectedId(nextEntry.id)
    document.getElementById(`${dockBaseId}-tab-${nextEntry.id}`)?.focus()
  }
  const nextSize = (cur: EmbedCardHeight): EmbedCardHeight =>
    cur === "compact" ? "medium" : cur === "tall" ? "compact" : "tall"

  const inner = (
    <>
      <div className="ob-embed-dock-bar">
        <div className="ob-embed-dock-tabs">
          {live.length > 0 && (
            <div
              className="ob-embed-tablist"
              role="tablist"
              aria-label={fr ? "Tableaux du panneau" : "Dock dashboards"}
              onKeyDown={onDockTabKeyDown}
            >
              {live.map(({ entry, tab }) => {
                const isSelected = active?.entry.id === entry.id
                return (
                  <button
                    key={entry.id}
                    id={`${dockBaseId}-tab-${entry.id}`}
                    type="button"
                    role="tab"
                    tabIndex={isSelected ? 0 : -1}
                    className="ob-chat-embed-pill"
                    aria-selected={isSelected}
                    aria-controls={`${dockBaseId}-panel`}
                    onClick={() => setSelectedId(entry.id)}
                  >
                    <AppTileIcon icon={tab.icon} name={tab.title} size={14} />
                    <span>{tab.title}</span>
                  </button>
                )
              })}
            </div>
          )}
          <button
            type="button"
            className="ob-chat-embed-pill"
            onClick={() => embeds.openPicker("dock")}
          >
            <AddIcon width={14} height={14} />
            <span>{fr ? "Épingler" : "Pin"}</span>
          </button>
        </div>
        <div className="ob-embed-dock-actions">
          {!mobile && (
            <>
              <button
                type="button"
                className="ob-embed-icon-btn"
                aria-label={
                  embeds.layout.dockEdge === "bottom"
                    ? fr
                      ? "Ancrer à droite"
                      : "Dock right"
                    : fr
                      ? "Ancrer en bas"
                      : "Dock bottom"
                }
                title={
                  embeds.layout.dockEdge === "bottom"
                    ? fr
                      ? "Ancrer à droite"
                      : "Dock right"
                    : fr
                      ? "Ancrer en bas"
                      : "Dock bottom"
                }
                onClick={() =>
                  void embeds.setDockEdge(
                    embeds.layout.dockEdge === "bottom" ? "right" : "bottom",
                  )
                }
              >
                {embeds.layout.dockEdge === "bottom" ? "⇥" : "⇩"}
              </button>
              <button
                type="button"
                className="ob-embed-icon-btn"
                aria-label={fr ? "Changer la taille du panneau" : "Cycle dock size"}
                title={fr ? "Changer la taille du panneau" : "Cycle dock size"}
                onClick={() =>
                  void embeds.setDockSize(nextSize(embeds.layout.dockSize))
                }
              >
                <DashboardIcon width={15} height={15} />
              </button>
            </>
          )}
          {active && (
            <>
              <button
                type="button"
                className="ob-embed-icon-btn"
                aria-label={fr ? "Actualiser" : "Refresh"}
                title={fr ? "Actualiser" : "Refresh"}
                onClick={() => setRefreshNonce((n) => n + 1)}
              >
                <RefreshIcon width={15} height={15} />
              </button>
              <button
                type="button"
                className="ob-embed-icon-btn"
                aria-label={fr ? "Ouvrir en modale" : "Open in modal"}
                title={fr ? "Ouvrir en modale" : "Open in modal"}
                onClick={() =>
                  embeds.openModal({
                    tabKey: active.tab.key,
                    path: active.entry.path,
                  })
                }
              >
                <FullscreenIcon width={15} height={15} />
              </button>
              {!mobile && !embeds.onDesk && (
                <button
                  type="button"
                  className="ob-embed-icon-btn"
                  aria-label={fr ? "Ouvrir en écran partagé" : "Open in split"}
                  title={fr ? "Ouvrir en écran partagé" : "Open in split"}
                  onClick={() =>
                    embeds.openInSplit(active.tab.key, active.entry.path)
                  }
                >
                  <SplitScreenIcon width={15} height={15} />
                </button>
              )}
              <button
                type="button"
                className="ob-embed-icon-btn"
                aria-label={fr ? "Ouvrir l’application complète" : "Open full app"}
                title={fr ? "Ouvrir l’application complète" : "Open full app"}
                onClick={() => {
                  if (
                    embeds.openFullApp(active.tab.key, active.entry.path) &&
                    mobile
                  ) {
                    closeDock()
                  }
                }}
              >
                <OpenInNewIcon width={15} height={15} />
              </button>
              <button
                type="button"
                className="ob-embed-icon-btn"
                aria-label={fr ? "Retirer du panneau" : "Unpin from dock"}
                title={fr ? "Retirer du panneau" : "Unpin from dock"}
                onClick={() => void embeds.unpin(active.entry.id)}
              >
                <DeleteIcon width={15} height={15} />
              </button>
            </>
          )}
          <button
            type="button"
            className="ob-embed-icon-btn"
            aria-label={fr ? "Fermer le panneau" : "Close dock"}
            title={fr ? "Fermer le panneau" : "Close dock"}
            onClick={closeDock}
          >
            <CloseIcon width={15} height={15} />
          </button>
        </div>
      </div>
      <div
        className="ob-embed-dock-body"
        id={active ? `${dockBaseId}-panel` : undefined}
        role={active ? "tabpanel" : undefined}
        aria-labelledby={active ? `${dockBaseId}-tab-${active.entry.id}` : undefined}
      >
        {active ? (
          <EmbeddedPluginBody
            tab={active.tab}
            account={account}
            slot="dock"
            entryId={active.entry.id}
            pathOverride={active.entry.path}
            active
            desktopPhase={embeds.desktopPhase}
            waking={embeds.waking}
            onWake={() => embeds.wakeDesktop()}
            refreshNonce={refreshNonce}
            fr={fr}
          />
        ) : (
          <div className="ob-embed-placeholder">
            <span>
              {fr
                ? "Épinglez vos tableaux de bord préférés ici pour y accéder depuis n’importe quelle page."
                : "Pin your favorite plugin dashboards here to access them from any page."}
            </span>
            <Button
              size="small"
              variant="outlined"
              onClick={() => embeds.openPicker("dock")}
            >
              {fr ? "Épingler un tableau" : "Pin dashboard"}
            </Button>
          </div>
        )}
      </div>
    </>
  )

  if (mobile) {
    return (
      <div
        className="ob-embed-dock-mobile-backdrop"
        data-ob-ui-protected="true"
        onClick={(e) => {
          if (e.target === e.currentTarget) closeDock()
        }}
      >
        <div
          ref={sheetRef}
          role="dialog"
          aria-modal="true"
          aria-label={fr ? "Panneau des tableaux de bord" : "Dashboard dock"}
          tabIndex={-1}
          className="ob-embed-dock-mobile-sheet"
        >
          {inner}
        </div>
      </div>
    )
  }

  return (
    <aside
      ref={asideRef}
      className="ob-embed-dock"
      data-ob-ui-protected="true"
      data-edge={edge}
      data-size={embeds.layout.dockSize}
      aria-label={fr ? "Panneau des tableaux de bord" : "Dashboard dock"}
      inert={overlayCount > 0 ? true : undefined}
    >
      {inner}
    </aside>
  )
}

function modalPaperDimensions(size: ModalSize, mobile: boolean) {
  if (mobile || size === "fullscreen") {
    return {
      width: "100vw",
      maxWidth: "100vw",
      height: "100dvh",
      maxHeight: "100dvh",
      margin: 0,
      borderRadius: 0,
    }
  }
  if (size === "compact") {
    return {
      width: "min(560px, calc(100vw - 24px))",
      maxWidth: "calc(100vw - 24px)",
      height: "min(480px, 76dvh)",
      margin: 12,
    }
  }
  if (size === "medium") {
    return {
      width: "min(820px, calc(100vw - 24px))",
      maxWidth: "calc(100vw - 24px)",
      height: "min(640px, 82dvh)",
      margin: 12,
    }
  }
  return {
    width: "min(1080px, calc(100vw - 24px))",
    maxWidth: "calc(100vw - 24px)",
    height: "min(780px, 88dvh)",
    margin: 12,
  }
}

const MODAL_MAX_TILES = 4

function buildInitialModalTiles(
  request: DashboardModalRequest,
): DashboardModalTile[] {
  const list: DashboardModalTile[] = [
    {
      id: "primary",
      tabKey: request.tabKey,
      path: request.path ?? null,
    },
  ]
  if (!request.openedByPluginId && Array.isArray(request.extraTabs)) {
    const usedIds = new Set<string>(["primary"])
    for (const extra of request.extraTabs) {
      if (list.length >= MODAL_MAX_TILES) break
      const candidateId =
        extra.id && !usedIds.has(extra.id) ? extra.id : makeEntryId()
      usedIds.add(candidateId)
      list.push({
        id: candidateId,
        tabKey: extra.tabKey,
        path: extra.path ?? null,
      })
    }
  }
  return list
}

function initialModalSize(
  request: DashboardModalRequest,
  tileCount: number,
): ModalSize {
  return tileCount >= 2 &&
    (request.size === "compact" || request.size === "medium")
    ? "large"
    : (request.size ?? "large")
}

function UniversalDashboardModal({
  account,
  tabs,
  request,
}: {
  account: string
  tabs: PluginTab[]
  request: DashboardModalRequest
}) {
  const embeds = usePluginEmbeds()
  const pluginsStore = usePluginsOptional()
  const mobile = useMobile()
  const { fr } = embeds
  const [modalState, setModalState] = useState<{
    request: DashboardModalRequest
    tiles: DashboardModalTile[]
    size: ModalSize
  }>(() => {
    const initial = buildInitialModalTiles(request)
    return {
      request,
      tiles: initial,
      size: initialModalSize(request, initial.length),
    }
  })
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [addQuery, setAddQuery] = useState("")
  const overlayIdRef = useRef<symbol | null>(null)
  const addInputRef = useRef<HTMLInputElement | null>(null)
  const addTriggerRef = useRef<HTMLButtonElement | null>(null)
  const moreOptionsBtnRef = useRef<HTMLButtonElement | null>(null)
  const addOpenRef = useRef(addOpen)
  addOpenRef.current = addOpen
  const menuOpenRef = useRef(menuOpen)
  menuOpenRef.current = menuOpen

  // Synchronously reset modal tiles & size on request change (prevents 1-frame stale pruning).
  if (modalState.request !== request) {
    const initial = buildInitialModalTiles(request)
    setModalState({
      request,
      tiles: initial,
      size: initialModalSize(request, initial.length),
    })
    setMenuOpen(false)
    setAddOpen(false)
    setAddQuery("")
  }
  const { tiles, size } = modalState
  const setSize = useCallback((next: ModalSize) => {
    setModalState((prev) =>
      prev.size === next ? prev : { ...prev, size: next },
    )
  }, [])

  useEffect(() => {
    if (addOpen) {
      addInputRef.current?.focus()
    }
  }, [addOpen])

  const tabByKey = useMemo(() => new Map(tabs.map((t) => [t.key, t])), [tabs])

  useEffect(() => {
    if (tiles.length === 0) return
    if (
      pluginsStore &&
      (pluginsStore.status !== "ready" ||
        pluginsStore.error ||
        (pluginsStore.identityKey && pluginsStore.identityKey !== account))
    ) {
      return
    }
    const live = tiles.filter((item) => tabByKey.has(item.tabKey))
    if (live.length === 0) {
      embeds.closeModal()
      showEmbedToast(
        fr
          ? "Tableau de bord fermé : extension désactivée ou supprimée."
          : "Dashboard closed: plugin was disabled or uninstalled.",
      )
      return
    }
    if (live.length !== tiles.length) {
      setModalState((prev) => ({ ...prev, tiles: live }))
    }
  }, [tiles, tabByKey, pluginsStore, account, embeds, fr])

  const liveTiles = useMemo(
    () =>
      tiles.flatMap((tile) => {
        const found = tabByKey.get(tile.tabKey)
        return found ? [{ tile, tab: found }] : []
      }),
    [tiles, tabByKey],
  )

  const closeAddStrip = useCallback(() => {
    setAddOpen(false)
    setAddQuery("")
    ;(addTriggerRef.current ?? moreOptionsBtnRef.current)?.focus()
  }, [])

  const handleBeforeEscape = useCallback((): boolean => {
    if (addOpenRef.current) {
      closeAddStrip()
      return true
    }
    if (menuOpenRef.current) {
      setMenuOpen(false)
      moreOptionsBtnRef.current?.focus()
      return true
    }
    return false
  }, [closeAddStrip])

  const handleEscapeFromFrame = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) return
    const id = overlayIdRef.current
    if (!id || !isTopOverlay(id)) return
    if (handleBeforeEscape()) return
    embeds.closeModal()
  }, [embeds, handleBeforeEscape])

  if (liveTiles.length === 0) return null

  const isMulti = liveTiles.length >= 2
  const primary = liveTiles[0]!
  const tab = primary.tab
  const primaryPath = primary.tile.path ?? null
  const effectiveTab: PluginTab =
    tab.kind === "app" && primaryPath ? { ...tab, path: primaryPath } : tab
  const launch =
    !isMulti &&
    primary.tile.id === "primary" &&
    tab.kind === "app" &&
    request.params
      ? {
          actionId: null,
          threadId: null,
          path: primaryPath,
          params: request.params,
        }
      : null

  const navigateAndClose = (go: () => boolean) => {
    const ok = go()
    if (ok) embeds.closeModal()
  }

  const addableTabs = tabs.filter((candidate) => {
    const q = addQuery.trim().toLowerCase()
    if (
      q &&
      !candidate.title.toLowerCase().includes(q) &&
      !candidate.pluginName.toLowerCase().includes(q) &&
      !candidate.pluginId.toLowerCase().includes(q)
    ) {
      return false
    }
    return !tiles.some(
      (t) => t.tabKey === candidate.key && (t.path ?? "") === "",
    )
  })
  const canAddMore = liveTiles.length < MODAL_MAX_TILES

  const addDashboardTile = (candidate: PluginTab) => {
    if (!canAddMore) return
    if (
      tiles.length >= MODAL_MAX_TILES ||
      tiles.some((t) => t.tabKey === candidate.key && (t.path ?? "") === "")
    ) {
      return
    }
    const nextTiles = [
      ...tiles,
      { id: makeEntryId(), tabKey: candidate.key, path: null },
    ]
    const nextSize =
      nextTiles.length >= 2 && (size === "compact" || size === "medium")
        ? "large"
        : size
    setModalState((prev) => ({
      ...prev,
      tiles: nextTiles,
      size: nextSize,
    }))
    setAddOpen(false)
    setAddQuery("")
    queueMicrotask(() => {
      const nextTarget =
        nextTiles.length < MODAL_MAX_TILES && addTriggerRef.current
          ? addTriggerRef.current
          : moreOptionsBtnRef.current
      nextTarget?.focus()
    })
  }

  const removeDashboardTile = (tileId: string) => {
    const nextTiles = tiles.filter((t) => t.id !== tileId)
    if (nextTiles.length === 0) {
      embeds.closeModal()
      return
    }
    setModalState((prev) => ({ ...prev, tiles: nextTiles }))
    queueMicrotask(() => moreOptionsBtnRef.current?.focus())
  }

  const focusSingleTile = (tileId: string) => {
    const target = tiles.find((t) => t.id === tileId)
    if (target) {
      setModalState((prev) => ({ ...prev, tiles: [target] }))
    }
    setAddOpen(false)
    queueMicrotask(() => moreOptionsBtnRef.current?.focus())
  }

  const sizes: { id: ModalSize; label: string }[] = [
    { id: "compact", label: fr ? "Compact" : "Compact" },
    { id: "medium", label: fr ? "Moyen" : "Medium" },
    { id: "large", label: fr ? "Grand" : "Large" },
    { id: "fullscreen", label: fr ? "Plein écran" : "Full" },
  ]

  const headerTitle = isMulti
    ? fr
      ? `${liveTiles.length} tableaux de bord`
      : `${liveTiles.length} dashboards`
    : tab.title
  const multiPluginNames = liveTiles.map(
    (x) => x.tab.pluginName || x.tab.pluginId,
  )
  const hasDuplicatePlugin =
    new Set(multiPluginNames).size < multiPluginNames.length
  const headerSubtitle = isMulti
    ? hasDuplicatePlugin
      ? liveTiles
          .map((x) => `${x.tab.title} (${x.tab.pluginName || x.tab.pluginId})`)
          .join(" · ")
      : multiPluginNames.join(" · ")
    : `${tab.pluginName || tab.pluginId} · ${tab.pluginId}`
  const dialogAriaLabel = isMulti
    ? headerTitle
    : `${tab.pluginName || tab.pluginId}: ${tab.title}`

  return (
    <AccessibleDialog
      open
      uiProtected
      backName="dashboard-modal"
      overlayIdRef={overlayIdRef}
      onBeforeEscape={handleBeforeEscape}
      aria-label={dialogAriaLabel}
      onClose={embeds.closeModal}
      slotProps={{
        paper: {
          style: {
            ...modalPaperDimensions(size, mobile),
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          },
        },
      }}
    >
      <div className="ob-dashboard-modal-head" data-ob-ui-protected="true">
        <div className="ob-dashboard-modal-meta">
          {isMulti ? (
            <DashboardIcon width={20} height={20} />
          ) : (
            <AppTileIcon icon={tab.icon} name={tab.title} size={20} />
          )}
          <div className="ob-embed-card-titles">
            <strong title={headerTitle}>{headerTitle}</strong>
            <small title={headerSubtitle}>{headerSubtitle}</small>
          </div>
        </div>
        <div className="ob-dashboard-modal-actions">
          {!mobile && (
            <>
              <button
                ref={addTriggerRef}
                type="button"
                className="ob-chat-embed-pill"
                disabled={!canAddMore}
                aria-expanded={addOpen}
                title={
                  canAddMore
                    ? fr
                      ? "Ajouter un tableau de bord pour comparer"
                      : "Add dashboard to compare"
                    : fr
                      ? `Maximum ${MODAL_MAX_TILES} tableaux de bord`
                      : `Maximum ${MODAL_MAX_TILES} dashboards`
                }
                onClick={() => {
                  setMenuOpen(false)
                  setAddOpen((o) => !o)
                }}
              >
                <AddIcon width={14} height={14} />
                <span>{fr ? "Ajouter" : "Add"}</span>
              </button>
              <div
                className="ob-embed-size-group"
                role="group"
                aria-label={fr ? "Taille de la modale" : "Modal size"}
              >
                {sizes.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={size === s.id}
                    onClick={() => setSize(s.id)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </>
          )}
          <button
            ref={moreOptionsBtnRef}
            type="button"
            className="ob-embed-icon-btn"
            aria-label={fr ? "Plus d’options" : "More options"}
            aria-expanded={menuOpen}
            onClick={() => {
              setAddOpen(false)
              setMenuOpen((o) => !o)
            }}
          >
            <MoreVertIcon width={16} height={16} />
          </button>
          <Button size="small" onClick={embeds.closeModal}>
            {fr ? "Fermer" : "Close"}
          </Button>
        </div>
      </div>
      {addOpen && (
        <div
          className="ob-dashboard-modal-add-strip"
          data-ob-ui-protected="true"
        >
          <div className="ob-dashboard-modal-add-row">
            <input
              ref={addInputRef}
              type="search"
              value={addQuery}
              onChange={(e) => setAddQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === "Escape") {
                  e.stopPropagation()
                  closeAddStrip()
                } else if (e.key === "Enter" && addableTabs.length === 1) {
                  e.preventDefault()
                  addDashboardTile(addableTabs[0]!)
                }
              }}
              placeholder={
                fr
                  ? "Ajouter un tableau de bord à la modale…"
                  : "Add a plugin dashboard to this modal…"
              }
              aria-label={
                fr
                  ? "Filtrer les tableaux à ajouter"
                  : "Filter dashboards to add"
              }
            />
            <button
              type="button"
              className="ob-embed-icon-btn"
              aria-label={
                fr ? "Fermer la recherche" : "Close dashboard search"
              }
              title={fr ? "Fermer la recherche" : "Close dashboard search"}
              onClick={closeAddStrip}
            >
              <CloseIcon width={15} height={15} />
            </button>
          </div>
          <div className="ob-dashboard-modal-add-list">
            {addableTabs.length ? (
              addableTabs.map((candidate) => (
                <button
                  key={candidate.key}
                  type="button"
                  className="ob-chat-embed-pill"
                  onClick={() => addDashboardTile(candidate)}
                >
                  <AppTileIcon
                    icon={candidate.icon}
                    name={candidate.title}
                    size={14}
                  />
                  <span>{candidate.title}</span>
                  <small style={{ color: "var(--ob-muted)" }}>
                    · {candidate.pluginName || candidate.pluginId}
                  </small>
                </button>
              ))
            ) : (
              <small role="status" style={{ color: "var(--ob-muted)" }}>
                {fr
                  ? "Aucun autre tableau disponible."
                  : "No additional dashboards available."}
              </small>
            )}
          </div>
        </div>
      )}
      {menuOpen && (
        <div className="ob-dashboard-modal-menu" data-ob-ui-protected="true">
          {mobile && (
            <Button
              size="small"
              variant="outlined"
              disabled={!canAddMore}
              onClick={() => {
                setMenuOpen(false)
                setAddOpen((o) => !o)
              }}
            >
              + {fr ? "Ajouter un tableau" : "Add dashboard"}
            </Button>
          )}
          <Button
            size="small"
            variant="outlined"
            onClick={() => {
              setRefreshNonce((n) => n + 1)
              setMenuOpen(false)
              moreOptionsBtnRef.current?.focus()
            }}
          >
            {isMulti
              ? fr
                ? "Tout actualiser"
                : "Refresh all"
              : fr
                ? "Actualiser"
                : "Refresh"}
          </Button>
          {!isMulti && (
            <>
              <Button
                size="small"
                variant="outlined"
                onClick={() => {
                  setMenuOpen(false)
                  navigateAndClose(() =>
                    embeds.openFullApp(tab.key, primaryPath),
                  )
                }}
              >
                {fr ? "Ouvrir l’application" : "Open full app"}
              </Button>
              {!mobile && !embeds.onDesk && (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => {
                    setMenuOpen(false)
                    navigateAndClose(() =>
                      embeds.openInSplit(tab.key, primaryPath),
                    )
                  }}
                >
                  {fr ? "Ouvrir en écran partagé" : "Open in split"}
                </Button>
              )}
              <Button
                size="small"
                variant="outlined"
                onClick={() => {
                  setMenuOpen(false)
                  moreOptionsBtnRef.current?.focus()
                  const cleanPath = stripReservedEmbedPathParams(primaryPath)
                  const already = embeds.layout.entries.some(
                    (e) => e.slot === "home" && e.tabKey === tab.key,
                  )
                  if (already) {
                    showEmbedToast(
                      fr
                        ? "Déjà épinglé à l’accueil."
                        : "Already pinned to Home.",
                    )
                    return
                  }
                  void embeds
                    .pin("home", tab.key, { path: cleanPath })
                    .then((ok) => {
                      if (ok) {
                        showEmbedToast(
                          fr ? "Épinglé à l’accueil." : "Pinned to Home.",
                        )
                      }
                    })
                }}
              >
                {fr ? "Épingler à l’accueil" : "Pin to Home"}
              </Button>
              <Button
                size="small"
                variant="outlined"
                onClick={() => {
                  setMenuOpen(false)
                  moreOptionsBtnRef.current?.focus()
                  const cleanPath = stripReservedEmbedPathParams(primaryPath)
                  const already = embeds.layout.entries.some(
                    (e) =>
                      e.slot === "chat" &&
                      e.tabKey === tab.key &&
                      !e.threadId,
                  )
                  if (already) {
                    showEmbedToast(
                      fr ? "Déjà épinglé au chat." : "Already pinned to Chat.",
                    )
                    return
                  }
                  void embeds
                    .pin("chat", tab.key, { path: cleanPath })
                    .then((ok) => {
                      if (ok) {
                        showEmbedToast(
                          fr ? "Épinglé au chat." : "Pinned to Chat.",
                        )
                      }
                    })
                }}
              >
                {fr ? "Épingler au chat" : "Pin to Chat"}
              </Button>
              <Button
                size="small"
                variant="outlined"
                onClick={() => {
                  setMenuOpen(false)
                  moreOptionsBtnRef.current?.focus()
                  const cleanPath = stripReservedEmbedPathParams(primaryPath)
                  const already = embeds.layout.entries.some(
                    (e) => e.slot === "dock" && e.tabKey === tab.key,
                  )
                  if (already) {
                    showEmbedToast(
                      fr
                        ? "Déjà épinglé au panneau."
                        : "Already pinned to Dock.",
                    )
                    return
                  }
                  void embeds
                    .pin("dock", tab.key, { path: cleanPath })
                    .then((ok) => {
                      if (ok) {
                        showEmbedToast(
                          fr ? "Épinglé au panneau." : "Pinned to Dock.",
                        )
                      }
                    })
                }}
              >
                {fr ? "Épingler au panneau" : "Pin to Dock"}
              </Button>
            </>
          )}
        </div>
      )}
      <div
        className="ob-dashboard-modal-body"
        data-multi={isMulti ? "true" : "false"}
        data-ob-ui-protected="true"
      >
        {isMulti ? (
          <div className="ob-dashboard-modal-grid">
            {liveTiles.map(({ tile, tab: tileTab }) => (
              <EmbeddedPluginCard
                key={`${tile.id}:${refreshNonce}`}
                tab={tileTab}
                account={account}
                slot="modal-embed"
                entryId={`modal-grid:${tile.id}`}
                pathOverride={tile.path}
                size="half"
                onEscape={handleEscapeFromFrame}
                onFocusSingle={() => focusSingleTile(tile.id)}
                onOpenSplit={
                  !mobile && !embeds.onDesk
                    ? () =>
                        navigateAndClose(() =>
                          embeds.openInSplit(tileTab.key, tile.path),
                        )
                    : undefined
                }
                onOpenFull={() =>
                  navigateAndClose(() =>
                    embeds.openFullApp(tileTab.key, tile.path),
                  )
                }
                onRemove={() => removeDashboardTile(tile.id)}
                fr={fr}
              />
            ))}
          </div>
        ) : effectiveTab.kind === "app" ? (
          <AppTab
            key={`${effectiveTab.key}:${effectiveTab.path ?? "/"}:${refreshNonce}`}
            tab={effectiveTab}
            identity={account}
            launch={launch}
            surface={{
              kind: "dashboard-modal",
              id: effectiveTab.key,
              onEscape: handleEscapeFromFrame,
            }}
          />
        ) : effectiveTab.kind === "page" ? (
          <PageTab
            key={`${effectiveTab.key}:${refreshNonce}`}
            tab={effectiveTab}
            embedded
            fr={fr}
          />
        ) : isSafeHttpsIframeUrl(effectiveTab.url) ? (
          <iframe
            key={`${effectiveTab.key}:${refreshNonce}`}
            title={effectiveTab.title}
            src={effectiveTab.url}
            sandbox="allow-scripts allow-forms allow-popups"
            allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; midi 'none'"
            referrerPolicy="no-referrer"
            style={{
              width: "100%",
              height: "100%",
              border: "none",
              display: "block",
            }}
          />
        ) : (
          <div className="ob-embed-placeholder" role="alert">
            {fr
              ? "URL externe invalide (HTTPS requis)."
              : "Invalid external URL (HTTPS required)."}
          </div>
        )}
      </div>
    </AccessibleDialog>
  )
}

function EmbedPickerDialog({
  slot,
  threadId,
  tabs,
  onClose,
}: {
  slot: EmbedSlot
  threadId?: string
  tabs: PluginTab[]
  onClose: () => void
}) {
  const embeds = usePluginEmbeds()
  const { fr } = embeds
  const titleId = useId()
  const [query, setQuery] = useState("")
  const [chatScope, setChatScope] = useState<"global" | "thread">(
    threadId ? "thread" : "global",
  )

  const effectiveThread =
    slot === "chat" && chatScope === "thread" ? threadId : undefined

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return tabs
    return tabs.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.pluginName.toLowerCase().includes(q) ||
        t.pluginId.toLowerCase().includes(q),
    )
  }, [tabs, query])

  const tabKeys = useMemo(() => new Set(tabs.map((t) => t.key)), [tabs])
  const inactiveOrOther = useMemo(
    () =>
      embeds.layout.entries.filter(
        (e) =>
          !tabKeys.has(e.tabKey) ||
          (slot === "chat" &&
            e.slot === "chat" &&
            Boolean(e.threadId) &&
            e.threadId !== threadId),
      ),
    [embeds.layout.entries, tabKeys, slot, threadId],
  )

  const slotLabel =
    slot === "home"
      ? fr
        ? "l’accueil"
        : "Home"
      : slot === "chat"
        ? fr
          ? "le chat"
          : "Chat"
        : fr
          ? "le panneau global"
          : "the global dock"

  return (
    <AccessibleDialog
      open
      uiProtected
      backName="embed-picker"
      aria-labelledby={titleId}
      onClose={onClose}
      slotProps={{
        paper: {
          style: {
            width: "min(560px, calc(100vw - 24px))",
            maxWidth: "calc(100vw - 24px)",
            margin: 12,
          },
        },
      }}
    >
      <DialogTitle id={titleId}>
        {fr
          ? `Épingler un tableau de bord dans ${slotLabel}`
          : `Pin a plugin dashboard to ${slotLabel}`}
      </DialogTitle>
      <DialogContent>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={
            fr ? "Filtrer les tableaux de bord…" : "Filter plugin dashboards…"
          }
          aria-label={
            fr ? "Filtrer les tableaux de bord" : "Filter plugin dashboards"
          }
          style={{
            width: "100%",
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid var(--ob-border)",
            background: "var(--ob-elevated)",
            color: "var(--ob-text)",
            boxSizing: "border-box",
          }}
        />
        {slot === "chat" && threadId && (
          <div
            role="group"
            aria-label={fr ? "Portée de l’épinglage" : "Pin scope"}
            style={{ display: "flex", gap: 8, marginTop: 10 }}
          >
            <Button
              size="small"
              variant={chatScope === "thread" ? "contained" : "outlined"}
              aria-pressed={chatScope === "thread"}
              onClick={() => setChatScope("thread")}
            >
              {fr ? "Cette conversation" : "This conversation"}
            </Button>
            <Button
              size="small"
              variant={chatScope === "global" ? "contained" : "outlined"}
              aria-pressed={chatScope === "global"}
              onClick={() => setChatScope("global")}
            >
              {fr ? "Tous les chats" : "All chats"}
            </Button>
          </div>
        )}
        <div className="ob-embed-picker-list">
          {filtered.length ? (
            filtered.map((tab) => {
              const existing = embeds.layout.entries.find(
                (e) =>
                  e.slot === slot &&
                  e.tabKey === tab.key &&
                  (e.threadId ?? "") === (effectiveThread ?? ""),
              )
              return (
                <div key={tab.key} className="ob-embed-picker-row">
                  <AppTileIcon icon={tab.icon} name={tab.title} size={22} />
                  <div className="ob-embed-picker-row-info">
                    <strong>{tab.title}</strong>
                    <small>
                      {tab.pluginName || tab.pluginId} ·{" "}
                      {tab.kind === "app"
                        ? fr
                          ? "application"
                          : "app"
                        : tab.kind === "page"
                          ? fr
                            ? "page"
                            : "page"
                          : fr
                            ? "cadre externe"
                            : "iframe"}
                    </small>
                  </div>
                  <div className="ob-embed-picker-row-actions">
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => {
                        flushSync(onClose)
                        embeds.openModal({ tabKey: tab.key })
                      }}
                    >
                      {fr ? "Modale" : "Modal"}
                    </Button>
                    {existing ? (
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => void embeds.unpin(existing.id)}
                      >
                        {fr ? "Retirer" : "Unpin"}
                      </Button>
                    ) : (
                      <Button
                        size="small"
                        variant="contained"
                        onClick={() =>
                          void embeds
                            .pin(slot, tab.key, {
                              threadId: effectiveThread,
                            })
                            .then((ok) => {
                              if (ok) onClose()
                            })
                        }
                      >
                        <PushPinIcon width={14} height={14} />
                        <span style={{ marginLeft: 4 }}>
                          {fr ? "Épingler" : "Pin"}
                        </span>
                      </Button>
                    )}
                  </div>
                </div>
              )
            })
          ) : (
            <p style={{ color: "var(--ob-muted)", fontSize: "0.86rem" }}>
              {fr
                ? "Aucun tableau de bord disponible."
                : "No installed plugin dashboards match."}
            </p>
          )}
        </div>
        {inactiveOrOther.length > 0 && (
          <details style={{ marginTop: 12 }}>
            <summary
              style={{
                cursor: "pointer",
                fontSize: "0.82rem",
                color: "var(--ob-muted)",
              }}
            >
              {fr
                ? `Extensions inactives ou autres fils (${inactiveOrOther.length})`
                : `Inactive plugins or other threads (${inactiveOrOther.length})`}
            </summary>
            <div className="ob-embed-picker-list" style={{ maxHeight: 160 }}>
              {inactiveOrOther.map((entry) => (
                <div key={entry.id} className="ob-embed-picker-row">
                  <div className="ob-embed-picker-row-info">
                    <strong>{entry.tabKey}</strong>
                    <small>
                      {entry.slot === "home"
                        ? fr
                          ? "accueil"
                          : "home"
                        : entry.slot === "chat"
                          ? fr
                            ? "chat"
                            : "chat"
                          : fr
                            ? "panneau"
                            : "dock"}
                      {entry.threadId ? ` · ${entry.threadId}` : ""}
                    </small>
                  </div>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => void embeds.unpin(entry.id)}
                  >
                    {fr ? "Supprimer" : "Remove"}
                  </Button>
                </div>
              ))}
            </div>
          </details>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{fr ? "Fermer" : "Close"}</Button>
      </DialogActions>
    </AccessibleDialog>
  )
}
