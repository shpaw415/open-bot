import { realpathSync, statSync } from "node:fs"
import type {
  Db,
  ObjectDelivery,
  ObjectReceipt,
  ObjectScope,
  ObjectSnapshot,
} from "@open-bot/db"
import { WorkerStorageCapacity } from "@open-bot/db"
import type { WorkerRef } from "../../../../packages/plugin-kit/src/worker-pilot"
import { auditCommit, auditFanout, queued, stageObserver } from "./audit"
import type { deploymentService } from "./deployments"
import { lockSidecar } from "./lease"
import { digest, objectProposal, unavailable } from "./placement"
import { workerRegistry } from "./registry"
import { controlResources } from "./resources"

function entityQueue() {
  const tails = new Map<string, { done: Promise<void>; size: number }>()
  const sizes = new Map<string, number>()
  let total = 0
  return async function submit<T>(scope: ObjectScope, work: () => Promise<T>) {
    const key = JSON.stringify([scope.user, scope.plugin, scope.room])
    const size = sizes.get(scope.plugin) ?? 0
    const tail = tails.get(key)
    if (total >= 64 || size >= 24 || (tail?.size ?? 0) >= 8) {
      controlResources.refuse(scope.user, "queue")
      throw unavailable()
    }
    const dequeued = queued()
    const turn = tail ?? { done: Promise.resolve(), size: 0 }
    const before = turn.done
    const gate = Promise.withResolvers<void>()
    turn.done = gate.promise
    turn.size++
    tails.set(key, turn)
    sizes.set(scope.plugin, size + 1)
    total++
    try {
      await before
      dequeued()
      return await work()
    } finally {
      total--
      const remaining = (sizes.get(scope.plugin) ?? 1) - 1
      if (remaining) sizes.set(scope.plugin, remaining)
      else sizes.delete(scope.plugin)
      if (!--turn.size) tails.delete(key)
      gate.resolve()
    }
  }
}

