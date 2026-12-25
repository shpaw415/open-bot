import { timingSafeEqual } from "node:crypto"
import {
  type Db,
  RoomLogCapacity,
  type User,
  WorkerStorageCapacity,
} from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import type { EventHub } from "../events"
import { HttpError } from "../http-error"
import type { AssignedOrders } from "./assigned-orders"
import type { AssignedRooms } from "./assigned-rooms"
import { workerAudit } from "./audit"
import { workerBroker } from "./broker"
import type { deploymentService } from "./deployments"
import { workerObjects } from "./objects"
import { workerOwner } from "./owner"
import { digest, unavailable } from "./placement"
import { controlResources } from "./resources"
import { roomGateway } from "./room-gateway"

// Only an isolated listener may opt in before the release verification stage.
// The trusted TLS proxy must replace forwarded headers and retain the Host.
export type WorkerPilot = {
  assignedOrders?: AssignedOrders
  checkOrder?: (input: unknown) => void
  assignedRooms?: AssignedRooms
  objects?: true
  sockets?: true
  audit?: ReturnType<typeof workerAudit>
  owner: string
  origin: string
  proxyIp: string
  service: ReturnType<typeof deploymentService>
}
function reply(
  status: number,
  body: unknown = { error: "unavailable" },
  headers: Record<string, string> = {},
) {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  })
}
const reserved = /^\/(?:worker-hooks|api\/worker-pilot)(?:[/%?#\\]|$)/
const rawTarget = (href: string) =>
  href.slice(href.indexOf("/", href.indexOf("://") + 3))
// Bun can normalize dot segments before fetch sees the request. The pilot
// TLS proxy overwrites X-Original-URI with the unmodified request target.
export const isWorkerPath = (req: Request, url: URL, pilot: boolean) =>
  reserved.test(url.pathname) ||
  reserved.test(rawTarget(req.url)) ||
  req.headers.has("x-open-bot-worker-secret") ||
  (pilot && reserved.test(req.headers.get("x-original-uri") ?? ""))
export const missingWorker = () => reply(404, { error: "not found" })
function rate(limit: number) {
  let start = performance.now(),
    count = 0
  return () => {
    if (performance.now() - start >= 60000) {
      count = 0
      start = performance.now()
    }
    return ++count <= limit
  }
}
const limited = () =>
  reply(429, { error: "rate limited" }, { "retry-after": "60" })
function alternate(req: Request) {
  return (
    req.headers.has("authorization") ||
    Array.from(req.headers.keys()).some(
      (h) =>
        h.startsWith("x-open-bot-") &&
        h !== "x-open-bot-worker-secret" &&
        h !== "x-open-bot-event-id",
    )
  )
}
function decodeBody(bytes: Uint8Array) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    throw new HttpError(400, "Invalid JSON", "invalid_json")
  }
}

async function json(req: Request, limit = 8192) {
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      req.headers.get("content-type") ?? "",
    ) ||
    req.headers.has("content-encoding")
  )
    throw new HttpError(415, "Unsupported type", "content_type")
  const bytes = await readBoundedBytes(
    req,
    limit,
    undefined,
    undefined,
    AbortSignal.any([req.signal, AbortSignal.timeout(5000)]),
  )
  const body = decodeBody(bytes)
  if (
    bytes.byteLength > 8192 &&
    !(
      (body?.action?.op === "inspect" || body?.action?.op === "stage") &&
      body.action.source?.upload
    )
  )
    throw new HttpError(413, "Worker request too large", "body_limit")
  return body
}

