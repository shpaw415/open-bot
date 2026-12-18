import type {
  Db,
  User,
  VikingProjectMemberRow,
  VikingProjectRole,
  VikingProjectRow,
  VikingProjectVisibility,
} from "@open-bot/db"
import { HttpError } from "./http-error"
import { SHARED_PROJECTS_ROOT } from "./projects"
import { getTeamConfig, sharedVikingActive, teamMode } from "./team"

export const LOCAL_PROJECT_REF_PREFIX = "local:"

export function localProjectRef(projectId: string): string {
  return `${LOCAL_PROJECT_REF_PREFIX}${projectId}`
}

export function parseLocalProjectRef(raw: string): string | null {
  if (!raw.startsWith(LOCAL_PROJECT_REF_PREFIX)) return null
  const id = raw.slice(LOCAL_PROJECT_REF_PREFIX.length).trim()
  return id || null
}

export const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/
export const PROJECT_NAME_MAX = 80
export const PROJECT_DESCRIPTION_MAX = 500
export const RESERVED_PROJECT_SLUGS = new Set([
  "company",
  "shared",
  "global",
  "system",
  "admin",
  "user",
  "users",
  "agent",
  "temp",
  "upload",
  "projects",
  "project",
  "default",
  "desktop",
  "root",
  "personal",
  "none",
  "_system",
])

export type EffectiveProjectAccess = {
  project: VikingProjectRow
  role: VikingProjectRole
  canWrite: boolean
  canDelete: boolean
  canAdmin: boolean
}

export function normalizeProjectSlug(raw: string): string {
  return raw.trim().toLowerCase()
}

export function projectSlugError(slug: string): string {
  if (!PROJECT_SLUG_PATTERN.test(slug)) {
    return "slug must be 1-63 lowercase ASCII letters, digits, hyphens, or underscores starting with a letter or digit"
  }
  if (RESERVED_PROJECT_SLUGS.has(slug)) {
    return `"${slug}" is a reserved project slug`
  }
  return ""
}

export function projectAccountId(slug: string): string {
  return `proj_${slug}`
}

export function projectVirtualRoot(slug: string): string {
  return `viking://resources/projects/${slug}`
}

export function isProjectRole(value: unknown): value is VikingProjectRole {
  return value === "viewer" || value === "editor" || value === "admin"
}

export function isProjectVisibility(
  value: unknown,
): value is VikingProjectVisibility {
  return value === "restricted" || value === "company"
}

export function effectiveProjectRole(
  user: Pick<User, "id" | "role" | "disabled">,
  project: VikingProjectRow,
  membership: VikingProjectMemberRow | null,
  packRole?: "viewer" | "editor",
): VikingProjectRole | null {
  if (user.disabled) return null
  if (user.role === "admin") return "admin"
  if (membership?.role === "admin") return "admin"
  if (packRole === "editor") return "editor"
  if (membership) return membership.role
  if (packRole === "viewer") return "viewer"
  if (project.visibility === "company") return "viewer"
  return null
}

// Assignment targeting reads direct memberships only. Pack grants are a
// separate projection and never create or replace a membership row.
function packRoles(db: Db, userId: string) {
  if (teamMode(db) !== "team") return new Map<string, "viewer" | "editor">()
  const grants: [string, "viewer" | "editor"][] = JSON.parse(
    db.getSetting(`pack_grants:${userId}`) ?? "[]",
  )
  return new Map(grants)
}

export function projectAccessFromRole(
  project: VikingProjectRow,
  role: VikingProjectRole,
): EffectiveProjectAccess {
  const active = project.archivedAt === null
  return {
    project,
    role,
    canWrite: active && (role === "editor" || role === "admin"),
    canDelete: active && role === "admin",
    canAdmin: role === "admin",
  }
}

