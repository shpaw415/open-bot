import type { Db, ObjectScope } from "@open-bot/db"
import {
  isWorkerSocket,
  ROOM_PATH,
  ROOM_PROTOCOL,
  ROOM_PROTOCOL_V2,
} from "../../../../packages/plugin-kit/src/worker-room"
import { sha256 } from "../passwords"
import type { WorkerPilot } from "./http"
import { unavailable } from "./placement"
import { workerRegistry } from "./registry"

const route = new RegExp(
  `^/api/worker-pilot${ROOM_PATH}/([a-z0-9][a-z0-9-]{1,62})/([A-Za-z0-9_-]{1,64})$`,
)

// Only the dashboard cookie may authenticate this connection. Do not retain
// the request or raw token in the recheck closure.
function handshake(pilot: WorkerPilot, req: Request, peer?: string) {
  const url = new URL(req.url)
  const origin = new URL(pilot.origin)
  const h = req.headers
  const protocol = h.get("sec-websocket-protocol")
  const match = route.exec(url.pathname)
  if (
    !match ||
    !pilot.objects ||
    !pilot.sockets ||
    req.method !== "GET" ||
    !peer ||
    peer !== pilot.proxyIp ||
    origin.protocol !== "https:" ||
    origin.origin !== pilot.origin ||
    h.get("origin") !== pilot.origin ||
    h.get("host") !== origin.host ||
    h.get("x-forwarded-proto") !== "https" ||
    h.get("x-original-uri") !== url.pathname ||
    req.url !== url.origin + url.pathname ||
    h.get("upgrade")?.toLowerCase() !== "websocket" ||
    !/^(?:keep-alive,\s*)?upgrade(?:,\s*keep-alive)?$/i.test(
      h.get("connection") ?? "",
    ) ||
    h.get("sec-websocket-version") !== "13" ||
    !/^[A-Za-z0-9+/]{22}==$/.test(h.get("sec-websocket-key") ?? "") ||
    (protocol !== ROOM_PROTOCOL && protocol !== ROOM_PROTOCOL_V2) ||
    h.has("transfer-encoding") ||
    (h.has("content-length") && h.get("content-length") !== "0") ||
    h.has("authorization") ||
    h.has("proxy-authorization") ||
    Array.from(h.keys()).some((name) => name.startsWith("x-open-bot-"))
  )
    throw unavailable()

  const raw = h.get("cookie") ?? ""
  if (raw.includes(",")) throw unavailable()
  const cookies = raw
    .split(";")
    .map((c) => c.trim())
    .filter((c) => /^ob_session\s*=/.test(c))
  const token = /^ob_session=([A-Za-z0-9_-]{1,128})$/.exec(
    cookies[0] ?? "",
  )?.[1]
  if (!token || cookies.length !== 1) throw unavailable()
  return {
    protocol,
    plugin: match[1],
    room: match[2],
    session: sha256(token),
  } as const
}

export type RoomAccess = ReturnType<typeof roomAuth>

export function roomAuth(
  db: Db,
  pilot: WorkerPilot,
  req: Request,
  peer: string | undefined,
  admit?: (session: string, scope: ObjectScope, period: string) => boolean,
) {
  const { protocol, plugin, room, session } = handshake(pilot, req, peer)
  const { owner: user, service } = pilot
  service.stopped.throwIfAborted()
  const read = () => db.objects.socketAccess(user, plugin, room, session)
  const pin = read()
  const { revision, installation, authority, period, floor, expiresAt } = pin
  const scope: ObjectScope = Object.freeze({
    user,
    plugin,
    revision,
    actor: user,
    room,
  })
  if (admit && !admit(session, scope, period)) throw unavailable()
  const approved = workerRegistry(db, service.image).load(user, scope)
  if (
    approved.installation !== installation ||
    approved.authority !== authority ||
    approved.descriptor.objects[0]?.version !== pin.version ||
    (pin.version === 2 ? ROOM_PROTOCOL_V2 : ROOM_PROTOCOL) !== protocol ||
    approved.descriptor.socket?.protocol !== protocol ||
    !isWorkerSocket(approved.descriptor.socket)
  )
    throw unavailable()

  // Restore changes the deployment authority and the membership period.
  // Cancelling an alarm changes neither and keeps a live connection valid.
  function check() {
    service.stopped.throwIfAborted()
    const now = read()
    if (
      now.sessionId !== pin.sessionId ||
      now.expiresAt !== expiresAt ||
      now.installation !== installation ||
      now.revision !== revision ||
      now.authority !== authority ||
      now.bundle !== pin.bundle ||
      now.period !== period ||
      now.version !== pin.version ||
      now.decrement !== pin.decrement ||
      now.floor !== floor
    )
      throw unavailable()
  }
  check()
  return {
    scope,
    installation,
    authority,
    period,
    floor,
    expiresAt,
    session,
    protocol,
    decrement: pin.version === 2 && !!pin.decrement,
    check,
  }
}
