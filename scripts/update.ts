#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { imageIdentity, sameImage } from "../apps/control/src/image-identity.ts"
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
  // null: an image could not be read.
  sameImage: boolean | null
  // What compose would give the service now, and what the running container
  // was created with. null: unknown.
  configHash: string | null
  containerHash: string | null
}

export type RecreateDecision = "recreate" | "keep"

// `docker compose up` recreates the control plane whenever the image ID
// moved, and BuildKit gives a fully cached rebuild a new ID every time. The
// container is kept only when a recreate would reproduce it exactly: same
// image content, same compose configuration, and running. Anything unknown
// recreates, as before.
export function recreateDecision(
  state: ControlState,
  force: boolean,
): RecreateDecision {
  if (force) return "recreate"
  if (!state.running || state.sameImage !== true) return "recreate"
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
  const state: ControlState = {
    running: false,
    sameImage: null,
    configHash: null,
    containerHash: null,
  }
  const container = capture(["inspect", "--format", "{{json .}}", SERVICE])
  if (container === null) return state
  try {
    const record = JSON.parse(container) as {
      State?: { Running?: unknown }
      Image?: unknown
      Config?: { Labels?: Record<string, string | undefined> }
    }
    state.running = record.State?.Running === true
    state.containerHash = record.Config?.Labels?.[CONFIG_HASH_LABEL] ?? null
    const images = capture([...composeArgs, "config", "--images"])
    const ref = images
      ?.split("\n")
      .map((line) => line.trim())
      .find(Boolean)
    if (ref && typeof record.Image === "string") {
      state.sameImage = sameImage(
        imageIdentity(ref),
        imageIdentity(record.Image),
      )
    }
    const hashes = capture([...composeArgs, "config", "--hash", SERVICE])
    if (hashes !== null) state.configHash = parseComposeHash(hashes, SERVICE)
  } catch {
    // Unreadable is unknown, and unknown recreates.
  }
  return state
}

async function main() {
  if (existsSync("/.dockerenv") || process.env.OPEN_BOT_IN_DOCKER === "1") {
    console.error("run update on the host, not inside the open-bot container")
    process.exit(1)
  }

  const flags = parseUpdateArgs(process.argv.slice(2))
  if (flags.help) {
    console.log(
      "usage: bun run update [-- --pull-viking] [-- --force] [-- --dev]",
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
