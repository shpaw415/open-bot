import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import type { EventHub } from "../events"
import { assignedOrderPilot } from "./assigned-orders"
import { missingWorker, type WorkerPilot, workerHttp } from "./http"
import { unavailable } from "./placement"

type Reservation = Parameters<ReturnType<typeof assignedOrderPilot>["reserve"]>

// The controller owns the database and deployment service. Keep one approval,
// broker and loopback upstream together for the lifetime of this exercise.
export function reserveOrderGateway(
  db: Db,
  hub: EventHub,
  {
    service,
    origin,
    owner,
    audit,
  }: Pick<WorkerPilot, "service" | "origin" | "owner" | "audit">,
  request: Reservation[0],
  destinations: Reservation[1],
) {
  const event = structuredClone(request)
  const route = `/worker-hooks/v1/${owner}/${event.consumer.plugin}/orders`
  const pilot = assignedOrderPilot(db, service, owner)
  const http = workerHttp(db, hub, {
    service,
    origin,
    owner,
    proxyIp: "127.0.0.1",
    assignedOrders: pilot,
    audit,
    // Receipt reads need the original approval too, including after a
    // slow upload or a wait behind another delivery.
    checkOrder(input) {
      if (!live() || !isDeepStrictEqual(input, event.input)) throw unavailable()
    },
  })
  const { grants, arm, checkBinding } = pilot.reserve(event, destinations)
  const expiresAt = Math.min(grants.intake.expiresAt, grants.ledger.expiresAt)
  const pending = new Set<Promise<Response>>()
  let approval: (() => boolean) | undefined
  let monitor: ReturnType<typeof setInterval> | undefined
  let server: ReturnType<typeof Bun.serve> | undefined
  let shutdown: Promise<void> | undefined
  let closing: Promise<void> | undefined

  function revoke() {
    clearInterval(monitor)
    shutdown ??= pilot.shutdown()
  }

  function live() {
    if (shutdown) return false
    try {
      if (approval?.() === true && !shutdown && Date.now() < expiresAt) {
        checkBinding()
        return true
      }
    } catch {
      // Losing the operator witness or binding is terminal.
    }
    revoke()
    return false
  }

  function listen(hashes: Parameters<typeof arm>[0], current: () => boolean) {
    if (approval || shutdown) throw unavailable()
    approval = current
    if (!live()) throw unavailable()
    try {
      arm(hashes, live)
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        development: false,
        maxRequestBodySize: 8192,
        idleTimeout: 15,
        error: () => missingWorker(),
        async fetch(req, listener) {
          const url = new URL(req.url)
          if (
            shutdown ||
            req.method !== "POST" ||
            url.pathname !== route ||
            req.headers.get("x-open-bot-event-id") !== event.eventId ||
            !live()
          )
            return missingWorker()
          const response = http(
            req,
            url,
            listener.requestIP(req)?.address,
            () => undefined,
          )
          pending.add(response)
          try {
            return await response
          } finally {
            pending.delete(response)
          }
        },
      })
      // Keep the denied upstream bound until the proxy has been removed.
      monitor = setInterval(live, 250)
      if (!server.port) throw unavailable()
      return server.port
    } catch (error) {
      revoke()
      throw error
    }
  }

  async function stop() {
    revoke()
    await server?.stop(true)
    await Promise.allSettled(pending)
    await shutdown
    await http.settled()
  }

  return {
    grants,
    listen,
    close() {
      closing ??= stop()
      return closing
    },
  }
}
