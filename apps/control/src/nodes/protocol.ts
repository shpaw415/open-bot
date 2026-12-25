import { createHash, randomUUID } from "node:crypto"
import type { Db } from "@open-bot/db"

export type Assignment = ReturnType<Db["placement"]["active"]>[number]
export type Action = "inspect" | "wake" | "sleep" | "stop"
export type State = "running" | "stopped" | "partial"
export const unavailable = () => new Error("Desktop supervisor unavailable")

// The digest binds the independently reviewed node grant to this exact
// assignment. SSH authenticates the peers. No user data crosses the wire.
export function binding(row: Assignment) {
  if (
    // The personal supervisor has no authority over Team project mounts.
    row.teamStorage !== null ||
    row.kind !== "desktop" ||
    row.owner !== row.workload ||
    ![2, 3].includes(row.volumes.length)
  )
    throw unavailable()
  return createHash("sha256")
    .update(
      JSON.stringify([
        "ob-desktop-v1",
        row.node,
        row.workload,
        row.owner,
        row.generation,
        row.region,
        row.pinnedNode,
        row.cpuMillis,
        row.memoryMiB,
        row.diskMiB,
        row.volumes,
      ]),
    )
    .digest("hex")
}

// Revision zero preserves the original wire format and provisioned lock.
export function revisionSuffix(revision: number) {
  if (!Number.isInteger(revision) || revision < 0 || revision > 65536)
    throw unavailable()
  return revision ? ` ${revision}` : ""
}

export function command(row: Assignment, action: Action) {
  const digest = binding(row)
  return {
    binding: digest,
    line: `ob-desktop-v1 ${digest} ${row.volumes.length} ${action} ${randomUUID()}${revisionSuffix(row.revision)}`,
  }
}

export function parseCommand(line: string) {
  const match =
    /^ob-desktop-v1 ([a-f0-9]{64}) ([23]) (inspect|wake|sleep|stop) ([a-f0-9-]{36})(?: ([1-9][0-9]{0,4}))?(?: hosts ([a-f0-9]{64}))?$/.exec(
      line,
    )
  if (!match || (match[6] && match[3] !== "inspect")) throw unavailable()
  const revision = Number(match[5] ?? 0)
  revisionSuffix(revision)
  if (
    (match[3] === "sleep" && revision % 2 !== 1) ||
    (match[3] === "wake" && revision % 2 !== 0)
  )
    throw unavailable()
  return {
    revision,
    binding: match[1],
    members: Number(match[2]),
    action: match[3] as Action,
    hostNonce: match[6],
  }
}

export function parseReply(request: string, reply: string): State {
  for (const state of ["running", "stopped", "partial"] as const) {
    if (reply === `${request} ${state}\n`) return state
  }
  throw unavailable()
}
