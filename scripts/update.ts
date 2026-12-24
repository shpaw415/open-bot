#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  epochMillis,
  type ImageIdentity,
  imageIdentity,
  runningContainerOf,
  sameImage,
  sha256,
  unchangedSinceStart,
} from "../apps/control/src/image-identity.ts"
import {
  dashboardUrl,
  defaultPublishHost,
  defaultPublishPort,
  parseDeployEnv,
  vikingImage,
} from "./setup-config.ts"

const root = join(import.meta.dir, "..")
const envPath = join(root, "deploy/.env")
const RECYCLE_TIMEOUT_MS = 2_400_000
const HEALTH_WAIT_SECONDS = 90
const SERVICE = "open-bot"
const CONFIG_HASH_LABEL = "com.docker.compose.config-hash"
const INSPECT_TIMEOUT_MS = 30_000

export type UpdateFlags = {
  pullViking: boolean
  force: boolean
  dev: boolean
  help: boolean
  unknown: string[]
}

export function parseUpdateArgs(argv: string[]): UpdateFlags {
  const flags: UpdateFlags = {
    pullViking: false,
    force: false,
    dev: false,
    help: false,
    unknown: [],
  }
  for (const arg of argv) {
    if (arg === "--pull-viking") flags.pullViking = true
    else if (arg === "--force") flags.force = true
    else if (arg === "--dev") flags.dev = true
    else if (arg === "-h" || arg === "--help") flags.help = true
    else flags.unknown.push(arg)
  }
  return flags
}

export function resolveHealthTarget(envSource: string) {
  const parsed = parseDeployEnv(envSource).answers
  const publishHost = parsed.publishHost ?? defaultPublishHost
  const publishPort = parsed.publishPort ?? defaultPublishPort
  const healthHost = publishHost === "0.0.0.0" ? "127.0.0.1" : publishHost
  return {
    publishHost,
    publishPort,
    healthUrl: `http://${healthHost}:${publishPort}/api/health`,
    displayUrl: dashboardUrl({
      publishHost,
      publishPort,
      publicUrl: parsed.publicUrl ?? "",
    }),
  }
}

function runInherit(command: string, args: string[], timeoutMs?: number) {
  return new Promise<number>((resolve) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: "inherit",
      timeout: timeoutMs,
    })
    child.on("error", () => resolve(1))
    child.on("exit", (code) => resolve(code ?? 1))
  })
}

export type ControlState = {
  running: boolean
  // false when docker reports the container unhealthy or still starting.
  healthy: boolean
  // null: an image could not be read.
  sameImage: boolean | null
  // What compose would give the service now, and what the running container
  // was created with. null: unknown.
  configHash: string | null
  containerHash: string | null
  // Whether every file bind-mounted into the container is the one on disk.
  // They are read at boot and are in neither the image nor the compose hash
  // (config/ai.ts). null: unknown.
  configCurrent: boolean | null
}

export type RecreateDecision = "recreate" | "keep"

// `docker compose up` recreates the control plane whenever the image ID
// moved, and BuildKit gives a fully cached rebuild a new ID every time. The
// container is kept only when a recreate would reproduce it exactly: same
// image content, same compose configuration, same bind-mounted files, and
// running and healthy. Anything unknown recreates, as before.
export function recreateDecision(
  state: ControlState,
  force: boolean,
): RecreateDecision {
  if (force) return "recreate"
  if (!state.running || !state.healthy) return "recreate"
  if (state.sameImage !== true || state.configCurrent !== true)
    return "recreate"
  if (!state.configHash || state.configHash !== state.containerHash)
    return "recreate"
  return "keep"
}

// `docker compose config --hash SERVICE` prints `<service> <hash>` per line.
export function parseComposeHash(
  stdout: string,
  service: string,
): string | null {
  for (const line of stdout.split("\n")) {
    const [name, hash] = line.trim().split(/\s+/)
    if (name === service && hash && /^[0-9a-f]+$/.test(hash)) return hash
  }
  return null
}

