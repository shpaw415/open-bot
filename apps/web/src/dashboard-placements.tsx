import { useEffect, useMemo, useState } from "react"
import { flushSync } from "react-dom"
import {
  type DashboardDestination,
  nativeSlotAllowed,
} from "../../../packages/plugin-kit/src/dashboard-actions"
import {
  KEYBINDING_PATTERN,
  type ShellContribution,
} from "../../../packages/plugin-kit/src/shell"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { dashboardActionLabel, requestNativeAction } from "./dashboard-host"
import { overlayDepth } from "./dialog-a11y"
import { AppsIcon, MoreVertIcon } from "./icons"
import { runTarget } from "./plugin-actions"
import type { Command } from "./plugin-commands"
import type { WindowId } from "./plugin-storage"
import type { InstalledPluginInfo } from "./plugin-ui"
import type { SearchEntry } from "./search"
import "./dashboard-placements.css"

// Keep privileged commands out of the legacy command.run path. Notices,
// custom events and the action URL builder cannot carry a trusted activation.
export const slotOwners = {
  "nav.item": "sidebar",
  "page.actions": "header",
  "chat.header.actions": "chat",
  "chat.message.controls": "bubble",
  "chat.composer.actions": "composer",
  "home.widget": "home",
  "status.tray": "workspace",
  "workspace.dock": "workspace",
  "chat.toolbar": "chat",
  "thread.contextMenu": "history",
  "message.actions": "share",
  "selection.actions": "share",
  "floating.action": "floating",
} as const satisfies Record<ShellContribution["slot"], string>

type Slot = keyof typeof slotOwners
type Open = (url: string, width: number | null) => void
type Entry = {
  key: string
  label: string
  title: string
  plugin: InstalledPluginInfo
  id: string
  shortcut?: string
  native: boolean
  activate: (event: Event, windowId?: WindowId) => void
}
type Options = {
  plugins: InstalledPluginInfo[]
  fr: boolean
  commands?: Command[]
  page?: DashboardDestination | null
  open?: Open
  thread?: string
  menuThread?: { id: string; title: string }
}

export function dashboardEntries(
  { plugins, fr, commands, page, open, thread = "", menuThread }: Options,
  slot: Slot | "search" | "shortcut",
): Entry[] {
  const entries: Entry[] = []
  if (
    slot === "page.actions" &&
    (!page || page === "voice" || page === "language")
  )
    return entries
  for (const plugin of plugins) {
    const dashboard = plugin.manifest.dashboard
    if (!plugin.enabled || !dashboard) continue
    const eligible = (id: string) =>
      dashboard.contributions?.some(
        (c) =>
          c.slot === slot &&
          c.command === id &&
          (slot !== "page.actions" || (!!page && c.page === page)),
      )
    const owner = plugin.name || plugin.pluginId
    const ordinary = dashboard.commands ?? []
    for (const [index, command] of (dashboard.nativeCommands ?? []).entries()) {
      const { id, action } = command
      const global = slot === "search" || slot === "shortcut"
      if (
        !plugin.frameRevision ||
        !plugin.manifest.permissions?.dashboardActions?.includes(action) ||
        ordinary.some((c) => c.id === id) ||
        (global
          ? !action.startsWith("open.")
          : !eligible(id) || !nativeSlotAllowed(action, slot))
      )
        continue
      const title = dashboardActionLabel(action, fr)
      const shortcut = plugin.shortcuts?.find(
        (s) => s.kind === "keyboard" && s.index === ordinary.length + index,
      )?.name
      entries.push({
        key: JSON.stringify([plugin.id, id, action]),
        title,
        id,
        label: `${title} · ${owner}`,
        plugin,
        native: true,
        shortcut,
        activate: (event, windowId) =>
          requestNativeAction(
            event,
            plugin,
            id,
            slot,
            windowId,
            undefined,
            undefined,
            menuThread,
          ),
      })
    }
    if (!commands || !open) continue
    for (const command of commands) {
      if (
        command.target.pluginId !== plugin.pluginId ||
        command.installId !== plugin.id ||
        (command.target.thread && (!thread || slot !== "chat.header.actions"))
      )
        continue
      const id = command.id.slice(plugin.pluginId.length + 1)
      if (!eligible(id) || dashboard.nativeCommands?.some((c) => c.id === id))
        continue
      entries.push({
        key: JSON.stringify([plugin.id, id]),
        title: command.title,
        id,
        plugin,
        native: false,
        label: `${command.title} · ${owner}`,
        activate: () => runTarget(command.target, thread, open),
      })
    }
  }
  return entries
}

export type DashboardSearchEntry = SearchEntry & {
  activate?: (event: Event) => void
}

