import Button from "@shpaw415/mui-lite/Button"
import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { AppTileIcon, SplitScreenIcon } from "./icons"
import { readNotices, subscribeNotices } from "./notices"
import { dashboardEntries, PlacementButtons } from "./dashboard-placements"
import { runTarget } from "./plugin-actions"
import type { Command } from "./plugin-commands"
import { type InstalledPluginInfo, usePlugins } from "./plugin-ui"
import type { AppStatus } from "./plugin-window"
import { buildSplitUrl } from "./split"
import "./plugin-workspace.css"

export function dockPair(base: string, app: string, layout = "right-40") {
  const left = layout.startsWith("left-")
  const share = layout.endsWith("-30")
    ? 0.3
    : layout.endsWith("-50")
      ? 0.5
      : 0.4
  return {
    url: left ? buildSplitUrl(app, base) : buildSplitUrl(base, app),
    pane: left ? (1 as const) : (2 as const),
    share,
  }
}

type Snapshot = AppStatus & { installId: string }
type Statuses = ReadonlyMap<string, AppStatus>

// Only the current installation's snapshots are eligible. Neither viewing Home
// nor opening the tray starts a page server or polls a plugin endpoint.
export function useAppStatus(
  commands: Command[],
  plugins: InstalledPluginInfo[],
) {
  const [frames, setFrames] = useState(new Map<string, Snapshot>())
  const notices = useSyncExternalStore(
    subscribeNotices,
    readNotices,
    readNotices,
  )
  const owners = useMemo(() => {
    const installs = new Map(
      plugins.filter((p) => p.enabled).map((p) => [p.pluginId, p.id]),
    )
    const result = new Map<string, string>()
    for (const cmd of commands) {
      const id = installs.get(cmd.target.pluginId)
      if (
        id &&
        (cmd.slots.includes("home.widget") || cmd.slots.includes("status.tray"))
      )
        result.set(cmd.id, id)
    }
    return result
  }, [plugins, commands])
  const publish = useCallback(
    (command: string, status: AppStatus) => {
      const installId = owners.get(command)
      if (!installId) return
      setFrames((prev) => {
        const next = new Map(prev)
        next.delete(command)
        next.set(command, { ...status, installId })
        if (next.size > 128) next.delete(next.keys().next().value as string)
        return next
      })
    },
    [owners],
  )
  const statuses = useMemo(() => {
    const result = new Map<string, AppStatus>()
    for (const [id, item] of frames)
      if (owners.get(id) === item.installId) result.set(id, item)
    for (const item of notices) {
      if (
        !item.command ||
        !item.installId ||
        owners.get(item.command) !== item.installId
      )
        continue
      if ((result.get(item.command)?.at ?? -1) >= item.at) continue
      result.set(item.command, {
        label: (item.body || item.title).slice(0, 100),
        at: item.at,
        progress: item.progress,
      })
    }
    return result
  }, [owners, frames, notices])
  return { statuses, publish }
}

type Surfaces = {
  commands: Command[]
  statuses: Statuses
  go: (url: string) => void
  fr: boolean
}

function AppSummary({
  cmd,
  status,
  fr,
  compact = false,
}: {
  cmd: Command
  status?: AppStatus
  fr: boolean
  compact?: boolean
}) {
  const label = status?.label || cmd.title
  const time =
    status &&
    new Date(status.at).toLocaleString(fr ? "fr-CA" : "en-CA", {
      dateStyle: "short",
      timeStyle: "short",
    })
  return (
    <>
      <AppTileIcon
        icon={cmd.target.icon ?? "extension"}
        name={cmd.target.pluginName}
        size={compact ? 16 : 22}
      />
      <span className="ob-widget-copy" title={time}>
        <strong>{cmd.target.pluginName}</strong>
        <span>
          {label}
          {status?.progress !== undefined ? ` · ${status.progress}%` : ""}
        </span>
        {!compact && status?.progress !== undefined && (
          <progress aria-label={cmd.title} value={status.progress} max={100} />
        )}
        {!compact && time && (
          <small>
            {fr ? "Mise à jour" : "Updated"} · {time}
          </small>
        )}
      </span>
    </>
  )
}

export function HomeWidgets({ commands, statuses, go, fr }: Surfaces) {
  const widgets = commands.filter(
    (c) => !c.target.thread && c.slots.includes("home.widget"),
  )
  const [expanded, setExpanded] = useState(false)
  if (!widgets.length) return null
  return (
    <section aria-label={fr ? "Mes applications" : "My apps"}>
      <div className="ob-home-widgets">
        {(expanded ? widgets : widgets.slice(0, 4)).map((cmd) => (
          <button
            type="button"
            key={cmd.id}
            className="ob-home-widget"
            onClick={() => runTarget(cmd.target, "", go)}
          >
            <AppSummary cmd={cmd} status={statuses.get(cmd.id)} fr={fr} />
            <span className="ob-widget-open">
              {statuses.get(cmd.id)?.label ? cmd.title : fr ? "Ouvrir" : "Open"}{" "}
              →
            </span>
          </button>
        ))}
      </div>
      {widgets.length > 4 && (
        <Button
          size="small"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? fr
              ? "Réduire"
              : "Show fewer"
            : fr
              ? "Tout afficher"
              : "Show all"}
        </Button>
      )}
    </section>
  )
}

