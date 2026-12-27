import {
  APP_PARAMS_MAX_BYTES,
  parseAppParamsObject,
} from "../../../packages/plugin-kit/src/manifest"
import { searchParam, splitUrl } from "./back-nav"
import {
  PARAM_PLUGIN_ACTION,
  PARAM_PLUGIN_PARAMS,
  PARAM_PLUGIN_PATH,
  PARAM_PLUGIN_THREAD,
  PARAM_THREAD,
  WORKSPACE_TABS,
  workspacePath,
} from "./routes"
import { buildSplitUrl, parseSplit, stripSplit } from "./split"
import type {
  ThreadFolderInfo,
  ThreadInfo,
  ThreadProjectInfo,
} from "./thread-info"

/**
 * A plugin page opened beside a conversation.
 *
 * A chat action button (`dashboard.actions`) opens one of the plugin's app
 * pages in the split screen. The pane is the app's own route —
 * `/<pluginId>:<tabId>` — with three params riding its URL: the path it
 * renders (`obpath`, when the action names another page than the tab's),
 * the action that opened it (`obaction`), and the conversation it is for
 * (`obthread`). Because the launch is in the pane's URL, reload, Back and
 * Forward restore the same panel for the same conversation.
 *
 * `obthread` present (even empty) binds the pane to the conversation open
 * in the other pane: switching threads there switches the conversation
 * this page is told about (`followPluginPanels`), without reloading it.
 * An action that did not ask for thread context binds nothing.
 */

export type PluginPanelLaunch = {
  shareId?: string
  /** Path the page renders instead of the tab's own; null for the tab's. */
  path: string | null
  /** Id of the action that opened the pane; null for a plain app tab. */
  actionId: string | null
  /** The conversation the pane follows ("" while none is open); null when
   * the pane is not bound to one. */
  threadId: string | null
  /** Launch arguments carried via `obparams`, when present and valid. */
  params?: Record<string, unknown> | null
}

/** Commit layout only after the requested pane actually landed. */
export function launchPluginPanel(
  url: string,
  width: number | null,
  from: 1 | 2,
  host: {
    currentFullUrl: () => string
    confirmDirty: () => boolean
    goExact: (url: string) => boolean
    setPaneShare: (pane: 1 | 2, width: number) => void
    setFocusPane: (pane: 1 | 2) => void
  },
) {
  const current = host.currentFullUrl()
  const secondary = parseSplit(splitUrl(current).search)
  if (from === 1 && secondary && !host.confirmDirty()) return false
  const pair = from === 1
    ? buildSplitUrl(current, url)
    : buildSplitUrl(url, secondary ?? current)
  if (!parseSplit(splitUrl(pair).search) || !host.goExact(pair)) return false
  const target = from === 1 ? 2 : 1
  const landed = host.currentFullUrl()
  if ((target === 2 ? parseSplit(splitUrl(landed).search) : stripSplit(landed)) !== url)
    return false
  if (width !== null) host.setPaneShare(target, width)
  host.setFocusPane(target)
  return true
}

