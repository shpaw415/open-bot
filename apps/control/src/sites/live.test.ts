import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, siteDigest } from "@open-bot/db"
import type { SiteProgram } from "../../../../packages/hosting"
import {
  isRoomServerFrame,
  ROOM_PROTOCOL,
  type RoomServerFrame,
} from "../../../../packages/plugin-kit/src/worker-room"
import { siteBudget } from "./access"
import { type LiveAccess, type LiveSocket, siteLive } from "./live"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

const hostname = "notes.example.org"
function request(
  host = hostname,
  headers: Record<string, string> = {},
  suffix = "",
) {
  return new Request(`https://${host}/live${suffix}`, {
    headers: {
      host,
      origin: `https://${host}`,
      cookie: "__Host-ob_site=session",
      upgrade: "websocket",
      connection: "Upgrade",
      "x-site-sni": host,
      "x-original-uri": "/live",
      "x-forwarded-proto": "https",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      "sec-websocket-protocol": ROOM_PROTOCOL,
      ...headers,
    },
  })
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "site-live-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, "control.sqlite"))
  cleanup.push(() => db.close())
  for (const id of ["alice", "bob"])
    db.createUser({
      id,
      role: "user",
      email: `${id}@invalid`,
      passwordHash: "-",
      createdAt: 1,
      disabled: false,
      mustChangePassword: false,
    })
  const site = db.sites.create("alice", "Live")
  const program: SiteProgram = {
    entry: "./src/worker.ts",
    source: "export function increment() {}",
    routes: [
      { method: "GET", path: "/api/read", handler: "read", access: "member" },
    ],
    database: false,
    live: true,
  }
  const build = db.sites.upload("alice", site, {
    name: "example",
    files: [],
    spaFallback: false,
    program,
    digest: siteDigest("example", false, [], program),
  })
  db.sites.activate("alice", site, 1, build, false)
  db.hosting.viewer("alice", site, 2, "bob", true)
  const calls: number[] = []
  function access(member = "alice", host = hostname): LiveAccess {
    const generation = db.sites.route(site, false)?.generation
    if (generation === undefined) throw Error("Site missing")
    return {
      site,
      build,
      generation,
      member,
      host,
      check() {
        if (db.sites.route(site, false)?.generation !== generation)
          throw Error("Revoked")
      },
      async increment(count, amount) {
        calls.push(count)
        return count + amount
      },
    }
  }
  function gateway() {
    const live = siteLive(db, siteBudget())
    cleanup.push(live.shutdown)
    function open(grant = access()) {
      let socket!: LiveSocket
      const frames: RoomServerFrame[] = []
      const peer = {
        buffered: 0,
        code: 0,
        sendText(body: string) {
          frames.push(JSON.parse(body))
          return body.length
        },
        getBufferedAmount: () => peer.buffered,
        close(code = 1000) {
          peer.code = code
        },
        terminate() {
          peer.code = 1006
        },
      }
      expect(
        live.upgrade(request(grant.host), grant, (data, headers) => {
          expect(headers["sec-websocket-protocol"]).toBe(ROOM_PROTOCOL)
          socket = data
          socket.open(peer)
          return true
        }),
      ).toBeTrue()
      const send = (frame: unknown) => socket.message(JSON.stringify(frame))
      const resume = (cursor: string | null = null) =>
        send({ type: "resume", cursor })
      const increment = (eventId: string, amount = 1) =>
        send({ type: "increment", eventId, amount })
      expect(frames[0]?.type).toBe("hello")
      return { frames, socket, peer, send, resume, increment }
    }
    return { live, open }
  }
  return { db, site, access, calls, gateway, ...gateway() }
}

function projection(frames: RoomServerFrame[]) {
  const frame = frames[1]
  if (frame?.type !== "projection") throw Error("Expected a projection")
  return frame
}

