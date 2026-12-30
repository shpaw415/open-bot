import { useDashboardText } from "./dashboard-language"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { parseFavorites, toggleFavorite } from "./apps-grid"
import { overlayDepth, useOverlayA11y } from "./dialog-a11y"
import type { useEventStream } from "./hooks"
import { AppTileIcon, CloseIcon, StarBorderIcon, StarIcon } from "./icons"
import { pluginPanelUrl } from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"
import { normalizeSearchText } from "./search"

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
  plainTab?: boolean
  /** Another page of that tab to render; null for the tab's own. */
  path: string | null
  /** The action is told about the open conversation. */
  thread: boolean
  badge?: boolean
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
        ...(action.badge === true && { badge: true }),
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
    actionId: action.plainTab ? null : action.key.split(":").slice(1).join(":"),
    threadId: action.thread ? threadId : null,
  })
}

export type CommandTarget = PluginAction | (Pick<PluginAction,
  "key" | "pluginId" | "pluginName" | "label" | "icon"
> & { thread: false; width: null; badge?: never; run: () => void })

export function runTarget(
  target: CommandTarget,
  thread: string,
  open: (url: string, width: number | null) => void,
) {
  if ("run" in target) return target.run()
  if (!target.thread || thread) open(pluginActionUrl(target, thread), target.width)
}

const LIMIT = 4

type Subscribe = ReturnType<typeof useEventStream>["subscribe"]

function useBadges(
  actions: CommandTarget[],
  userId: string,
  threadId: string,
  subscribe?: Subscribe,
) {
  const scope = JSON.stringify([userId, threadId])
  const [badges, setBadges] = useState<{
    scope: string
    counts: Record<string, number>
  }>({ scope, counts: {} })
  useEffect(() => {
    const enabled = actions.filter((a) => a.badge && (!a.thread || threadId))
    if (!enabled.length) return
    const controller = new AbortController()
    const busy = new Set<string>()
    const pending = new Set<string>()
    async function load(a: CommandTarget) {
      if (document.hidden || controller.signal.aborted) return
      if (busy.has(a.key)) {
        pending.add(a.key)
        return
      }
      busy.add(a.key)
      let count = 0
      try {
        const params = new URLSearchParams({
          plugin: a.pluginId,
          action: a.key.slice(a.pluginId.length + 1),
        })
        const res = await fetch(`/api/plugin-action-badge?${params}`, {
          headers: a.thread ? { "x-open-bot-thread": threadId } : {},
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(8000),
          ]),
        })
        if (res.status === 200) {
          const value = (await res.json())?.count
          if (Number.isSafeInteger(value) && value > 0) count = value
        }
      } catch {
        /* Counts are optional. */
      }
      busy.delete(a.key)
      if (controller.signal.aborted) return
      setBadges((old) => ({
        scope,
        counts: { ...(old.scope === scope && old.counts), [a.key]: count },
      }))
      if (pending.delete(a.key)) void load(a)
    }
    const refresh = () => {
      for (const action of enabled) void load(action)
    }
    refresh()
    const timer = window.setInterval(refresh, 30000)
    document.addEventListener("visibilitychange", refresh)
    const unsubscribe = subscribe?.((event) => {
      if (event.type === "threads.changed" || event.type === "team.changed") {
        for (const a of enabled) if (a.thread) void load(a)
        return
      }
      if (event.type !== "plugin-db.changed") return
      const changed = event.properties as { pluginId?: string } | undefined
      for (const a of enabled)
        if (a.pluginId === changed?.pluginId) void load(a)
    })
    return () => {
      controller.abort()
      unsubscribe?.()
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [actions, scope, threadId, subscribe])
  return badges.scope === scope ? badges.counts : {}
}

