import type { CronJob, Db, InstalledPlugin, User } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { endpoint, isRunning } from "./docker"
import { names } from "./env"
import {
  activePackCronMap,
  activePackDocuments,
  activePackSkills,
  activePackSummaries,
  listReferenceMcp,
  listReferenceTours,
  packContentSummary,
} from "./pack-references"
import { managedPackDesktopSkillNames } from "./pack-resources-desktop"
import { listPersonas, seedSkillDescriptions } from "./personas"
import { composerNames } from "./plugin-names"
import { pluginPageJson } from "./plugin-pages"
import { slugifyName } from "./projects"
import { desktopReports, summarizeByPlugin } from "./reports"
import {
  resolveUserSharedProjectMounts,
  sharedProjectApiId,
} from "./shared-projects"
import { sharedVikingActive } from "./team"
import { accessibleVikingProjects } from "./viking-projects"
import { createVikingSkills } from "./viking-skills"
import {
  resolveVikingTargetForUser,
  vikingPersonalSkillsRoot,
} from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { vikingUserKey } from "./viking-user"

export type RefItem = {
  id: string
  name: string
  detail: string
  hint: string
  /** Extra names this item answers to (exact/partial/embedded like name). */
  aliases?: string[]
  /** Disambiguated label shown when multiple items match a query. */
  displayLabel?: string
}

export type RefSectionResult =
  | RefItem[]
  | { items: RefItem[]; partial?: boolean }

export type RefSection = {
  items: (db: Db, userId: string) => Promise<RefSectionResult>
}

export type RefMatch =
  | { status: "found"; item: RefItem }
  | { status: "ambiguous"; names: string[] }
  | { status: "missing"; reportQuery?: string }

export type RefToken = { section: string; query: string }

export const refSectionLabels: Record<string, string> = {
  personas: "persona",
  persona: "persona",
  automatisation: "automation",
  automatisations: "automation",
  skills: "skill",
  skill: "skill",
  projects: "project",
  project: "project",
  reports: "plugin report",
  report: "plugin report",
  plugins: "plugin",
  plugin: "plugin",
  packs: "team pack",
  pack: "team pack",
  docs: "team document",
  doc: "team document",
  documents: "team document",
  document: "team document",
  mcp: "MCP server",
  tours: "guided tour",
  tour: "guided tour",
}

function packSkillRefItems(db: Db, userId: string): {
  items: RefItem[]
  runtimeNames: Set<string>
} {
  const packSkills = activePackSkills(db, userId)
  const runtimeNames = managedPackDesktopSkillNames(db, userId)
  const items: RefItem[] = []
  for (const skill of packSkills) {
    runtimeNames.add(skill.runtimeName)
    items.push({
      id: skill.runtimeName,
      name: skill.name,
      displayLabel: `${skill.name} (team pack "${skill.packName}")`,
      aliases: skill.aliases,
      detail: `team pack "${skill.packName}" skill: ${skill.description}`,
      hint: `read-only skill from team pack "${skill.packName}"; load it with the skill tool using "${skill.runtimeName}" (or read with ob-skill get ${skill.runtimeName}, file ${skill.path})`,
    })
  }
  return { items, runtimeNames }
}

async function runningSeedSkillRefItems(
  db: Db,
  userId: string,
  excludeNames: Set<string>,
): Promise<RefItem[]> {
  if (!db.desktop(userId)) return []
  if (!(await isRunning(names(userId).opencode).catch(() => false))) return []
  const seeds = await seedSkillDescriptions(userId).catch(
    () => new Map<string, string>(),
  )
  const items: RefItem[] = []
  for (const [seedName, description] of seeds.entries()) {
    if (excludeNames.has(seedName)) continue
    items.push({
      id: `seed:${seedName}`,
      name: seedName,
      aliases: [`builtin/${seedName}`],
      displayLabel: `${seedName} (built-in)`,
      detail: description
        ? `built-in seed skill: ${description}`
        : "built-in seed skill",
      hint: `built-in read-only skill; load it with the skill tool using "${seedName}" (file /home/agent/.config/opencode/skills/${seedName}/SKILL.md)`,
    })
  }
  return items
}

