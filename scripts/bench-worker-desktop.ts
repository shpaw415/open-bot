// Linux Docker, local images only. Run as a standalone process with bun --no-env-file.

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  asserted,
  checkPrivateOutput,
  type Measurement,
  measurements,
  placements,
} from "./worker-e2e/evidence"

function docker(...args: string[]) {
  const p = Bun.spawnSync(["docker", ...args], { timeout: 120000 })
  if (p.exitCode !== 0) throw Error(`Docker failed at ${args[0]}`)
  return p.stdout.toString().trim()
}

// Read one snapshot per UID. A non-root caller cannot measure peers,
// and container root normally lacks CAP_SYS_PTRACE. Reject partial samples.
function pssMiB(id: string, retries = 2): number {
  const uids = new Set(
    docker("top", id, "-eo", "pid,uid")
      .split("\n")
      .slice(1)
      .map((row) => row.trim().split(/\s+/)[1]),
  )
  const samples = new Map<string, number>()
  const resident = new Set<string>()
  for (const uid of uids) {
    if (!/^\d+$/.test(uid)) throw Error("Expected numeric UID")
    const snapshot = docker(
      "exec",
      "-u",
      uid,
      id,
      "sh",
      "-ec",
      `
  for p in /proc/[0-9]*; do
    [ "$p" = "/proc/$$" ] && continue
    [ -f "$p/status" ] || continue
    awk '/^VmRSS:/ {if ($2 > 0) print FILENAME}' "$p/status" 2>/dev/null || :
    awk '/^Pss:/ {print FILENAME,$2}' "$p/smaps_rollup" 2>/dev/null || :
  done`,
    )
    for (const line of snapshot.split("\n").filter(Boolean)) {
      const [file, kib] = line.split(" ")
      const pid = file.split("/")[2]
      if (kib === undefined) resident.add(pid)
      else samples.set(pid, Number(kib))
    }
  }
  const pss = Array.from(samples.values()).reduce((a, b) => a + b, 0) / 1024
  console.error("PSS processes read / resident", samples.size, resident.size)
  if (!(pss > 0) || [...resident].some((pid) => !samples.has(pid))) {
    // A transient child can exit between PID and PSS reads.
    if (retries) return pssMiB(id, retries - 1)
    throw Error("Missing Linux PSS")
  }
  return pss
}

async function verifyOrders(
  userId: string,
  state: "awake" | "asleep",
  dir: string,
) {
  const file = join(dir, `orders-${state}.xml`)
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "test",
      "--reporter=junit",
      `--reporter-outfile=${file}`,
      join(import.meta.dir, "worker-no-wake.test.ts"),
    ],
    {
      env: {
        PATH: process.env.PATH,
        TEST_WORKER_IMAGE: process.env.TEST_WORKER_IMAGE,
        DATA_DIR: process.env.DATA_DIR,
        DESKTOP_BENCH_USER: userId,
        DESKTOP_BENCH_STATE: state,
      },
      stdout: "ignore",
      stderr: "inherit",
    },
  )
  if ((await child.exited) !== 0)
    throw Error(`Order verification failed while ${state}`)
  asserted(readFileSync(file, "utf8"), [
    "Orders, live room sockets and alarms preserve",
  ])
}

async function verifyBindings(
  userId: string,
  state: Measurement["phase"],
  dir: string,
) {
  const file = join(dir, `e2e-${state}.xml`)
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "test",
      "--reporter=junit",
      `--reporter-outfile=${file}`,
      join(import.meta.dir, "worker-e2e.test.ts"),
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        TEST_WORKER_IMAGE: process.env.TEST_WORKER_IMAGE,
        NODE_PATH: process.env.NODE_PATH,
        CHROMIUM_EXECUTABLE_PATH: process.env.CHROMIUM_EXECUTABLE_PATH,
        TEST_WORKER_E2E: "1",
        DATA_DIR: dir,
        DESKTOP_BENCH_USER: userId,
        DESKTOP_BENCH_STATE: state,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [code, output, diagnostic] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  checkPrivateOutput(output, diagnostic)
  if (code !== 0) {
    const stage = placements.find((p) =>
      diagnostic.includes(`(fail) ${p} Worker delivery`),
    )
    const at =
      diagnostic.match(
        /scripts\/(worker-e2e(?:\/[a-z-]+|\.test)\.ts:\d+)/,
      )?.[1] ?? "harness"
    throw Error(
      `Worker E2E failed during ${state} ${stage ?? "setup"} at ${at}`,
    )
  }
  asserted(
    readFileSync(file, "utf8"),
    placements.map((p) => `${p} Worker delivery across restart`),
  )
  return measurements(output, state)
}

