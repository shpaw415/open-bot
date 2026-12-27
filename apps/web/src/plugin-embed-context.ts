import { createContext, useContext } from "react"
import {
  isBlockedDashboardRoute,
  normalizeDashboardPathname,
} from "../../../packages/nav-dom/src/routes"
import type {
  EmbedSlot,
  ModalSize,
} from "../../../packages/plugin-kit/src/shell"
import { parseSplit, stripSplit } from "./split"

export type EmbedCardWidth = "half" | "full"
export type EmbedCardHeight = "compact" | "medium" | "tall"
export type DockEdge = "bottom" | "right"
export type EmbedBodySlot = "home" | "chat" | "chat-inline" | "dock" | "modal-embed"

export type ModalDashboardSlotSpec = {
  id: string
  plugin: string
  tab: string
  path?: string
  rect: {
    top: number
    left: number
    width: number
    height: number
  }
}

export type DashboardModalTile = {
  id: string
  tabKey: string
  path?: string | null
}

export type EmbedEntry = {
  id: string
  slot: EmbedSlot
  tabKey: string
  path?: string
  threadId?: string
  size?: EmbedCardWidth
  height?: EmbedCardHeight
  collapsed?: boolean
}

export type EmbedLayout = {
  v: 1
  dockEdge: DockEdge
  dockSize: EmbedCardHeight
  entries: EmbedEntry[]
}

export type DashboardModalRequest = {
  tabKey: string
  path?: string | null
  params?: Record<string, unknown> | null
  size?: ModalSize
  /** Optional pluginId when opened via plugin apps.open({ target: "modal" }) for dismissal cooldown tracking. */
  openedByPluginId?: string | null
  /** Optional extra comparison dashboards opened by host user action (never populated by plugin apps.open). */
  extraTabs?: DashboardModalTile[]
}

export type PluginEmbedsContextValue = {
  account: string
  protectedForModal: boolean
  layout: EmbedLayout
  revision: number
  loading: boolean
  desktopPhase: string
  waking: boolean
  wakeDesktop: () => Promise<boolean>
  dockOpen: boolean
  setDockOpen: (open: boolean) => void
  toggleDock: () => void
  modal: DashboardModalRequest | null
  openModal: (request: DashboardModalRequest) => boolean
  closeModal: () => void
  lastDismissedAt: (pluginId: string) => number
  pin: (
    slot: EmbedSlot,
    tabKey: string,
    opts?: {
      path?: string
      threadId?: string
      size?: EmbedCardWidth
      height?: EmbedCardHeight
    },
  ) => Promise<boolean>
  unpin: (entryId: string) => Promise<boolean>
  move: (entryId: string, delta: -1 | 1) => Promise<boolean>
  updateEntry: (
    entryId: string,
    patch: Partial<Pick<EmbedEntry, "size" | "height" | "collapsed">>,
  ) => Promise<boolean>
  setDockEdge: (edge: DockEdge) => Promise<boolean>
  setDockSize: (size: EmbedCardHeight) => Promise<boolean>
  openPicker: (slot: EmbedSlot, threadId?: string) => void
  openFullApp: (tabKey: string, path?: string | null) => boolean
  openInSplit: (
    tabKey: string,
    path?: string | null,
    fromPane?: 1 | 2,
  ) => boolean
  onDesk: boolean
  fr: boolean
}

export const PluginEmbedsContext =
  createContext<PluginEmbedsContextValue | null>(null)

export function usePluginEmbedsOptional(): PluginEmbedsContextValue | null {
  return useContext(PluginEmbedsContext)
}

export function usePluginEmbeds(): PluginEmbedsContextValue {
  const ctx = useContext(PluginEmbedsContext)
  if (!ctx) throw new Error("PluginEmbedsProvider missing")
  return ctx
}

function isProtectedSingleUrl(
  rawUrl: string,
  allowDesk: boolean,
): boolean {
  if (!rawUrl) return false
  let pathname = rawUrl
  let search = ""
  const q = rawUrl.indexOf("?")
  if (q !== -1) {
    pathname = rawUrl.slice(0, q)
    search = rawUrl.slice(q)
  }
  const norm = normalizeDashboardPathname(pathname)
  const lower = norm.toLowerCase()
  if (lower === "/config" || lower.startsWith("/config/")) return true
  if (!allowDesk && (lower === "/desk" || lower.startsWith("/desk/"))) return true
  if (isBlockedDashboardRoute(pathname + search)) return true
  return false
}

/**
 * True when either the primary or active split pane is on a protected route
 * (/setup, /admin, /config/*, /login, /?setup=*, legacy blocked prefixes, or
 * /desk when allowDesk is false), or the account must change its password.
 */
export function isProtectedEmbedRoute(
  fullUrl: string,
  mustChangePassword: boolean,
  options?: { allowDesk?: boolean },
): boolean {
  if (mustChangePassword) return true
  const allowDesk = options?.allowDesk === true
  const primary = stripSplit(fullUrl)
  if (isProtectedSingleUrl(primary, allowDesk)) return true
  const q = fullUrl.indexOf("?")
  if (q !== -1) {
    const secondary = parseSplit(fullUrl.slice(q))
    if (secondary && isProtectedSingleUrl(secondary, allowDesk)) return true
  }
  return false
}