export function useDashboardSearch(
  plugins: InstalledPluginInfo[],
  fr: boolean,
) {
  const entries = useMemo(
    () => dashboardEntries({ plugins, fr }, "search"),
    [plugins, fr],
  )
  useEffect(() => {
    if (!entries.some((entry) => entry.shortcut)) return
    function handle(event: KeyboardEvent) {
      if (
        !event.isTrusted ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        !event.altKey ||
        !event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        overlayDepth() ||
        (event.target instanceof Element &&
          event.target.closest(
            'input,textarea,select,[contenteditable],[role="textbox"],[role="dialog"],[role="menu"],.monaco-editor,.xterm',
          ))
      )
        return
      const char = /^[a-z0-9]$/i.test(event.key)
        ? event.key.toUpperCase()
        : event.code.match(/^(?:Digit|Key)([A-Z0-9])$/)?.[1]
      const key = `Alt+Shift+${char}`
      if (!KEYBINDING_PATTERN.test(key)) return
      const entry = entries.find((item) => item.shortcut === key)
      if (!entry) return
      event.preventDefault()
      requestNativeAction(event, entry.plugin, entry.id, "shortcut")
    }
    window.addEventListener("keydown", handle)
    return () => window.removeEventListener("keydown", handle)
  }, [entries])
  return useMemo(
    (): DashboardSearchEntry[] =>
      entries.map((entry) => ({
        id: `dashboard:${entry.key}`,
        group: "apps",
        title: entry.title,
        hint: [entry.plugin.name, entry.shortcut].filter(Boolean).join(" · "),
        keywords: [entry.plugin.pluginId],
        activate: entry.activate,
      })),
    [entries],
  )
}

function activate(
  entry: Entry,
  event: Event,
  close?: () => void,
  windowId?: WindowId,
) {
  if (close) flushSync(close)
  entry.activate(event, windowId)
}

export function PlacementButtons(
  props: Options & {
    slot: Slot
    onClose?: () => void
    windowId?: WindowId
    ordinaryOnly?: boolean
  },
) {
  const entries = dashboardEntries(props, props.slot).filter(
    (entry) => !props.ordinaryOnly || !entry.native,
  )
  if (!entries.length) return null
  return (
    <div className="ob-placement" data-slot={props.slot}>
      {entries.map((entry) => (
        <button
          key={entry.key}
          type="button"
          data-ob-ui-protected={entry.native || undefined}
          onClick={(event) =>
            activate(entry, event.nativeEvent, props.onClose, props.windowId)
          }
        >
          {entry.label}
        </button>
      ))}
    </div>
  )
}

export function PageCommands(props: Options & { windowId?: WindowId }) {
  const [shown, setShown] = useState(false)
  const entries = dashboardEntries(props, "page.actions")
  if (!entries.length) return null
  const label = props.fr ? "Actions de la page" : "Page actions"
  return (
    <>
      <button
        type="button"
        title={label}
        aria-label={label}
        className="ob-placement-more"
        aria-haspopup="dialog"
        onClick={() => setShown(true)}
      >
        <MoreVertIcon width={18} height={18} />
      </button>
      <AccessibleDialog
        open={shown}
        onClose={() => setShown(false)}
        aria-label={label}
        uiProtected
      >
        <DialogTitle>{label}</DialogTitle>
        <DialogContent>
          <PlacementButtons
            {...props}
            slot="page.actions"
            onClose={() => setShown(false)}
          />
        </DialogContent>
        <DialogActions>
          <button type="button" onClick={() => setShown(false)}>
            {props.fr ? "Fermer" : "Close"}
          </button>
        </DialogActions>
      </AccessibleDialog>
    </>
  )
}

function readPins(key: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "[]")
    return Array.isArray(raw)
      ? raw.filter((id) => typeof id === "string").slice(0, 12)
      : []
  } catch {
    return []
  }
}

export function DashboardPins(
  props: Options & {
    account: string
    rail: boolean
    close: () => void
    windowId?: WindowId
  },
) {
  const storageKey = `ob-navigation-pins:${props.account}`
  const [pins, setPins] = useState(() => readPins(storageKey))
  const [shown, setShown] = useState(false)
  const entries = dashboardEntries(props, "nav.item")
  if (!entries.length) return null
  const title = props.fr ? "Épingler des actions" : "Pin app actions"
  const pinned = pins.flatMap((key) =>
    entries.filter((entry) => entry.key === key),
  )
  const toggle = (key: string) => {
    const next = pinned.map((entry) => entry.key).filter((id) => id !== key)
    if (!pins.includes(key)) next.push(key)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      /* session only */
    }
    setPins(next)
  }
  return (
    <div className="ob-plugin-pins" data-ob-ui-protected="true">
      {pinned.map((entry) => (
        <button
          className="ob-nav-item"
          type="button"
          aria-label={entry.label}
          title={entry.label}
          key={entry.key}
          onClick={(event) =>
            activate(entry, event.nativeEvent, props.close, props.windowId)
          }
        >
          <span className="ob-nav-icon">
            <AppsIcon />
          </span>
          {!props.rail && <span className="ob-nav-label">{entry.label}</span>}
        </button>
      ))}
      <button
        type="button"
        className="ob-nav-item"
        title={title}
        aria-label={title}
        onClick={() => setShown(true)}
        aria-haspopup="dialog"
      >
        <span className="ob-nav-icon">+</span>
        {!props.rail && <span className="ob-nav-label">{title}</span>}
      </button>
      <AccessibleDialog
        open={shown}
        onClose={() => setShown(false)}
        aria-label={title}
        uiProtected
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>
          <div className="ob-placement">
            {entries.map((entry) => (
              <label key={entry.key}>
                <input
                  type="checkbox"
                  checked={pins.includes(entry.key)}
                  disabled={pinned.length >= 12 && !pins.includes(entry.key)}
                  onChange={() => toggle(entry.key)}
                />{" "}
                {entry.label}
              </label>
            ))}
          </div>
        </DialogContent>
        <DialogActions>
          <button type="button" onClick={() => setShown(false)}>
            {props.fr ? "Terminé" : "Done"}
          </button>
        </DialogActions>
      </AccessibleDialog>
    </div>
  )
}