async function skillItems(db: Db, userId: string): Promise<RefSectionResult> {
  const user = db.userById(userId)
  if (!user || user.disabled) return []
  const items: RefItem[] = []
  const personalOpenVikingNames = new Set<string>()
  const { items: packItems, runtimeNames } = packSkillRefItems(db, userId)
  let partial = false
  if (sharedVikingActive(db)) {
    try {
      const target = await resolveVikingTargetForUser(db, userId, user.role)
      const seen = new Set<string>()
      const addFrom = async (
        accountId: string,
        targetUri: string,
        scopeLabel: string,
        scopeFlag: string,
        aliasPrefix: string,
      ) => {
        try {
          const headers = await target.headersFor({ accountId })
          const client = createVikingSkills(target.baseUrl, "", fetch, {
            headers,
            targetUri,
          })
          for (const skill of await client.list()) {
            const key = `${scopeLabel}:${skill.name}`
            if (seen.has(key)) continue
            seen.add(key)
            if (scopeLabel === "personal")
              personalOpenVikingNames.add(skill.name)
            const flag = scopeFlag ? ` ${scopeFlag}` : ""
            items.push({
              id: scopeLabel === "personal" ? skill.name : key,
              name: skill.name,
              aliases: [`${aliasPrefix}/${skill.name}`],
              displayLabel: `${skill.name} (${scopeLabel})`,
              detail: `${scopeLabel} skill: ${skill.description}`,
              hint: `read or replace with ob-skill (get ${skill.name}${flag} / save ${skill.name}${flag})`,
            })
          }
        } catch {
          partial = true
        }
      }
      await addFrom(
        COMPANY_ACCOUNT_ID,
        vikingPersonalSkillsRoot(userId),
        "personal",
        "",
        "personal",
      )
      await addFrom(
        COMPANY_ACCOUNT_ID,
        "viking://agent/skills",
        "company",
        "--scope company",
        "company",
      )
      for (const access of accessibleVikingProjects(db, user, false)) {
        await addFrom(
          access.project.accountId,
          "viking://agent/skills",
          `project:${access.project.slug}`,
          `--scope project --project ${access.project.slug}`,
          `project/${access.project.slug}`,
        )
      }
    } catch {
      partial = true
    }
  } else {
    const desktop = db.desktop(userId)
    if (desktop) {
      try {
        const base = await endpoint(userId, "viking", 1933)
        const client = createVikingSkills(base, vikingUserKey(desktop.vikingKey))
        const skills = await client.list()
        for (const skill of skills) {
          personalOpenVikingNames.add(skill.name)
          items.push({
            id: skill.name,
            name: skill.name,
            aliases: [`personal/${skill.name}`],
            displayLabel: `${skill.name} (personal)`,
            detail: `custom skill: ${skill.description}`,
            hint: `read or replace with ob-skill (get ${skill.name} / save ${skill.name})`,
          })
        }
      } catch (error) {
        if (!packItems.length) throw error
        partial = true
      }
    }
  }
  items.push(...packItems)
  const excludeSeeds = new Set([...personalOpenVikingNames, ...runtimeNames])
  items.push(...(await runningSeedSkillRefItems(db, userId, excludeSeeds)))
  return partial ? { items, partial: true } : items
}

