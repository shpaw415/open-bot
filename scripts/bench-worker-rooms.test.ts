// Keep clients outside control's PSS. Pass disposable cookies only over the
// private pipe. The parent owns the listener, SQLite and container cleanup.
import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  image,
  required,
} from "../apps/control/src/workers/fixtures.test-support"
import {
  cookie,
  harness,
} from "../apps/control/src/workers/listener.test-support"
import {
  activate,
  activateOccupancy,
  command,
  connect,
  occupancyPath,
  secondSession,
  v2Headers,
} from "../apps/control/src/workers/room.test-support"
import * as runner from "../apps/control/src/workers/runner"
import { slowWarm, trace } from "./worker-diagnostics"
import { docker, runners, summarize } from "./worker-metrics"
import { requestWake } from "./worker-overlap"

const idleMs = 1000
const sizes = [2, 8, 16]
const target = process.env.BENCH_WORKER_ROOMS
type Setup = {
  v2: boolean
  port: number
  instance: string
  sessions: string[]
  size: number
  overlap: boolean
  paced: boolean
}

async function clients({
  v2,
  port,
  instance,
  sessions,
  size,
  paced,
  overlap,
}: Setup) {
  const open = async () => {
    const peers = Array.from({ length: size }, (_, i) =>
      connect(
        { port },
        sessions[i % 2],
        v2 ? occupancyPath : undefined,
        v2 ? v2Headers : {},
      ),
    )
    await Promise.all(peers.map((p) => p.join()))
    return peers
  }
  async function close(peers: Awaited<ReturnType<typeof open>>) {
    for (const peer of peers) peer.ws.close()
    await Promise.all(peers.map((p) => p.closed))
  }
  async function sample() {
    await Bun.sleep(80)
    const ack = Promise.withResolvers<void>()
    process.once("message", () => ack.resolve())
    process.send?.("sample")
    await ack.promise
  }
  if (!paced) {
    // Record the first group separately from reuse of allocated pages.
    for (let i = 0; i < 5; i++) {
      await sample()
      const peers = await open()
      await sample()
      await close(peers)
    }
  }
  const peers = await open()
  let sequence = 0,
    count = 0,
    peak = 0
  const cold: number[] = [],
    warm: number[] = []
  async function hit(times: number[]) {
    const sender = peers[sequence % size]
    const eventId = `sample-${++sequence}`
    const decrement = v2 && sequence % 2 === 0
    count += decrement ? -1 : 1
    peak = Math.max(count, peak)
    const start = performance.now()
    sender.send({
      ...command,
      eventId,
      type: decrement ? "decrement" : "increment",
    })
    const batches = await Promise.all(peers.map((p) => p.next("batch")))
    const ack = await sender.next("receipt")
    times.push(performance.now() - start)
    expect(ack).toEqual({ type: "receipt", eventId, sequence })
    for (const batch of batches) {
      expect(batch.sequence).toBe(sequence)
      expect(batch.events).toEqual([
        { type: "count", value: count, ...(v2 ? { peak } : {}) },
      ])
    }
  }
  try {
    if (paced) {
      // Span a full minute at just below the 120/room/minute ceiling.
      await hit(cold)
      const start = performance.now()
      for (let i = 1; i <= 124; i++) {
        await Bun.sleep(Math.max(0, start + i * 520 - performance.now()))
        await hit(warm)
      }
      const elapsed = performance.now() - start
      return {
        elapsedMs: Math.round(elapsed),
        messagesPerSecond: (warm.length * 1000) / elapsed,
        warmMs: summarize(warm),
      }
    }
    for (let i = 0; i < 20; i++) {
      const deadline = performance.now() + 10000
      while (runners(instance).length) {
        if (performance.now() > deadline)
          throw Error("Room runner failed to evict")
        await Bun.sleep(100)
      }
      // Include the cold start preceding warm commands 111 and 116.
      if (overlap && i === (size === 2 ? 18 : 19)) await requestWake()
      await hit(cold)
      for (let j = 0; j < 5; j++) await hit(warm)
    }
    return { coldMs: summarize(cold), warmMs: summarize(warm) }
  } finally {
    await close(peers)
  }
}

test.skipIf(target !== "clients")(
  "room benchmark clients",
  async () => {
    if (!process.send) throw Error("Expected benchmark parent")
    const result = await clients(JSON.parse(readFileSync(0, "utf8")))
    console.log(JSON.stringify(result))
  },
  180000,
)

