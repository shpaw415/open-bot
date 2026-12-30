import { useDashboardText } from "./dashboard-language"
import {
  type CSSProperties,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  floatingSetting,
  type PluginFloating as Spec,
} from "../../../packages/plugin-kit/src/shell"
import { useBackLayer } from "./back-nav"
import { SurfaceFrame } from "./PluginSurfaces"
import type { InstalledPluginInfo as Plugin } from "./plugin-ui"
import "./plugin-floating.css"

const corners = [
  "bottom-right",
  "bottom-left",
  "top-left",
  "top-right",
] as const
type Corner = (typeof corners)[number]
type Size = { width: number; height: number }
type Item = Spec & {
  plugin: Plugin
  key: string
  corner: Corner
  setting?: ReturnType<typeof floatingSetting>
}
type Settings = { account: string; plugins: Plugin[] }
type Props = Settings & {
  fr?: boolean
  page: string
  thread: string | null
  awake: boolean
  widgets: { pluginId: string; id: string; patch: Record<string, unknown> }[]
  run: (pluginId: string, command: string) => void
}

type Preferences = {
  hidden: string[]
  order: string[]
  positions: Record<string, Corner>
  blocked: string[]
}
const changed = "ob-floating-changed"
const temporary = new Map<string, string>()
function snapshot(account: string) {
  const key = `ob-floating:${account}`
  if (temporary.has(key)) return temporary.get(key)
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function parse(raw?: string | null): Preferences {
  let value: Partial<Preferences> | null
  try {
    value = JSON.parse(raw || "{}")
  } catch {
    value = {}
  }
  return {
    order: Array.isArray(value?.order) ? value.order : [],
    hidden: Array.isArray(value?.hidden) ? value.hidden : [],
    blocked: Array.isArray(value?.blocked) ? value.blocked : [],
    positions: { ...value?.positions },
  }
}
function save(account: string, edit: (p: Preferences) => void) {
  const p = parse(snapshot(account))
  edit(p)
  const key = `ob-floating:${account}`
  const raw = JSON.stringify(p)
  try {
    localStorage.setItem(key, raw)
    temporary.delete(key)
  } catch {
    temporary.set(key, raw)
  }
  window.dispatchEvent(new Event(changed))
}
function subscribe(sync: () => void) {
  window.addEventListener(changed, sync)
  window.addEventListener("storage", sync)
  return () => {
    window.removeEventListener(changed, sync)
    window.removeEventListener("storage", sync)
  }
}
export function autoPopupAllowed(account: string, pluginId: string): boolean {
  return !parse(snapshot(account)).blocked.includes(pluginId)
}

function commandTitle(plugin: Plugin, command: string) {
  return (
    plugin.manifest.dashboard?.commands?.find((c) => c.id === command)?.title ||
    command
  )
}

function useLayout({ account, plugins }: Settings) {
  const raw = useSyncExternalStore(
    subscribe,
    () => snapshot(account),
    () => null,
  )
  return useMemo(() => {
    const prefs = parse(raw)
    const items = new Map<string, Item>()
    for (const plugin of plugins) {
      const dashboard = plugin.manifest.dashboard
      if (!plugin.enabled || !dashboard) continue
      const add = (spec: Spec) => {
        const key = `${plugin.pluginId}:${spec.id}`
        const position = prefs.positions[key] ?? spec.position
        const corner =
          position && corners.includes(position) ? position : corners[0]
        const setting = spec.enabledWhen
          ? floatingSetting(plugin.manifest.configs, spec.enabledWhen.setting)
          : undefined
        if (!items.has(key))
          items.set(key, { ...spec, plugin, key, corner, setting })
      }
      for (const spec of dashboard.floating ?? []) add(spec)
      for (const c of dashboard.contributions ?? []) {
        if (c.slot === "floating.action") {
          add({ ...c, id: c.command, title: commandTitle(plugin, c.command) })
        }
      }
    }
    const ranks = new Map(prefs.order.map((key, i) => [key, i]))
    const ordered = [...items.values()].sort(
      (a, b) => (ranks.get(a.key) ?? Infinity) - (ranks.get(b.key) ?? Infinity),
    )
    return { prefs, ordered }
  }, [plugins, raw])
}

function setExcluded(list: string[], key: string, allowed: boolean) {
  return allowed ? list.filter((i) => i !== key) : [...new Set([...list, key])]
}

export function FloatingPreferences({ account, plugins }: Settings) {
  const { tr } = useDashboardText()
  const { prefs, ordered } = useLayout({ account, plugins })
  const owners = plugins.filter((p) => p.enabled && p.manifest.dashboard)
  if (!owners.length) return null
  const shift = (index: number, by: number) =>
    save(account, (p) => {
      p.order = ordered.map((i) => i.key)
      p.order.splice(index + by, 0, ...p.order.splice(index, 1))
    })
  return (
    <details className="pf-config">
      <summary>{tr("Floating controls & pop-ups")}</summary>
      {ordered.length > 0 && (
        <>
          <div>
            <span>{tr("First in the list sits closest to its corner.")}</span>
            <button
              type="button"
              onClick={() =>
                save(account, (p) => {
                  p.positions = {}
                  p.order = []
                  p.hidden = []
                })
              }
            >
              {tr("Reset layout")}
            </button>
          </div>
          {ordered.map(({ key, title, plugin, corner, icon, ...spec }, i) => (
            <div key={key}>
              <label>
                <input
                  type="checkbox"
                  checked={!prefs.hidden.includes(key)}
                  aria-label={tr("Show {0}", title)}
                  onChange={(e) =>
                    save(account, (p) => {
                      p.hidden = setExcluded(p.hidden, key, e.target.checked)
                    })
                  }
                />
                <span>
                  {icon} {title}
                  <small>{plugin.name}</small>
                  {spec.setting && spec.enabledWhen ? (
                    <small>
                      {tr("Shown when “")}{spec.setting.label}{tr("” is")}{" "}
                      {spec.enabledWhen.equals ? tr("on") : tr("off")}{tr(" in plugin settings.")}
                    </small>
                  ) : spec.enabledByDefault === false ? (
                    <small>{tr("Appears when the plugin requests it.")}</small>
                  ) : null}
                </span>
              </label>
              <select
                aria-label={tr("Corner for {0}", title)}
                value={corner}
                onChange={(e) =>
                  save(account, (p) => {
                    p.positions[key] = e.target.value as Corner
                  })
                }
              >
                {corners.map((c) => (
                  <option key={c} value={c}>
                    {c.replace("-", " ")}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!i}
                aria-label={tr("Move {0} up", title)}
                onClick={() => shift(i, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                disabled={i === ordered.length - 1}
                aria-label={tr("Move {0} down", title)}
                onClick={() => shift(i, 1)}
              >
                ↓
              </button>
            </div>
          ))}
        </>
      )}
      <strong>{tr("Allow automatic pop-ups")}</strong>
      <p>
        {tr("Changes apply to this account on this device. You can still open commands manually.")}
      </p>
      {owners.map(({ pluginId, name }) => (
        <label key={pluginId}>
          <input
            type="checkbox"
            checked={!prefs.blocked.includes(pluginId)}
            aria-label={tr("Allow automatic pop-ups from {0}", name)}
            onChange={(e) =>
              save(account, (p) => {
                p.blocked = setExcluded(p.blocked, pluginId, e.target.checked)
              })
            }
          />
          {name}
        </label>
      ))}
    </details>
  )
}

// A saved setting takes precedence over its config default. A runtime show
// can opt a dormant widget in, but must respect the user's setting.
function enabled(item: Item, patch: Record<string, unknown>) {
  const { enabledWhen: rule, plugin } = item
  if (!rule) return item.enabledByDefault !== false || patch.visible === true
  if (!item.setting) return false
  const value = plugin.settings?.[rule.setting] ?? item.setting.def
  return value === String(rule.equals)
}

function permits(
  { visibility: rule }: Spec,
  page: string,
  thread: string | null,
) {
  if (!rule || rule === "global") return true
  return (
    (!rule.requiresThread || !!thread) &&
    !rule.exclude?.includes(page) &&
    (!rule.include || rule.include.includes(page))
  )
}

export function PluginFloating(props: Props) {
  return <Layer key={props.account} {...props} />
}

function Layer(props: Props) {
  const { account, widgets, page, thread } = props
  const { prefs, ordered } = useLayout(props)
  const layer = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<string | null>(null)
  const entries = ordered
    .filter((item) => !prefs.hidden.includes(item.key))
    .flatMap((item) => {
      const patch =
        widgets.find(
          (w) => w.pluginId === item.plugin.pluginId && w.id === item.id,
        )?.patch ?? {}
      // Unmount disabled controls, including any already-running iframe.
      if (!enabled(item, patch)) return []
      return [
        {
          item,
          patch,
          visible: patch.visible !== false && permits(item, page, thread),
        },
      ]
    })
  const active = entries.some((e) => e.visible && e.item.key === open)
  const count = entries.filter((e) => e.visible).length
  const grouped = count > 1
  const [tray, setTray] = useState(false)
  const launcher = useRef<HTMLButtonElement>(null)
  const showing = grouped && tray
  const close = () => {
    if (active) setOpen(null)
    else {
      setTray(false)
      launcher.current?.focus()
    }
  }
  useBackLayer(showing, () => setTray(false), { name: "widget-list" })
  useBackLayer(active, close, { name: "floating" })
  useEffect(() => {
    if (!grouped) setTray(false)
  }, [grouped])
  useEffect(() => {
    if (!active) setOpen(null)
  }, [active])
  useEffect(() => {
    if (!active && !showing) return
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (active) setOpen(null)
        else {
          setTray(false)
          launcher.current?.focus()
        }
      }
    }
    const outside = (e: PointerEvent) => {
      if (!layer.current?.contains(e.target as Node)) {
        setOpen(null)
        setTray(false)
      }
    }
    window.addEventListener("keydown", onEscape)
    document.addEventListener("pointerdown", outside, true)
    return () => {
      window.removeEventListener("keydown", onEscape)
      document.removeEventListener("pointerdown", outside, true)
    }
  }, [active, showing])
  const present = entries.length > 0
  useEffect(() => {
    const v = window.visualViewport
    const root = layer.current
    if (!present || !root || !v) return
    const update = () =>
      Object.assign(root.style, {
        top: `${v.offsetTop}px`,
        left: `${v.offsetLeft}px`,
        width: `${v.width}px`,
        height: `${v.height}px`,
      })
    update()
    v.addEventListener("resize", update)
    v.addEventListener("scroll", update)
    return () => {
      v.removeEventListener("resize", update)
      v.removeEventListener("scroll", update)
    }
  }, [present])
  if (!present) return null
  return (
    <div className="pf-layer" ref={layer} data-grouped={grouped}>
      {grouped && (
        <button
          className="pf-launcher"
          type="button"
          ref={launcher}
          aria-expanded={showing}
          aria-label={`${props.fr ? "Widgets des extensions" : "Plugin widgets"} (${count})`}
          onClick={() => {
            setOpen(null)
            setTray(!showing)
          }}
        >
          {showing ? (
            "×"
          ) : (
            <>
              <svg
                width="18"
                height="18"
                viewBox="0 0 18 18"
                fill="currentColor"
                aria-hidden="true"
              >
                <rect width="8" height="8" rx="2" />
                <rect x="10" width="8" height="8" rx="2" />
                <rect y="10" width="8" height="8" rx="2" />
                <rect x="10" y="10" width="8" height="8" rx="4" />
              </svg>
              {count}
            </>
          )}
        </button>
      )}
      {corners.map((corner) => (
        <div key={corner} className={`pf-stack ${corner}`}>
          {entries.map(
            ({ item, visible, patch }, order) =>
              item.corner === corner && (
                <FloatingItem
                  key={`${account}:${item.plugin.id}:${item.id}`}
                  item={item}
                  order={order}
                  visible={
                    visible &&
                    (!grouped || showing) &&
                    (!active || open === item.key)
                  }
                  patch={patch}
                  awake={props.awake}
                  run={(pluginId, command) => {
                    setTray(false)
                    props.run(pluginId, command)
                  }}
                  expanded={visible && open === item.key}
                  toggle={(on) =>
                    setOpen((old) =>
                      on ? item.key : old === item.key ? null : old,
                    )
                  }
                  move={(to) =>
                    save(account, (p) => {
                      p.positions[item.key] = to
                    })
                  }
                  hide={() =>
                    save(account, (p) => {
                      p.hidden.push(item.key)
                    })
                  }
                />
              ),
          )}
        </div>
      ))}
    </div>
  )
}

function Grip({ item, move }: { item: Item; move: (to: Corner) => void }) {
  const { tr } = useDashboardText()
  const start = useRef<{ x: number; y: number; id: number } | null>(null)
  const [delta, setDelta] = useState<Size | null>(null)
  const label = tr("Move {0} · {1} · Drag to a corner or click to cycle", item.title, item.plugin.name)
  const dragged = useRef(false)
  return (
    <button
      type="button"
      className="pf-grip"
      aria-label={label}
      title={label}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary) return
        dragged.current = false
        e.currentTarget.setPointerCapture(e.pointerId)
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
      }}
      onPointerMove={(e) => {
        const s = start.current
        if (!s || s.id !== e.pointerId) return
        const width = e.clientX - s.x,
          height = e.clientY - s.y
        if (Math.hypot(width, height) > 5) dragged.current = true
        if (dragged.current) setDelta({ width, height })
      }}
      onLostPointerCapture={() => {
        start.current = null
        setDelta(null)
      }}
      onPointerUp={(e) => {
        if (start.current?.id !== e.pointerId || !dragged.current) return
        const r = e.currentTarget.closest(".pf-layer")?.getBoundingClientRect()
        if (!r) return
        move(
          `${e.clientY < r.top + r.height / 2 ? "top" : "bottom"}-${e.clientX < r.left + r.width / 2 ? "left" : "right"}`,
        )
      }}
      onClick={(e) => {
        if (!e.detail || !dragged.current)
          move(corners[corners.indexOf(item.corner) + 1] ?? corners[0])
      }}
    >
      ⠿
      {delta && (
        <span
          style={{ transform: `translate(${delta.width}px,${delta.height}px)` }}
        >
          {item.title}
        </span>
      )}
    </button>
  )
}