export function resolveUserProjectAccess(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  slug: string,
): EffectiveProjectAccess | null {
  if (user.disabled) return null
  const normalized = normalizeProjectSlug(slug)
  if (!normalized || projectSlugError(normalized)) return null
  const project = db.vikingProjectBySlug(normalized)
  if (!project) return null
  const membership = db.vikingProjectMember(project.id, user.id)
  const role = effectiveProjectRole(
    user,
    project,
    membership,
    packRoles(db, user.id).get(project.id),
  )
  if (!role) return null
  return projectAccessFromRole(project, role)
}

export function resolveUserProjectRef(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  ref: string,
): EffectiveProjectAccess | null {
  const trimmed = ref.trim()
  if (!trimmed) return null
  const bySlug = resolveUserProjectAccess(db, user, trimmed)
  if (bySlug) return bySlug
  const row = db.vikingProjectById(trimmed)
  return row ? resolveUserProjectAccess(db, user, row.slug) : null
}

export function accessibleVikingProjects(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  includeArchived = false,
): EffectiveProjectAccess[] {
  if (user.disabled) return []
  const projects = db.listVikingProjects(includeArchived)
  const memberships = new Map(
    db.userVikingProjectMemberships(user.id).map((row) => [row.projectId, row]),
  )
  const out: EffectiveProjectAccess[] = []
  const grants = packRoles(db, user.id)
  for (const project of projects) {
    const role = effectiveProjectRole(
      user,
      project,
      memberships.get(project.id) ?? null,
      grants.get(project.id),
    )
    if (!role) continue
    out.push(projectAccessFromRole(project, role))
  }
  return out
}

export function canWriteCompanySpace(
  db: Db,
  user: Pick<User, "role" | "disabled">,
): boolean {
  if (user.disabled) return false
  if (user.role === "admin") return true
  return getTeamConfig(db).sharedViking.companyWritePolicy === "all"
}

export function assertProjectInput(input: {
  slug?: string
  name?: string
  description?: string
  visibility?: unknown
  requireSlug: boolean
}) {
  const slug = input.slug !== undefined ? normalizeProjectSlug(input.slug) : ""
  if (input.requireSlug) {
    const slugErr = projectSlugError(slug)
    if (slugErr) throw new HttpError(400, slugErr, "project_slug")
  }
  const name = input.name !== undefined ? input.name.trim() : undefined
  if (name !== undefined) {
    if (!name || name.length > PROJECT_NAME_MAX) {
      throw new HttpError(
        400,
        `name must be 1-${PROJECT_NAME_MAX} characters`,
        "project_name",
      )
    }
  }
  const description =
    input.description !== undefined ? input.description.trim() : undefined
  if (
    description !== undefined &&
    description.length > PROJECT_DESCRIPTION_MAX
  ) {
    throw new HttpError(
      400,
      `description must be at most ${PROJECT_DESCRIPTION_MAX} characters`,
      "project_description",
    )
  }
  if (
    input.visibility !== undefined &&
    !isProjectVisibility(input.visibility)
  ) {
    throw new HttpError(
      400,
      'visibility must be "restricted" or "company"',
      "project_visibility",
    )
  }
  return {
    slug,
    name,
    description,
    visibility: input.visibility as VikingProjectVisibility | undefined,
  }
}

function projectAccessForUser(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  project: VikingProjectRow,
): EffectiveProjectAccess | null {
  const membership = db.vikingProjectMember(project.id, user.id)
  const role = effectiveProjectRole(
    user,
    project,
    membership,
    packRoles(db, user.id).get(project.id),
  )
  return role ? projectAccessFromRole(project, role) : null
}

export type ResolvedBoundProject =
  | {
      kind: "team"
      access: EffectiveProjectAccess
      storedId: string
      id: string
      slug: string
      name: string
      path: string
      archived: boolean
      role: VikingProjectRole
      canWrite: boolean
      uri: string
    }
  | {
      kind: "local"
      storedId: string
      id: string
      slug: string
      name: string
      path: string
      archived: false
      role: null
      canWrite: true
      uri: null
    }