export const THREAD_ID_SHAPE = /^[A-Za-z0-9_.:#@-]{1,200}$/
const ACTION_ID_SHAPE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const WORKSPACE_PATHS = new Set(WORKSPACE_TABS.map(workspacePath))
const RESERVED_OB_PARAMS = new Set([
  "obplugin",
  "obaction",
  "obthread",
  "obtitle",
  "obpersona",
  "obfolderid",
  "obfolder",
  "obproject",
  "obprojectid",
  "obprojectname",
  "obprojectslug",
  "obprojectinherited",
  "obparams",
  "obembed",
  "obtheme",
  "obshare",
  "obsurface",
  "obslot",
  "obtoken",
])

export const RESERVED_EMBED_PATH_PARAMS = new Set([
  ...RESERVED_OB_PARAMS,
  "lang",
  "obtab",
  "tabcontextid",
])

/**
 * Validate a plugin path and strip any host-reserved query parameters so the
 * resulting path is safe for modal opens and persisted embed pins.
 */
export function stripReservedEmbedPathParams(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined
  const clean = pluginPathShape(raw.trim())
  if (!clean) return undefined
  const q = clean.indexOf("?")
  if (q === -1) return clean
  const basePath = clean.slice(0, q)
  const params = new URLSearchParams(clean.slice(q + 1))
  let changed = false
  for (const key of [...params.keys()]) {
    if (RESERVED_EMBED_PATH_PARAMS.has(key.toLowerCase())) {
      params.delete(key)
      changed = true
    }
  }
  if (!changed) return clean
  const qs = params.toString()
  return qs ? `${basePath}?${qs}` : basePath
}

/** A plugin-server-relative path: root-relative, no traversal, bounded. */
export function pluginPathShape(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 200) {
    return null
  }
  if (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
    /[\u0000-\u001f\u007f#<>]/.test(path) ||
    path.includes("\\") ||
    path.split("?")[0]?.includes("..")
  ) {
    return null
  }
  return path
}

/** Validate a bounded plain JSON object for app launch arguments. */
export function validateLaunchParams(
  raw: unknown,
): Record<string, unknown> | null {
  return parseAppParamsObject(raw)
}

export function parsePluginParams(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw || raw.length > APP_PARAMS_MAX_BYTES * 2) {
    return null
  }
  try {
    return validateLaunchParams(JSON.parse(raw))
  } catch {
    return null
  }
}

/** The launch a pane's URL names, or null when it names none. */
export function parsePluginLaunch(search: string): PluginPanelLaunch | null {
  const params = new URLSearchParams(search)
  const path = params.get(PARAM_PLUGIN_PATH)
  const action = params.get(PARAM_PLUGIN_ACTION)
  const bound = params.has(PARAM_PLUGIN_THREAD)
  const shareId = params.get("obshare")
  const appParams = parsePluginParams(params.get(PARAM_PLUGIN_PARAMS))
  if (!path && !action && !bound && !shareId && !appParams) return null
  const thread = params.get(PARAM_PLUGIN_THREAD) ?? ""
  return {
    ...(shareId && { shareId }),
    path: path ? pluginPathShape(path) : null,
    actionId: action && ACTION_ID_SHAPE.test(action) ? action : null,
    threadId: bound ? (THREAD_ID_SHAPE.test(thread) ? thread : "") : null,
    ...(appParams ? { params: appParams } : {}),
  }
}

/** The pane URL for an app tab opened by an action or with arguments. */
export function pluginPanelUrl(
  tabKey: string,
  launch: {
    path?: string | null
    threadId?: string | null
    actionId?: string | null
    params?: Record<string, unknown> | null
  },
): string {
  const params = new URLSearchParams()
  if (launch.path) params.set(PARAM_PLUGIN_PATH, launch.path)
  if (launch.threadId !== null && launch.threadId !== undefined) {
    params.set(PARAM_PLUGIN_THREAD, launch.threadId)
  }
  if (launch.actionId) params.set(PARAM_PLUGIN_ACTION, launch.actionId)
  if (launch.params) {
    const clean = validateLaunchParams(launch.params)
    if (clean) params.set(PARAM_PLUGIN_PARAMS, JSON.stringify(clean))
  }
  const search = params.toString()
  return `/${tabKey}${search ? `?${search}` : ""}`
}

function isBound(search: string): boolean {
  return new URLSearchParams(search).has(PARAM_PLUGIN_THREAD)
}

function withBoundThread(
  part: { pathname: string; search: string },
  thread: string,
): { pathname: string; search: string } {
  const params = new URLSearchParams(part.search)
  params.set(PARAM_PLUGIN_THREAD, thread)
  params.delete("obshare")
  const search = params.toString()
  return { pathname: part.pathname, search: search ? `?${search}` : "" }
}

// The conversation a pane's URL names, when that pane is a chat view:
// "" for a chat with no thread open, null for anything else.
function openThread(part: { pathname: string; search: string }): string | null {
  if (!WORKSPACE_PATHS.has(part.pathname)) return null
  return searchParam(part.search, PARAM_THREAD)
}

/**
 * Keep every bound plugin pane on the conversation open in the other pane.
 * Called on the full URL (primary + `?split=`) before it is written to
 * history, so a thread switch pushes one pair entry that names both panes
 * as they now stand, and Back returns to the previous pair.
 */