async function personaItems(db: Db, userId: string): Promise<RefItem[]> {
  return listPersonas(db, userId).map((persona) => {
    if (persona.teamPack) {
      let policy: { copy?: boolean; extend?: boolean } = {}
      try {
        policy = JSON.parse(
          db.getSetting(`pack_persona_policy:${userId}:${persona.id}`) ?? "{}",
        ) as { copy?: boolean; extend?: boolean }
      } catch {
        policy = {}
      }
      const extras = [
        policy.extend ? "extra skills/MCP additions allowed" : "",
        policy.copy ? "personal duplicate allowed" : "",
      ].filter(Boolean)
      return {
        id: persona.id,
        name: persona.name,
        displayLabel: `${persona.name} (team pack "${persona.teamPack}")`,
        detail: `team pack "${persona.teamPack}" persona: ${compact(persona.instruction)}`,
        hint: `managed by team pack "${persona.teamPack}" (id ${persona.id}); read-only — cannot be renamed, re-instructed, or deleted with ob-persona${extras.length ? ` (${extras.join("; ")})` : ""}`,
      }
    }
    return {
      id: persona.id,
      name: persona.name,
      detail: persona.builtin
        ? "built-in persona"
        : `custom persona: ${compact(persona.instruction)}`,
      hint: persona.builtin
        ? "reference only; built-in personas cannot be edited"
        : `edit with ob-persona update ${persona.id} [--name NAME] [--instruction TEXT], remove with ob-persona remove ${persona.id}`,
    }
  })
}

async function cronItems(db: Db, userId: string): Promise<RefItem[]> {
  const packCron = activePackCronMap(db, userId)
  return db.cronJobs(userId).map((job) => {
    const packMeta = packCron.get(job.id)
    if (packMeta) {
      const aliases =
        packMeta.rawName.toLowerCase() !== job.name.toLowerCase()
          ? [packMeta.rawName]
          : undefined
      return {
        id: job.id,
        name: job.name,
        aliases,
        displayLabel: `${packMeta.rawName} (team pack "${packMeta.packName}")`,
        detail: `team pack "${packMeta.packName}", ${cronDetail(job)}`,
        hint: `managed by team pack "${packMeta.packName}" (job id ${job.id}); schedule is reconciled by the pack — inspect with ob-cron`,
      }
    }
    return {
      id: job.id,
      name: job.name,
      detail: cronDetail(job),
      hint: `manage with ob-cron (job id ${job.id})`,
    }
  })
}

async function packItems(db: Db, userId: string): Promise<RefItem[]> {
  return activePackSummaries(db, userId).map((pack) => {
    const summary = packContentSummary(pack.counts, Boolean(pack.agentsMdPath))
    const detailParts = [
      `team pack v${pack.revision}`,
      pack.description ? compact(pack.description) : "",
      summary ? `contains ${summary}` : "",
    ].filter(Boolean)
    const hintParts = [
      `inspect with ob-pack info ${pack.id} (or ob-pack list)`,
      pack.agentsMdPath ? `shared instructions at ${pack.agentsMdPath}` : "",
      pack.counts.desktopDocuments > 0
        ? `desktop team folder /home/agent/workspace/Team/${pack.prefix}/`
        : "",
    ].filter(Boolean)
    return {
      id: pack.id,
      name: pack.name,
      aliases: pack.aliases.length ? pack.aliases : undefined,
      detail: detailParts.join(" — "),
      hint: hintParts.join("; "),
    }
  })
}

async function docItems(db: Db, userId: string): Promise<RefItem[]> {
  return activePackDocuments(db, userId).map((doc) => {
    if (doc.mode === "knowledge") {
      return {
        id: doc.id,
        name: doc.name,
        displayLabel: `${doc.name} (team pack "${doc.packName}")`,
        aliases: doc.aliases.length ? doc.aliases : undefined,
        detail: `team pack "${doc.packName}" knowledge document in project "${doc.projectName ?? doc.projectSlug}" (${doc.uri})`,
        hint: `read or search in OpenViking at ${doc.uri} (project "${doc.projectSlug}")`,
      }
    }
    if (doc.mode === "template") {
      return {
        id: doc.id,
        name: doc.name,
        displayLabel: `${doc.name} (team pack "${doc.packName}")`,
        aliases: doc.aliases.length ? doc.aliases : undefined,
        detail: `team pack "${doc.packName}" template document at ${doc.path}`,
        hint: `read or edit the personal template copy at ${doc.path} in the desktop container (seeded by team pack "${doc.packName}")`,
      }
    }
    return {
      id: doc.id,
      name: doc.name,
      displayLabel: `${doc.name} (team pack "${doc.packName}")`,
      aliases: doc.aliases.length ? doc.aliases : undefined,
      detail: `team pack "${doc.packName}" managed document at ${doc.path} (read-only)`,
      hint: `read the file at ${doc.path} in the desktop container (managed by team pack "${doc.packName}", read-only)`,
    }
  })
}