// `docker compose config --images` prints one image per service. Only a
// single-image answer names this service's image for sure.
export function parseComposeImages(stdout: string | null): string | null {
  const lines = (stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length === 1 ? lines[0] : null
}

export type MountedFile = {
  source: string
  target: string
  // The host file's last write, in epoch milliseconds.
  modified: number | null
}

// The regular files the service bind-mounts (from `docker compose config
// --format json`), by their host path and their path in the container.
// Directories and sockets (the docker socket) are not read at boot.
export function bindMountedFiles(
  configJson: string | null,
): MountedFile[] | null {
  if (configJson === null) return null
  try {
    const services = (
      JSON.parse(configJson) as {
        services?: Record<string, { volumes?: unknown }>
      }
    ).services
    const volumes = services?.[SERVICE]?.volumes
    if (!Array.isArray(volumes)) return []
    const files: MountedFile[] = []
    for (const volume of volumes) {
      const { type, source, target } = (volume ?? {}) as {
        type?: unknown
        source?: unknown
        target?: unknown
      }
      if (type !== "bind" || typeof source !== "string") continue
      if (typeof target !== "string") continue
      try {
        const stat = statSync(source)
        if (stat.isFile())
          files.push({ source, target, modified: stat.mtimeMs })
      } catch {
        // Not there on the host: a recreate is what would create it.
      }
    }
    return files
  } catch {
    return null
  }
}

export function fileDigestOf(output: string): string | null {
  const digest = output.trim().split(/\s+/)[0]
  return digest && /^[0-9a-f]{64}$/.test(digest) ? digest : null
}

// The control plane's state from what docker answered. Every answer may be
// null; each unreadable part stays unknown, and unknown recreates.
export function deriveControlState(input: {
  container: string | null
  images: string | null
  hashes: string | null
  mounted: MountedFile[] | null
  // sha256 of each mounted file in the container and on the host, or null.
  digests: Array<{ running: string | null; host: string | null }>
  identity: (ref: string) => ImageIdentity | null
}): ControlState {
  const state: ControlState = {
    running: false,
    healthy: false,
    sameImage: null,
    configHash: null,
    containerHash: null,
    configCurrent: null,
  }
  if (input.container === null) return state
  try {
    const record = JSON.parse(input.container) as {
      State?: {
        Running?: unknown
        Health?: { Status?: unknown }
        StartedAt?: unknown
      }
      Image?: unknown
      Config?: { Labels?: Record<string, string | undefined> }
    }
    state.running = record.State?.Running === true
    const health = record.State?.Health?.Status
    state.healthy = health === undefined || health === "healthy"
    state.containerHash = record.Config?.Labels?.[CONFIG_HASH_LABEL] ?? null
    const ref = parseComposeImages(input.images)
    // The running image is read off the container itself: a rebuild has
    // usually dropped the record its ID names by now.
    const running = runningContainerOf(record, input.identity)
    if (ref && running)
      state.sameImage = sameImage(input.identity(ref), running.image)
    if (input.hashes !== null)
      state.configHash = parseComposeHash(input.hashes, SERVICE)
    if (input.mounted !== null) {
      // Equal digests cover a file replaced on the host (the mount keeps the
      // old inode). A file written in place shows the same bytes in the
      // container while the process still holds what it imported at boot, so
      // each must also be untouched since the container started.
      const startedAt =
        typeof record.State?.StartedAt === "string"
          ? epochMillis(record.State.StartedAt)
          : null
      const pairs = input.digests
      if (pairs.length !== input.mounted.length) state.configCurrent = false
      else if (
        pairs.some((pair) => pair.running === null || pair.host === null)
      )
        state.configCurrent = null
      else if (pairs.some((pair) => pair.running !== pair.host))
        state.configCurrent = false
      else
        state.configCurrent =
          input.mounted.length === 0
            ? true
            : unchangedSinceStart({
                modified: input.mounted.map((file) => file.modified),
                startedAt,
              })
    }
  } catch {
    // Unreadable is unknown, and unknown recreates.
  }
  return state
}

function capture(args: string[]): string | null {
  const result = Bun.spawnSync(["docker", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: INSPECT_TIMEOUT_MS,
  })
  if (result.exitCode !== 0) return null
  return result.stdout.toString()
}

export function readControlState(composeArgs: string[]): ControlState {
  const container = capture(["inspect", "--format", "{{json .}}", SERVICE])
  if (container === null) return deriveControlState(noAnswers)
  const mounted = bindMountedFiles(
    capture([...composeArgs, "config", "--format", "json"]),
  )
  return deriveControlState({
    container,
    images: capture([...composeArgs, "config", "--images"]),
    hashes: capture([...composeArgs, "config", "--hash", SERVICE]),
    mounted,
    digests: (mounted ?? []).map((file) => ({
      running: fileDigestOf(
        capture(["exec", SERVICE, "sha256sum", file.target]) ?? "",
      ),
      host: fileDigestOf(readHostFile(file.source)),
    })),
    identity: imageIdentity,
  })
}

const noAnswers = {
  container: null,
  images: null,
  hashes: null,
  mounted: null,
  digests: [],
  identity: imageIdentity,
}

function readHostFile(path: string): string {
  try {
    return sha256(readFileSync(path))
  } catch {
    return ""
  }
}

async function main() {
  if (existsSync("/.dockerenv") || process.env.OPEN_BOT_IN_DOCKER === "1") {
    console.error("run update on the host, not inside the open-bot container")
    process.exit(1)
  }

  const args = process.argv.slice(2)
  if (args[0] === "--fleet") {
    try {
      const { updateFleet } = await import("./update-fleet.ts")
      console.log(JSON.stringify(await updateFleet(args.slice(1))))
    } catch {
      console.error(
        "Fleet update stopped. Check readiness and reconcile any drained node before retrying.",
      )
      process.exitCode = 1
    }
    return
  }
  const flags = parseUpdateArgs(args)
  if (flags.help) {
    console.log(
      "usage: bun run update [-- --pull-viking] [-- --force] [-- --dev]\n       bun run update -- --fleet stage|next|rollback PLAN INVENTORY PILOT_DB",
    )
    return
  }
  if (flags.unknown.length > 0) {
    console.error(`unknown argument: ${flags.unknown[0]}`)
    process.exit(2)
  }
  if (flags.dev) {
    console.error(
      "note: --dev is no longer needed; product reports are always on",
    )
  }

  const daemon = Bun.spawnSync(["docker", "info"], {
    stdout: "ignore",
    stderr: "ignore",
  })
  if (daemon.exitCode !== 0) {
    console.error("docker daemon is not running")
    process.exit(1)
  }

  console.log("building desktop images")
  const buildCode = await runInherit("bun", [
    join(root, "scripts/build-images.ts"),
  ])
  if (buildCode !== 0) process.exit(buildCode)

  if (flags.pullViking) {
    console.log(`pulling ${vikingImage}`)
    const pullCode = await runInherit("docker", ["pull", vikingImage])
    if (pullCode !== 0) process.exit(pullCode)
  }

  const composeArgs = ["compose"]
  if (existsSync(envPath)) {
    composeArgs.push("--env-file", "deploy/.env")
  }
  composeArgs.push("-f", "deploy/compose.yml")

  console.log("building control plane")
  const controlBuildCode = await runInherit("docker", [...composeArgs, "build"])
  if (controlBuildCode !== 0) process.exit(controlBuildCode)

  const decision = recreateDecision(readControlState(composeArgs), flags.force)
  console.log(
    decision === "keep"
      ? "control plane already runs this image and configuration; keeping the container"
      : "recreating control plane",
  )
  const upCode = await runInherit("docker", [
    ...composeArgs,
    "up",
    "-d",
    ...(decision === "keep" ? ["--no-recreate"] : []),
    ...(flags.force ? ["--force-recreate"] : []),
  ])
  if (upCode !== 0) process.exit(upCode)

  const envSource = existsSync(envPath) ? readFileSync(envPath, "utf8") : ""
  const target = resolveHealthTarget(envSource)
  console.log(`waiting for ${target.healthUrl}`)

  let ready = false
  for (let i = 0; i < HEALTH_WAIT_SECONDS; i++) {
    try {
      const res = await fetch(target.healthUrl, {
        signal: AbortSignal.timeout(2_500),
      })
      if (res.ok) {
        ready = true
        break
      }
    } catch {
      // Still restarting
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  if (!ready) {
    console.error("control plane did not become ready")
    process.exit(1)
  }

  console.log("restarting running desktops")
  const recycleArgs = ["exec", "open-bot", "bun", "apps/control/src/recycle.ts"]
  if (flags.force) recycleArgs.push("--force")
  const recycleCode = await runInherit(
    "docker",
    recycleArgs,
    RECYCLE_TIMEOUT_MS,
  )
  if (recycleCode !== 0) {
    console.error("WARNING: desktop restart failed or timed out;")
    console.error(
      "affected desktops are asleep — start them from the dashboard",
    )
  }
  console.log(`updated ${target.displayUrl}`)
}

if (import.meta.main) await main()
