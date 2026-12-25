import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  PlacementError,
  type PlacementRequest,
} from "../packages/db/src/placement"
import { type Lifecycle, scalingJournal } from "../packages/db/src/scaling"
import { previewScalingPlan } from "./scaling-plan"

type Target = { node: string; policy: string; region: string; flavor: string }
type Machine = Target & { machine: string }
type Observation =
  | { state: "unknown" | "empty" }
  | (Target & { state: "never-created" })
  | (Machine & {
      state: "verified" | "busy" | "detached" | "deleted"
      dedicated: true
    })

export const maxRequests = 64
export type ManualMemory = { id: string; availableMiB: number }

export type Demand =
  | { kind: "idle"; idleMs: number; node?: string | null }
  | { kind: "blocked" }
  | { kind: "queued"; request: PlacementRequest }
  | { kind: "queue"; requests: PlacementRequest[]; manual: ManualMemory[] }

export type FleetAdapter = {
  // Trusted observations only. Unknown inventory, unverified ownership or
  // multiple matching machines must never become an empty pool.
  observe: (target: Target | null) => Promise<Observation>
  // Last synchronous provider check before acquiring the SQLite lock.
  // File identity checks belong here, outside the in-memory sample fence.
  beforeCommit?: () => boolean
  // A spend freeze only stops new purchases. Keep the pre-intent journal
  // snapshot through dispatch so a completed cycle invalidates prior quotes.
  canCreate: (previous: Lifecycle | null) => boolean
  create: (target: Target, recheck: () => void) => Promise<void>
  remove: (machine: Machine) => Promise<void>
}

export type ScaleSample = {
  // In-process attribution only, after confirmed dispatch. Never pass a
  // workload identity to the provider or infer the trigger from queue order.
  onCapacity?: (node: string, generation: string) => void
  // A retained node may be busy or unverified even when the decision is
  // "keep". Only publish a matching verified observation after commit.
  onVerified?: (node: string) => void
  // Read-only account and group checks on the controller database.
  eligible?: (generation: string) => boolean
  // Compare the idle observation with placement history inside the drain transaction.
  canDrain?: (node: string) => boolean
  demand: Demand
  healthyManual: string[]
  // Synchronous revocation fence for the sampled demand, approved plan,
  // provider inventory and emergency stop. For purchases also fence quota
  // and spend authority. No I/O under the DB lock.
  current: () => boolean
}

const stale = () => new PlacementError("stale")
export function completeGroup(request: PlacementRequest) {
  switch (request.kind) {
    case "desktop":
      return (
        request.owner === request.workload &&
        ((request.volumes.length === 2 &&
          request.cpuMillis >= 1000 &&
          request.memoryMiB >= 1024) ||
          (request.volumes.length === 3 &&
            request.cpuMillis >= 2000 &&
            request.memoryMiB >= 2560))
      )
    case "sandbox":
      return (
        request.volumes.length === 1 &&
        request.volumes[0] === `scratch-${request.generation}` &&
        request.workload === request.generation &&
        request.cpuMillis === 1000 &&
        request.memoryMiB === 1024 &&
        request.diskMiB >= 1
      )
    case "worker":
      return (
        !request.volumes.length &&
        request.cpuMillis === 2000 &&
        request.memoryMiB === 512
      )
    default:
      return false
  }
}

export type FleetConnection =
  | Database
  | { scaling: ReturnType<typeof scalingJournal> }
export function fleetJournal(source: FleetConnection) {
  return "scaling" in source ? source.scaling : scalingJournal(source)
}

export function fleetPolicy(
  deployment: string,
  plan: ReturnType<typeof previewScalingPlan>,
) {
  return createHash("sha256")
    .update(JSON.stringify([deployment, plan]))
    .digest("hex")
}

