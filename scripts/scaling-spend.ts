import { createHash } from "node:crypto"
import { types } from "node:util"
import type { Lifecycle } from "../packages/db/src/scaling"
import { fleetPolicy } from "./scale-fleet"
import { decimal, type previewScalingPlan } from "./scaling-plan"

const retained = ["control", "manual", "network", "storage", "backups"] as const
type Item = (typeof retained)[number]
type Plan = ReturnType<typeof previewScalingPlan>
export type SpendEvidence = {
  scope: string
  period: string
  currency: string
  observedAt: number
  fixed: Record<Item, { accruedMicros: number; remainingMicros: number }>
  computeMicros: number
  hourlyMicros: number
}

function check(ok: boolean): asserts ok {
  if (!ok) throw Error("Invalid spend evidence")
}
function exact(value: object, keys: readonly string[]) {
  check(
    !types.isProxy(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === keys.length &&
      keys.every((key) => {
        const field = Object.getOwnPropertyDescriptor(value, key)
        return field?.enumerable === true && Object.hasOwn(field, "value")
      }),
  )
}
function amount(value: number) {
  check(Number.isSafeInteger(value) && value >= 0)
  return BigInt(value)
}
// The approved plan exposes exact six-place decimals, even for aggregate
// amounts above Number.MAX_SAFE_INTEGER.
const micros = (value: string) => BigInt(value.replace(".", ""))
const max = (a: bigint, b: bigint) => (a > b ? a : b)

export function spendMonitor(plan: Plan, deployment: string) {
  const pool = plan.pool
  if (!pool || pool.max !== 1) throw Error("Expected one managed slot")
  const plannedRate = micros(pool.hourly)
  const policy = fleetPolicy(deployment, plan)
  const budget = micros(plan.monthly.budget)
  const floors = new Map(plan.charges.map((c) => [c.item, micros(c.monthly)]))
  floors.set(
    "manual",
    plan.manual.reduce((sum, m) => sum + micros(m.monthly), 0n),
  )

  function scope(row: Lifecycle | null) {
    return createHash("sha256")
      .update(JSON.stringify([policy, row?.node, row?.phase, row?.machine]))
      .digest("hex")
  }

  function evaluate(row: Lifecycle | null, evidence?: SpendEvidence) {
    const phase = row?.phase ?? "empty"
    const occupied = phase !== "empty" && phase !== "removed"
    const base = { phase, currency: plan.currency, budget: plan.monthly.budget }
    try {
      const start = performance.now()
      const now = Date.now()
      const month = new Date(now).toISOString().slice(0, 7)
      const monthStart = Date.parse(`${month}-01T00:00:00Z`)
      const next = new Date(monthStart)
      next.setUTCMonth(next.getUTCMonth() + 1)
      const end = next.getTime()
      check(!!evidence)
      exact(evidence, [
        "scope",
        "period",
        "currency",
        "observedAt",
        "fixed",
        "computeMicros",
        "hourlyMicros",
      ])
      const { observedAt } = evidence
      check(
        evidence.scope === scope(row) &&
          (!occupied || row?.policy === policy) &&
          evidence.currency === plan.currency &&
          evidence.period === month &&
          Number.isSafeInteger(observedAt) &&
          observedAt >= monthStart &&
          observedAt <= now,
      )
      const expires = Math.min(end, observedAt + 60000)
      check(now < expires)
      const compute = amount(evidence.computeMicros)
      const rate = amount(evidence.hourlyMicros)
      check(rate > 0n)
      const hourly = max(rate, plannedRate)
      let accrued = compute
      let baseline = 0n
      exact(evidence.fixed, retained)
      const charges = retained.map((item) => {
        const floor = floors.get(item)
        check(floor !== undefined)
        const line = evidence.fixed[item]
        exact(line, ["accruedMicros", "remainingMicros"])
        const spent = amount(line.accruedMicros)
        const forecast = max(floor, spent + amount(line.remainingMicros))
        baseline += forecast
        accrued += spent
        return { item, accrued: decimal(spent), projected: decimal(forecast) }
      })
      // Price the remainder from the reading, including fractional hours.
      // Keep prior VM charges even after removal and reserve at least a full
      // month at the higher rate for the admission decision.
      const hour = 3600000
      const remaining = BigInt(Math.ceil((end - observedAt) / hour))
      const full = BigInt(Math.max(plan.days * 24, (end - monthStart) / hour))
      const projectedCompute = compute + (occupied ? hourly * remaining : 0n)
      const projected = baseline + projectedCompute
      const withCapacity =
        baseline + max(compute + hourly * remaining, hourly * full)
      const alert =
        accrued >= budget
          ? "spent"
          : projected >= budget
            ? "projected"
            : withCapacity >= budget
              ? "capacity"
              : null
      const report = {
        ...base,
        alert,
        frozen: alert !== null,
        period: month,
        expires,
        charges,
        compute: {
          accrued: decimal(compute),
          projected: decimal(projectedCompute),
          hourly: decimal(hourly),
        },
        accrued: decimal(accrued),
        projected: decimal(projected),
        withCapacity: decimal(withCapacity),
      } as const
      // Do not let a clock correction renew this approval during inventory.
      let last = now
      let valid = true
      function fresh() {
        const wall = Date.now()
        const elapsed = performance.now() - start
        valid =
          valid &&
          wall >= last &&
          wall < expires &&
          elapsed >= 0 &&
          elapsed < expires - now
        last = wall
        return valid
      }
      let allowed = !occupied && !report.frozen
      function canCreate(previous = row) {
        allowed =
          allowed &&
          previous?.node === row?.node &&
          previous?.phase === row?.phase &&
          fresh()
        return allowed
      }
      return { report, canCreate, fresh, until: start + (expires - now) }
    } catch {
      return {
        report: { ...base, alert: "unavailable" as const, frozen: true },
        canCreate: () => false,
      }
    }
  }
  return { scope, evaluate }
}