export function workerObjects(
  db: Db,
  service: ReturnType<typeof deploymentService>,
  user: string,
) {
  const { stopped } = service
  stopped.throwIfAborted()
  db.objects.assertReady()
  const file = realpathSync(db.objects.path)
  if (statSync(file).nlink !== 1) throw unavailable()
  const { release } = lockSidecar(`${file}.rooms.lock`)
  const registry = workerRegistry(db, service.image)
  const submit = entityQueue()
  const pending = new Set<string>()
  const listeners = new Set<
    (snapshot: ObjectSnapshot, receipt: ObjectReceipt) => void
  >()

  function eligible(target: WorkerRef) {
    stopped.throwIfAborted()
    const owner = db.userById(user)
    if (
      !owner ||
      owner.disabled ||
      owner.mustChangePassword ||
      owner.role !== "admin" ||
      !registry.load(user, target).descriptor.objects.length
    )
      throw unavailable()
  }

  // Bind approval and cancellation to what the owner actually saw. A revoked
  // room and a never-created room both have a null membership period.
  function list(target: WorkerRef) {
    return db.objects
      .list({ user, plugin: target.plugin, revision: target.revision })
      .map(({ generation, alarmGeneration, ...row }) => ({
        ...row,
        approval: digest(
          JSON.stringify([
            generation,
            alarmGeneration,
            row.period,
            row.version,
            row.decrement,
            row.alarms,
          ]),
        ),
      }))
  }
  function roomScope(
    target: WorkerRef,
    room: string,
    period: string | null,
    approval?: string | null,
  ) {
    stopped.throwIfAborted()
    const scope = {
      user,
      plugin: target.plugin,
      revision: target.revision,
      actor: user,
      room,
    }
    const member = list(scope).find((r) => r.room === room)
    if (approval !== undefined && (member?.approval ?? null) !== approval)
      throw unavailable()
    if ((member?.period ?? null) !== period) throw unavailable()
    return scope
  }

  async function invoke(
    snapshot: ObjectSnapshot,
    check: () => void,
    signal: AbortSignal,
  ) {
    const { scope, count, amount, alarm } = snapshot
    const { plugin, revision, room } = scope
    const binding = { user, plugin, revision }
    const authorize = () => {
      signal.throwIfAborted()
      check()
      db.objects.authorize(snapshot)
    }
    authorize()
    // A room grant includes dedicated placement on demand, including after
    // restart. No process is registered for a replay or an idle alarm.
    const placement = service.placement(binding)
    if (placement?.peers.length) throw unavailable()
    if (!placement) service.connect([binding], service.placementKey([binding]))
    const result = await service.dispatch(
      binding,
      snapshot.version === 2
        ? {
            room,
            count,
            amount,
            alarm,
            version: 2,
            peak: snapshot.peak,
            method: snapshot.method,
            alarms: !!snapshot.alarms,
          }
        : { room, count, amount, alarm },
      signal,
      authorize,
    )
    authorize()
    const change = objectProposal(result)
    const stage = stageObserver()
    stage("ledger")
    const began = performance.now()
    const receipt = db.atomic(() => {
      signal.throwIfAborted()
      check()
      return db.objects.commit(snapshot, change)
    })
    const committed = performance.now()
    auditCommit(committed - began)
    // A failed subscriber cannot undo a durable receipt. The next connection
    // catches up from SQLite, including commits made by HTTP and alarms.
    for (const notify of listeners) {
      try {
        notify(snapshot, receipt)
      } catch {}
    }
    auditFanout(performance.now() - committed)
    return receipt
  }

  async function command(
    target: WorkerRef,
    room: string,
    period: string,
    eventId: string,
    amount: number,
    check: () => void,
    signal: AbortSignal,
    method: "increment" | "decrement" = "increment",
  ) {
    check()
    eligible(target)
    const scope = roomScope(target, room, period)
    const deadline = AbortSignal.any([
      stopped,
      signal,
      AbortSignal.timeout(10000),
    ])
    return submit(scope, async () => {
      deadline.throwIfAborted()
      check()
      const next = db.objects.command(scope, eventId, amount, method)
      if ("receipt" in next) {
        roomScope(scope, room, period)
        return next.receipt
      }
      if (next.snapshot.period !== period) throw unavailable()
      return invoke(next.snapshot, check, deadline)
    })
  }

  async function deliver(delivery: ObjectDelivery) {
    if (pending.has(delivery.delivery)) return
    pending.add(delivery.delivery)
    try {
      await submit(delivery, async () => {
        stopped.throwIfAborted()
        const snapshot = db.objects.alarm(delivery)
        try {
          eligible(delivery)
        } catch {
          db.objects.pause(delivery)
          return
        }
        try {
          return await invoke(
            snapshot,
            () => {},
            AbortSignal.any([stopped, AbortSignal.timeout(10000)]),
          )
        } catch (error) {
          if (error instanceof WorkerStorageCapacity)
            controlResources.refuse(user, "storage")
          if (!stopped.aborted) db.objects.fail(delivery)
        }
      })
    } catch (error) {
      if (error instanceof WorkerStorageCapacity)
        controlResources.refuse(user, "storage")
      // A replaced delivery or a full queue needs no write. The next scan
      // will see any still-due alarm. Keep stored content out of logs.
    } finally {
      pending.delete(delivery.delivery)
    }
  }
  async function scan() {
    if (stopped.aborted) return
    await Promise.all(db.objects.due(user).map(deliver))
    if (!stopped.aborted) db.objects.compact()
  }
  const timer = setInterval(() => void scan().catch(() => {}), 1000)
  timer.unref()
  stopped.addEventListener(
    "abort",
    () => {
      clearInterval(timer)
      release()
    },
    { once: true },
  )
  return {
    list,
    roomScope,
    command,
    scan,
    onCommit(
      notify: (snapshot: ObjectSnapshot, receipt: ObjectReceipt) => void,
    ) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
}
