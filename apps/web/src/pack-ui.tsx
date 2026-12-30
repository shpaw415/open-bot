import { useDashboardText } from "./dashboard-language"
import { useEffect, useRef, useState } from "react"
import { normalizeSearchText } from "./search"
export type Entry = { id: string; name: string }
type Sync = {
  target: string
  applied: string
  state: string
  time: number
  error?: string
}
export type Draft = {
  name: string
  description: string
  priority: number
  essential?: boolean
  allowCopies?: boolean
  allowAdditions?: boolean
  dependencies: string[]
  resources: Record<string, unknown>
  personas: (Entry & { instruction: string })[]
  plugins: {
    id: string
    version: string
    // A frozen local release; it is refreshed from the administrator's
    // desktop, never from the marketplace.
    snapshot?: string
    scope?: string
    groupId?: string
    dependencyOverrides?: Record<string, string>
    settings?: Record<string, { mode: string; value: string }>
  }[]
}
export type Policy = {
  targets: string[]
  requests: string[]
  editors: string[]
  managers: string[]
  inherit: string[]
  auto: boolean
  discoverable: boolean
  trial?: string
}
export const modes = {
  required: "Obligatoire",
  recommended: "Recommandé",
  available: "À la demande",
}
export const englishModes = { required: "Required", recommended: "Recommended", available: "On request" }
const tabNames: Record<string, string> = {
  Général: "General", Contenu: "Content", Accès: "Access", Déploiement: "Deployment", Historique: "History",
  Tous: "All", "Mes packs": "My packs", Disponibles: "Available", Gestion: "Manage", Équipe: "Team", Synchronisation: "Sync", Activité: "Activity",
}
export function packTabLabel(id: string, fr: boolean) {
  return fr ? id : tabNames[id] ?? id
}
export type Pack = Entry & {
  description: string
  active: boolean
  chosen?: boolean
  knowledge?: { revision: number; error?: string } | null
  offered: boolean
  requested: boolean
  revision: number
  live?: number
  mode: keyof typeof modes
  items?: {
    personas: string[]
    plugins: { id: string; scope: string }[]
    databases?: {
      id: string
      name: string
      description: string
      scope: string
      groupId?: string
      plugins?: string[]
      tables: string[]
    }[]
    resources: string[]
  }
  draft?: Draft
  policy?: Policy
  history?: { content: Draft; actor: string; at: number }[]
  reach?: {
    direct: number
    active: number
    inherited: number
    trials: Record<string, number>
    eligibleTrials?: Record<string, number>
  }
}
export type Data = {
  me: string
  admin: boolean
  version: number
  changed?: string
  canCreate: boolean
  packs: Pack[]
  users: { id: string; email: string; sync?: Sync }[]
  groups: (Entry & { members: string[] })[]
  projects: Entry[]
  creators: string[]
  sources?: { personas: Entry[]; plugins: string[] }
  sync?: Sync | null
  audit: {
    actor: string
    op: string
    at: number
    id: string
    origin: string
    // What an update moved: the plugin and its releases.
    detail?: string
  }[]
}
export type Run = (op: string, fields?: object) => Promise<Data | undefined>
export const packsPath = "/api/team-packs"
// What `GET packsPath?releases=ID` names for each plugin of a pack's draft:
// a marketplace pin with the releases a pack may move it to — newest first,
// `eligible` once approved and past its security review, `latest` the first
// of those or null — or the frozen local snapshot it is, or why the listing
// could not be read.
export type PluginReleases = {
  id: string
  current: string
  latest?: string | null
  releases?: { version: string; createdAt: number; eligible: boolean }[]
  frozen?: boolean
  error?: string
}
export type ReleaseListing = { id: string; plugins: PluginReleases[] }
// The releases a pin may be moved to from a listing: the eligible ones, and
// the one pinned now so the choice always shows where the pack stands.
export function movableTo(release: PluginReleases, current: string) {
  const versions = (release.releases ?? [])
    .filter((x) => x.eligible)
    .map((x) => x.version)
  if (!versions.includes(current)) versions.push(current)
  return versions.sort((a, b) => compareVersions(b, a))
}
// Strict `X.Y.Z` releases, as a pack's marketplace pins are.
export function compareVersions(a: string, b: string) {
  const left = a.split(".").map(Number),
    right = b.split(".").map(Number)
  for (const i of [0, 1, 2]) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff) return diff < 0 ? -1 : 1
  }
  return 0
}
export function restricted(d: Draft, admin: boolean) {
  return (
    !admin &&
    !!(
      d.plugins.length ||
      d.dependencies.length ||
      Object.values(d.resources).some((v) => v !== undefined)
    )
  )
}
export function syncLabel(sync?: Sync | null, fr = true) {
  if (!fr) {
    if (!sync) return "No receipt"
    if (sync.state === "failed") return "Failed"
    if (sync.state === "pending wake") return "Next wake"
    return sync.state === "synced" && sync.target === sync.applied ? "Synced" : "Pending"
  }
  if (!sync) return "Aucun reçu"
  if (sync.state === "failed") return "Échec"
  if (sync.state === "pending wake") return "Au prochain réveil"
  return sync.state === "synced" && sync.target === sync.applied
    ? "Synchronisé"
    : "En attente"
}
export function revisions(value: string, packs: Entry[]) {
  return (
    value
      .split(",")
      .filter(Boolean)
      .map((item) => {
        const [id, rev] = item.split("@")
        return `${packs.find((p) => p.id === id)?.name ?? id} v${rev}`
      })
      .join(", ") || "aucune"
  )
}
export function delivery(p: Pack, sync?: Sync | null, fr = true) {
  const revision = (value?: string) =>
    value
      ?.split(",")
      .find((x) => x.startsWith(`${p.id}@`))
      ?.split("@")[1]
  const applied = revision(sync?.applied),
    target = revision(sync?.target)
  if (!p.active && !applied && !target) return null
  const installed =
    p.active &&
    target === String(p.revision) &&
    applied === target &&
    sync?.state === "synced"
  if (!fr) {
    const status = installed ? "Installed" : sync?.state === "synced" ? "Pending" : syncLabel(sync, false)
    return `${p.active ? "Assigned" : "Unassigned"} · ${status} · Target: ${target ? "v" + target : "—"} · Applied: ${applied ? "v" + applied : "—"}`
  }
  const status = installed
    ? "Installé"
    : sync?.state === "synced"
      ? "En attente"
      : syncLabel(sync)
  return `${p.active ? "Attribué" : "Non attribué"} · ${status} · Cible : ${target ? `v${target}` : "—"} · Appliquée : ${applied ? `v${applied}` : "—"}`
}
export function Knowledge({ p }: { p: Pack }) {
  const { tr } = useDashboardText()
  return p.knowledge ? (
    <small className={p.knowledge.error ? "tp-danger" : "tp-warn"}>
      OpenViking v{p.knowledge.revision} ·{" "}
      {p.knowledge.error
        ? tr("Échec : {0} Nouvelle tentative automatique ou via Synchroniser tout le monde.", p.knowledge.error)
        : tr("Écriture en attente")}
    </small>
  ) : null
}
export function mergeReceipts(base: Data, next: Data): Data {
  if (
    base.me !== next.me ||
    base.version !== next.version ||
    base.admin !== next.admin
  )
    return base
  const receipts = new Map(next.users.map((u) => [u.id, u.sync]))
  const work = new Map(next.packs.map((p) => [p.id, p.knowledge]))
  return {
    ...base,
    sync: next.sync,
    users: base.users.map((u) => ({ ...u, sync: receipts.get(u.id) })),
    packs: base.packs.map((p) => ({ ...p, knowledge: work.get(p.id) })),
  }
}
export const members = (data: Data) =>
  data.users.map((u) => ({ id: u.id, name: u.email }))
