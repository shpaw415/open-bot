import { queued, stageObserver, startupObserver } from "./audit"
import {
  type Placement,
  type Prepared,
  type Proposal,
  payload,
  prepare,
  proposal,
  unavailable,
} from "./placement"
import { controlResources, workerLimits } from "./resources"
import { launch, type Runner } from "./runner"

// A failed removal must not let the next controller take ownership while
// siblings are still being created or removed.
export async function drain(tasks: (Promise<void> | undefined)[]) {
  const results = await Promise.allSettled(tasks)
  if (results.some((result) => result.status === "rejected"))
    throw unavailable()
}

const defaults = {
  processes: workerLimits.processes,
  perAccount: workerLimits.perAccount,
  queue: workerLimits.queue,
  perSlot: 8,
  perOwner: workerLimits.perOwner,
  perGroup: 16,
  idleMs: 900_000,
  deadlineMs: workerLimits.deadlineMs,
  backoffMs: 1000,
}
type Group = {
  plan: Prepared
  beforeDispatch?: () => void
  running: Set<number>
  reservation?: ReturnType<typeof controlResources.reserve>
  runner?: Runner
  starting?: boolean
  closing?: Promise<void>
  cleanupFailed?: boolean
  revocation?: Promise<void>
  idle?: Timer
  recentFailureUntil?: number
  blockedUntil: number
  revoked: boolean
}
// Attached by the host to the individual job, even in a shared process.
// The pump may run under a different caller's async context.
export type DispatchBudget = {
  allows(cold: boolean): boolean
  charge(cold: boolean): void
  waited(ms: number): void
}
type Job = {
  budget?: DispatchBudget
  group: Group
  slot: number
  body: unknown
  deadline: number
  authorize?: () => void
  entered: number
  complete?: (ok: boolean) => void
  ticket: symbol
  stage: ReturnType<typeof stageObserver>
  started: (ms: number) => void
  dequeued: () => void
  finish: (result?: Proposal) => void
}

