import type { Db, ThreadDir, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { sharedVikingActive } from "./team"
import {
  resolveUserProjectAccess,
  resolveUserProjectRef,
} from "./viking-projects"

export const DIR_NAME_MAX = 48

export type ThreadDirProjectView = {
  id: string
  slug: string
  name: string
  archived: boolean
}

export type ThreadDirView = {
  id: string
  name: string
  createdAt: number
  project: ThreadDirProjectView | null
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

// Trims and normalizes a folder label the way thread titles are sanitized:
// control characters become spaces, inner whitespace collapses.
export function sanitizeDirName(raw: unknown): string | null {
  if (raw == null) return ""
  if (typeof raw !== "string") return null
  const stripped = Array.from(raw)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code < 32 || code === 127 ? " " : ch
    })
    .join("")
  return stripped.replace(/\s+/g, " ").trim().slice(0, DIR_NAME_MAX)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function dirView(
  db: Db,
  row: ThreadDir,
  user?: Pick<User, "id" | "role" | "disabled">,
): ThreadDirView {
  const project =
    row.projectId && typeof db.vikingProjectById === "function"
      ? db.vikingProjectById(row.projectId)
      : null
  // The project reference is a Team-mode fact: fail closed when outside
  // shared OpenViking, when the viewer is unknown, or when access is revoked.
  const visible =
    project &&
    sharedVikingActive(db) &&
    Boolean(user && resolveUserProjectAccess(db, user, project.slug))
      ? project
      : null
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    project: visible
      ? {
          id: visible.id,
          slug: visible.slug,
          name: visible.name,
          archived: visible.archivedAt !== null,
        }
      : null,
  }
}

function nameTaken(
  db: Db,
  userId: string,
  name: string,
  exceptId?: string,
): boolean {
  const wanted = name.toLowerCase()
  return db
    .threadDirs(userId)
    .some((row) => row.id !== exceptId && row.name.toLowerCase() === wanted)
}

/**
 * A folder's project pick: a slug, a project id, or null to clear it.
 * Access is checked against the signed-in user, exactly like a thread's
 * own project binding.
 */
function resolveProjectPick(
  db: Db,
  user: User,
  raw: unknown,
): { projectId: string | null } | { error: Response } {
  if (raw == null) return { projectId: null }
  if (typeof raw !== "string")
    return {
      error: json({ error: "projectId must be a slug, id, or null" }, 400),
    }
  const ref = raw.trim()
  if (!ref || ref === "none") return { projectId: null }
  if (!sharedVikingActive(db))
    return { error: json({ error: "shared OpenViking is not enabled" }, 400) }
  const access = resolveUserProjectRef(db, user, ref)
  if (!access)
    return {
      error: json({ error: `project not found or access denied: ${ref}` }, 404),
    }
  return { projectId: access.project.id }
}

// Case-insensitive find-or-create used by POST /api/threads (ob-thread --dir):
// agents name a folder at thread creation and should not need a create call.
export function findOrCreateThreadDir(
  db: Db,
  userId: string,
  name: string,
): ThreadDirView {
  const existing = db.threadDirByName(userId, name)
  const viewer =
    typeof db.userById === "function"
      ? (db.userById(userId) ?? undefined)
      : undefined
  if (existing) return dirView(db, existing, viewer)
  const row = {
    id: crypto.randomUUID(),
    userId,
    name,
    projectId: null,
    createdAt: Date.now(),
  }
  db.createThreadDir(row)
  return dirView(db, row, viewer)
}

export function handleThreadDirs(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
): Response | Promise<Response> | null {
  if (url.pathname === "/api/thread-dirs" && req.method === "GET")
    return json({
      dirs: db.threadDirs(user.id).map((row) => dirView(db, row, user)),
    })

  if (url.pathname === "/api/thread-dirs/assignments" && req.method === "GET")
    return json({
      threads: db
        .threadDirAssignments(user.id)
        .map((row) => ({ sessionId: row.sessionId, dirId: row.dirId })),
    })

  if (url.pathname === "/api/thread-dirs" && req.method === "POST")
    return createThreadDir(req, db, user, hub)

  if (url.pathname === "/api/thread-dirs/assign" && req.method === "PUT")
    return assignThreadDir(req, db, user, hub)

  const match = url.pathname.match(/^\/api\/thread-dirs\/([^/]+)$/)
  if (!match) return null
  const id = decodeURIComponent(match[1] ?? "")
  if (req.method === "PUT") return updateThreadDir(req, db, user, id, hub)
  if (req.method === "DELETE") return removeThreadDir(db, user, id, hub)
  return null
}

