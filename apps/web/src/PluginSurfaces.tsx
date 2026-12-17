import Button from "@shpaw415/mui-lite/Button"
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import { AccessibleDialog } from "./AccessibleDialog"
import { api } from "./api"
import { useEventStream } from "./hooks"
import { autoPopupAllowed, PluginFloating } from "./PluginFloating"
import { PluginInbox } from "./plugin-inbox"
import { AppTab, type AppTabSurface } from "./plugin-tabs"
import type { InstalledPluginInfo as Plugin } from "./plugin-ui"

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
}: {
  plugin: Plugin
  path: string
  title: string
  surface: AppTabSurface
  passive?: boolean
}) {
  return (
    <AppTab
      identity={useContext(Account)}
      passive={passive}
      surface={surface}
      tab={{
        key: `${plugin.id}:${surface.kind}:${surface.id}`,
        tabId: surface.id,
        kind: "app",
        pluginId: plugin.pluginId,
        installId: plugin.id,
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
  const [snapshot, setSnapshot] = useState<Snapshot>({
    requests: [],
    widgets: [],
  })
  const [awake, setAwake] = useState(false)
  const [selected, select] = useState("")
  const [error, setError] = useState("")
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
      for (const w of pending.values()) w.reject(new Error("Dashboard closed"))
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
          slotProps={{
            paper: {
              style: {
                width: `min(${current.modal.width ?? 560}px, calc(100vw - 24px))`,
                maxWidth: "calc(100vw - 24px)",
                margin: 12,
              },
            },
          }}
          aria-label={`${current.plugin.name}: ${current.modal.title}`}
          onClose={current.modal.dismissible === false ? undefined : dismiss}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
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
          <div
            style={{
              width: "100%",
              maxWidth: "100%",
              height: `min(${current.modal.height ?? 420}px, 70dvh)`,
              display: "flex",
              minHeight: 0,
            }}
          >
            <SurfaceFrame
              plugin={current.plugin}
              title={current.modal.title}
              path={current.modal.path}
              surface={{
                kind: "modal",
                id: current.id,
                data: current.data,
                settle,
              }}
            />
          </div>
        </AccessibleDialog>
      )}
    </Account.Provider>
  )
}
