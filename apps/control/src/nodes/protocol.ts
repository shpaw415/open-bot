import { createHash, randomUUID } from "node:crypto"
import type { Db } from "@open-bot/db"

export type Assignment = ReturnType<Db["placement"]["active"]>[number]
export type Action = "inspect" | "wake" | "stop"
export type State = "running" | "stopped" | "partial"
export const unavailable = () => new Error("Desktop supervisor unavailable")

// The digest binds the independently reviewed node grant to this exact
// assignment. SSH authenticates the peers. No user data crosses the wire.
export function binding(row: Assignment) {
  if (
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

export function command(row: Assignment, action: Action) {
  const digest = binding(row)
  return {
    binding: digest,
    line: `ob-desktop-v1 ${digest} ${row.volumes.length} ${action} ${randomUUID()}`,
  }
}

export function parseCommand(line: string) {
  const match =
    /^ob-desktop-v1 ([a-f0-9]{64}) ([23]) (inspect|wake|stop) ([a-f0-9-]{36})$/.exec(
      line,
    )
  if (!match) throw unavailable()
  return {
    binding: match[1],
    members: Number(match[2]),
    action: match[3] as Action,
  }
}

export function parseReply(request: string, reply: string): State {
  for (const state of ["running", "stopped", "partial"] as const) {
    if (reply === `${request} ${state}\n`) return state
  }
  throw unavailable()
}
