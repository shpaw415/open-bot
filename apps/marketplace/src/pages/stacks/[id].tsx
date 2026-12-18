"use dynamic"
import { useLoader } from "frame-master-plugin-cloudflare-pages-dynamic-ssr/client/hooks"
import {
  createLoader,
  createPageConfig,
  type PluginEventContext,
} from "frame-master-plugin-cloudflare-pages-dynamic-ssr/server"
import { Badge, CopyButton, EmptyState, IconTile } from "../../components/ui"
import { usePageTitle } from "../../hooks/usePath"
import { dateText, priceText } from "../../lib/format"
import { Markdown } from "../../lib/markdown"
import {
  getStackDetail,
  type MarketStackDetail,
  safeDecodeParam,
  stacksSchemaSelfCheck,
} from "../../lib/stacks"

type StackPageData =
  | { ok: false; error: string }
  | { ok: true; detail: MarketStackDetail }

function stackIdFromParams(params: { id?: string | string[] }): string | null {
  const raw = Array.isArray(params.id) ? params.id[0] : params.id
  return safeDecodeParam(raw)
}

export const ssr_configs = createPageConfig({
  callback() {
    return { ttl: 0 }
  },
})

export const loader_stack = createLoader({
  name: "stack",
  async callback(ctx): Promise<StackPageData> {
    const event = ctx as PluginEventContext<Env, "id", unknown>
    const id = stackIdFromParams(event.params)
    if (!id) return { ok: false, error: "Invalid stack id" }
    const schema = await stacksSchemaSelfCheck(event.env.DB)
    if (!schema.ok) return { ok: false, error: schema.error }
    const detail = await getStackDetail(event.env.DB, id)
    if (!detail) return { ok: false, error: "Stack not found" }
    return { ok: true, detail }
  },
})

function StackBadgeTile({
  id,
  name,
  icon,
}: {
  id: string
  name: string
  icon: string | null
}) {
  if (icon && /[^\x00-\x7f]/.test(icon)) {
    return (
      <span
        aria-hidden="true"
        className="grid size-11 shrink-0 place-items-center rounded-xl border border-line bg-sunken text-2xl leading-none"
      >
        {icon}
      </span>
    )
  }
  return <IconTile seed={id} name={name} />
}

