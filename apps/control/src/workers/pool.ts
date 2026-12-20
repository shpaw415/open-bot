import { queued } from "./audit"
import {
  type Placement,
  type Prepared,
  type Proposal,
  payload,
  prepare,
  proposal,
  unavailable,
} from "./placement"
import { launch, type Runner } from "./runner"

const defaults = {
  processes: 4,
  perAccount: 2,
  queue: 64,
  perSlot: 8,
  perOwner: 24,
  perGroup: 16,
  idleMs: 900_000,
  deadlineMs: 10_000,
  backoffMs: 1000,
}
type Group = {
  plan: Prepared
  beforeDispatch?: () => void
  running: Set<number>
  runner?: Runner
  starting?: boolean
  closing?: Promise<void>
  cleanupFailed?: boolean
  revocation?: Promise<void>
  idle?: Timer
  blockedUntil: number
  revoked: boolean
}
type Job = {
  group: Group
  slot: number
  body: unknown
  deadline: number
  authorize?: () => void
  dequeued: () => void
  finish: (result?: Proposal) => void
}

// One instance under the control plane's lease. Only the trusted host registers
// snapshots. Retiring a live process can interrupt peers, never replay them.
export function workerPool(
  instance: string,
  image: string,
  options: Partial<typeof defaults> = {},
  start = launch,
) {
  const limits = { ...defaults, ...options }
  const groups = new Map<string, Group>()
  const jobs: Job[] = []
  const active = new Set<Job>()
  const turns = new Map<string, number>()
  let turn = 0
  let closed = false
  function close(g: Group) {
    clearTimeout(g.idle)
    if (g.closing) return g.closing
    const process = g.runner
    if (!process) return Promise.resolve()
    g.runner = undefined
    g.closing = process.retire().then(() => {
      g.closing = undefined
      pump()
    })
    // Keep failed removals counted against capacity until orphan reconciliation.
    void g.closing.catch(() => {
      g.cleanupFailed = true
      pump()
    })
    for (const job of active) if (job.group === g) job.finish()
    return g.closing
  }
  function fail(g: Group) {
    g.blockedUntil = Date.now() + limits.backoffMs
    for (const job of [...jobs]) if (job.group === g) job.finish()
    void close(g)
  }

  async function run(job: Job) {
    const { group: g, slot } = job
    const runner = g.runner
    if (!runner) return job.finish()
    try {
      await runner.ready
      if (g.runner !== runner || performance.now() >= job.deadline)
        throw unavailable()
      // A single revoked service grant must not evict unrelated callers.
      try {
        job.authorize?.()
      } catch {
        return job.finish()
      }
      g.beforeDispatch?.()
      g.starting = false
      const result = await runner.invoke(slot, job.body)
      if (g.runner !== runner || !runner.alive || g.revoked) throw unavailable()
      // Invalid proposals (including a handler exception) fail this invocation
      // alone. Transport faults and deadline expiry retire the whole process.
      let action: Proposal
      try {
        action = proposal(g.plan.slots[slot], result)
      } catch {
        return job.finish()
      }
      if (performance.now() >= job.deadline) throw unavailable()
      job.finish(action)
    } catch {
      if (g.runner === runner) fail(g)
      job.finish()
    }
  }

  // Rotate owners by last service, then FIFO among their runnable slots.
  // A cold owner may displace an idle process, never one with work in flight.
  function pump() {
    if (closed) return
    const draining = new Set<Group>()
    const rank = (job: Job) => turns.get(job.group.plan.account) ?? 0
    for (const job of [...jobs].sort((a, b) => rank(a) - rank(b))) {
      const { group: g, slot } = job
      if (
        g.revoked ||
        g.closing ||
        draining.has(g) ||
        g.running.has(slot) ||
        !jobs.includes(job)
      )
        continue
      if (performance.now() >= job.deadline) {
        job.finish()
        continue
      }
      const account = g.plan.account
      if (!g.runner) {
        const busy = [...groups.values()].filter((x) => x.runner || x.closing)
        const owned = busy.filter((x) => x.plan.account === account)
        const full =
          owned.length >= limits.perAccount
            ? owned
            : busy.length >= limits.processes
              ? busy
              : null
        if (full) {
          if (!full.some((x) => x.closing && !x.cleanupFailed)) {
            // Stop admitting work to one occupied group so a continuously
            // queued owner cannot monopolize the last available process.
            const candidate =
              full.find((x) => x.runner && !x.running.size) ??
              full.find((x) => x.runner)
            if (candidate) {
              if (candidate.running.size) draining.add(candidate)
              else void close(candidate)
            }
          }
          continue
        }
        try {
          g.runner = start(instance, image, g.plan)
          g.starting = true
        } catch {
          fail(g)
          continue
        }
      }
      clearTimeout(g.idle)
      turns.set(account, ++turn)
      jobs.splice(jobs.indexOf(job), 1)
      job.dequeued()
      active.add(job)
      g.running.add(slot)
      void run(job)
    }
  }

  function enqueue(
    group: Group,
    slot: number,
    input: unknown,
    signal: AbortSignal,
    authorize?: () => void,
  ) {
    return new Promise<Proposal>((resolve, reject) => {
      const same = jobs.filter((j) => j.group === group)
      if (
        closed ||
        group.revoked ||
        group.blockedUntil > Date.now() ||
        signal.aborted ||
        slot < 0 ||
        jobs.length >= limits.queue ||
        same.length >= limits.perGroup ||
        same.filter((j) => j.slot === slot).length >= limits.perSlot ||
        jobs.filter((j) => j.group.plan.account === group.plan.account)
          .length >= limits.perOwner
      )
        throw unavailable()
      const body = payload(group.plan.slots[slot], input)
      const job: Job = {
        group,
        slot,
        body,
        finish,
        dequeued: queued(),
        authorize,
        deadline: performance.now() + limits.deadlineMs,
      }
      function cancel() {
        if (active.has(job)) fail(group)
        else finish()
      }
      function finish(result?: Proposal) {
        if (active.delete(job)) {
          group.running.delete(slot)
          if (!group.running.size && group.runner) {
            group.idle = setTimeout(() => void close(group), limits.idleMs)
            group.idle.unref()
          }
        } else {
          const index = jobs.indexOf(job)
          if (index === -1) return
          job.dequeued()
          jobs.splice(index, 1)
        }
        clearTimeout(timer)
        signal.removeEventListener("abort", cancel)
        if (result) resolve(result)
        else reject(unavailable())
        queueMicrotask(pump)
      }
      const timer = setTimeout(cancel, limits.deadlineMs)
      signal.addEventListener("abort", cancel, { once: true })
      jobs.push(job)
      pump()
    })
  }

  function revoke(group: Group) {
    group.revocation ??= remove(group)
    return group.revocation
  }
  async function remove(group: Group) {
    group.revoked = true
    for (const job of [...jobs]) if (job.group === group) job.finish()
    await close(group)
    if (groups.get(group.plan.key) === group) groups.delete(group.plan.key)
    if (
      ![...groups.values()].some((g) => g.plan.account === group.plan.account)
    )
      turns.delete(group.plan.account)
  }

  return {
    register(placement: Placement, beforeDispatch?: () => void) {
      const plan = prepare(placement, image)
      if (closed || groups.has(plan.key)) throw unavailable()
      for (const { plan: current } of groups.values()) {
        if (plan.account !== current.account) continue
        if (
          (plan.group && plan.group === current.group) ||
          plan.slots.some((a) =>
            current.slots.some((b) => b.installation === a.installation),
          )
        )
          throw unavailable()
      }
      const group: Group = {
        plan,
        beforeDispatch,
        running: new Set(),
        blockedUntil: 0,
        revoked: false,
      }
      groups.set(plan.key, group)
      return {
        key: plan.key,
        health() {
          if (group.revoked) return "revoked"
          if (group.cleanupFailed) return "failed"
          if (group.closing) return "retiring"
          if (!group.runner) return "asleep"
          if (!group.runner.alive) return "failed"
          return group.starting ? "starting" : "running"
        },
        invoke: (
          installation: string,
          input: unknown,
          signal: AbortSignal,
          authorize?: () => void,
        ) =>
          enqueue(
            group,
            plan.slots.findIndex((s) => s.installation === installation),
            input,
            signal,
            authorize,
          ),
        revoke: () => revoke(group),
      }
    },
    async shutdown() {
      closed = true
      await Promise.all([...groups.values()].map(revoke))
    },
  }
}
