import { useEffect, useId, useRef, useState } from "react"
import { parseFavorites, toggleFavorite } from "./apps-grid"
import { useBackLayer } from "./back-nav"
import { AppTileIcon, ChevronDownIcon, StarBorderIcon, StarIcon } from "./icons"
import { pluginPanelUrl } from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"

/**
 * The action buttons plugins add to the chat (`dashboard.actions`): each
 * opens one of the plugin's app pages in the split screen, beside the
 * conversation. An action that asked for thread context needs a conversation
 * to be open — without one its button waits, disabled — and the pane then
 * follows the conversation (plugin-panel.ts).
 */

export type PluginAction = {
  key: string
  pluginId: string
  pluginName: string
  label: string
  icon?: string
  /** The app tab the pane renders. */
  tabKey: string
  /** Another page of that tab to render; null for the tab's own. */
  path: string | null
  /** The action is told about the open conversation. */
  thread: boolean
  /** The share of the window the pane asks for; null for the default. */
  width: number | null
}

export function pluginActionsOf(
  plugins: InstalledPluginInfo[],
  tabs: PluginTab[],
): PluginAction[] {
  const out: PluginAction[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    for (const action of plugin.manifest.dashboard?.actions ?? []) {
      // Only an action whose tab is a page the pane can render.
      if (
        !tabs.some(
          (tab) =>
            tab.key === `${plugin.pluginId}:${action.tab}` &&
            tab.kind === "app",
        )
      ) {
        continue
      }
      const width =
        typeof action.width === "number" &&
        Number.isFinite(action.width) &&
        action.width >= 0.25 &&
        action.width <= 0.75
          ? action.width
          : null
      out.push({
        key: `${plugin.pluginId}:${action.id}`,
        pluginId: plugin.pluginId,
        pluginName: plugin.name || plugin.pluginId,
        label: action.label,
        icon: action.icon,
        tabKey: `${plugin.pluginId}:${action.tab}`,
        path: action.path || null,
        thread: Boolean(action.context?.includes("thread")),
        width,
      })
    }
  }
  return out
}

/** The URL of the pane an action opens for the conversation `threadId`. */
export function pluginActionUrl(
  action: PluginAction,
  threadId: string,
): string {
  return pluginPanelUrl(action.tabKey, {
    path: action.path,
    actionId: action.key.split(":").slice(1).join(":"),
    threadId: action.thread ? threadId : null,
  })
}

const LIMIT = 4

export function PluginActionRow({
  userId,
  actions,
  threadId,
  onOpen,
}: {
  userId: string
  actions: PluginAction[]
  /** The conversation open in this chat ("" for the blank composer). */
  threadId: string
  onOpen: (url: string, width: number | null) => void
}) {
  const storageKey = `ob-plugin-action-favorites:${userId}`
  const [saved, setSaved] = useState<string[]>(() => {
    try {
      return parseFavorites(localStorage.getItem(storageKey))
    } catch {
      return []
    }
  })
  const byKey = new Map(actions.map((a) => [a.key, a]))
  const favorites = saved.filter((key) => byKey.has(key)).slice(0, LIMIT)
  const ordered = [
    ...favorites.map((key) => byKey.get(key) as PluginAction),
    ...actions.filter((a) => !favorites.includes(a.key)),
  ]
  const visible = ordered.slice(0, LIMIT)
  const more = actions.length > LIMIT
  // Keep stars stationary while the user edits the row.
  const [menuKeys, setMenuKeys] = useState<string[] | null>(null)
  const open = more && menuKeys !== null
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const id = useId()
  function close() {
    setMenuKeys(null)
    trigger.current?.focus()
  }
  useBackLayer(open, close, { name: "menu" })
  useEffect(() => {
    if (!more) setMenuKeys(null)
    if (!open) return
    panel.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus()
    function dismiss(event: Event) {
      const target = event.target as Node
      if (
        !panel.current?.contains(target) &&
        !trigger.current?.contains(target)
      )
        setMenuKeys(null)
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    }
  }, [open, more])

  function star(key: string) {
    const next = toggleFavorite(favorites, key)
    if (next.length > LIMIT) return
    setSaved(next)
    if (strip.current) strip.current.scrollLeft = 0
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Storage may be blocked; keep the current selection in memory.
    }
  }

  function shortcut(action: PluginAction) {
    const waiting = action.thread && !threadId
    return (
      <button
        key={action.key}
        type="button"
        className="ob-plugin-action"
        disabled={waiting}
        title={
          waiting
            ? "Ouvrez une conversation pour utiliser cette action"
            : `${action.pluginName} — ${action.label}`
        }
        onClick={() => {
          setMenuKeys(null)
          onOpen(pluginActionUrl(action, threadId), action.width)
        }}
      >
        <span className="ob-plugin-action-icon" aria-hidden="true">
          <AppTileIcon
            icon={action.icon || "extension"}
            name={action.label}
            size={18}
          />
        </span>
        <span className="ob-plugin-action-label">{action.label}</span>
      </button>
    )
  }
  if (!actions.length) return null
  return (
    <section
      className="ob-plugin-actions"
      aria-label="Actions des extensions"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.stopPropagation()
          close()
        }
      }}
    >
      <div ref={strip} className="ob-plugin-strip">
        {visible.map(shortcut)}
      </div>
      {more && (
        <button
          type="button"
          ref={trigger}
          className="ob-plugin-action ob-plugin-more"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() =>
            setMenuKeys(
              open
                ? null
                : [...ordered.slice(LIMIT), ...visible].map((a) => a.key),
            )
          }
        >
          Voir plus <ChevronDownIcon width={16} height={16} />
        </button>
      )}
      {open && (
        <div className="ob-plugin-dropdown" id={id} ref={panel}>
          <div className="ob-plugin-hint" aria-live="polite">
            {favorites.length === LIMIT
              ? "Retirez un favori pour en ajouter un autre."
              : `Favoris · ${favorites.length}/${LIMIT}`}
          </div>
          {menuKeys.map((key) => {
            const action = byKey.get(key)
            if (!action) return null
            const selected = favorites.includes(key)
            const Star = selected ? StarIcon : StarBorderIcon
            return (
              <div className="ob-plugin-option" key={key}>
                {shortcut(action)}
                <button
                  type="button"
                  className="ob-plugin-star"
                  aria-label={`Favori : ${action.label} — ${action.pluginName}`}
                  aria-pressed={selected}
                  disabled={!selected && favorites.length === LIMIT}
                  onClick={() => star(key)}
                >
                  <Star width={18} height={18} />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