export default function StackDetailPage() {
  const loaded = useLoader<StackPageData>("stack")
  const detail = loaded?.ok ? loaded.detail : null

  usePageTitle(
    detail ? `${detail.stack.name} — open-bot stack` : "Plugin Stack — open-bot",
  )

  if (!loaded || !loaded.ok) {
    return (
      <section className="mx-auto max-w-[960px] px-4 py-10">
        <EmptyState title="Stack unavailable">
          {loaded && !loaded.ok ? loaded.error : "Loading stack…"}
        </EmptyState>
      </section>
    )
  }

  const { stack, manifest, members, versions } = loaded.detail
  const previewCmd = `ob-stack preview ${stack.id} --source market`
  const installCmd = `ob-stack install ${stack.id} --source market --digest <SHA256> --yes`

  return (
    <section className="mx-auto max-w-[960px] px-4 py-8 sm:px-6 lg:px-8">
      <a
        href="/stacks"
        className="text-xs font-medium text-ink-2 hover:text-accent"
      >
        ← All Plugin Stacks
      </a>

      <div className="mt-4 flex flex-col gap-4 rounded-2xl border border-line bg-surface p-6">
        <div className="flex items-start gap-4">
          <StackBadgeTile id={stack.id} name={stack.name} icon={stack.icon} />
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-bold tracking-tight">{stack.name}</h1>
            <p className="mt-1 text-sm text-ink-2">
              {stack.id} · v{stack.version} · by {stack.author} ·{" "}
              {stack.downloads} installs
            </p>
            <p className="mt-3 text-sm">{stack.description}</p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <Badge status="neutral" label={stack.category} />
              <Badge status="neutral" label={`${stack.pluginCount} plugins`} />
              {stack.hasTour ? (
                <Badge status="approved" label="Guided tour" />
              ) : null}
              {stack.hasPaid ? (
                <Badge status="pending" label="Includes paid plugin" />
              ) : null}
              {stack.hasUnreviewed ? (
                <Badge status="unreviewed" label="Includes unreviewed plugin" />
              ) : null}
            </div>
          </div>
        </div>
        <div className="space-y-2 rounded-lg border border-line bg-canvas p-3 text-xs">
          {stack.hasUnreviewed ? (
            <>
              <p className="text-ink-2">
                This stack includes an oversized plugin whose payload was not
                automatically security-reviewed. Review permissions and community
                trust ratings and install manually in your open-bot{" "}
                <strong>Dashboard → Plugins → Stacks</strong> (agent CLI installs
                are blocked for unreviewed plugins).
              </p>
              <div className="flex items-center justify-between gap-2 font-mono text-ink-2">
                <code className="overflow-x-auto">{previewCmd}</code>
                <CopyButton text={previewCmd} label="Copy preview command" />
              </div>
            </>
          ) : (
            <>
              <p className="text-ink-2">
                Install from Dashboard (<strong>Plugins → Stacks</strong>) or via
                CLI (review permissions first):
              </p>
              <div className="flex items-center justify-between gap-2 font-mono">
                <code className="overflow-x-auto">{previewCmd}</code>
                <CopyButton text={previewCmd} label="Copy preview command" />
              </div>
              <div className="flex items-center justify-between gap-2 font-mono text-ink-2">
                <code className="overflow-x-auto">{installCmd}</code>
                <CopyButton text={installCmd} label="Copy install command" />
              </div>
            </>
          )}
        </div>
      </div>

      <h2 className="mt-8 text-lg font-bold">
        Included Plugins ({members.length})
      </h2>
      <ul className="mt-3 grid gap-3 sm:grid-cols-2">
        {members.map((m) => (
          <li
            key={m.pluginId}
            className="rounded-xl border border-line bg-surface p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <a
                href={`/plugins/${encodeURIComponent(m.pluginId)}`}
                className="font-semibold hover:text-accent"
              >
                {m.name ?? m.pluginId}
              </a>
              <div className="flex flex-wrap items-center gap-1.5">
                {m.optional ? <Badge status="neutral" label="Optional" /> : null}
                {m.securityStatus === "unreviewed" ? (
                  <Badge status="unreviewed" label="Unreviewed" />
                ) : null}
                {!m.available ? (
                  <Badge status="rejected" label="Unavailable" />
                ) : m.priceCents && m.priceCents > 0 ? (
                  <Badge status="pending" label={priceText(m.priceCents)} />
                ) : (
                  <Badge status="approved" label="Free" />
                )}
              </div>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {m.pluginId}
              {m.pinnedVersion
                ? ` · pinned v${m.pinnedVersion}`
                : m.resolvedVersion
                  ? ` · latest v${m.resolvedVersion}`
                  : ""}
              {!m.available ? " · unavailable" : ""}
            </p>
            {m.role ? <p className="mt-2 text-sm">{m.role}</p> : null}
          </li>
        ))}
      </ul>

      {manifest.tours && manifest.tours.length > 0 ? (
        <div className="mt-8">
          <h2 className="text-lg font-bold">
            Included Guided Tours ({manifest.tours.length})
          </h2>
          <ul className="mt-3 space-y-3">
            {manifest.tours.map((tour) => {
              const title =
                typeof tour.title === "string" ? tour.title : tour.title.en
              return (
                <li
                  key={tour.id}
                  className="rounded-xl border border-line bg-surface p-4"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">{title}</span>
                    <Badge
                      status="approved"
                      label={`${tour.steps.length} steps`}
                    />
                  </div>
                  <ol className="mt-2 list-inside list-decimal space-y-1 text-xs text-ink-2">
                    {tour.steps.map((s) => (
                      <li key={s.id}>
                        {typeof s.title === "string" ? s.title : s.title.en} (
                        <code>{s.page}</code>)
                      </li>
                    ))}
                  </ol>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      {manifest.workflowGuide ? (
        <div className="mt-8 rounded-2xl border border-line bg-surface p-6">
          <h2 className="mb-3 text-lg font-bold">Workflow Guide</h2>
          <Markdown source={manifest.workflowGuide} />
        </div>
      ) : null}

      {versions.length > 0 ? (
        <div className="mt-8 rounded-2xl border border-line bg-surface p-6">
          <h2 className="mb-3 text-lg font-bold">Versions</h2>
          <ul className="space-y-2 text-sm">
            {versions.map((v) => (
              <li
                key={v.version}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-2"
              >
                <span className="font-mono font-semibold">v{v.version}</span>
                {v.notes ? <span className="text-ink-2">{v.notes}</span> : null}
                <span className="ml-auto font-mono text-xs text-ink-2">
                  {dateText(v.createdAt) || "unknown date"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