export function PluginActionRow({
  active = true,
  userId,
  actions,
  subscribe,
  threadId,
  onOpen,
}: {
  active?: boolean
  userId: string
  actions: CommandTarget[]
  subscribe?: Subscribe
  /** The conversation open in this chat ("" for the blank composer). */
  threadId: string
  onOpen: (url: string, width: number | null) => void
}) {
  const { tr } = useDashboardText()
  const storageKey = `ob-plugin-action-favorites:${userId}`
  const counts = useBadges(actions, userId, threadId, subscribe)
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
    ...favorites.map((key) => byKey.get(key) as CommandTarget),
    ...actions.filter((a) => !favorites.includes(a.key)),
  ]
  const [position, setPosition] = useState<{left: number; bottom: number} | null>(null)
  const [query, setQuery] = useState("")
  const open = position !== null && actions.length > 0
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const close = useCallback(() => {
    setPosition(null)
    setQuery("")
  }, [])
  useOverlayA11y(open, close, panel, false, {backName: "menu"})
  const showMenu = useCallback(() => {
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect) return
    setPosition({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 344)),
      bottom: Math.max(8, Math.min(window.innerHeight - rect.top + 6, window.innerHeight / 2 - 8)),
    })
  }, [])
  // The active pane owns the shortcut even when focus leaves the draft.
  useEffect(() => {
    const button = trigger.current
    const composer = button?.closest<HTMLElement>(".ob-composer")
    if (!button || !active || open) return
    function shortcutKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented || event.isComposing || event.altKey ||
        !event.shiftKey || event.ctrlKey === event.metaKey ||
        (event.code !== "Space" && event.key !== " ") || overlayDepth()
      ) return
      const target = event.target
      if (target instanceof Element && !composer?.contains(target) &&
        target.closest('.ob-composer, input, textarea, select, [contenteditable], [role="dialog"], [role="menu"]')) return
      event.preventDefault()
      if (!event.repeat) showMenu()
    }
    window.addEventListener("keydown", shortcutKey)
    return () => window.removeEventListener("keydown", shortcutKey)
  }, [active, open, actions.length, showMenu])

  function star(key: string) {
    const next = toggleFavorite(favorites, key)
    if (next.length > LIMIT) return
    setSaved(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Storage may be blocked; keep the current selection in memory.
    }
  }

  function shortcut(action: CommandTarget) {
    const waiting = action.thread && !threadId
    const count = action.badge && !waiting ? counts[action.key] : 0
    return (
      <button
        key={action.key}
        type="button"
        className="ob-plugin-action"
        disabled={waiting}
        aria-describedby={waiting ? `${id}-waiting` : undefined}
        title={
          waiting
            ? tr("Ouvrez une conversation pour utiliser cette action")
            : `${action.pluginName} — ${action.label}`
        }
        onClick={() => {
          close()
          runTarget(action, threadId, onOpen)
        }}
      >
        <span className="ob-plugin-action-icon" aria-hidden="true">
          <AppTileIcon
            icon={action.icon || "extension"}
            name={action.label}
            size={18}
          />
        </span>
        <span className="ob-plugin-action-label">{action.label}<small>{action.pluginName}</small></span>
        {count ? (
          <span className="ob-plugin-action-badge" title={String(count)}>
            {count > 99 ? "99+" : count}
          </span>
        ) : null}
      </button>
    )
  }
  if (!actions.length) return null
  const single = actions.length === 1 ? actions[0] : null
  const direct = single && (!single.thread || threadId) ? single : null
  const total = actions.reduce((n,a) => n + (a.badge && (!a.thread || threadId) ? counts[a.key] || 0 : 0),0)
  const keys = /Mac/i.test(globalThis.navigator?.platform ?? '') ? '⌘⇧Space' : 'Ctrl+Shift+Space'
  const label = direct ? `Outils : ${direct.label}` : 'Outils'
  const term = actions.length >= 8 ? normalizeSearchText(query.trim()) : ''
  const matches = ordered.filter(a => normalizeSearchText(`${a.label} ${a.pluginName}`).includes(term))
  return (
    <>
      <button ref={trigger} type="button" className="ob-toolbox"
        aria-label={total ? `${label} (${total})` : label}
        title={`${label} · ${keys}`}
        aria-keyshortcuts="Control+Shift+Space Meta+Shift+Space"
        aria-haspopup={direct ? undefined : 'dialog'}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (direct) return runTarget(direct, threadId, onOpen)
          showMenu()
        }}>
        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
          <rect x="2" y="7" width="20" height="14" rx="2" />
          <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M2 13h20M7 11v4m10-4v4" />
        </svg>
        {total > 0 && <span className="ob-plugin-action-badge">{total > 99 ? '99+' : total}</span>}
      </button>
      {open && createPortal(<div className="ob-toolbox-layer" onPointerDown={event => {if(event.target === event.currentTarget) close()}}>
        <div className="ob-plugin-dropdown" role="dialog" aria-modal="true" aria-label={tr("Outils")} id={id} ref={panel} style={position}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.ob-plugin-action:enabled'))
            if (!rows.length) return
            event.preventDefault()
            const i = rows.indexOf(document.activeElement as HTMLButtonElement)
            rows[event.key === 'ArrowDown' ? (i+1)%rows.length : i <= 0 ? rows.length-1 : i-1]?.focus()
          }}>
          <div className="ob-toolbox-title"><strong>{tr("Outils")}</strong><kbd>{keys}</kbd></div>
          {actions.length >= 8 && <input type="search" autoComplete="off" aria-label={tr("Rechercher un outil")} placeholder={tr("Rechercher un outil…")} value={query} onChange={event => setQuery(event.target.value)} />}
      {!threadId && actions.some((action) => action.thread) && (
        <span id={`${id}-waiting`} className="ob-plugin-waiting">
          {tr("Ouvrez un fil pour activer ")}{actions.length === 1 ? tr("ce raccourci") : tr("les raccourcis grisés")}.
        </span>
      )}
          <div className="ob-plugin-hint" aria-live="polite">
            {favorites.length === LIMIT
              ? tr("Retirez un favori pour en ajouter un autre.")
              : tr("Favoris · {0}/{1}", favorites.length, LIMIT)}
          </div>
          {!matches.length && <p>{tr("Aucun outil trouvé.")}</p>}
          {matches.map(action => {
            const key = action.key
            const selected = favorites.includes(key)
            const Star = selected ? StarIcon : StarBorderIcon
            return (
              <div className="ob-plugin-option" key={key}>
                {shortcut(action)}
                <button
                  type="button"
                  className="ob-plugin-star"
                  aria-label={tr("Favori : {0} — {1}", action.label, action.pluginName)}
                  aria-pressed={selected}
                  disabled={!selected && favorites.length === LIMIT}
                  onClick={() => star(key)}
                >
                  <Star width={18} height={18} />
                </button>
              </div>
            )
          })}
          <button type="button" className="ob-toolbox-close" aria-label={tr("Fermer")} onClick={close}><CloseIcon /></button>
        </div>
      </div>,document.body)}
    </>
  )
}
