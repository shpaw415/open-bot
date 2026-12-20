import { api, ApiHttpError } from "../api"

export type DesktopGrant = {
  version: 1
  frameRevision: string
  handle: string
  proof: string
  expiresAt: number
}
type Result = {
  handle: string
  status: "ok" | "expired" | "revoked"
  expiresAt?: number
}
type Lease = {
  grant: DesktopGrant
  invalidate: (reason: "expired" | "revoked") => void
  timer?: ReturnType<typeof setTimeout>
}
const leases = new Map<string, Lease>()
let interval: ReturnType<typeof setInterval> | undefined
let frozen = false
let generation = 0
let renewing: Promise<boolean> | undefined

export const desktopFramesFrozen = () => frozen
// A mint started before pagehide must never attach to a restored session,
// even if it arrives after all previously mounted grants were revalidated.
export const desktopMintGeneration = () => (frozen ? null : generation)

export function retireFrame(handle: string) {
  if (!handle) return
  void api("/api/desk-frames/retire", {
    method: "POST",
    body: JSON.stringify({ handle }),
    keepalive: true,
  }).catch(() => {}) // The control-side lease also expires independently.
}

function expire(lease: Lease, reason: "expired" | "revoked") {
  if (leases.get(lease.grant.handle) !== lease) return
  remove(lease)
  lease.invalidate(reason)
}

function arm(lease: Lease) {
  clearTimeout(lease.timer)
  lease.timer = setTimeout(
    () => expire(lease, "expired"),
    Math.max(0, lease.grant.expiresAt - Date.now()),
  )
}

// One batch for all surviving windows, including minimized ones. This request
// goes only to control. It must not wake an idle page server.
async function requestRenewal(batch: Lease[], epoch: number) {
  try {
    const { results } = await api<{ results: Result[] }>(
      "/api/desk-frames/renew",
      {
        method: "POST",
        body: JSON.stringify({ handles: batch.map((l) => l.grant.handle) }),
        signal: AbortSignal.timeout(15_000),
      },
    )
    if (generation !== epoch) return false
    for (const lease of batch) {
      const grant = lease.grant
      if (leases.get(grant.handle) !== lease) continue
      const found = results.find((row) => row.handle === grant.handle)
      if (grant.expiresAt <= Date.now() || found?.status === "expired")
        expire(lease, "expired")
      else if (
        found?.status === "ok" &&
        found.expiresAt &&
        Number.isFinite(found.expiresAt)
      ) {
        grant.expiresAt = found.expiresAt
        arm(lease)
      } else expire(lease, "revoked")
    }
    return true
  } catch (error) {
    if (
      epoch === generation &&
      error instanceof ApiHttpError &&
      [401, 403, 404].includes(error.status)
    ) {
      for (const lease of batch) expire(lease, "revoked")
      return true
    }
    // Transient network failure leaves the original deadline intact.
    return false
  }
}

export function revalidateDesktopLeases(): Promise<boolean> {
  if (renewing) return renewing
  const batch = [...leases.values()]
  const epoch = generation
  const task = (
    batch.length ? requestRenewal(batch, epoch) : Promise.resolve(true)
  )
    .then((ok) => {
      if (epoch !== generation) return false
      if (ok) frozen = false
      return ok
    })
    .finally(() => {
      if (renewing === task) renewing = undefined
    })
  renewing = task
  return task
}

function renew() {
  if (!document.hidden && !frozen) void revalidateDesktopLeases()
}

function leave(event: PageTransitionEvent) {
  generation++
  renewing = undefined
  if (event.persisted) {
    // Wait for the authenticated shell to check /me and refresh the catalog.
    frozen = true
    return
  }
  for (const lease of leases.values()) retireFrame(lease.grant.handle)
}

// The shell owns the session boundary, including the period while the first
// grant is in flight and the interval after the last live grant expires.
export function mountDesktopLeases() {
  window.addEventListener("pagehide", leave)
  return () => {
    window.removeEventListener("pagehide", leave)
    generation++
    renewing = undefined
    frozen = false
  }
}

function remove(lease: Lease) {
  if (leases.get(lease.grant.handle) !== lease) return
  clearTimeout(lease.timer)
  leases.delete(lease.grant.handle)
  if (leases.size) return
  clearInterval(interval)
  interval = undefined
  document.removeEventListener("visibilitychange", renew)
}

export function watchLease(
  grant: DesktopGrant,
  invalidate: Lease["invalidate"],
) {
  const lease = { grant, invalidate }
  leases.set(grant.handle, lease)
  arm(lease)
  if (interval === undefined) {
    interval = setInterval(renew, 45_000)
    document.addEventListener("visibilitychange", renew)
  }
  return () => remove(lease)
}
