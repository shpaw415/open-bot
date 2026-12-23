import { isDeepStrictEqual } from "node:util"
import { type Db, PlacementError, type TeamDesktopStorage } from "@open-bot/db"
import { desktopPlacement } from "./desktop-placement"
import { resolveUserSharedProjectMounts } from "./shared-projects"
import { getTeamConfig } from "./team"
import { projectSlugError } from "./viking-projects"

// The operator verifies where each retained Docker volume actually lives.
// Neither membership nor a healthy node proves this.
export type TeamDesktopPlan = {
  owner: string
  generation: string
  region: string
  diskMiB: number
  storage: TeamDesktopStorage
}

export type ProjectHost = { projectId: string; volume: string; node: string }

function projectHosts(inventory: readonly ProjectHost[]) {
  const projects = new Map<string, ProjectHost>()
  const volumes = new Set<string>()
  for (const entry of inventory) {
    if (
      projects.has(entry.projectId) ||
      volumes.has(entry.volume) ||
      !entry.node
    )
      throw new PlacementError("invalid")
    projects.set(entry.projectId, entry)
    volumes.add(entry.volume)
  }
  return projects
}

// Walk both sides of the membership graph, including people who are offline.
// A viewer still needs the same local volume as a writer. Visit each edge at
// most twice. Unrelated projects do not need to appear in this inventory.
function assignments(
  db: Db,
  plans: readonly TeamDesktopPlan[],
  inventory: readonly ProjectHost[],
  memoryMode: TeamDesktopStorage["memoryMode"],
) {
  const hosts = projectHosts(inventory)
  const members = new Map<string, string[]>()
  const accounts = new Map<
    string,
    ReturnType<typeof resolveUserSharedProjectMounts>
  >()
  for (const user of db.listUsers()) {
    if (user.disabled) continue
    const mounts = resolveUserSharedProjectMounts(db, user.id)
    accounts.set(user.id, mounts)
    for (const { projectId } of mounts) {
      const list = members.get(projectId) ?? []
      list.push(user.id)
      members.set(projectId, list)
    }
  }
  const queue = new Set(plans.map((p) => p.owner))
  if (!queue.size || queue.size !== plans.length)
    throw new PlacementError("invalid")
  const result = new Map<
    string,
    { node: string; projects: TeamDesktopStorage["projects"] }
  >()
  const connected = new Set<string>()
  for (const owner of queue) {
    const mounts = accounts.get(owner)
    if (!mounts?.length) throw new PlacementError("stale")
    let node: string | undefined
    const projects = mounts.map(({ projectId, slug, volume, readOnly }) => {
      const host = hosts.get(projectId)
      if (projectSlugError(slug) || host?.volume !== volume)
        throw new PlacementError("stale")
      if (node !== undefined && node !== host.node)
        throw new PlacementError("conflict")
      node = host.node
      for (const peer of members.get(projectId) ?? []) queue.add(peer)
      members.delete(projectId)
      connected.add(projectId)
      return { projectId, volume, readOnly }
    })
    if (!node) throw new PlacementError("invalid")
    projects.sort((a, b) => (a.volume < b.volume ? -1 : 1))
    result.set(owner, { node, projects })
  }
  // Never extend a component across a change in an existing member's mounts.
  for (const row of db.placement.active()) {
    const current = result.get(row.owner)
    if (row.kind !== "desktop") continue
    // Revocation can remove the last edge to a still-attached desktop.
    if (!current) {
      if (row.teamStorage?.projects.some((p) => connected.has(p.projectId)))
        throw new PlacementError("conflict")
      continue
    }
    if (
      row.node !== current.node ||
      row.teamStorage?.memoryMode !== memoryMode ||
      !isDeepStrictEqual(row.teamStorage.projects, current.projects)
    )
      throw new PlacementError("conflict")
  }
  return result
}

// Reserve only requested desktops. Nothing here starts a group, grants access
// or provisions missing storage. Membership and quota checks share one lock.
export function reserveTeamDesktops(
  db: Db,
  plans: readonly TeamDesktopPlan[],
  inventory: readonly ProjectHost[],
  ready: readonly string[],
) {
  return db.atomic(() => {
    const { mode, sharedViking } = getTeamConfig(db)
    if (mode !== "team") throw new PlacementError("stale")
    const memoryMode = sharedViking.enabled
      ? sharedViking.deployment
      : "personal"
    const groups = assignments(db, plans, inventory, memoryMode)
    return plans.map(({ owner, generation, storage, region, diskMiB }) => {
      const group = groups.get(owner)
      const user = db.userById(owner)
      const desktop = db.desktop(owner)
      if (
        !group ||
        !user ||
        user.disabled ||
        user.mustChangePassword ||
        !desktop ||
        storage.memoryMode !== memoryMode
      )
        throw new PlacementError("stale")
      const request = desktopPlacement(
        desktop,
        { ...storage, region, diskMiB, pinnedNode: group.node },
        generation,
      )
      const result = db.placement.reserveTeamDesktop(request, storage, ready)
      if (
        !isDeepStrictEqual(
          result.placement.teamStorage?.projects,
          group.projects,
        ) ||
        result.placement.desired === "stopped" ||
        result.placement.observed === "removed"
      )
        throw new PlacementError("stale")
      return result
    })
  })
}
