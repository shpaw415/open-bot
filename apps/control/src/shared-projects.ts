import type {
  Db,
  User,
  VikingProjectRole,
  VikingProjectVisibility,
} from "@open-bot/db"
import { PROJECT_VOLUME_PREFIX } from "../../../packages/team-projects"
import {
  desktopBusy,
  desktopSharedProjectMounts,
  destroySharedProjectVolume,
  isRunning,
  type SharedProjectVolumeMount,
  startDesktop,
  stopDesktop,
} from "./docker"
import { names } from "./env"
import type { EventHub } from "./events"
import { resolveDesktopProviders } from "./key-vault"
import { projectCategory, SHARED_PROJECTS_ROOT } from "./projects"
import { teamMode } from "./team"
import {
  accessibleVikingProjects,
  resolveUserProjectAccess,
} from "./viking-projects"
import { resolveDesktopSharedVikingMode } from "./viking-shared"

export const SHARED_PROJECT_ID_PREFIX = "shared-"

export type SharedProjectMount = SharedProjectVolumeMount & {
  projectId: string
  name: string
  role: VikingProjectRole
  archived: boolean
  visibility: VikingProjectVisibility
}

export type ResolvedUserProject = {
  id: string
  name: string
  path: string
  category: "shared" | "plugins" | "general"
  createdAt: number
  shared: boolean
  readOnly: boolean
  slug?: string
  projectId?: string
  role?: VikingProjectRole
  archived?: boolean
  visibility?: VikingProjectVisibility
  mountPending?: boolean
}

export function sharedProjectPath(slug: string): string {
  return `${SHARED_PROJECTS_ROOT}/${slug}`
}

export function sharedProjectVolume(slug: string): string {
  return `${PROJECT_VOLUME_PREFIX}${slug}`
}

export function sharedProjectApiId(projectId: string): string {
  return `${SHARED_PROJECT_ID_PREFIX}${projectId}`
}

export function parseSharedProjectApiId(id: string): string | null {
  if (!id.startsWith(SHARED_PROJECT_ID_PREFIX)) return null
  const raw = id.slice(SHARED_PROJECT_ID_PREFIX.length).trim()
  return raw || null
}

