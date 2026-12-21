import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { createConnection, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { image, required, user } from "./fixtures.test-support"
import { workerLease } from "./lease"
import { harness, origin } from "./listener.test-support"
import {
  activate,
  command,
  connect,
  type Listener,
  plugin,
  room,
} from "./room.test-support"
import type { CrashFixture } from "./room-recovery-child"
import { reapOrphans } from "./runner"

const options = { objects: true, sockets: true } as const

async function seed(dir: string) {
  const h = harness(true, options)
  try {
    const { target } = await activate(h)
    // Give the child an independent DB file. No open SQLite descriptor in
    // this process should share the child's WAL or participate in recovery.
    const sql = new Database(h.db.objects.path)
    try {
      sql.run("VACUUM INTO ?", [join(dir, "live.sqlite")])
    } finally {
      sql.close()
    }
    return target
  } finally {
    await h.cleanup()
  }
}

async function crash(dir: string) {
  const lease = required(workerLease(dir, true))
  const instance = required(lease.instance)
  lease.release()
  const ready = Promise.withResolvers<number>()
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `${import.meta.dir}/room-recovery-child.ts`,
    ],
    {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DATA_DIR: dir },
      timeout: 30000,
      stderr: "inherit",
      ipc(port) {
        ready.resolve(port)
      },
    },
  )
  try {
    child.send({
      image,
      origin,
      owner: user,
      eventId: command.eventId,
    } satisfies CrashFixture)
    const port = await Promise.race([
      ready.promise,
      child.exited.then(() => {
        throw Error("Control failed before listening")
      }),
    ])
    const client = connect({ port })
    const { initial } = await client.join()
    client.send(command)
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    expect(await client.closed).toBe(1006)
    expect(client.queue).toEqual([])
    return initial.cursor
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await child.exited
    await reapOrphans(instance)
  }
}

