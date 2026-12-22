// Local Linux amd64, Docker with systemd and cgroup v2. No host installation
// or grants. Only these exact reviewed fixture bytes may run in this benchmark.
import { readFileSync } from "node:fs"
import type { Approval } from "../apps/control/src/workers/placement"
import { workerPool } from "../apps/control/src/workers/pool"

const image = process.env.TEST_WORKER_IMAGE
if (!image) throw Error("Set TEST_WORKER_IMAGE to the built image ID")
const shape = { id: "string", amount: "integer" } as const
const members: Approval[] = Object.entries({
  intake: "1bf4828e25a92e86e651c64495c442cc522d49aec6017f84b89c75edf0016697",
  ledger: "41719045d269d294b160fc7f124757cdc3a558dd477ccabf9790b8f6d597303f",
}).map(([installation, digest]) => ({
  account: "bench",
  installation,
  authority: "orders",
  revision: "1",
  trust: "operator-approved-local",
  sharing: "orders",
  input: shape,
  digest,
  entry: "worker.ts",
  source: readFileSync(
    `${import.meta.dir}/../examples/workers/${installation}/worker.ts`,
    "utf8",
  ),
  target:
    installation === "intake"
      ? { binding: "LEDGER", operation: "record", request: shape }
      : { effect: "database.receipt" },
}))

function memory(instance: string) {
  const ps = Bun.spawnSync([
    "docker",
    "ps",
    "-q",
    "--no-trunc",
    "--filter",
    `label=open-bot.worker=${instance}`,
  ])
  const id = ps.stdout.toString().trim()
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Expected one shared container")
  const read = (name: string) =>
    readFileSync(
      `/sys/fs/cgroup/system.slice/docker-${id}.scope/memory.${name}`,
      "utf8",
    )
  const inactive = Number(read("stat").match(/^inactive_file (\d+)$/m)?.[1])
  if (!Number.isFinite(inactive)) throw Error("Expected cgroup v2 memory.stat")
  const cpu = readFileSync(
    `/sys/fs/cgroup/system.slice/docker-${id}.scope/cpu.stat`,
    "utf8",
  )
  return {
    throttledMs: Number(cpu.match(/^throttled_usec (\d+)$/m)?.[1]) / 1000,
    working: (Number(read("current")) - inactive) / 2 ** 20,
    peak: Number(read("peak")) / 2 ** 20,
  }
}

function summarize(values: number[]) {
  values.sort((a, b) => a - b)
  const quantile = (p: number) =>
    Number(values[Math.ceil(values.length * p) - 1].toFixed(2))
  return {
    n: values.length,
    median: quantile(0.5),
    p95: quantile(0.95),
    max: quantile(1),
  }
}

const throttle: number[] = []
const cold: number[] = [],
  warm: number[] = [],
  working: number[] = [],
  peak: number[] = []
const signal = new AbortController().signal
for (let trial = 0; trial < 10; trial++) {
  const instance = `bench-${crypto.randomUUID()}`
  const pool = workerPool(instance, image)
  try {
    const group = pool.register({
      account: "bench",
      group: "orders",
      generation: "1",
      members,
    })
    for (let i = 0; i < 11; i++) {
      const order = { id: `event-${i}`, amount: 10 }
      const start = performance.now()
      const call = await group.invoke("intake", order, signal)
      if (!("input" in call)) throw Error("Missing call")
      const result = await group.invoke("ledger", call.input, signal)
      if (
        !("row" in result) ||
        result.row.id !== order.id ||
        result.row.amount !== order.amount
      )
        throw Error("Wrong receipt proposal")
      const samples = i === 0 ? cold : warm
      samples.push(performance.now() - start)
    }
    await Bun.sleep(250)
    const usage = memory(instance)
    throttle.push(usage.throttledMs)
    working.push(usage.working)
    peak.push(usage.peak)
  } finally {
    await pool.shutdown()
  }
}
console.log(
  JSON.stringify(
    {
      image,
      coldMs: summarize(cold),
      warmMs: summarize(warm),
      workingMiB: summarize(working),
      peakMiB: summarize(peak),
      throttledMs: summarize(throttle),
    },
    null,
    2,
  ),
)
