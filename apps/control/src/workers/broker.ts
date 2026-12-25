import type { Db } from "@open-bot/db"
import { matchesWorkerValue } from "@open-bot/plugin-kit/worker"
import type { EventHub } from "../events"
import { HttpError, RetryableError } from "../http-error"
import { workerLedger } from "../plugin-db"
import { type ReceiptResult, validReceiptRow } from "../plugin-db-engine"
import type { AssignedOrders } from "./assigned-orders"
import { auditBinding, auditDispatch, queued, stageObserver } from "./audit"
import type { deploymentService } from "./deployments"
import { digest, unavailable } from "./placement"
import { type Endpoint, type Selection, workerRegistry } from "./registry"
import { controlResources } from "./resources"

// Only authenticated host ingress may construct a trigger. No guest request,
// token or HTTP headers are forwarded between services.
type Trigger = {
  user: string
  consumer: Endpoint
  path: string
  eventId: string
  input: unknown
  ingressCheck?: () => void
}
type Dispatch = Pick<
  ReturnType<typeof deploymentService>,
  "image" | "dispatch" | "onChange" | "stopped"
>
export const validEventId = (value: string) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)

const busy = () =>
  new RetryableError(503, "Worker unavailable", "worker_unavailable", 1)
const invalid = () => new HttpError(400, "Invalid Worker event", "worker_input")
const conflict = () =>
  new HttpError(409, "Event input changed", "worker_conflict")

function answer(result: ReceiptResult) {
  if (result.status === "conflict") throw conflict()
  if (!("receipt" in result)) throw unavailable()
  return { receipt: result.receipt }
}

