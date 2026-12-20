import { useEffect, useRef, useState } from "react"
import {
  Badge,
  Button,
  buttonClasses,
  CatalogSkeleton,
  EmptyState,
  focusRing,
  Icon,
  icons,
  IconTile,
} from "../components/ui"
import { usePageTitle } from "../hooks/usePath"
import {
  type CatalogState,
  catalogApiParams,
  defaultCatalogState,
  PAGE_SIZE,
  parseCatalogState,
  SORT_KEYS,
  sortLabels,
  writeCatalogState,
} from "../lib/catalog"
import type { MarketPlugin } from "../lib/db"
import { isPaid, priceText, reviewLabel } from "../lib/format"

type Catalog = {
  plugins: MarketPlugin[]
  total: number
  facets: { category: string; count: number }[]
}

const labels: Record<string, string> = {
  devtools: "Dev tools",
  "3d": "3D",
  ai: "AI",
  "ai-connectors": "AI Connectors",
  ci: "CI/CD",
}
function categoryLabel(slug: string) {
  return (
    labels[slug] ??
    slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll("-", " ")
  )
}

function Listing({ plugin }: { plugin: MarketPlugin }) {
  const paid = isPaid(plugin.priceCents)
  return (
    <li className="min-w-0">
      <a
        href={`/plugins/${encodeURIComponent(plugin.id)}`}
        className={`group flex h-full flex-col rounded-2xl border border-line bg-surface p-4 shadow-(--shadow-card) transition hover:border-accent-line hover:shadow-md sm:p-5 [overflow-wrap:anywhere] ${focusRing}`}
      >
        <div className="flex items-center gap-3">
          <IconTile seed={plugin.id} name={plugin.name} />
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-bold leading-5 tracking-tight group-hover:text-accent">
              {plugin.name}
            </h2>
            <p className="mt-1 text-xs text-ink-2">
              {categoryLabel(plugin.category)} · by {plugin.author}
            </p>
          </div>
          <span
            className={`shrink-0 rounded-lg px-2.5 py-1 text-[13px] font-semibold ${paid ? "bg-accent-soft text-accent-deep" : "bg-good-soft text-good"}`}
          >
            {paid ? `${priceText(plugin.priceCents ?? 0)} USD` : "Free"}
          </span>
        </div>
        <p className="my-3 line-clamp-2 text-sm leading-5 text-ink-2 sm:line-clamp-3">
          {plugin.description}
        </p>
        <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-line pt-3 text-xs text-ink-2">
          <span className="mr-auto inline-flex items-center gap-1">
            <Icon path={icons.download} className="size-4" />
            {plugin.downloads} install{plugin.downloads === 1 ? "" : "s"}
          </span>
          {plugin.trust &&
          (plugin.trust.trustworthy > 0 || plugin.trust.untrustworthy > 0) ? (
            <span
              className="inline-flex items-center gap-1.5 text-xs font-medium"
              title="Community trust ratings for current version"
              aria-label={`${plugin.trust.trustworthy} trustworthy, ${plugin.trust.untrustworthy} not trustworthy`}
            >
              <span className="text-good">
                <span aria-hidden="true">👍</span> {plugin.trust.trustworthy}
              </span>
              {plugin.trust.untrustworthy > 0 ? (
                <span className="text-bad">
                  <span aria-hidden="true">🚩</span> {plugin.trust.untrustworthy}
                </span>
              ) : null}
            </span>
          ) : null}
          {plugin.securityStatus && (
            <Badge
              status={plugin.securityStatus}
              label={reviewLabel(plugin.securityStatus)}
              className="!border-transparent !bg-transparent !px-0 !text-xs"
            />
          )}
          <Icon path={icons.chevronRight} className="size-4 text-accent" />
        </div>
      </a>
    </li>
  )
}

const control = `min-w-0 rounded-xl border border-line-strong bg-surface px-3 text-sm font-medium h-11 ${focusRing}`