async function mcpItems(db: Db, userId: string): Promise<RefItem[]> {
  return (await listReferenceMcp(db, userId)).map((server) =>
    server.source === "pack"
      ? {
          id: server.id,
          name: server.name,
          displayLabel: `${server.name} (team pack "${server.packName}")`,
          aliases: server.aliases.length ? server.aliases : undefined,
          detail: `team pack "${server.packName}" ${server.type} MCP server (runtime key ${server.id})`,
          hint: `tools from this team pack MCP server are prefixed with ${server.id}_ in opencode; managed read-only by team pack "${server.packName}"`,
        }
      : {
          id: server.id,
          name: server.name,
          aliases: [`desktop/${server.name}`],
          displayLabel: `${server.name} (desktop)`,
          detail: `${server.type} MCP server${server.enabled ? "" : " (disabled)"}`,
          hint: `tools from this MCP server are prefixed with ${server.id}_ in opencode`,
        },
  )
}

async function tourItems(db: Db, userId: string): Promise<RefItem[]> {
  return listReferenceTours(db, userId).map((tour) => {
    const steps = tour.stepCount
      ? ` (${tour.stepCount} step${tour.stepCount === 1 ? "" : "s"})`
      : ""
    if (tour.source.kind === "pack") {
      return {
        id: tour.id,
        name: tour.title,
        displayLabel: `${tour.title} (team pack "${tour.source.packName}")`,
        aliases: tour.aliases.length ? tour.aliases : undefined,
        detail: `team pack "${tour.source.packName}" guided tour${steps}`,
        hint: `inspect or launch with ob-tour (tour id ${tour.id}); managed by team pack "${tour.source.packName}"`,
      }
    }
    const label =
      tour.source.kind === "plugin"
        ? `plugin "${tour.source.pluginId}"`
        : tour.source.kind
    return {
      id: tour.id,
      name: tour.title,
      displayLabel: `${tour.title} (${label})`,
      aliases: tour.aliases.length ? tour.aliases : undefined,
      detail: `${label} guided tour${steps}`,
      hint: `inspect or launch with ob-tour (tour id ${tour.id})`,
    }
  })
}

export const refSections: Record<string, RefSection> = {
  personas: { items: personaItems },
  persona: { items: personaItems },
  automatisation: { items: cronItems },
  automatisations: { items: cronItems },
  skills: { items: skillItems },
  skill: { items: skillItems },
  projects: { items: projectItems },
  // "@project/<name>" (singular) resolves the same list as "@projects/<name>"
  project: { items: projectItems },
  reports: { items: reportItems },
  // "@report/<name>" (singular) resolves the same list as "@reports/<name>"
  report: { items: reportItems },
  plugins: { items: pluginItems },
  // "@plugin/<name>" (singular) resolves the same list as "@plugins/<name>"
  plugin: { items: pluginItems },
  packs: { items: packItems },
  pack: { items: packItems },
  docs: { items: docItems },
  doc: { items: docItems },
  documents: { items: docItems },
  document: { items: docItems },
  mcp: { items: mcpItems },
  tours: { items: tourItems },
  tour: { items: tourItems },
}