test("only canonical same-origin site upgrades can reserve a connection", () => {
  const { live, access, open } = setup()
  const grant = access()
  const upgrade = (req: Request) => live.upgrade(req, grant, () => true)
  for (const [name, value] of Object.entries({
    origin: "https://editor.example.org",
    host: "editor.example.org",
    cookie: "__Host-ob_site=x; __Host-ob_site=x",
    authorization: "Bearer dashboard",
    "x-open-bot-token": "agent",
    "x-site-sni": "editor.example.org",
    "x-forwarded-proto": "http",
    "x-original-uri": "/live?token=secret",
    "sec-websocket-protocol": "openbot.rooms.v1, arbitrary",
    "sec-websocket-version": "12",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZR==",
    "content-length": "1",
    "transfer-encoding": "chunked",
    connection: "Upgrade, close",
  }))
    expect(upgrade(request(hostname, { [name]: value }))).toBeFalse()
  expect(upgrade(request(hostname, {}, "?room=other"))).toBeFalse()
  for (let i = 0; i < 8; i++)
    expect(live.upgrade(request(), grant, () => false)).toBeFalse()
  const clients = Array.from({ length: 8 }, () => open())
  expect(upgrade(request())).toBeFalse()
  clients[0].socket.close()
  expect(upgrade(request())).toBeTrue()
  live.shutdown()
  expect(clients[1].peer.code).toBe(1001)
  expect(upgrade(request())).toBeFalse()
})

test("the gateway handles replay, deduplication, conflicts and heartbeat without starting another Worker", async () => {
  const { live, open, calls, gateway, access } = setup()
  const first = open()
  first.resume()
  const start = projection(first.frames).cursor
  first.send({ type: "ping" })
  expect(first.frames.at(-1)).toEqual({ type: "pong" })
  expect(calls).toEqual([])
  first.increment("evt", 3)
  first.increment("evt", 3)
  first.increment("evt", 4)
  await Bun.sleep(0)
  expect(first.frames.slice(4)).toMatchObject([
    { type: "batch", sequence: 1, events: [{ type: "count", value: 3 }] },
    { type: "receipt", sequence: 1, eventId: "evt" },
    { type: "receipt", sequence: 1, eventId: "evt" },
    { type: "error", eventId: "evt", code: "conflict" },
  ])
  expect(first.frames.every((frame) => isRoomServerFrame(frame))).toBeTrue()
  live.shutdown()
  const restarted = gateway()
  const same = restarted.open()
  same.resume(start)
  expect(same.frames.slice(1)).toMatchObject([
    { type: "batch", sequence: 1, events: [{ type: "count", value: 3 }] },
    { type: "ready", sequence: 1 },
  ])
  same.increment("evt", 3)
  await Bun.sleep(0)
  expect(same.frames.at(-1)).toEqual({
    type: "receipt",
    sequence: 1,
    eventId: "evt",
  })
  for (const other of [
    restarted.open(access("bob")),
    restarted.open(access("alice", "alias.example.org")),
  ]) {
    other.resume(start)
    expect(projection(other.frames)).toMatchObject({ sequence: 1, count: 3 })
    expect(projection(other.frames).cursor).not.toBe(start)
  }
  expect(calls).toEqual([0])
})

test("serialized writes fan out across aliases and recheck the recipient for each delivery", async () => {
  const { open, access, calls } = setup()
  const a = open(),
    b = open(access("bob", "alias.example.org"))
  let revoked = false
  const observer = open({
    ...access(),
    check() {
      if (revoked) throw Error("Revoked")
    },
  })
  for (const c of [a, b, observer]) c.resume()
  revoked = true
  a.increment("a", 3)
  b.increment("b", 4)
  await Bun.sleep(0)
  expect(calls).toEqual([0, 3])
  for (const c of [a, b]) {
    expect(c.frames.filter((f) => f.type === "batch")).toMatchObject([
      { sequence: 1, events: [{ type: "count", value: 3 }] },
      { sequence: 2, events: [{ type: "count", value: 7 }] },
    ])
  }
  expect(observer.peer.code).toBe(1008)
  expect(observer.frames).toHaveLength(3)
})

