import { useDashboardText } from "./dashboard-language"
import {
  Children,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import "./app-pages.css"

export function AppPages({
  enabled,
  children,
}: {
  enabled: boolean
  children: ReactNode
}) {
  const { tr } = useDashboardText()
  const track = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const aligned = useRef<typeof size | null>(null)
  const [page, setPage] = useState(0)
  useLayoutEffect(() => {
    const el = track.current
    if (!enabled || !el) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width && entry.contentRect.height)
        setSize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      aligned.current = null
    }
  }, [enabled])
  const columns = Math.max(1, Math.min(7, Math.floor(size.width / 84)))
  const capacity =
    columns * Math.max(1, Math.min(6, Math.floor(size.height / 108)))
  const tiles = enabled ? Children.toArray(children) : []
  const count = Math.max(1, Math.ceil(tiles.length / capacity))
  const active = Math.min(page, count - 1)
  useLayoutEffect(() => {
    const el = track.current
    // Only realign on resize or page removal; never interrupt a native swipe.
    if (
      enabled &&
      el &&
      size.width &&
      (aligned.current !== size || active !== page)
    ) {
      aligned.current = size
      el.scrollLeft = active * size.width
      setPage(active)
    }
  }, [enabled, size, active, page])
  if (!enabled) return <div className="ob-app-grid">{children}</div>
  const pages = Array.from({ length: count }, (_, i) => i + 1)
  return (
    <>
      <div
        className="ob-page-track"
        ref={track}
        onScroll={(e) => {
          const el = e.currentTarget
          if (el.clientWidth)
            setPage(
              Math.max(
                0,
                Math.min(count - 1, Math.round(el.scrollLeft / el.clientWidth)),
              ),
            )
        }}
      >
        {pages.map((n) => (
          <div
            className="ob-app-grid"
            key={n}
            style={{ gridTemplateColumns: `repeat(${columns},minmax(0,1fr))` }}
          >
            {tiles.slice((n - 1) * capacity, n * capacity)}
          </div>
        ))}
      </div>
      <div className="ob-page-dots">
        {pages.map((n) => (
          <button
            key={n}
            type="button"
            aria-label={tr("Page {0} sur {1}", n, count)}
            aria-current={active === n - 1 ? "page" : undefined}
            onClick={() =>
              track.current?.scrollTo({
                left: (n - 1) * size.width,
                behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
                  ? "instant"
                  : "smooth",
              })
            }
          />
        ))}
      </div>
    </>
  )
}
