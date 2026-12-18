import type { Db, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { getTeamConfig, sharedVikingActive } from "./team"
import {
  accessibleVikingProjects,
  canWriteCompanySpace,
  projectVirtualRoot,
  type ResolvedBoundProject,
  resolveBoundProjectByStoredId,
  resolveUserBoundProjectRef,
  threadBoundProjectSource,
  threadFolderBoundProject,
} from "./viking-projects"

const THREAD_VIKING_PROJECT_RE = /^\/api\/threads\/([^/]+)\/viking-project$/

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

function serializeBoundProject(project: ResolvedBoundProject) {
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    kind: project.kind,
    path: project.path,
    archived: project.archived,
    role: project.role,
    canWrite: project.canWrite,
    uri: project.uri,
  }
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
    const threads = db
      .userThreadVikingProjects(user.id)
      .map((binding) => {
        const resolved = resolveBoundProjectByStoredId(
          db,
          user,
          binding.projectId,
        )
        if (!resolved) return null
        return {
          sessionId: binding.sessionId,
          project: {
            id: resolved.id,
            slug: resolved.slug,
            name: resolved.name,
            archived: resolved.archived,
            kind: resolved.kind,
            path: resolved.path,
          },
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
    return json({ shared, threads })
  }

  const threadMatch = THREAD_VIKING_PROJECT_RE.exec(url.pathname)
  if (!threadMatch) return null
  const sessionId = decodeURIComponent(threadMatch[1] ?? "").trim()
  if (!sessionId) return json({ error: "sessionId is required" }, 400)

  if (req.method === "GET") {
    const shared = sharedVikingActive(db)
    const source = threadBoundProjectSource(db, user, sessionId)
    const bound = source?.project ?? null
    // The folder's project is reported even when the thread's own binding
    // wins, so the picker can always offer the way back to it.
    const fromFolder = threadFolderBoundProject(db, user, sessionId)
    return json({
      shared,
      project: bound ? serializeBoundProject(bound) : null,
      // The project is the folder's, not this thread's own binding.
      inherited: source?.inherited ?? false,
      folder: fromFolder
        ? {
            id: fromFolder.folder.id,
            name: fromFolder.folder.name,
            project: {
              slug: fromFolder.project.slug,
              name: fromFolder.project.name,
              kind: fromFolder.project.kind,
              path: fromFolder.project.path,
              role: fromFolder.project.role,
              canWrite: fromFolder.project.canWrite,
              archived: fromFolder.project.archived,
            },
          }
        : null,
    })
  }

  if (req.method === "PUT") {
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
      const fallback = threadBoundProjectSource(db, user, sessionId)
      return json({
        ok: true,
        project: fallback ? serializeBoundProject(fallback.project) : null,
        inherited: fallback?.inherited ?? false,
      })
    }
    if (typeof raw !== "string") {
      return json({ error: "project must be a slug, id, or null" }, 400)
    }
    const resolved = resolveUserBoundProjectRef(db, user, trimmed)
    if ("error" in resolved) {
      return json({ error: resolved.error }, resolved.errorStatus)
    }
    db.setThreadVikingProject(user.id, sessionId, resolved.project.storedId)
    hub?.emit(user.id, { type: "threads.changed" })
    return json({
      ok: true,
      project: serializeBoundProject(resolved.project),
    })
  }

  return null
}
