// Standalone pilot verifier. No production flags, project environment file,
// build, pull, update or deployment. Run the timing legs sequentially.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asserted } from "./worker-e2e/evidence"
import { verifyE2E } from "./worker-e2e/verify"
import {
  checkRoomReport,
  type DesktopReport,
  desktopImages,
  type OrderReport,
  verifyOrderSamples,
  workerGates,
} from "./worker-gates"
import { diskPressure } from "./worker-pressure"

const mode = process.argv[2]
const pressure = process.argv[3] === "--pressure"
if (
  ((mode === "--e2e" || mode === "--overlap") && pressure) ||
  process.argv.length > (pressure ? 4 : 3) ||
  (mode !== undefined &&
    ![
      "--overlap",
      "--benchmark",
      "--rooms",
      "--rooms-v2",
      "--isolation",
      "--e2e",
    ].includes(mode))
)
  throw Error(
    "Expected no options, --overlap, --e2e, --benchmark, --rooms, --rooms-v2 or --isolation, with optional --pressure for timings",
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
async function checkTests(
  name: string,
  files: string[],
  required: string[],
  options: Record<string, string> = {},
) {
  const file = join(dir, `${name}.xml`)
  const output = await run(
    [
      "test",
      "--timeout",
      "60000",
      "--reporter=junit",
      `--reporter-outfile=${file}`,
      ...files,
    ],
    options,
  )
  asserted(readFileSync(file, "utf8"), required)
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
  else if (mode === "--overlap")
    await run(["scripts/bench-worker-desktop.ts", "--overlap"])
  else if (mode === "--isolation") {
    const output = await checkTests(
      "proxy",
      ["scripts/worker-isolation.test.ts"],
      ["TLS proxy preserves the route"],
      {
        TEST_WORKER_ISOLATION: "1",
      },
    )
    if (!output.split("\n").includes("Worker TLS isolation verified"))
      throw Error("Missing TLS isolation evidence")
    const report = await checkTests(
      "pressure",
      [
        "apps/control/src/workers/runner.test.ts",
        "apps/control/src/workers/pool.test.ts",
        "apps/control/src/workers/broker.test.ts",
      ],
      [
        "two accounts saturate four dedicated runners",
        "two real shared Supabase handlers",
        "two real dedicated Supabase handlers",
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
    ) as DesktopReport & { images: Record<string, string> }
    console.log(
      JSON.stringify({ desktopImages: desktopImages(desktop.images) }),
    )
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
    verifyOrderSamples(orders, image)
    const gates = workerGates(desktop, orders)
    console.log(JSON.stringify({ gates }))
    if (Object.values(gates).includes(false)) process.exitCode = 1
  } else {
    await checkTests(
      "workers",
      ["apps/control/src/workers", "apps/control/src/worker-contract.test.ts"],
      [
        "a marketplace response cannot activate",
        "rollback quarantines deployed code",
        "real Supabase room serializes",
        "two real sockets survive",
      ],
      { TEST_WORKER_DOCKER: "1" },
    )
    await checkTests(
      "rooms",
      [
        "packages/db/src/worker-objects.test.ts",
        "apps/control/src/backup-plugin-db.test.ts",
        "packages/plugin-kit/src/worker-room.test.ts",
        "apps/web/src/worker-room.test.ts",
        "apps/web/src/worker-room-client.test.ts",
        "apps/web/src/worker-panel.render.test.tsx",
      ],
      [
        "room and alarm quota refusals",
        "owner explicitly joins a live room",
        "room client frames",
      ],
    )
    const desktop = JSON.parse(
      await run(["scripts/bench-worker-desktop.ts", "--verify"]),
    )
    console.log(
      JSON.stringify({ desktopImages: desktopImages(desktop.images) }),
    )
  }
} finally {
  try {
    if (stopPressure)
      console.log(JSON.stringify({ pressure: await stopPressure() }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
