import { isDeepStrictEqual } from "node:util"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import { teamMode } from "../apps/control/src/team"
import { workerLimits } from "../apps/control/src/workers/resources"
import {
  PlacementError,
  type PlacementRequest,
} from "../packages/db/src/placement"
import type { NovaProof } from "./ovh-nova"
import type { projectUsage } from "./ovh-usage"
import { completeGroup, type ManualMemory, maxRequests } from "./scale-fleet"
import { freshnessMs, type QueueSnapshot } from "./scaling-demand"
import { scalingPilot } from "./scaling-pilot"
import { previewScalingPlan } from "./scaling-plan"
import { type ServicePin, scalingServices } from "./scaling-services"
import type { SpendEvidence } from "./scaling-spend"

type Block = Exclude<QueueSnapshot["pending"][number]["reason"], "capacity">
export type Admission = {
  enteredAt: number
  deadline: number
  // Trusted synchronous authorization lease. No database, network or file I/O.
  current: () => boolean
}
type Job = Admission & {
  request: PlacementRequest
  check: () => "quota" | "policy" | null
  expiresAt: number
  block: Block | null
  since?: number
  until?: number
}
export type Hosts = Omit<QueueSnapshot, "pending"> & {
  // File identity checks only outside SQLite transactions.
  telemetryCurrent?: () => boolean
  verifyRemoval?: () => Promise<void>
  // Independent host measurement for the exact machine in verified proof.
  managed?: ManualMemory & { machine: string }
}
function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new PlacementError("stale")
}

// The only queue and controller in an isolated process. No dispatch, timer,
// session approval or automatic recovery of pending requests after restart.
export function scheduledScalingPilot(
  ...args: Parameters<typeof scalingPilot>
) {
  return scalingQueue(...args).controller
}

// Only the monitored adapter binds service grants to the approved inventory.
export function serviceScheduler(
  args: Parameters<typeof scalingPilot>,
  pins: ServicePin[],
) {
  const { controller, queue, region } = scalingQueue(...args)
  return { ...controller, ...scalingServices(args[0], region, queue, pins) }
}

export type ServiceQueue = ReturnType<typeof scalingQueue>["queue"]

