// Disposable local infrastructure only. No setup, image pulls, or changes
// to the running instance. A successful report never changes rollout flags.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { siteEvidence, siteTiming } from "./site-gates"

const workers = process.argv[2] === "--with-workers"
if (process.argv.length !== (workers ? 3 : 2))
  throw Error("Expected no options or --with-workers")
const image = workers ? process.env.TEST_WORKER_IMAGE : undefined
const env: Record<string, string | undefined> = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  REPORT_SITE_TIMING: "1",
}
if (workers) {
  if (!image || !/^sha256:[0-9a-f]{64}$/.test(image))
    throw Error("Set TEST_WORKER_IMAGE to the reviewed local image ID")
  const local = Bun.spawnSync(
    [
      "docker",
      "image",
      "inspect",
      "-f",
      "{{.Id}} {{.Os}}/{{.Architecture}}",
      image,
    ],
    { env, timeout: 15000 },
  )
  if (
    local.exitCode !== 0 ||
    local.stdout.toString().trim() !== `${image} linux/amd64`
  )
    throw Error("Reviewed Linux amd64 Worker image unavailable")
  env.TEST_WORKER_DOCKER = "1"
  env.TEST_WORKER_IMAGE = image
}
const dir = mkdtempSync(join(tmpdir(), "ob-verify-sites-"))
try {
  const file = join(dir, "sites.xml")
  const run = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "test",
      "--timeout",
      "60000",
      "--reporter=junit",
      `--reporter-outfile=${file}`,
      "apps/control/src/sites",
      "apps/control/src/workers/pool.test.ts",
      "packages/db/src/sites.test.ts",
      "apps/web/src/sites-panel.render.test.tsx",
      "scripts/setup-config.test.ts",
      "scripts/dockerignore.test.ts",
    ],
    {
      cwd: join(import.meta.dir, ".."),
      env: { ...env, DATA_DIR: dir, TMPDIR: dir },
      stdout: "pipe",
      stderr: "inherit",
    },
  )
  const output = await new Response(run.stdout).text()
  if ((await run.exited) !== 0) throw Error("Site verification failed")
  const evidence = siteEvidence(readFileSync(file, "utf8"), workers)
  console.log(
    JSON.stringify({ image, ...evidence, loopbackTTFB: siteTiming(output) }),
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