// One instance under the control plane's lease. Only the trusted host registers
// snapshots. Retiring a live process can interrupt peers, never replay them.
export function workerPool(
  instance: string,
  image: string,
  options: Partial<Record<keyof typeof defaults, number>> = {},
  start = launch,
  resources = controlResources,
) {
  const pool = Symbol()
  const limits = { ...defaults, ...options }
  const groups = new Map<string, Group>()
  const jobs: Job[] = []
  const active = new Set<Job>()
  const turns = new Map<string, number>()
  let turn = 0
  let closed = false
  function close(g: Group, cause?: Job) {
    clearTimeout(g.idle)
    if (g.closing) return g.closing
    const process = g.runner
    if (!process) return Promise.resolve()
    g.runner = undefined
    const reservation = g.reservation
    reservation?.retiring()
    g.closing = process.retire().then(() => {
      reservation?.release()
      g.reservation = undefined
      g.closing = undefined
      queueMicrotask(pump)
    })
    // Keep failed removals counted against capacity until controller restart.
    void g.closing.catch(() => {
      reservation?.failed()
      g.cleanupFailed = true
      pump()
    })
    for (const job of active)
      if (job.group === g) {
        if (job !== cause) job.stage("retired")
        job.finish()
      }
    return g.closing
  }
  function fail(g: Group, cause: Job) {
    g.blockedUntil = Date.now() + limits.backoffMs
    for (const job of [...jobs])
      if (job.group === g) {
        if (job !== cause) job.stage("retired")
        job.finish()
      }
    void close(g, cause)
  }

  async function run(job: Job) {
    const { group: g, slot } = job
    const runner = g.runner
    if (!runner) return job.finish()
    try {
      job.stage("startup")
      await runner.ready
      if (g.runner !== runner || performance.now() >= job.deadline)
        throw unavailable()
      job.stage("authorize")
      // A single revoked service grant must not evict unrelated callers.
      try {
        job.authorize?.()
      } catch {
        return job.finish()
      }
      g.beforeDispatch?.()
      g.starting = false
      job.stage("invoke")
      const result = await runner.invoke(slot, job.body)
      if (g.runner !== runner || !runner.alive || g.revoked) throw unavailable()
      // Invalid proposals (including a handler exception) fail this invocation
      // alone. Transport faults and deadline expiry retire the whole process.
      job.stage("proposal")
      let action: Proposal
      try {
        action = proposal(g.plan.slots[slot], result)
      } catch {
        return job.finish()
      }
      if (performance.now() >= job.deadline) throw unavailable()
      job.finish(action)
    } catch {
      if (performance.now() >= job.deadline) job.stage("expired")
      if (g.runner === runner) fail(g, job)
      job.finish()
    }
  }

  // Rotate owners by last service, then FIFO among their runnable slots.
  // A cold owner may displace an idle process, never one with work in flight.
  function pump() {
    if (closed) return
    const waitingForRunner = new Set<Group>()
    const rank = (job: Job) => turns.get(job.group.plan.account) ?? 0
    for (const job of [...jobs].sort((a, b) => rank(a) - rank(b))) {
      const { group: g, slot } = job
      if (
        g.revoked ||
        g.closing ||
        g.reservation?.draining() ||
        waitingForRunner.has(g) ||
        g.running.has(slot) ||
        !jobs.includes(job)
      )
        continue
      if (performance.now() >= job.deadline) {
        job.stage("expired")
        job.finish()
        continue
      }
      // Reject over-budget work before it can evict an idle peer. Charge
      // only after a slot is available, including failed launch attempts.
      // Recheck the caller and every member before displacing another
      // pool's runner. Recheck again after asynchronous launch.
      try {
        job.stage("authorize")
        job.authorize?.()
        g.beforeDispatch?.()
      } catch {
        job.finish()
        continue
      }
      const account = g.plan.account
      if (!jobs.includes(job) || performance.now() >= job.deadline) {
        job.finish()
        continue
      }
      job.stage("capacity")
      if (job.budget && !job.budget.allows(!g.runner)) {
        resources.refuse(account, "site")
        job.finish()
        continue
      }
      if (!resources.allows(account, !g.runner)) {
        job.finish()
        continue
      }
      if (!g.runner) {
        const reservation = resources.reserve(
          account,
          job.ticket,
          pool,
          limits,
          {
            memoryBytes: () => g.runner?.memoryBytes?.(),
            idle: () => !!g.runner && !g.running.size,
            close: () => {
              void close(g)
            },
          },
        )
        if (!reservation) {
          // One group needs only one replacement even with many queued keys.
          waitingForRunner.add(g)
          continue
        }
        g.reservation = reservation
        job.complete = resources.charge(
          account,
          true,
          performance.now() - job.entered,
        )
        job.dequeued()
        job.budget?.charge(true)
        try {
          job.stage("startup")
          const began = performance.now()
          g.runner = start(instance, image, g.plan)
          const observe = job.started
          void g.runner.ready.then(
            () => observe(performance.now() - began),
            () => {},
          )
          g.starting = true
        } catch {
          if (!g.runner) {
            reservation.release()
            g.reservation = undefined
          }
          fail(g, job)
          continue
        }
      } else {
        job.complete = resources.charge(
          account,
          false,
          performance.now() - job.entered,
        )
        job.dequeued()
        job.budget?.charge(false)
      }
      clearTimeout(g.idle)
      turns.set(account, ++turn)
      jobs.splice(jobs.indexOf(job), 1)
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
    budget?: DispatchBudget,
  ) {
    return new Promise<Proposal>((resolve, reject) => {
      const observe = stageObserver()
      observe("queue")
      const same = jobs.filter((j) => j.group === group)
      if (
        closed ||
        group.revoked ||
        group.blockedUntil > Date.now() ||
        signal.aborted ||
        slot < 0
      )
        throw unavailable()
      if (
        jobs.length >= limits.queue ||
        same.length >= limits.perGroup ||
        same.filter((j) => j.slot === slot).length >= limits.perSlot ||
        jobs.filter((j) => j.group.plan.account === group.plan.account)
          .length >= limits.perOwner
      ) {
        resources.refuse(group.plan.account, "queue")
        throw unavailable()
      }
      const body = payload(group.plan.slots[slot], input)
      const entered = performance.now()
      const ticket = resources.queue(group.plan.account, pump)
      const leave = queued()
      let waiting = true
      const job: Job = {
        entered,
        budget,
        group,
        slot,
        body,
        finish,
        dequeued() {
          if (!waiting) return
          waiting = false
          ticket.leave()
          leave()
          budget?.waited(performance.now() - entered)
        },
        authorize,
        ticket: ticket.key,
        stage: observe,
        started: startupObserver(),
        deadline: entered + limits.deadlineMs,
      }
      function cancel() {
        job.stage(signal.aborted ? "aborted" : "expired")
        if (active.has(job)) fail(group, job)
        else finish()
      }
      function finish(result?: Proposal) {
        if (active.delete(job)) {
          group.running.delete(slot)
          if (!group.running.size && group.runner) {
            group.idle = setTimeout(() => void close(group), limits.idleMs)
            group.idle.unref()
            group.reservation?.idle()
          }
        } else {
          const index = jobs.indexOf(job)
          if (index === -1) return
          job.dequeued()
          jobs.splice(index, 1)
        }
        if (job.complete && !result)
          group.recentFailureUntil = performance.now() + 60_000
        job.complete?.(!!result)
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
        recentFailure: () =>
          (group.recentFailureUntil ?? 0) > performance.now(),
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
          budget?: DispatchBudget,
        ) =>
          enqueue(
            group,
            plan.slots.findIndex((s) => s.installation === installation),
            input,
            signal,
            authorize,
            budget,
          ),
        revoke: () => revoke(group),
      }
    },
    async shutdown() {
      closed = true
      await drain([...groups.values()].map(revoke))
    },
  }
}
