import { workerLimits } from "../apps/control/src/workers/resources"
import {
  PlacementError,
  type PlacementRequest,
} from "../packages/db/src/placement"
import {
  completeGroup,
  type Demand,
  type ManualMemory,
  maxRequests,
  type ScaleSample,
} from "./scale-fleet"

type Pending =
  | {
      reason: "policy" | "quota" | "storage" | "database" | "provider" | "other"
      deadline?: number
    }
  | {
      reason: "capacity"
      request: PlacementRequest
      enteredAt: number
      capacitySince: number
      deadline: number
    }

// Trusted, complete inventory from one scheduler. Times share performance.now()'s
// origin. The epoch changes on any activity, including between observations.
export type QueueSnapshot = {
  // Oldest host reading. Queue and activity state are live at sample time.
  observedAt: number
  manual: ManualMemory[]
  pending: Pending[]
  idle: { node: string | null; epoch: number } | null
  current: () => boolean
}
export type DesktopWait = {
  request: PlacementRequest
  enteredAt: number
  deadline: number
}
type Waits = { sandboxWaitMs: number; workerWaitMs: number }
export const freshnessMs = 15_000
function check(ok: boolean): asserts ok {
  if (!ok) throw new PlacementError("stale")
}

function counter() {
  return { count: 0, oldestMs: 0 }
}

function candidates(pending: Pending[], at: number, waits: Waits) {
  const waiting = { desktop: counter(), sandbox: counter(), worker: counter() }
  const requests: PlacementRequest[] = []
  const desktops: DesktopWait[] = []
  const generations = new Set<string>()
  let deadlineLimit = Infinity
  let displayLimit = Infinity
  for (const item of pending) {
    if (item.reason !== "capacity") {
      // A short blocked job bounds only its displayed count. It never
      // shortens the lifetime of another job's purchase approval.
      if (item.deadline !== undefined) {
        check(Number.isFinite(item.deadline) && item.deadline >= 0)
        displayLimit = Math.min(displayLimit, item.deadline)
      }
      continue
    }
    const { request, enteredAt, capacitySince, deadline } = item
    const kind = request.kind
    check(kind === "desktop" || kind === "worker" || kind === "sandbox")
    check(!generations.has(request.generation))
    generations.add(request.generation)
    check(
      Number.isFinite(enteredAt) &&
        enteredAt >= 0 &&
        Number.isFinite(capacitySince) &&
        enteredAt <= capacitySince &&
        capacitySince <= at &&
        Number.isFinite(deadline) &&
        deadline > enteredAt,
    )
    const end =
      kind === "worker"
        ? Math.min(deadline, enteredAt + workerLimits.deadlineMs)
        : deadline
    if (at >= end) continue
    // Even a job below its purchase threshold contributes to the display.
    // Its expiry must not block unrelated, eligible work.
    displayLimit = Math.min(displayLimit, end)
    const age = Math.floor(at - capacitySince)
    const stats = waiting[kind]
    stats.count++
    stats.oldestMs = Math.max(stats.oldestMs, age)
    if (
      (kind === "worker" && age < waits.workerWaitMs) ||
      (kind === "sandbox" && age < waits.sandboxWaitMs)
    )
      continue
    const candidate = structuredClone(request)
    requests.push(candidate)
    if (
      candidate.kind === "desktop" &&
      candidate.pinnedNode === null &&
      completeGroup(candidate)
    )
      desktops.push({ request: candidate, enteredAt, deadline })
    deadlineLimit = Math.min(deadlineLimit, end)
  }
  return { waiting, requests, desktops, deadlineLimit, displayLimit }
}

export function demandSampler(
  { sandboxWaitMs, workerWaitMs }: Waits,
  clock = () => performance.now(),
) {
  check(Number.isSafeInteger(sandboxWaitMs) && sandboxWaitMs > 0)
  check(
    Number.isSafeInteger(workerWaitMs) &&
      workerWaitMs > 0 &&
      workerWaitMs < workerLimits.deadlineMs,
  )
  let active: symbol | undefined
  let idleRun:
    | {
        node: string | null
        epoch: number
        hosts: string[]
        start: number
        validUntil: number
      }
    | undefined
  let lastTime = 0
  let lastObservation = 0

  return function sample(snapshot: QueueSnapshot) {
    // Even an unusable replacement invalidates an in-flight observation.
    active = undefined
    const prior = idleRun
    idleRun = undefined
    const { observedAt, manual, pending, idle, current } = snapshot
    const at = clock()
    const validUntil = observedAt + freshnessMs
    check(
      Number.isFinite(observedAt) &&
        observedAt >= lastObservation &&
        at >= lastTime &&
        at >= observedAt &&
        at < validUntil,
    )
    check(Array.isArray(pending) && pending.length <= maxRequests)
    check(Array.isArray(manual) && manual.length >= 2 && manual.length <= 32)
    const healthyManual = manual.map(({ id, availableMiB }) => {
      check(
        typeof id === "string" &&
          id.length > 0 &&
          Number.isSafeInteger(availableMiB) &&
          availableMiB >= 0,
      )
      return id
    })
    check(new Set(healthyManual).size === healthyManual.length)
    const { requests, desktops, waiting, deadlineLimit, displayLimit } =
      candidates(pending, at, {
        sandboxWaitMs,
        workerWaitMs,
      })
    let demand: Demand = { kind: "blocked" }
    if (requests.length) {
      demand = { kind: "queue", requests, manual: structuredClone(manual) }
    } else if (!pending.length && idle !== null) {
      const { node, epoch } = idle
      check(
        (node === null || (typeof node === "string" && node.length > 0)) &&
          Number.isSafeInteger(epoch) &&
          epoch >= 0,
      )
      const continuous =
        prior &&
        prior.node === node &&
        prior.epoch === epoch &&
        prior.hosts.length === healthyManual.length &&
        prior.hosts.every((id) => healthyManual.includes(id)) &&
        at < prior.validUntil
      const start = continuous ? prior.start : at
      idleRun = {
        node,
        epoch,
        hosts: [...healthyManual],
        start,
        validUntil,
      }
      demand = { kind: "idle", node, idleMs: Math.floor(at - start) }
    }
    const expiry = Math.min(deadlineLimit, validUntil)
    const token = Symbol()
    active = token
    function valid() {
      if (active !== token) return false
      let ok = false
      try {
        if (current() !== true) return false
        const now = clock()
        ok = now >= lastTime && now >= at && now < expiry && active === token
        if (ok) lastTime = now
        return ok
      } finally {
        if (!ok && active === token) {
          active = undefined
          idleRun = undefined
        }
      }
    }
    check(valid())
    lastObservation = observedAt
    const input: ScaleSample = { demand, healthyManual, current: valid }
    return {
      input,
      waiting,
      expiry,
      desktops,
      displayUntil: Math.min(displayLimit, validUntil),
    }
  }
}
