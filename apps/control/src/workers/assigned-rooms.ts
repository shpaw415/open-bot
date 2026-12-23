import { isDeepStrictEqual } from "node:util"
import type { Db, ObjectSnapshot } from "@open-bot/db"
import type { WorkerRef } from "../../../../packages/plugin-kit/src/worker-pilot"
import {
  reserveWorkerCall,
  type WorkerTarget,
  workerDigest,
} from "../nodes/worker-grant"
import { runWorkerCall } from "../nodes/worker-session"
import type { deploymentService } from "./deployments"
import { roomInput } from "./objects"
import { digest, type Proposal, unavailable } from "./placement"

type Service = ReturnType<typeof deploymentService>
type Command = {
  target: WorkerRef
  room: string
  period: string
  eventId: string
  amount: number
  method: "increment" | "decrement"
}
type Dispatch = {
  snapshot: ObjectSnapshot
  expiresAt: number
  run(signal: AbortSignal, authorize: () => void): Promise<Proposal>
  check(): void
}
export type AssignedRooms = Pick<
  ReturnType<typeof assignedRoomPilot>,
  "verify" | "epoch" | "claim" | "due"
>

// The owner grants room access through the existing gateway. This separate
// operator approval permits one transfer of a specific SQLite snapshot.
export function assignedRoomPilot(db: Db, service: Service, owner: string) {
  const closing = new AbortController()
  let epoch = 0
  let armed: Dispatch | undefined
  let pending: Promise<Proposal> | undefined
  let reserved: string | undefined

  function prepare(snapshot: ObjectSnapshot, destination: WorkerTarget) {
    const { user, plugin, revision } = snapshot.scope
    if (
      user !== owner ||
      closing.signal.aborted ||
      pending ||
      (reserved && db.placement.activeByGeneration(reserved))
    )
      throw unavailable()
    const target = structuredClone(destination)
    const binding = { user, plugin, revision }
    const placement = service.assignedPlacement(binding)
    const call = {
      image: service.image,
      audience: snapshot.alarm ? "room-reset" : "room-owner",
      placement: { ...placement, generation: digest(JSON.stringify(snapshot)) },
      input: roomInput(snapshot),
    }
    const grant = db.atomic(() => {
      db.objects.authorize(snapshot)
      return reserveWorkerCall(db, call, target, "room")
    })
    const { assignment, expiresAt } = grant
    reserved = assignment.generation
    armed = undefined
    epoch++
    const hash = workerDigest(grant)
    let used = false
    function valid() {
      db.objects.authorize(snapshot)
      if (
        closing.signal.aborted ||
        service.stopped.aborted ||
        reserved !== assignment.generation ||
        service.placement(binding) ||
        service.cleanupPending(user, plugin) ||
        !db.workers.authorized(
          user,
          plugin,
          revision,
          placement.members[0].authority,
        ) ||
        Date.now() >= expiresAt
      )
        throw unavailable()
    }
    function arm(approved: string, current: () => boolean) {
      valid()
      if (
        used ||
        approved !== hash ||
        !isDeepStrictEqual(
          db.placement.activeByGeneration(assignment.generation),
          assignment,
        )
      )
        throw unavailable()
      used = true
      epoch++
      function check() {
        if (current() !== true) throw unavailable()
        valid()
      }
      armed = {
        snapshot,
        expiresAt,
        async run(signal, authorize) {
          const caller = AbortSignal.any([signal, closing.signal])
          pending = runWorkerCall(
            db,
            call,
            grant,
            {
              peer: target.peer,
              digest: hash,
              current() {
                check()
                authorize()
                return true
              },
            },
            caller,
            { kind: "room" },
          )
          try {
            return await pending
          } finally {
            pending = undefined
          }
        },
        check() {
          check()
          if (
            !isDeepStrictEqual(
              db.placement.activeByGeneration(assignment.generation),
              { ...assignment, desired: "stopped", observed: "stopped" },
            )
          )
            throw unavailable()
        },
      }
    }
    return { grant: structuredClone(grant), arm }
  }

  return {
    verify(database: Db, runtime: Service, user: string) {
      if (database !== db || runtime !== service || user !== owner)
        throw unavailable()
    },
    reserve(command: Command, target: WorkerTarget) {
      const { room, eventId, amount, method, period } = command
      if (method !== "increment" && method !== "decrement") throw unavailable()
      const { plugin, revision } = command.target
      const next = db.objects.command(
        { user: owner, actor: owner, plugin, revision, room },
        eventId,
        amount,
        method,
      )
      if ("receipt" in next || next.snapshot.period !== period)
        throw unavailable()
      return prepare(next.snapshot, target)
    },
    reserveAlarm(id: string, target: WorkerTarget) {
      const delivery = db.objects.due(owner).find((d) => d.delivery === id)
      if (!delivery) throw unavailable()
      return prepare(db.objects.alarm(delivery), target)
    },
    epoch: () => epoch,
    due() {
      if (armed && Date.now() < armed.expiresAt) return armed.snapshot.delivery
    },
    claim(snapshot: ObjectSnapshot, expected: number | undefined) {
      if (
        !armed ||
        expected !== epoch ||
        pending ||
        !isDeepStrictEqual(snapshot, armed.snapshot)
      )
        throw unavailable()
      const claim = armed
      armed = undefined
      return claim
    },
    async shutdown() {
      closing.abort()
      armed = undefined
      await pending?.catch(() => {})
    },
  }
}
