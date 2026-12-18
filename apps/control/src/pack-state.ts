import type { Db, Persona } from "@open-bot/db"
import { managedPlugin } from "./pack-plugin-state"
import type { PackPlugin } from "./pack-plugins"
import type { PackResources } from "./pack-resources"
import { teamMode } from "./team"

export type Definition = {
  name: string
  description: string
  dependencies: string[]
  priority: number
  essential?: boolean
  allowCopies?: boolean
  allowAdditions?: boolean
  personas: Omit<Persona, "userId" | "createdAt" | "skillsExtra" | "mcpExtra">[]
  plugins: PackPlugin[]
  resources: PackResources
}
export type Pack = {
  id: string
  draft: Definition
  live: number
  trial?: string
  history: { content: Definition; actor: string; at: number }[]
  targets: string[]
  editors: string[]
  managers: string[]
  requests: string[]
  mode: "available" | "recommended" | "required"
  discoverable: boolean
  auto: boolean
  choices: Record<string, boolean>
  inherit: string[]
}
export type Catalog = {
  version: number
  groups: { id: string; name: string; members: string[] }[]
  packs: Pack[]
  creators: string[]
}
export const catalogKey = "team-packs:v1"
export function catalog(db: Db): Catalog {
  const raw = db.getSetting(catalogKey)
  return raw
    ? JSON.parse(raw)
    : { version: 0, packs: [], groups: [], creators: [] }
}
export function acceptsPack(p: Pack, user: string) {
  return p.mode === "required" || (p.choices[user] ?? p.mode === "recommended")
}
export function audience(db: Db, c: Catalog, user: string) {
  const groups = c.groups
    .filter((g) => g.members.includes(user))
    .map((g) => g.id)
  const targets = new Set([
    "*",
    `user:${user}`,
    ...groups.map((id) => `group:${id}`),
    ...db
      .userVikingProjectMemberships(user)
      .filter((m) => db.vikingProjectById(m.projectId)?.archivedAt === null)
      .map((m) => `project:${m.projectId}`),
  ])
  const direct = c.packs.filter((p) => p.targets.some((t) => targets.has(t)))
  const effective = new Map<
    string,
    Definition & { id: string; revision: number }
  >()
  function add(p: Pack) {
    if (effective.has(p.id)) return
    const revision =
      p.trial && groups.includes(p.trial) ? p.history.length : p.live
    const content = p.history[revision - 1]?.content
    if (!content) throw Error("Unpublished dependency")
    effective.set(p.id, { ...content, id: p.id, revision })
    for (const id of content.dependencies) {
      const child = c.packs.find((x) => x.id === id)
      if (!child || (!direct.includes(child) && !p.inherit.includes(id)))
        throw Error("Restricted dependency")
      add(child)
    }
  }
  for (const p of direct)
    if (
      (p.live || (p.trial && groups.includes(p.trial))) &&
      acceptsPack(p, user)
    )
      add(p)
  const packs = [...effective.values()].sort((a, b) => b.priority - a.priority)
  const plugins = new Map<string, { plugin: PackPlugin; owner: string }>()
  for (const pack of packs)
    for (const plugin of pack.plugins) {
      const { scope, id, groupId } = plugin
      if (scope === "group" && (!groupId || !groups.includes(groupId)))
        throw Error(`Missing group for ${id}`)
      const owner =
        scope === "group"
          ? `group:${groupId}`
          : scope === "pack"
            ? `pack:${pack.id}`
            : scope === "organization"
              ? "organization"
              : user
      const prev = plugins.get(id)
      if (
        prev &&
        (prev.owner !== owner ||
          prev.plugin.version !== plugin.version ||
          prev.plugin.snapshot !== plugin.snapshot)
      )
        throw Error(`Conflicting plugin: ${id}`)
      if (!prev) plugins.set(id, { plugin: { ...plugin }, owner })
      else
        for (const [field, rule] of Object.entries(plugin.settings ?? {})) {
          const settings = { ...prev.plugin.settings }
          prev.plugin.settings = settings
          const existing = settings[field]
          if (
            existing?.mode === "enforced" &&
            rule.mode === "enforced" &&
            existing.value !== rule.value
          )
            throw Error(`Conflicting enforced settings for ${id}`)
          if (!existing || rule.mode === "enforced") settings[field] = rule
        }
    }
  return { direct, packs, plugins }
}

export type ActivePack = Definition & { id: string; revision: number }

export function activeUserPacks(db: Db, userId: string): ActivePack[] {
  if (teamMode(db) !== "team" || !db.getSetting(catalogKey)) return []
  const user = db.userById(userId)
  if (!user || user.disabled) return []
  try {
    return audience(db, catalog(db), userId).packs
  } catch {
    return []
  }
}

// Bind shared access only after the exact approved installation has landed.
export function packBinding(db: Db, user: string, id: string): string | null {
  const managed = managedPlugin(db, user, id)
  if (!managed) return user
  const account = db.userById(user)
  if (
    managed.retired ||
    teamMode(db) !== "team" ||
    !account ||
    account.disabled
  )
    return null
  try {
    const grant = audience(db, catalog(db), user).plugins.get(id)
    if (
      !grant ||
      grant.plugin.snapshot !== managed.snapshot ||
      grant.plugin.version !== db.installedPlugin(user, id)?.version
    )
      return null
    return grant.owner
  } catch {
    return null
  }
}
