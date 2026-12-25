import { randomUUID } from "node:crypto"
import {
  type Assignment,
  binding,
  revisionSuffix,
  unavailable,
} from "./protocol"

export const services = {
  hold: { role: "agent", port: null },
  uploads: { role: "agent", port: null },
  files: { role: "agent", port: null },
  page: { role: "agent", port: 4740 },
  preview: { role: "agent", port: 4700 },
  chat: { role: "agent", port: 4096 },
  screen: { role: "screen", port: 6080 },
  memory: { role: "memory", port: 1933 },
} as const
export type Service = keyof typeof services
export type ReadinessService = "chat" | "screen" | "memory"

function validService(value: string): value is Service {
  return Object.hasOwn(services, value)
}

export function requireService(row: Assignment, service: Service) {
  if (
    !validService(service) ||
    (service === "memory" && row.volumes.length !== 3)
  )
    throw unavailable()
}

export function routeCommand(row: Assignment, service: Service) {
  requireService(row, service)
  const digest = binding(row)
  const nonce = randomUUID()
  return {
    digest,
    nonce,
    line: `ob-stream-v1 ${digest} ${row.volumes.length} ${service} ${nonce}${revisionSuffix(row.revision)}`,
  }
}

// The operator pins the service in the forced command for each route key.
export function parseRoute(line: string, allowed: string) {
  const match =
    /^ob-stream-v1 ([a-f0-9]{64}) ([23]) (chat|screen|memory|hold|files|uploads|preview|page) ([a-f0-9-]{36})(?: ([1-9][0-9]{0,4}))?$/.exec(
      line,
    )
  if (!match || !validService(allowed) || allowed !== match[3])
    throw unavailable()
  const revision = Number(match[5] ?? 0)
  revisionSuffix(revision)
  if (revision % 2 !== 0) throw unavailable()
  return {
    revision,
    binding: match[1],
    members: Number(match[2]),
    service: allowed,
    nonce: match[4],
  }
}