export function WorkspaceBar({
  commands,
  statuses,
  go,
  fr,
  thread,
  openDock,
}: Surfaces & { thread: string; openDock: (cmd: Command) => void }) {
  const { dock, layout, refresh, plugins } = usePlugins()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const panels = commands.filter((c) => c.slots.includes("workspace.dock"))
  const tray = commands
    .filter((c) => !c.target.thread && c.slots.includes("status.tray"))
    .sort(
      (a, b) => (statuses.get(b.id)?.at ?? 0) - (statuses.get(a.id)?.at ?? 0),
    )
  const hasNative = dashboardEntries({ plugins, fr }, "workspace.dock").length ||
    dashboardEntries({ plugins, fr }, "status.tray").length
  if (!panels.length && !tray.length && !hasNative) return null
  const pinned = panels.find((c) => c.id === dock?.name)
  const title = fr ? "Espace de travail" : "Workspace"
  async function change(key: "dock" | "layout", alias?: string) {
    const setting = key === "dock" ? dock : layout
    if (busy || !setting) return
    setBusy(true)
    setError("")
    try {
      const body =
        alias === undefined
          ? { action: "undo", undoId: setting.undoId }
          : { action: "set", key, expected: setting.name, alias }
      await api("/api/plugins/overrides", {
        method: "POST",
        body: JSON.stringify(body),
      })
    } catch {
      setError(
        fr
          ? "Impossible d’enregistrer ce choix. Vérifiez les panneaux disponibles."
          : "Couldn’t save that choice. Check the available panels.",
      )
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  function launch(cmd: Command) {
    setOpen(false)
    runTarget(cmd.target, "", go)
  }
  function show(cmd: Command) {
    setOpen(false)
    openDock(cmd)
  }
  const undo = (key: "dock" | "layout") => (
    <Button size="small" disabled={busy} onClick={() => void change(key)}>
      {fr ? "Annuler" : "Undo"}
    </Button>
  )
  return (
    <>
      <div className="ob-workspace-bar">
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            setError("")
            setOpen(true)
          }}
        >
          <SplitScreenIcon width={17} height={17} />
          {title}
        </button>
        {pinned && (!pinned.target.thread || thread) && (
          <button type="button" onClick={() => show(pinned)}>
            {pinned.title}
          </button>
        )}
        {tray.slice(0, 2).map((cmd) => (
          <button
            type="button"
            className="ob-tray-item"
            key={cmd.id}
            onClick={() => launch(cmd)}
          >
            <AppSummary
              compact
              cmd={cmd}
              status={statuses.get(cmd.id)}
              fr={fr}
            />
          </button>
        ))}
      </div>
      <AccessibleDialog
        open={open}
        onClose={() => setOpen(false)}
        aria-label={title}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>
          {error && <p role="alert">{error}</p>}
          <PlacementButtons slot="workspace.dock" plugins={plugins} fr={fr} onClose={() => setOpen(false)} />
          <PlacementButtons slot="status.tray" plugins={plugins} fr={fr} onClose={() => setOpen(false)} />
          {panels.length > 0 && (
            <>
              <strong>{fr ? "Ouvrir à côté" : "Open alongside"}</strong>
              {panels.some((c) => c.target.thread) && !thread && (
                <p>
                  {fr
                    ? "Ouvrez une conversation pour utiliser les panneaux grisés."
                    : "Open a conversation to use the dimmed panels."}
                </p>
              )}
              {panels.map((cmd) => (
                <div className="ob-dock-row" key={cmd.id}>
                  <Button
                    disabled={busy || (cmd.target.thread && !thread)}
                    onClick={() => show(cmd)}
                  >
                    {cmd.title} · {cmd.target.pluginName}
                  </Button>
                  {dock && (
                    <Button
                      variant="outlined"
                      size="small"
                      disabled={busy}
                      aria-label={`${dock.name === cmd.id ? (fr ? "Détacher" : "Unpin") : fr ? "Épingler" : "Pin"} ${cmd.title}`}
                      aria-pressed={dock.name === cmd.id}
                      onClick={() =>
                        void change(
                          "dock",
                          dock.name === cmd.id ? "default" : cmd.id,
                        )
                      }
                    >
                      {dock.name === cmd.id
                        ? fr
                          ? "Détacher"
                          : "Unpin"
                        : fr
                          ? "Épingler"
                          : "Pin"}
                    </Button>
                  )}
                </div>
              ))}
              {dock?.undoId && undo("dock")}
              {layout && (
                <div className="ob-dock-row">
                  <label>
                    {fr ? "Position du panneau" : "Panel position"}{" "}
                    <select
                      disabled={busy}
                      value={layout.name}
                      onChange={(event) =>
                        void change("layout", event.target.value)
                      }
                    >
                      {layout.choices.map((choice) => (
                        <option key={choice} value={choice}>
                          {choice.startsWith("left")
                            ? fr
                              ? "Gauche"
                              : "Left"
                            : fr
                              ? "Droite"
                              : "Right"}{" "}
                          · {choice.split("-")[1]}%
                        </option>
                      ))}
                    </select>
                  </label>
                  {layout.undoId && undo("layout")}
                </div>
              )}
            </>
          )}
          {tray.length > 0 && (
            <div className="ob-home-widgets">
              {tray.map((cmd) => (
                <button
                  className="ob-home-widget"
                  type="button"
                  key={cmd.id}
                  onClick={() => launch(cmd)}
                >
                  <AppSummary cmd={cmd} fr={fr} status={statuses.get(cmd.id)} />
                </button>
              ))}
            </div>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)}>
            {fr ? "Fermer" : "Close"}
          </Button>
        </DialogActions>
      </AccessibleDialog>
    </>
  )
}