function scalingQueue(...args: Parameters<typeof scalingPilot>) {
  const [db, text] = args
  const plan = previewScalingPlan(text)
  const pilot = scalingPilot(...args)
  const jobs = new Map<string, Job>()
  let paused = true
  let busy = false
  let collecting: AbortController | undefined
  let version = 0
  let idleEpoch = 0
  let idleSource: number | undefined
  let priorMark: ReturnType<typeof db.scaling.idleMark> = null
  let offer:
    | {
        manual: ManualMemory[]
        managed?: ManualMemory
        current: () => boolean
        telemetryCurrent?: () => boolean
      }
    | undefined

  function invalidate() {
    version++
    idleEpoch++
    offer = undefined
  }
  function pause() {
    paused = true
    collecting?.abort()
    invalidate()
    jobs.clear()
    pilot.admin.pause()
  }
  function resume() {
    requireCurrent(!busy)
    pilot.resume()
    paused = false
  }
  function live(job: Job) {
    try {
      return (
        job.current() === true &&
        Date.now() < job.expiresAt &&
        performance.now() < job.deadline &&
        jobs.get(job.request.generation) === job
      )
    } catch {
      return false
    }
  }
  function remove(job: Job) {
    const id = job.request.generation
    if (jobs.get(id) === job) {
      jobs.delete(id)
      invalidate()
    }
  }
  function prune() {
    for (const job of jobs.values()) if (!live(job)) remove(job)
  }

  function denial({ request, check }: Job): Block | null {
    const user = db.userById(request.owner)
    if (!user || user.disabled || user.mustChangePassword) return "policy"
    if (request.kind !== "desktop") return check()
    const desktop = db.desktop(request.owner)
    return !!desktop &&
      teamMode(db) === "personal" &&
      request.volumes.length === 3 &&
      isDeepStrictEqual(
        request,
        desktopPlacement(
          desktop,
          {
            home: request.volumes[0],
            usrLocal: request.volumes[1],
            personalMemory: request.volumes[2],
            pinnedNode: null,
            diskMiB: request.diskMiB,
            region: plan.region,
          },
          request.generation,
        ),
      )
      ? null
      : "policy"
  }

  // Avoid relying on a prior capacity failure. Recheck the complete group,
  // quota, volume ownership, move holds and live memory on every pass.
  function ready(request: PlacementRequest, hosts: ManualMemory[]) {
    return hosts
      .filter((h) => h.availableMiB >= request.memoryMiB)
      .map((h) => h.id)
  }
  function assess(request: PlacementRequest, hosts: ManualMemory[]) {
    try {
      return { node: db.placement.assess(request, ready(request, hosts)) }
    } catch (error) {
      if (
        !(error instanceof PlacementError) ||
        error.code === "invalid" ||
        error.code === "stale"
      )
        throw error
      return { reason: error.code }
    }
  }
  function pending(manual: ManualMemory[], until: number) {
    const result: QueueSnapshot["pending"] = []
    for (const job of jobs.values()) {
      const { request, enteredAt, deadline, block } = job
      const now = performance.now()
      const blocked = block ?? denial(job)
      if (blocked) {
        job.since = undefined
        result.push({ reason: blocked, deadline })
        continue
      }
      const { reason } = assess(request, manual)
      if (reason === "capacity") {
        if (job.since === undefined || !job.until || now >= job.until)
          job.since = now
        job.until = until
        result.push({
          reason,
          request,
          enteredAt,
          deadline,
          capacitySince: job.since,
        })
      } else {
        // Runnable work still prevents idle but must never buy a machine.
        job.since = undefined
        if (reason)
          result.push({
            reason: reason === "quota" ? "quota" : "other",
            deadline,
          })
      }
    }
    return result
  }

  function queue(
    input: PlacementRequest,
    admission: Admission,
    check: Job["check"] = () => null,
    expiresAt = Infinity,
  ) {
    prune()
    if (jobs.size >= maxRequests) {
      pause()
      throw new PlacementError("capacity")
    }
    const request = structuredClone(input)
    const {
      enteredAt,
      deadline: requestedDeadline,
      current: authorized,
    } = admission
    let revoked = false
    function current() {
      if (revoked) return false
      try {
        if (authorized() === true) return true
      } catch {
        // Lost authorization is terminal for this ticket.
      }
      revoked = true
      return false
    }
    const deadline =
      request.kind === "worker"
        ? Math.min(requestedDeadline, enteredAt + workerLimits.deadlineMs)
        : requestedDeadline
    requireCurrent(!paused && current())
    const now = performance.now()
    requireCurrent(
      !paused &&
        Number.isFinite(enteredAt) &&
        enteredAt >= 0 &&
        enteredAt <= now &&
        Number.isFinite(requestedDeadline) &&
        deadline > now &&
        Date.now() < expiresAt &&
        request.region === plan.region &&
        request.pinnedNode === null &&
        completeGroup(request) &&
        !jobs.has(request.generation),
    )
    for (const job of jobs.values()) {
      if (
        job.request.kind === request.kind &&
        job.request.workload === request.workload
      )
        throw new PlacementError("conflict")
    }
    // Validate IDs and resource limits before retaining a job. Transient
    // quota, ownership and capacity refusals can change while it waits.
    assess(request, [])
    const job: Job = {
      request,
      check,
      expiresAt,
      current,
      enteredAt,
      deadline,
      block: null,
    }
    jobs.set(request.generation, job)
    invalidate()
    return {
      cancel: () => remove(job),
      block(reason: Block | null) {
        requireCurrent(
          live(job) &&
            (reason === null ||
              [
                "policy",
                "quota",
                "storage",
                "database",
                "provider",
                "other",
              ].includes(reason)),
        )
        if (reason === job.block) return
        job.block = reason
        job.since = undefined
        invalidate()
      },
      reserve<T>(
        approve: (node: string, request: PlacementRequest) => boolean,
        finish: (
          assignment: ReturnType<typeof db.placement.reserve>["placement"],
        ) => T,
      ) {
        const sample = offer
        requireCurrent(sample && !busy && live(job) && !job.block)
        requireCurrent(
          !db.scaling.inTransaction &&
            (!sample.telemetryCurrent || sample.telemetryCurrent() === true),
        )
        const result = db.scaling.atomic(() => {
          requireCurrent(sample.current())
          requireCurrent(!denial(job))
          // Placement sorts by node ID. Try manual capacity separately so
          // a managed node cannot win merely by sorting first.
          const local = assess(request, sample.manual)
          const node =
            local.reason === "capacity" && sample.managed
              ? db.placement.assess(request, ready(request, [sample.managed]))
              : local.node
          if (!node) throw new PlacementError(local.reason ?? "stale")
          requireCurrent(
            approve(node, structuredClone(request)) === true &&
              sample.current() &&
              live(job),
          )
          requireCurrent(!denial(job))
          const pinned =
            request.kind === "worker"
              ? { ...request, pinnedNode: node }
              : request
          const { created, placement } = db.placement.reserve(pinned, [node])
          requireCurrent(created)
          const result = finish(placement)
          requireCurrent(sample.current() && live(job))
          return result
        })
        remove(job)
        return result
      },
    }
  }

  function enqueue(input: PlacementRequest, admission: Admission) {
    const { cancel, block, reserve } = queue(input, admission)
    return {
      cancel,
      block,
      reserveDesktop(
        approve: (node: string, request: PlacementRequest) => boolean,
      ) {
        return reserve(
          (node, request) => {
            requireCurrent(
              request.kind === "desktop" && request.volumes.length === 3,
            )
            return approve(node, request)
          },
          (assignment) => assignment,
        )
      },
    }
  }

  async function tick(
    source: Hosts | ((signal: AbortSignal) => Promise<Hosts>),
    token: string,
    spend?: SpendEvidence,
    proof?: NovaProof,
    usage?: ReturnType<typeof projectUsage>,
  ) {
    requireCurrent(!paused && !busy)
    busy = true
    version++
    offer = undefined
    try {
      let hosts: Hosts
      let spending: ReturnType<typeof pilot.snapshotSpend>
      if (typeof source === "function") {
        requireCurrent(!db.scaling.inTransaction)
        spending = pilot.snapshotSpend(spend)
        spend = spending?.evidence
        proof = structuredClone(proof)
        collecting = new AbortController()
        try {
          if (usage && spending && spend) {
            const bill = await usage(collecting.signal, spend)
            requireCurrent(!paused && !collecting.signal.aborted)
            if (!bill) spend = undefined
            else {
              // Apply only upward corrections to the independently priced
              // snapshot. Neither read may renew the other's deadline.
              const control = spend.fixed.control
              // Other fixed lines may share the same zero-valued object.
              spend.fixed.control = {
                ...control,
                accruedMicros: Math.max(control.accruedMicros, bill.control),
              }
              spend.computeMicros = Math.max(spend.computeMicros, bill.pool)
              const original = spending
              spending = {
                evidence: spend,
                until: Math.min(original.until, bill.until),
                fresh: () => original.fresh() && bill.fresh(),
              }
            }
          }
          hosts = await source(collecting.signal)
          requireCurrent(!paused && !collecting.signal.aborted)
        } catch (error) {
          pause()
          throw error
        }
      } else {
        requireCurrent(!usage)
        hosts = source
      }
      prune()
      const { observedAt, current, telemetryCurrent } = hosts
      const until = observedAt + freshnessMs
      const manual = structuredClone(hosts.manual)
      const managed = structuredClone(hosts.managed)
      if (managed)
        requireCurrent(
          proof?.state === "verified" &&
            proof.machine === managed.machine &&
            proof.node === managed.id &&
            Number.isSafeInteger(managed.availableMiB) &&
            managed.availableMiB >= 0,
        )
      const stamp = version
      let idle = jobs.size === 0 ? hosts.idle : null
      const { queue, mark } = db.scaling.atomic(() => {
        const row = pilot.status()
        const mark =
          idle &&
          row?.phase === "ready" &&
          idle.node === row.node &&
          proof?.state === "verified" &&
          proof.node === row.node &&
          proof.machine === row.machine &&
          proof.policy === row.policy
            ? db.scaling.idleMark(row.node)
            : null
        if (row && row.phase !== "removed" && !mark) idle = null
        return { queue: pending(manual, until), mark }
      })
      if (!isDeepStrictEqual(mark, priorMark)) idleEpoch++
      priorMark = mark
      if (idle) {
        requireCurrent(Number.isSafeInteger(idle.epoch) && idle.epoch >= 0)
        if (idle.epoch !== idleSource) idleEpoch++
        idleSource = idle.epoch
      }
      // A service timeout only fences its own purchase. Unrelated short
      // calls can expire during the desktop's final inventory request.
      let purchasing: Job | undefined
      let revoked = false
      function valid() {
        try {
          if (
            !revoked &&
            current() === true &&
            (!purchasing || live(purchasing)) &&
            [...jobs.values()].every((job) => job.current() === true) &&
            stamp === version &&
            !paused &&
            performance.now() < until
          )
            return true
        } catch {
          // Invalid evidence stays invalid even if its source recovers.
        }
        revoked = true
        return false
      }
      let verified: string | undefined
      const action = await pilot.tick(
        {
          manual,
          observedAt,
          current: valid,
          pending: queue,
          idle: idle ? { node: idle.node, epoch: idleEpoch } : null,
        },
        token,
        spend,
        proof,
        {
          telemetryCurrent,
          verifyRemoval: hosts.verifyRemoval,
          spending,
          canDrain(node) {
            return !!mark && isDeepStrictEqual(mark, db.scaling.idleMark(node))
          },
          onVerified(node) {
            verified = node
          },
          eligible(generation) {
            const job = jobs.get(generation)
            if (!job || !live(job) || denial(job)) return false
            purchasing = job
            return true
          },
        },
      )
      // A missing or ambiguous provider observation breaks continuity.
      if (mark && verified !== mark.node) idleEpoch++
      if (telemetryCurrent && telemetryCurrent() !== true)
        throw new PlacementError("stale")
      if (valid() && action !== "unknown" && action !== "unreconciled") {
        const row = pilot.status()
        const available =
          managed &&
          row?.phase === "ready" &&
          verified === managed.id &&
          row.node === managed.id &&
          row.machine === managed.machine
        offer = {
          telemetryCurrent,
          manual,
          managed: available ? managed : undefined,
          current: () => valid() && isDeepStrictEqual(row, pilot.status()),
        }
      }
      return action
    } catch (error) {
      idleEpoch++
      for (const job of jobs.values()) job.since = undefined
      throw error
    } finally {
      collecting = undefined
      busy = false
    }
  }
  const controller = {
    admin: {
      ...pilot.admin,
      pause,
      view: () => ({ ...pilot.admin.view(), busy }),
    },
    progress: {
      db,
      read(owner: string, generation: string) {
        const result = pilot.progress.read(owner, generation)
        if (result?.stage !== "prepared") return result
        const job = jobs.get(generation)
        const row = pilot.status()
        return job &&
          row &&
          offer &&
          offer.managed?.id === row.node &&
          offer.managed.availableMiB >= job.request.memoryMiB &&
          offer.current()
          ? result
          : { ...result, stage: "queued" as const }
      },
    },
    resume,
    tick,
    enqueue,
    status: pilot.status,
    spendScope: pilot.spendScope,
  }
  return { controller, queue, region: plan.region }
}
