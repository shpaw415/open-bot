import {
  type Db,
  type ObjectReceipt,
  RoomEventConflict,
  WorkerStorageCapacity,
} from "@open-bot/db"
import type { WorkerRef } from "../../../../packages/plugin-kit/src/worker-pilot"
import {
  isRoomClientFrame,
  type RoomServerFrame,
} from "../../../../packages/plugin-kit/src/worker-room"
import { workerAudit } from "./audit"
import type { WorkerPilot } from "./http"
import type { workerObjects } from "./objects"
import { unavailable } from "./placement"
import { controlResources } from "./resources"
import { type RoomAccess, roomAuth } from "./room-auth"
import { roomFeed } from "./room-feed"

type Peer = Pick<
  Bun.ServerWebSocket<unknown>,
  "sendText" | "close" | "terminate" | "getBufferedAmount"
>
export type RoomSocket = {
  kind: "worker-room"
  open: (peer: Peer) => void
  message: (message: string | Uint8Array) => void
  close: () => void
}
type Upgrade = (data: RoomSocket, headers: Record<string, string>) => boolean
type Objects = ReturnType<typeof workerObjects>

function budget(limit: number, perRoom = limit) {
  // Keep any one room below the listener cap. Drop counters together at
  // rollover and retain at most one key per admitted command across churn.
  const rooms = new Map<string, number>()
  let start = performance.now(),
    used = 0
  return (room?: string) => {
    if (performance.now() - start >= 60000) {
      start = performance.now()
      used = 0
      rooms.clear()
    }
    if (used >= limit) return false
    if (room) {
      const count = rooms.get(room) ?? 0
      if (count >= perRoom) return false
      rooms.set(room, count + 1)
    }
    used++
    return true
  }
}

function connection(
  db: Db,
  objects: Objects,
  audit: ReturnType<typeof workerAudit>,
  access: RoomAccess,
  admit: () => boolean,
  remove: (id: string) => void,
) {
  const id = crypto.randomUUID()
  const { scope, period } = access
  const controller = new AbortController()
  const { signal } = controller
  const frames = budget(120),
    commands = budget(60)
  let peer: Peer | undefined,
    expires = performance.now() + 10000,
    pending = 0
  const backlog = () => peer?.getBufferedAmount() ?? 0
  function finish(code?: number) {
    if (signal.aborted) return
    remove(id)
    controller.abort()
    if (!peer || !code) return
    try {
      if (backlog() > 0) peer.terminate()
      else peer.close(code)
    } catch {}
  }
  function check() {
    signal.throwIfAborted()
    try {
      access.check()
      if (performance.now() >= expires) throw unavailable()
    } catch {
      finish(1008)
      throw unavailable()
    }
  }
  function send(frame: RoomServerFrame) {
    check()
    const body = JSON.stringify(frame)
    if (
      !peer ||
      backlog() + Buffer.byteLength(body) > 32768 ||
      peer.sendText(body) <= 0
    ) {
      finish(1013)
      throw unavailable()
    }
  }
  const feed = roomFeed(db, { ...access, check }, send)
  async function receive(message: string | Uint8Array) {
    check()
    if (typeof message !== "string") return finish(1003)
    if (message.length > 1024 || Buffer.byteLength(message) > 1024)
      return finish(1009)
    if (!frames()) {
      controlResources.refuse(scope.user, "sockets")
      return finish(1013)
    }
    let frame: unknown
    try {
      frame = JSON.parse(message)
    } catch {
      return finish(1008)
    }
    if (
      !isRoomClientFrame(frame, access.protocol) ||
      (frame.type === "decrement" && !access.decrement)
    )
      return finish(1008)
    if (frame.type === "resume") {
      if (resuming) return finish(1008)
      resuming = true
      await feed.resume(frame.cursor)
      expires = performance.now() + 45000
      return
    }
    if (!feed.ready()) return finish(1008)
    expires = performance.now() + 45000
    if (frame.type === "ping") return send({ type: "pong" })
    const { eventId, amount } = frame
    if (pending >= 4 || !commands() || !admit()) {
      controlResources.refuse(scope.user, "sockets")
      return send({ type: "error", eventId, code: "retry" })
    }
    pending++
    try {
      const result = await audit.room(
        scope.revision,
        () =>
          objects.command(
            scope,
            scope.room,
            period,
            eventId,
            amount,
            check,
            signal,
            frame.type,
          ),
        frame.type,
      )
      send({ type: "receipt", eventId, sequence: result.sequence })
    } catch (error) {
      if (error instanceof WorkerStorageCapacity)
        controlResources.refuse(scope.user, "storage")
      if (!signal.aborted)
        send({
          type: "error",
          eventId,
          code: error instanceof RoomEventConflict ? "conflict" : "retry",
        })
    } finally {
      pending--
    }
  }
  let resuming = false
  const data: RoomSocket = {
    kind: "worker-room",
    open(ws) {
      if (signal.aborted) return ws.close(1008)
      peer = ws
      try {
        send({
          type: "hello",
          connection: id,
          period,
          revision: scope.revision,
        })
      } catch {
        finish(1013)
      }
    },
    message(message) {
      void receive(message).catch(() => finish(1013))
    },
    close() {
      finish()
    },
  }
  return {
    id,
    data,
    session: access.session,
    finish,
    backlog,
    matches(target: WorkerRef, room: string, grant: string | null) {
      return (
        scope.plugin === target.plugin &&
        scope.revision === target.revision &&
        scope.room === room &&
        period === grant
      )
    },
    valid() {
      try {
        check()
        return true
      } catch {
        return false
      }
    },
    commit(receipt: ObjectReceipt) {
      try {
        feed.commit(receipt)
      } catch {
        finish(1013)
      }
    },
  }
}