test("a revoked in-flight command and queued commands cannot commit, even if the Worker ignores cancellation", async () => {
  const { open, access, live, db, site } = setup()
  const deferred = Promise.withResolvers<number>()
  let signal: AbortSignal | undefined
  const grant = access("bob")
  const b = open({
    ...grant,
    increment(_count, _amount, abort) {
      signal = abort
      return deferred.promise
    },
  })
  b.resume()
  for (let i = 0; i < 5; i++) b.increment(String(i))
  expect(b.frames.at(-1)).toEqual({
    type: "error",
    eventId: "4",
    code: "retry",
  })
  await Bun.sleep(0)
  db.hosting.viewer("alice", site, grant.generation, "bob", false)
  live.sweep()
  expect(signal?.aborted).toBeTrue()
  expect(b.peer.code).toBe(1008)
  deferred.resolve(1)
  await Bun.sleep(0)
  const owner = open()
  owner.resume(projection(b.frames).cursor)
  expect(projection(owner.frames)).toMatchObject({ count: 0, sequence: 0 })
})

test("fail shut on bad frames or backpressure, reject incorrect guest results, and allow a safe retry", async () => {
  const { open, access } = setup()
  const early = open()
  early.increment("early")
  expect(early.peer.code).toBe(1008)
  const invalid = open()
  invalid.resume()
  invalid.send({ type: "increment", eventId: "1", amount: 2, room: "wrong" })
  expect(invalid.peer.code).toBe(1008)
  const slow = open()
  slow.peer.buffered = 32768
  slow.resume()
  expect(slow.peer.code).toBe(1006)
  const broken = open({ ...access(), increment: async () => 99 })
  broken.resume()
  broken.increment("first")
  await Bun.sleep(0)
  expect(broken.frames.at(-1)).toEqual({
    type: "error",
    eventId: "first",
    code: "retry",
  })
  const retry = open()
  retry.resume()
  retry.increment("first")
  await Bun.sleep(0)
  expect(retry.frames.at(-1)).toEqual({
    type: "receipt",
    eventId: "first",
    sequence: 1,
  })
})

test("a replay gap, cursor forgery or renewed membership yields only a current projection", () => {
  const { db, site, open, access } = setup()
  const grant = access("bob")
  const scope = { ...grant, room: "main" as const }
  const initial = open(grant)
  initial.resume()
  const cursor = projection(initial.frames).cursor
  initial.socket.close()
  function fill(start: number, end: number) {
    for (let i = start; i <= end; i++)
      db.sites.commit(scope, String(i), 1, i - 1, i, grant.check)
  }
  fill(1, 128)
  const replay = open(grant)
  replay.resume(cursor)
  expect(replay.frames.filter((f) => f.type === "batch")).toHaveLength(16)
  expect(replay.frames.at(-1)).toEqual({ type: "ready", sequence: 128 })
  expect(replay.frames.every((frame) => isRoomServerFrame(frame))).toBeTrue()
  replay.socket.close()
  fill(129, 129)
  const gap = open(grant)
  gap.resume(cursor)
  const current = projection(gap.frames)
  expect(current).toMatchObject({ count: 129, sequence: 129 })
  gap.socket.close()
  fill(130, 130)
  const tampered = open(grant)
  tampered.resume(
    current.cursor.slice(0, -1) + (current.cursor.endsWith("A") ? "B" : "A"),
  )
  expect(projection(tampered.frames)).toMatchObject({
    count: 130,
    sequence: 130,
  })
  db.hosting.viewer("alice", site, grant.generation, "bob", false)
  db.hosting.viewer("alice", site, grant.generation + 1, "bob", true)
  const renewed = open(access("bob"))
  renewed.resume(current.cursor)
  expect(projection(renewed.frames)).toMatchObject({
    count: 130,
    sequence: 130,
  })
})
