import type { Db } from "@open-bot/db"
import type { Text, Tour } from "../../../packages/plugin-kit/src/tours"
import { isRunning } from "./docker"
import { names } from "./env"
import { type McpEntry, readMcpConfig } from "./mcp"
import {
  managedPackDesktopMcpNames,
  namespace,
  packAgentsMdAbsPath,
  packDocumentAbsPath,
  packKnowledgeUri,
  packMcpRuntimeName,
  packSkillAbsPath,
  packSkillRuntimeName,
} from "./pack-resources-desktop"
import { activeUserPacks } from "./pack-state"
import { slugifyName } from "./projects"
import { sharedVikingActive } from "./team"
import { resolveUserProjectAccess } from "./viking-projects"

export type ActivePackSkill = {
  packId: string
  packName: string
  packSlug: string | null
  name: string
  runtimeName: string
  description: string
  body: string
  path: string
  aliases: string[]
}

export type ActivePackDocument = {
  id: string
  packId: string
  packName: string
  packSlug: string | null
  name: string
  mode: "managed" | "template" | "knowledge"
  path?: string
  uri?: string
  projectSlug?: string
  projectName?: string
  aliases: string[]
}

export type ActivePackMcp = {
  packId: string
  packName: string
  packSlug: string | null
  name: string
  runtimeName: string
  entry: McpEntry
  aliases: string[]
}

export type ReferenceMcpEntry =
  | {
      source: "pack"
      id: string
      name: string
      packId: string
      packName: string
      type: "local" | "remote"
      aliases: string[]
    }
  | {
      source: "desktop"
      id: string
      name: string
      type: "local" | "remote"
      enabled: boolean
    }

export type ActivePackTour = {
  packId: string
  packName: string
  packSlug: string | null
  rawId: string
  id: string
  title: string
  stepCount: number
  aliases: string[]
}

export type ReferenceTourEntry = {
  id: string
  title: string
  stepCount: number
  aliases: string[]
  source:
    | { kind: "pack"; packId: string; packName: string }
    | { kind: "organization" }
    | { kind: "personal" }
    | { kind: "plugin"; pluginId: string }
}

export type ActivePackSummary = {
  id: string
  name: string
  description: string
  revision: number
  prefix: string
  agentsMdPath?: string
  counts: {
    personas: number
    plugins: number
    skills: number
    documents: number
    desktopDocuments: number
    mcp: number
    cron: number
    tours: number
    projectGrants: number
  }
  aliases: string[]
}

export type PackCronMeta = {
  packId: string
  packName: string
  rawName: string
}

