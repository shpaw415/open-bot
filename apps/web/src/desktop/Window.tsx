import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import {
  type Bounds,
  clamp,
  fits,
  type Item,
  normalize,
  type Placement,
  placed,
  placements,
  type Rect,
  rectangle,
  snapAt,
} from "./model"

type Drag = {
  pointer: number
  startX: number
  startY: number
  rect: Rect
  edge: string
  origin: DOMRect
}
type Props = {
  item: Item
  bounds: Bounds
  active: boolean
  shown: boolean
  mobile: boolean
  z: number
  title: string
  icon: ReactNode
  fr: boolean
  onDrag: (dragging: boolean) => void
  change: (values: Partial<Item>) => void
  focus: () => void
  minimize: () => void
  close: () => void
  children: ReactNode
}
const labels = {
  free: ["Free", "Libre"],
  maximized: ["Maximize", "Agrandir"],
  left: ["Left half", "Moitié gauche"],
  right: ["Right half", "Moitié droite"],
  nw: ["Top left", "Haut gauche"],
  ne: ["Top right", "Haut droite"],
  sw: ["Bottom left", "Bas gauche"],
  se: ["Bottom right", "Bas droite"],
}
export function DeskWindow({
  item: w,
  bounds: b,
  active,
  shown,
  mobile,
  z,
  title,
  icon,
  fr,
  onDrag,
  change,
  focus,
  minimize,
  close,
  children,
}: Props) {
  const node = useRef<HTMLElement>(null)
  const drag = useRef<Drag | null>(null)
  const [preview, setPreview] = useState<{
    rect: Rect
    snap: Placement | null
  } | null>(null)
  const frame = useRef(0)
  const [menu, showMenu] = useState(false)
  const rect = rectangle(w, b)
  const text = (en: string, french: string) => (fr ? french : en)
  const dragChange = useRef(onDrag)
  dragChange.current = onDrag
  const cancel = useCallback(() => {
    if (drag.current) dragChange.current(false)
    drag.current = null
    cancelAnimationFrame(frame.current)
    setPreview(null)
  }, [])
  useEffect(() => {
    if (!active || !shown) {
      showMenu(false)
      cancel()
    }
  }, [active, shown, cancel])
  // biome-ignore lint/correctness/useExhaustiveDependencies: any work area change invalidates a pointer capture
  useEffect(() => {
    cancel()
    const onEscape = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === "Escape") {
        cancel()
        showMenu(false)
      }
    }
    window.addEventListener("blur", cancel)
    window.addEventListener("keydown", onEscape)
    return () => {
      window.removeEventListener("blur", cancel)
      window.removeEventListener("keydown", onEscape)
      cancelAnimationFrame(frame.current)
    }
  }, [mobile, b.width, b.height, cancel])
  function start(e: PointerEvent<HTMLElement>, edge: string) {
    if (
      mobile ||
      e.button !== 0 ||
      !e.isPrimary ||
      drag.current ||
      !node.current?.parentElement ||
      w.placement === "maximized"
    )
      return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    onDrag(true)
    drag.current = {
      pointer: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      edge,
      rect,
      origin: node.current.parentElement.getBoundingClientRect(),
    }
  }
  function measure(e: PointerEvent) {
    const d = drag.current
    if (!d || e.pointerId !== d.pointer) return
    const dx = e.clientX - d.startX,
      dy = e.clientY - d.startY
    if (Math.abs(dx) + Math.abs(dy) < 3) return
    const r = { ...d.rect }
    if (!d.edge) {
      r.x += dx
      r.y += dy
    }
    if (d.edge.includes("e")) r.width = Math.min(b.width - r.x, r.width + dx)
    if (d.edge.includes("s")) r.height = Math.min(b.height - r.y, r.height + dy)
    if (d.edge.includes("w")) {
      const x = Math.max(0, Math.min(r.x + dx, r.x + r.width - 320))
      r.width += r.x - x
      r.x = x
    }
    if (d.edge.includes("n")) {
      const y = Math.max(0, Math.min(r.y + dy, r.y + r.height - 220))
      r.height += r.y - y
      r.y = y
    }
    return {
      rect: clamp(r, b),
      snap: d.edge
        ? null
        : snapAt(e.clientX - d.origin.left, e.clientY - d.origin.top, b),
    }
  }
  function key(e: KeyboardEvent) {
    if (mobile || e.target !== e.currentTarget || !e.key.startsWith("Arrow"))
      return
    e.preventDefault()
    const x = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0
    const y = e.key === "ArrowUp" ? -16 : e.key === "ArrowDown" ? 16 : 0
    const next = e.shiftKey
      ? { ...rect, width: rect.width + x, height: rect.height + y }
      : { ...rect, x: rect.x + x, y: rect.y + y }
    change({ placement: "free", free: normalize(clamp(next, b), b) })
  }
  const toggle = () =>
    change(placed(w, w.placement === "maximized" ? w.beforeMax : "maximized"))
  const pos = preview?.rect ?? rect
  const snap = preview?.snap
    ? rectangle({ ...w, placement: preview.snap }, b)
    : null
  return (
    <>
      {snap && (
        <div
          className="desk-snap"
          style={{
            width: snap.width,
            height: snap.height,
            left: snap.x,
            top: snap.y,
            zIndex: z,
          }}
        />
      )}
      <section
        className="desk-window"
        ref={node}
        hidden={!shown}
        inert={!shown}
        data-desk-id={w.id}
        data-dashboard-window={w.id}
        aria-label={title}
        data-active={active}
        data-dragging={!!preview}
        style={
          mobile
            ? { inset: 0, zIndex: z }
            : {
                left: pos.x,
                top: pos.y,
                width: pos.width,
                height: pos.height,
                zIndex: z,
              }
        }
        onPointerDownCapture={(e) => {
          if (!active && !(e.target as Element).closest("[data-no-raise]"))
            focus()
        }}
        onFocusCapture={(e) => {
          if (
            !active &&
            e.target.tagName !== "IFRAME" &&
            !e.target.closest("[data-no-raise]")
          )
            focus()
        }}
        onPointerMove={(e) => {
          if (!drag.current) return
          const value = measure(e)
          cancelAnimationFrame(frame.current)
          frame.current = requestAnimationFrame(() => setPreview(value ?? null))
        }}
        onPointerUp={(e) => {
          if (drag.current?.pointer !== e.pointerId) return
          const value = measure(e)
          cancel()
          if (value)
            change(
              value.snap
                ? placed(w, value.snap)
                : { placement: "free", free: normalize(value.rect, b) },
            )
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        <header className="desk-title">
          {icon}
          <button
            type="button"
            className="desk-name"
            onPointerDown={(e) => start(e, "")}
            onDoubleClick={() => {
              if (!mobile) toggle()
            }}
            onClick={(e) => {
              if (e.detail === 0)
                node.current
                  ?.querySelector<HTMLElement>(".desk-content iframe")
                  ?.focus()
            }}
            onKeyDown={key}
            title={text(
              "Arrows move · Shift + arrows resize",
              "Flèches pour déplacer · Maj + flèches pour redimensionner",
            )}
          >
            <bdi>{title}</bdi>
            {w.dirty ? " ●" : ""}
            {w.title && (
              <>
                {" "}
                · <bdi>{w.title}</bdi>
              </>
            )}
          </button>
          {!mobile && (
            <button
              type="button"
              aria-label={text("Snap", "Ancrer")}
              aria-expanded={menu}
              onClick={() => showMenu(!menu)}
            >
              ▦
            </button>
          )}
          <button
            type="button"
            data-no-raise
            onMouseDown={(event) => {
              if (!active) event.preventDefault()
            }}
            aria-label={text("Minimize", "Réduire")}
            onClick={minimize}
          >
            −
          </button>
          {!mobile && (
            <button
              type="button"
              aria-label={
                w.placement === "maximized"
                  ? text("Restore", "Restaurer")
                  : text("Maximize", "Agrandir")
              }
              onClick={toggle}
            >
              {w.placement === "maximized" ? "❐" : "□"}
            </button>
          )}
          <button
            type="button"
            className="desk-close"
            data-no-raise
            onMouseDown={(event) => {
              if (!active) event.preventDefault()
            }}
            aria-label={text("Close", "Fermer")}
            onClick={close}
          >
            ×
          </button>
        </header>
        {menu && !mobile && (
          <fieldset
            aria-label={text("Placement", "Disposition")}
            className="desk-presets"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) showMenu(false)
            }}
          >
            {placements
              .filter((p) => fits(p, b))
              .map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={w.placement === p}
                  onClick={() => {
                    showMenu(false)
                    change(placed(w, p))
                  }}
                >
                  {labels[p][fr ? 1 : 0]}
                </button>
              ))}
            <small>
              {text(
                "Focus the title. Arrows move, Shift + arrows resize.",
                "Sur le titre, flèches pour déplacer, Maj + flèches pour redimensionner.",
              )}
            </small>
          </fieldset>
        )}
        <div className="desk-content" inert={!active || !!preview}>
          {children}
        </div>
        {active && w.target.kind === "app" && w.phase === "ready" && (
          <button
            type="button"
            className="desk-return"
            onClick={() =>
              node.current?.querySelector<HTMLElement>(".desk-name")?.focus()
            }
          >
            {text(
              "Return to window controls",
              "Revenir aux commandes de la fenêtre",
            )}
          </button>
        )}
        {!active && (
          <button
            className="desk-shield"
            type="button"
            aria-label={text("Activate ", "Activer ") + title}
            onClick={focus}
          />
        )}
        {!mobile &&
          w.placement !== "maximized" &&
          ["n", "e", "s", "w", "ne", "nw", "se", "sw"].map((edge) => (
            <div
              key={edge}
              className="desk-edge"
              data-edge={edge}
              style={{ cursor: `${edge}-resize` }}
              onPointerDown={(e) => start(e, edge)}
            />
          ))}
      </section>
    </>
  )
}