async function projectItems(db: Db, userId: string): Promise<RefItem[]> {
  const personal: RefItem[] = db.projects(userId).map((project) => {
    const aliases = new Set<string>()
    const base = project.path.replace(/\/+$/g, "").split("/").pop() ?? ""
    if (base) aliases.add(base)
    const slug = slugifyName(project.name)
    if (slug) aliases.add(slug)
    aliases.delete(project.name)
    return {
      id: project.id,
      name: project.name,
      aliases: [...aliases],
      detail: `project directory ${project.path}`,
      hint: `the project root directory is ${project.path} in the desktop container; create, read and edit files there`,
    }
  })
  const sharedViking = sharedVikingActive(db)
  const shared: RefItem[] = resolveUserSharedProjectMounts(db, userId).map(
    (mount) => {
      const aliases = new Set<string>([mount.slug])
      const nameSlug = slugifyName(mount.name)
      if (nameSlug) aliases.add(nameSlug)
      aliases.delete(mount.name)
      const accessLabel = mount.archived
        ? "shared, archived read-only"
        : mount.readOnly
          ? `shared, ${mount.role} read-only`
          : `shared, ${mount.role} read-write`
      const memoryHint = sharedViking
        ? `; shared OpenViking project memory lives under viking://resources/projects/${mount.slug}/ — focus this thread on it with openviking_select_project(project="${mount.slug}", session_id="<id>") or \`ob-viking use ${mount.slug} --session <id>\``
        : ""
      return {
        id: sharedProjectApiId(mount.projectId),
        name: mount.name,
        aliases: [...aliases],
        detail: `shared project directory ${mount.mountPath} (${accessLabel})`,
        hint: mount.readOnly
          ? `the shared company project directory is ${mount.mountPath} in the desktop container (mounted read-only for your role; read files there)${memoryHint}`
          : `the shared company project directory is ${mount.mountPath} in the desktop container (synced live with team members who have access; create, read and edit files there)${memoryHint}`,
      }
    },
  )
  return [...shared, ...personal]
}

function compact(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

/**
 * One mention item per plugin slug that has reports on the desktop. Fails
 * (→ "list unavailable") when the desktop is down or its image predates
 * ob-report, so the agent is never told to run a CLI that does not exist.
 */
export async function reportItems(_db: Db, userId: string): Promise<RefItem[]> {
  const reports = await desktopReports(userId, { status: "all" })
  return summarizeByPlugin(reports).map((summary) => ({
    id: summary.plugin,
    name: summary.plugin,
    detail: `${summary.open} open plugin report${summary.open === 1 ? "" : "s"} (${summary.total} total) for ${summary.plugin} on this desktop`,
    hint: `list with ob-report list --plugin ${summary.plugin} --status open, read one with ob-report show ID, close a fixed one with ob-report done ID --note "..."; reports are the plugin development queue shared by every thread on this desktop`,
  }))
}

function cronDetail(job: CronJob): string {
  const schedule =
    job.kind === "cron"
      ? `cron "${job.cronExpr ?? ""}" (UTC)`
      : job.kind === "every"
        ? `every ${job.everySeconds ?? 0}s`
        : `one-off at ${job.atMs ? new Date(job.atMs).toISOString() : "?"}`
  return `${job.enabled ? "enabled" : "paused"}, ${schedule}`
}

/**
 * One mention item per installed plugin. Control-DB only, so it answers even
 * when the desktop is asleep; the stored manifest carries the friendly name
 * and description the agent matches against.
 */
export async function pluginItems(db: Db, userId: string): Promise<RefItem[]> {
  return db.installedPlugins(userId).map((row) => {
    const manifestName =
      typeof row.manifest.name === "string" ? row.manifest.name : ""
    const description =
      typeof row.manifest.description === "string"
        ? row.manifest.description
        : ""
    const name = manifestName || row.pluginId
    const aliases = new Set<string>([row.pluginId])
    const slug = slugifyName(name)
    if (slug) aliases.add(slug)
    aliases.delete(name)
    const source =
      row.source === "local"
        ? `local install${row.localPath ? ` from ${row.localPath}` : ""}`
        : "marketplace"
    const detail = `"${name}" v${row.version}, ${row.enabled ? "enabled" : "disabled"}, ${source}${description ? ` — ${compact(description)}` : ""}`
    const hint = row.enabled
      ? `update with ob-plugin update ${row.pluginId}, disable with ob-plugin disable ${row.pluginId}, remove with ob-plugin remove ${row.pluginId}; configure with ob-plugin settings ${row.pluginId} KEY=VALUE and read its setup guide with ob-plugin guide ${row.pluginId}`
      : `currently disabled — enable with ob-plugin enable ${row.pluginId}, remove with ob-plugin remove ${row.pluginId}; its setup guide is ob-plugin guide ${row.pluginId}`
    return {
      id: row.pluginId,
      name,
      aliases: [...aliases],
      detail,
      hint,
    }
  })
}

const referencePattern = /(?<=^|\s)@([a-z0-9][a-z0-9_-]*)\/([^\n@]*)/gi

// --- Plugin-declared dynamic mention sections (@<section>/<name>) ---------
// A plugin's manifest declares dashboard.mentions entries; its page server
// (dashboard.pages.entry) serves the live entry list as JSON. The composer
// reads the same list through the /api/pages proxy; this side resolves
// @section/name into the "Message references:" line at send time.

export type PluginMentionBinding = {
  row: InstalledPlugin
  section: string
  label: string
  path: string
}

type PluginMentionPayload = {
  items?: {
    name?: unknown
    description?: unknown
    aliases?: unknown
    hint?: unknown
  }[]
}

const MENTION_FETCH_TIMEOUT_MS = 3000
const MENTION_CACHE_TTL_MS = 5000
const MENTION_MAX_ITEMS = 100
const MENTION_MAX_NAME = 80
const MENTION_MAX_TEXT = 200
const MENTION_MAX_ALIASES = 5
const MENTION_MAX_ALIAS = 40

function mentionText(value: unknown, max: number): string {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/g, " ").trim().slice(0, max)
}

