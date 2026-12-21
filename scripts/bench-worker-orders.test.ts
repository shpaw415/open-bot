// Opt in explicitly. This uses bun:test to share the listener harness and
// enforce the same no-wake assertions as the release suite.
import { expect, test } from "bun:test"
import { readFileSync, statfsSync } from "node:fs"
import { basename } from "node:path"
import {
  image,
  required,
  signal,
  user,
} from "../apps/control/src/workers/fixtures.test-support"
import {
  harness,
  path,
  ref,
} from "../apps/control/src/workers/listener.test-support"
import { slowWarm, trace } from "./worker-diagnostics"
import { docker, runnerMemory, runners, summarize } from "./worker-metrics"
import { requestWake } from "./worker-overlap"

const enabled = process.env.BENCH_WORKER_ORDERS === "1"
const trials = process.env.WORKER_SMOKE === "1" ? 1 : 20
const idleMs = 2000
type Harness = ReturnType<typeof harness>
type Placement = "shared" | "dedicated" | "single"

async function connect(h: Harness, placement: Placement) {
  const current = await h.intake(),
    target = ref(current)
  const provider = required(current.route?.providers[0])
  const grant = required(current.route?.grant).id
  if (placement === "shared")
    await h.run({ op: "share", target, grant, provider })
  else
    for (const member of placement === "single"
      ? [provider]
      : [target, provider])
      await h.run({ op: "dedicate", target: member })
  return provider
}

async function evicted(h: Harness, start: number) {
  while (performance.now() - start < idleMs + 10000) {
    if (runners(h.instance).length === 0) return performance.now() - start
    await Bun.sleep(150)
  }
  throw Error("Runner failed to evict")
}

async function measure(placement: Placement) {
  const samples = {
    coldMs: [] as number[],
    warmMs: [] as number[],
    idlePssMiB: [] as number[],
    idleWorkingMiB: [] as number[],
    evictionMs: [] as number[],
    concurrentMs: [] as number[],
    reopenMs: [] as number[],
    queueMs: [] as number[],
  }
  let h = harness(true, { idleMs })
  let failures = 0
  let phase = "setup"
  let slow: ReturnType<typeof slowWarm> | undefined
  const failed: ReturnType<typeof trace>[] = []
  const count = placement === "dedicated" ? 2 : 1
  try {
    const disk = statfsSync(h.dir)
    const first = await h.activate()
    const { secret } = await h.run({ op: "rotate", target: ref(first) })
    const current = await h.intake()
    await h.run({
      op: "bind",
      target: ref(current),
      provider: required(current.route?.providers[0]),
    })
    let provider = await connect(h, placement)
    const receipts = new Set<string>()
    async function hit(id: string, times: number[]) {
      const order = { id, amount: 2 }
      const start = performance.now()
      if (placement === "single") {
        const proposal = await h.service.dispatch(
          { user, ...provider },
          order,
          signal,
          () => {},
        )
        times.push(performance.now() - start)
        expect(proposal).toEqual({ effect: "database.receipt", row: order })
        return
      }
      const response = await h.send(secret, order, path, {
        "x-open-bot-event-id": id,
      })
      const body = await response.json()
      const elapsed = performance.now() - start
      if (response.status !== 200) {
        failures++
        const recent = h.audit
          .recent()
          .filter((e) => e.trigger === "order" && e.status !== 200)
          .slice(-8)
          .map(trace)
        failed.splice(0, failed.length, ...recent)
        console.error("order failed", placement, id, response.status, recent)
        return
      }
      expect(body.receipt).toMatch(/^[0-9a-f]{64}$/)
      expect(receipts.has(body.receipt)).toBe(false)
      receipts.add(body.receipt)
      times.push(elapsed)
    }
    phase = "trials"
    for (let trial = 0; trial < trials; trial++) {
      expect(runners(h.instance)).toHaveLength(0)
      await hit(`cold-${trial}`, samples.coldMs)
      const ids = runners(h.instance)
      expect(ids).toHaveLength(count)
      for (let i = 0; i < 5; i++)
        await hit(`warm-${trial}-${i}`, samples.warmMs)
      const last = performance.now()
      await Bun.sleep(250)
      expect(runners(h.instance).sort()).toEqual(ids.sort())
      const { working, pss } = runnerMemory(ids)
      samples.idlePssMiB.push(pss)
      samples.idleWorkingMiB.push(working)
      samples.evictionMs.push(await evicted(h, last))
    }
    const stats = h.audit.recent().filter((e) => e.trigger === "order")
    slow = slowWarm(stats)
    const before = h.wakeCounts()
    phase = "restart"
    const previous = h.dir
    await h.cleanup(true)
    let processRestartMs: number | undefined
    let restart = 0
    try {
      if (placement !== "single") {
        const started = Date.now()
        const child = Bun.spawnSync(
          [
            process.execPath,
            "--no-env-file",
            "test",
            import.meta.path,
            "-t",
            "fresh control process",
          ],
          {
            env: {
              PATH: process.env.PATH,
              TMPDIR: process.env.TMPDIR,
              TEST_WORKER_IMAGE: image,
              DATA_DIR: previous,
              WORKER_RESTART: "1",
            },
            stdin: Buffer.from(
              JSON.stringify({
                snapshot: basename(previous),
                placement,
                secret,
              }),
            ),
            timeout: 60000,
          },
        )
        const end = Number(
          child.stdout.toString().match(/^committed (\d+)$/m)?.[1],
        )
        if (child.exitCode !== 0 || !Number.isFinite(end))
          throw Error("Cold control restart failed")
        processRestartMs = end - started
      }
    } finally {
      restart = performance.now()
      h = harness(true, { reopen: previous })
    }
    provider = await connect(h, placement)
    await hit("restart", samples.reopenMs)
    if (samples.reopenMs.length)
      samples.reopenMs[0] = performance.now() - restart
    phase = "burst"
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        hit(`batch-${i}`, samples.concurrentMs),
      ),
    )
    stats.push(...h.audit.recent().filter((e) => e.trigger === "order"))
    phase = "metrics"
    samples.queueMs.push(...stats.map((e) => e.queueMs))
    const writes = stats.filter((e) => e.status === 200)
    const report = {
      placement,
      image,
      trials,
      failures,
      ...(placement === "single" || !writes.length
        ? {}
        : {
            starts: stats.reduce((n, e) => n + e.starts, 0),
            startupMs: summarize(
              stats.filter((e) => e.starts).map((e) => e.startupMs),
            ),
            commitMs: summarize(writes.map((e) => required(e.commitMs))),
            fanoutMs: summarize(writes.map((e) => required(e.fanoutMs))),
          }),
      processRestartMs,
      idleMs,
      freeGiB: Math.floor((disk.bavail * disk.bsize) / 2 ** 30),
      runnersAfterDelivery: count,
      runnersAfterEviction: 0,
      denials: stats.filter((e) => e.status >= 400 && e.status < 500).length,
      maxHandlerDepth: Math.max(0, ...stats.map((e) => e.depth)),
      desktop: before,
      afterReopen: h.wakeCounts(),
      ...Object.fromEntries(
        Object.entries(samples).map(([k, v]) => [
          k,
          v.length ? summarize(v) : null,
        ]),
      ),
    }
    console.log(JSON.stringify(report))
    expect(failures).toBe(0)
    if (placement !== "single") expect(stats).toHaveLength(trials * 6 + 9)
    phase = "complete"
  } finally {
    console.log(
      JSON.stringify({
        orderTrace: placement,
        phase,
        failures,
        slow:
          slow ??
          slowWarm(h.audit.recent().filter((e) => e.trigger === "order")),
        cold: samples.coldMs.length,
        warm: samples.warmMs.length,
        burst: samples.concurrentMs.length,
        warmP95Ms: samples.warmMs.length
          ? summarize(samples.warmMs).p95
          : undefined,
        entries: failed,
      }),
    )
    await h.cleanup()
  }
}