function toTeamBoundProject(
  access: EffectiveProjectAccess,
): Extract<ResolvedBoundProject, { kind: "team" }> {
  const { project } = access
  return {
    kind: "team",
    access,
    storedId: project.id,
    id: project.id,
    slug: project.slug,
    name: project.name,
    path: `${SHARED_PROJECTS_ROOT}/${project.slug}`,
    archived: project.archivedAt !== null,
    role: access.role,
    canWrite: access.canWrite,
    uri: projectVirtualRoot(project.slug),
  }
}

function toLocalBoundProject(project: {
  id: string
  name: string
  path: string
}): Extract<ResolvedBoundProject, { kind: "local" }> {
  const ref = localProjectRef(project.id)
  return {
    kind: "local",
    storedId: ref,
    id: project.id,
    slug: ref,
    name: project.name,
    path: project.path,
    archived: false,
    role: null,
    canWrite: true,
    uri: null,
  }
}

/**
 * Resolves a stored folder/thread `projectId` column value to either a local
 * desktop project (`local:<id>`) or an accessible shared company project
 * (`viking_projects.id`, only when shared OpenViking is active).
 */
export function resolveBoundProjectByStoredId(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled"> | undefined,
  storedId: string | null | undefined,
): ResolvedBoundProject | null {
  if (!storedId || !user || user.disabled) return null
  const localId = parseLocalProjectRef(storedId)
  if (localId) {
    if (typeof db.projectById !== "function") return null
    const local = db.projectById(localId, user.id)
    return local ? toLocalBoundProject(local) : null
  }
  if (!sharedVikingActive(db) || typeof db.vikingProjectById !== "function") {
    return null
  }
  const project = db.vikingProjectById(storedId)
  if (!project) return null
  const access = projectAccessForUser(db, user, project)
  return access ? toTeamBoundProject(access) : null
}

/**
 * Resolves a user-supplied project reference (either `local:<id>` for a desktop
 * project, or a team project slug/id when shared OpenViking is enabled).
 */
export function resolveUserBoundProjectRef(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  rawRef: string,
):
  | { project: ResolvedBoundProject }
  | { errorStatus: 400 | 404; error: string } {
  const ref = rawRef.trim()
  const localId = parseLocalProjectRef(ref)
  if (localId) {
    if (user.disabled || typeof db.projectById !== "function") {
      return {
        errorStatus: 404,
        error: `project not found or access denied: ${ref}`,
      }
    }
    const local = db.projectById(localId, user.id)
    if (!local) {
      return {
        errorStatus: 404,
        error: `project not found or access denied: ${ref}`,
      }
    }
    return { project: toLocalBoundProject(local) }
  }
  if (!sharedVikingActive(db)) {
    return { errorStatus: 400, error: "shared OpenViking is not enabled" }
  }
  const access = resolveUserProjectRef(db, user, ref)
  if (!access) {
    return {
      errorStatus: 404,
      error: `project not found or access denied: ${ref}`,
    }
  }
  return { project: toTeamBoundProject(access) }
}

export type ThreadFolderBoundProject = {
  folder: { id: string; name: string }
  project: ResolvedBoundProject
}

/** The local or team project carried by the folder a thread is filed in, if any. */
export function threadFolderBoundProject(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): ThreadFolderBoundProject | null {
  if (
    !sessionId ||
    typeof db.threadDirAssignment !== "function" ||
    typeof db.threadDirById !== "function"
  ) {
    return null
  }
  const assignment = db.threadDirAssignment(user.id, sessionId)
  const dir = assignment ? db.threadDirById(assignment.dirId, user.id) : null
  if (!dir?.projectId) return null
  const project = resolveBoundProjectByStoredId(db, user, dir.projectId)
  if (!project) return null
  return { folder: { id: dir.id, name: dir.name }, project }
}

export type ThreadBoundProjectSource = {
  project: ResolvedBoundProject
  /** The project comes from the thread's folder, not its own binding. */
  inherited: boolean
}

