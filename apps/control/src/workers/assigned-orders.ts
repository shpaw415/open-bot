import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import {
  reserveWorkerCall,
  type WorkerTarget,
  workerDigest,
} from "../nodes/worker-grant"
import { runWorkerCall } from "../nodes/worker-session"
import { validReceiptRow } from "../plugin-db-engine"
import { validEventId } from "./broker"
import type { deploymentService } from "./deployments"
import { digest, unavailable } from "./placement"
import { type Endpoint, workerRegistry } from "./registry"

type Service = ReturnType<typeof deploymentService>
type Event = { user: string; grantId: string; eventId: string; input: unknown }
type Pair<T> = { intake: T; ledger: T }
type Session = {
  check(): void
  dispatch: Service["dispatch"]
  finish(): void
}
export type AssignedOrders = Pick<
  ReturnType<typeof assignedOrderPilot>,
  "verify" | "epoch" | "begin"
>

// Trusted operator API for the isolated orders listener. The bearer stays
// with HTTP ingress. Neither handler receives the event ID or the grant.
export function assignedOrderPilot(db: Db, service: Service, owner: string) {
  const registry = workerRegistry(db, service.image)
  const closed = new AbortController()
  let version = 0
  let armed: { event: Event; start(): Session } | undefined
  let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined

  function checkOwner() {
    const account = db.userById(owner)
    if (
      closed.signal.aborted ||
      service.stopped.aborted ||
      !account ||
      account.disabled ||
      account.mustChangePassword ||
      account.role !== "admin"
    )
      throw unavailable()
  }

  function reserve(
    request: {
      user: string
      consumer: Endpoint
      eventId: string
      input: unknown
    },
    destinations: Pair<WorkerTarget>,
  ) {
    const { user, consumer, eventId, input } = structuredClone(request)
    const nodes = structuredClone(destinations)
    if (
      user !== owner ||
      pending ||
      !validEventId(eventId) ||
      !validReceiptRow(undefined, input) ||
      nodes.intake.peer.identity === nodes.ledger.peer.identity
    )
      throw unavailable()
    const { source, target, grantId, check, fields } = registry.resolve(
      user,
      consumer,
      "/orders",
    )
    const credential = db.workers.deployment(
      source.installation,
    )?.endpointDigest
    if (fields || !credential) throw unavailable()
    function checkBinding() {
      checkOwner()
      check()
      if (
        db.workers.deployment(source.installation)?.endpointDigest !==
        credential
      )
        throw unavailable()
    }
    const event = { user, grantId, eventId, input }
    const scope = digest(
      JSON.stringify([crypto.randomUUID(), grantId, eventId]),
    )
    function prepare(endpoint: Endpoint, role: keyof Pair<unknown>) {
      const binding = {
        user,
        plugin: endpoint.plugin,
        revision: endpoint.revision,
      }
      const placement = service.assignedPlacement(binding)
      const call = {
        image: service.image,
        input,
        audience: `orders-${role}`,
        placement: { ...placement, generation: scope },
      }
      const grant = reserveWorkerCall(db, call, nodes[role])
      return {
        call,
        binding,
        grant,
        peer: nodes[role].peer,
        hash: workerDigest(grant),
      }
    }
    // Either both independent reservations fit, or neither is visible.
    const hops = db.atomic(() => {
      checkBinding()
      return [prepare(source, "intake"), prepare(target, "ledger")] as const
    })
    let approval = ++version
    armed = undefined
    let used = false
    function validate(completed: number, running: boolean) {
      checkBinding()
      if (version !== approval) throw unavailable()
      for (const [i, { binding, grant }] of hops.entries()) {
        if (
          service.placement(binding) ||
          service.cleanupPending(user, binding.plugin) ||
          Date.now() >= grant.expiresAt
        )
          throw unavailable()
        // runWorkerCall fences the in-flight row through each transition.
        if (running && i === completed) continue
        const row = grant.assignment
        const expected =
          i < completed
            ? { ...row, desired: "stopped", observed: "stopped" }
            : row
        if (
          !isDeepStrictEqual(
            db.placement.activeByGeneration(row.generation),
            expected,
          )
        )
          throw unavailable()
      }
    }
    function arm(hashes: Pair<string>, current: () => boolean) {
      if (
        used ||
        hashes.intake !== hops[0].hash ||
        hashes.ledger !== hops[1].hash
      )
        throw unavailable()
      validate(0, false)
      used = true
      approval = ++version
      armed = { event, start: () => start(current) }
    }

    function start(current: () => boolean): Session {
      let completed = 0
      let running = false
      const done = Promise.withResolvers<void>()
      pending = done
      function allowed() {
        if (pending !== done || current() !== true) throw unavailable()
        validate(completed, running)
      }
      return {
        check: allowed,
        async dispatch(binding, value, signal, authorize) {
          const hop = hops[completed]
          if (
            running ||
            !hop ||
            !isDeepStrictEqual(binding, hop.binding) ||
            !isDeepStrictEqual(value, input)
          )
            throw unavailable()
          authorize()
          running = true
          try {
            const proposal = await runWorkerCall(
              db,
              hop.call,
              hop.grant,
              {
                peer: hop.peer,
                digest: hop.hash,
                current() {
                  authorize()
                  return true
                },
              },
              AbortSignal.any([signal, closed.signal]),
            )
            completed++
            return proposal
          } finally {
            running = false
          }
        },
        finish() {
          pending = undefined
          done.resolve()
        },
      }
    }
    return {
      grants: structuredClone({ intake: hops[0].grant, ledger: hops[1].grant }),
      arm,
      checkBinding,
    }
  }

  return {
    reserve,
    verify(database: Db, runtime: unknown, account: string) {
      if (database !== db || runtime !== service || account !== owner)
        throw unavailable()
    },
    epoch: () => version,
    begin(event: Event) {
      if (
        closed.signal.aborted ||
        pending ||
        !armed ||
        !isDeepStrictEqual(event, armed.event)
      )
        throw unavailable()
      const claim = armed
      armed = undefined
      return claim.start()
    },
    async shutdown() {
      closed.abort()
      armed = undefined
      await pending?.promise
    },
  }
}