export function pluginMentionBindings(
  db: Db,
  userId: string,
): PluginMentionBinding[] {
  const rows = db.installedPlugins(userId)
  const plugins = new Map(rows.map((row) => [row.pluginId, row]))
  const bindings: PluginMentionBinding[] = []
  for (const item of composerNames(db, userId, rows)) {
    if (item.kind !== "mention") continue
    const row = plugins.get(item.pluginId)
    if (!row) continue
    const mention = (row.manifest as PluginManifest).dashboard?.mentions?.[
      item.index
    ]
    if (!mention) continue
    bindings.push({
      row,
      section: item.name,
      label: mention.label?.trim() || item.name,
      path: mention.path?.startsWith("/") ? mention.path : "/mentions",
    })
  }
  return bindings
}

// Tiny TTL cache so keystroke bursts (popup open per @) and a busy turn with
// several mentions do not hammer the page server. Failures are not cached.
const mentionCache = new Map<string, { items: RefItem[]; at: number }>()

async function pluginMentionItems(
  userId: string,
  binding: PluginMentionBinding,
): Promise<RefItem[]> {
  const cacheKey = `${userId}\0${binding.row.pluginId}\0${binding.path}`
  const hit = mentionCache.get(cacheKey)
  const now = Date.now()
  if (hit && now - hit.at < MENTION_CACHE_TTL_MS) return hit.items
  const payload = await pluginPageJson<PluginMentionPayload>(
    userId,
    binding.row,
    binding.path,
    MENTION_FETCH_TIMEOUT_MS,
  )
  const raw = Array.isArray(payload?.items) ? payload.items : []
  const items: RefItem[] = []
  for (const entry of raw.slice(0, MENTION_MAX_ITEMS)) {
    const name = mentionText(entry?.name, MENTION_MAX_NAME)
    if (!name) continue
    const aliases = (Array.isArray(entry?.aliases) ? entry.aliases : [])
      .map((alias) => mentionText(alias, MENTION_MAX_ALIAS))
      .filter(Boolean)
      .slice(0, MENTION_MAX_ALIASES)
    const description = mentionText(entry?.description, MENTION_MAX_TEXT)
    items.push({
      id: name,
      name,
      aliases: aliases.length ? aliases : undefined,
      detail: description
        ? `${description} — served live by the ${binding.row.pluginId} plugin`
        : `entry served live by the ${binding.row.pluginId} plugin`,
      hint:
        mentionText(entry?.hint, MENTION_MAX_TEXT) ||
        `work with it through the ${binding.row.pluginId} plugin's tools, skills or dashboard page`,
    })
  }
  mentionCache.set(cacheKey, { items, at: now })
  return items
}

