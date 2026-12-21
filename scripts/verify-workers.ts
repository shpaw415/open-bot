// Standalone pilot verifier. No production flags, project environment file,
// build, pull, update or deployment. Run the timing legs sequentially.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifyE2E } from "./worker-e2e/verify"
import {
  checkRoomReport,
  type DesktopReport,
  type OrderReport,
  workerGates,
} from "./worker-gates"
import { diskPressure } from "./worker-pressure"

const mode = process.argv[2]
const pressure = process.argv[3] === "--pressure"
if (
  (mode === "--e2e" && pressure) ||
  process.argv.length > (pressure ? 4 : 3) ||
  (mode !== undefined &&
    !["--benchmark", "--rooms", "--rooms-v2", "--isolation", "--e2e"].includes(
      mode,
    ))
)
  throw Error(
    "Expected no options, --e2e, --benchmark, --rooms, --rooms-v2 or --isolation, with optional --pressure for timings",
  )
const image = process.env.TEST_WORKER_IMAGE
if (!image || !/^sha256:[a-f0-9]{64}$/.test(image))
  throw Error("Set TEST_WORKER_IMAGE to the reviewed local image ID")
const root = join(import.meta.dir, "..")
const dir = mkdtempSync(join(tmpdir(), "ob-verify-workers-"))
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: dir,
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
let stopPressure: Awaited<ReturnType<typeof diskPressure>> | undefined
try {
  const local = Bun.spawnSync(
    ["docker", "image", "inspect", "-f", "{{.Id}}", image],
    { env, timeout: 15000 },
  )
  if (local.exitCode !== 0 || local.stdout.toString().trim() !== image)
    throw Error("Reviewed Worker image unavailable")
  if (pressure) stopPressure = await diskPressure(dir)
  if (mode === "--e2e") await verifyE2E(dir, image, env)
  else if (mode === "--isolation") {
    const output = await run(["test", "scripts/worker-isolation.test.ts"], {
      TEST_WORKER_ISOLATION: "1",
    })
    if (!output.split("\n").includes("Worker TLS isolation verified"))
      throw Error("Missing TLS isolation evidence")
    const report = await run(
      [
        "test",
        "--timeout",
        "60000",
        "apps/control/src/workers/runner.test.ts",
        "apps/control/src/workers/pool.test.ts",
        "apps/control/src/workers/broker.test.ts",
      ],
      { TEST_WORKER_DOCKER: "1" },
    )
    if (!report.split("\n").includes("Worker pressure verified"))
      throw Error("Missing runner pressure evidence")
  } else if (mode === "--rooms" || mode === "--rooms-v2") {
    const version = mode === "--rooms-v2" ? 2 : 1
    for (const size of version === 2
      ? ["16", "paced"]
      : ["2", "8", "16", "paced"]) {
      const output = await run(
        [
          "test",
          "scripts/bench-worker-rooms.test.ts",
          "-t",
          "isolated room benchmark",
        ],
        { BENCH_WORKER_ROOMS: size, BENCH_ROOM_VERSION: String(version) },
      )
      checkRoomReport(output, size, image, version)
    }
  } else if (mode === "--benchmark") {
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
    if (orders.some((r) => r.image !== image))
      throw Error("Unexpected Worker benchmark image")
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
    await run([
      "test",
      "--timeout",
      "60000",
      "packages/db/src/worker-objects.test.ts",
      "apps/control/src/backup-plugin-db.test.ts",
      "packages/plugin-kit/src/worker-room.test.ts",
      "apps/web/src/worker-room.test.ts",
      "apps/web/src/worker-room-client.test.ts",
      "apps/web/src/worker-panel.render.test.tsx",
    ])
    await run(["scripts/bench-worker-desktop.ts", "--verify"])
  }
} finally {
  try {
    if (stopPressure)
      console.log(JSON.stringify({ pressure: await stopPressure() }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