/**
 * The local or team project a thread is about: its own binding first, else
 * its folder's project. A revoked/deleted explicit binding falls back to the
 * folder.
 */
export function threadBoundProjectSource(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): ThreadBoundProjectSource | null {
  if (!sessionId) return null
  const binding =
    typeof db.threadVikingProject === "function"
      ? db.threadVikingProject(user.id, sessionId)
      : null
  const own = binding
    ? resolveBoundProjectByStoredId(db, user, binding.projectId)
    : null
  if (own) return { project: own, inherited: false }
  const fromFolder = threadFolderBoundProject(db, user, sessionId)
  if (fromFolder) return { project: fromFolder.project, inherited: true }
  return null
}

export type ThreadFolderProject = {
  folder: { id: string; name: string }
  access: EffectiveProjectAccess
}

/** The team project carried by the folder a thread is filed in, if any. */
export function threadFolderProject(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): ThreadFolderProject | null {
  if (!sharedVikingActive(db) || !sessionId) return null
  const fromFolder = threadFolderBoundProject(db, user, sessionId)
  if (!fromFolder || fromFolder.project.kind !== "team") return null
  return { folder: fromFolder.folder, access: fromFolder.project.access }
}

export type ThreadProjectSource = {
  access: EffectiveProjectAccess
  /** The project comes from the thread's folder, not its own binding. */
  inherited: boolean
}

/**
 * The team project a thread is about for shared OpenViking routing.
 * An explicit local-project binding on the thread overrides a team folder so
 * shared OpenViking memory stays personal rather than writing to the folder's
 * team project.
 */
export function threadProjectSource(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): ThreadProjectSource | null {
  if (!sharedVikingActive(db) || !sessionId) return null
  const source = threadBoundProjectSource(db, user, sessionId)
  if (!source || source.project.kind !== "team") return null
  return { access: source.project.access, inherited: source.inherited }
}

export type ResolvedThreadContext = {
  folder: { id: string; name: string } | null
  project: {
    id: string
    slug: string
    name: string
    kind?: "team" | "local"
    path?: string
    inherited: boolean
  } | null
}

/**
 * Authoritative folder and active project context for one thread:
 * - `folder` is the dashboard folder the thread is filed in (or null).
 * - `project` is the thread's own local or team project binding or, failing
 *   that, its folder's project.
 */
export function resolveThreadFolderAndProject(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): ResolvedThreadContext {
  if (!sessionId) return { folder: null, project: null }
  let folder: { id: string; name: string } | null = null
  if (
    typeof db.threadDirAssignment === "function" &&
    typeof db.threadDirById === "function"
  ) {
    const assignment = db.threadDirAssignment(user.id, sessionId)
    const dir = assignment ? db.threadDirById(assignment.dirId, user.id) : null
    if (dir) folder = { id: dir.id, name: dir.name }
  }
  const source = threadBoundProjectSource(db, user, sessionId)
  const project = source
    ? {
        id: source.project.id,
        slug: source.project.slug,
        name: source.project.name,
        kind: source.project.kind,
        path: source.project.path,
        inherited: source.inherited,
      }
    : null
  return { folder, project }
}

/**
 * Prompt guidance for a thread focused on a local desktop project (direct
 * binding or inherited from its folder). Works in both personal and team mode.
 */
export function threadProjectSystemLine(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): string | null {
  if (!sessionId) return null
  const source = threadBoundProjectSource(db, user, sessionId)
  if (!source || source.project.kind !== "local") return null
  const origin = source.inherited ? ", inherited from its folder" : ""
  return `This thread's active local project is "${source.project.name}" (directory: ${source.project.path} in the desktop container${origin}). Create, read, and edit this project's files there.`
}

export function resolveThreadVikingProject(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): EffectiveProjectAccess | null {
  return threadProjectSource(db, user, sessionId)?.access ?? null
}

