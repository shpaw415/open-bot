import { registeredVersion } from "./index"

const empty = () => ({
  guidedCompleted: 0,
  manualStarted: 0,
  manualCompleted: 0,
  unknown: 0,
  changed: 0,
  cancelled: 0,
})
type Totals = ReturnType<typeof empty>
// Only catalog versions and one shared generic bucket. Never allocate a label
// from a URL, request, account, message, DOM value or other unbounded input.
const counters = new Map<string, Totals>()
export function countLogin(version: string | undefined, event: keyof Totals) {
  const key = version && registeredVersion(version) ? version : "generic"
  const totals = counters.get(key) ?? empty()
  totals[event]++
  counters.set(key, totals)
}

export function loginTotals() {
  return Array.from(counters, ([version, totals]) => ({ version, ...totals }))
}
