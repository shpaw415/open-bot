import { useEffect, useState } from "react"
import type { DashboardDestination } from "../../../packages/plugin-kit/src/dashboard-actions"
import { api } from "./api"
import { patchSearch, splitUrl } from "./back-nav"
import { parseJobs } from "./dashboard-data"
import { THREAD_ID_SHAPE } from "./plugin-panel"
import type { WindowId } from "./plugin-storage"
import type { PluginTab } from "./plugin-tabs"
import {
  CHAT_PATH,
  HELP_PATH,
  HOME_PATH,
  PARAM_ALBUM,
  PARAM_FILE,
  PARAM_ITEM,
  PARAM_JOB,
  PARAM_PROJECT,
  PARAM_THREAD,
  type Route,
  type ConfigTab,
  configPath,
  parseRoute,
  workspacePath,
} from "./routes"
import { buildSplitUrl, parseSplit, splitWindowId } from "./split"

export type DashboardNavigate = (
  destination: DashboardDestination,
  target: "beside" | "current",
  windowId?: WindowId,
  selection?: DashboardSelection,
) => Promise<
  "completed" | "accepted" | "dirty_form" | "unavailable" | "stale_context"
>

// Every new view, workspace tab or settings leaf needs an explicit decision.
// These rules classify destinations only. They never grant DOM control.
export const dashboardViews = {
  home: "home",
  apps: "apps",
  help: "help",
  automations: "automations",
  workspace: "tab",
  config: "tab",
  desk: null,
  setup: null,
  admin: null,
  plugin: null,
  "plugin-pending": null,
  "not-found": null,
} as const satisfies Record<Route["view"], DashboardDestination | "tab" | null>

export const dashboardSettings = {
  appearance: null,
  workers: null,
  voice: "voice",
  language: "language",
  providers: null,
  keys: null,
  passwords: null,
  chat: null,
  memory: null,
  nav: null,
  media: null,
  personas: null,
  packs: null,
  "team-projects": null,
  skills: null,
  backup: null,
  plugins: null,
  mcp: null,
  endpoints: null,
  hardware: null,
  processes: null,
  reports: null,
  security: null,
  sandbox: null,
  account: null,
  notifications: null,
} as const satisfies Record<ConfigTab, DashboardDestination | null>

export function dashboardPage(route: Route): DashboardDestination | null {
  if (route.view === "config")
    return route.tab ? dashboardSettings[route.tab] : null
  if (route.view === "workspace")
    return route.tab === "desktop" ? null : route.tab
  return dashboardViews[route.view]
}

const paths = {
  home: HOME_PATH,
  apps: "/apps",
  help: HELP_PATH,
  chat: CHAT_PATH,
  media: workspacePath("media"),
  projects: workspacePath("projects"),
  automations: "/automations",
  language: configPath("language"),
  voice: configPath("voice"),
} satisfies Record<DashboardDestination, string>

type PickerPage = "chat" | "projects" | "media" | "automations"
export type DashboardSelection = Readonly<{
  destination: PickerPage
  id: string
  child?: string
}>
type Option = { id: string; label: string }
type Row = {
  id: string
  name?: string
  title?: string
  parentID?: string
  archived?: boolean
  path?: string
}
const selectable = (id: string) =>
  THREAD_ID_SHAPE.test(id) && id !== "." && id !== ".."
const safeFile = (path: string) =>
  path.length <= 2048 &&
  !path.includes("\\") &&
  !Array.from(path).some((c) => c.charCodeAt(0) < 32) &&
  path.startsWith("/") &&
  path
    .slice(1)
    .split("/")
    .every((part) => !!part && part !== "." && part !== "..")

// The SDK can only ask for a picker. No input from the frame enters a URL.
export function dashboardUrl(
  destination: DashboardDestination,
  tabs: PluginTab[],
  selection?: DashboardSelection,
): string | null {
  if (!Object.hasOwn(paths, destination)) return null
  const path = paths[destination]
  const result = parseRoute(path, tabs)
  if (result.redirect || dashboardPage(result.route) !== destination)
    return null
  if (!selection) return path
  const { id, child } = selection
  if (selection.destination !== destination || !selectable(id)) return null
  switch (destination) {
    case "chat":
      return child ? null : path + patchSearch("", { [PARAM_THREAD]: id })
    case "automations":
      return child || id === "new" || !/^[\w:-]{1,80}$/.test(id)
        ? null
        : path + patchSearch("", { [PARAM_JOB]: id })
    case "projects":
      return child && !safeFile(child)
        ? null
        : path +
            patchSearch("", {
              [PARAM_PROJECT]: id,
              [PARAM_FILE]: child || null,
            })
    case "media":
      return child && !selectable(child)
        ? null
        : path +
            patchSearch("", { [PARAM_ALBUM]: id, [PARAM_ITEM]: child || null })
    default:
      return null
  }
}

export function dashboardPair(
  current: string,
  url: string,
  target: "current" | "beside",
  windowId: 1 | 2,
  reversed: boolean,
) {
  const secondary = parseSplit(splitUrl(current).search)
  const from = splitWindowId(1, reversed) === windowId ? 1 : 2
  if (from === 2 && !secondary) return null
  const pane: 1 | 2 = target === "current" ? from : from === 1 ? 2 : 1
  const pair =
    pane === 1 ? buildSplitUrl(url, secondary) : buildSplitUrl(current, url)
  if (pane === 2 && !parseSplit(splitUrl(pair).search)) return null
  return { pane, url: pair }
}