export default function Home() {
  usePageTitle(null)
  const [state, setState] = useState<CatalogState>(defaultCatalogState)
  const [input, setInput] = useState("")
  const [ready, setReady] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [catalog, setCatalog] = useState<Catalog>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const results = useRef<HTMLDivElement>(null)
  const paging = useRef(false)

  useEffect(() => {
    const restored = parseCatalogState(location.search)
    setState(restored)
    setInput(restored.q)
    setReady(true)
  }, [])

  useEffect(() => {
    if (input === state.q) return
    const timer = setTimeout(
      () => setState((prev) => ({ ...prev, q: input, page: 1 })),
      input ? 250 : 0,
    )
    return () => clearTimeout(timer)
  }, [input, state.q])

  useEffect(() => {
    if (!ready) return
    const next = writeCatalogState(new URLSearchParams(location.search), state)
    if (next)
      history.replaceState(
        history.state,
        "",
        next.size ? `?${next}` : location.pathname,
      )
    const controller = new AbortController()
    const { signal } = controller
    setBusy(true)
    setError(false)
    async function load() {
      const res = await fetch(`/api/plugins?${catalogApiParams(state)}`, {
        signal,
        cache: "no-store",
      })
      if (!res.ok) throw new Error("Catalog unavailable")
      const data: Catalog = await res.json()
      if (signal.aborted) return
      const last = Math.max(1, Math.ceil(data.total / PAGE_SIZE))
      if (state.page > last) {
        setState({ ...state, page: last })
        return
      }
      setCatalog(data)
      setBusy(false)
      if (paging.current) {
        paging.current = false
        results.current?.focus({ preventScroll: true })
        results.current?.scrollIntoView()
      }
    }
    load().catch(() => {
      if (signal.aborted) return
      setError(true)
      setBusy(false)
    })
    return () => controller.abort()
  }, [state, ready, retry])

  function patch(changes: Partial<CatalogState>) {
    setState((prev) => ({ ...prev, page: 1, ...changes }))
  }
  function clear() {
    setInput("")
    patch({ ...defaultCatalogState, sort: state.sort })
  }
  const count = Number(!!state.category) + Number(state.price !== "all")
  const filtered = count > 0 || !!state.q.trim()
  const facets = catalog?.facets ?? []
  const pages = Math.ceil((catalog?.total ?? 0) / PAGE_SIZE)
  return (
    <div className="mx-auto max-w-[1200px] px-4 py-4 sm:px-6 sm:py-8 lg:px-8">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
            Discover plugins
          </h1>
          <p className="mt-1 hidden text-sm text-ink-2 sm:block">
            Add skills, tools and apps to your open-bot desktop.
          </p>
        </div>
        <div className="relative md:w-1/2">
          <Icon
            path={icons.search}
            className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-ink-3"
          />
          <input
            type="search"
            id="catalog-search"
            aria-label="Search plugins by name, id, tag or author"
            placeholder="Search plugins, tags or authors"
            value={input}
            onChange={(e) => setInput(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setInput("")
            }}
            className={`h-12 w-full rounded-xl border border-line-strong bg-surface pl-12 pr-4 text-base placeholder:text-ink-3 ${focusRing}`}
          />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2 sm:mt-6">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="filters"
          className={`${control} flex flex-1 items-center justify-center gap-2 sm:hidden`}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon
            path="M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z"
            className="size-4"
          />{" "}
          Filters {count || ""}
        </button>
        <div
          id="filters"
          className={`${expanded ? "flex" : "hidden"} order-last w-full flex-wrap gap-2 sm:order-first sm:flex sm:w-auto`}
        >
          <select
            aria-label="Category"
            value={state.category}
            onChange={(e) => patch({ category: e.currentTarget.value })}
            className={`${control} flex-1 sm:w-52 sm:flex-none`}
          >
            <option value="">All categories</option>
            {state.category &&
              !facets.some((f) => f.category === state.category) && (
                <option value={state.category}>
                  {categoryLabel(state.category)}
                </option>
              )}
            {facets.map((f) => (
              <option key={f.category} value={f.category}>
                {categoryLabel(f.category)} ({f.count})
              </option>
            ))}
          </select>
          <div
            role="group"
            aria-label="Price"
            className="flex rounded-xl border border-line bg-surface p-1"
          >
            {(["all", "free", "paid"] as const).map((price) => (
              <button
                key={price}
                type="button"
                aria-pressed={state.price === price}
                onClick={() => patch({ price })}
                className={`h-9 rounded-lg px-2 text-[13px] font-medium capitalize text-ink-2 hover:bg-sunken aria-pressed:bg-accent aria-pressed:text-white sm:px-4 ${focusRing}`}
              >
                {price === "all" ? "All prices" : price}
              </button>
            ))}
          </div>
        </div>
        <label
          className={`${control} ml-auto flex flex-1 items-center justify-center gap-2 focus-within:border-accent sm:flex-none`}
        >
          <Icon
            path="M3 6h12M3 11h9M3 16h6M18 5v14m-3-3 3 3 3-3"
            className="size-4 shrink-0 text-ink-2"
          />
          <select
            id="catalog-sort"
            aria-label="Sort plugins"
            className="h-full min-w-0"
            value={state.sort}
            onChange={(e) =>
              patch({ sort: e.currentTarget.value as CatalogState["sort"] })
            }
          >
            {SORT_KEYS.map((k) => (
              <option key={k} value={k}>
                {sortLabels[k]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div
        ref={results}
        tabIndex={-1}
        className="flex scroll-mt-16 flex-wrap items-center gap-3 py-3 text-[13px] text-ink-2 outline-none sm:py-4"
      >
        <span aria-live="polite">
          {busy
            ? "Updating…"
            : !catalog || error
              ? ""
              : `${catalog.total} plugin${catalog.total === 1 ? "" : "s"}${pages > 1 ? ` · Page ${state.page} of ${pages}` : ""}`}
        </span>
        {state.category && (
          <button
            className="text-accent sm:hidden"
            onClick={() => patch({ category: "" })}
          >
            {categoryLabel(state.category)} ×
          </button>
        )}
        {state.price !== "all" && (
          <button
            className="capitalize text-accent sm:hidden"
            onClick={() => patch({ price: "all" })}
          >
            {state.price} ×
          </button>
        )}
        {filtered && (
          <button
            className="font-semibold text-accent hover:underline"
            onClick={clear}
          >
            Clear filters
          </button>
        )}
      </div>
      {ready && new URLSearchParams(location.search).has("loginError") && (
        <p role="alert" className="mb-4 text-bad">
          Sign-in failed.{" "}
          <a href="/account" className="underline">
            Try again
          </a>
        </p>
      )}
      {error ? (
        <EmptyState
          title="Couldn’t load plugins"
          action={<Button onClick={() => setRetry(retry + 1)}>Retry</Button>}
        >
          Check your connection and try again.
        </EmptyState>
      ) : !catalog ? (
        <CatalogSkeleton rows={6} />
      ) : !catalog.plugins.length ? (
        <EmptyState
          title={filtered ? "No matching plugins" : "No plugins published yet"}
          action={
            filtered ? (
              <Button onClick={clear}>Clear filters</Button>
            ) : (
              <a className={buttonClasses("primary", "md")} href="/publish">
                Publish a plugin
              </a>
            )
          }
        >
          {filtered
            ? "Try a different search or category."
            : "Share your first plugin with the community."}
        </EmptyState>
      ) : (
        <>
          <ul
            aria-busy={busy}
            className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3"
          >
            {catalog.plugins.map((plugin) => (
              <Listing key={plugin.id} plugin={plugin} />
            ))}
          </ul>
          {pages > 1 && (
            <nav
              aria-label="Results pages"
              className="mt-6 flex items-center justify-center gap-4 text-sm"
            >
              <Button
                variant="secondary"
                disabled={busy || state.page <= 1}
                onClick={() => {
                  paging.current = true
                  patch({ page: state.page - 1 })
                }}
              >
                Previous
              </Button>
              {state.page} / {pages}
              <Button
                variant="secondary"
                disabled={busy || state.page >= pages}
                onClick={() => {
                  paging.current = true
                  patch({ page: state.page + 1 })
                }}
              >
                Next
              </Button>
            </nav>
          )}
        </>
      )}
    </div>
  )
}
