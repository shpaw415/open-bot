import type { WorkerRef } from "../../../packages/plugin-kit/src/worker-pilot"
import {
  isRoomServerFrame,
  ROOM_PATH,
  ROOM_PROTOCOL,
  ROOM_PROTOCOL_V2,
  type RoomClientFrame,
  type RoomServerFrame,
} from "../../../packages/plugin-kit/src/worker-room"
import { applyRoomBatches, type RoomState } from "./worker-room"

type Phase = "joining" | "live" | "retrying" | "offline" | "closed"
export type RoomView = {
  phase: Phase
  pending: boolean
  conflict?: boolean
  connection?: string
  count?: number
  peak?: number
}

// One mounted client owns one membership and at most one unconfirmed command.
// Keep the event ID and cursor in memory only. No credential goes into the URL.
export function roomClient(
  target: WorkerRef,
  room: string,
  period: string,
  update: (view: RoomView) => void,
  version: 1 | 2 = 1,
) {
  const protocol = version === 2 ? ROOM_PROTOCOL_V2 : ROOM_PROTOCOL
  let socket: WebSocket | undefined
  let pending:
    | { method: "increment" | "decrement"; eventId: string; at: number }
    | undefined
  let checkpoint: (RoomState & { cursor: string }) | undefined
  let attempts = 0
  let phase: Phase = "offline"
  let connection: string | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setTimeout> | undefined
  let receipt: ReturnType<typeof setTimeout> | undefined

  function publish(next: Phase, conflict = false) {
    phase = next
    update({
      phase,
      pending: !!pending,
      ...(conflict ? { conflict } : {}),
      connection,
      peak: phase === "live" ? checkpoint?.peak : undefined,
      count: phase === "live" ? checkpoint?.count : undefined,
    })
  }
  function close() {
    clearTimeout(timeout)
    clearTimeout(heartbeat)
    clearTimeout(receipt)
    const previous = socket
    socket = undefined
    connection = undefined
    previous?.close()
  }
  function stop() {
    close()
    checkpoint = undefined
    publish("closed")
  }
  function retry() {
    close()
    if (attempts >= 5) return publish("offline")
    publish("retrying")
    timeout = setTimeout(join, 500 * 2 ** attempts++)
  }
  function send(frame: RoomClientFrame) {
    try {
      if (!socket || socket.readyState !== WebSocket.OPEN) return retry()
      socket.send(JSON.stringify(frame))
    } catch {
      retry()
    }
  }
  function submit() {
    if (!pending) return
    // Leave a minute for delivery before the server's 24-hour receipt window.
    const elapsed = Date.now() - pending.at
    if (elapsed < 0 || elapsed >= 86400000 - 60000) return stop()
    receipt = setTimeout(retry, 15000)
    send({ type: pending.method, eventId: pending.eventId, amount: 1 })
  }
  function ping() {
    timeout = setTimeout(retry, 10000)
    send({ type: "ping" })
  }
  function receive(frame: RoomServerFrame) {
    if (!connection) {
      if (
        frame.type !== "hello" ||
        frame.period !== period ||
        frame.revision !== target.revision
      )
        return stop()
      connection = frame.connection
      return send({ type: "resume", cursor: checkpoint?.cursor ?? null })
    }
    switch (frame.type) {
      case "projection": {
        if (phase !== "joining") return stop()
        const { sequence, count, cursor } = frame
        checkpoint = { sequence, count, cursor, peak: frame.peak }
        return
      }
      case "batch": {
        if (!checkpoint) return stop()
        const { sequence, events, cursor } = frame
        if (sequence <= checkpoint.sequence) return
        const next = applyRoomBatches(checkpoint, [{ sequence, events }])
        if (next.sequence !== sequence) return retry()
        checkpoint = { ...next, cursor }
        if (phase === "live") publish("live")
        return
      }
      case "ready":
        if (phase !== "joining" || frame.sequence !== checkpoint?.sequence)
          return stop()
        clearTimeout(timeout)
        heartbeat = setTimeout(ping, 15000)
        publish("live")
        return submit()
      case "receipt":
        if (phase !== "live" || frame.eventId !== pending?.eventId)
          return stop()
        pending = undefined
        clearTimeout(receipt)
        attempts = 0
        return publish("live")
      case "error":
        if (phase !== "live" || frame.eventId !== pending?.eventId)
          return stop()
        if (frame.code === "retry") return retry()
        clearTimeout(receipt)
        pending = undefined
        attempts = 0
        // Two sessions can race to subtract the last occupant. The loser
        // has a definite refusal and can continue from the winning batch.
        if (version === 2) return publish("live", true)
        return stop()
      case "pong":
        if (phase !== "live") return stop()
        clearTimeout(timeout)
        clearTimeout(heartbeat)
        if (!pending) attempts = 0
        heartbeat = setTimeout(ping, 15000)
        return
      default:
        return stop()
    }
  }
  function join() {
    if (socket || phase === "closed") return
    if (phase === "offline") attempts = 0
    publish("joining")
    const valid = /^[a-zA-Z0-9_-]{1,64}$/
    if (!valid.test(target.plugin) || !valid.test(room)) return stop()
    let ws: WebSocket
    try {
      ws = new WebSocket(
        `wss://${window.location.host}/api/worker-pilot${ROOM_PATH}/${target.plugin}/${room}`,
        protocol,
      )
    } catch {
      return stop()
    }
    socket = ws
    timeout = setTimeout(retry, 10000)
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return
      if (
        ws.protocol !== protocol ||
        typeof data !== "string" ||
        data.length > 1024
      )
        return stop()
      let frame: unknown
      try {
        frame = JSON.parse(data)
      } catch {
        return retry()
      }
      if (!isRoomServerFrame(frame, protocol)) return stop()
      receive(frame)
    }
    ws.onclose = ({ code }) => {
      if (socket !== ws) return
      if ([1001, 1006, 1011, 1012, 1013].includes(code)) retry()
      else stop()
    }
  }
  function change(method: "increment" | "decrement") {
    if (phase !== "live" || pending) return
    if (method === "decrement" && (version !== 2 || !checkpoint?.count)) return
    pending = { method, eventId: crypto.randomUUID(), at: Date.now() }
    publish("live")
    submit()
  }
  return {
    join,
    increment: () => change("increment"),
    decrement: () => change("decrement"),
    close,
  }
}
