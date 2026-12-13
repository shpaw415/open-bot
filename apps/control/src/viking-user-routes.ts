import type { Db, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { getTeamConfig, sharedVikingActive } from "./team"
import {
  accessibleVikingProjects,
  canWriteCompanySpace,
  projectVirtualRoot,
  resolveThreadVikingProject,
  resolveUserProjectAccess,
} from "./viking-projects"

const THREAD_VIKING_PROJECT_RE = /^\/api\/threads\/([^/]+)\/viking-project$/

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

export function isVikingUserRoute(pathname: string, method: string): boolean {
  if (pathname === "/api/viking/projects" && method === "GET") return true
  if (
    THREAD_VIKING_PROJECT_RE.test(pathname) &&
    (method === "GET" || method === "PUT")
  ) {
    return true
  }
  return false
}

export async function handleVikingUserRoutes(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub?: EventHub,
): Promise<Response | null> {
  if (url.pathname === "/api/viking/projects" && req.method === "GET") {
    const shared = sharedVikingActive(db)
    const cfg = getTeamConfig(db).sharedViking
    const projects = shared
      ? accessibleVikingProjects(db, user, true).map((entry) => ({
          id: entry.project.id,
          slug: entry.project.slug,
          name: entry.project.name,
          description: entry.project.description,
          visibility: entry.project.visibility,
          role: entry.role,
          canWrite: entry.canWrite,
          canDelete: entry.canDelete,
          canAdmin: entry.canAdmin,
          archived: entry.project.archivedAt !== null,
          uri: projectVirtualRoot(entry.project.slug),
        }))
      : []
    return json({
      shared,
      deployment: shared ? cfg.deployment : null,
      companyWrite: shared ? canWriteCompanySpace(db, user) : true,
      projects,
    })
  }

  const threadMatch = THREAD_VIKING_PROJECT_RE.exec(url.pathname)
  if (!threadMatch) return null
  const sessionId = decodeURIComponent(threadMatch[1] ?? "").trim()
  if (!sessionId) return json({ error: "sessionId is required" }, 400)

  if (req.method === "GET") {
    const shared = sharedVikingActive(db)
    const bound = shared
      ? resolveThreadVikingProject(db, user, sessionId)
      : null
    return json({
      shared,
      project: bound
        ? {
            id: bound.project.id,
            slug: bound.project.slug,
            name: bound.project.name,
            role: bound.role,
            canWrite: bound.canWrite,
            uri: projectVirtualRoot(bound.project.slug),
          }
        : null,
    })
  }

  if (req.method === "PUT") {
    if (!sharedVikingActive(db)) {
      return json({ error: "shared OpenViking is not enabled" }, 400)
    }
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const raw = body.project
    if (raw === null || raw === "" || raw === "none") {
      db.clearThreadVikingProject(user.id, sessionId)
      hub?.emit(user.id, { type: "threads.changed" })
      return json({ ok: true, project: null })
    }
    if (typeof raw !== "string") {
      return json({ error: "project must be a slug, id, or null" }, 400)
    }
    const ref = raw.trim()
    const bySlug = resolveUserProjectAccess(db, user, ref)
    const byId = !bySlug
      ? (() => {
          const row = db.vikingProjectById(ref)
          return row ? resolveUserProjectAccess(db, user, row.slug) : null
        })()
      : null
    const access = bySlug ?? byId
    if (!access) {
      return json({ error: `project not found or access denied: ${ref}` }, 404)
    }
    db.setThreadVikingProject(user.id, sessionId, access.project.id)
    hub?.emit(user.id, { type: "threads.changed" })
    return json({
      ok: true,
      project: {
        id: access.project.id,
        slug: access.project.slug,
        name: access.project.name,
        role: access.role,
        canWrite: access.canWrite,
        uri: projectVirtualRoot(access.project.slug),
      },
    })
  }

  return null
}