function dedupeAliases(
  primary: string,
  candidates: (string | null | undefined)[],
) {
  const lower = primary.toLowerCase()
  const seen = new Set<string>([lower])
  const out: string[] = []
  for (const raw of candidates) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function docStem(filename: string): string | null {
  const idx = filename.lastIndexOf(".")
  if (idx <= 0) return null
  const stem = filename.slice(0, idx).trim()
  return stem || null
}

export function activePackSkills(db: Db, userId: string): ActivePackSkill[] {
  const packs = activeUserPacks(db, userId)
  const out: ActivePackSkill[] = []
  for (const pack of packs) {
    const packSlug = slugifyName(pack.name)
    for (const skill of pack.resources.skills ?? []) {
      const runtimeName = packSkillRuntimeName(pack.id, skill.name)
      const path = packSkillAbsPath(pack.id, skill.name)
      out.push({
        packId: pack.id,
        packName: pack.name,
        packSlug,
        name: skill.name,
        runtimeName,
        description: skill.description,
        body: skill.body,
        path,
        aliases: dedupeAliases(skill.name, [
          packSlug ? `${packSlug}/${skill.name}` : null,
          runtimeName,
        ]),
      })
    }
  }
  return out
}

function accessibleKnowledgeProject(
  db: Db,
  userId: string,
  projectId: string | undefined,
) {
  if (!projectId || !sharedVikingActive(db)) return null
  const user = db.userById(userId)
  if (!user || user.disabled) return null
  const project = db.vikingProjectById(projectId)
  if (!project || project.archivedAt !== null) return null
  if (!resolveUserProjectAccess(db, user, project.slug)) return null
  return project
}

export function activePackDocuments(
  db: Db,
  userId: string,
): ActivePackDocument[] {
  const packs = activeUserPacks(db, userId)
  const out: ActivePackDocument[] = []
  for (const pack of packs) {
    const packSlug = slugifyName(pack.name)
    const prefix = namespace(pack.id)
    for (const doc of pack.resources.documents ?? []) {
      const mode = doc.mode ?? "managed"
      const stem = docStem(doc.name)
      const nameSlug = slugifyName(stem ?? doc.name)
      if (mode === "knowledge") {
        const project = accessibleKnowledgeProject(db, userId, doc.projectId)
        if (!project) continue
        const uri = packKnowledgeUri(project.slug, pack.id, doc.name)
        out.push({
          id: `${pack.id}:knowledge:${doc.name}`,
          packId: pack.id,
          packName: pack.name,
          packSlug,
          name: doc.name,
          mode,
          uri,
          projectSlug: project.slug,
          projectName: project.name,
          aliases: dedupeAliases(doc.name, [
            stem,
            nameSlug,
            packSlug ? `${packSlug}/${doc.name}` : null,
            packSlug && stem ? `${packSlug}/${stem}` : null,
            `${prefix}/${doc.name}`,
          ]),
        })
        continue
      }
      const path = packDocumentAbsPath(pack.id, doc.name, mode)
      out.push({
        id: `${pack.id}:${mode}:${doc.name}`,
        packId: pack.id,
        packName: pack.name,
        packSlug,
        name: doc.name,
        mode,
        path,
        aliases: dedupeAliases(doc.name, [
          stem,
          nameSlug,
          packSlug ? `${packSlug}/${doc.name}` : null,
          packSlug && stem ? `${packSlug}/${stem}` : null,
          `${prefix}/${doc.name}`,
        ]),
      })
    }
  }
  return out
}

export function activePackMcpServers(db: Db, userId: string): ActivePackMcp[] {
  const packs = activeUserPacks(db, userId)
  const out: ActivePackMcp[] = []
  for (const pack of packs) {
    const packSlug = slugifyName(pack.name)
    for (const [name, entry] of Object.entries(pack.resources.mcp ?? {})) {
      const runtimeName = packMcpRuntimeName(pack.id, name)
      out.push({
        packId: pack.id,
        packName: pack.name,
        packSlug,
        name,
        runtimeName,
        entry,
        aliases: dedupeAliases(name, [
          packSlug ? `${packSlug}/${name}` : null,
          runtimeName,
        ]),
      })
    }
  }
  return out
}

/**
 * Shared MCP server list for both composer mentions and backend resolution.
 * Never wakes a sleeping desktop; excludes active and stale pack-managed keys
 * from the desktop config so pack servers are never duplicated.
 */
export async function listReferenceMcp(
  db: Db,
  userId: string,
): Promise<ReferenceMcpEntry[]> {
  const user = db.userById(userId)
  if (!user || user.disabled) return []
  const packServers = activePackMcpServers(db, userId)
  const managedNames = managedPackDesktopMcpNames(db, userId)
  for (const server of packServers) managedNames.add(server.runtimeName)
  const items: ReferenceMcpEntry[] = packServers.map((server) => ({
    source: "pack",
    id: server.runtimeName,
    name: server.name,
    packId: server.packId,
    packName: server.packName,
    type: server.entry.type,
    aliases: server.aliases,
  }))
  if (
    db.desktop(userId) &&
    (await isRunning(names(userId).opencode).catch(() => false))
  ) {
    const configured = await readMcpConfig(userId).catch(() => ({}))
    for (const [name, entry] of Object.entries(configured)) {
      if (managedNames.has(name)) continue
      items.push({
        source: "desktop",
        id: name,
        name,
        type: entry.type,
        enabled: entry.enabled !== false,
      })
    }
  }
  return items
}

export function tourTitleText(title: Text | undefined, fallback: string) {
  if (typeof title === "string") return title.trim() || fallback
  if (title && typeof title === "object") {
    return title.en?.trim() || title.fr?.trim() || fallback
  }
  return fallback
}

export function tourTitleVariants(title: Text | undefined): string[] {
  if (typeof title === "string") return title.trim() ? [title.trim()] : []
  if (title && typeof title === "object") {
    return [title.en?.trim(), title.fr?.trim()].filter(
      (value): value is string => Boolean(value),
    )
  }
  return []
}

export function activePackTours(db: Db, userId: string): ActivePackTour[] {
  const packs = activeUserPacks(db, userId)
  const out: ActivePackTour[] = []
  for (const pack of packs) {
    const packSlug = slugifyName(pack.name)
    const prefix = namespace(pack.id)
    for (const raw of pack.resources.tours ?? []) {
      const id = `pack.${prefix}.${raw.id}`
      const title = tourTitleText(raw.title, raw.id)
      const variants = tourTitleVariants(raw.title)
      out.push({
        packId: pack.id,
        packName: pack.name,
        packSlug,
        rawId: raw.id,
        id,
        title,
        stepCount: raw.steps.length,
        aliases: dedupeAliases(title, [
          ...variants,
          ...variants.map((v) => slugifyName(v)),
          packSlug ? `${packSlug}/${raw.id}` : null,
          raw.id,
          id,
        ]),
      })
    }
  }
  return out
}

/**
 * Shared DB-only guided tour list for both composer mentions and backend
 * resolution (active pack tours + organization + personal + enabled plugins).
 */
export function listReferenceTours(
  db: Db,
  userId: string,
): ReferenceTourEntry[] {
  const user = db.userById(userId)
  if (!user || user.disabled) return []
  const seen = new Set<string>()
  const out: ReferenceTourEntry[] = []
  for (const tour of activePackTours(db, userId)) {
    seen.add(tour.id)
    out.push({
      id: tour.id,
      title: tour.title,
      stepCount: tour.stepCount,
      aliases: tour.aliases,
      source: { kind: "pack", packId: tour.packId, packName: tour.packName },
    })
  }
  const addTourEntry = (
    entry: Partial<Tour>,
    source: ReferenceTourEntry["source"],
  ) => {
    if (!entry || typeof entry.id !== "string" || seen.has(entry.id)) return
    seen.add(entry.id)
    const title = tourTitleText(entry.title, entry.id)
    const variants = tourTitleVariants(entry.title)
    const stepCount = Array.isArray(entry.steps) ? entry.steps.length : 0
    const qualifiedId =
      source.kind === "organization"
        ? `org/${entry.id}`
        : source.kind === "personal"
          ? `personal/${entry.id}`
          : source.kind === "plugin"
            ? `plugin/${source.pluginId}/${entry.id}`
            : null
    out.push({
      id: entry.id,
      title,
      stepCount,
      aliases: dedupeAliases(title, [
        qualifiedId,
        ...variants,
        ...variants.map((v) => slugifyName(v)),
        entry.id,
      ]),
      source,
    })
  }
  const addStored = (
    raw: string | null,
    source: { kind: "organization" } | { kind: "personal" },
  ) => {
    if (!raw) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(parsed)) return
    for (const entry of parsed as Partial<Tour>[]) addTourEntry(entry, source)
  }
  addStored(db.getSetting("tour:organization:catalog"), {
    kind: "organization",
  })
  addStored(db.getSetting(`tour_custom:${userId}`), { kind: "personal" })
  for (const plugin of db.installedPlugins(userId)) {
    if (!plugin.enabled) continue
    const pluginTours = (plugin.applied?.tours ?? []) as Partial<Tour>[]
    for (const entry of pluginTours)
      addTourEntry(entry, { kind: "plugin", pluginId: plugin.pluginId })
  }
  return out
}

