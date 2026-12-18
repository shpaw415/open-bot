import { splitUrl } from "./back-nav"
import { pluginPanelUrl, THREAD_ID_SHAPE } from "./plugin-panel"
import { CHAT_PATH, PARAM_DRAFT, PARAM_THREAD } from "./routes"
import { isThreadDraftId } from "./thread-draft-sync"
import { buildSplitUrl, clampSplitRatio, MAX_PANE_URL, stripSplit } from "./split"

export const MAX_LAYOUTS = 12
export const MAX_NAME = 48

// Keep references, never arbitrary URLs, frame paths or handoff payloads.
type Pane = { chat: string } | { app: string; action: string | null }
export type SavedLayout = {
  name: string
  primary: Pane
  secondary: Pane
  ratio: number
  focus: 1 | 2
  reversed: boolean
}
export type Catalog = {
  apps: ReadonlySet<string>
  actions: readonly { key: string; tabKey: string; path: string | null; thread: boolean }[]
}

function validPane(value: unknown): value is Pane {
  if (!value || typeof value !== "object") return false
  const count = Object.keys(value).length
  if ("chat" in value) return count === 1 && typeof value.chat === "string" &&
    (value.chat === "" || THREAD_ID_SHAPE.test(value.chat))
  return count === 2 && "app" in value && typeof value.app === "string" &&
    /^[\w.-]{1,100}:[\w.-]{1,100}$/.test(value.app) && "action" in value &&
    (value.action === null || (typeof value.action === "string" && /^[\w.-]{1,100}$/.test(value.action)))
}

function validLayout(value: unknown): value is SavedLayout {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 6) return false
  const row = value as Partial<SavedLayout>
  return typeof row.name === "string" && !!row.name.trim() && row.name === row.name.trim() &&
    row.name.length <= MAX_NAME && !/\p{Cc}/u.test(row.name) &&
    validPane(row.primary) && validPane(row.secondary) &&
    (row.focus === 1 || row.focus === 2) && typeof row.reversed === "boolean" &&
    typeof row.ratio === "number" && clampSplitRatio(row.ratio) === row.ratio
}

function resolve(pane: Pane, other: Pane, catalog: Catalog): string | null {
  if ("chat" in pane) return pane.chat ? `${CHAT_PATH}?${new URLSearchParams({thread: pane.chat})}` : CHAT_PATH
  if (!catalog.apps.has(pane.app)) return null
  if (!pane.action) return `/${pane.app}`
  const key = `${pane.app.split(":")[0]}:${pane.action}`
  const action = catalog.actions.find(a => a.key === key && a.tabKey === pane.app)
  if (!action || (action.thread && !("chat" in other))) return null
  const path = action.path
  if (path && (path.length > 200 || !/^\/[\w./-]*$/.test(path) || path.includes("..") || path.includes("//"))) return null
  return pluginPanelUrl(pane.app, {
    path, actionId: pane.action,
    threadId: action.thread && "chat" in other ? other.chat : null,
  })
}

export function layoutUrl(layout: SavedLayout, catalog: Catalog) {
  if (!validLayout(layout)) return null
  const a = resolve(layout.primary, layout.secondary, catalog)
  const b = resolve(layout.secondary, layout.primary, catalog)
  return a && b ? buildSplitUrl(a, b) : null
}

function capture(url: string): Pane {
  const { pathname, search } = splitUrl(url)
  const params = new URLSearchParams(search)
  return pathname === CHAT_PATH ? { chat: params.get(PARAM_THREAD) ?? "" }
    : { app: pathname.slice(1), action: params.get("obaction") }
}

function stripTransientDraft(url: string): string {
  const { pathname, search } = splitUrl(url)
  if (pathname !== CHAT_PATH || !search) return url
  const params = new URLSearchParams(search)
  const draft = params.get(PARAM_DRAFT)
  if (!draft || !isThreadDraftId(draft)) return url
  params.delete(PARAM_DRAFT)
  const next = params.toString()
  return next ? `${pathname}?${next}` : pathname
}

export function captureLayout(url: string, state: Pick<SavedLayout, "ratio" | "focus" | "reversed">, catalog: Catalog) {
  const params = new URLSearchParams(splitUrl(url).search)
  const secondary = params.get("split")
  if (!secondary || secondary.length > MAX_PANE_URL || params.getAll("split").length !== 1 ||
    url.includes("#") || secondary.includes("#")) return null
  const primary = stripSplit(url)
  if (primary.length > MAX_PANE_URL) return null
  const cleanPrimary = stripTransientDraft(primary)
  const cleanSecondary = stripTransientDraft(secondary)
  const layout = { ...state, primary: capture(cleanPrimary), secondary: capture(cleanSecondary) }
  // Exact round trip rejects extra/duplicate params, nested splits and stale actions.
  const canonical = layoutUrl({ ...layout, name: "_" }, catalog)
  return canonical && canonical === buildSplitUrl(cleanPrimary, cleanSecondary) &&
    !new URLSearchParams(splitUrl(secondary).search).has("split") ? layout : null
}

const storageKey = (account: string) => `ob-saved-layouts:v1:${account}`

export function readLayouts(account: string): SavedLayout[] | null {
  try {
    const raw = localStorage.getItem(storageKey(account))
    if (!raw || raw.length > 32768) return []
    const rows: unknown = JSON.parse(raw)
    if (!Array.isArray(rows)) return []
    const result: SavedLayout[] = []
    for (const row of rows) {
      if (validLayout(row) && !result.some(r => r.name === row.name)) result.push(row)
      if (result.length === MAX_LAYOUTS) break
    }
    return result
  } catch (error) {
    return error instanceof SyntaxError ? [] : null
  }
}

export function writeLayouts(account: string, rows: SavedLayout[]) {
  if (!account || rows.length > MAX_LAYOUTS || !rows.every(validLayout)) return false
  try {
    localStorage.setItem(storageKey(account), JSON.stringify(rows))
    return true
  } catch {
    return false
  }
}
