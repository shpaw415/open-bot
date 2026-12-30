import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import {
  type ComponentProps,
  createContext,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { AccessibleDialog } from "./AccessibleDialog"
import { api } from "./api"
import { isTopOverlay } from "./dialog-a11y"
import { useEventStream } from "./hooks"
import {
  isProtectedEmbedRoute,
  usePluginEmbedsOptional,
} from "./plugin-embed-context"
import { autoPopupAllowed, PluginFloating } from "./PluginFloating"
import { PluginInbox } from "./plugin-inbox"
import {
  ModalSlotWorkspace,
  parseModalDashboardSlots,
  type ParsedModalDashboardSlot,
} from "./plugin-modal-slots"
import {
  AppTab,
  type AppTabSurface,
  isSafeHttpsIframeUrl,
  PageTab,
  type PluginTab,
  pluginTabs,
} from "./plugin-tabs"
import {
  type InstalledPluginInfo as Plugin,
  usePluginsOptional,
} from "./plugin-ui"

const Account = createContext("")
const endpoint = "/api/plugins/interactions"
type Pending = {
  pluginId: string
  id: string
  requestId: string
  data?: unknown
  expiresAt: number
  deferred?: boolean
}
type Props = ComponentProps<typeof PluginFloating>
type Snapshot = { requests: Pending[]; widgets: Props["widgets"] }
type Waiter = {
  pluginId: string
  resolve: (result: unknown) => void
  reject: (e: unknown) => void
}
function post<T>(body: unknown) {
  return api<T>(endpoint, {
    method: "POST",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
}

export function SurfaceFrame({
  plugin,
  path,
  title,
  surface,
  passive = false,
  tabId,
  frameRevision,
}: {
  plugin: Plugin
  path: string
  title: string
  surface: AppTabSurface
  passive?: boolean
  tabId?: string
  frameRevision?: string
}) {
  return (
    <AppTab
      identity={useContext(Account)}
      passive={passive}
      surface={surface}
      tab={{
        key: `${plugin.id}:${surface.kind}:${surface.id}`,
        tabId: tabId ?? surface.id,
        kind: "app",
        pluginId: plugin.pluginId,
        installId: plugin.id,
        frameRevision,
        pluginName: plugin.name,
        path,
        title,
        hasDatabase: !!plugin.manifest.dashboard?.database,
      }}
    />
  )
}

function run(pluginId: string, command: string) {
  window.dispatchEvent(
    new CustomEvent("ob-plugin-command", { detail: { pluginId, command } }),
  )
}

function PathModalContent({
  account,
  plugin,
  title,
  path,
  modalId,
  modalWidth,
  modalHeight,
  data,
  settle,
  allowDismiss,
  onEscape,
  overlayIdRef,
  liveTabs,
  pluginsLoading,
  layoutSignal,
  fr,
}: {
  account: string
  plugin: Plugin
  title: string
  path: string
  modalId: string
  modalWidth: number
  modalHeight: number
  data: unknown
  settle: (status: "submitted" | "dismissed", data?: unknown) => Promise<void>
  allowDismiss: boolean
  onEscape: () => void
  overlayIdRef: MutableRefObject<symbol | null>
  liveTabs: PluginTab[]
  pluginsLoading: boolean
  layoutSignal?: unknown
  fr: boolean
}) {
  const embeds = usePluginEmbedsOptional()
  const [rawSlots, setRawSlots] = useState<unknown[]>([])
  const [stageHeight, setStageHeight] = useState(modalHeight)
  const [approvedKeys, setApprovedKeys] = useState<Set<string>>(() => new Set())
  const [previouslyApprovedIds, setPreviouslyApprovedIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [standaloneProtected, setStandaloneProtected] = useState(() =>
    typeof window !== "undefined"
      ? isProtectedEmbedRoute(
          window.location.pathname + window.location.search,
          false,
          { allowDesk: true },
        )
      : false,
  )
  useEffect(() => {
    if (embeds) return
    const check = () =>
      setStandaloneProtected(
        isProtectedEmbedRoute(
          window.location.pathname + window.location.search,
          false,
          { allowDesk: true },
        ),
      )
    window.addEventListener("popstate", check)
    return () => window.removeEventListener("popstate", check)
  }, [embeds])
  const protectedRoute = embeds ? embeds.protectedForModal : standaloneProtected

  useEffect(() => {
    if (protectedRoute) setRawSlots([])
  }, [protectedRoute])

  const handleDashboardSlots = useCallback(
    (payload: { contentHeight: number; slots: unknown[] }) => {
      const nextSlots = Array.isArray(payload.slots)
        ? payload.slots.slice(0, 24)
        : []
      setRawSlots(nextSlots)
      if (nextSlots.length === 0) {
        setStageHeight(modalHeight)
      } else if (Number.isFinite(payload.contentHeight)) {
        setStageHeight(
          Math.max(
            modalHeight,
            Math.min(6000, Math.round(payload.contentHeight)),
          ),
        )
      }
    },
    [modalHeight],
  )
  const fallbackWidth = Math.max(240, modalWidth)
  const hasValidSlots = useMemo(
    () =>
      !protectedRoute &&
      parseModalDashboardSlots(rawSlots, {
        stageWidth: fallbackWidth,
        stageHeight,
      }).all.length > 0,
    [protectedRoute, rawSlots, fallbackWidth, stageHeight],
  )

  const requireConsent = useCallback(
    (slot: ParsedModalDashboardSlot) => slot.plugin !== plugin.pluginId,
    [plugin.pluginId],
  )
  const approveOne = useCallback((approvalKey: string, slotId: string) => {
    setApprovedKeys((prev) => {
      if (prev.has(approvalKey)) return prev
      const next = new Set(prev)
      next.add(approvalKey)
      return next
    })
    setPreviouslyApprovedIds((prev) => {
      if (prev.has(slotId)) return prev
      const next = new Set(prev)
      next.add(slotId)
      return next
    })
  }, [])
  const approveMany = useCallback(
    (frozenItems: readonly { key: string; slotId: string }[]) => {
      if (!frozenItems.length) return
      setApprovedKeys((prev) => {
        const next = new Set(prev)
        for (const entry of frozenItems) next.add(entry.key)
        return next
      })
      setPreviouslyApprovedIds((prev) => {
        const next = new Set(prev)
        for (const entry of frozenItems) next.add(entry.slotId)
        return next
      })
    },
    [],
  )

  return (
    <div
      style={{
        width: "100%",
        maxWidth: "100%",
        flex: "1 1 auto",
        height: hasValidSlots
          ? `min(${Math.max(modalHeight, 520)}px, 80dvh)`
          : `min(${modalHeight}px, 70dvh)`,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
      }}
    >
      <ModalSlotWorkspace
        rawSlots={rawSlots}
        stageHeight={stageHeight}
        fallbackStageWidth={fallbackWidth}
        emptyStageHeight="100%"
        account={account}
        tabs={liveTabs}
        pluginsLoading={pluginsLoading}
        protectedRoute={protectedRoute}
        requireConsent={requireConsent}
        approvedKeys={approvedKeys}
        previouslyApprovedIds={previouslyApprovedIds}
        onApprove={approveOne}
        onApproveAll={approveMany}
        overlayIdRef={overlayIdRef}
        onExpandDashboard={
          allowDismiss && embeds?.openModal
            ? (tabKey, p) => embeds.openModal({ tabKey, path: p })
            : undefined
        }
        onEscape={onEscape}
        desktopPhase={embeds?.desktopPhase ?? "stopped"}
        waking={embeds?.waking ?? false}
        onWake={embeds ? () => embeds.wakeDesktop() : undefined}
        layoutSignal={layoutSignal}
        fr={fr}
      >
        <SurfaceFrame
          plugin={plugin}
          title={title}
          path={path}
          surface={{
            kind: "modal",
            id: modalId,
            data,
            settle,
            onEscape,
            onDashboardSlots: handleDashboardSlots,
          }}
        />
      </ModalSlotWorkspace>
    </div>
  )
}

export function PluginSurfaces({
  account,
  plugins,
  page,
  thread,
  children,
  fr,
}: Pick<Props, "account" | "plugins" | "page" | "thread"> & {
  children: ReactNode
  fr: boolean
}) {
  const { tr } = useDashboardText()
  const [snapshot, setSnapshot] = useState<Snapshot>({
    requests: [],
    widgets: [],
  })
  const [awake, setAwake] = useState(false)
  const [selected, select] = useState("")
  const [error, setError] = useState("")
  const overlayIdRef = useRef<symbol | null>(null)
  const pluginsStore = usePluginsOptional()
  const { subscribe, reconnects } = useEventStream(true)
  const waiting = useRef(new Map<string, Waiter>())
  const refresh = useRef(() => {})
  const enabled = plugins.some(
    (p) =>
      p.enabled &&
      (p.manifest.dashboard?.modals?.length ||
        p.manifest.dashboard?.floating?.length ||
        p.manifest.dashboard?.contributions?.some(
          (c) => c.slot === "floating.action",
        )),
  )
  const custom = plugins.some(
    (p) => p.enabled && p.manifest.dashboard?.floating?.some((f) => f.path),
  )
  useEffect(() => {
    const pending = waiting.current
    let disposed = false
    async function open(e: Event) {
      const { pluginId, id, data, timeout, deferred, resolve, reject } = (
        e as CustomEvent
      ).detail
      try {
        const { requestId } = await post<{ requestId: string }>({
          op: "open",
          pluginId,
          id,
          data,
          timeout,
          deferred,
        })
        if (disposed) return
        if (resolve) pending.set(requestId, { pluginId, resolve, reject })
        if (!resolve && !deferred) select((current) => current || requestId)
        refresh.current()
      } catch (err) {
        if (reject) reject(err)
        else
          window.dispatchEvent(
            new CustomEvent("ob-plugin-command-toast", {
              detail: `${pluginId}: ${String(err)}`,
            }),
          )
      }
    }
    window.addEventListener("ob-plugin-open-modal", open)
    return () => {
      disposed = true
      window.removeEventListener("ob-plugin-open-modal", open)
      for (const w of pending.values()) w.reject(new Error(tr("Dashboard closed")))
      pending.clear()
    }
  }, [])
  useEffect(() => {
    if (!enabled) {
      setSnapshot({ requests: [], widgets: [] })
      return
    }
    let stopped = false,
      version = 0
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      const ticket = ++version
      try {
        const next = await api<Snapshot>(endpoint, {
          signal: AbortSignal.timeout(10000),
        })
        if (stopped || ticket !== version) return
        setSnapshot(next)
        clearTimeout(timer)
        timer = setTimeout(
          load,
          Math.max(
            100,
            Math.min(
              60000,
              ...next.requests.map((r) => r.expiresAt - Date.now() + 10),
            ),
          ),
        )
        for (const [requestId, w] of waiting.current) {
          if (next.requests.some((r) => r.requestId === requestId)) continue
          waiting.current.delete(requestId)
          post({ op: "result", pluginId: w.pluginId, requestId }).then(
            w.resolve,
            w.reject,
          )
        }
      } catch {
        if (!stopped && ticket === version) {
          clearTimeout(timer)
          timer = setTimeout(load, 5000)
        }
      }
    }
    refresh.current = load
    const unsubscribe = subscribe((e) => {
      if (e.type === "plugin.interactions" || e.type === "plugins.changed")
        void load()
    })
    window.addEventListener("focus", load)
    void load()
    return () => {
      stopped = true
      clearTimeout(timer)
      unsubscribe()
      window.removeEventListener("focus", load)
    }
  }, [subscribe, enabled])
  useEffect(() => {
    if (enabled && reconnects) refresh.current()
  }, [enabled, reconnects])
  useEffect(() => {
    if (!custom) return
    const abort = new AbortController()
    const check = () => {
      if (!document.hidden)
        void api<{ phase: string }>("/api/desktop", { signal: abort.signal })
          .then((s) => setAwake(s.phase === "running"))
          .catch(() => {})
    }
    check()
    const interval = setInterval(check, 15000)
    document.addEventListener("visibilitychange", check)
    return () => {
      abort.abort()
      clearInterval(interval)
      document.removeEventListener("visibilitychange", check)
    }
  }, [custom])
  const queue = snapshot.requests.flatMap((r) => {
    const plugin = plugins.find((p) => p.enabled && p.pluginId === r.pluginId)
    const modal = plugin?.manifest.dashboard?.modals?.find((m) => m.id === r.id)
    return plugin && modal && r.expiresAt > Date.now()
      ? [{ ...r, modal, plugin }]
      : []
  })
  const current = queue.find((r) => r.requestId === selected)
  useEffect(() => {
    if (current) return
    function advance() {
      if (document.hidden || document.querySelector('[aria-modal="true"]'))
        return
      const next = queue.find(
        (r) => !r.deferred && autoPopupAllowed(account, r.pluginId),
      )
      if (next) select(next.requestId)
    }
    advance()
    if (!queue.length) return
    const interval = setInterval(advance, 1000)
    return () => clearInterval(interval)
  }, [account, current, queue])
  const inbox = queue.map((r) => ({
    id: r.requestId,
    plugin: r.plugin.name,
    fr,
    label: r.modal.title,
    open: () => select(r.requestId),
  }))
  async function settle(status: "submitted" | "dismissed", data?: unknown) {
    if (!current) return
    const { requestId } = current
    try {
      await post({ op: "settle", requestId, status, data })
      waiting.current.get(requestId)?.resolve({ status, data })
      waiting.current.delete(requestId)
      setSnapshot((s) => ({
        ...s,
        requests: s.requests.filter((r) => r.requestId !== requestId),
      }))
      select((id) => (id === requestId ? "" : id))
      setError("")
    } catch (err) {
      setError(requestId)
      throw err
    } finally {
      refresh.current()
    }
  }
  const dismiss = () => void settle("dismissed").catch(() => {})
  const liveTabs = useMemo(() => {
    if (!account) return []
    if (pluginsStore) {
      if (
        pluginsStore.status !== "ready" ||
        pluginsStore.error ||
        pluginsStore.identityKey !== account
      ) {
        return []
      }
      return pluginTabs(pluginsStore.plugins)
    }
    return pluginTabs(plugins)
  }, [pluginsStore, plugins, account])
  const pluginsLoading = Boolean(
    pluginsStore && pluginsStore.status === "loading",
  )
  const currentTab: PluginTab | undefined =
    current && "tab" in current.modal && typeof current.modal.tab === "string"
      ? liveTabs.find(
          (t) => t.key === `${current.plugin.pluginId}:${current.modal.tab}`,
        )
      : undefined
  const isTabBacked = Boolean(
    current && "tab" in current.modal && typeof current.modal.tab === "string",
  )
  const allowDismiss =
    !current ||
    current.modal.dismissible !== false ||
    (isTabBacked && currentTab?.kind !== "app")
  const handleModalEscape = () => {
    if (!allowDismiss) return
    if (typeof document !== "undefined" && document.hidden) return
    if (!overlayIdRef.current || !isTopOverlay(overlayIdRef.current)) return
    dismiss()
  }
  return (
    <Account.Provider value={account}>
      <PluginInbox.Provider value={inbox}>{children}</PluginInbox.Provider>
      {enabled && (
        <PluginFloating
          fr={fr}
          {...{ account, plugins, page, thread, awake, run }}
          widgets={snapshot.widgets}
        />
      )}
      {current && (
        <AccessibleDialog
          key={current.requestId}
          open
          uiProtected
          overlayIdRef={overlayIdRef}
          slotProps={{
            paper: {
              style: {
                width: `min(${current.modal.width ?? 560}px, calc(100vw - 24px))`,
                maxWidth: "calc(100vw - 24px)",
                maxHeight: "calc(100dvh - 24px)",
                margin: 12,
                overflow: "hidden",
              },
            },
          }}
          aria-label={`${current.plugin.name}: ${current.modal.title}`}
          onClose={allowDismiss ? dismiss : undefined}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexShrink: 0,
              padding: "8px 12px 8px 18px",
              gap: 12,
              borderBottom: "1px solid var(--ob-border)",
            }}
          >
            <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
              <small
                style={{
                  display: "block",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
                title={current.plugin.name}
              >
                {current.pluginId}
              </small>
              <div
                style={{
                  display: "-webkit-box",
                  WebkitBoxOrient: "vertical",
                  WebkitLineClamp: 2,
                  overflow: "hidden",
                }}
                title={current.modal.title}
              >
                <strong>{current.modal.title}</strong>
              </div>
            </div>
            <Button onClick={dismiss}>{fr ? "Fermer" : "Close"}</Button>
          </div>
          {error === current.requestId && (
            <div role="alert">
              {fr
                ? "Réponse non confirmée. Réessayez."
                : "Response not confirmed. Try again."}
            </div>
          )}
          {isTabBacked ? (
            <div
              style={{
                width: "100%",
                maxWidth: "100%",
                height: `min(${current.modal.height ?? 420}px, 70dvh)`,
                display: "flex",
                minHeight: 0,
              }}
            >
              {!currentTab ? (
                <div role="alert" style={{ padding: 16 }}>
                  {fr
                    ? "Tableau de bord introuvable ou désactivé."
                    : "Dashboard tab unavailable or disabled."}
                </div>
              ) : currentTab.kind === "page" ? (
                <PageTab tab={currentTab} embedded fr={fr} />
              ) : currentTab.kind === "iframe" ? (
                isSafeHttpsIframeUrl(currentTab.url) ? (
                  <iframe
                    title={current.modal.title}
                    src={currentTab.url}
                    sandbox="allow-scripts allow-forms allow-popups"
                    allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; midi 'none'"
                    referrerPolicy="no-referrer"
                    style={{ width: "100%", height: "100%", border: "none" }}
                  />
                ) : (
                  <div role="alert" style={{ padding: 16 }}>
                    {fr
                      ? "URL externe invalide (HTTPS requis)."
                      : "Invalid external URL (HTTPS required)."}
                  </div>
                )
              ) : (
                <SurfaceFrame
                  plugin={current.plugin}
                  title={current.modal.title}
                  path={currentTab.path ?? "/"}
                  tabId={currentTab.tabId}
                  frameRevision={currentTab.frameRevision}
                  surface={{
                    kind: "declared-modal",
                    id: current.id,
                    data: current.data,
                    settle,
                  }}
                />
              )}
            </div>
          ) : (
            <PathModalContent
              key={`${account}:${current.requestId}`}
              account={account}
              plugin={current.plugin}
              title={current.modal.title}
              path={
                "path" in current.modal && current.modal.path
                  ? current.modal.path
                  : "/"
              }
              modalId={current.id}
              modalWidth={current.modal.width ?? 560}
              modalHeight={current.modal.height ?? 420}
              data={current.data}
              settle={settle}
              allowDismiss={allowDismiss}
              onEscape={handleModalEscape}
              overlayIdRef={overlayIdRef}
              liveTabs={liveTabs}
              pluginsLoading={pluginsLoading}
              layoutSignal={error === current.requestId}
              fr={fr}
            />
          )}
        </AccessibleDialog>
      )}
    </Account.Provider>
  )
}
