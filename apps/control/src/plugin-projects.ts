import type { Db } from "@open-bot/db"
import {
  compareApiVersion,
  isProjectPermissionList,
  pluginCompatibilityIssue,
  type PluginManifest,
  type ProjectPermission,
} from "@open-bot/plugin-kit"
import { readBoundedJson } from "./body-limit"
import { opencodeExec } from "./docker"
import type { EventHub } from "./events"
import { pageServerByToken, pageStateFor } from "./plugin-pages"
import {
  isSharedProjectPath,
  PROJECTS_ROOT,
  projectDir,
  projectName,
  slugifyName,
} from "./projects"
import { parseSharedProjectApiId } from "./shared-projects"

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })
const denied = () => json({ error: "forbidden" }, 403)
const conflict = () =>
  json({ error: "project name or folder already in use" }, 409)

function personal(project: { id: string; path: string }) {
  return (
    !parseSharedProjectApiId(project.id) && !isSharedProjectPath(project.path)
  )
}

export async function handlePluginProjects(
  req: Request,
  id: string | undefined,
  db: Db,
  hub: Pick<EventHub, "emit">,
  allow: (userId: string) => boolean,
  exec = opencodeExec,
) {
  let scope: ProjectPermission | undefined
  if (!id && req.method === "GET") scope = "read"
  if (!id && req.method === "POST") scope = "create"
  if (id && req.method === "PATCH") scope = "edit"
  if (!scope) return json({ error: "method not allowed" }, 405)
  const token = req.headers.get("x-open-bot-page-token") ?? ""
  const caller = pageServerByToken(token)
  if (
    !caller ||
    ["cookie", "authorization", "x-open-bot-owner-token"].some((h) =>
      req.headers.has(h),
    )
  )
    return json({ error: "unauthorized" }, 401)

  const { userId, pluginId } = caller
  const revision = pageStateFor(userId, pluginId)?.revision
  // Pin the original page server through body streaming and desktop execution.
  const authorized = () => {
    const owner = db.userById(userId)
    const row = db.installedPlugin(userId, pluginId)
    const page = pageStateFor(userId, pluginId)
    if (
      !owner ||
      owner.disabled ||
      owner.mustChangePassword ||
      !row?.enabled ||
      !revision ||
      page?.token !== token ||
      page.revision !== revision ||
      row.frameRevision !== revision
    )
      return false

    const manifest = row.manifest as PluginManifest
    const scopes = manifest.permissions?.projects
    return (
      !!manifest.dashboard?.pages?.entry &&
      !!manifest.compatibility &&
      !pluginCompatibilityIssue(manifest.compatibility) &&
      compareApiVersion(manifest.compatibility.minApiVersion, "1.11.0") >= 0 &&
      isProjectPermissionList(scopes) &&
      scopes.includes(scope)
    )
  }
  if (!authorized()) return denied()
  if (!allow(userId)) return json({ error: "rate_limited" }, 429)
  if (scope === "read") {
    const projects = db
      .projects(userId)
      .filter(personal)
      .map(({ id, name }) => ({ id, name }))
    return json({ projects })
  }

  let body: unknown
  try {
    body = await readBoundedJson(req, 4096)
  } catch (error) {
    if (error instanceof SyntaxError)
      return json({ error: "invalid JSON" }, 400)
    throw error
  }
  if (!authorized()) return denied()
  const name =
    body &&
    typeof body === "object" &&
    "name" in body &&
    Object.keys(body).length === 1
      ? projectName(body.name)
      : null
  if (!name) return json({ error: "expected a project name only" }, 400)

  if (id) {
    const project = db.projectById(id, userId)
    if (!project || !personal(project)) return json({ error: "not found" }, 404)
    const clash = db.projectByName(userId, name)
    if (clash && clash.id !== id) return conflict()
    db.renameProject(id, userId, name)
    hub.emit(userId, { type: "projects.changed" })
    hub.emit(userId, { type: "threads.changed" })
    return json({ project: { id, name } })
  }

  const slug = slugifyName(name)
  if (!slug) return json({ error: "invalid project name" }, 400)
  const path = projectDir(slug)
  if (isSharedProjectPath(path)) return json({ error: "reserved folder" }, 400)
  const taken = () =>
    db
      .projects(userId)
      .some((p) => p.name === name || p.path.replace(/\/+$/, "") === path)
  if (taken()) return conflict()
  // Work relative to the physical workspace. Never adopt an existing folder
  // or symlink, start a desktop, or remove a folder after a lost grant.
  const made = await exec(
    userId,
    [
      "sh",
      "-c",
      `cd -P "$1" && [ "$PWD" = "$1" ] || exit 1
     mkdir -- "$2" && exit 0
     if [ -e "$2" ] || [ -L "$2" ]; then exit 17; fi
     exit 1`,
      "ob-project",
      PROJECTS_ROOT,
      slug,
    ],
    10_000,
  ).catch(() => null)
  if (!authorized()) return denied()
  if (made?.code === 17) return conflict()
  if (made?.code !== 0)
    return json({ error: "could not create project folder" }, 502)
  if (taken()) return conflict()
  const project = { id: crypto.randomUUID(), name }
  db.createProject({ ...project, userId, path, createdAt: Date.now() })
  hub.emit(userId, { type: "projects.changed" })
  return json({ project })
}
