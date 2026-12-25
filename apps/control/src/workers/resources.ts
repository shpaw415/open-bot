// Full reservations, including idle time, startup and removal. The daemon
// enforces the per-runner CPU and memory caps even if a handler never yields.
export const workerLimits = Object.freeze({
  cpus: 2,
  memoryMiB: 512,
  members: 4,
  processes: 4,
  perAccount: 2,
  queue: 64,
  deadlineMs: 10_000,
  perOwner: 24,
  frameBytes: 256 * 1024,
  framesPerMinute: 4096,
  framesPerOwner: 1024,
  startsPerMinute: 256,
  startsPerOwner: 64,
})

type Refusal =
  | "calls"
  | "starts"
  | "queue"
  | "site"
  | "http"
  | "sockets"
  | "storage"
type Lease = {
  account: string
  pool: symbol
  runner?: {
    memoryBytes?: () => number | undefined
    idle: () => boolean
    close: () => void
  }
  retiring?: boolean
  waiter?: symbol
}

// Separate placement registries share only host-side accounting. Never use
// a site, installation, deployment or Docker label as the account key.
export function workerResources(now = () => performance.now()) {
  const leases = new Set<Lease>()
  const waiting = new Map<symbol, { account: string; wake: () => void }>()
  const frames: {
    account: string
    at: number
    cold: boolean
    waitMs: number
    failed: boolean
  }[] = []
  let starts = 0
  const denials: { account: string; at: number; reason: Refusal }[] = []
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
    ) {
      refuse(account, "queue")
      throw Error("Worker unavailable")
    }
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
  function expire() {
    const cutoff = now() - 60_000
    while (frames.length && frames[0].at <= cutoff) {
      const oldest = frames[0]
      frames.shift()
      if (oldest.cold) starts--
      const n = (counts.get(oldest.account) ?? 1) - 1
      if (n) counts.set(oldest.account, n)
      else counts.delete(oldest.account)
    }
  }
  // Refusal telemetry is best effort. Bound it separately so a flood can
  // never erase charged work or grow a map of inactive owner identities.
  function refuse(account: string, reason: Refusal) {
    if (denials.length >= workerLimits.framesPerMinute) denials.shift()
    denials.push({ account, at: now(), reason })
    return false
  }
  function refusal(account: string, cold: boolean) {
    expire()
    if (
      frames.length >= workerLimits.framesPerMinute ||
      (counts.get(account) ?? 0) >= workerLimits.framesPerOwner
    )
      return "calls" as const
    if (
      cold &&
      (starts >= workerLimits.startsPerMinute ||
        (starts >= workerLimits.startsPerOwner &&
          frames.filter((f) => f.cold && f.account === account).length >=
            workerLimits.startsPerOwner))
    )
      return "starts" as const
    return null
  }
  function allows(account: string, cold = false) {
    const reason = refusal(account, cold)
    return !reason || refuse(account, reason)
  }
  // Scaling observations must not charge calls or emit refusal telemetry.
  // The runner still takes the actual reservation and charge at dispatch.
  function canStart(account: string) {
    return (
      !refusal(account, true) &&
      leases.size < workerLimits.processes &&
      [...leases].filter((lease) => lease.account === account).length <
        workerLimits.perAccount
    )
  }
  function charge(account: string, cold = false, waitMs = 0) {
    const frame = {
      account,
      at: now(),
      cold,
      waitMs: Math.ceil(waitMs),
      failed: false,
    }
    frames.push(frame)
    if (cold) starts++
    counts.set(account, (counts.get(account) ?? 0) + 1)
    return (ok: boolean) => {
      frame.failed = !ok
    }
  }
  function usage(account: string) {
    expire()
    const owned = [...leases].filter((l) => l.account === account)
    let workingBytes: number | null = 0
    for (const lease of owned) {
      const bytes = lease.runner?.memoryBytes?.()
      if (bytes === undefined) {
        workingBytes = null
        break
      }
      workingBytes += bytes
    }
    const recent = frames.filter((f) => f.account === account)
    const refusals = {
      calls: 0,
      starts: 0,
      queue: 0,
      site: 0,
      http: 0,
      sockets: 0,
      storage: 0,
    }
    const cutoff = now() - 60_000
    for (const d of denials)
      if (d.at > cutoff && d.account === account) refusals[d.reason]++
    return {
      calls: recent.length,
      starts: recent.filter((f) => f.cold).length,
      failures: recent.filter((f) => f.failed).length,
      maxQueueMs: Math.max(0, ...recent.map((f) => f.waitMs)),
      refusals,
      queued: [...waiting.values()].filter((w) => w.account === account).length,
      reservations: owned.length,
      cleanupFailed: owned.filter((l) => !l.runner && !l.retiring).length,
      reservedMiB: owned.length * workerLimits.memoryMiB,
      workingBytes,
      limits: {
        calls: workerLimits.framesPerOwner,
        starts: workerLimits.startsPerOwner,
        queued: workerLimits.perOwner,
        reservations: workerLimits.perAccount,
      },
    }
  }
  return { queue, reserve, allows, canStart, charge, refuse, usage }
}

export const controlResources = workerResources()
