import { useState } from "react"
import { normalizeSearchText } from "./search"
export type Entry = { id: string; name: string }
type Sync = { state: string; time: number; error?: string }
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
    scope?: string
    groupId?: string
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
export type Pack = Entry & {
  description: string
  active: boolean
  offered: boolean
  requested: boolean
  revision: number
  live?: number
  mode: keyof typeof modes
  items?: {
    personas: string[]
    plugins: { id: string; scope: string }[]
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
  }
}
export type Data = {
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
  sync?: Sync
  audit: { actor: string; op: string; at: number; id: string; origin: string }[]
}
export type Run = (op: string, fields?: object) => Promise<Data | undefined>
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
  return (
    <div className="tp-tabs">
      {items.map((item) => (
        <button
          type="button"
          key={item}
          aria-pressed={value === item}
          onClick={() => select(item)}
        >
          {item}
        </button>
      ))}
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
          aria-label={`Filtrer : ${title}`}
          placeholder="Rechercher…"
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
        {!choices.length && <small>Aucun résultat</small>}
      </div>
    </fieldset>
  )
}
export function diff(before: Draft | undefined, after: Draft) {
  const changes: string[] = []
  function compare(
    label: string,
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key]))
        changes.push(
          `${!Object.hasOwn(a, key) ? "+" : !Object.hasOwn(b, key) ? "−" : "~"} ${label} ${key}`,
        )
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
  if (
    !before ||
    [
      "name",
      "description",
      "priority",
      "essential",
      "allowCopies",
      "allowAdditions",
      "dependencies",
    ].some(
      (k) =>
        JSON.stringify(before[k as keyof Draft]) !==
        JSON.stringify(after[k as keyof Draft]),
    )
  )
    changes.push("Paramètres ou dépendances modifiés")
  return changes.join("\n") || "Contenu identique"
}
