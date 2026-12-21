import { closeSync, constants, openSync, realpathSync, statSync } from "node:fs"
import type {
  Db,
  ObjectDelivery,
  ObjectReceipt,
  ObjectScope,
  ObjectSnapshot,
} from "@open-bot/db"
import type { WorkerRef } from "../../../../packages/plugin-kit/src/worker-pilot"
import { queued } from "./audit"
import type { deploymentService } from "./deployments"
import { digest, objectProposal, unavailable } from "./placement"
import { workerRegistry } from "./registry"

// Linux flock is held by the open file description shared with the child.
// Keep the sidecar in the private database directory and never unlink it.
// Closing an extra descriptor on SQLite itself could drop SQLite's POSIX locks.
function takeWriter(path: string) {
  const file = realpathSync(path)
  if (statSync(file).nlink !== 1) throw unavailable()
  const fd = openSync(
    `${file}.rooms.lock`,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    const lock = Bun.spawnSync(["/usr/bin/flock", "-n", "0"], {
      stdin: fd,
      stdout: "ignore",
      stderr: "ignore",
    })
    if (lock.exitCode !== 0) throw unavailable()
    return () => closeSync(fd)
  } catch {
    closeSync(fd)
    throw unavailable()
  }
}

function entityQueue() {
  const tails = new Map<string, { done: Promise<void>; size: number }>()
  const sizes = new Map<string, number>()
  let total = 0
  return async function submit<T>(scope: ObjectScope, work: () => Promise<T>) {
    const key = JSON.stringify([scope.user, scope.plugin, scope.room])
    const size = sizes.get(scope.plugin) ?? 0
    const tail = tails.get(key)
    if (total >= 64 || size >= 24 || (tail?.size ?? 0) >= 8) throw unavailable()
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
  const release = takeWriter(db.objects.path)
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
          JSON.stringify([generation, alarmGeneration, row.period]),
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
      { room, count, amount, alarm },
      signal,
      authorize,
    )
    authorize()
    const change = objectProposal(result)
    const receipt = db.atomic(() => {
      signal.throwIfAborted()
      check()
      return db.objects.commit(snapshot, change)
    })
    // A failed subscriber cannot undo a durable receipt. The next connection
    // catches up from SQLite, including commits made by HTTP and alarms.
    for (const notify of listeners) {
      try {
        notify(snapshot, receipt)
      } catch {}
    }
    return receipt
  }

  async function increment(
    target: WorkerRef,
    room: string,
    period: string,
    eventId: string,
    amount: number,
    check: () => void,
    signal: AbortSignal,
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
      const next = db.objects.command(scope, eventId, amount)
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
        } catch {
          if (!stopped.aborted) db.objects.fail(delivery)
        }
      })
    } catch {
      // A replaced delivery or a full queue needs no write. The next scan
      // will see any still-due alarm. Keep stored content out of logs.
    } finally {
      pending.delete(delivery.delivery)
    }
  }
  async function scan() {
    if (stopped.aborted) return
    await Promise.all(db.objects.due(user).map(deliver))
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
    increment,
    scan,
    onCommit(
      notify: (snapshot: ObjectSnapshot, receipt: ObjectReceipt) => void,
    ) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
}