export function extractReferences(
  text: string,
  extraSections?: Set<string>,
): RefToken[] {
  const tokens: RefToken[] = []
  for (const match of text.matchAll(
    new RegExp(referencePattern.source, "gi"),
  )) {
    const section = (match[1] ?? "").toLowerCase()
    const query = (match[2] ?? "").trim()
    if (!query) continue
    if (!refSections[section] && !extraSections?.has(section)) continue
    tokens.push({ section, query })
  }
  return tokens
}

const nameBoundary = /[\s,.;:!?)\]}]/

function uniqueById(items: RefItem[]): RefItem[] {
  const seen = new Set<string>()
  const out: RefItem[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

function tryMatch(items: RefItem[], candidate: string): RefMatch | null {
  const lower = candidate.toLowerCase()
  if (!lower) return null
  const namesOf = (item: RefItem): string[] => [
    item.name,
    ...(item.aliases ?? []),
  ]
  const exact = uniqueById(
    items.filter((item) =>
      namesOf(item).some((name) => name.toLowerCase() === lower),
    ),
  )
  if (exact.length === 1 && exact[0]) return { status: "found", item: exact[0] }
  if (exact.length > 1) {
    const byPrimary = exact.filter((item) => item.name.toLowerCase() === lower)
    if (byPrimary.length === 1 && byPrimary[0])
      return { status: "found", item: byPrimary[0] }
    return {
      status: "ambiguous",
      names: exact.map((item) => item.displayLabel ?? item.name),
    }
  }
  const matchesName = (item: RefItem, test: (name: string) => boolean) =>
    namesOf(item).some(test)
  const partial = uniqueById(
    items.filter((item) =>
      matchesName(item, (name) => name.toLowerCase().startsWith(lower)),
    ),
  )
  const only = partial.length === 1 ? partial[0] : undefined
  if (only) return { status: "found", item: only }
  if (partial.length > 1)
    return {
      status: "ambiguous",
      names: partial.map((item) => item.displayLabel ?? item.name),
    }
  const embedded: { item: RefItem; length: number; primary: boolean }[] = []
  for (const item of items) {
    let bestLen = 0
    let bestPrimary = false
    for (const [index, name] of namesOf(item).entries()) {
      const nameLower = name.toLowerCase()
      if (!nameLower || !lower.startsWith(nameLower)) continue
      const next = candidate.slice(nameLower.length, nameLower.length + 1)
      if (next !== "" && !nameBoundary.test(next)) continue
      if (
        nameLower.length > bestLen ||
        (nameLower.length === bestLen && index === 0)
      ) {
        bestLen = nameLower.length
        bestPrimary = index === 0
      }
    }
    if (bestLen > 0)
      embedded.push({ item, length: bestLen, primary: bestPrimary })
  }
  if (!embedded.length) return null
  embedded.sort((a, b) => b.length - a.length)
  const firstEmbedded = embedded[0]
  if (!firstEmbedded) return null
  const maxLen = firstEmbedded.length
  const top = embedded.filter((entry) => entry.length === maxLen)
  const topItems = uniqueById(top.map((entry) => entry.item))
  if (topItems.length === 1 && topItems[0])
    return { status: "found", item: topItems[0] }
  const topPrimary = uniqueById(
    top.filter((entry) => entry.primary).map((entry) => entry.item),
  )
  if (topPrimary.length === 1 && topPrimary[0])
    return { status: "found", item: topPrimary[0] }
  return {
    status: "ambiguous",
    names: topItems.map((item) => item.displayLabel ?? item.name),
  }
}

export function matchRefItem(items: RefItem[], query: string): RefMatch {
  const trimmed = query.trim()
  if (!trimmed) return { status: "missing" }
  const full = tryMatch(items, trimmed)
  if (full) return full
  const first = trimmed.split(/\s+/)[0] ?? trimmed
  if (first !== trimmed) {
    const short = tryMatch(items, first)
    if (short) return short
    return { status: "missing", reportQuery: first }
  }
  return { status: "missing", reportQuery: trimmed }
}

export async function resolveReferenceLine(
  db: Db,
  user: User,
  text: string,
): Promise<string> {
  if (!text.includes("@")) return ""
  const bindings = pluginMentionBindings(db, user.id)
  const sections: Record<string, RefSection> = { ...refSections }
  const labels: Record<string, string> = { ...refSectionLabels }
  for (const binding of bindings) {
    sections[binding.section] = {
      items: () => pluginMentionItems(user.id, binding),
    }
    labels[binding.section] = binding.label
  }
  const tokens = extractReferences(text, new Set(Object.keys(sections)))
  if (!tokens.length) return ""
  const grouped = new Map<string, string[]>()
  for (const token of tokens) {
    const queries = grouped.get(token.section) ?? []
    if (
      !queries.some((item) => item.toLowerCase() === token.query.toLowerCase())
    )
      queries.push(token.query)
    grouped.set(token.section, queries)
  }
  const itemsBySection = new Map<
    string,
    { items: RefItem[]; partial: boolean } | "error"
  >()
  await Promise.all(
    [...grouped.keys()].map(async (section) => {
      const sectionDef = sections[section]
      if (!sectionDef) {
        itemsBySection.set(section, { items: [], partial: false })
        return
      }
      try {
        const result = await sectionDef.items(db, user.id)
        if (Array.isArray(result)) {
          itemsBySection.set(section, { items: result, partial: false })
        } else {
          itemsBySection.set(section, {
            items: result.items,
            partial: Boolean(result.partial),
          })
        }
      } catch {
        itemsBySection.set(section, "error")
      }
    }),
  )
  const oneLine = (value: string) => value.replace(/\s+/g, " ").trim()
  const seen = new Set<string>()
  const lines: string[] = []
  for (const [section, queries] of grouped) {
    const resolved = itemsBySection.get(section)
    const label = oneLine(labels[section] ?? section)
    for (const query of queries) {
      const token = oneLine(`@${section}/${query}`)
      if (resolved === "error") {
        lines.push(`- ${token} → the ${label} list is unavailable right now`)
        continue
      }
      if (!resolved) continue
      const match = matchRefItem(resolved.items, query)
      const dedupeKey =
        match.status === "found"
          ? `${section}:${match.item.id}`
          : `${section}:${query.toLowerCase()}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      if (match.status === "found") {
        lines.push(
          `- ${token} → ${label} "${oneLine(match.item.name)}" (id ${oneLine(match.item.id)}): ${compact(match.item.detail)}. ${oneLine(match.item.hint)}`,
        )
      } else if (match.status === "ambiguous") {
        const plural = /s$/i.test(label) ? label : `${label}s`
        lines.push(
          `- ${token} → ambiguous; several ${plural} match: ${match.names.map(oneLine).join(", ")}. Ask which one.`,
        )
      } else if (resolved.partial) {
        lines.push(
          `- ${token} → the ${label} list is partially unavailable right now`,
        )
      } else {
        const reported = oneLine(
          match.status === "missing" ? (match.reportQuery ?? query) : query,
        )
        lines.push(
          `- ${token} → no ${label} named "${reported}". Offer to create one if that seems intended.`,
        )
      }
    }
  }
  if (!lines.length) return ""
  return [
    "Message references:",
    ...lines,
    "The ids above are exact; use them instead of guessing by name. Leave the @section/name text in the user's message untouched.",
  ].join("\n")
}
