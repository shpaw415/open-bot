import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  PROJECT_SLUG_PATTERN,
  PROJECT_VOLUME_PREFIX,
  RESERVED_PROJECT_SLUGS,
  TEAM_DISPLAY_PREFIX,
} from "../../../../packages/team-projects"
import { SHARED_PROJECTS_ROOT } from "../projects"
import { type Assignment, unavailable } from "./protocol"

// One disposable, operator-provisioned group. No keys, commands or arbitrary
// mount paths in the grant. Both peers pin the digest of the same JSON.
export type TeamGrant = {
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

export function teamMembers({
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

// One outstanding challenge at a time. Reject trailing or oversized frames.
export async function teamLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  let line = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done || value.length + line.length > 160) throw unavailable()
    line += Buffer.from(value).toString("latin1")
    if (line.includes("\n")) {
      if (line.indexOf("\n") !== line.length - 1) throw unavailable()
      return line.slice(0, -1)
    }
  }
}

export async function teamStopped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  nonce: string,
) {
  if (
    (await teamLine(reader)) !== `stopped ${nonce}` ||
    !(await reader.read()).done
  )
    throw unavailable()
}
