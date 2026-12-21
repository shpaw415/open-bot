// Trusted operator host only. Do not run candidate code from pull requests
// on an instance that has production credentials or a production Docker daemon.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { orderDiagnostics, roomDiagnostics } from "./worker-diagnostics"
import { asserted } from "./worker-e2e/evidence"
import { desktopImages } from "./worker-gates"
import { verifyLocalWorkerImage } from "./worker-image"
import { checkOverlap, failureTrace } from "./worker-overlap"
import {
  type Candidate,
  claim,
  type Gate,
  gates,
  monitor,
  type Preflight,
  ready,
  recordPreflight,
} from "./worker-release"

const root = join(import.meta.dir, "..")
const state = join(homedir(), ".local/state/open-bot/worker-releases")
const env = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  NODE_PATH: process.env.NODE_PATH,
  CHROMIUM_EXECUTABLE_PATH: process.env.CHROMIUM_EXECUTABLE_PATH,
}
function inspect(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, {
    cwd: root,
    env,
    timeout: 15000,
    stderr: "ignore",
  })
  if (result.exitCode !== 0) throw Error("Candidate inspection failed")
  return result.stdout.toString().trim()
}
function current(): Candidate {
  const image = process.env.TEST_WORKER_IMAGE
  const id = (tag: string) =>
    inspect("docker", "image", "inspect", "-f", "{{.Id}}", tag)
  if (
    !image ||
    !/^sha256:[0-9a-f]{64}$/.test(image) ||
    inspect("git", "status", "--porcelain", "--untracked-files=all")
  )
    throw Error("Expected a clean checkout and a locally pinned image")
  verifyLocalWorkerImage(image, env)
  return {
    commit: inspect("git", "rev-parse", "HEAD"),
    image,
    desktopImages: desktopImages({
      OPENCODE_IMAGE: id("open-bot-opencode:local"),
      COMPUTER_IMAGE: id("open-bot-computer:local"),
      VIKING_IMAGE: id("ghcr.io/volcengine/openviking:latest"),
    }),
  }
}

const legacy = [
  ...["manifest", "schema", "archive-manifest", "docs"].map(
    (f) => `packages/plugin-kit/src/${f}.test.ts`,
  ),
  ...[
    "plugin-webhooks",
    "plugin-db",
    "plugin-db-engine",
    "plugins-apply",
    "plugin-install-receipts",
    "backup-plugin-db",
    "plugin-pages.e2e",
  ].map((f) => `apps/control/src/${f}.test.ts`),
  "packages/db/src/frame-revision.test.ts",
  "scripts/plugin-dev.test.ts",
  "scripts/ob-plugin.test.ts",
  "scripts/worker-gates.test.ts",
  "scripts/worker-release.test.ts",
]
const marketplace = [
  "paid-install",
  "publish-relay",
  "unreviewed-trust",
  "install-version",
].map((f) => `apps/control/src/plugins-${f}.test.ts`)
const verify = "scripts/verify-workers.ts"
const commands: Record<Gate, string[]> = {
  types: ["run", "typecheck"],
  ci: ["test", "--isolate"],
  legacy: ["test", "--isolate", ...legacy],
  marketplace: ["test", "--isolate", ...marketplace],
  workers: [verify],
  bindings: [verify, "--e2e"],
  sites: ["scripts/verify-sites.ts", "--with-workers"],
  isolation: [verify, "--isolation", "--pressure"],
  overlap: [verify, "--overlap"],
  orders: [verify, "--benchmark"],
  ordersLoaded: [verify, "--benchmark", "--pressure"],
  rooms: [verify, "--rooms"],
  roomsLoaded: [verify, "--rooms", "--pressure"],
  v2: [verify, "--rooms-v2"],
  v2Loaded: [verify, "--rooms-v2", "--pressure"],
}

