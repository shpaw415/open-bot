// Full reservations, including idle time, startup and removal. The daemon
// enforces the per-runner CPU and memory caps even if a handler never yields.
export const workerLimits = Object.freeze({
  cpus: 2,
  memoryMiB: 512,
  members: 4,
  processes: 4,
  perAccount: 2,
  queue: 64,
  perOwner: 24,
  frameBytes: 256 * 1024,
  framesPerMinute: 4096,
  framesPerOwner: 1024,
})

type Lease = {
  account: string
  pool: symbol
  runner?: { idle: () => boolean; close: () => void }
  retiring?: boolean
  waiter?: symbol
}

// Separate placement registries share only host-side accounting. Never use
// a site, installation, deployment or Docker label as the account key.
export function workerResources(now = () => performance.now()) {
  const leases = new Set<Lease>()
  const waiting = new Map<symbol, { account: string; wake: () => void }>()
  const frames: { account: string; at: number }[] = []
  const counts = new Map<string, number>()
  function wake(preferred?: symbol) {
    const pumps = new Set<() => void>()
    const first = preferred && waiting.get(preferred)
    if (first) pumps.add(first.wake)
    for (const w of waiting.values()) pumps.add(w.wake)
    for (const fn of pumps) queueMicrotask(fn)
  }
  function queue(account: string, pump: () => void) {
    if (
      waiting.size >= workerLimits.queue ||
      [...waiting.values()].filter((w) => w.account === account).length >=
        workerLimits.perOwner
    )
      throw Error("Worker unavailable")
    const key = Symbol()
    waiting.set(key, { account, wake: pump })
    return {
      key,
      leave() {
        waiting.delete(key)
        for (const lease of leases) {
          if (lease.waiter === key) {
            lease.waiter = undefined
            wake()
          }
        }
      },
    }
  }
  function reserve(
    account: string,
    key: symbol,
    pool: symbol,
    limits: { processes: number; perAccount: number },
    runner: NonNullable<Lease["runner"]>,
  ) {
    const all = [...leases]
    const owned = all.filter((l) => l.account === account)
    const local = all.filter((l) => l.pool === pool)
    const localOwned = owned.filter((l) => l.pool === pool)
    // Respect narrower per-pool settings without ever widening the host cap.
    const full =
      localOwned.length >= limits.perAccount
        ? localOwned
        : owned.length >= workerLimits.perAccount
          ? owned
          : local.length >= limits.processes
            ? local
            : all.length >= workerLimits.processes
              ? all
              : undefined
    if (full) {
      if (full.some((l) => l.retiring && l.waiter === key)) return
      // Stop refilling a busy group across pools. A cancellation removes the
      // drain request, and only a still-authorized caller may cause eviction.
      const candidate =
        full.find((l) => l.waiter === key) ??
        full.find((l) => !l.waiter && l.runner?.idle()) ??
        full.find((l) => !l.waiter && l.runner)
      if (candidate?.runner) {
        candidate.waiter = key
        if (candidate.runner.idle()) candidate.runner.close()
      }
      return
    }
    const lease: Lease = { account, pool, runner }
    leases.add(lease)
    return {
      draining: () => !!lease.waiter,
      idle: () => wake(lease.waiter),
      retiring() {
        lease.retiring = true
        lease.runner = undefined
      },
      failed() {
        // Keep capacity charged until controller restart. Drop references
        // to the retired pool and let another idle runner make room.
        lease.retiring = false
        lease.waiter = undefined
        wake()
      },
      release() {
        leases.delete(lease)
        wake(lease.waiter)
      },
    }
  }
  // Charge a full reply frame before dispatch, even for errors and timeouts.
  // Bounded by the aggregate limit, independent of account or revision churn.
  function allows(account: string) {
    const cutoff = now() - 60_000
    while (frames.length && frames[0].at <= cutoff) {
      const oldest = frames[0]
      frames.shift()
      const n = (counts.get(oldest.account) ?? 1) - 1
      if (n) counts.set(oldest.account, n)
      else counts.delete(oldest.account)
    }
    return (
      frames.length < workerLimits.framesPerMinute &&
      (counts.get(account) ?? 0) < workerLimits.framesPerOwner
    )
  }
  function charge(account: string) {
    frames.push({ account, at: now() })
    counts.set(account, (counts.get(account) ?? 0) + 1)
  }
  return { queue, reserve, allows, charge }
}

export const controlResources = workerResources()