export function workerBroker(
  db: Db,
  runtime: Dispatch,
  hub: Pick<EventHub, "emit">,
  assigned?: AssignedOrders,
) {
  const registry = workerRegistry(db, runtime.image)
  // At most one entry per admitted writer. Only share a completion signal,
  // never another request's authority, response or input.
  const writing = new Map<string, Promise<void>>()
  const draining = new Set<string>()
  const keyOf = (user: string, plugin: string) => JSON.stringify([user, plugin])
  const isDraining = (user: string, plugin: string) =>
    draining.has(keyOf(user, plugin))
  const pending = new Set<{
    plugins: string[]
    done: ReturnType<typeof Promise.withResolvers<void>>
    user: string
    grant: string
    abort: AbortController
  }>()
  function cancel(grant: string) {
    for (const job of pending) if (job.grant === grant) job.abort.abort()
  }
  async function execute(
    request: Trigger,
    signal: AbortSignal,
    lookup: boolean,
    timeoutMs: number,
  ) {
    const { user, consumer, path, eventId, input } = request
    const deadline = performance.now() + timeoutMs
    if (
      runtime.stopped.aborted ||
      signal.aborted ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 10000
    )
      throw busy()
    if (
      pending.size >= 64 ||
      [...pending].filter((job) => job.user === user).length >= 16
    ) {
      controlResources.refuse(user, "queue")
      throw busy()
    }
    const { source, target, route, service, spec, fields, grantId, check } =
      registry.resolve(user, consumer, path)
    if (
      !validEventId(eventId) ||
      !matchesWorkerValue(route.input ?? route.target.request, input) ||
      !validReceiptRow(route.input ?? fields, input)
    )
      throw invalid()
    const plugins = [source.plugin, target.plugin]
    if (plugins.some((p) => isDraining(user, p))) throw busy()
    auditBinding(source.revision, target.revision, grantId)
    const message = structuredClone(input)
    const receipt = digest(
      JSON.stringify([
        user,
        source.installation,
        route.method,
        route.path,
        ...(fields ? [service.interface, service.name] : []),
        eventId,
      ]),
    )
    // Preserve pre-SDK receipts byte-for-byte. New contracts canonicalize
    // the original ingress fields before the consumer transforms them.
    const fingerprint = digest(
      JSON.stringify(
        fields
          ? Object.keys(message)
              .sort()
              .map((k) => [k, message[k]])
          : [message.id, message.amount],
      ),
    )
    const job = {
      user,
      plugins,
      done: Promise.withResolvers<void>(),
      grant: grantId,
      abort: new AbortController(),
    }
    const combined = AbortSignal.any([
      signal,
      job.abort.signal,
      runtime.stopped,
    ])
    const timer = setTimeout(
      () => job.abort.abort(),
      Math.max(0, deadline - performance.now()),
    )
    pending.add(job)
    const unsubscribe = runtime.onChange((account, plugin) => {
      if (
        account === user &&
        (plugin === source.plugin || plugin === target.plugin)
      )
        job.abort.abort()
    })
    let session: ReturnType<AssignedOrders["begin"]> | undefined
    const authorize = () => {
      if (
        combined.aborted ||
        performance.now() >= deadline ||
        !pending.has(job)
      )
        throw unavailable()
      session?.check()
      request.ingressCheck?.()
      check()
      if (combined.aborted || performance.now() >= deadline) throw unavailable()
    }
    const key = JSON.stringify([grantId, receipt])
    const prior = lookup ? undefined : writing.get(key)
    const writer = lookup || prior ? undefined : Promise.withResolvers<void>()
    if (writer) writing.set(key, writer.promise)
    async function run() {
      const stage = stageObserver()
      if (prior) {
        stage("queue")
        const leave = queued()
        await prior
        leave()
        authorize()
      }
      const ledger = workerLedger(
        db,
        hub,
        user,
        {
          plugin: target.plugin,
          installation: target.installation,
          spec,
          table: service.table,
          fields,
        },
        authorize,
      )
      // A lost acknowledgement can be recovered without dispatching either
      // handler again. The write transaction repeats this comparison for races.
      stage("lookup")
      const found = await ledger.store(
        source.installation,
        receipt,
        fingerprint,
      )
      authorize()
      if (lookup)
        return found.status === "missing"
          ? { cursor: found.seq }
          : { ...answer(found), cursor: found.seq }
      if (found.status !== "missing")
        return { ...answer(found), cursor: found.seq }
      // A failed or cancelled writer may have left no durable answer.
      // Never turn a waiting duplicate into an implicit retry.
      if (prior) throw busy()
      // A replay is a local ledger read. Claim remote authority only for
      // the writer, and keep it in the ledger's authorization chain.
      let executeHandler = runtime.dispatch
      if (assigned) {
        session = assigned.begin({ user, grantId, eventId, input: message })
        executeHandler = session.dispatch
      }
      // One private hop and one terminal effect. The first slot is released
      // before acquiring the second. Neither action can delegate recursively.
      const dispatch = async (endpoint: Endpoint, value: unknown) => {
        authorize()
        auditDispatch(endpoint === source ? 1 : 2)
        const action = await executeHandler(
          { user, plugin: endpoint.plugin, revision: endpoint.revision },
          value,
          combined,
          authorize,
        )
        authorize()
        if (!action || typeof action !== "object" || Array.isArray(action))
          throw unavailable()
        return action as Record<string, unknown>
      }
      const call = await dispatch(source, message)
      if (
        Object.keys(call).length !== 3 ||
        call.binding !== route.binding ||
        call.operation !== route.operation ||
        !matchesWorkerValue(service.request, call.input) ||
        !validReceiptRow(fields, call.input)
      )
        throw unavailable()
      const effect = await dispatch(target, call.input)
      if (
        Object.keys(effect).length !== 2 ||
        effect.effect !== service.effect ||
        !matchesWorkerValue(service.request, effect.row) ||
        !validReceiptRow(fields, effect.row)
      )
        throw unavailable()
      stage("ledger")
      const outcome = await ledger.store(
        source.installation,
        receipt,
        fingerprint,
        effect.row,
      )
      authorize()
      const result = answer(outcome)
      if (!matchesWorkerValue(service.response, result)) throw unavailable()
      return { ...result, cursor: outcome.seq }
    }
    const stopped = Promise.withResolvers<never>()
    const onAbort = () => stopped.reject(busy())
    combined.addEventListener("abort", onAbort, { once: true })
    try {
      // The caller can leave before a queued DB operation settles. Keep
      // charging capacity until that operation has really left the queue.
      const work = run()
        .catch((error: unknown) => {
          // A cancelled caller can leave before SQLite reports a refusal.
          if (error instanceof HttpError && error.code === "plugin_db_full")
            controlResources.refuse(user, "storage")
          throw error
        })
        .finally(() => {
          if (writer) {
            writing.delete(key)
            writer.resolve()
          }
          session?.finish()
          unsubscribe()
          pending.delete(job)
          job.done.resolve()
        })
      return await Promise.race([work, stopped.promise])
    } finally {
      combined.removeEventListener("abort", onAbort)
      clearTimeout(timer)
    }
  }
  async function invoke(
    request: Trigger,
    signal: AbortSignal,
    lookup: boolean,
    timeoutMs: number,
  ) {
    try {
      return await execute(request, signal, lookup, timeoutMs)
    } catch (error) {
      if (
        error instanceof HttpError &&
        (error.code === "worker_input" || error.code === "worker_conflict")
      )
        throw error
      throw busy()
    }
  }
  return {
    isDraining,
    // After the listener has stopped admission, include work whose caller
    // already disconnected while waiting for a queued SQLite operation.
    async settled() {
      await Promise.all([...pending].map((job) => job.done.promise))
    },
    // Fence admission to either end of the chain. Existing deliveries can
    // finish both hops and settle their ledger writes, even on caller abort.
    async drain(
      user: string,
      plugins: string[],
      disconnect: () => Promise<void>,
    ) {
      const keys = plugins.map((p) => keyOf(user, p))
      if (keys.some((k) => draining.has(k))) throw busy()
      for (const key of keys) draining.add(key)
      const timeout = Promise.withResolvers<never>()
      const timer = setTimeout(() => timeout.reject(busy()), 10000)
      try {
        const jobs = [...pending].filter(
          (j) => j.user === user && j.plugins.some((p) => plugins.includes(p)),
        )
        await Promise.race([
          Promise.all(jobs.map((j) => j.done.promise)),
          timeout.promise,
        ])
        clearTimeout(timer)
        await disconnect()
      } finally {
        clearTimeout(timer)
        for (const key of keys) draining.delete(key)
      }
    },
    discover: registry.discover,
    discovery: registry.discovery,
    // Capture authority before reading an untrusted, possibly slow body.
    pin(
      user: string,
      consumer: Endpoint,
      path: string,
      placement: (endpoint: Endpoint) => string | undefined,
    ) {
      runtime.stopped.throwIfAborted()
      const { source, target, check } = registry.resolve(user, consumer, path)
      if (isDraining(user, source.plugin) || isDraining(user, target.plugin))
        throw busy()
      // The body may arrive after a drain and a fresh placement of the
      // same revisions under the same grant. Never transfer that request.
      const epoch = assigned?.epoch()
      const from = placement(source),
        to = placement(target)
      return () => {
        check()
        if (
          assigned?.epoch() !== epoch ||
          placement(source) !== from ||
          placement(target) !== to
        )
          throw busy()
      }
    },
    async deliveries(
      user: string,
      consumer: Endpoint,
      path: string,
      grant: string,
      ownerCheck: () => void,
    ) {
      const { source, target, spec, service, grantId, check } =
        registry.resolve(user, consumer, path)
      if (grantId !== grant) throw unavailable()
      return workerLedger(
        db,
        hub,
        user,
        {
          plugin: target.plugin,
          installation: target.installation,
          spec,
          table: service.table,
        },
        () => {
          runtime.stopped.throwIfAborted()
          ownerCheck()
          check()
        },
      ).deliveries(source.installation)
    },
    bind(choice: Selection) {
      runtime.stopped.throwIfAborted()
      const { id, previous } = registry.bind(choice)
      auditBinding(choice.consumer.revision, choice.provider.revision, id)
      if (previous) cancel(previous)
      return id
    },
    revoke(user: string, id: string) {
      runtime.stopped.throwIfAborted()
      const removed = db.workers.revokeGrant(user, id)
      if (removed) cancel(id)
      return removed
    },
    async deliver(request: Trigger, signal: AbortSignal, timeoutMs = 10000) {
      const result = await invoke(request, signal, false, timeoutMs)
      if (!("receipt" in result)) throw busy()
      return { receipt: result.receipt }
    },
    lookup: (request: Trigger, signal: AbortSignal, timeoutMs = 10000) =>
      invoke(request, signal, true, timeoutMs),
  }
}