async function optionsFor(
  destination: PickerPage,
  parent: string,
  signal: AbortSignal,
): Promise<Option[]> {
  const get = <T,>(path: string) => api<T>(path, { signal, cache: "no-store" })
  let rows: Row[]
  switch (destination) {
    case "chat":
      rows = (await get<Row[]>("/api/opencode/session?passive=1")).filter(
        (row) => !row.parentID && !/^(cron-run|worker):/.test(row.title ?? ""),
      )
      break
    case "projects":
      if (parent) {
        const list = await get<{ projects: Row[] }>("/api/projects")
        const root = list.projects.find(
          (row) => row.id === parent && !row.archived,
        )?.path
        if (!root || !safeFile(root)) return []
        const result = await get<{ files: string[] }>(
          `/api/projects/${encodeURIComponent(parent)}/search`,
        )
        return result.files
          .filter((path) => safeFile(path) && path.startsWith(`${root}/`))
          .map((id) => ({ id, label: id.slice(root.length + 1) }))
      }
      rows = (await get<{ projects: Row[] }>("/api/projects")).projects.filter(
        (row) => !row.archived,
      )
      break
    case "automations":
      rows = parseJobs(await get<unknown>("/api/cron")).filter(
        (row) => row.id !== "new" && /^[\w:-]{1,80}$/.test(row.id),
      )
      break
    case "media":
      if (parent) {
        const result = await get<{ album: Row; items: Row[] }>(
          `/api/media/albums/${encodeURIComponent(parent)}/items`,
        )
        rows = result.album.id === parent ? result.items : []
      } else rows = (await get<{ albums: Row[] }>("/api/media/albums")).albums
      break
  }
  return rows
    .filter((row) => typeof row.id === "string" && selectable(row.id))
    .map((row) => ({ id: row.id, label: row.title || row.name || row.id }))
}

// An old list is insufficient authority after an account, membership or file change.
export async function verifyDashboardSelection(selection: DashboardSelection) {
  const { destination, id, child } = selection
  if (!dashboardUrl(destination, [], selection)) return false
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    if (
      !(await optionsFor(destination, "", controller.signal)).some(
        (o) => o.id === id,
      )
    )
      return false
    return (
      !child ||
      (await optionsFor(destination, id, controller.signal)).some(
        (o) => o.id === child,
      )
    )
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

function PickerList({
  page,
  parent = "",
  label,
  onChoose,
  fr,
}: {
  page: PickerPage
  parent?: string
  label: string
  onChoose: (id: string) => void
  fr: boolean
}) {
  const [options, setOptions] = useState<Option[]>()
  const [failed, setFailed] = useState(false)
  const [filter, setFilter] = useState("")
  const [id, setId] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    void optionsFor(page, parent, controller.signal).then(
      (options) => {
        if (!controller.signal.aborted) setOptions(options)
      },
      () => {
        if (!controller.signal.aborted) setFailed(true)
      },
    )
    return () => controller.abort()
  }, [page, parent])
  if (failed)
    return (
      <p role="alert">{fr ? "Liste indisponible." : "List unavailable."}</p>
    )
  if (!options) return <output>{fr ? "Chargement…" : "Loading…"}</output>
  if (!options.length) return <p>{fr ? "Aucun résultat." : "No results."}</p>
  const filtered = options.filter((o) =>
    o.label.toLowerCase().includes(filter.toLowerCase()),
  )
  return (
    <div style={{ display: "grid", gap: 6, marginBlock: 12 }}>
      {options.length > 50 && (
        <input
          type="search"
          aria-label={fr ? "Filtrer" : "Filter"}
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value)
            setId("")
            onChoose("")
          }}
        />
      )}
      <label>
        {label}
        <select
          value={id}
          style={{ width: "100%" }}
          onChange={(event) => {
            setId(event.target.value)
            onChoose(event.target.value)
          }}
        >
          <option value="">{fr ? "Choisir…" : "Choose…"}</option>
          {filtered.slice(0, 200).map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {filtered.length > 200 && (
        <small>{fr ? "Affinez la recherche." : "Narrow the search."}</small>
      )}
    </div>
  )
}

export function DashboardPicker({
  destination,
  fr,
  onChange,
}: {
  destination: DashboardDestination
  fr: boolean
  onChange: (choice?: DashboardSelection) => void
}) {
  const [parent, setParent] = useState("")
  const [files, showFiles] = useState(false)
  if (
    destination !== "chat" &&
    destination !== "projects" &&
    destination !== "media" &&
    destination !== "automations"
  )
    return null
  const label = {
    chat: "Conversation",
    projects: fr ? "Projet" : "Project",
    media: "Album",
    automations: fr ? "Automatisation" : "Automation",
  }[destination]
  return (
    <>
      <PickerList
        key={destination}
        page={destination}
        label={label}
        fr={fr}
        onChoose={(id) => {
          setParent(id)
          showFiles(false)
          onChange(id ? { destination, id } : undefined)
        }}
      />
      {parent && destination === "projects" && !files && (
        <button
          type="button"
          onClick={(event) => {
            if (event.nativeEvent.isTrusted) showFiles(true)
          }}
        >
          {fr
            ? "Choisir un fichier (peut réveiller le bureau)"
            : "Choose a file (may wake the desktop)"}
        </button>
      )}
      {parent &&
        ((destination === "projects" && files) || destination === "media") && (
          <PickerList
            key={`${destination}:${parent}`}
            page={destination}
            parent={parent}
            fr={fr}
            label={
              destination === "projects"
                ? fr
                  ? "Fichier (facultatif)"
                  : "File (optional)"
                : fr
                  ? "Média (facultatif)"
                  : "Media item (optional)"
            }
            onChoose={(child) =>
              onChange({ destination, id: parent, child: child || undefined })
            }
          />
        )}
    </>
  )
}