export const matches = (text: string, q: string) =>
  normalizeSearchText(text).includes(normalizeSearchText(q.trim()))
export function download(name: string, body: string) {
  const a = document.createElement("a")
  a.download = name
  a.href = URL.createObjectURL(
    new Blob([body], {
      type: name.endsWith(".csv") ? "text/csv" : "application/json",
    }),
  )
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
export function Tabs({
  items,
  value,
  select,
}: {
  items: string[]
  value: string
  select: (v: string) => void
}) {
  const { tr } = useDashboardText()
  const strip = useRef<HTMLDivElement>(null)
  const selected = items.indexOf(value)
  const [edges, setEdges] = useState({ left: false, right: false })
  useEffect(() => {
    const el = strip.current
    if (!el) return
    function measure() {
      if (el)
        setEdges({
          left: el.scrollLeft > 1,
          right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
        })
    }
    const active = el.querySelectorAll("button")[selected]
    if (active && el.scrollWidth > el.clientWidth)
      el.scrollLeft =
        active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2
    measure()
    el.addEventListener("scroll", measure)
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null
    observer?.observe(el)
    return () => {
      observer?.disconnect()
      el.removeEventListener("scroll", measure)
    }
  }, [selected])
  function arrow(direction: number, enabled: boolean) {
    return (
      <button
        type="button"
        className="tp-scroll"
        aria-label={direction < 0 ? tr("Onglets précédents") : tr("Onglets suivants")}
        disabled={!enabled}
        onClick={() => {
          const el = strip.current
          if (el) el.scrollLeft += direction * el.clientWidth * 0.75
        }}
      >
        {direction < 0 ? "‹" : "›"}
      </button>
    )
  }
  return (
    <div className="tp-rail">
      {arrow(-1, edges.left)}
      <div className="tp-tabs" ref={strip}>
        {items.map((item) => (
          <button
            type="button"
            key={item}
            aria-pressed={value === item}
            onClick={() => select(item)}
          >
            {packTabLabel(item, tr.fr)}
          </button>
        ))}
      </div>
      {arrow(1, edges.right)}
    </div>
  )
}
export function Picker({
  title,
  items,
  value,
  change,
}: {
  title: string
  items: Entry[]
  value: string[]
  change: (v: string[]) => void
}) {
  const { tr } = useDashboardText()
  const [q, search] = useState("")
  const choices = [
    ...items,
    ...value
      .filter((id) => !items.some((x) => x.id === id))
      .map((id) => ({ id, name: `Indisponible · ${id}` })),
  ].filter((x) => matches(x.name, q))
  return (
    <fieldset className="tp-picker">
      <legend>
        {title} · {value.length}
      </legend>
      {(items.length > 5 || q) && (
        <input
          type="search"
          aria-label={tr("Filtrer : {0}", title)}
          autoComplete="off"
          placeholder={tr("Rechercher…")}
          value={q}
          onChange={(e) => search(e.target.value)}
        />
      )}
      <div>
        {choices.map(({ id, name }) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={value.includes(id)}
              onChange={(e) =>
                change(
                  e.target.checked
                    ? [...value, id]
                    : value.filter((x) => x !== id),
                )
              }
            />
            {name}
          </label>
        ))}
        {!choices.length && <small>{tr("Aucun résultat")}</small>}
      </div>
    </fieldset>
  )
}
const frenchLabels: Record<string, string> = {
  name: "Nom",
  description: "Description",
  priority: "Priorité",
  essential: "Pack essentiel",
  allowCopies: "Copies",
  allowAdditions: "Ajouts personnels",
  instruction: "Instructions",
  skills: "Compétences",
  mcp: "Serveurs MCP",
  settings: "Paramètres",
  scope: "Base de données",
  groupId: "Groupe",
  version: "Version",
  agentsMd: "Instructions communes",
  defaults: "Valeurs par défaut",
  documents: "Documents",
  projectGrants: "Accès aux projets",
  tours: "Visites guidées",
  databases: "Bases SQLite partagées",
  automations: "Automatisations",
  snapshot: "Instantané",
  skillsNone: "Blocage des compétences",
  mcpNone: "Blocage MCP",
}
export function diff(
  before: Draft | undefined,
  after: Draft,
  packs: Entry[] = [],
  fr = true,
) {
  const labels: Record<string, string> = fr ? frenchLabels : {
    name: "Name", description: "Description", priority: "Priority", essential: "Required pack",
    allowCopies: "Copies", allowAdditions: "Personal additions", instruction: "Instructions",
    skills: "Skills", mcp: "MCP servers", settings: "Settings", scope: "Database",
    groupId: "Group", version: "Version", agentsMd: "Shared instructions", defaults: "Defaults",
    documents: "Documents", projectGrants: "Project access", tours: "Guided tours",
    databases: "Shared SQLite databases", automations: "Automations", snapshot: "Snapshot",
    skillsNone: "Block skills", mcpNone: "Block MCP",
  }
  const changes: string[] = []
  function compare(
    label: string,
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        const old = a[key] as Record<string, unknown> | undefined,
          next = b[key] as Record<string, unknown> | undefined
        const name =
          label === "Assistant"
            ? next?.name || old?.name || "Sans nom"
            : label === "Ressource"
              ? (labels[key] ?? key)
              : key
        const fields =
          old && next && label !== "Ressource"
            ? [...new Set([...Object.keys(old), ...Object.keys(next)])]
                .filter(
                  (k) => JSON.stringify(old[k]) !== JSON.stringify(next[k]),
                )
                .map((k) =>
                  ["scope", "version", "name"].includes(k)
                    ? `${labels[k]} : ${old[k] ?? "—"} → ${next[k] ?? "—"}`
                    : (labels[k] ?? k),
                )
            : []
        changes.push(
          `${old === undefined ? "+" : next === undefined ? "−" : "~"} ${label} ${name}${fields.length ? ` : ${fields.join(", ")}` : ""}`,
        )
      }
  }
  for (const key of ["personas", "plugins"] as const) {
    const index = (d?: Draft) =>
      Object.fromEntries((d?.[key] ?? []).map((x) => [x.id, x]))
    compare(
      key === "plugins" ? "Plugin" : "Assistant",
      index(before),
      index(after),
    )
  }
  compare("Ressource", before?.resources ?? {}, after.resources)
  for (const k of [
    "name",
    "description",
    "priority",
    "essential",
    "allowCopies",
    "allowAdditions",
  ] as const)
    if (before?.[k] !== after[k])
      changes.push(
        `${before ? "~" : "+"} ${labels[k]}${k === "description" ? "" : ` : ${before?.[k] ?? "—"} → ${after[k] ?? "—"}`}`,
      )
  for (const id of new Set([
    ...(before?.dependencies ?? []),
    ...after.dependencies,
  ])) {
    const added = after.dependencies.includes(id)
    if (added !== !!before?.dependencies.includes(id))
      changes.push(
        `${added ? "+" : "−"} ${fr ? "Dépendance" : "Dependency"} ${packs.find((x) => x.id === id)?.name ?? id}`,
      )
  }
  return changes.join("\n") || (fr ? "Contenu identique" : "Identical content")
}