// Separate from dashboard presence, event sockets and upstream proxies.
// There is exactly one approved owner and one writer per pilot listener.
export function roomGateway(db: Db, pilot: WorkerPilot, objects: Objects) {
  const audit = pilot.audit ?? workerAudit()
  const clients = new Map<string, ReturnType<typeof connection>>()
  const commands = budget(240, 120),
    starts = budget(120)
  let closed = false
  function sweep() {
    for (const client of clients.values()) client.valid()
  }
  const timer = setInterval(sweep, 1000)
  timer.unref()
  const stopChanges = pilot.service.onChange(sweep)
  const stopCommits = objects.onCommit(({ scope, period }, receipt) => {
    for (const c of clients.values())
      if (c.matches(scope, scope.room, period)) c.commit(receipt)
  })
  function shutdown() {
    if (closed) return
    closed = true
    clearInterval(timer)
    stopChanges()
    stopCommits()
    pilot.service.stopped.removeEventListener("abort", shutdown)
    for (const client of clients.values()) client.finish(1001)
  }
  pilot.service.stopped.addEventListener("abort", shutdown, { once: true })
  function upgrade(req: Request, peer: string | undefined, accept: Upgrade) {
    if (closed) return false
    try {
      const access = roomAuth(
        db,
        pilot,
        req,
        peer,
        (session, scope, period) => {
          const all = [...clients.values()]
          return (
            (all.length < 32 &&
              starts() &&
              all.filter((c) => c.session === session).length < 8 &&
              all.filter((c) => c.matches(scope, scope.room, period)).length <
                16) ||
            controlResources.refuse(scope.user, "sockets")
          )
        },
      )
      const key = `${access.scope.plugin}/${access.scope.room}`
      const client = connection(
        db,
        objects,
        audit,
        access,
        () => commands(key),
        (id) => clients.delete(id),
      )
      clients.set(client.id, client)
      let ok = false
      try {
        access.check()
        ok = accept(client.data, { "sec-websocket-protocol": access.protocol })
        return ok
      } finally {
        if (!ok) client.finish()
      }
    } catch {
      return false
    }
  }
  return {
    upgrade,
    sweep,
    shutdown,
    usage() {
      sweep()
      return {
        sockets: clients.size,
        backlogBytes: [...clients.values()].reduce(
          (sum, c) => sum + c.backlog(),
          0,
        ),
      }
    },
    status(target: WorkerRef, room: string, period: string | null) {
      const connections = [...clients.values()]
        .filter((c) => c.matches(target, room, period) && c.valid())
        .map((c) => ({ id: c.id, backlog: c.backlog() }))
      return { connections }
    },
    disconnect(target: WorkerRef, room: string, period: string, id: string) {
      const client = clients.get(id)
      if (!client || !client.matches(target, room, period) || !client.valid())
        throw unavailable()
      client.finish(4001)
    },
  }
}
