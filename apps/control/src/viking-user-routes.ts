import type { Db, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { getTeamConfig, sharedVikingActive } from "./team"
import {
  accessibleVikingProjects,
  canWriteCompanySpace,
  projectVirtualRoot,
  resolveUserProjectRef,
  threadFolderProject,
  threadProjectSource,
} from "./viking-projects"

const THREAD_VIKING_PROJECT_RE = /^\/api\/threads\/([^/]+)\/viking-project$/

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

export function isVikingUserRoute(pathname: string, method: string): boolean {
  if (
    (pathname === "/api/viking/projects" ||
      pathname === "/api/viking/thread-projects") &&
    method === "GET"
  ) {
    return true
  }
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

  if (url.pathname === "/api/viking/thread-projects" && req.method === "GET") {
    const shared = sharedVikingActive(db)
    if (!shared) return json({ shared: false, threads: [] })
    const byId = new Map(
      accessibleVikingProjects(db, user, true).map((entry) => [
        entry.project.id,
        entry,
      ]),
    )
    const threads = db
      .userThreadVikingProjects(user.id)
      .map((binding) => {
        const entry = byId.get(binding.projectId)
        if (!entry) return null
        return {
          sessionId: binding.sessionId,
          project: {
            id: entry.project.id,
            slug: entry.project.slug,
            name: entry.project.name,
            archived: entry.project.archivedAt !== null,
          },
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
    return json({ shared: true, threads })
  }

  const threadMatch = THREAD_VIKING_PROJECT_RE.exec(url.pathname)
  if (!threadMatch) return null
  const sessionId = decodeURIComponent(threadMatch[1] ?? "").trim()
  if (!sessionId) return json({ error: "sessionId is required" }, 400)

  if (req.method === "GET") {
    const shared = sharedVikingActive(db)
    const source = shared ? threadProjectSource(db, user, sessionId) : null
    const bound = source?.access ?? null
    // The folder's project is reported even when the thread's own binding
    // wins, so the picker can always offer the way back to it.
    const fromFolder = shared ? threadFolderProject(db, user, sessionId) : null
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
      // The project is the folder's, not this thread's own binding.
      inherited: source?.inherited ?? false,
      folder: fromFolder
        ? {
            id: fromFolder.folder.id,
            name: fromFolder.folder.name,
            project: {
              slug: fromFolder.access.project.slug,
              name: fromFolder.access.project.name,
              role: fromFolder.access.role,
              canWrite: fromFolder.access.canWrite,
              archived: fromFolder.access.project.archivedAt !== null,
            },
          }
        : null,
    })
  }

  if (req.method === "PUT") {
    if (!sharedVikingActive(db)) {
      return json({ error: "shared OpenViking is not enabled" }, 400)
    }
    const parsed = await req.json().catch(() => ({}))
    const body =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    const raw = body.project
    const trimmed = typeof raw === "string" ? raw.trim() : ""
    if (
      raw === null ||
      (typeof raw === "string" && (!trimmed || trimmed === "none"))
    ) {
      db.clearThreadVikingProject(user.id, sessionId)
      hub?.emit(user.id, { type: "threads.changed" })
      const fallback = threadProjectSource(db, user, sessionId)
      return json({
        ok: true,
        project: fallback
          ? {
              id: fallback.access.project.id,
              slug: fallback.access.project.slug,
              name: fallback.access.project.name,
              role: fallback.access.role,
              canWrite: fallback.access.canWrite,
              uri: projectVirtualRoot(fallback.access.project.slug),
            }
          : null,
        inherited: fallback?.inherited ?? false,
      })
    }
    if (typeof raw !== "string") {
      return json({ error: "project must be a slug, id, or null" }, 400)
    }
    const ref = trimmed
    const access = resolveUserProjectRef(db, user, ref)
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