async function run(
  gate: Gate,
  candidate: Candidate,
  dir: string,
  runId: string,
) {
  const args = [...commands[gate]]
  const required = gate === "legacy" || gate === "marketplace"
  const file = join(dir, `${gate}.xml`)
  if (required || gate === "ci")
    args.splice(1, 0, "--reporter=junit", `--reporter-outfile=${file}`)
  const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd: root,
    env: {
      ...env,
      TEST_WORKER_IMAGE: args[0] === "test" ? undefined : candidate.image,
      OPEN_BOT_MARKETPLACE_URL:
        gate === "marketplace" ? "http://market.test" : undefined,
    },
    stdout: args[0] === "test" || gate === "types" ? "ignore" : "pipe",
    stderr: "ignore",
  })
  const output = child.stdout ? await new Response(child.stdout).text() : ""
  let passed = (await child.exited) === 0
  if (gate === "workers" || gate === "orders" || gate === "ordersLoaded") {
    const reports = output
      .split("\n")
      .filter((line) => line.startsWith('{"desktopImages":'))
    passed =
      passed &&
      reports.length === 1 &&
      isDeepStrictEqual(
        JSON.parse(reports[0]).desktopImages,
        candidate.desktopImages,
      )
  }
  if (
    [
      "orders",
      "ordersLoaded",
      "rooms",
      "roomsLoaded",
      "v2",
      "v2Loaded",
    ].includes(gate)
  ) {
    const diagnostics =
      gate === "orders" || gate === "ordersLoaded"
        ? orderDiagnostics(output)
        : { rooms: roomDiagnostics(output) }
    mkdirSync(state, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(state, `${runId}.${gate}.json`),
      JSON.stringify({ passed, ...diagnostics }),
      { flag: "wx", mode: 0o600 },
    )
  }
  if (!passed) {
    if (gate === "overlap") {
      const failure = failureTrace(output)
      if (failure) {
        mkdirSync(state, { recursive: true, mode: 0o700 })
        writeFileSync(
          join(state, `${runId}.overlap-failure.json`),
          JSON.stringify(failure),
          { flag: "wx", mode: 0o600 },
        )
      }
    }
    return false
  }
  if (gate === "ci") {
    const xml = readFileSync(file, "utf8")
    const summary = xml.match(
      /<testsuites [^>]*tests="(\d+)"[^>]*failures="0" skipped="(\d+)"/,
    )
    if (
      !summary ||
      !xml.trimEnd().endsWith("</testsuites>") ||
      Number(summary[1]) <= Number(summary[2])
    )
      return false
    console.error(
      "Full suite",
      Number(summary[1]),
      "tests,",
      Number(summary[2]),
      "opt-in skips",
    )
    // Dedicated release legs below run the opt-in Worker, site and marketplace cases.
    return true
  }
  if (required) {
    const xml = readFileSync(file, "utf8")
    asserted(
      xml,
      gate === "legacy"
        ? ["a cold start ends in the app", "slow disconnected installs"]
        : [
            "a forged passing Worker update",
            "trust proxy forwards human votes",
          ],
    )
    for (const test of gate === "legacy" ? legacy : marketplace)
      if (!xml.includes(`file="${test}"`)) return false
  }
  if (gate === "overlap") {
    const report = checkOverlap(JSON.parse(output), candidate.image)
    if (!isDeepStrictEqual(report.desktopImages, candidate.desktopImages))
      return false
    mkdirSync(state, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(state, `${runId}.overlap.json`),
      JSON.stringify(report),
      { flag: "wx", mode: 0o600 },
    )
  }
  if (gate === "bindings" || gate === "sites") {
    // Only retain the verifiers' redacted JSON, never the surrounding test logs.
    const data = JSON.parse(
      gate === "sites" ? (output.trim().split("\n").at(-1) ?? "") : output,
    )
    if (
      data.image !== candidate.image ||
      data.skipped !== 0 ||
      !Number.isSafeInteger(data.passed) ||
      data.passed <= 0
    )
      return false
    if (
      gate === "bindings" &&
      (data.dirty !== false ||
        data.commit !== candidate.commit ||
        !isDeepStrictEqual(data.desktopImages, candidate.desktopImages))
    )
      return false
    if (
      gate === "sites" &&
      !["static", "isolation", "recovery", "dynamic", "live"].every(
        (name) => data.gates?.[name] === "passed",
      )
    )
      return false
    mkdirSync(state, { recursive: true, mode: 0o700 })
    writeFileSync(join(state, `${runId}.${gate}.json`), JSON.stringify(data), {
      flag: "wx",
      mode: 0o600,
    })
  }
  return true
}

async function preflight() {
  const candidate = current()
  const dir = mkdtempSync(join(tmpdir(), "ob-release-"))
  const runId = crypto.randomUUID()
  const results = {} as Preflight["results"]
  try {
    for (const gate of gates) {
      console.error(`Running ${gate}`)
      results[gate] = await run(gate, candidate, dir, runId).catch(() => false)
      if (!isDeepStrictEqual(current(), candidate))
        throw Error("Candidate changed")
      console.error(gate, results[gate] ? "passed" : "failed")
    }
    const report: Preflight = {
      decision: "awaiting-target",
      run: runId,
      candidate,
      results,
      finished: Date.now(),
    }
    const passed = ready(report, candidate, Date.now())
    if (!passed) report.decision = "hold"
    recordPreflight(state, report)
    console.log(JSON.stringify(report))
    if (!passed) process.exitCode = 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// One bounded JSON record per line. Silence and partial lines cannot renew the
// deadline. No operator input or child diagnostics are copied into a refusal.
async function observe(file: string) {
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > 8192) throw Error("Invalid preflight")
  const report = JSON.parse(readFileSync(file, "utf8")) as Preflight
  const candidate = current()
  claim(state, report, candidate, Date.now())
  let session: ReturnType<typeof monitor> | undefined
  let pending = ""
  const stop = () => {
    console.log(JSON.stringify({ decision: "stop-and-revoke" }))
    process.exit(1)
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  let timer = setTimeout(stop, 75000)
  try {
    for await (const chunk of Bun.stdin.stream()) {
      for (const byte of chunk) {
        if (byte !== 10) {
          if (byte < 32 || byte > 126 || pending.length >= 4096)
            throw Error("Invalid input")
          pending += String.fromCharCode(byte)
          continue
        }
        const row = JSON.parse(pending)
        pending = ""
        if (!session) {
          session = monitor(
            report,
            candidate,
            row,
            Date.now(),
            performance.now(),
          )
          console.log(
            JSON.stringify({
              decision: "observing",
              scope: row.scope,
              start: row.start,
              checks: row.checks,
            }),
          )
        } else {
          const decision = session.observe(row, Date.now(), performance.now())
          console.log(JSON.stringify({ decision, ...row }))
          if (decision === "review") return
        }
        // A late report never shifts the next interval's deadline.
        clearTimeout(timer)
        timer = setTimeout(stop, (row.end ?? row.start) + 75000 - Date.now())
      }
    }
    throw Error("Evidence ended early")
  } finally {
    clearTimeout(timer)
  }
}

const [command, ...args] = Bun.argv.slice(2)
try {
  if (command === "preflight" && !args.length) await preflight()
  else if (command === "monitor" && args.length === 1) await observe(args[0])
  else throw Error("Expected preflight or monitor REPORT")
} catch {
  console.log(
    JSON.stringify({
      decision: command === "monitor" ? "stop-and-revoke" : "hold",
    }),
  )
  process.exitCode = 1
}
