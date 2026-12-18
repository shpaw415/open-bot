#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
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
  composeArgs.push("-f", "deploy/compose.yml", "up", "--build", "-d")

  console.log("recreating control plane")
  const upCode = await runInherit("docker", composeArgs)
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