export function activePackSummaries(
  db: Db,
  userId: string,
): ActivePackSummary[] {
  return activeUserPacks(db, userId).map((pack) => {
    const prefix = namespace(pack.id)
    const r = pack.resources
    let desktopDocuments = 0
    let knowledgeDocuments = 0
    for (const doc of r.documents ?? []) {
      if (doc.mode === "knowledge") {
        if (accessibleKnowledgeProject(db, userId, doc.projectId))
          knowledgeDocuments++
      } else {
        desktopDocuments++
      }
    }
    const cron = (r.cron ?? []).filter(
      (job) => !(job.scope === "organization" && job.executionUserId !== userId),
    ).length
    return {
      id: pack.id,
      name: pack.name,
      description: pack.description,
      revision: pack.revision,
      prefix,
      agentsMdPath: r.agentsMd ? packAgentsMdAbsPath(pack.id) : undefined,
      counts: {
        personas: pack.personas.length,
        plugins: pack.plugins.length,
        skills: r.skills?.length ?? 0,
        documents: desktopDocuments + knowledgeDocuments,
        desktopDocuments,
        mcp: Object.keys(r.mcp ?? {}).length,
        cron,
        tours: r.tours?.length ?? 0,
        projectGrants: r.projectGrants?.length ?? 0,
      },
      aliases: dedupeAliases(pack.name, [slugifyName(pack.name), pack.id]),
    }
  })
}

export function activePackCronMap(
  db: Db,
  userId: string,
): Map<string, PackCronMeta> {
  const map = new Map<string, PackCronMeta>()
  for (const pack of activeUserPacks(db, userId)) {
    for (const job of pack.resources.cron ?? []) {
      if (job.scope === "organization" && job.executionUserId !== userId)
        continue
      const id = namespace(userId, pack.id, "cron", job.id)
      map.set(id, {
        packId: pack.id,
        packName: pack.name,
        rawName: job.name,
      })
    }
  }
  return map
}

