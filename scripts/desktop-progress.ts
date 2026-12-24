import { isDeepStrictEqual } from "node:util"
import type {
  DesktopProgress,
  DesktopStage,
} from "../apps/control/src/nodes/desktop-progress"
import type { Db } from "../packages/db/src"
import { PlacementError } from "../packages/db/src/placement"
import type { DesktopWait } from "./scaling-demand"

// In-memory, bounded by the sampled queue. Never infer the beneficiary of
// an existing machine from the current queue, including after restart.
export function desktopProgress(db: Db) {
  let trigger: { node: string; job: DesktopWait } | undefined
  let observation:
    | {
        jobs: DesktopWait[]
        current: () => boolean
        expiry: number
        confirmed: boolean
      }
    | undefined

  function clear() {
    observation = undefined
    trigger = undefined
  }

  function observe(
    jobs: DesktopWait[],
    current: () => boolean,
    expiry: number,
  ) {
    if (trigger && !jobs.some((job) => isDeepStrictEqual(job, trigger?.job)))
      trigger = undefined
    const sample = {
      jobs,
      current,
      expiry,
      confirmed: false,
    }
    observation = sample
    return {
      created(node: string, generation: string) {
        if (observation !== sample) return
        const job = jobs.find(
          ({ request }) => request.generation === generation,
        )
        trigger = job ? { node, job } : undefined
      },
      confirm(action: string) {
        sample.confirmed =
          action === "create" ||
          action === "starting" ||
          action === "ready" ||
          action === "keep"
      },
    }
  }
  const read: DesktopProgress["read"] = (owner, generation) => {
    const sample = observation
    if (!sample) return null
    const job = sample.jobs.find(
      ({ request }) =>
        request.owner === owner && request.generation === generation,
    )
    if (!job) return null
    try {
      if (!sample.current() || sample !== observation) return null
      const row = db.scaling.latest()
      const bound =
        sample.confirmed &&
        trigger &&
        row?.node === trigger.node &&
        isDeepStrictEqual(job, trigger.job)
      const ready = bound && row?.phase === "ready" ? [row.node] : []
      let stage: DesktopStage = "queued"
      // Only consider the triggering node. A reservation, tombstone, quota
      // or conflicting volume supersedes an unassigned request.
      try {
        db.placement.assess(job.request, ready)
        stage = "prepared"
      } catch (error) {
        if (!(error instanceof PlacementError) || error.code !== "capacity")
          return null
        if (bound && row?.phase === "starting") stage = "provisioning"
      }
      if (!sample.current() || sample !== observation) return null
      const validForMs = Math.floor(sample.expiry - performance.now())
      return validForMs > 0 ? { stage, validForMs } : null
    } catch {
      return null
    }
  }
  return { source: { db, read }, observe, clear }
}