function formatProjectPreviewEntry(entry: EffectiveProjectAccess): string {
  const role = entry.canWrite ? entry.role : "viewer"
  const name = entry.project.name.trim()
  const showName =
    name.length > 0 && name.toLowerCase() !== entry.project.slug.toLowerCase()
  return showName
    ? `${entry.project.slug} ("${name}", ${role})`
    : `${entry.project.slug} (${role})`
}

export function sharedVikingSystemLine(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): string | null {
  if (!sharedVikingActive(db)) return null
  const accessible = accessibleVikingProjects(db, user, false)
  const source = threadProjectSource(db, user, sessionId)
  const bound = source?.access ?? null
  const companyAccess = canWriteCompanySpace(db, user)
    ? "read-write"
    : "read-only"
  const parts: string[] = [
    `Company shared OpenViking is active: personal memories and sessions stay private under viking://~/memories/ (openviking_remember without a project saves privately); company-wide shared knowledge lives under viking://resources/company/ (${companyAccess}) and shared company skills under viking://agent/skills/ (${companyAccess}).`,
  ]
  if (bound) {
    const mode = bound.canWrite ? bound.role : "read-only"
    const origin = source?.inherited ? ", inherited from its folder" : ""
    const writeGuidance = bound.canWrite
      ? `Save shared project architecture, decisions, and docs under that project path or pass project="${bound.project.slug}" to openviking_remember.`
      : "This project is read-only for your role; read its shared context under that path without attempting writes."
    parts.push(
      `This thread's active company project is "${bound.project.name}" (slug: ${bound.project.slug}, directory: ${SHARED_PROJECTS_ROOT}/${bound.project.slug}, ${projectVirtualRoot(bound.project.slug)}/, access: ${mode}${origin}). ${writeGuidance}`,
    )
    const others = accessible.filter((e) => e.project.id !== bound.project.id)
    if (source?.inherited) {
      if (others.length > 0) {
        const preview = others
          .slice(0, 8)
          .map(formatProjectPreviewEntry)
          .join(", ")
        const more = others.length > 8 ? ` (+${others.length - 8} more)` : ""
        parts.push(
          `If the conversation shifts to another accessible project (${preview}${more}), override focus for this thread with openviking_select_project(project="<slug>", session_id="${sessionId}") or \`ob-viking use <slug> --session ${sessionId}\`.`,
        )
      }
    } else {
      const folderFallback = threadFolderProject(db, user, sessionId)
      const clearAction = folderFallback
        ? 'pass "none" to return to its folder project'
        : 'pass "none" to clear'
      if (others.length > 0) {
        const preview = others
          .slice(0, 8)
          .map(formatProjectPreviewEntry)
          .join(", ")
        const more = others.length > 8 ? ` (+${others.length - 8} more)` : ""
        parts.push(
          `If the conversation shifts to another accessible project (${preview}${more}), switch focus with openviking_select_project(project="<slug>", session_id="${sessionId}") or \`ob-viking use <slug> --session ${sessionId}\` (or ${clearAction}).`,
        )
      } else if (sessionId) {
        parts.push(
          `Use openviking_select_project(project="none", session_id="${sessionId}") or \`ob-viking use none --session ${sessionId}\` (${clearAction}) if the conversation leaves this project.`,
        )
      }
    }
  } else if (accessible.length > 0) {
    const preview = accessible
      .slice(0, 8)
      .map(formatProjectPreviewEntry)
      .join(", ")
    const more =
      accessible.length > 8 ? ` (+${accessible.length - 8} more)` : ""
    parts.push(
      `Accessible company projects under viking://resources/projects/<slug>/: ${preview}${more}. When this conversation refers to one of these projects, select its project memory with openviking_select_project(project="<slug>", session_id="${sessionId}") or \`ob-viking use <slug> --session ${sessionId}\` (run openviking_list_projects or \`ob-viking projects\` to inspect all) so recall and shared writes stay scoped to it.`,
    )
  } else {
    parts.push(
      "You are not assigned to any company project yet; ask an admin to grant access if you need shared project knowledge.",
    )
  }
  return parts.join(" ")
}
