// Standalone pilot verifier. No production flags, project environment file,
// build, pull, update or deployment. Run the timing legs sequentially.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type DesktopReport,
  type OrderReport,
  workerGates,
} from "./worker-gates"

const bench = process.argv[2] === "--benchmark"
if (process.argv.length !== (bench ? 3 : 2))
  throw Error("Expected no options or --benchmark")
const image = process.env.TEST_WORKER_IMAGE
if (!image || !/^sha256:[a-f0-9]{64}$/.test(image))
  throw Error("Set TEST_WORKER_IMAGE to the reviewed local image ID")
const root = join(import.meta.dir, "..")
const dir = mkdtempSync(join(tmpdir(), "ob-verify-workers-"))
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TEST_WORKER_IMAGE: image,
  DATA_DIR: dir,
}
async function run(args: string[], options: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd: root,
    env: { ...env, ...options },
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = await new Response(child.stdout).text()
  process.stdout.write(output)
  if ((await child.exited) !== 0) throw Error("Worker verification step failed")
  return output
}
try {
  const local = Bun.spawnSync(
    ["docker", "image", "inspect", "-f", "{{.Id}}", image],
    { env, timeout: 15000 },
  )
  if (local.exitCode !== 0 || local.stdout.toString().trim() !== image)
    throw Error("Reviewed Worker image unavailable")
  if (bench) {
    const desktop = JSON.parse(
      await run(["scripts/bench-worker-desktop.ts"]),
    ) as DesktopReport
    const output = await run(
      [
        "test",
        "scripts/bench-worker-orders.test.ts",
        "-t",
        "isolated Worker benchmark",
      ],
      { BENCH_WORKER_ORDERS: "1" },
    )
    const orders = output
      .split("\n")
      .filter((line) => line.startsWith('{"placement":'))
      .map((line) => JSON.parse(line) as OrderReport)
    const gates = workerGates(desktop, orders)
    console.log(JSON.stringify({ gates }))
    if (Object.values(gates).includes(false)) process.exitCode = 1
  } else {
    await run(
      [
        "test",
        "--timeout",
        "60000",
        "apps/control/src/workers",
        "apps/control/src/worker-contract.test.ts",
      ],
      { TEST_WORKER_DOCKER: "1" },
    )
    await run(["scripts/bench-worker-desktop.ts", "--verify"])
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