function FloatingItem({
  item,
  visible,
  patch,
  awake,
  run,
  expanded,
  toggle,
  move,
  hide,
  order,
}: {
  item: Item
  visible: boolean
  patch: Record<string, unknown>
  awake: boolean
  run: Props["run"]
  expanded: boolean
  toggle: (on: boolean) => void
  move: (to: Corner) => void
  hide: () => void
  order: number
}) {
  const { tr } = useDashboardText()
  const { plugin, id, title, path, command, menu } = item
  const [started, setStarted] = useState(false)
  const [custom, setCustom] = useState<Size>()
  const ready =
    awake &&
    (started || (visible && (!item.loading || item.loading === "awake")))
  useEffect(() => {
    if (!awake) setStarted(false)
    else if (ready) setStarted(true)
    else if (visible && path && item.loading === "lazy") {
      const timer = window.setTimeout(() => setStarted(true), 350)
      return () => window.clearTimeout(timer)
    }
  }, [awake, ready, visible, path, item.loading])
  useEffect(() => {
    if (!expanded) setCustom(undefined)
  }, [expanded])
  const live = path && ready
  const disabled = patch.disabled === true || patch.loading === true
  const text = (v: unknown) => (typeof v === "string" ? v : "")
  const label = text(patch.label)
  const icon = text(patch.icon) || item.icon || Array.from(title)[0]
  const color = text(patch.color) || item.color
  const badge =
    typeof patch.badge === "number" ? String(patch.badge) : text(patch.badge)
  const tooltip = text(patch.tooltip) || `${label || title} · ${plugin.name}`
  const size = expanded
    ? (custom ?? item.expanded ?? { width: 360, height: 420 })
    : item
  const resize = (next: Size | "expand" | "collapse" | "hide") => {
    if (!visible) return
    if (next === "hide") return hide()
    if (
      typeof next === "object" &&
      (!Number.isFinite(next.width) || !Number.isFinite(next.height))
    )
      return
    setCustom(typeof next === "object" ? next : undefined)
    toggle(next !== "collapse")
  }
  const execute = (cmd: string) => {
    if (disabled || !visible) return
    toggle(false)
    run(plugin.pluginId, cmd)
  }
  const activate = () => {
    if (path) {
      setStarted(true)
      toggle(!!item.expanded)
    } else if (command) execute(command)
    else toggle(!expanded)
  }
  return (
    <div
      hidden={!visible}
      className="pf-item"
      data-expanded={expanded}
      data-active={patch.active === true}
      data-pulse={patch.pulse === true}
      title={tooltip}
      style={{ order, "--pf-color": color } as CSSProperties}
    >
      <div className="pf-owner">
        <strong>{title}</strong>
        <small>{plugin.name}</small>
      </div>
      <div className="pf-row">
        {item.draggable !== false && <Grip item={item} move={move} />}
        {live ? (
          <div
            className="pf-frame"
            data-clear={item.transparent && !expanded}
            inert={disabled}
            style={{
              width: Math.max(36, size.width ?? 56),
              height: Math.max(36, size.height ?? 56),
            }}
          >
            <SurfaceFrame
              plugin={plugin}
              path={path}
              title={`${title} · ${plugin.name}`}
              passive={true}
              surface={{
                kind: "floating",
                id,
                expanded,
                visible,
                onResize: resize,
              }}
            />
          </div>
        ) : (
          <button
            type="button"
            className="pf-action"
            aria-label={`${label || title} · ${plugin.name}`}
            aria-busy={patch.loading === true}
            disabled={disabled || (!!path && !awake)}
            onClick={activate}
            title={
              path && !awake ? tr("Available when the desktop is awake") : tooltip
            }
          >
            <span aria-hidden="true">{icon}</span>
            {label && <b>{label}</b>}
          </button>
        )}
        {(live || (!!menu?.length && !!command)) && (
          <button
            type="button"
            disabled={disabled && !expanded}
            aria-expanded={expanded}
            aria-label={`${expanded ? tr("Collapse") : live ? tr("Expand") : tr("Actions for")} ${title} · ${plugin.name}`}
            onClick={() => resize(expanded ? "collapse" : "expand")}
          >
            {expanded ? "−" : live ? "⤢" : "⋯"}
          </button>
        )}
        {badge && <small>{badge}</small>}
        {(patch.loading === true || typeof patch.progress === "number") && (
          <progress
            aria-label={title}
            max={100}
            value={patch.loading === true ? undefined : Number(patch.progress)}
          />
        )}
      </div>
      {expanded && (menu?.length || (path && command)) ? (
        <div className="pf-menu">
          {path && command && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => execute(command)}
            >
              {commandTitle(plugin, command)}
            </button>
          )}
          {menu?.map((entry, i) => (
            <button
              key={`${i}:${entry.command}`}
              type="button"
              disabled={disabled}
              onClick={() => execute(entry.command)}
            >
              {entry.icon} {commandTitle(plugin, entry.command)}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