async function main(dir: string) {
  const desktopOnly = process.argv[2] === "--desktop"
  const gateway = process.argv[2] === "--gateway-overlap"
  const assigned = gateway || process.argv[2] === "--assigned-overlap"
  const overlap = process.argv[2] === "--overlap"
  const e2e = process.argv[2] === "--e2e"
  const verify = e2e || process.argv[2] === "--verify"
  if (
    process.argv.length !==
    (desktopOnly || verify || overlap || assigned ? 3 : 2)
  )
    throw Error(
      "Expected no arguments, --desktop, --verify, --overlap, --assigned-overlap, --gateway-overlap or --e2e",
    )
  const desktopImage = desktopOnly
    ? process.env.TEST_DESKTOP_IMAGE
    : "open-bot-opencode:local"
  if (
    !desktopImage ||
    (desktopOnly && !/^sha256:[0-9a-f]{64}$/.test(desktopImage))
  )
    throw Error("Set TEST_DESKTOP_IMAGE to the built image ID")
  if (
    (verify || overlap || assigned) &&
    !/^sha256:[0-9a-f]{64}$/.test(process.env.TEST_WORKER_IMAGE ?? "")
  )
    throw Error("Set TEST_WORKER_IMAGE to the built image ID")
  const image = (name: string) =>
    docker("image", "inspect", "-f", "{{.Id}}", name)
  const images = {
    OPENCODE_IMAGE: image(desktopImage),
    COMPUTER_IMAGE: image("open-bot-computer:local"),
    VIKING_IMAGE: image("ghcr.io/volcengine/openviking:latest"),
  }
  Object.assign(process.env, images, {
    DATA_DIR: dir,
    OPEN_BOT_GITHUB_TOKEN: "",
    OPEN_BOT_IN_DOCKER: "0",
    CONTROL_CONTAINER: "",
  })
  const { openDatabase } = await import("../packages/db/src/index")
  const { names, inDocker } = await import("../apps/control/src/env")
  if (inDocker) throw Error("Run on the Docker host")
  const dk = await import("../apps/control/src/docker")
  const { wakeDesktop } = await import("../apps/control/src/desktop-wake")
  const pages = await import("../apps/control/src/plugin-pages")
  const { handlePluginWebhook } = await import(
    "../apps/control/src/plugin-webhooks"
  )
  const { handleVikingRestGateway } = await import(
    "../apps/control/src/viking-gateway"
  )
  const { resolveDesktopSharedVikingMode, testSharedVikingConnection } =
    await import("../apps/control/src/viking-shared")
  const userId = crypto.randomUUID(),
    n = names(userId)
  const db = openDatabase(join(dir, "test.sqlite"))
  const pluginId = "bench-ping"
  const rootKey = crypto.randomUUID()
  const now = Date.now()
  db.createUser({
    id: userId,
    email: "bench@example.invalid",
    passwordHash: "-",
    role: "user",
    createdAt: now,
    mustChangePassword: false,
    disabled: false,
  })
  db.ensureDesktop({
    userId,
    llmToken: crypto.randomUUID(),
    opencodePassword: crypto.randomUUID(),
    vikingKey: rootKey,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: now,
  })
  db.createInstalledPlugin({
    userId,
    id: crypto.randomUUID(),
    pluginId,
    readme: null,
    enabled: true,
    version: "1.0.0",
    createdAt: now,
    updatedAt: now,
    manifest: JSON.stringify({
      id: pluginId,
      name: "Bench ping",
      version: "1.0.0",
      dashboard: { pages: { entry: "server.ts", public: true } },
    }),
  })
  const desktop = db.desktop(userId)
  if (!desktop) throw Error("Missing desktop")
  const servers: Array<{ stop(force: boolean): void }> = []
  const externalName = `ob-benchmark-viking-${n.key}`
  let external: string | undefined
  let interrupted = false
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      interrupted = true
    })
  console.error("Starting disposable desktop", n.key)
  docker("network", "create", "--internal", n.network)
  try {
    const host = docker(
      "network",
      "inspect",
      "-f",
      "{{(index .IPAM.Config 0).Gateway}}",
      n.network,
    )
    const baseURL = `http://${host}:8787/v1`
    let calls = 0
    servers.push(
      Bun.serve({
        hostname: host,
        port: 8787,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname.startsWith("/viking/"))
            return handleVikingRestGateway(req, url, url.pathname.slice(7), db)
          if (!url.pathname.startsWith("/v1/"))
            return new Response(null, { status: 404 })
          const data = await req.json()
          calls++
          if (url.pathname.endsWith("/embeddings")) {
            const vector = new Float32Array(1536)
            vector[0] = 1
            const embedding =
              data.encoding_format === "base64"
                ? Buffer.from(vector.buffer).toString("base64")
                : Array.from(vector)
            const count =
              Array.isArray(data.input) && typeof data.input[0] === "string"
                ? data.input.length
                : 1
            return Response.json({
              object: "list",
              data: Array.from({ length: count }, (_, index) => ({
                object: "embedding",
                embedding,
                index,
              })),
              model: data.model,
              usage: { prompt_tokens: 1, total_tokens: 1 },
            })
          }
          return Response.json({
            id: "local",
            model: data.model,
            choices: [
              {
                message: { role: "assistant", content: "{}" },
                index: 0,
                finish_reason: "stop",
              },
            ],
            usage: { total_tokens: 1, prompt_tokens: 1, completion_tokens: 0 },
          })
        },
      }),
    )
    const cfg = dk.vikingConfig(
      desktop,
      {
        baseURL,
        apiKey: "bench",
        embedProvider: "openai",
        embedAccountId: "",
        embedModel: "text-embedding-3-small",
        embedDimension: 1536,
        vlmModel: "gpt-4o-mini",
        vlmSource: "custom",
        vlmProvider: "",
      },
      {
        backend: "openai",
        model: "gpt-4o-mini",
        apiBase: baseURL,
        apiKey: "bench",
      },
    )
    external = docker(
      "run",
      "--name",
      externalName,
      "-d",
      "--pull",
      "never",
      "--network",
      n.network,
      "--cpus",
      "2",
      "--memory",
      "2g",
      "-v",
      "/data",
      "-e",
      `OPENVIKING_CONF_CONTENT=${JSON.stringify(cfg)}`,
      images.VIKING_IMAGE,
    )
    const ip = docker(
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      external,
    )
    const url = `http://${ip}:1933`
    const healthy = async () =>
      (await testSharedVikingConnection({ url, rootKey, authMode: "api_key" }))
        .ok
    const limit = Date.now() + 120000
    while (!(await healthy())) {
      if (Date.now() > limit || interrupted)
        throw Error("External OpenViking unavailable")
      await Bun.sleep(500)
    }
    db.setSetting(
      "team_config",
      JSON.stringify({
        mode: "team",
        sharedViking: {
          enabled: true,
          deployment: "external",
          externalUrl: url,
          externalAuthMode: "api_key",
          externalRootKey: rootKey,
        },
      }),
    )
    if (resolveDesktopSharedVikingMode(db)?.mode !== "external")
      throw Error("Unexpected shared mode")
    // Isolate the desktop path from the Worker and webhook measurements.
    // Control replaces a stopped container and reuses both persistent volumes.
    if (desktopOnly) {
      const { basicOpencodeAuth } = await import("../apps/control/src/effort")
      const { createSession } = await import("../apps/control/src/cron")
      const headers = {
        ...basicOpencodeAuth(desktop.opencodePassword),
        "content-type": "application/json",
      }
      const samples = []
      let previous: string | undefined
      for (const phase of ["fresh", "recreate"]) {
        if (phase === "recreate") await dk.stopDesktop(userId)
        if (interrupted || !(await healthy()))
          throw Error("Interrupted or unhealthy shared memory")
        const start = performance.now()
        if (!(await wakeDesktop(db, userId))) throw Error("Missing desktop")
        const wakeMs = performance.now() - start
        const base = await dk.endpoint(userId, "opencode", 4096)
        const session = await createSession(base, headers, phase)
        if (!session.startsWith("ses_"))
          throw Error("OpenCode session unavailable")
        samples.push({ phase, wakeMs, sessionMs: performance.now() - start })
        const [current, runningImage, ...volumes] = docker(
          "inspect",
          "-f",
          "{{.Id}} {{.Image}} {{range .Mounts}}{{.Name}} {{end}}",
          n.opencode,
        ).split(" ")
        if (
          runningImage !== images.OPENCODE_IMAGE ||
          !volumes.includes(n.home) ||
          !volumes.includes(n.usrLocal)
        )
          throw Error("Unexpected desktop image or volumes")
        if (current === previous) throw Error("Desktop was not recreated")
        previous = current
        const status = await dk.probeCliProvidersCached(userId)
        for (const id of ["claude-code", "codex"]) {
          const cli = status?.find((row) => row.id === id)
          if (!cli?.installed || cli.loggedIn)
            throw Error(`Expected signed-out ${id}`)
        }
      }
      if (interrupted || !(await healthy()))
        throw Error("Interrupted or unhealthy shared memory")
      return { images, samples }
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const res = await handlePluginWebhook(req, new URL(req.url), db, {
          upgrade: () => false,
        })
        return res ?? new Response(null, { status: 400 })
      },
      error() {
        return new Response(null, { status: 503 })
      },
    })
    servers.push(server)
    const endpoint = `http://127.0.0.1:${server.port}/hooks/${userId}/${pluginId}/ping`
    async function hit() {
      const t = performance.now()
      const res = await fetch(endpoint, {
        keepalive: false,
        signal: AbortSignal.timeout(360_000),
      })
      if (res.status !== 200 || (await res.json()).pong !== true)
        throw Error(`Invalid page response: ${res.status}`)
      return performance.now() - t
    }
    if (assigned) {
      const { assignedOverlap } = await import("./assigned-worker-overlap")
      const evidence = await assignedOverlap(
        dir,
        () => wakeDesktop(db, userId),
        async () => (await dk.desktopDeathInfo(userId))?.running === true,
        gateway ? "gateway" : "broker",
      )
      if (interrupted || !(await healthy()))
        throw Error("Interrupted or unhealthy shared memory")
      return { images, worker: process.env.TEST_WORKER_IMAGE, ...evidence }
    }
    const initial = performance.now()
    await wakeDesktop(db, userId)
    const initialCreateMs = performance.now() - initial
    console.error("Desktop created", initialCreateMs)
    if (interrupted) throw Error("Interrupted")
    if (verify) {
      const evidence: Measurement[] = []
      const last = db.desktop(userId)?.lastActiveAt
      if (!last) throw Error("Missing desktop activity")
      for (const state of ["awake", "asleep"] as const) {
        if (state === "asleep") await dk.stopDesktop(userId)
        else
          for (const container of [n.opencode, n.computer, external])
            pssMiB(container)
        if (e2e) evidence.push(...(await verifyBindings(userId, state, dir)))
        else await verifyOrders(userId, state, dir)
        if (db.desktop(userId)?.lastActiveAt !== last || !(await healthy()))
          throw Error("Unexpected desktop activity or unhealthy shared memory")
      }
      return {
        images,
        verified: ["awake", "asleep"],
        ...(e2e ? { evidence } : {}),
      }
    }
    docker(
      "exec",
      "-u",
      "0",
      n.opencode,
      "sh",
      "-ec",
      `echo 'Bun.serve({port:Number(process.env.OPEN_BOT_PAGE_PORT),fetch(){return Response.json({pong:true})}})' > /usr/local/bin/ob-plugin-bench-ping-server.ts`,
    )
    await hit()
    async function sleepDesktop() {
      if (interrupted) throw Error("Interrupted")
      await dk.stopDesktop(userId)
      pages.clearPluginPageState()
      if ((await dk.desktopPhase(userId)) !== "sleeping")
        throw Error("Desktop did not sleep")
      if (!(await healthy())) throw Error("OpenViking health check failed")
    }
    if (overlap) {
      const { exerciseOverlap } = await import("./worker-overlap")
      return await exerciseOverlap(
        dir,
        images,
        sleepDesktop,
        hit,
        async () => (await dk.desktopDeathInfo(userId))?.running === true,
      )
    }
    const { summarize, workingMiB } = await import("./worker-metrics")
    const wake: number[] = [],
      warm: number[] = [],
      memory: number[] = [],
      working: number[] = []
    let failures = 0
    for (let trial = 0; wake.length < 20 && trial < 25; trial++) {
      await sleepDesktop()
      try {
        wake.push(await hit())
      } catch {
        failures++
        console.error("Wake failed", trial + 1)
        continue
      }
      console.error("Wake", wake.length, wake.at(-1))
      warm.push(await hit())
      if (wake.length === 1 || wake.length === 10 || wake.length === 20) {
        await Bun.sleep(12000)
        const ids = docker(
          "inspect",
          "-f",
          "{{.Id}}",
          n.opencode,
          n.computer,
        ).split("\n")
        memory.push(pssMiB(ids[0]) + pssMiB(ids[1]))
        working.push(workingMiB(ids[0]) + workingMiB(ids[1]))
      }
    }
    if (wake.length < 20) throw Error("Insufficient successful wakes")
    return {
      images,
      initialCreateMs,
      wakeMs: summarize(wake),
      warmMs: summarize(warm),
      desktopPssMiB: summarize(memory),
      desktopWorkingMiB: summarize(working),
      sharedVikingPssMiB: pssMiB(external),
      sharedVikingWorkingMiB: workingMiB(external),
      failures,
      stubCalls: calls,
    }
  } finally {
    for (const server of servers) server.stop(true)
    db.close()
    try {
      // A timed-out docker run can leave a container even without an ID.
      if (
        external ||
        docker("ps", "-aq", "--filter", `name=^/${externalName}$`)
      )
        docker("rm", "-fv", external ?? externalName)
    } finally {
      await dk.destroyDesktop(userId)
    }
  }
}
const dir = mkdtempSync(join(tmpdir(), "ob-wake-"))
try {
  console.log(JSON.stringify(await main(dir), null, 2))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
