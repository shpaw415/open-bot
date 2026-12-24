import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  PROJECT_SLUG_PATTERN,
  PROJECT_VOLUME_PREFIX,
  RESERVED_PROJECT_SLUGS,
  TEAM_DISPLAY_PREFIX,
} from "../../../../packages/team-projects"
import { SHARED_PROJECTS_ROOT } from "../projects"
import { fields } from "./operator-files"
import { type Assignment, unavailable } from "./protocol"

export type ProjectFile = { projectId: string; name: string; sha256: string }

// One disposable, operator-provisioned group. No keys, commands or arbitrary
// mount paths in the grant. Both peers pin the digest of the same JSON.
export type TeamGrant = {
  projectFiles?: ProjectFile[]
  assignment: Assignment
  agent: string
  screen: string
  memory: string | null
  expiresAt: number
}

export type TeamMount = { name: string; path: string; writable: boolean }

export function teamDigest(grant: TeamGrant) {
  return createHash("sha256")
    .update("ob-team-v1\n")
    .update(JSON.stringify(grant))
    .digest("hex")
}

export function displayVolume(generation: string) {
  return `${TEAM_DISPLAY_PREFIX}${createHash("sha256").update(generation).digest("hex")}`
}

export function teamCommand(grant: TeamGrant) {
  return `${grant.projectFiles ? "ob-team-files-v1" : "ob-team-v1"} ${teamDigest(grant)}`
}

export function teamMembers({
  projectFiles,
  assignment: row,
  agent,
  screen,
  memory,
  expiresAt,
}: TeamGrant) {
  const storage = row.teamStorage
  if (
    !storage ||
    row.kind !== "desktop" ||
    row.owner !== row.workload ||
    row.pinnedNode !== row.node ||
    row.revision !== 0 ||
    row.desired !== "running" ||
    row.observed !== "pending" ||
    !Number.isSafeInteger(expiresAt) ||
    !storage.projects.length ||
    !["personal", "managed", "external"].includes(storage.memoryMode) ||
    (memory === null) !== (storage.personalMemory === null) ||
    (storage.memoryMode === "personal") !== (memory !== null)
  )
    throw unavailable()
  const members = new Map<string, TeamMount[]>()
  const names = new Set<string>()
  function mount(name: string, path: string, writable = true) {
    if (
      typeof name !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/.test(name) ||
      names.has(name) ||
      typeof writable !== "boolean"
    )
      throw unavailable()
    names.add(name)
    return { name, path, writable }
  }
  const { home, usrLocal, personalMemory, projects } = storage
  const privateIds = [home, usrLocal]
  if (memory !== null && personalMemory !== null) {
    privateIds.push(personalMemory)
    members.set(memory, [mount(personalMemory, "/data")])
  }
  if (
    !isDeepStrictEqual(privateIds.sort(), row.volumes) ||
    privateIds.some(
      (id) =>
        id.startsWith(PROJECT_VOLUME_PREFIX) ||
        id.startsWith(TEAM_DISPLAY_PREFIX),
    )
  )
    throw unavailable()
  const x11 = mount(displayVolume(row.generation), "/tmp/.X11-unix")
  const projectMounts = projects.map(({ volume, readOnly }) => {
    const slug = volume.slice(PROJECT_VOLUME_PREFIX.length)
    if (
      !volume.startsWith(PROJECT_VOLUME_PREFIX) ||
      !PROJECT_SLUG_PATTERN.test(slug) ||
      RESERVED_PROJECT_SLUGS.has(slug) ||
      typeof readOnly !== "boolean"
    )
      throw unavailable()
    return mount(volume, `${SHARED_PROJECTS_ROOT}/${slug}`, !readOnly)
  })
  if (projectFiles !== undefined) {
    if (
      memory !== null ||
      !Array.isArray(projectFiles) ||
      !projectFiles.length ||
      projectFiles.length > 32
    )
      throw unavailable()
    const seen = new Set<string>()
    for (const file of projectFiles) {
      fields(file, ["projectId", "name", "sha256"])
      const { projectId, name, sha256 } = file
      const key = JSON.stringify([projectId, name])
      if (
        typeof projectId !== "string" ||
        !projectId ||
        projects.filter((p) => p.projectId === projectId).length !== 1 ||
        typeof name !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.(txt|md)$/.test(name) ||
        typeof sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        seen.has(key)
      )
        throw unavailable()
      seen.add(key)
    }
  }
  members.set(agent, [
    mount(home, "/home/agent"),
    mount(usrLocal, "/usr/local"),
    x11,
    ...projectMounts,
  ])
  members.set(screen, [x11])
  if (
    members.size !== privateIds.length ||
    [...members.keys()].some(
      (id) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id),
    )
  )
    throw unavailable()
  return members
}
