import type { Db, Persona } from "@open-bot/db"
import { HttpError } from "./http-error"
import { managedPlugin, serializePlugins } from "./pack-plugin-state"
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

// What a pack is to an install, read now rather than as the last sync left
// it. The stored state (`pack_plugin:`) says what a pack applied; the catalog
// says whether a pack still provides the plugin to this account — the
// question every sync asks. A pack's removal is followed by the sync that
// retires its installs (at once on a running desktop, at wake on a sleeping
// one), and until that sync has run the two disagree: the catalog is the
// truth. A catalog that cannot be read answers nothing, and the stored state
// decides.
export type PackHold = "held" | "released"

function pluginGranted(db: Db, userId: string, id: string): boolean | null {
  // The conditions under which a sync applies packs to an account at all.
  if (teamMode(db) !== "team" || db.userById(userId)?.disabled) return false
  try {
    return audience(db, catalog(db), userId).plugins.has(id)
  } catch {
    return null
  }
}

export function packHold(
  db: Db,
  userId: string,
  id: string,
): PackHold | null {
  const managed = managedPlugin(db, userId, id)
  if (!managed) return null
  const granted = pluginGranted(db, userId, id)
  if (granted === null) return managed.retired ? "released" : "held"
  return granted ? "held" : "released"
}

// What a personal change to a pack install answers. Neither state lets the
// install be changed in place. A held one is the pack's. A released one
// carries a payload this account was given only for as long as the pack
// provided it, so it is never switched on or swapped by a personal action:
// it is removed, and a personal copy may be installed in its place.
export function packRefusal(id: string, hold: PackHold): HttpError {
  return hold === "held"
    ? new HttpError(409, `${id} is managed by a team pack`, "plugin_managed", {
        next: [
          "a team administrator updates, changes or removes it from the pack",
          "to update it for everyone, an administrator runs ob-pack update (pack skill) or moves it from the pack's contents on the dashboard",
        ],
      })
    : new HttpError(
        409,
        `${id} was installed by a team pack that no longer provides it to this account; it cannot be changed in place`,
        "plugin_retired",
        {
          next: [
            `ob-plugin remove ${id}`,
            "then install your own copy, or ask a team administrator for the pack again",
          ],
        },
      )
}

// Personal installs, toggles and removals share one queue with the pack sync
// and are refused while a pack holds the install. A released one — its pack
// was removed, whether or not the sync has retired it yet — may be removed,
// and by nothing else.
export function personalMutation<T>(
  db: Db,
  userId: string,
  id: string,
  run: () => Promise<T>,
  removing = false,
): Promise<T> {
  return serializePlugins(userId, () => {
    const hold = packHold(db, userId, id)
    if (hold && !(removing && hold === "released"))
      throw packRefusal(id, hold)
    return run()
  })
}
