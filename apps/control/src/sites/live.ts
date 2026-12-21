import { createHmac, timingSafeEqual } from "node:crypto"
import { type Db, SiteEventConflict, type SiteRoomScope } from "@open-bot/db"
import {
  isRoomClientFrame,
  REPLAY_GROUP,
  ROOM_PROTOCOL,
  type RoomServerFrame,
} from "../../../../packages/plugin-kit/src/worker-room"
import { cookieHash, siteBudget, siteCookie } from "./access"

export type LiveAccess = Omit<SiteRoomScope, "room"> & {
  check: () => void
  increment: (
    count: number,
    amount: number,
    signal: AbortSignal,
  ) => Promise<number>
}
type Peer = Pick<
  Bun.ServerWebSocket<unknown>,
  "close" | "terminate" | "sendText" | "getBufferedAmount"
>
export type LiveSocket = {
  open(peer: Peer): void
  message(body: string | Uint8Array): void
  close(): void
}
type Accept = (data: LiveSocket, headers: Record<string, string>) => boolean
type Update = { sequence: number; count: number }

function handshake(req: Request, host: string) {
  const h = req.headers
  const url = new URL(req.url)
  const key = h.get("sec-websocket-key") ?? ""
  return (
    req.method === "GET" &&
    url.pathname === "/live" &&
    req.url === `${url.origin}/live` &&
    h.get("host") === host &&
    h.get("origin") === `https://${host}` &&
    h.get("x-site-sni") === host &&
    h.get("x-forwarded-proto") === "https" &&
    h.get("x-original-uri") === "/live" &&
    h.get("upgrade")?.toLowerCase() === "websocket" &&
    /^(?:keep-alive,\s*)?upgrade(?:,\s*keep-alive)?$/i.test(
      h.get("connection") ?? "",
    ) &&
    h.get("sec-websocket-version") === "13" &&
    /^[A-Za-z0-9+/]{22}==$/.test(key) &&
    Buffer.from(key, "base64").toString("base64") === key &&
    h.get("sec-websocket-protocol") === ROOM_PROTOCOL &&
    !h.has("transfer-encoding") &&
    !h.has("content-encoding") &&
    (!h.has("content-length") || h.get("content-length") === "0") &&
    !h.has("authorization") &&
    !h.has("proxy-authorization") &&
    !Array.from(h.keys()).some((name) => name.startsWith("x-open-bot-")) &&
    !!cookieHash(req, siteCookie)
  )
}

// Only an authorized recipient of a committed position can resume there.
// Membership, route or revision changes force a new projection.
function cursors(scope: SiteRoomScope, secret: string) {
  const { site, host, member, room, build, generation } = scope
  const context = JSON.stringify([
    ROOM_PROTOCOL,
    site,
    host,
    member,
    room,
    build,
    generation,
  ])
  const sign = () => createHmac("sha256", secret).update(context)
  const id = sign().digest("hex").slice(0, 32)
  const period = [
    id.slice(0, 8),
    id.slice(8, 12),
    id.slice(12, 16),
    id.slice(16, 20),
    id.slice(20),
  ].join("-")
  function issue(sequence: number) {
    const position = Buffer.alloc(8)
    position.writeBigUInt64BE(BigInt(sequence))
    return Buffer.concat([position, sign().update(position).digest()]).toString(
      "base64url",
    )
  }
  function read(token: string | null) {
    if (token?.length !== 54) return
    const sequence = Number(Buffer.from(token, "base64url").readBigUInt64BE())
    if (
      Number.isSafeInteger(sequence) &&
      timingSafeEqual(Buffer.from(token), Buffer.from(issue(sequence)))
    )
      return sequence
  }
  return { period, issue, read }
}

function rate(limit: number) {
  let start = performance.now(),
    used = 0
  return () => {
    if (performance.now() - start >= 60000) {
      start = performance.now()
      used = 0
    }
    return ++used <= limit
  }
}

