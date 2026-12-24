import { resolve } from "node:path"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { sandboxProfile } from "../apps/control/src/nodes/sandbox-grant"
import {
  type SandboxPlan,
  sandboxBlock,
  sandboxIntent,
} from "../apps/control/src/nodes/sandbox-session"
import type { Peer } from "../apps/control/src/nodes/ssh"
import {
  checkWorkerGrant,
  type WorkerCall,
  workerDestination,
  workerIntent,
  workerWorkload,
} from "../apps/control/src/nodes/worker-grant"
import {
  controlResources,
  workerLimits,
} from "../apps/control/src/workers/resources"
import type { Db } from "../packages/db/src"
import type { Admission, ServiceQueue } from "./scaling-scheduler"

export type ServicePin = {
  port: number
  identity: string
  knownHosts: string
  id: string | null
  address: string
  images: Record<string, string>
}

// The demand sampler assumes interchangeable hosts of a supported kind.
// Refuse mixed image revisions until a rolling update has completed.
export function scalingServices(
  db: Db,
  region: string,
  queue: ServiceQueue,
  pins: ServicePin[],
) {
  function requireImage(kind: "worker" | "sandbox", image: string) {
    const candidates = pins.filter((p) => Object.hasOwn(p.images, kind))
    if (!candidates.length || candidates.some((p) => p.images[kind] !== image))
      throw unavailable()
  }

  function enqueueWorker(
    input: WorkerCall,
    diskMiB: number,
    admission: Admission,
    kind: Parameters<typeof workerIntent>[1] = "plugin",
  ) {
    if (!Number.isSafeInteger(diskMiB) || diskMiB < 1) throw unavailable()
    const call = structuredClone(input)
    const owner = call.placement.account
    const snapshot = workerIntent(call, kind)
    requireImage("worker", snapshot.image)
    const { enteredAt, deadline, current } = admission
    const end = Math.min(deadline, enteredAt + workerLimits.deadlineMs)
    // The original invocation clock includes queueing and host collection.
    const expires = Date.now() + Math.floor(end - performance.now())
    function quota() {
      const active = db.placement
        .active()
        .filter((row) => row.kind === "worker")
      return active.length < workerLimits.processes &&
        active.filter((row) => row.owner === owner).length <
          workerLimits.perAccount &&
        controlResources.canStart(owner)
        ? null
        : ("quota" as const)
    }
    const { cancel, block, reserve } = queue(
      {
        kind: "worker",
        owner,
        generation: crypto.randomUUID(),
        workload: workerWorkload(call),
        region,
        diskMiB,
        pinnedNode: null,
        cpuMillis: workerLimits.cpus * 1000,
        memoryMiB: workerLimits.memoryMiB,
        volumes: [],
      },
      { enteredAt, deadline, current },
      quota,
      expires,
    )
    return {
      cancel,
      block,
      reserveWorker(
        approve: (node: string, intent: typeof snapshot) => Peer | null,
      ) {
        let destination = ""
        return reserve(
          (node) => {
            const peer = structuredClone(
              approve(node, structuredClone(snapshot)),
            )
            const pin =
              pins.find((p) => p.id === node) ?? pins.find((p) => p.id === null)
            if (
              !peer ||
              !pin ||
              peer.address !== pin.address ||
              peer.port !== pin.port ||
              peer.identity === peer.knownHosts ||
              resolve(peer.identity) !== peer.identity ||
              resolve(peer.knownHosts) !== peer.knownHosts ||
              pins.some((p) =>
                [p.identity, p.knownHosts].some(
                  (path) => path === peer.identity || path === peer.knownHosts,
                ),
              ) ||
              pin.images.worker !== snapshot.image
            )
              return false
            destination = workerDestination(peer)
            return true
          },
          (assignment) => {
            const now = Date.now()
            const expiresAt = Math.min(
              expires,
              now + Math.floor(end - performance.now()),
            )
            if (expiresAt <= now) throw unavailable()
            const grant = { assignment, expiresAt, ...snapshot, destination }
            checkWorkerGrant(grant)
            return grant
          },
        )
      },
    }
  }

  function enqueueSandbox(
    { owner, sessionTokenHash }: { owner: string; sessionTokenHash: string },
    plan: SandboxPlan,
    admission: Admission,
  ) {
    const login = { owner, sessionTokenHash }
    const { request, snapshot } = sandboxIntent(owner, plan)
    requireImage("sandbox", snapshot.image)
    const check = () => sandboxBlock(db, login, snapshot.expiresAt)
    if (check()) throw unavailable()
    const { enteredAt, deadline, current } = admission
    if (!Number.isFinite(deadline)) throw unavailable()
    const latest = performance.now() + (snapshot.expiresAt - Date.now() - 5000)
    const { cancel, block, reserve } = queue(
      request,
      {
        enteredAt,
        deadline: Math.min(deadline, latest),
        current,
      },
      check,
      snapshot.expiresAt - 5000,
    )
    return {
      cancel,
      block,
      reserveSandbox(
        approve: (node: string, intent: typeof snapshot) => boolean,
      ) {
        return reserve(
          (node) => approve(node, structuredClone(snapshot)),
          (assignment) => {
            const grant = { assignment, ...snapshot }
            sandboxProfile(grant)
            return grant
          },
        )
      },
    }
  }
  return { enqueueWorker, enqueueSandbox }
}
