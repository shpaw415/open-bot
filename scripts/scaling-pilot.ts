import type { ScalingAdmin } from "../apps/control/src/nodes/scaling-admin"
import type {
  ScalingReading,
  ScalingView,
} from "../apps/control/src/nodes/scaling-view"
import type { Db } from "../packages/db/src"
import { desktopProgress } from "./desktop-progress"
import { type NovaProof, ovhFleet } from "./ovh-nova"
import type { ScaleSample } from "./scale-fleet"
import { demandSampler, type QueueSnapshot } from "./scaling-demand"
import type { SpendEvidence } from "./scaling-spend"

type FleetArgs = Parameters<typeof ovhFleet>
type Result = ScalingView["result"]

function outcome(action: string, changed: boolean): Result {
  switch (action) {
    case "unknown":
    case "unreconciled":
      return "inventory"
    case "budget":
      return "budget"
    case "blocked":
      return "waiting"
    case "keep":
    case "starting":
    case "deleting":
      return "kept"
    case "idle":
      return "idle"
    case "create":
    case "delete":
    case "ready":
    case "removed":
      return "changed"
    case "draining":
      return changed ? "changed" : "kept"
    default:
      return "failed"
  }
}

// One instance per isolated controller. Keep the provider, approvals and
// operator-only resume method outside the interface given to the HTTP server.
export function scalingPilot(
  db: Db,
  text: string,
  config: FleetArgs[2],
  bootstrap: FleetArgs[3],
  waits: Parameters<typeof demandSampler>[0],
  send?: FleetArgs[4],
  exchange?: FleetArgs[5],
) {
  const fleet = ovhFleet(db, text, config, bootstrap, send, exchange)
  const progress = desktopProgress(db)
  const thresholds = { ...waits }
  let sampler = demandSampler(thresholds)
  let paused = true
  let busy = false
  let result: Result = "none"
  let last:
    | {
        data: ScalingReading
        until: number
        costExpiry: number
        scope: string
        current: () => boolean
      }
    | undefined

  function pause() {
    paused = true
    progress.clear()
    last = undefined
    sampler = demandSampler(thresholds)
  }
  function resume() {
    if (busy || !paused) throw Error("Scaling controller unavailable")
    paused = false
    result = "none"
  }
  function view(): ScalingView {
    const phase = fleet.status()?.phase ?? "empty"
    const status = { paused, busy, phase, result } as const
    const reading = last
    if (reading) {
      try {
        if (
          reading.current() === true &&
          last === reading &&
          reading.scope === fleet.spendScope()
        ) {
          const validForMs = Math.floor(
            Math.min(
              reading.until - performance.now(),
              reading.costExpiry - Date.now(),
            ),
          )
          if (validForMs > 0)
            return {
              ...status,
              reading: { ...structuredClone(reading.data), validForMs },
            }
        }
      } catch {
        // A revoked or unavailable observation cannot become fresh again.
      }
      if (last === reading) last = undefined
    }
    return { ...status, reading: null }
  }

  async function tick(
    snapshot: QueueSnapshot,
    token: string,
    spend?: SpendEvidence,
    proof?: NovaProof,
    checks?: Pick<ScaleSample, "onVerified" | "eligible" | "canDrain"> & {
      telemetryCurrent?: () => boolean
      verifyRemoval?: () => Promise<void>
      spending?: ReturnType<typeof fleet.snapshotSpend>
    },
  ) {
    if (paused || busy) throw Error("Scaling controller unavailable")
    busy = true
    last = undefined
    try {
      const current = snapshot.current
      const { input, waiting, displayUntil, expiry, desktops } = sampler({
        ...snapshot,
        current: () => current() === true && !paused,
      })
      const blocked = {
        quota: 0,
        policy: 0,
        storage: 0,
        database: 0,
        provider: 0,
        other: 0,
      }
      for (const item of snapshot.pending) {
        if (item.reason === "capacity") continue
        const reason = Object.hasOwn(blocked, item.reason)
          ? item.reason
          : "other"
        blocked[reason]++
      }
      const scope = fleet.spendScope()
      const spending = checks?.spending
      if (spending && !spending.fresh()) spend = undefined
      const report = fleet.spendReport(spend)
      const hosts = snapshot.manual.length
      const minAvailableMiB = Math.min(
        ...snapshot.manual.map((m) => m.availableMiB),
      )
      const until =
        "expires" in report && report.expires !== undefined
          ? Math.min(
              displayUntil,
              spending?.until ?? Infinity,
              performance.now() + (report.expires - Date.now()),
            )
          : displayUntil
      const tracked = progress.observe(desktops, input.current, expiry)
      const action = await fleet.reconcile(
        {
          ...input,
          spend,
          spendCurrent: spending?.fresh,
          onCapacity: tracked.created,
          onVerified: checks?.onVerified,
          eligible: checks?.eligible,
          canDrain: checks?.canDrain,
          telemetryCurrent: checks?.telemetryCurrent,
          verifyRemoval: checks?.verifyRemoval,
        },
        token,
        proof,
      )
      tracked.confirm(action)
      const next = fleet.spendScope()
      result = outcome(action, next !== scope)
      if (!paused) {
        const priced =
          next === scope &&
          "projected" in report &&
          report.projected !== undefined
        const costs = priced
          ? {
              currency: report.currency,
              budget: report.budget,
              accrued: report.accrued,
              projected: report.projected,
              withCapacity: report.withCapacity,
              alert: report.alert,
            }
          : null
        last = {
          scope: next,
          current: () =>
            input.current() && (!priced || !spending || spending.fresh()),
          until,
          costExpiry: priced ? report.expires : Infinity,
          data: { hosts, minAvailableMiB, waiting, blocked, costs },
        }
      }
      return action
    } catch (error) {
      progress.clear()
      result = "failed"
      throw error
    } finally {
      busy = false
    }
  }
  const admin: ScalingAdmin = { db, view, pause }
  return {
    admin,
    progress: progress.source,
    resume,
    tick,
    snapshotSpend: fleet.snapshotSpend,
    spendScope: fleet.spendScope,
    status: fleet.status,
  }
}