test.if(process.env.TEST_WORKER_DOCKER === "1")(
  "SIGKILL after a Supabase commit and before broadcast preserves one mutation, replay and retry",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-deploy-"))
    let next: Listener | undefined
    try {
      const target = await seed(dir)
      const cursor = await crash(dir)
      // Reopen the entire crashed database, including its uncheckpointed WAL.
      next = harness(true, { ...options, snapshot: basename(dir) })
      const client = connect(next)
      await client.next("hello")
      client.send({ type: "resume", cursor })
      expect(await client.next("batch")).toMatchObject({
        sequence: 1,
        events: [{ type: "count", value: 1 }],
      })
      expect((await client.next("ready")).sequence).toBe(1)
      client.send(command)
      expect(await client.next("receipt")).toEqual({
        type: "receipt",
        eventId: command.eventId,
        sequence: 1,
      })
      expect((await next.state()).installed[0].placement).toBeUndefined()
      client.send({ ...command, eventId: "after-crash" })
      expect(await client.next("batch")).toMatchObject({
        sequence: 2,
        events: [{ type: "count", value: 2 }],
      })
      expect((await client.next("receipt")).sequence).toBe(2)
      expect(
        next.db.objects.projection({
          ...target,
          user,
          actor: user,
          room,
        }),
      ).toEqual({ count: 2, sequence: 2 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      await next?.cleanup()
    }
  },
  60000,
)

// Forward the real upgrade and hello, then end the TCP stream between two
// events within the same text frame. Never rely on TCP packet boundaries.
async function interruptReplay(h: Listener, cursor: string) {
  const host = "127.0.0.1"
  let armed = false,
    cut = false
  let buffered = Buffer.alloc(0)
  const sockets = new Set<Socket>()
  const proxy = createServer((downstream) => {
    const upstream = createConnection({ host, port: required(h.port) })
    upstream.setTimeout(2500, () => downstream.destroy())
    sockets.add(upstream)
    sockets.add(downstream)
    upstream.on("error", () => downstream.destroy())
    downstream.on("error", () => upstream.destroy())
    downstream.pipe(upstream)
    upstream.on("data", (chunk) => {
      if (!armed) return downstream.write(chunk)
      buffered = Buffer.concat([
        buffered,
        typeof chunk === "string" ? Buffer.from(chunk) : chunk,
      ])
      const split = buffered.indexOf('},{"type":"count"')
      if (split < 0) return
      cut = true
      downstream.end(buffered.subarray(0, split + 1))
      upstream.destroy()
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject)
      proxy.listen(0, host, resolve)
    })
    const addr = proxy.address()
    if (!addr || typeof addr === "string") throw Error("Missing proxy port")
    const client = connect({ port: addr.port })
    await client.next("hello")
    armed = true
    client.send({ type: "resume", cursor })
    expect(await client.closed).toBe(1006)
    expect(cut).toBeTrue()
    expect(client.queue).toEqual([])
  } finally {
    for (const socket of sockets) socket.destroy()
    proxy.close()
  }
}

test("a truncated multi-event replay delivers no partial batch and resumes once from the preceding cursor", async () => {
  const h = harness(true, options)
  try {
    const { target } = await activate(h)
    const scope = { ...target, user, actor: user, room }
    const first = connect(h)
    const { initial } = await first.join()
    first.ws.close()
    await first.closed
    for (let count = 1; count <= 3; count++) {
      const row = h.db.objects.command(scope, `lost-${count}`, 1)
      if (!("snapshot" in row)) throw Error("Unexpected receipt")
      h.db.objects.commit(row.snapshot, { count, alarmMs: -1 })
    }
    await interruptReplay(h, initial.cursor)
    const next = connect(h)
    await next.next("hello")
    next.send({ type: "resume", cursor: initial.cursor })
    const batch = await next.next("batch")
    expect(batch.sequence).toBe(3)
    expect(batch.events).toEqual(
      [1, 2, 3].map((value) => ({ type: "count", value })),
    )
    expect((await next.next("ready")).sequence).toBe(3)
    const caughtUp = connect(h)
    await caughtUp.next("hello")
    caughtUp.send({ type: "resume", cursor: batch.cursor })
    expect((await caughtUp.next("ready")).sequence).toBe(3)
  } finally {
    await h.cleanup()
  }
})

test("expired replay projects current state and re-enabling a revoked room cannot resume its alarm", async () => {
  const h = harness(true, options)
  try {
    const { target } = await activate(h)
    const scope = { ...target, user, actor: user, room }
    const client = connect(h)
    const { initial } = await client.join()
    client.ws.close()
    await client.closed
    const first = h.db.objects.command(scope, "expired", 1)
    if (!("snapshot" in first)) throw Error("Unexpected receipt")
    h.db.objects.commit(first.snapshot, { count: 1, alarmMs: -1 })
    const sql = new Database(h.db.objects.path)
    try {
      sql.run("UPDATE worker_room_log_v1 SET created_at=0")
    } finally {
      sql.close()
    }
    const second = h.db.objects.command(scope, "new", 1)
    if (!("snapshot" in second)) throw Error("Unexpected receipt")
    h.db.objects.commit(second.snapshot, { count: 2, alarmMs: 60000 })
    expect(() => h.db.objects.replay(scope, 0)).toThrow()
    const next = connect(h)
    await next.next("hello")
    next.send({ type: "resume", cursor: initial.cursor })
    const projection = await next.next("projection")
    expect(projection).toMatchObject({ count: 2, sequence: 2 })
    expect((await next.next("ready")).sequence).toBe(2)
    const due = () => h.db.objects.due(user, Date.now() + 90000)
    expect(due()).toHaveLength(1)
    const stale = h.db.objects.command(scope, "in-flight", 1)
    if (!("snapshot" in stale)) throw Error("Unexpected receipt")
    h.db.objects.revoke(scope)
    expect(due()).toEqual([])
    const paused = await h.service.disable(scope)
    expect(await next.closed).toBe(1008)
    const { id, digest } = required(h.db.workers.bundle(user, plugin, "active"))
    const resumed = await h.service.resume({
      user,
      plugin,
      id,
      digest,
      parent: required(paused?.frameRevision),
      ownerConfirmed: true,
    })
    const current = { ...scope, revision: required(resumed.frameRevision) }
    expect(h.db.objects.list(current)[0]).toMatchObject({
      granted: false,
      alarms: false,
      status: "paused",
    })
    expect(due()).toEqual([])
    expect(await connect(h).closed).toBe(1006)
    h.db.objects.grant(current, false)
    expect(due()).toEqual([])
    expect(() =>
      h.db.objects.commit(stale.snapshot, { count: 3, alarmMs: -1 }),
    ).toThrow()
    const fresh = connect(h)
    await fresh.next("hello")
    fresh.send({ type: "resume", cursor: projection.cursor })
    const state = await fresh.next("projection")
    expect(state).toMatchObject({ count: 2, sequence: 2 })
    expect(state.cursor).not.toBe(projection.cursor)
  } finally {
    await h.cleanup()
  }
})