async function createThreadDir(
  req: Request,
  db: Db,
  user: User,
  hub: EventHub,
): Promise<Response> {
  const rawBody = await req.json().catch(() => null)
  if (!isPlainObject(rawBody)) return json({ error: "invalid json" }, 400)
  const body = rawBody as {
    name?: unknown
    projectId?: unknown
  }
  const name = sanitizeDirName(body.name)
  if (name === null) return json({ error: "name must be a string" }, 400)
  if (!name) return json({ error: "name is required" }, 400)
  if (nameTaken(db, user.id, name))
    return json({ error: "a folder with that name already exists" }, 409)
  const pick = resolveProjectPick(db, user, body.projectId)
  if ("error" in pick) return pick.error
  const row = {
    id: crypto.randomUUID(),
    userId: user.id,
    name,
    projectId: pick.projectId,
    createdAt: Date.now(),
  }
  db.createThreadDir(row)
  hub.emit(user.id, { type: "threads.changed" })
  return json(dirView(db, row, user), 201)
}

async function updateThreadDir(
  req: Request,
  db: Db,
  user: User,
  id: string,
  hub: EventHub,
): Promise<Response> {
  const rawBody = await req.json().catch(() => null)
  if (!isPlainObject(rawBody)) return json({ error: "invalid json" }, 400)
  const body = rawBody as {
    name?: unknown
    projectId?: unknown
  }
  const current = db.threadDirById(id, user.id)
  if (!current) return json({ error: "not found" }, 404)
  const name = sanitizeDirName(body.name ?? current.name)
  if (name === null) return json({ error: "name must be a string" }, 400)
  if (!name) return json({ error: "name is required" }, 400)
  if (nameTaken(db, user.id, name, id))
    return json({ error: "a folder with that name already exists" }, 409)
  let projectId = current.projectId
  if ("projectId" in body) {
    const pick = resolveProjectPick(db, user, body.projectId)
    if ("error" in pick) return pick.error
    projectId = pick.projectId
  }
  let saved = db.renameThreadDir(id, user.id, name)
  if (saved && "projectId" in body) {
    saved = db.setThreadDirProject(id, user.id, projectId)
  }
  if (!saved) return json({ error: "not found" }, 404)
  hub.emit(user.id, { type: "threads.changed" })
  return json(dirView(db, saved, user))
}

function removeThreadDir(
  db: Db,
  user: User,
  id: string,
  hub: EventHub,
): Response {
  if (!db.deleteThreadDir(id, user.id)) return json({ error: "not found" }, 404)
  hub.emit(user.id, { type: "threads.changed" })
  return json({ ok: true })
}

async function assignThreadDir(
  req: Request,
  db: Db,
  user: User,
  hub: EventHub,
): Promise<Response> {
  const rawBody = await req.json().catch(() => null)
  if (!isPlainObject(rawBody)) return json({ error: "invalid json" }, 400)
  const body = rawBody as {
    sessionId?: unknown
    dirId?: unknown
  }
  if (typeof body.sessionId !== "string" || !body.sessionId.trim())
    return json({ error: "sessionId is required" }, 400)
  let dirId: string | null = null
  if (body.dirId != null) {
    if (typeof body.dirId !== "string")
      return json({ error: "dirId must be a string or null" }, 400)
    if (!db.threadDirById(body.dirId, user.id))
      return json({ error: "unknown folder" }, 400)
    dirId = body.dirId
  }
  db.setThreadDir(user.id, body.sessionId.trim(), dirId)
  hub.emit(user.id, { type: "threads.changed" })
  return json({ ok: true, sessionId: body.sessionId.trim(), dirId })
}
