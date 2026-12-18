import { useEffect, useState } from "react"
import {
  Badge,
  CatalogSkeleton,
  EmptyState,
  focusRing,
  IconTile,
} from "../../components/ui"
import { usePageTitle } from "../../hooks/usePath"
import type { MarketStack } from "../../lib/stacks"

type StacksResponse = {
  stacks: MarketStack[]
  total: number
  facets: { category: string; count: number }[]
}

export default function StacksPage() {
  usePageTitle("Plugin Stacks — open-bot marketplace")
  const [q, setQ] = useState("")
  const [category, setCategory] = useState("")
  const [hasTour, setHasTour] = useState(false)
  const [data, setData] = useState<StacksResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams()
    if (q.trim()) params.set("q", q.trim())
    if (category) params.set("category", category)
    if (hasTour) params.set("hasTour", "1")
    fetch(`/api/stacks?${params.toString()}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return (await res.json()) as StacksResponse
      })
      .then((json) => {
        setData(json)
        setError(null)
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : "Failed to load stacks")
      })
    return () => controller.abort()
  }, [q, category, hasTour])

  return (
    <section className="mx-auto max-w-[1200px] px-4 py-8 sm:px-6 lg:px-8">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Plugin Stacks</h1>
          <p className="mt-1 text-sm text-ink-2">
            Curated packs of published plugins with end-to-end guided workflow tours.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search stacks…"
            aria-label="Search stacks"
            className="h-10 rounded-lg border border-line bg-surface px-3 text-sm"
          />
          <label className="flex h-10 items-center gap-2 rounded-lg border border-line bg-surface px-3 text-xs font-medium text-ink-2">
            <input
              type="checkbox"
              checked={hasTour}
              onChange={(e) => setHasTour(e.target.checked)}
            />
            Guided tour included
          </label>
        </div>
      </div>

      {data?.facets && data.facets.length > 0 ? (
        <div className="mb-5 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setCategory("")}
            className={`rounded-full border px-3 py-1 text-xs font-medium ${
              category === ""
                ? "border-accent bg-accent text-white"
                : "border-line bg-surface text-ink-2 hover:border-accent-line"
            }`}
          >
            All ({data.facets.reduce((sum, f) => sum + f.count, 0)})
          </button>
          {data.facets.map((f) => (
            <button
              key={f.category}
              type="button"
              onClick={() => setCategory(f.category)}
              className={`rounded-full border px-3 py-1 text-xs font-medium ${
                category === f.category
                  ? "border-accent bg-accent text-white"
                  : "border-line bg-surface text-ink-2 hover:border-accent-line"
              }`}
            >
              {f.category} ({f.count})
            </button>
          ))}
        </div>
      ) : null}

      {error ? (
        <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-700">
          {error}
        </div>
      ) : !data ? (
        <CatalogSkeleton />
      ) : data.stacks.length === 0 ? (
        <EmptyState title="No plugin stacks yet">
          Publish a workflow stack from your open-bot dashboard or with ob-stack publish.
        </EmptyState>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {data.stacks.map((stack) => (
            <li key={stack.id} className="min-w-0">
              <a
                href={`/stacks/${encodeURIComponent(stack.id)}`}
                className={`group flex h-full flex-col rounded-2xl border border-line bg-surface p-4 shadow-(--shadow-card) transition hover:border-accent-line hover:shadow-md sm:p-5 ${focusRing}`}
              >
                <div className="flex items-center gap-3">
                  {stack.icon && /[^\x00-\x7f]/.test(stack.icon) ? (
                    <span
                      aria-hidden="true"
                      className="grid size-11 shrink-0 place-items-center rounded-xl border border-line bg-sunken text-2xl leading-none"
                    >
                      {stack.icon}
                    </span>
                  ) : (
                    <IconTile seed={stack.id} name={stack.name} />
                  )}
                  <div className="min-w-0 flex-1">
                    <h2 className="text-base font-bold leading-5 tracking-tight group-hover:text-accent">
                      {stack.name}
                    </h2>
                    <p className="mt-1 text-xs text-ink-2">
                      by {stack.author} · v{stack.version}
                    </p>
                  </div>
                </div>
                <p className="mt-3 line-clamp-3 flex-1 text-sm text-ink-2">
                  {stack.description}
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-1.5">
                  <Badge status="neutral" label={`${stack.pluginCount} plugins`} />
                  {stack.hasTour ? <Badge status="approved" label="Guided tour" /> : null}
                  {stack.hasPaid ? <Badge status="pending" label="Includes paid" /> : null}
                  {stack.hasUnreviewed ? (
                    <Badge status="unreviewed" label="Includes unreviewed" />
                  ) : null}
                  <span className="ml-auto text-xs text-ink-2">
                    {stack.downloads} installs
                  </span>
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
