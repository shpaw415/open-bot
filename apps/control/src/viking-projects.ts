import type {
  Db,
  User,
  VikingProjectMemberRow,
  VikingProjectRole,
  VikingProjectRow,
  VikingProjectVisibility,
} from "@open-bot/db"
import { HttpError } from "./http-error"
import { getTeamConfig, sharedVikingActive, teamMode } from "./team"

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

export function resolveThreadVikingProject(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): EffectiveProjectAccess | null {
  if (!sharedVikingActive(db) || !sessionId) return null
  const binding = db.threadVikingProject(user.id, sessionId)
  if (!binding) return null
  const project = db.vikingProjectById(binding.projectId)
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

export function sharedVikingSystemLine(
  db: Db,
  user: Pick<User, "id" | "role" | "disabled">,
  sessionId: string,
): string | null {
  if (!sharedVikingActive(db)) return null
  const accessible = accessibleVikingProjects(db, user, false)
  const bound = resolveThreadVikingProject(db, user, sessionId)
  const companyAccess = canWriteCompanySpace(db, user)
    ? "read-write"
    : "read-only"
  const parts: string[] = [
    `Company shared OpenViking is active: personal memories and sessions stay private under viking://~/memories/ (openviking_remember without a project saves privately); company-wide shared knowledge lives under viking://resources/company/ (${companyAccess}) and shared company skills under viking://agent/skills/ (${companyAccess}).`,
  ]
  if (bound) {
    const mode = bound.canWrite ? bound.role : "read-only"
    parts.push(
      `This thread's active company project is "${bound.project.name}" (${projectVirtualRoot(bound.project.slug)}/, access: ${mode}). Save shared project architecture, decisions, and docs under that project path or pass project="${bound.project.slug}" to openviking_remember.`,
    )
  } else if (accessible.length > 0) {
    const preview = accessible
      .slice(0, 8)
      .map(
        (entry) =>
          `${entry.project.slug} (${entry.canWrite ? entry.role : "viewer"})`,
      )
      .join(", ")
    const more =
      accessible.length > 8 ? ` (+${accessible.length - 8} more)` : ""
    parts.push(
      `Accessible company projects under viking://resources/projects/<slug>/: ${preview}${more}. Run \`ob-viking projects\` to inspect them or \`ob-viking use <slug> --session ${sessionId}\` to focus this thread on one.`,
    )
  } else {
    parts.push(
      "You are not assigned to any company project yet; ask an admin to grant access if you need shared project knowledge.",
    )
  }
  return parts.join(" ")
}