export function followPluginPanels(fullUrl: string): string {
  const primary = splitUrl(fullUrl)
  const secondary = parseSplit(primary.search)
  if (!secondary) return fullUrl
  const inner = splitUrl(secondary)
  let nextInner = inner
  let nextPrimary = primary
  if (isBound(inner.search)) {
    const thread = openThread(primary)
    const bound = searchParam(inner.search, PARAM_PLUGIN_THREAD)
    if (thread !== null && thread !== bound) {
      nextInner = withBoundThread(inner, thread)
    }
  }
  if (isBound(primary.search)) {
    const thread = openThread(inner)
    const bound = searchParam(primary.search, PARAM_PLUGIN_THREAD)
    if (thread !== null && thread !== bound) {
      nextPrimary = withBoundThread(primary, thread)
    }
  }
  if (nextInner === inner && nextPrimary === primary) return fullUrl
  return buildSplitUrl(
    nextPrimary.pathname + nextPrimary.search,
    nextInner.pathname + nextInner.search,
  )
}

/** What a plugin frame is told it was opened for (see control's bridge). */
export type PluginFrameContext = {
  plugin: { id: string }
  action: { id: string | null }
  thread: {
    id: string
    title: string
    persona: string | null
    folder: ThreadFolderInfo | null
    project: ThreadProjectInfo | null
  } | null
  params?: Record<string, unknown>
}

export function pluginFrameContext(
  pluginId: string,
  launch: PluginPanelLaunch | null,
  info?: ThreadInfo,
): PluginFrameContext {
  const threadId = launch?.threadId || ""
  return {
    plugin: { id: pluginId },
    action: { id: launch?.actionId ?? null },
    thread: threadId
      ? {
          id: threadId,
          title: (info?.title ?? "").slice(0, 500),
          persona: info?.persona ?? null,
          folder: info?.folder ?? null,
          project: info?.project ?? null,
        }
      : null,
    ...(launch?.params ? { params: launch.params } : {}),
  }
}

/**
 * The frame URL with the launch on it: the plugin's page server reads the
 * conversation off the document request, and the bridge seeds
 * `openbot.context` from it before the shell says anything.
 */
export function pluginFrameQuery(
  frameUrl: string,
  context: PluginFrameContext,
): string {
  const base = "http://open-bot.invalid"
  const url = new URL(frameUrl, base)
  // Strip any reserved ob* parameters smuggled via the plugin route path
  // before writing authoritative host-owned query parameters. Preserve the
  // server-stamped lowercase `obtab` from POST /api/pages/frame (withFrameQuery).
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase()
    if (RESERVED_OB_PARAMS.has(lower) || (lower === "obtab" && key !== "obtab")) {
      url.searchParams.delete(key)
    }
  }
  url.searchParams.set("obplugin", context.plugin.id)
  if (context.action.id) url.searchParams.set("obaction", context.action.id)
  if (context.thread) {
    url.searchParams.set("obthread", context.thread.id)
    if (context.thread.title)
      url.searchParams.set("obtitle", context.thread.title)
    if (context.thread.persona) {
      url.searchParams.set("obpersona", context.thread.persona)
    }
    if (context.thread.folder) {
      if (context.thread.folder.id) {
        url.searchParams.set("obfolderid", context.thread.folder.id)
      }
      if (context.thread.folder.name) {
        url.searchParams.set("obfolder", context.thread.folder.name)
      }
    }
    if (context.thread.project?.slug) {
      url.searchParams.set("obproject", context.thread.project.slug)
      if (context.thread.project.id) {
        url.searchParams.set("obprojectid", context.thread.project.id)
      }
      if (context.thread.project.name) {
        url.searchParams.set("obprojectname", context.thread.project.name)
      }
      url.searchParams.set(
        "obprojectinherited",
        context.thread.project.inherited ? "1" : "0",
      )
    }
  }
  if (context.params) {
    url.searchParams.set(PARAM_PLUGIN_PARAMS, JSON.stringify(context.params))
  }
  const absolute = url.toString()
  return frameUrl.startsWith("/") ? absolute.slice(base.length) : absolute
}