export function packContentSummary(
  counts: ActivePackSummary["counts"],
  hasAgentsMd: boolean,
) {
  const parts: string[] = []
  if (counts.personas)
    parts.push(`${counts.personas} persona${counts.personas === 1 ? "" : "s"}`)
  if (counts.skills)
    parts.push(`${counts.skills} skill${counts.skills === 1 ? "" : "s"}`)
  if (counts.documents)
    parts.push(`${counts.documents} doc${counts.documents === 1 ? "" : "s"}`)
  if (counts.mcp)
    parts.push(`${counts.mcp} MCP server${counts.mcp === 1 ? "" : "s"}`)
  if (counts.plugins)
    parts.push(`${counts.plugins} plugin${counts.plugins === 1 ? "" : "s"}`)
  if (counts.cron)
    parts.push(`${counts.cron} cron job${counts.cron === 1 ? "" : "s"}`)
  if (counts.tours)
    parts.push(`${counts.tours} tour${counts.tours === 1 ? "" : "s"}`)
  if (counts.projectGrants)
    parts.push(
      `${counts.projectGrants} project grant${counts.projectGrants === 1 ? "" : "s"}`,
    )
  if (hasAgentsMd) parts.push("shared AGENTS.md")
  return parts.join(", ")
}

export type ComposerRefItem = {
  id: string
  name: string
  description: string
  path?: string
  aliases?: string[]
  teamPack?: { id: string; name: string }
}

/**
 * Lightweight projection powering the composer's `@packs/`, `@docs/`, `@mcp/`,
 * and `@tours/` mention sections without ever waking a sleeping desktop.
 */
export async function teamPackReferenceView(
  db: Db,
  userId: string,
): Promise<{
  packs: ComposerRefItem[]
  docs: ComposerRefItem[]
  mcp: ComposerRefItem[]
  tours: ComposerRefItem[]
}> {
  const packs = activePackSummaries(db, userId).map((pack): ComposerRefItem => {
    const summary = packContentSummary(pack.counts, Boolean(pack.agentsMdPath))
    const descParts = [
      `v${pack.revision}`,
      pack.description.trim(),
      summary,
    ].filter(Boolean)
    return {
      id: pack.id,
      name: pack.name,
      description: descParts.join(" · "),
      aliases: pack.aliases.length ? pack.aliases : undefined,
    }
  })

  const docs = activePackDocuments(db, userId).map((doc): ComposerRefItem => {
    const kind =
      doc.mode === "knowledge"
        ? `knowledge · ${doc.projectName ?? doc.projectSlug ?? "project"}`
        : doc.mode === "template"
          ? "template"
          : "managed"
    return {
      id: doc.id,
      name: doc.name,
      description: `${doc.packName} · ${kind}`,
      path: doc.path ?? doc.uri,
      aliases: doc.aliases.length ? doc.aliases : undefined,
      teamPack: { id: doc.packId, name: doc.packName },
    }
  })

  const mcp = (await listReferenceMcp(db, userId)).map(
    (server): ComposerRefItem =>
      server.source === "pack"
        ? {
            id: server.id,
            name: server.name,
            description: `${server.packName} · ${server.type} MCP`,
            aliases: server.aliases.length ? server.aliases : undefined,
            teamPack: { id: server.packId, name: server.packName },
          }
        : {
            id: server.id,
            name: server.name,
            description: `${server.type} MCP${server.enabled ? "" : " · disabled"}`,
            aliases: [`desktop/${server.name}`],
          },
  )

  const tours = listReferenceTours(db, userId).map((tour): ComposerRefItem => {
    const owner =
      tour.source.kind === "pack"
        ? tour.source.packName
        : tour.source.kind === "plugin"
          ? `Plugin · ${tour.source.pluginId}`
          : tour.source.kind === "organization"
            ? "Organization"
            : "Personal"
    const stepSummary = tour.stepCount
      ? ` · ${tour.stepCount} step${tour.stepCount === 1 ? "" : "s"}`
      : ""
    return {
      id: tour.id,
      name: tour.title,
      description: `${owner}${stepSummary}`,
      aliases: tour.aliases.length ? tour.aliases : undefined,
      ...(tour.source.kind === "pack"
        ? {
            teamPack: { id: tour.source.packId, name: tour.source.packName },
          }
        : {}),
    }
  })

  return { packs, docs, mcp, tours }
}
