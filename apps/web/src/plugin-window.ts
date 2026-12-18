import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
} from "react"
import { usePaneNav } from "./back-nav"
import { useMobile } from "./hooks"
import {
  type PluginPanelLaunch,
  pluginPathShape,
  validateLaunchParams,
} from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"

export type AppStatus = { label: string; progress?: number; at: number }
export type WindowOpenLaunch = {
  path?: string | null
  params?: Record<string, unknown> | null
}
export type WindowHost = {
  windowId?: 1 | 2
  focus: () => void
  maximize?: () => void
  open: (key: string, launch?: WindowOpenLaunch) => boolean
  openSplit?: (url: string, width: number | null) => boolean
  openCurrent?: (url: string) => boolean
  publish: (command: string, status: AppStatus) => void
}
export const WindowContext = createContext<WindowHost | null>(null)

// A small, tab-local restoration journal. Navigation, grants and frame URLs
// are never restored from an app checkpoint. Null explicitly forgets it.
export function checkpoint(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  scope: string[],
  operation: "save" | "restore",
  value?: unknown,
  windowId: 1 | 2 = 1,
) {
  // Window one keeps the existing single-window journal.
  const key = `ob-window:${JSON.stringify(windowId === 1 ? scope : [...scope, "2"])}`
  if (operation === "restore") {
    const raw = storage.getItem(key)
    return raw ? JSON.parse(raw) : null
  }
  if (value === null) storage.removeItem(key)
  else {
    const raw = JSON.stringify(value)
    if (!raw || raw.length > 16384) throw new Error("Invalid window state")
    storage.setItem(key, raw)
  }
  return true
}

type Message = {
  type?: string
  tab?: unknown
  path?: unknown
  params?: unknown
  thread?: unknown
  value?: unknown
  command?: unknown
  label?: unknown
  progress?: unknown
}
export function usePluginWindow(
  tab: PluginTab,
  identity: string,
  launch: PluginPanelLaunch | null,
  split: boolean,
  post: (message: Record<string, unknown>) => void,
) {
  const host = useContext(WindowContext)
  const { active } = usePaneNav()
  const mobile = useMobile()
  const thread = launch?.threadId || null
  const latest = useRef({
    host,
    tab,
    identity,
    thread,
    action: launch?.actionId,
    active,
    split,
    mobile,
  })
  latest.current = {
    host,
    tab,
    identity,
    thread,
    action: launch?.actionId,
    active,
    split,
    mobile,
  }
  const sendState = useCallback(
    (active: boolean, split: boolean, mobile: boolean) => {
      post({
        source: "open-bot-shell",
        type: "ob-window",
        state: {
          active,
          split,
          visible: !document.hidden && (active || !mobile),
        },
      })
    },
    [post],
  )
  const announce = useCallback(() => {
    const { active, split, mobile } = latest.current
    sendState(active, split, mobile)
  }, [sendState])
  useEffect(() => {
    sendState(active, split, mobile)
    document.addEventListener("visibilitychange", announce)
    return () => document.removeEventListener("visibilitychange", announce)
  }, [announce, sendState, active, split, mobile])
  const handle = useCallback((data: Message) => {
    const { host, tab, identity, thread, action, active } = latest.current
    if (!host || !identity || !tab.installId)
      throw new Error("Window unavailable")
    if (data.type === "pane-save" || data.type === "pane-restore") {
      if (data.thread !== thread) throw new Error("Conversation changed")
      return checkpoint(
        sessionStorage,
        [identity, tab.installId, tab.tabId, action ?? "", thread ?? ""],
        data.type === "pane-save" ? "save" : "restore",
        data.value,
        host.windowId,
      )
    }
    if (data.type === "pane-status") {
      const { command, label, progress } = data
      if (
        typeof command !== "string" ||
        !tab.statusCommands?.includes(command) ||
        typeof label !== "string" ||
        label.length > 100 ||
        (progress !== undefined &&
          (typeof progress !== "number" ||
            !Number.isInteger(progress) ||
            progress < 0 ||
            progress > 100))
      )
        throw new Error("Invalid status")
      host.publish(`${tab.pluginId}:${command}`, {
        label,
        progress,
        at: Date.now(),
      })
      return true
    }
    if (
      document.hidden ||
      (!active && latest.current.mobile) ||
      document.querySelector('[role="dialog"][aria-modal="true"]')
    )
      throw new Error("Window inactive")
    if (data.type === "pane-focus") host.focus()
    else if (!active) throw new Error("Window inactive")
    else if (data.type === "pane-maximize" && host.maximize) host.maximize()
    else if (data.type === "pane-open" && typeof data.tab === "string") {
      let openPath: string | null = null
      if (data.path !== undefined && data.path !== null) {
        if (typeof data.path !== "string") throw new Error("Invalid path")
        openPath = pluginPathShape(data.path)
        if (!openPath) throw new Error("Invalid path")
      }
      let openParams: Record<string, unknown> | null = null
      if (data.params !== undefined && data.params !== null) {
        openParams = validateLaunchParams(data.params)
        if (!openParams) throw new Error("Invalid params")
      }
      const launchOpts =
        openPath || openParams
          ? { path: openPath, params: openParams }
          : undefined
      if (!host.open(`${tab.pluginId}:${data.tab}`, launchOpts)) {
        throw new Error("Window action unavailable")
      }
      return true
    } else throw new Error("Window action unavailable")
    return true
  }, [])
  return { handle, announce }
}
