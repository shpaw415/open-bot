import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import {
  digest,
  type Placement,
  payload,
  prepare,
  unavailable,
} from "../workers/placement"
import { workerLimits } from "../workers/resources"
import type { Assignment } from "./protocol"
import { type Peer, sshOptions } from "./ssh"

type WorkerKind = "plugin" | "site" | "room"

export type WorkerCall = {
  placement: Placement
  input: unknown
  image: string
  audience: string
}
export type WorkerGrant = {
  assignment: Assignment
  expiresAt: number
  image: string
  audience: string
  destination: string
  plan: string
  slot: string
  sourceHash: string
  inputHash: string
}

export function workerDigest(grant: WorkerGrant) {
  return digest(`ob-worker-v1\n${JSON.stringify(grant)}`)
}

export function encodeWorkerFrame(value: unknown) {
  const text = JSON.stringify(value)
  if (
    !text ||
    Buffer.byteLength(text) > 8192 ||
    !isDeepStrictEqual(JSON.parse(text), value)
  )
    throw unavailable()
  return Buffer.from(text).toString("base64")
}

export function decodeWorkerFrame(encoded: string): unknown {
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.length > 8192 || bytes.toString("base64") !== encoded)
    throw unavailable()
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  )
  if (encodeWorkerFrame(value) !== encoded) throw unavailable()
  return value
}

export function checkWorkerGrant(grant: WorkerGrant) {
  const row = grant.assignment
  if (
    row.kind !== "worker" ||
    row.teamStorage !== null ||
    row.volumes.length ||
    row.pinnedNode !== row.node ||
    !row.node ||
    row.desired !== "running" ||
    row.observed !== "pending" ||
    row.revision !== 0 ||
    row.cpuMillis !== workerLimits.cpus * 1000 ||
    row.memoryMiB !== workerLimits.memoryMiB ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.generation) ||
    !Number.isSafeInteger(grant.expiresAt) ||
    typeof grant.image !== "string" ||
    typeof grant.audience !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(grant.image) ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(grant.audience) ||
    ![
      grant.destination,
      grant.slot,
      grant.plan,
      grant.sourceHash,
      grant.inputHash,
    ].every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))
  )
    throw unavailable()
}

export function workerWorkload(call: WorkerCall) {
  return digest(
    JSON.stringify([
      call.placement.siteOnly ? "site" : "plugin",
      call.placement.account,
      call.placement.members[0].installation,
    ]),
  )
}

export function workerIntent(call: WorkerCall, kind: WorkerKind) {
  const { placement, image, audience, input } = call
  if (
    (kind !== "plugin" && kind !== "site" && kind !== "room") ||
    typeof audience !== "string" ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(audience) ||
    placement.siteOnly !== (kind === "site" ? true : undefined) ||
    placement.group !== undefined ||
    placement.members.length !== 1
  )
    throw unavailable()
  const plan = prepare(placement, image)
  const slot = plan.slots[0]
  const effect = "effect" in slot.target ? slot.target.effect : undefined
  if (
    (kind === "plugin" &&
      "effect" in slot.target &&
      effect !== "database.receipt") ||
    (kind === "room" &&
      (effect !== "object.commit" || Object.keys(slot.target).length !== 1))
  )
    throw unavailable()
  const body = payload(slot, input)
  encodeWorkerFrame({ deadline: Number.MAX_SAFE_INTEGER, source: slot.source })
  return {
    image,
    audience,
    plan: plan.key,
    slot: slot.key,
    sourceHash: digest(slot.source),
    inputHash: digest(encodeWorkerFrame(body)),
  }
}

export function workerDestination(peer: Peer) {
  return digest(JSON.stringify(sshOptions(peer)))
}

export function workerSnapshot(call: WorkerCall, peer: Peer, kind: WorkerKind) {
  return {
    ...workerIntent(call, kind),
    destination: workerDestination(peer),
  }
}

export type WorkerTarget = {
  peer: Peer
  node: string
  region: string
  diskMiB: number
  expiresAt: number
}

// Reserve only a fresh single-member call. The grant contains hashes,
// never the handler, its input, a credential or authority to apply an effect.
export function reserveWorkerCall(
  db: Db,
  call: WorkerCall,
  target: WorkerTarget,
  kind: WorkerKind = "plugin",
): WorkerGrant {
  const snapshot = workerSnapshot(call, target.peer, kind)
  return db.atomic(() => {
    const owner = call.placement.account
    const user = db.userById(owner)
    const remaining = target.expiresAt - Date.now()
    if (
      !user ||
      user.disabled ||
      user.mustChangePassword ||
      remaining <= 0 ||
      remaining > 120000
    )
      throw unavailable()
    const { created, placement: assignment } = db.placement.reserve(
      {
        kind: "worker",
        owner,
        workload: workerWorkload(call),
        generation: crypto.randomUUID(),
        region: target.region,
        pinnedNode: target.node,
        cpuMillis: workerLimits.cpus * 1000,
        memoryMiB: workerLimits.memoryMiB,
        diskMiB: target.diskMiB,
        volumes: [],
      },
      [target.node],
    )
    if (!created) throw unavailable()
    const grant = { assignment, expiresAt: target.expiresAt, ...snapshot }
    checkWorkerGrant(grant)
    return grant
  })
}
