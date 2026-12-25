// Only aggregate, fixed-shape data may reach the dashboard.
type Queue = { count: number; oldestMs: number }
export type ScalingReading = {
  hosts: number
  minAvailableMiB: number
  waiting: { desktop: Queue; sandbox: Queue; worker: Queue }
  blocked: Record<
    "quota" | "policy" | "storage" | "database" | "provider" | "other",
    number
  >
  costs: null | {
    currency: string
    budget: string
    accrued: string
    projected: string
    withCapacity: string
    alert: "spent" | "projected" | "capacity" | null
  }
}
export type ScalingView = {
  paused: boolean
  busy: boolean
  phase: "empty" | "starting" | "ready" | "draining" | "deleting" | "removed"
  result:
    | "none"
    | "failed"
    | "inventory"
    | "budget"
    | "waiting"
    | "kept"
    | "changed"
    | "idle"
  reading: (ScalingReading & { validForMs: number }) | null
}