export function siteLive(
  db: Db,
  budget: ReturnType<typeof siteBudget>,
  sent?: (site: string, bytes: number) => void,
) {
  const clients = new Set<ReturnType<typeof connection>>()
  const starts = rate(120),
    siteStarts = siteBudget(60),
    commands = rate(240),
    siteCommands = siteBudget(120)
  const lanes = new Map<string, { tail: Promise<void>; size: number }>()
  let closed = false,
    queued = 0

  // One serialized writer per site across aliases. Charge queued work until
  // it settles even if the originating socket disconnects.
  function enqueue(site: string, run: () => Promise<void>) {
    const lane = lanes.get(site) ?? { tail: Promise.resolve(), size: 0 }
    if (lane.size >= 16 || queued >= 32 || !siteCommands(site) || !commands())
      return false
    lanes.set(site, lane)
    lane.size++
    queued++
    lane.tail = lane.tail.then(run).finally(() => {
      queued--
      if (!--lane.size) lanes.delete(site)
    })
    return true
  }
  function connection(access: LiveAccess) {
    const { site, build, generation, host, member } = access
    const scope: SiteRoomScope = {
      site,
      build,
      generation,
      host,
      member,
      room: "main",
    }
    const cursor = cursors(scope, db.sites.roomKey(scope))
    const frames = rate(120),
      increments = rate(60)
    const controller = new AbortController()
    const { signal } = controller
    let peer: Peer | undefined
    let sequence: number | undefined
    let expires = performance.now() + 10000,
      pending = 0
    function finish(code?: number) {
      if (signal.aborted) return
      controller.abort()
      clients.delete(client)
      if (!peer || !code) return
      try {
        if (peer.getBufferedAmount() > 0) peer.terminate()
        else peer.close(code)
      } catch {}
    }
    function check() {
      signal.throwIfAborted()
      try {
        if (performance.now() >= expires) throw Error("Expired")
        access.check()
      } catch (error) {
        finish(1008)
        throw error
      }
    }
    function send(frame: RoomServerFrame) {
      check()
      const text = JSON.stringify(frame)
      const bytes = Buffer.byteLength(text)
      if (
        !peer ||
        peer.getBufferedAmount() + bytes > 32768 ||
        !budget(site, bytes) ||
        peer.sendText(text) <= 0
      ) {
        finish(1013)
        throw Error("Slow consumer")
      }
      sent?.(site, bytes)
    }
    function batch(rows: Update[]) {
      const next = rows[rows.length - 1].sequence
      if (sequence === undefined || next !== sequence + rows.length)
        throw Error("Sequence gap")
      send({
        type: "batch",
        sequence: next,
        events: rows.map((row) => ({ type: "count", value: row.count })),
        cursor: cursor.issue(next),
      })
      sequence = next
    }
    // The bounded read and replay share one synchronous turn with the
    // handoff to live delivery. No per-client log or Worker is retained.
    function resume(token: string | null) {
      const state = db.sites.room(scope)
      const after = cursor.read(token)
      if (
        after !== undefined &&
        after <= state.sequence &&
        state.sequence - after <= 128
      ) {
        const rows = db.sites.events(scope, after)
        if (
          rows.length === state.sequence - after &&
          rows.every((r, i) => r.sequence === after + i + 1)
        ) {
          sequence = after
          for (let i = 0; i < rows.length; i += REPLAY_GROUP)
            batch(rows.slice(i, i + REPLAY_GROUP))
        }
      }
      if (sequence === undefined) {
        sequence = state.sequence
        send({
          type: "projection",
          sequence,
          count: state.count,
          cursor: cursor.issue(sequence),
        })
      }
      send({ type: "ready", sequence })
    }
    function command(eventId: string, amount: number) {
      const retry = () => send({ type: "error", eventId, code: "retry" })
      if (pending >= 4 || !increments()) return retry()
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)])
      const guard = () => {
        check()
        deadline.throwIfAborted()
      }
      async function run() {
        try {
          guard()
          let receipt = db.sites.receipt(scope, eventId, amount)
          if (!receipt) {
            const state = db.sites.room(scope)
            const count = await access.increment(state.count, amount, deadline)
            guard()
            if (!Number.isSafeInteger(count) || count !== state.count + amount)
              throw Error("Invalid result")
            receipt = db.sites.commit(
              scope,
              eventId,
              amount,
              state.sequence,
              count,
              guard,
            )
            for (const target of clients)
              if (target.site === site) target.publish(receipt)
          }
          send({ type: "receipt", eventId, sequence: receipt.sequence })
        } catch (error) {
          if (!signal.aborted)
            send({
              type: "error",
              eventId,
              code: error instanceof SiteEventConflict ? "conflict" : "retry",
            })
        } finally {
          pending--
        }
      }
      if (!enqueue(site, () => run().catch(() => finish(1013)))) return retry()
      pending++
    }
    const data: LiveSocket = {
      open(ws) {
        if (signal.aborted) return ws.close(1008)
        peer = ws
        try {
          send({
            type: "hello",
            connection: crypto.randomUUID(),
            period: cursor.period,
            revision: build,
          })
        } catch {
          finish(1013)
        }
      },
      message(body) {
        if (typeof body !== "string") return finish(1003)
        if (Buffer.byteLength(body) > 1024) return finish(1009)
        if (!frames()) return finish(1013)
        try {
          check()
          const frame: unknown = JSON.parse(body)
          if (!isRoomClientFrame(frame)) return finish(1008)
          expires = performance.now() + 45000
          if (frame.type === "resume") {
            if (sequence !== undefined) return finish(1008)
            return resume(frame.cursor)
          }
          if (sequence === undefined) return finish(1008)
          if (frame.type === "ping") return send({ type: "pong" })
          command(frame.eventId, frame.amount)
        } catch {
          finish(1008)
        }
      },
      close() {
        finish()
      },
    }
    const client = {
      data,
      site,
      member,
      finish,
      validate() {
        try {
          check()
        } catch {
          finish(1008)
        }
      },
      publish(update: Update) {
        if (sequence === undefined) return
        try {
          batch([update])
        } catch {
          finish(1013)
        }
      },
    }
    return client
  }
  function sweep() {
    for (const client of clients) client.validate()
  }
  const timer = setInterval(sweep, 1000)
  timer.unref()
  return {
    sweep,
    active(site: string) {
      let count = 0
      for (const client of clients) if (client.site === site) count++
      return count
    },
    shutdown() {
      closed = true
      clearInterval(timer)
      for (const client of clients) client.finish(1001)
    },
    upgrade(req: Request, access: LiveAccess, accept: Accept) {
      if (closed || clients.size >= 32) return false
      try {
        if (!handshake(req, access.host)) return false
        const siteClients = [...clients].filter((c) => c.site === access.site)
        if (
          siteClients.length >= 16 ||
          siteClients.filter((c) => c.member === access.member).length >= 8 ||
          !siteStarts(access.site) ||
          !starts()
        )
          return false
        access.check()
        const client = connection(access)
        clients.add(client)
        let accepted = false
        try {
          accepted = accept(client.data, {
            "sec-websocket-protocol": ROOM_PROTOCOL,
          })
          return accepted
        } finally {
          if (!accepted) client.finish()
        }
      } catch {
        return false
      }
    },
  }
}
