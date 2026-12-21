import { readFileSync } from "node:fs"
import { join } from "node:path"
import { desktopImages } from "../worker-gates"
import {
  asserted,
  checkPrivateOutput,
  type Measurement,
  measurementRows,
  placements,
} from "./evidence"

// Keep destructive fault injection in separate disposable fixtures, outside
// the browser's happy path. An absent or skipped assertion fails the release.
const required = [
  "review binds archived source",
  "recheck refuses rejected, replaced, withdrawn",
  "owner operations count shared capacity",
  "a retired unhealthy group stays identifiable",
  "group drain waits for a committed receipt and fences new work",
  "group drain waits for a committed receipt and fences replacement",
  "placement replacement while a request body",
  "failed atomic promotion keeps active",
  "storage refusals expose only a counter",
  "a late storage refusal counts once",
  "object storage must be ready",
  "v2 alarm retries retain peak",
  "v2 retention gaps restore count",
  "occupancy migration requires matching consent",
  "occupancy commands bind the method",
  "two authorized sessions race for the last occupant",
  "every example binding has an explicit Worker journey",
  "future Worker capabilities cannot be requested",
  "mixed and API-only digests bind private code",
  "the archived field notes example runs HTTP",
  "two owners cannot reuse preview credentials",
  "exact approved routes isolate credentials",
  "a replay gap, cursor forgery",
  "the broker refuses an undeclared operation",
  "reordered service fields remain compatible",
  "owner import rejects approved contracts",
  "explicit grants pin account",
  "revoking and regranting the same pair",
  "a revoked grant is checked again before queued work",
  "one-shot isolates, denied ambient access",
  "killing a shared runner",
  "a shared guest above its memory budget",
  "the SQLite page limit stops new orders",
  "a receipt and its change log commit together",
  "SQLITE_FULL during commit",
  "replay stops before sending another chunk",
  "SIGKILL after a Supabase commit",
  "expired replay projects current state",
  "transient dispatch failures retry the same alarm",
  "discard cannot erase a newer stage",
  "queued deletion rechecks the owner",
  "rollback during a provider call",
  "restore pauses both approvals",
  "a control backup restores room state",
  "restored control and typed ledger replay",
  "TLS proxy preserves the route",
]
const root = join(import.meta.dir, "../..")
export async function verifyE2E(
  dir: string,
  image: string,
  env: Record<string, string | undefined>,
) {
  const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root })
    .stdout.toString()
    .trim()
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("Missing release revision")
  const dirty = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: root })
  if (dirty.exitCode) throw Error("Cannot read worktree status")
  const file = join(dir, "bindings.xml")
  const checks = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "test",
      "--timeout",
      "60000",
      "--reporter=junit",
      `--reporter-outfile=${file}`,
      "scripts/worker-e2e/contracts.test.ts",
      "scripts/review-worker-release.test.ts",
      "scripts/worker-isolation.test.ts",
      "apps/control/src/workers",
      "apps/control/src/plugin-db-engine.test.ts",
      "apps/control/src/backup-plugin-db.test.ts",
      "packages/db/src/worker-objects.test.ts",
      "apps/control/src/sites/hosting.test.ts",
      "apps/control/src/sites/live.test.ts",
      "apps/control/src/sites/archive.test.ts",
    ],
    {
      cwd: root,
      env: { ...env, TEST_WORKER_DOCKER: "1", TEST_WORKER_ISOLATION: "1" },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [logs, stdout] = await Promise.all([
    new Response(checks.stderr).text(),
    new Response(checks.stdout).text(),
  ])
  checkPrivateOutput(logs, stdout)
  if ((await checks.exited) !== 0) {
    const at = logs.match(
      /(?:apps\/control\/src|packages\/db\/src|scripts)\/[a-z/-]+\.test\.ts:\d+/,
    )?.[0]
    throw Error(`Binding checks failed at ${at ?? "setup"}`)
  }
  const passed = asserted(readFileSync(file, "utf8"), required)
  const desktop = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "scripts/bench-worker-desktop.ts",
      "--e2e",
    ],
    {
      cwd: root,
      env: {
        ...env,
        NODE_PATH: process.env.NODE_PATH,
        CHROMIUM_EXECUTABLE_PATH: process.env.CHROMIUM_EXECUTABLE_PATH,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [code, out, err] = await Promise.all([
    desktop.exited,
    new Response(desktop.stdout).text(),
    new Response(desktop.stderr).text(),
  ])
  if (code !== 0)
    throw Error(
      err.match(
        /Worker E2E failed during (?:awake|asleep) [a-z]+ at [a-z0-9./:-]+/,
      )?.[0] ?? "Disposable desktop verification failed",
    )
  const data: {
    evidence: Measurement[]
    verified: string[]
    images: Record<string, string>
  } = JSON.parse(out)
  const phases = ["awake", "asleep"] as const
  if (
    data.verified.length !== phases.length ||
    phases.some((phase, i) => data.verified[i] !== phase) ||
    data.evidence.length !== phases.length * placements.length
  )
    throw Error("Unexpected desktop evidence")
  const evidence = phases.flatMap((phase) =>
    measurementRows(
      data.evidence.filter((item) => item.phase === phase),
      phase,
    ),
  )
  console.log(
    JSON.stringify({
      commit: sha,
      dirty: dirty.stdout.length > 0,
      image,
      desktopImages: desktopImages(data.images),
      passed,
      skipped: 0,
      cases: required.map((name) => ({ name, result: "passed" })),
      evidence,
    }),
  )
}