for (const placement of ["shared", "dedicated", "single"] as const)
  test.skipIf(!enabled)(
    `isolated Worker benchmark ${placement}`,
    async () => {
      expect(image).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(docker("image", "inspect", "--format", "{{.Id}}", image)).toBe(
        image,
      )
      await measure(placement)
    },
    480000,
  )

const scenario = process.env.WORKER_OVERLAP
test.skipIf(scenario !== "distinct" && scenario !== "duplicates")(
  "overlap order burst",
  async () => {
    const h = harness(true, { idleMs })
    const distinct = scenario === "distinct"
    const count = distinct ? 8 : 16
    try {
      const first = await h.activate()
      const { secret } = await h.run({ op: "rotate", target: ref(first) })
      const current = await h.intake()
      await h.run({
        op: "bind",
        target: ref(current),
        provider: required(current.route?.providers[0]),
      })
      await connect(h, distinct ? "dedicated" : "shared")
      await requestWake()
      if (distinct) {
        const prewarm = await h.send(secret)
        if (prewarm.status !== 200)
          console.log(
            JSON.stringify({
              overlap: h.audit
                .recent()
                .filter((e) => e.trigger === "order")
                .map(trace),
            }),
          )
        expect(prewarm.status).toBe(200)
      }
      const responses = await Promise.all(
        Array.from({ length: count }, (_, i) => {
          const id = `batch-${i}`
          return distinct
            ? h.send(secret, { id, amount: 2 }, path, {
                "x-open-bot-event-id": id,
              })
            : h.send(secret)
        }),
      )
      const entries = h.audit.recent().filter((e) => e.trigger === "order")
      const overlap = entries.slice(-count).map(trace)
      console.log(JSON.stringify({ overlap }))
      expect(entries).toHaveLength(count + Number(distinct))
      if (responses.some((r) => r.status !== 200))
        console.error("Overlap order failed", overlap)
      const receipts = new Set<string>()
      for (const response of responses) {
        expect(response.status).toBe(200)
        const { receipt } = await response.json()
        expect(receipt).toMatch(/^[0-9a-f]{64}$/)
        receipts.add(receipt)
      }
      expect(receipts.size).toBe(distinct ? 8 : 1)
    } finally {
      await h.cleanup()
    }
  },
  30000,
)

// Boot a new Bun process from an offline copy. The parent sends the synthetic
// credential through a private pipe. Include module loading and reapproval.
test.skipIf(process.env.WORKER_RESTART !== "1")(
  "fresh control process",
  async () => {
    const { snapshot, placement, secret } = JSON.parse(readFileSync(0, "utf8"))
    if (!snapshot || !["dedicated", "shared"].includes(placement))
      throw Error("Invalid restart")
    const h = harness(true, { snapshot })
    try {
      expect((await h.intake()).placement).toBeUndefined()
      await connect(h, placement)
      const response = await h.send(
        secret,
        { id: "after-boot", amount: 2 },
        path,
        { "x-open-bot-event-id": "after-boot" },
      )
      expect(response.status).toBe(200)
      expect((await response.json()).receipt).toMatch(/^[a-f0-9]{64}$/)
      console.log("committed", Date.now())
    } finally {
      await h.cleanup()
    }
  },
  45000,
)