// Isolated controller only. Nothing here grants access to a workload, runs
// a queued request or authorizes reuse of a machine after a restore.
export function scaleFleet(
  source: FleetConnection,
  text: string,
  deployment: string,
  provider: FleetAdapter,
) {
  const plan = previewScalingPlan(text)
  if (
    !plan.pool ||
    plan.pool.max !== 1 ||
    plan.manual.length < 2 ||
    plan.manual.length > 32 ||
    typeof deployment !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(deployment)
  )
    throw stale()
  const pool = plan.pool
  const policy = fleetPolicy(deployment, plan)
  const journal = fleetJournal(source)
  const capacity = { region: plan.region, ...pool.capacity }
  const target = (row: Lifecycle): Target => ({
    node: row.node,
    policy,
    region: plan.region,
    flavor: pool.flavor,
  })
  const ids = plan.manual.map((m) => m.id).sort()
  function baseline(healthy: string[]) {
    const rows = journal.manual()
    return (
      rows.length === ids.length &&
      isDeepStrictEqual([...healthy].sort(), ids) &&
      plan.manual.every(({ monthly: _, ...node }) =>
        isDeepStrictEqual(
          rows.find((row) => row.id === node.id),
          { ...node, draining: false },
        ),
      )
    )
  }
  function pressure(demand: Demand) {
    if (demand.kind === "blocked") return "blocked"
    if (demand.kind === "idle") {
      if (!Number.isSafeInteger(demand.idleMs) || demand.idleMs < 0)
        throw stale()
      if (demand.node != null) throw stale()
      return pool.warm ? "warm" : "idle"
    }
    if (demand.kind === "queued") return assess(demand.request, ids)
    if (
      demand.kind !== "queue" ||
      !Array.isArray(demand.requests) ||
      !demand.requests.length ||
      demand.requests.length > maxRequests ||
      !Array.isArray(demand.manual) ||
      demand.manual.length !== ids.length ||
      !isDeepStrictEqual(demand.manual.map((m) => m.id).sort(), ids) ||
      demand.manual.some(
        (m) => !Number.isSafeInteger(m.availableMiB) || m.availableMiB < 0,
      )
    )
      throw stale()

    // Live memory can rule a node out, never increase its reservation limits.
    // A quota denial or a request that already fits must not hide other work.
    for (const request of demand.requests) {
      const ready = demand.manual
        .filter((m) => m.availableMiB >= request.memoryMiB)
        .map((m) => m.id)
      if (assess(request, ready) === "capacity")
        return { generation: request.generation }
    }
    return "blocked"
  }

  function assess(r: PlacementRequest, ready: string[]) {
    if (
      r.pinnedNode !== null ||
      r.region !== plan.region ||
      !capacity.kinds.includes(r.kind) ||
      r.cpuMillis > capacity.cpuMillis ||
      r.memoryMiB > capacity.memoryMiB ||
      r.diskMiB > capacity.diskMiB ||
      r.volumes.length > capacity.volumeSlots ||
      !completeGroup(r)
    )
      return "ineligible"
    try {
      journal.assess(r, ready)
      return "fits"
    } catch (error) {
      if (!(error instanceof PlacementError)) throw error
      if (error.code === "stale") throw error
      return error.code
    }
  }

  function decide(
    previous: Lifecycle | null,
    observation: Observation,
    sample: ScaleSample,
  ) {
    if (
      !isDeepStrictEqual(previous, journal.latest()) ||
      !baseline(sample.healthyManual)
    )
      throw stale()
    if (observation.state === "unknown") return "unknown"
    if (!previous || previous.phase === "removed") {
      if (observation.state !== "empty") return "unreconciled"
      if (plan.budgetReachedAt || provider.canCreate(previous) !== true)
        return "budget"
      const reason = pressure(sample.demand)
      if (
        typeof reason === "string" &&
        reason !== "capacity" &&
        reason !== "warm"
      )
        return reason
      const row = journal.next(previous, { phase: "starting", policy })
      return {
        action: "create" as const,
        target: target(row),
        generation: typeof reason === "object" ? reason.generation : null,
      }
    }
    if (!("node" in observation)) return "unreconciled"
    const expected = target(previous)
    if (
      previous.policy !== policy ||
      observation.node !== expected.node ||
      observation.policy !== policy ||
      observation.region !== expected.region ||
      observation.flavor !== expected.flavor ||
      ids.includes(previous.node)
    )
      throw stale()
    if (observation.state === "never-created") {
      if (previous.phase !== "starting") throw stale()
      return journal.next(previous, { phase: "removed" }).phase
    }
    const machine = observation.machine
    if (
      observation.dedicated !== true ||
      typeof machine !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(machine)
    )
      throw stale()
    if (previous.phase === "starting") {
      if (previous.machine !== null && previous.machine !== machine)
        throw stale()
      if (observation.state === "busy") {
        if (previous.machine === null)
          journal.next(previous, { phase: "binding", machine })
        return "starting"
      }
      if (observation.state !== "verified") throw stale()
      return journal.next(previous, { phase: "ready", machine, capacity }).phase
    }
    if (machine !== previous.machine) throw stale()
    if (previous.phase === "deleting") {
      if (observation.state !== "deleted") return "deleting"
      return journal.next(previous, { phase: "removed" }).phase
    }
    if (previous.phase === "ready") {
      const demand = sample.demand
      if (
        observation.state !== "verified" ||
        pool.warm ||
        demand.kind !== "idle" ||
        (demand.node !== undefined && demand.node !== previous.node) ||
        !Number.isSafeInteger(demand.idleMs) ||
        demand.idleMs < 300000 ||
        journal.held(previous.node) ||
        (sample.canDrain && sample.canDrain(previous.node) !== true)
      )
        return "keep"
      return journal.next(previous, { phase: "draining" }).phase
    }
    if (previous.phase !== "draining") throw stale()
    if (observation.state !== "detached" || journal.held(previous.node))
      return "draining"
    journal.next(previous, { phase: "deleting" })
    return { action: "delete" as const, target: { ...expected, machine } }
  }

  async function reconcile(input: ScaleSample) {
    if (journal.inTransaction) throw stale()
    const { current, onCapacity, onVerified, eligible, canDrain } = input
    const sample = {
      current,
      canDrain,
      ...structuredClone({
        healthyManual: input.healthyManual,
        demand: input.demand,
      }),
    }
    if (current() !== true || journal.inTransaction) throw stale()
    const previous = journal.latest()
    if (previous && previous.phase !== "removed" && previous.policy !== policy)
      throw stale()
    const observation = structuredClone(
      await provider.observe(
        previous && previous.phase !== "removed" ? target(previous) : null,
      ),
    )
    if (
      journal.inTransaction ||
      (provider.beforeCommit && provider.beforeCommit() !== true)
    )
      throw stale()
    const decision = journal.atomic(() => {
      if (current() !== true) throw stale()
      const result = decide(previous, observation, sample)
      if (
        typeof result !== "string" &&
        result.action === "create" &&
        result.generation !== null &&
        eligible &&
        eligible(result.generation) !== true
      )
        throw stale()
      if (current() !== true) throw stale()
      if (
        typeof result !== "string" &&
        result.action === "create" &&
        provider.canCreate(previous) !== true
      )
        throw stale()
      return result
    })
    if (typeof decision === "string") {
      if (
        (decision === "ready" || decision === "keep") &&
        observation.state === "verified"
      )
        onVerified?.(observation.node)
      return decision
    }
    // Only the transaction that inserted the intent may dispatch it. An
    // uncertain response leaves the slot occupied for inventory reconciliation.
    if (current() !== true || journal.inTransaction) throw stale()
    if (decision.action === "create") {
      if (provider.canCreate(previous) !== true) throw stale()
      await provider.create(decision.target, () => {
        // Nova does one more inventory read after the intent commits. A
        // cancellation, quota change or freed slot fences the final POST.
        journal.atomic(() => {
          if (!baseline(sample.healthyManual) || current() !== true)
            throw stale()
          const reason = pressure(sample.demand)
          if (decision.generation !== null) {
            if (
              typeof reason !== "object" ||
              reason.generation !== decision.generation ||
              (eligible && eligible(decision.generation) !== true)
            )
              throw stale()
          } else if (reason !== "capacity" && reason !== "warm") throw stale()
        })
      })
      if (decision.generation !== null)
        onCapacity?.(decision.target.node, decision.generation)
    } else await provider.remove(decision.target)
    return decision.action
  }
  return { reconcile, status: journal.latest }
}