export function workerHttp(db: Db, hub: EventHub, pilot: WorkerPilot) {
  const { owner, origin, service, proxyIp } = pilot
  const base = new URL(origin)
  if (
    base.protocol !== "https:" ||
    base.origin !== origin ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(owner) ||
    !proxyIp
  )
    throw unavailable()
  const audit = pilot.audit ?? workerAudit()
  pilot.assignedOrders?.verify(db, service, owner)
  const broker = workerBroker(db, service, hub, pilot.assignedOrders)
  if ((pilot.sockets || pilot.assignedRooms) && !pilot.objects)
    throw unavailable()
  const objects =
    pilot.objects && workerObjects(db, service, owner, pilot.assignedRooms)
  const rooms =
    pilot.sockets && objects
      ? roomGateway(db, { ...pilot, audit }, objects)
      : undefined
  const dashboard = workerOwner(db, service, broker, owner, objects, rooms)
  function refused(reason: "http" | "storage") {
    controlResources.refuse(owner, reason)
    return limited()
  }
  const admit = rate(120),
    manage = rate(120)
  const eligible = (u?: User | null) =>
    !service.stopped.aborted &&
    u?.id === owner &&
    u.role === "admin" &&
    !u.disabled &&
    !u.mustChangePassword
  const handle = async (
    req: Request,
    url: URL,
    peer: string | undefined,
    session: () => User | null | undefined,
  ) => {
    const management = url.pathname === "/api/worker-pilot"
    try {
      const rawPath = rawTarget(req.url)
      if (
        rawPath !== url.pathname ||
        req.headers.get("x-original-uri") !== url.pathname ||
        peer !== proxyIp ||
        req.headers.get("x-forwarded-proto") !== "https" ||
        req.headers.get("host") !== base.host ||
        req.headers.has("upgrade") ||
        req.url.includes("?") ||
        req.url.includes("#") ||
        url.username ||
        url.password ||
        alternate(req)
      )
        return missingWorker()
      if (management) {
        if (
          req.headers.has("x-open-bot-worker-secret") ||
          req.headers.has("x-open-bot-event-id") ||
          !eligible(session())
        )
          return missingWorker()
        if (req.headers.has("origin") && req.headers.get("origin") !== origin)
          return reply(403)
        if (!manage()) return refused("http")
        if (req.method === "GET") return reply(200, dashboard.overview())
        if (req.method !== "POST") return reply(405, {}, { allow: "GET, POST" })
        if (csrfErrorForCookieMutation(req, url, origin)) return reply(403)
        const roomEpoch = pilot.assignedRooms?.epoch()
        const body = await json(req, 512 * 1024)
        if (
          !body ||
          body.confirmed !== true ||
          !body.action ||
          Object.keys(body).length !== 2
        )
          return reply(400)
        if (
          (body.action.op === "increment" || body.action.op === "decrement") &&
          roomEpoch !== pilot.assignedRooms?.epoch()
        )
          throw unavailable()
        const check = () => {
          if (!eligible(session())) throw unavailable()
        }
        const result = await dashboard.command(body.action, check, req.signal)
        if (body.action.op === "grantRoom" || body.action.op === "revokeRoom")
          rooms?.sweep()
        check()
        return reply(200, result)
      }
      const match =
        /^\/worker-hooks\/v1\/([a-zA-Z0-9_-]{1,128})\/([a-z0-9][a-z0-9-]{1,62})(\/[a-z][a-z0-9-]{0,62})$/.exec(
          url.pathname,
        )
      const secret = req.headers.get("x-open-bot-worker-secret")
      if (
        !match ||
        match[1] !== owner ||
        req.headers.has("cookie") ||
        !secret ||
        !/^[a-f0-9]{64}$/.test(secret)
      )
        return missingWorker()
      const plugin = match[2],
        path = match[3]
      const row = db.installedPlugin(owner, plugin)
      const d = row?.applied.worker && db.workers.deployment(row.id)
      if (
        !row?.enabled ||
        row.applied.worker?.trigger?.path !== path ||
        !row.frameRevision ||
        !d?.endpointDigest ||
        !d.authority ||
        !eligible(db.userById(owner)) ||
        d.revision !== row.frameRevision ||
        !timingSafeEqual(
          Buffer.from(d.endpointDigest),
          Buffer.from(digest(secret)),
        )
      )
        return missingWorker()
      if (req.method !== "POST") return reply(405, {}, { allow: "POST" })
      if (!admit()) return refused("http")
      const deadline = performance.now() + 10000
      const consumer = { plugin, revision: row.frameRevision }
      const pinned = broker.pin(
        owner,
        consumer,
        path,
        ({ plugin, revision }) =>
          service.placement({ user: owner, plugin, revision })?.id,
      )
      const input = await json(req)
      const ingressCheck = () => {
        pilot.checkOrder?.(input)
        if (!eligible(db.userById(owner))) throw unavailable()
        pinned()
      }
      const eventId = req.headers.get("x-open-bot-event-id") ?? ""
      // The bearer is only a host verifier. Refuse accidental copies in
      // user-controlled fields, even when encoded with JSON escapes.
      if (
        eventId.includes(secret) ||
        (input &&
          typeof input === "object" &&
          Object.values(input).some(
            (value) => typeof value === "string" && value.includes(secret),
          ))
      )
        throw new HttpError(400, "Invalid Worker event", "worker_input")
      ingressCheck()
      const result = await broker.deliver(
        {
          user: owner,
          consumer,
          path,
          eventId,
          input,
          ingressCheck,
        },
        req.signal,
        deadline - performance.now(),
      )
      return reply(200, result)
    } catch (error) {
      if (error instanceof RoomLogCapacity) return refused("storage")
      if (error instanceof WorkerStorageCapacity)
        controlResources.refuse(owner, "storage")
      if (
        error instanceof HttpError &&
        [400, 409, 413, 415].includes(error.status)
      )
        return reply(error.status, { error: error.code })
      return management
        ? reply(409, { error: "Worker state changed or unavailable" })
        : reply(503, { error: "unavailable" }, { "retry-after": "1" })
    }
  }
  const http = (...args: Parameters<typeof handle>) =>
    audit.record(args[1].pathname === "/api/worker-pilot", () =>
      handle(...args),
    )
  return Object.assign(http, { rooms, settled: broker.settled })
}