export function resolveUserSharedProjectMounts(
  db: Db,
  userId: string,
): SharedProjectMount[] {
  if (teamMode(db) !== "team") return []
  const user = db.userById(userId)
  if (!user || user.disabled) return []
  return accessibleVikingProjects(db, user, true)
    .map(({ project, role, canWrite }) => ({
      projectId: project.id,
      slug: project.slug,
      name: project.name,
      volume: sharedProjectVolume(project.slug),
      mountPath: sharedProjectPath(project.slug),
      readOnly: !canWrite,
      role,
      archived: project.archivedAt !== null,
      visibility: project.visibility,
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug))
}

export function sharedProjectMountsMatch(
  current: Array<{ volume: string; mountPath: string; readOnly: boolean }>,
  desired: Array<{ volume: string; mountPath: string; readOnly: boolean }>,
): boolean {
  if (current.length !== desired.length) return false
  const sortedCurrent = [...current].sort((a, b) =>
    a.mountPath.localeCompare(b.mountPath),
  )
  const sortedDesired = [...desired].sort((a, b) =>
    a.mountPath.localeCompare(b.mountPath),
  )
  for (let i = 0; i < sortedCurrent.length; i += 1) {
    const c = sortedCurrent[i]
    const d = sortedDesired[i]
    if (
      c.volume !== d.volume ||
      c.mountPath !== d.mountPath ||
      c.readOnly !== d.readOnly
    ) {
      return false
    }
  }
  return true
}

const pendingProjectMountSync = new Set<string>()
const activeUserSync = new Map<string, Promise<void>>()
const rerunUserSync = new Set<string>()

export function isUserProjectMountSyncPending(userId: string): boolean {
  return pendingProjectMountSync.has(userId)
}

export function resetSharedProjectSyncForTest() {
  pendingProjectMountSync.clear()
  activeUserSync.clear()
  rerunUserSync.clear()
}

export function resolveUserProject(
  db: Db,
  user: User,
  id: string,
): ResolvedUserProject | null {
  const sharedId = parseSharedProjectApiId(id)
  if (sharedId) {
    if (teamMode(db) !== "team") return null
    const project = db.vikingProjectById(sharedId)
    if (!project) return null
    const access = resolveUserProjectAccess(db, user, project.slug)
    if (!access) return null
    return {
      id: sharedProjectApiId(project.id),
      projectId: project.id,
      slug: project.slug,
      name: project.name,
      path: sharedProjectPath(project.slug),
      category: "shared",
      createdAt: project.createdAt,
      shared: true,
      readOnly: !access.canWrite,
      role: access.role,
      archived: project.archivedAt !== null,
      visibility: project.visibility,
      mountPending: pendingProjectMountSync.has(user.id),
    }
  }
  const personal = db.projectById(id, user.id)
  if (!personal) return null
  return {
    id: personal.id,
    name: personal.name,
    path: personal.path,
    category: projectCategory(personal.path),
    createdAt: personal.createdAt,
    shared: false,
    readOnly: false,
  }
}

export function listUserProjectsWithShared(
  db: Db,
  user: User,
): ResolvedUserProject[] {
  const personal: ResolvedUserProject[] = db
    .projects(user.id)
    .map(({ id, name, path, createdAt }) => ({
      id,
      name,
      path,
      category: projectCategory(path),
      createdAt,
      shared: false,
      readOnly: false,
    }))
  if (teamMode(db) !== "team") return personal
  const mountPending = pendingProjectMountSync.has(user.id)
  const shared: ResolvedUserProject[] = accessibleVikingProjects(
    db,
    user,
    true,
  ).map(({ project, role, canWrite }) => ({
    id: sharedProjectApiId(project.id),
    projectId: project.id,
    slug: project.slug,
    name: project.name,
    path: sharedProjectPath(project.slug),
    category: "shared",
    createdAt: project.createdAt,
    shared: true,
    readOnly: !canWrite,
    role,
    archived: project.archivedAt !== null,
    visibility: project.visibility,
    mountPending,
  }))
  return [...shared, ...personal]
}

export function usersWithSharedProjectAccess(
  db: Db,
  projectId: string,
): string[] {
  if (teamMode(db) !== "team") return []
  const project = db.vikingProjectById(projectId)
  if (!project) return []
  return db
    .listUsers()
    .filter(
      (user) =>
        !user.disabled &&
        resolveUserProjectAccess(db, user, project.slug) !== null,
    )
    .map((user) => user.id)
}

async function syncOneUserDesktopMounts(
  db: Db,
  hub: EventHub | undefined,
  userId: string,
): Promise<void> {
  const user = db.userById(userId)
  const desktop = db.desktop(userId)
  if (!user || user.disabled || !desktop) {
    pendingProjectMountSync.delete(userId)
    return
  }
  const running = await isRunning(names(userId).opencode).catch(() => false)
  if (!running) {
    pendingProjectMountSync.delete(userId)
    return
  }
  const desired = resolveUserSharedProjectMounts(db, userId)
  const current = await desktopSharedProjectMounts(userId).catch(() => null)
  if (current !== null && sharedProjectMountsMatch(current, desired)) {
    if (pendingProjectMountSync.delete(userId)) {
      hub?.emit(userId, { type: "projects.changed" })
    }
    return
  }
  const busy = await desktopBusy(userId, desktop).catch(() => true)
  if (busy) {
    if (!pendingProjectMountSync.has(userId)) {
      pendingProjectMountSync.add(userId)
      hub?.emit(userId, { type: "projects.changed" })
    }
    return
  }
  try {
    await stopDesktop(userId)
    const auth = resolveDesktopProviders(db, userId)
    await startDesktop(
      userId,
      desktop,
      auth.viking,
      auth.image,
      auth.system1,
      auth.video,
      auth.model3d,
      auth.chatKeys,
      auth.teamOpencodeAuth,
      resolveDesktopSharedVikingMode(db),
      resolveUserSharedProjectMounts(db, userId),
      auth.mode,
      db,
    )
    pendingProjectMountSync.delete(userId)
    hub?.emit(userId, { type: "projects.changed" })
  } catch (error) {
    pendingProjectMountSync.add(userId)
    console.error(
      `shared project mount sync ${userId}: ${error instanceof Error ? error.message : error}`,
    )
  }
}

function scheduleUserSync(
  db: Db,
  hub: EventHub | undefined,
  userId: string,
): Promise<void> {
  const existing = activeUserSync.get(userId)
  if (existing) {
    rerunUserSync.add(userId)
    return existing
  }
  const job = (async () => {
    try {
      do {
        rerunUserSync.delete(userId)
        await syncOneUserDesktopMounts(db, hub, userId)
      } while (rerunUserSync.has(userId))
    } finally {
      activeUserSync.delete(userId)
    }
  })()
  activeUserSync.set(userId, job)
  return job
}

export function scheduleSharedProjectSync(
  db: Db,
  hub: EventHub | undefined,
  userIds: string[],
  opts: { destroyVolumeSlug?: string } = {},
): Promise<void> {
  const unique = [...new Set(userIds.filter(Boolean))]
  for (const userId of unique) {
    hub?.emit(userId, { type: "projects.changed" })
  }
  const job = (async () => {
    await Promise.all(unique.map((userId) => scheduleUserSync(db, hub, userId)))
    if (opts.destroyVolumeSlug) {
      await destroySharedProjectVolume(opts.destroyVolumeSlug).catch(
        (error) => {
          console.error(
            `destroy shared project volume ${opts.destroyVolumeSlug}: ${error instanceof Error ? error.message : error}`,
          )
        },
      )
    }
  })()
  void job.catch(() => {})
  return job
}

export async function drainPendingSharedProjectMounts(
  db: Db,
  hub?: EventHub,
): Promise<void> {
  if (pendingProjectMountSync.size === 0) return
  const userIds = [...pendingProjectMountSync]
  await Promise.all(userIds.map((userId) => scheduleUserSync(db, hub, userId)))
}