test.skipIf(!target || target === "clients")(
  "isolated room benchmark",
  async () => {
    const paced = target === "paced"
    const size = paced ? 16 : Number(target)
    expect(sizes).toContain(size)
    expect(image).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(docker("image", "inspect", "--format", "{{.Id}}", image)).toBe(image)
    const launches = spyOn(runner, "launch")
    const h = harness(true, { objects: true, sockets: true, idleMs })
    const v2 = process.env.BENCH_ROOM_VERSION === "2"
    const began = performance.now()
    let phase = "setup"
    let warmP95Ms: number | undefined
    let messagesPerSecond: number | undefined
    try {
      if (v2) await activateOccupancy(h)
      else await activate(h)
      launches.mockClear()
      const setup: Setup = {
        overlap: process.env.WORKER_OVERLAP === target,
        v2,
        port: required(h.port),
        instance: h.instance,
        sessions: [cookie, secondSession(h)],
        size,
        paced,
      }
      expect(runners(h.instance)).toHaveLength(0)
      const kib: number[] = []
      phase = "client"
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "test",
          import.meta.path,
          "-t",
          "room benchmark clients",
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            DATA_DIR: h.dir,
            BENCH_WORKER_ROOMS: "clients",
          },
          stdin: Buffer.from(JSON.stringify(setup)),
          stdout: "pipe",
          stderr: "inherit",
          timeout: 190000,
          ipc(message, proc) {
            if (message === "wake" && setup.overlap) {
              void requestWake().then(
                () => proc.send("started"),
                () => proc.send("failed"),
              )
              return
            }
            if (message !== "sample") return
            Bun.gc(true)
            const stat = readFileSync("/proc/self/smaps_rollup", "utf8")
            kib.push(Number(stat.match(/^Pss:\s+(\d+) kB/m)?.[1]))
            proc.send("ok")
          },
        },
      )
      const output = await new Response(child.stdout).text()
      const status = await child.exited
      if (status !== 0) {
        const attempts = h.audit.recent().filter((e) => e.trigger === "room")
        const last = attempts.at(-1)
        if (setup.overlap)
          console.log(
            JSON.stringify({ overlap: attempts.slice(-6).map(trace) }),
          )
        console.error("Room benchmark stopped", {
          size,
          paced,
          attempts: attempts.length,
          starts: launches.mock.calls.length,
          stage: last?.stage,
          elapsedMs: last?.elapsedMs,
          status: last?.status,
          queueMs: last?.queueMs,
          startupMs: last?.startupMs,
          committed: last?.commitMs !== undefined,
          notified: last?.fanoutMs !== undefined,
        })
      }
      expect(status).toBe(0)
      phase = "metrics"
      const result = JSON.parse(
        required(output.split("\n").find((line) => line.startsWith("{"))),
      )
      warmP95Ms = result.warmMs.p95
      messagesPerSecond = result.messagesPerSecond
      expect(result.warmMs.n).toBe(paced ? 124 : 100)
      if (!paced) expect(result.coldMs.n).toBe(20)
      const entries = h.audit.recent().filter((e) => e.trigger === "room")
      if (setup.overlap) {
        const offset = size === 2 ? 108 : 114
        console.log(
          JSON.stringify({
            overlap: entries.slice(offset, offset + 6).map(trace),
          }),
        )
      }
      expect(entries).toHaveLength(paced ? 125 : 120)
      expect(entries.every((e) => e.status === 200)).toBeTrue()
      expect(kib).toHaveLength(paced ? 0 : 10)
      expect(kib.every((n) => Number.isFinite(n) && n > 0)).toBeTrue()
      const empty = kib.filter((_, i) => i % 2 === 0)
      const full = kib.filter((_, i) => i % 2 === 1)
      const memory = paced
        ? {}
        : {
            idleControlMiB: summarize(empty.map((n) => n / 1024)),
            idleRoomMiB: summarize(full.map((n) => n / 1024)),
            addedKiBPerSocket: full.map((n, i) => (n - empty[i]) / size),
          }
      console.log(
        JSON.stringify({
          roomSize: size,
          version: v2 ? 2 : 1,
          paced,
          image,
          idleMs,
          ...memory,
          ...result,
          starts: launches.mock.calls.length,
          startupMs: summarize(
            entries.filter((e) => e.starts).map((e) => e.startupMs),
          ),
          commitMs: summarize(entries.map((e) => required(e.commitMs))),
          fanoutMs: summarize(entries.map((e) => required(e.fanoutMs))),
          queueMs: summarize(entries.map((e) => e.queueMs)),
          desktop: h.wakeCounts(),
        }),
      )
      expect(launches).toHaveBeenCalledTimes(paced ? 1 : 20)
      expect(entries.reduce((n, e) => n + e.starts, 0)).toBe(
        launches.mock.calls.length,
      )
      expect(result.warmMs.p95).toBeLessThan(100)
      if (paced) expect(result.messagesPerSecond).toBeGreaterThanOrEqual(1.9)
      phase = "cleanup"
    } finally {
      const starts = launches.mock.calls.length
      const desktopCalls = Object.values(h.wakeCounts()).reduce(
        (sum, n) => sum + n,
        0,
      )
      launches.mockRestore()
      try {
        await h.cleanup()
        if (phase === "cleanup") phase = "complete"
      } finally {
        if (!process.env.WORKER_OVERLAP) {
          // Keep the last commands even when a client or the timing gate fails.
          const attempts = h.audit.recent().filter((e) => e.trigger === "room")
          console.log(
            JSON.stringify({
              roomTrace: target,
              version: v2 ? 2 : 1,
              attempts: attempts.length,
              starts,
              phase,
              elapsedMs: performance.now() - began,
              desktopCalls,
              warmP95Ms,
              messagesPerSecond,
              entries: attempts.slice(-6).map(trace),
              slow: slowWarm(attempts),
            }),
          )
        }
      }
    }
  },
  210000,
)
