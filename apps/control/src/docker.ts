import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type Db,
  DEFAULT_AGENT_STEP_CAP,
  type Desktop,
  type ImageProvider,
  type Model3dProvider,
  type System1Provider,
  type VideoProvider,
  type VikingProvider,
  vikingProviderReady,
} from "@open-bot/db"
import { type PtyOptions, spawnDesktopPty } from "./project-shell"
import { withDesktopDisk } from "./disk-policy"
import { blockArgs, restartPolicy } from "./disk-storage"
import { manualPackages } from "./apt-snapshot"
import {
  CLI_BRIDGE_KEY,
  type CliId,
  type CliStatus,
  cliProviderById,
  cliProviders,
  parseCliStatus,
} from "./cli-bridge/providers"
import type { SubscriptionUsageSnapshot } from "./cli-bridge/subscription-usage"
import {
  desktopDefaults,
  personalMemoryLimits,
  screenLimits,
} from "./desktop-placement"
import {
  computerImage,
  controlName,
  githubToken,
  inDocker,
  maxDesktops,
  names,
  opencodeImage,
  teamVikingNames,
  vikingImage,
} from "./env"
import type { EventHub } from "./events"
import { startFileWatch, stopFileWatch } from "./file-watch"
import { HttpError } from "./http-error"
import { imageAuthReady } from "./image-providers"
import { isUploadPath } from "./join-file"
import { model3dAuthReady } from "./model3d-providers"
import { docker, sh } from "./shell"
import type { TeamMode } from "./team"
import type { VideoInventory } from "./video-inventory-sync"
import { videoAuthReady } from "./video-providers"
import { resolveVikingEmbedding } from "./viking-embedding-catalog"
import {
  codexBootstrapFromOpencodeAuth,
  type OpencodeAuthEntry,
  type ResolvedVikingVlm,
  resolveVikingVlm,
} from "./viking-models"
import {
  checkVikingEmbeddingCompatibility,
  diagnoseVikingStartupLog,
  parseVikingIndexEmbedding,
  type VikingIndexEmbedding,
  vikingCrashLoopError,
  vikingRebuildRequiredError,
} from "./viking-startup"
import {
  ensureVikingAccount,
  ensureVikingUser,
  reconcileVikingUserKey,
  vikingUserKey,
} from "./viking-user"

const starting = new Map<string, Promise<void>>()
// A start job that found the desktop's container already up: an ensure on
// a running desktop, not a boot. The desktop is up the whole time, so its
// phase stays "running" — reading these as "starting" made the dashboard
// drop to the starting state and re-run every desktop load on first visit.
const startingWarm = new Set<string>()
const seenRunning = new Map<string, { at: number; value: boolean }>()
const SEEN_RUNNING_TTL_MS = 2_000
const upRetried = new Map<string, number>()
// Deferred re-syncs that failed while the desktop was up get their retry
// from routed requests, but not from every one of them: once a minute.
export const DESKTOP_UP_RETRY_MS = 60_000
const startErrors = new Map<string, string>()

export function startError(userId: string) {
  return startErrors.get(userId) ?? ""
}

/** In-flight start promise for a user, if one is running. */
export function currentStart(userId: string) {
  return starting.get(userId)
}

// Serializes desktop start/stop/destroy per user. A stop racing a start used
// to slip between the start's isRunning checks and its waitHttp, leaving the
// start polling containers that were being torn down for the full timeout
// while every ensure() caller joined the hung job ("stuck in starting").
const lifecycleLocks = new Map<string, Promise<unknown>>()

async function withLifecycle<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = lifecycleLocks.get(userId) ?? Promise.resolve()
  const job = previous.catch(() => {}).then(fn)
  lifecycleLocks.set(userId, job)
  try {
    return await job
  } finally {
    if (lifecycleLocks.get(userId) === job) lifecycleLocks.delete(userId)
  }
}

export function controlBase(network: string) {
  if (inDocker) return "http://open-bot:8787"
  return `http://${gatewayCache.get(network) ?? "127.0.0.1"}:8787`
}

export function llmBase(network: string) {
  return `${controlBase(network)}/llm/v1`
}

const gatewayCache = new Map<string, string>()

async function ensureNetwork(network: string) {
  const exists = await sh(
    ["docker", "network", "inspect", network],
    undefined,
    30_000,
  )
  if (exists.code !== 0)
    await docker(["network", "create", network], undefined, 30_000)
  const gateway = (
    await docker(
      [
        "network",
        "inspect",
        "-f",
        "{{(index .IPAM.Config 0).Gateway}}",
        network,
      ],
      undefined,
      30_000,
    )
  ).trim()
  gatewayCache.set(network, gateway)
  if (inDocker && controlName) {
    const connected = await sh(
      [
        "docker",
        "network",
        "inspect",
        network,
        "-f",
        "{{range $k, $v := .Containers}}{{$v.Name}} {{end}}",
      ],
      undefined,
      30_000,
    )
    if (!connected.stdout.includes(controlName)) {
      await docker(
        ["network", "connect", "--alias", "open-bot", network, controlName],
        undefined,
        30_000,
      )
    }
  }
}

// A control recreate (compose up --build, docker restart) drops its
// connections to every desktop network — running desktops then lose DNS for
// the control container until their next start. ensureNetwork re-asserts the
// alias on desktop start; this covers the other direction at control boot for
// desktops that are already running.
export async function reconnectDesktopNetworks() {
  if (!inDocker || !controlName) return
  const listed = await sh(
    ["docker", "network", "ls", "--format", "{{.Name}}"],
    undefined,
    30_000,
  )
  for (const raw of listed.stdout.split("\n")) {
    const network = raw.trim()
    if (!network) continue
    const info = await sh(
      [
        "docker",
        "network",
        "inspect",
        "-f",
        "{{range $k, $v := .Containers}}{{$v.Name}} {{end}}",
        network,
      ],
      undefined,
      30_000,
    ).catch(() => ({ code: 1, stdout: "", stderr: "" }))
    if (info.code !== 0) continue
    const containers = info.stdout.split(" ").map((c) => c.trim())
    const sharedVikingName = teamVikingNames().container
    if (
      !containers.some((c) => c.startsWith("ob-oc-") || c === sharedVikingName)
    )
      continue
    if (containers.includes(controlName)) continue
    try {
      await docker(
        ["network", "connect", "--alias", "open-bot", network, controlName],
        undefined,
        30_000,
      )
      console.log(`reconnected control to desktop network ${network}`)
    } catch (error) {
      console.error(
        `could not reconnect control to ${network}: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  }
}

async function ensureVolume(name: string) {
  const exists = await sh(
    ["docker", "volume", "inspect", name],
    undefined,
    30_000,
  )
  if (exists.code !== 0)
    await docker(["volume", "create", name], undefined, 30_000)
}

async function captureAptSnapshot(container: string, homeVolume: string) {
  const exists = await sh(["docker", "inspect", container], undefined, 30_000)
  if (exists.code !== 0) return
  const dir = mkdtempSync(join(tmpdir(), "ob-apt-"))
  try {
    const copied = await sh(
      [
        "docker",
        "cp",
        `${container}:/var/lib/apt/extended_states`,
        join(dir, "extended_states"),
      ],
      undefined,
      60_000,
    )
    if (copied.code !== 0) return
    const names = manualPackages(
      readFileSync(join(dir, "extended_states"), "utf8"),
    )
    if (names.length === 0) return
    const written = await sh(
      [
        "docker",
        "run",
        "--rm",
        "-i",
        "--entrypoint",
        "sh",
        "-v",
        `${homeVolume}:/home/agent`,
        opencodeImage,
        "-c",
        "mkdir -p /home/agent/.open-bot && cat > /home/agent/.open-bot/apt-manual-snapshot",
      ],
      `${names.join("\n")}\n`,
      120_000,
    )
    if (written.code !== 0) {
      console.error(
        written.stderr.trim() || "could not snapshot installed packages",
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function imageReady(image: string) {
  const result = await sh(
    ["docker", "image", "inspect", image],
    undefined,
    30_000,
  )
  return result.code === 0
}

export async function runningCount() {
  const out = await docker([
    "ps",
    "-q",
    "--filter",
    "label=open-bot=1",
    "--filter",
    "label=open-bot-role=opencode",
  ])
  return out.split("\n").filter(Boolean).length
}

// A docker inspect answer is only meaningful when definite: exit 0 with a
// true/false body, or a missing-container error. A daemon hiccup (CLI
// failure, empty body, timeout) is unknown — reading it as "stopped" made
// live desktops report "desktop is not running" intermittently (#101),
// with the identical command succeeding on immediate retry.
export function runningVerdict(result: {
  code: number
  stdout: string
  stderr?: string
}): boolean | null {
  const out = result.stdout.trim()
  if (result.code === 0 && out === "true") return true
  if (result.code === 0 && out === "false") return false
  if (/no such (object|container)/i.test(result.stderr ?? "")) return false
  return null
}

export async function isRunning(name: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await Bun.sleep(250)
    const verdict = await sh(
      ["docker", "inspect", "-f", "{{.State.Running}}", name],
      undefined,
      30_000,
    )
      .then((result) => runningVerdict(result))
      .catch(() => null)
    if (verdict !== null) {
      seenRunning.set(name, { at: Date.now(), value: verdict })
      return verdict
    }
  }
  return false
}

function forgetRunning(container: string) {
  seenRunning.delete(container)
}

/** The phase a desktop reports while a start job is in flight. */
export function phaseDuringStart(warm: boolean): "starting" | "running" {
  return warm ? "running" : "starting"
}

export async function containerIp(name: string, network: string) {
  const ip = (
    await docker(
      [
        "inspect",
        "-f",
        `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
        name,
      ],
      undefined,
      30_000,
    )
  ).trim()
  if (!ip) throw new Error(`no address for ${name}`)
  return ip
}

async function waitHttp(
  name: string,
  network: string,
  port: number,
  path: string,
  headers?: HeadersInit,
  ms = 120000,
) {
  const start = Date.now()
  let last = "not started"
  // A container that stays non-running for this long is dead (crashed or
  // torn down mid-start) — waiting out the full timeout only wedges every
  // queued caller behind it.
  const downMs = 10_000
  let pollMs = 100
  let downSince: number | null = null
  while (Date.now() - start < ms) {
    if (await isRunning(name)) {
      downSince = null
      try {
        const ip = await containerIp(name, network)
        const response = await fetch(`http://${ip}:${port}${path}`, {
          headers,
          signal: AbortSignal.timeout(2000),
        })
        if (response.ok) return ip
        last = `${response.status}`
      } catch (error) {
        last = error instanceof Error ? error.message : "unreachable"
      }
    } else {
      if (downSince === null) downSince = Date.now()
      else if (Date.now() - downSince > downMs) {
        throw new Error(`${name} stopped while starting`)
      }
    }
    await Bun.sleep(pollMs)
    pollMs = Math.min(1000, pollMs * 2)
  }
  throw new Error(`${name} did not become ready (${last})`)
}

// Providers may be resolved before Docker creates the network. Bind the
// local development gateway only when writing the container configuration.
function managedEndpoint(endpoint: string | undefined, network: string) {
  const early = "http://127.0.0.1:8787"
  return endpoint?.startsWith(early + "/llm/managed/")
    ? controlBase(network) + endpoint.slice(early.length) : endpoint
}

function vikingServerConfig(
  rootKey: string,
  viking: VikingProvider,
  vlm: ResolvedVikingVlm,
  authMode?: "api_key" | "trusted",
  broker?: { base: string; token: string; network: string },
) {
  const embed = resolveVikingEmbedding(viking, broker)
  const network = broker?.network ?? teamVikingNames().network
  return {
    server: {
      host: "0.0.0.0",
      port: 1933,
      ...(authMode ? { auth_mode: authMode } : {}),
      root_api_key: rootKey,
    },
    storage: {
      workspace: "/data",
      vectordb: { name: "context", backend: "local", path: "/data" },
      agfs: { backend: "local", path: "/data" },
    },
    embedding: {
      dense: {
        provider: embed.provider,
        model: embed.model,
        api_key: embed.apiKey,
        ...(embed.apiBase ? { api_base: managedEndpoint(embed.apiBase, network) } : {}),
        dimension: embed.dimension,
        input: "text",
      },
    },
    vlm:
      vlm.backend === "openai-codex"
        ? {
            provider: "openai-codex",
            model: vlm.model,
            temperature: 0,
            max_retries: 2,
          }
        : {
            provider: vlm.backend,
            model: vlm.model,
            api_key: vlm.apiKey,
            ...(vlm.apiBase ? { api_base: managedEndpoint(vlm.apiBase, network) } : {}),
            temperature: 0,
            max_retries: 2,
          },
  }
}

export function vikingConfig(
  desktop: Desktop,
  viking: VikingProvider,
  vlm: ResolvedVikingVlm,
) {
  return vikingServerConfig(desktop.vikingKey, viking, vlm, undefined, {
    network: names(desktop.userId).network,
    base: llmBase(names(desktop.userId).network),
    token: desktop.llmToken,
  })
}

export type SharedVikingSpec = {
  rootKey: string
  viking: VikingProvider
  vlm: ResolvedVikingVlm
  memoryMb: number | null
  cpuCores: number | null
  codexBootstrap?: string | null
}

export type DesktopSharedVikingMode =
  | { mode: "managed"; spec: SharedVikingSpec }
  | { mode: "external" }
  | null

export type SharedProjectVolumeMount = {
  slug: string
  volume: string
  mountPath: string
  readOnly: boolean
}

const SHARED_PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SHARED_PROJECT_MOUNT_PREFIX = "/home/agent/workspace/shared/"

export async function ensureSharedProjectVolume(slug: string): Promise<string> {
  if (!SHARED_PROJECT_SLUG_RE.test(slug)) {
    throw new Error(`invalid shared project slug: ${slug}`)
  }
  const volume = `ob-proj-${slug}`
  const existed = await volumeExists(volume)
  if (!existed) {
    await docker(["volume", "create", volume], undefined, 30_000)
    const helperImage = (await imageReady(opencodeImage))
      ? opencodeImage
      : (await imageReady(vikingImage))
        ? vikingImage
        : null
    if (helperImage) {
      await sh(
        [
          "docker",
          "run",
          "--rm",
          "--entrypoint",
          "sh",
          "-v",
          `${volume}:/proj`,
          helperImage,
          "-c",
          "chown 1000:1000 /proj && chmod 755 /proj",
        ],
        undefined,
        30_000,
      ).catch(() => {})
    }
  }
  return volume
}

export async function destroySharedProjectVolume(slug: string): Promise<void> {
  if (!SHARED_PROJECT_SLUG_RE.test(slug)) return
  const volume = `ob-proj-${slug}`
  if (!(await volumeExists(volume))) return
  const helperImage = (await imageReady(opencodeImage))
    ? opencodeImage
    : (await imageReady(vikingImage))
      ? vikingImage
      : null
  if (helperImage) {
    await sh(
      [
        "docker",
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        "-v",
        `${volume}:/proj`,
        helperImage,
        "-c",
        "find /proj -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +",
      ],
      undefined,
      60_000,
    ).catch(() => {})
  }
  await sh(["docker", "volume", "rm", "-f", volume], undefined, 60_000).catch(
    () => {},
  )
}

export async function listSharedProjectVolumes(): Promise<string[]> {
  const result = await sh(
    [
      "docker",
      "volume",
      "ls",
      "--format",
      "{{.Name}}",
      "--filter",
      "name=ob-proj-",
    ],
    undefined,
    15_000,
  )
  if (result.code !== 0) return []
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((name) => /^ob-proj-[a-z0-9][a-z0-9-]*$/.test(name))
    .sort()
}

export async function destroyAllSharedProjectVolumes(): Promise<void> {
  const listed = await sh(
    ["docker", "volume", "ls", "-q", "--filter", "name=^ob-proj-"],
    undefined,
    30_000,
  ).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  if (listed.code !== 0) return
  for (const raw of listed.stdout.split("\n")) {
    const vol = raw.trim()
    if (!vol.startsWith("ob-proj-")) continue
    const slug = vol.slice("ob-proj-".length)
    if (SHARED_PROJECT_SLUG_RE.test(slug)) {
      await destroySharedProjectVolume(slug)
    }
  }
}

export async function desktopSharedProjectMounts(
  userId: string,
): Promise<Array<{
  volume: string
  mountPath: string
  readOnly: boolean
}> | null> {
  const n = names(userId)
  const result = await sh(
    ["docker", "inspect", "--format", "{{json .Mounts}}", n.opencode],
    undefined,
    15_000,
  )
  if (result.code !== 0) return null
  return parseSharedProjectMounts(result.stdout)
}

export function parseSharedProjectMounts(raw: string) {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    const mounts: Array<{
      volume: string
      mountPath: string
      readOnly: boolean
    }> = []
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue
      const row = item as {
        Type?: unknown
        Name?: unknown
        Destination?: unknown
        RW?: unknown
      }
      if (
        row.Type === "volume" &&
        typeof row.Name === "string" &&
        row.Name.startsWith("ob-proj-") &&
        typeof row.Destination === "string" &&
        row.Destination.startsWith(SHARED_PROJECT_MOUNT_PREFIX)
      ) {
        mounts.push({
          volume: row.Name,
          mountPath: row.Destination,
          readOnly: row.RW === false,
        })
      }
    }
    return mounts.sort((a, b) => a.mountPath.localeCompare(b.mountPath))
  } catch {
    return null
  }
}

const SHARED_VIKING_LOCK_KEY = "__shared_viking__"
const DEFAULT_SHARED_VIKING_MEM_MB = 3072
const DEFAULT_SHARED_VIKING_CPUS = 2

function sharedVikingContainerArgs(spec: SharedVikingSpec): string[] {
  const tv = teamVikingNames()
  const memMb =
    spec.memoryMb && spec.memoryMb >= 512
      ? spec.memoryMb
      : DEFAULT_SHARED_VIKING_MEM_MB
  const cpus =
    spec.cpuCores && spec.cpuCores >= 0.5
      ? spec.cpuCores
      : DEFAULT_SHARED_VIKING_CPUS
  return [
    "--name",
    tv.container,
    "--network",
    tv.network,
    "--network-alias",
    "viking",
    "--label",
    "open-bot-role=viking-team",
    "--memory",
    `${memMb}m`,
    "--cpus",
    String(cpus),
    "-e",
    `OPENVIKING_CONF_CONTENT=${JSON.stringify(vikingServerConfig(spec.rootKey, spec.viking, spec.vlm, "trusted"))}`,
    ...(spec.vlm.backend === "openai-codex"
      ? [
          "-e",
          `OPENVIKING_CODEX_BOOTSTRAP_PATH=${VIKING_CODEX_BOOTSTRAP_PATH}`,
          "-e",
          `OPENVIKING_CODEX_AUTH_PATH=${VIKING_CODEX_AUTH_PATH}`,
        ]
      : []),
    "-v",
    `${tv.volume}:/data`,
    vikingImage,
  ]
}

export async function sharedVikingRunning(): Promise<boolean> {
  return isRunning(teamVikingNames().container)
}

export async function sharedVikingEndpoint(): Promise<string> {
  const tv = teamVikingNames()
  const ip = await containerIp(tv.container, tv.network)
  return `http://${ip}:1933`
}

export async function desktopVikingEndpoint(
  userId: string,
): Promise<string | null> {
  const n = names(userId)
  if (!(await isRunning(n.viking))) return null
  const ip = await containerIp(n.viking, n.network)
  return `http://${ip}:1933`
}

export async function syncSharedVikingCodexAuth(
  content: string | null,
): Promise<boolean> {
  if (!content) return false
  const tv = teamVikingNames()
  if (!(await isRunning(tv.container))) return false
  const written = await sh(
    [
      "docker",
      "exec",
      "-i",
      tv.container,
      "sh",
      "-c",
      `mkdir -p /app/.openviking && cat > ${VIKING_CODEX_BOOTSTRAP_PATH} && chmod 600 ${VIKING_CODEX_BOOTSTRAP_PATH}`,
    ],
    content,
    30_000,
  )
  return written.code === 0
}

const BACKUP_DIR_RE = /^context\.reindex-[a-zA-Z0-9._-]+$/

async function volumeExists(volume: string): Promise<boolean> {
  const result = await sh(
    ["docker", "volume", "inspect", volume],
    undefined,
    15_000,
  ).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  return result.code === 0
}

export async function readVikingIndexEmbeddingFromVolume(
  volume: string,
): Promise<VikingIndexEmbedding | null> {
  if (!(await volumeExists(volume))) return null
  if (!(await imageReady(vikingImage))) return null
  const result = await sh(
    [
      "docker",
      "run",
      "--rm",
      "--entrypoint",
      "cat",
      "-v",
      `${volume}:/data:ro`,
      vikingImage,
      "/data/vectordb/context/collection_meta.json",
    ],
    undefined,
    15_000,
  ).catch(() => null)
  if (!result || result.code !== 0 || !result.stdout.trim()) return null
  return parseVikingIndexEmbedding(result.stdout)
}

export async function readDesktopVikingIndexEmbedding(
  userId: string,
): Promise<VikingIndexEmbedding | null> {
  return readVikingIndexEmbeddingFromVolume(names(userId).vikingData)
}

export async function readSharedVikingIndexEmbedding(): Promise<VikingIndexEmbedding | null> {
  return readVikingIndexEmbeddingFromVolume(teamVikingNames().volume)
}

export async function rotateVikingVectorIndex(
  volume: string,
  backupTag: string,
): Promise<{ rotated: boolean; backupDir: string | null }> {
  const safeTag = backupTag.replace(/[^a-zA-Z0-9._-]/g, "")
  if (!safeTag) throw new Error("invalid backup tag")
  const backupDir = `context.reindex-${safeTag}`
  if (!BACKUP_DIR_RE.test(backupDir)) throw new Error("invalid backup dir")
  if (!(await volumeExists(volume))) {
    return { rotated: false, backupDir: null }
  }
  const result = await sh(
    [
      "docker",
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      "-v",
      `${volume}:/data`,
      vikingImage,
      "-c",
      `if [ -d /data/vectordb/context ]; then mv /data/vectordb/context "/data/vectordb/${backupDir}" && printf rotated; else printf empty; fi`,
    ],
    undefined,
    30_000,
  )
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() ||
        result.stdout.trim() ||
        "could not rotate OpenViking vector index",
    )
  }
  return result.stdout.trim() === "rotated"
    ? { rotated: true, backupDir }
    : { rotated: false, backupDir: null }
}

export async function restoreVikingVectorIndex(
  volume: string,
  backupDir: string,
): Promise<boolean> {
  if (!BACKUP_DIR_RE.test(backupDir)) return false
  if (!(await volumeExists(volume))) return false
  const result = await sh(
    [
      "docker",
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      "-v",
      `${volume}:/data`,
      vikingImage,
      "-c",
      `if [ -d "/data/vectordb/${backupDir}" ]; then rm -rf /data/vectordb/context && mv "/data/vectordb/${backupDir}" /data/vectordb/context && printf restored; fi`,
    ],
    undefined,
    30_000,
  ).catch(() => null)
  return Boolean(
    result && result.code === 0 && result.stdout.trim() === "restored",
  )
}

export async function cleanupVikingVectorBackup(
  volume: string,
  backupDir: string,
): Promise<void> {
  if (!BACKUP_DIR_RE.test(backupDir)) return
  if (!(await volumeExists(volume))) return
  await sh(
    [
      "docker",
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      "-v",
      `${volume}:/data`,
      vikingImage,
      "-c",
      `rm -rf "/data/vectordb/${backupDir}"`,
    ],
    undefined,
    30_000,
  ).catch(() => {})
}

async function checkVikingDimensionBeforeStart(
  volume: string,
  viking: VikingProvider,
  surface: "memory" | "team",
): Promise<void> {
  const existing = await readVikingIndexEmbeddingFromVolume(volume)
  if (!existing) return
  const embed = resolveVikingEmbedding(viking)
  const mismatch = checkVikingEmbeddingCompatibility(existing, {
    provider: embed.provider,
    model: embed.model,
    dimension: embed.dimension,
  })
  if (mismatch && mismatch.kind === "dimension") {
    throw vikingRebuildRequiredError({
      existing,
      existingDimension: existing.dimension,
      expectedModel: embed.model,
      expectedDimension: embed.dimension,
      surface,
    })
  }
}

async function diagnoseVikingFailure(
  container: string,
  volume: string,
  viking: VikingProvider,
  surface: "memory" | "team",
): Promise<HttpError | null> {
  const embed = resolveVikingEmbedding(viking)
  const existing = await readVikingIndexEmbeddingFromVolume(volume)
  const mismatch = checkVikingEmbeddingCompatibility(existing, {
    provider: embed.provider,
    model: embed.model,
    dimension: embed.dimension,
  })
  if (mismatch) {
    await sh(["docker", "stop", "-t", "5", container], undefined, 30_000).catch(
      () => {},
    )
    forgetRunning(container)
    return vikingRebuildRequiredError({
      existing,
      existingDimension: existing?.dimension ?? 0,
      expectedModel: embed.model,
      expectedDimension: embed.dimension,
      surface,
    })
  }
  const logs = await sh(
    ["docker", "logs", "--tail", "200", container],
    undefined,
    15_000,
  ).catch(() => null)
  if (!logs) return null
  const combined = `${logs.stdout}\n${logs.stderr}`
  const diagnosis = diagnoseVikingStartupLog(combined)
  if (!diagnosis) return null
  if (diagnosis.kind === "rebuild_required") {
    await sh(["docker", "stop", "-t", "5", container], undefined, 30_000).catch(
      () => {},
    )
    forgetRunning(container)
    return vikingRebuildRequiredError({
      existing,
      existingDimension: diagnosis.existingDimension,
      expectedModel: embed.model,
      expectedDimension: diagnosis.expectedDimension,
      surface,
    })
  }
  if (diagnosis.kind === "metadata_rebuild_required") {
    await sh(["docker", "stop", "-t", "5", container], undefined, 30_000).catch(
      () => {},
    )
    forgetRunning(container)
    return vikingRebuildRequiredError({
      existing,
      existingDimension: existing?.dimension ?? embed.dimension,
      expectedModel: embed.model,
      expectedDimension: embed.dimension,
      surface,
    })
  }
  await sh(["docker", "stop", "-t", "5", container], undefined, 30_000).catch(
    () => {},
  )
  forgetRunning(container)
  return vikingCrashLoopError(diagnosis.detail)
}

export async function ensureSharedViking(
  spec: SharedVikingSpec,
): Promise<string> {
  return withLifecycle(SHARED_VIKING_LOCK_KEY, async () => {
    if (!(await imageReady(vikingImage))) {
      throw new HttpError(
        503,
        `OpenViking image ${vikingImage} is not present. Pull it, then try again.`,
        "viking_image_missing",
      )
    }
    const tv = teamVikingNames()
    await checkVikingDimensionBeforeStart(tv.volume, spec.viking, "team")
    await ensureNetwork(tv.network)
    await ensureVolume(tv.volume)
    const args = sharedVikingContainerArgs(spec)
    const desired = JSON.stringify(
      vikingServerConfig(spec.rootKey, spec.viking, spec.vlm, "trusted"),
    )
    let running = await isRunning(tv.container)
    if (running) {
      const current = await currentVikingConf(tv.container)
      if (current !== desired) {
        await removeAndRunDetached(tv.container, args)
        running = false
      }
    } else {
      await removeAndRunDetached(tv.container, args)
    }
    let ready: { ip: string; healed: boolean }
    try {
      ready = await waitReadyWithHeal(
        tv.container,
        tv.network,
        1933,
        "/health",
        undefined,
        180_000,
        args,
      )
    } catch (error) {
      const diagnosed = await diagnoseVikingFailure(
        tv.container,
        tv.volume,
        spec.viking,
        "team",
      )
      if (diagnosed) throw diagnosed
      throw error
    }
    if (spec.vlm.backend === "openai-codex" && spec.codexBootstrap) {
      await syncSharedVikingCodexAuth(spec.codexBootstrap).catch(() => false)
    }
    await ensureVikingAccount(
      `http://${ready.ip}:1933`,
      spec.rootKey,
      "company",
      "ob_admin",
    )
    return `http://${ready.ip}:1933`
  })
}

export async function syncSharedViking(
  spec: SharedVikingSpec,
): Promise<boolean> {
  return withLifecycle(SHARED_VIKING_LOCK_KEY, async () => {
    const tv = teamVikingNames()
    const desired = JSON.stringify(
      vikingServerConfig(spec.rootKey, spec.viking, spec.vlm, "trusted"),
    )
    const running = await isRunning(tv.container)
    if (running) {
      const current = await currentVikingConf(tv.container)
      if (current === desired) {
        if (spec.vlm.backend === "openai-codex" && spec.codexBootstrap) {
          await syncSharedVikingCodexAuth(spec.codexBootstrap).catch(
            () => false,
          )
        }
        await applySharedVikingLimits(spec.memoryMb, spec.cpuCores).catch(
          () => false,
        )
        return false
      }
    }
    if (!(await imageReady(vikingImage))) {
      throw new HttpError(
        503,
        `OpenViking image ${vikingImage} is not present. Pull it, then try again.`,
        "viking_image_missing",
      )
    }
    await checkVikingDimensionBeforeStart(tv.volume, spec.viking, "team")
    await ensureNetwork(tv.network)
    await ensureVolume(tv.volume)
    const args = sharedVikingContainerArgs(spec)
    await removeAndRunDetached(tv.container, args)
    let ready: { ip: string; healed: boolean }
    try {
      ready = await waitReadyWithHeal(
        tv.container,
        tv.network,
        1933,
        "/health",
        undefined,
        180_000,
        args,
      )
    } catch (error) {
      const diagnosed = await diagnoseVikingFailure(
        tv.container,
        tv.volume,
        spec.viking,
        "team",
      )
      if (diagnosed) throw diagnosed
      throw error
    }
    if (spec.vlm.backend === "openai-codex" && spec.codexBootstrap) {
      await syncSharedVikingCodexAuth(spec.codexBootstrap).catch(() => false)
    }
    await ensureVikingAccount(
      `http://${ready.ip}:1933`,
      spec.rootKey,
      "company",
      "ob_admin",
    )
    return true
  })
}

export async function rotateAndStartSharedViking(
  spec: SharedVikingSpec,
  backupTag: string,
): Promise<{ baseUrl: string; volume: string; backupDir: string | null }> {
  return withLifecycle(SHARED_VIKING_LOCK_KEY, async () => {
    if (!(await imageReady(vikingImage))) {
      throw new HttpError(
        503,
        `OpenViking image ${vikingImage} is not present. Pull it, then try again.`,
        "viking_image_missing",
      )
    }
    const tv = teamVikingNames()
    forgetRunning(tv.container)
    await sh(["docker", "stop", "-t", "15", tv.container], undefined, 90_000)
    forgetRunning(tv.container)
    await ensureNetwork(tv.network)
    await ensureVolume(tv.volume)
    const { backupDir } = await rotateVikingVectorIndex(tv.volume, backupTag)
    const args = sharedVikingContainerArgs(spec)
    try {
      await removeAndRunDetached(tv.container, args)
      const ready = await waitReadyWithHeal(
        tv.container,
        tv.network,
        1933,
        "/health",
        undefined,
        180_000,
        args,
      )
      if (spec.vlm.backend === "openai-codex" && spec.codexBootstrap) {
        await syncSharedVikingCodexAuth(spec.codexBootstrap).catch(() => false)
      }
      const baseUrl = `http://${ready.ip}:1933`
      await ensureVikingAccount(baseUrl, spec.rootKey, "company", "ob_admin")
      return { baseUrl, volume: tv.volume, backupDir }
    } catch (error) {
      const diagnosed = await diagnoseVikingFailure(
        tv.container,
        tv.volume,
        spec.viking,
        "team",
      )
      await sh(
        ["docker", "stop", "-t", "5", tv.container],
        undefined,
        30_000,
      ).catch(() => {})
      forgetRunning(tv.container)
      if (backupDir) {
        await restoreVikingVectorIndex(tv.volume, backupDir)
      }
      if (diagnosed) throw diagnosed
      throw error
    }
  })
}

export async function applySharedVikingLimits(
  memoryMb: number | null,
  cpuCores: number | null,
): Promise<boolean> {
  const tv = teamVikingNames()
  if (!(await isRunning(tv.container))) return false
  const mem =
    memoryMb && memoryMb >= 512 ? memoryMb : DEFAULT_SHARED_VIKING_MEM_MB
  const cpus =
    cpuCores && cpuCores >= 0.5 ? cpuCores : DEFAULT_SHARED_VIKING_CPUS
  const result = await sh(
    [
      "docker",
      "update",
      "--memory",
      `${mem}m`,
      "--memory-swap",
      `${mem * 2}m`,
      "--cpus",
      String(cpus),
      tv.container,
    ],
    undefined,
    30_000,
  )
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || "docker update failed",
    )
  }
  return true
}

async function stopSharedVikingInner(): Promise<void> {
  const tv = teamVikingNames()
  forgetRunning(tv.container)
  // Allow the vector index snapshot to flush before Docker escalates to KILL.
  await sh(["docker", "stop", "-t", "60", tv.container], undefined, 90_000)
  forgetRunning(tv.container)
}

export async function stopSharedViking(): Promise<void> {
  await withLifecycle(SHARED_VIKING_LOCK_KEY, () => stopSharedVikingInner())
}

/** Hold the shared-Viking lifecycle lock while stopped (prevents concurrent boot during restore). */
export async function withSharedVikingStopped<T>(
  fn: (stop: () => Promise<void>) => Promise<T>,
): Promise<T> {
  return withLifecycle(SHARED_VIKING_LOCK_KEY, () =>
    fn(() => stopSharedVikingInner()),
  )
}

export async function destroySharedViking(): Promise<void> {
  await withLifecycle(SHARED_VIKING_LOCK_KEY, async () => {
    const tv = teamVikingNames()
    forgetRunning(tv.container)
    await sh(["docker", "rm", "-f", tv.container], undefined, 60_000)
    await sh(["docker", "volume", "rm", "-f", tv.volume], undefined, 60_000)
    await sh(["docker", "network", "rm", tv.network], undefined, 30_000)
  })
}

export async function desktopUsesSharedViking(
  userId: string,
): Promise<boolean | null> {
  const n = names(userId)
  const result = await sh(
    ["docker", "inspect", "--format", "{{json .Config.Env}}", n.opencode],
    undefined,
    15_000,
  )
  if (result.code !== 0) return null
  try {
    const env = JSON.parse(result.stdout) as unknown
    if (!Array.isArray(env)) return null
    const match = env.find(
      (item): item is string =>
        typeof item === "string" && item.startsWith("OPENVIKING_URL="),
    )
    if (!match) return null
    return match.slice("OPENVIKING_URL=".length).endsWith("/viking")
  } catch {
    return null
  }
}

const VIKING_CODEX_BOOTSTRAP_PATH = "/app/.openviking/codex-bootstrap.json"
const VIKING_CODEX_AUTH_PATH = "/app/.openviking/codex_auth.json"

// Read the desktop's OpenCode auth.json straight from its home volume —
// works whether or not the opencode container is up (the Viking container
// is created first, so its VLM resolution cannot wait for OpenCode).
async function readOpencodeAuthFromVolume(
  userId: string,
  asAgent = false,
): Promise<Record<string, OpencodeAuthEntry> | null> {
  const n = names(userId)
  const result = await sh(
    [
      "docker",
      "run",
      "--rm",
      ...(asAgent ? ["--user", "agent", "--network", "none"] : []),
      "--entrypoint",
      "cat",
      "-v",
      `${n.home}:/home/agent:ro`,
      opencodeImage,
      "/home/agent/.local/share/opencode/auth.json",
    ],
    undefined,
    30_000,
  )
  if (result.code !== 0) return null
  try {
    const parsed: unknown = JSON.parse(result.stdout)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, OpencodeAuthEntry>
  } catch {
    return null
  }
}

// Write the converted Codex bootstrap file into the running Viking
// container. OpenCode stays the token-refresh owner: OpenViking's
// external mode re-reads this file whenever the tokens change. Re-synced
// on every desktop start so a refreshed OpenCode login propagates.
export async function syncVikingCodexAuth(userId: string): Promise<boolean> {
  const n = names(userId)
  if (!(await isRunning(n.viking))) return false
  const auth =
    (await captureOpencodeAuth(userId).catch(() => null)) ??
    (await readOpencodeAuthFromVolume(userId))
  const content = codexBootstrapFromOpencodeAuth(
    auth as Record<string, OpencodeAuthEntry> | null,
  )
  if (!content) return false
  const written = await sh(
    [
      "docker",
      "exec",
      "-i",
      n.viking,
      "sh",
      "-c",
      `mkdir -p /app/.openviking && cat > ${VIKING_CODEX_BOOTSTRAP_PATH} && chmod 600 ${VIKING_CODEX_BOOTSTRAP_PATH}`,
    ],
    content,
    30_000,
  )
  return written.code === 0
}

async function runDetached(args: string[]) {
  await docker(
    [
      "run",
      "-d",
      "--label",
      "open-bot=1",
      // Crash/OOM self-heal and come-back-after-host-reboot. Explicit docker
      // stop (sleep) still keeps the container down.
      "--restart",
      restartPolicy(args),
      ...args,
    ],
    undefined,
    120_000,
  )
}

// Removes any leftover container with this name before running, and retries
// once on a name conflict: two starters (recycle process, control boot sweep)
// can race the rm and the run; each pass removes whatever holds the name, so
// loop a few times instead of giving up after one retry.
async function removeAndRunDetached(name: string, args: string[]) {
  for (let attempt = 0; ; attempt += 1) {
    await sh(["docker", "rm", "-f", name], undefined, 60_000)
    try {
      await runDetached(args)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/already in use/i.test(message) || attempt >= 4) throw error
      await Bun.sleep(2000)
    }
  }
}

function vikingContainerArgs(
  n: ReturnType<typeof names>,
  desktop: Desktop,
  viking: VikingProvider,
  vlm: ResolvedVikingVlm,
  hard: number,
): string[] {
  return [
    ...blockArgs("viking", hard),
    "--name",
    n.viking,
    "--network",
    n.network,
    "--network-alias",
    "viking",
    "--label",
    "open-bot-role=viking",
    "--label",
    `open-bot-user=${n.key}`,
    "--memory",
    `${personalMemoryLimits.memoryMb}m`,
    "--cpus",
    String(personalMemoryLimits.cpuCores),
    "-e",
    `OPENVIKING_CONF_CONTENT=${JSON.stringify(vikingConfig(desktop, viking, vlm))}`,
    ...(vlm.backend === "openai-codex"
      ? [
          "-e",
          `OPENVIKING_CODEX_BOOTSTRAP_PATH=${VIKING_CODEX_BOOTSTRAP_PATH}`,
          "-e",
          `OPENVIKING_CODEX_AUTH_PATH=${VIKING_CODEX_AUTH_PATH}`,
        ]
      : []),
    "-v",
    `${n.vikingData}:/data`,
    vikingImage,
  ]
}

export function mergeOpencodeAuth(
  volumeAuth: Record<string, OpencodeAuthEntry> | null,
  teamAuth: Record<string, OpencodeAuthEntry> | null,
  brokerToken?: string,
): Record<string, OpencodeAuthEntry> | null {
  if (!volumeAuth && !teamAuth) return null
  const merged = { ...(volumeAuth ?? {}), ...(teamAuth ?? {}) }
  if (
    brokerToken &&
    merged.openai?.type === "api" &&
    merged.openai.key === brokerToken
  ) {
    delete merged.openai
  }
  return merged
}

async function currentVikingConf(name: string): Promise<string | null> {
  const result = await sh(
    ["docker", "inspect", "--format", "{{json .Config.Env}}", name],
    undefined,
    15_000,
  )
  if (result.code !== 0) return null
  try {
    const env = JSON.parse(result.stdout) as unknown
    if (!Array.isArray(env)) return null
    const prefix = "OPENVIKING_CONF_CONTENT="
    const match = env.find(
      (item): item is string =>
        typeof item === "string" && item.startsWith(prefix),
    )
    return match ? match.slice(prefix.length) : null
  } catch {
    return null
  }
}

function withPersonalLifecycle<T>(
  db: Db,
  userId: string,
  start: (hard: number) => Promise<T>,
) {
  return withLifecycle(userId, () => withDesktopDisk(db, userId, start))
}

export async function syncViking(
  userId: string,
  desktop: Desktop,
  viking: VikingProvider | null,
  chatKeys: ChatKeyEntry[] = [],
  teamOpencodeAuth: Record<string, OpencodeAuthEntry> | null = null,
  db: Db,
): Promise<boolean> {
  if (!vikingProviderReady(viking)) return false
  const n = names(userId)
  if (!(await isRunning(n.viking))) return false
  return withPersonalLifecycle(db, userId, async (hard) => {
    if (!(await isRunning(n.viking))) return false
    const auth =
      viking.vlmSource === "opencode"
        ? mergeOpencodeAuth(
            ((await captureOpencodeAuth(userId).catch(() => null)) as Record<
              string,
              OpencodeAuthEntry
            > | null) ?? (await readOpencodeAuthFromVolume(userId)),
            teamOpencodeAuth,
            desktop.llmToken,
          )
        : null
    const resolution = resolveVikingVlm(
      viking,
      auth,
      (slug) => chatKeys.find((entry) => entry.slug === slug)?.key ?? "",
    )
    if ("error" in resolution) throw new Error(resolution.error)
    if ("pluginEmbeddingId" in viking) await ensureNetwork(n.network)
    const desired = JSON.stringify(
      vikingConfig(desktop, viking, resolution.vlm),
    )
    const current = await currentVikingConf(n.viking)
    if (current === desired) {
      if (resolution.vlm.backend === "openai-codex") {
        await syncVikingCodexAuth(userId).catch(() => false)
      }
      return false
    }
    await checkVikingDimensionBeforeStart(n.vikingData, viking, "memory")
    const args = vikingContainerArgs(n, desktop, viking, resolution.vlm, hard)
    await removeAndRunDetached(n.viking, args)
    let ready: { ip: string; healed: boolean }
    try {
      ready = await waitReadyWithHeal(
        n.viking,
        n.network,
        1933,
        "/health",
        undefined,
        180_000,
        args,
      )
    } catch (error) {
      const diagnosed = await diagnoseVikingFailure(
        n.viking,
        n.vikingData,
        viking,
        "memory",
      )
      if (diagnosed) throw diagnosed
      throw error
    }
    if (resolution.vlm.backend === "openai-codex") {
      await syncVikingCodexAuth(userId).catch(() => false)
    }
    await ensureVikingUser(`http://${ready.ip}:1933`, desktop.vikingKey)
    await reconcileVikingUserKey(`http://${ready.ip}:1933`, desktop.vikingKey)
    return true
  })
}

export async function rotateAndStartDesktopViking(
  userId: string,
  desktop: Desktop,
  viking: VikingProvider | null,
  backupTag: string,
  chatKeys: ChatKeyEntry[] = [],
  teamOpencodeAuth: Record<string, OpencodeAuthEntry> | null = null,
  db: Db,
): Promise<{ baseUrl: string; volume: string; backupDir: string | null }> {
  if (!vikingProviderReady(viking)) {
    throw new HttpError(
      503,
      "Set OpenViking models in Config before rebuilding the memory index.",
      "viking_models_missing",
    )
  }
  return withPersonalLifecycle(db, userId, async (hard) => {
    if (!(await imageReady(vikingImage))) {
      throw new HttpError(
        503,
        `OpenViking image ${vikingImage} is not present. Pull it, then try again.`,
        "viking_image_missing",
      )
    }
    const n = names(userId)
    const auth =
      viking.vlmSource === "opencode"
        ? mergeOpencodeAuth(
            ((await captureOpencodeAuth(userId).catch(() => null)) as Record<
              string,
              OpencodeAuthEntry
            > | null) ?? (await readOpencodeAuthFromVolume(userId)),
            teamOpencodeAuth,
            desktop.llmToken,
          )
        : null
    const resolution = resolveVikingVlm(
      viking,
      auth,
      (slug) => chatKeys.find((entry) => entry.slug === slug)?.key ?? "",
    )
    if ("error" in resolution) {
      throw new HttpError(503, resolution.error, "viking_vlm_unresolved")
    }
    forgetRunning(n.viking)
    await sh(["docker", "stop", "-t", "60", n.viking], undefined, 90_000)
    forgetRunning(n.viking)
    await ensureNetwork(n.network)
    if (!hard) await ensureVolume(n.vikingData)
    const { backupDir } = await rotateVikingVectorIndex(n.vikingData, backupTag)
    const args = vikingContainerArgs(n, desktop, viking, resolution.vlm, hard)
    try {
      await removeAndRunDetached(n.viking, args)
      const ready = await waitReadyWithHeal(
        n.viking,
        n.network,
        1933,
        "/health",
        undefined,
        180_000,
        args,
      )
      if (resolution.vlm.backend === "openai-codex") {
        await syncVikingCodexAuth(userId).catch(() => false)
      }
      const baseUrl = `http://${ready.ip}:1933`
      await ensureVikingUser(baseUrl, desktop.vikingKey)
      await reconcileVikingUserKey(baseUrl, desktop.vikingKey)
      return { baseUrl, volume: n.vikingData, backupDir }
    } catch (error) {
      const diagnosed = await diagnoseVikingFailure(
        n.viking,
        n.vikingData,
        viking,
        "memory",
      )
      await sh(
        ["docker", "stop", "-t", "5", n.viking],
        undefined,
        30_000,
      ).catch(() => {})
      forgetRunning(n.viking)
      if (backupDir) {
        await restoreVikingVectorIndex(n.vikingData, backupDir)
      }
      if (diagnosed) throw diagnosed
      throw error
    }
  })
}

export async function startDesktop(
  userId: string,
  desktop: Desktop,
  viking: VikingProvider | null,
  image: ImageProvider | null = null,
  system1: System1Provider | null = null,
  video: (VideoProvider & { inventory?: VideoInventory }) | null = null,
  model3d: Model3dProvider | null = null,
  chatKeys: ChatKeyEntry[] = [],
  teamOpencodeAuth: Record<string, OpencodeAuthEntry> | null = null,
  sharedViking: DesktopSharedVikingMode = null,
  sharedProjectMounts: SharedProjectVolumeMount[] = [],
  mode: TeamMode = "personal",
  db: Db,
) {
  const existing = starting.get(userId)
  if (existing) return existing
  // The async start route returns before the probe settles. Pollers must not
  // mistake the previous failure for this retry, or queue two cold boots.
  startErrors.delete(userId)
  const up = await desktopAlreadyUp(userId, sharedViking?.mode ?? false)
  const concurrent = starting.get(userId)
  if (concurrent) return concurrent
  if (up) {
    startFileWatch(userId)
    desktopUpRetry(userId)
    return
  }
  const container = names(userId).opencode
  const seen = seenRunning.get(container)
  if (seen?.value && Date.now() - seen.at < SEEN_RUNNING_TTL_MS)
    startingWarm.add(userId)
  const job = withPersonalLifecycle(db, userId, async (hard) => {
    if (await isRunning(container)) startingWarm.add(userId)
    else startingWarm.delete(userId)
    await startDesktopInner(
      userId,
      desktop,
      viking,
      image,
      system1,
      video,
      model3d,
      chatKeys,
      teamOpencodeAuth,
      sharedViking,
      sharedProjectMounts,
      mode,
      hard,
    )
  })
    .catch((error: unknown) => {
      startErrors.set(
        userId,
        error instanceof Error ? error.message : "desktop start failed",
      )
      throw error
    })
    .finally(() => {
      starting.delete(userId)
      startingWarm.delete(userId)
    })
  starting.set(userId, job)
  return job
}

export const SIDECAR_CHECK_MS = 15_000
const sidecarsChecked = new Map<string, number>()

async function alive(name: string): Promise<boolean> {
  try {
    return Boolean(await isRunning(name))
  } catch {
    return false
  }
}

export async function desktopAlreadyUp(
  userId: string,
  sharedViking: "managed" | "external" | false = false,
): Promise<boolean> {
  if (starting.has(userId)) return false
  const n = names(userId)
  const seen = seenRunning.get(n.opencode)
  const up =
    seen && Date.now() - seen.at < SEEN_RUNNING_TTL_MS
      ? seen.value
      : await alive(n.opencode)
  if (!up) return false
  const now = Date.now()
  if (now - (sidecarsChecked.get(userId) ?? 0) < SIDECAR_CHECK_MS) return true
  sidecarsChecked.set(userId, now)
  const sidecars =
    sharedViking === "external"
      ? [alive(n.computer)]
      : sharedViking === "managed"
        ? [alive(teamVikingNames().container), alive(n.computer)]
        : [alive(n.viking), alive(n.computer)]
  const healthy = await Promise.all(sidecars)
  if (!healthy.every(Boolean)) return false
  const currentShared = await desktopUsesSharedViking(userId).catch(() => null)
  if (currentShared !== null && currentShared !== Boolean(sharedViking)) {
    return false
  }
  return true
}

/** `onDesktopUp` re-syncs for a desktop that stayed up (see DESKTOP_UP_RETRY_MS). */
export function desktopUpRetry(userId: string) {
  if (!desktopUpHook) return
  const now = Date.now()
  if (now - (upRetried.get(userId) ?? 0) < DESKTOP_UP_RETRY_MS) return
  upRetried.set(userId, now)
  desktopUpHook(userId).catch((error: unknown) => {
    console.error(
      `desktop-up re-sync failed for ${names(userId).key}: ${
        error instanceof Error ? error.message : error
      }`,
    )
  })
}

/**
 * Waits for a desktop container's HTTP endpoint, healing one failure mode:
 * a container that died between startDesktopInner's isRunning check and this
 * wait (boot crash, or torn down mid-start) is recreated once and waited on
 * again instead of failing the whole start. `healed` reports that a
 * recreation happened so callers can re-run their first-boot syncs.
 */
async function waitReadyWithHeal(
  name: string,
  network: string,
  port: number,
  path: string,
  headers: HeadersInit | undefined,
  ms: number,
  runArgs: string[],
  onHeal?: () => void,
): Promise<{ ip: string; healed: boolean }> {
  try {
    const ip = await waitHttp(name, network, port, path, headers, ms)
    return { ip, healed: false }
  } catch (error) {
    if (await isRunning(name)) throw error
    // A recreation is a boot: whoever tracks "already up" must forget it.
    onHeal?.()
    await removeAndRunDetached(name, runArgs)
    const ip = await waitHttp(name, network, port, path, headers, ms)
    return { ip, healed: true }
  }
}

async function startDesktopInner(
  userId: string,
  desktop: Desktop,
  viking: VikingProvider | null,
  image: ImageProvider | null,
  system1: System1Provider | null,
  video: (VideoProvider & { inventory?: VideoInventory }) | null,
  model3d: Model3dProvider | null,
  chatKeys: ChatKeyEntry[],
  teamOpencodeAuth: Record<string, OpencodeAuthEntry> | null,
  sharedViking: DesktopSharedVikingMode = null,
  sharedProjectMounts: SharedProjectVolumeMount[] = [],
  mode: TeamMode = "personal",
  hard: number,
) {
  const n = names(userId)
  const [agentReady, computerReady, memoryReady] = await Promise.all([
    imageReady(opencodeImage),
    imageReady(computerImage),
    !sharedViking || sharedViking.mode === "managed"
      ? imageReady(vikingImage)
      : true,
  ])
  if (!agentReady || !computerReady) {
    throw new HttpError(
      503,
      "Desktop images are not built. Run bun run images, then start the desktop again.",
      "images_missing",
    )
  }
  if (!memoryReady) {
    throw new HttpError(
      503,
      `OpenViking image ${vikingImage} is not present. Pull it, then start the desktop again.`,
      "viking_image_missing",
    )
  }
  if (
    !sharedViking &&
    !vikingProviderReady(viking) &&
    !(await isRunning(n.viking))
  ) {
    throw new HttpError(
      503,
      "Set OpenViking models in Config before starting a desktop.",
      "viking_models_missing",
    )
  }
  if (!(await isRunning(n.opencode)) && (await runningCount()) >= maxDesktops) {
    throw new HttpError(
      429,
      "Too many desktops are running. Sleep one, then try again.",
      "desktop_capacity",
    )
  }
  // Keep the lifecycle lock until every Docker mutation settles, even on error.
  const prepared = await Promise.allSettled([
    ensureNetwork(n.network),
    ...(hard
      ? []
      : [
          ensureVolume(n.home),
          ensureVolume(n.usrLocal),
          ensureVolume(n.x11),
          ...(!sharedViking ? [ensureVolume(n.vikingData)] : []),
        ]),
  ])
  for (const result of prepared) {
    if (result.status === "rejected") throw result.reason
  }
  const base = llmBase(n.network)

  const resolvedVlm: { current: ResolvedVikingVlm | null } = { current: null }
  if (sharedViking) {
    if (sharedViking.mode === "managed") {
      await ensureSharedViking(sharedViking.spec)
    }
    if (await isRunning(n.viking)) {
      await sh(
        ["docker", "stop", "-t", "10", n.viking],
        undefined,
        60_000,
      ).catch(() => {})
    }
  } else {
    let vikingArgsPromise: Promise<string[]> | null = null
    const vikingArgs = (): Promise<string[]> => {
      vikingArgsPromise ??= (async () => {
        if (!vikingProviderReady(viking)) {
          throw new HttpError(
            503,
            "Set OpenViking models in Config before starting a desktop.",
            "viking_models_missing",
          )
        }
        const auth =
          viking.vlmSource === "opencode"
            ? mergeOpencodeAuth(
                await readOpencodeAuthFromVolume(userId),
                teamOpencodeAuth,
                desktop.llmToken,
              )
            : null
        const resolution = resolveVikingVlm(
          viking,
          auth,
          (slug) => chatKeys.find((entry) => entry.slug === slug)?.key ?? "",
        )
        if ("error" in resolution) {
          throw new HttpError(503, resolution.error, "viking_vlm_unresolved")
        }
        resolvedVlm.current = resolution.vlm
        return vikingContainerArgs(n, desktop, viking, resolution.vlm, hard)
      })()
      return vikingArgsPromise
    }
    if (!(await isRunning(n.viking))) {
      if (vikingProviderReady(viking)) {
        await checkVikingDimensionBeforeStart(n.vikingData, viking, "memory")
      }
      await removeAndRunDetached(n.viking, await vikingArgs())
    }
    let vikingReady: { ip: string; healed: boolean }
    try {
      vikingReady = await waitReadyWithHeal(
        n.viking,
        n.network,
        1933,
        "/health",
        undefined,
        180000,
        await vikingArgs(),
      )
    } catch (error) {
      if (vikingProviderReady(viking)) {
        const diagnosed = await diagnoseVikingFailure(
          n.viking,
          n.vikingData,
          viking,
          "memory",
        )
        if (diagnosed) throw diagnosed
      }
      throw error
    }
    if (resolvedVlm.current?.backend === "openai-codex") {
      await syncVikingCodexAuth(userId).catch(() => false)
    }
    await ensureVikingUser(`http://${vikingReady.ip}:1933`, desktop.vikingKey)
    await reconcileVikingUserKey(
      `http://${vikingReady.ip}:1933`,
      desktop.vikingKey,
    )
  }

  const vikingUrlEnv = sharedViking
    ? `${controlBase(n.network)}/viking`
    : "http://viking:1933"
  const vikingKeyEnv = sharedViking
    ? desktop.llmToken
    : vikingUserKey(desktop.vikingKey)

  const sharedProjectVolumeArgs: string[] = []
  for (const mount of sharedProjectMounts) {
    await ensureSharedProjectVolume(mount.slug)
    sharedProjectVolumeArgs.push(
      "-v",
      `${mount.volume}:${mount.mountPath}${mount.readOnly ? ":ro" : ""}`,
    )
  }

  let createdOpencode = false
  const opencodeArgs = [
    "--name",
    n.opencode,
    "--network",
    n.network,
    "--network-alias",
    "opencode",
    "--label",
    "open-bot-role=opencode",
    "--label",
    `open-bot-user=${n.key}`,
    "--memory",
    `${desktop.memoryMb && desktop.memoryMb > 0 ? desktop.memoryMb : desktopDefaults.memoryMb}m`,
    "--cpus",
    String(
      desktop.cpuCores && desktop.cpuCores > 0
        ? desktop.cpuCores
        : desktopDefaults.cpuCores,
    ),
    "--shm-size",
    "1g",
    ...(hard
      ? blockArgs("opencode", hard)
      : ["--security-opt", "apparmor=unconfined", "--cap-add", "SYS_ADMIN"]),
    "-e",
    "HOME=/home/agent",
    "-e",
    `OPEN_BOT_LLM_URL=${base}`,
    "-e",
    `OPEN_BOT_LLM_TOKEN=${desktop.llmToken}`,
    "-e",
    `OPEN_BOT_CONTROL_URL=${controlBase(n.network)}`,
    "-e",
    `OPEN_BOT_BOOT_MODE=${mode}`,
    "-e",
    `OPENCODE_SERVER_PASSWORD=${desktop.opencodePassword}`,
    "-e",
    "OPENCODE_SERVER_USERNAME=opencode",
    "-e",
    "OPENCODE_DISABLE_AUTOUPDATE=1",
    "-e",
    `OPENVIKING_URL=${vikingUrlEnv}`,
    "-e",
    `OPENVIKING_API_KEY=${vikingKeyEnv}`,
    "-e",
    `OPENVIKING_PEER_ID=user-${n.key}`,
    "-e",
    "OPENVIKING_RECALL_PEER_SCOPE=actor",
    "-e",
    `OPEN_BOT_MODEL_PROVIDER=${desktop.selectedProvider ?? ""}`,
    "-e",
    `OPEN_BOT_MODEL=${desktop.selectedModel ?? ""}`,
    ...(githubToken ? ["-e", `GITHUB_TOKEN=${githubToken}`] : []),
    "-v",
    `${n.usrLocal}:/usr/local`,
    "-v",
    `${n.home}:/home/agent`,
    ...sharedProjectVolumeArgs,
    "-v",
    `${n.x11}:/tmp/.X11-unix`,
    opencodeImage,
  ]
  if (!(await isRunning(n.opencode))) {
    createdOpencode = true
    startingWarm.delete(userId)
    if (!hard) await captureAptSnapshot(n.opencode, n.home)
    await removeAndRunDetached(n.opencode, opencodeArgs)
  }
  const auth = `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`
  const opencodeReady = await waitReadyWithHeal(
    n.opencode,
    n.network,
    4096,
    "/global/health",
    { authorization: auth },
    300000,
    opencodeArgs,
    () => startingWarm.delete(userId),
  )
  if (opencodeReady.healed) createdOpencode = true
  // Reconcile active multi-account OAuth credentials (queued-for-boot switches,
  // pending wipes, resetDesktop restoration) BEFORE syncing Viking Codex auth,
  // CLI auth, or Team overlays.
  let accountSyncChanged = false
  if (desktopAccountSyncHook) {
    const synced = await desktopAccountSyncHook(userId).catch((error: unknown) => {
      console.error(
        `desktop account sync failed for ${n.key}: ${
          error instanceof Error ? error.message : error
        }`,
      )
      return { changed: false }
    })
    accountSyncChanged = synced.changed === true
  }
  // OpenCode may have refreshed its Codex OAuth tokens while booting —
  // push the fresh bootstrap to Viking (it stays the refresh owner).
  if (resolvedVlm.current?.backend === "openai-codex") {
    await syncVikingCodexAuth(userId).catch(() => false)
  }
  if (createdOpencode) {
    try {
      await syncImageAuth(
        userId,
        image && imageAuthReady(image)
          ? {
              provider: image.provider,
              accountId: image.accountId,
              token: image.apiKey,
              model: image.model,
            }
          : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing cf-ai setup")) throw error
    }
    try {
      await syncVideoAuth(
        userId,
        video && videoAuthReady(video)
          ? {
              provider: video.provider,
              accountId: video.accountId,
              token: video.apiKey,
              model: video.model,
              inventory: mode === "personal" ? video.inventory : undefined,
            }
          : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing video setup")) throw error
    }
    try {
      await syncModel3dAuth(
        userId,
        model3d && model3dAuthReady(model3d)
          ? {
              provider: model3d.provider,
              accountId: model3d.accountId,
              token: model3d.apiKey,
              model: model3d.model,
            }
          : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing model3d setup")) throw error
    }
    try {
      await syncSystem1(userId, system1)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing system1 setup")) throw error
    }
    // With the control hook, let the mode-aware reconciler own the first
    // write too. A blind chat write here would erase the personal original.
    if (chatKeys.length > 0 && !desktopUpHook) {
      try {
        const chat = await syncChatAuth(userId, auth, chatKeys)
        if (chat.applied) await restartOpencode(userId, { desktop })
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!message.includes("missing chat setup")) throw error
      }
    }
    // CLI subscription providers: reflect each CLI's real login state in
    // opencode's auth.json (dummy bridge key), so a logged-in CLI shows
    // as connected and a logged-out one drops out of the model picker.
    let cliApplied = false
    try {
      const cli = await syncCliAuth(userId, auth)
      cliApplied = cli.applied
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing chat setup")) throw error
    }
    if (cliApplied || accountSyncChanged) {
      await restartOpencode(userId, { desktop })
    }
  } else if (accountSyncChanged) {
    try {
      await syncCliAuth(userId, auth)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing chat setup")) throw error
    }
    await restartOpencode(userId, { desktop })
  }
  if (createdOpencode && desktopReadyHook) {
    const job = desktopReadyHook(userId)
    pluginSetups.set(
      userId,
      job.catch((error: unknown) => {
        console.error(
          `plugin setup after ${n.opencode} start failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }),
    )
    pluginSetups.get(userId)?.finally(() => pluginSetups.delete(userId))
  }
  if (desktopUpHook) {
    // Fire-and-forget: deferred re-syncs must never delay a desktop start.
    desktopUpHook(userId).catch((error: unknown) => {
      console.error(
        `desktop-up re-sync failed for ${n.key}: ${
          error instanceof Error ? error.message : error
        }`,
      )
    })
  }

  const computerArgs = [
    ...blockArgs("computer", hard),
    "--name",
    n.computer,
    "--network",
    n.network,
    "--network-alias",
    "computer",
    "--label",
    "open-bot-role=computer",
    "--label",
    `open-bot-user=${n.key}`,
    "--memory",
    `${screenLimits.memoryMb}m`,
    "--cpus",
    String(screenLimits.cpuCores),
    "-v",
    `${n.x11}:/tmp/.X11-unix`,
    computerImage,
  ]
  if (!(await isRunning(n.computer))) {
    await removeAndRunDetached(n.computer, computerArgs)
  }
  await waitReadyWithHeal(
    n.computer,
    n.network,
    6080,
    "/vnc.html",
    undefined,
    60000,
    computerArgs,
  )
  startFileWatch(userId)
}

export async function stopDesktop(userId: string) {
  await withLifecycle(userId, () => stopDesktopInner(userId))
}

/** Hold the desktop lifecycle lock while stopping/restoring so no concurrent start can race volume extraction. */
export async function withDesktopStopped<T>(
  userId: string,
  fn: (stop: () => Promise<void>) => Promise<T>,
): Promise<T> {
  return withLifecycle(userId, () => fn(() => stopDesktopInner(userId)))
}

async function stopDesktopInner(userId: string) {
  await desktopStoppingHook?.(userId).catch(() =>
    console.warn("Desktop stop hook failed"),
  )
  markSlept(userId)
  stopFileWatch(userId)
  const n = names(userId)
  startingWarm.delete(userId)
  forgetRunning(n.opencode)
  await sh(["docker", "stop", "-t", "5", n.computer], undefined, 90_000)
  await sh(["docker", "stop", "-t", "10", n.opencode], undefined, 90_000)
  // Allow the vector index snapshot to flush before Docker escalates to KILL.
  await sh(["docker", "stop", "-t", "60", n.viking], undefined, 90_000)
  forgetRunning(n.opencode)
}

// Applies an admin-set RAM change to the opencode container without a
// restart. Only a running container is touched: stopped/absent ones are
// removed and recreated from the DB value on their next start. memory-swap
// rides along at docker's run default (2x memory) so raising the cap never
// trips the smaller-than-memoryswap guard.
export async function applyDesktopMemoryLimit(
  userId: string,
  memoryMb: number | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const cap = memoryMb && memoryMb > 0 ? memoryMb : desktopDefaults.memoryMb
  const result = await sh(
    [
      "docker",
      "update",
      "--memory",
      `${cap}m`,
      "--memory-swap",
      `${cap * 2}m`,
      n.opencode,
    ],
    undefined,
    30_000,
  )
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || "docker update failed",
    )
  }
  return true
}

// Same contract as applyDesktopMemoryLimit, for the opencode CPU allotment:
// live docker update on a running container, false when the desktop is
// asleep so the DB value applies on its next start. null/0 restores the
// 2-core default. Fractions are fine (docker --cpus accepts e.g. 1.5).
export async function applyDesktopCpuLimit(
  userId: string,
  cpuCores: number | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const cap = cpuCores && cpuCores > 0 ? cpuCores : desktopDefaults.cpuCores
  const result = await sh(
    ["docker", "update", "--cpus", String(cap), n.opencode],
    undefined,
    30_000,
  )
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || "docker update failed",
    )
  }
  return true
}

// Desktops stopped on purpose (sleep button, idle sweeper, recycle) so the
// crash-restart sweep does not resurrect them.
const sleptAt = new Map<string, number>()

function markSlept(userId: string) {
  sleptAt.set(userId, Date.now())
}

export function sleptRecently(userId: string, withinMs = 15 * 60_000) {
  const at = sleptAt.get(userId)
  return typeof at === "number" && Date.now() - at < withinMs
}

export async function containerExists(name: string) {
  const result = await sh(
    ["docker", "container", "inspect", name],
    undefined,
    30_000,
  )
  return result.code === 0
}

// Host CPU core count as docker sees it — authoritative for the desktop CPU
// allotment, since the control container's own os.cpus() view can differ.
export async function hostCpuCores() {
  const result = await sh(
    ["docker", "info", "-f", "{{.NCPU}}"],
    undefined,
    30_000,
  )
  const cores = Number.parseInt(result.stdout.trim(), 10)
  if (!Number.isFinite(cores) || cores < 1) {
    throw new Error("could not read the host CPU count")
  }
  return cores
}

/**
 * True when the desktop's opencode server still has work in flight. Used by
 * the idle sweeper so a desktop is never stopped mid-turn; unreadable status
 * counts as busy to stay on the safe side.
 */
export async function desktopBusy(
  userId: string,
  desktop: Desktop | null,
): Promise<boolean> {
  if (!desktop) return true
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  try {
    const base = await endpoint(userId, "opencode", 4096)
    const response = await fetch(`${base}/session/status`, {
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) return true
    const body = (await response.json()) as Record<
      string,
      { type?: unknown } | undefined
    >
    if (!body || typeof body !== "object") return true
    return Object.values(body).some(
      (status) =>
        !status || typeof status !== "object" || status.type !== "idle",
    )
  } catch {
    return true
  }
}

export async function destroyDesktop(userId: string) {
  await withLifecycle(userId, () => destroyDesktopInner(userId))
}

/** Hold the desktop lifecycle lock across destruction and control-plane state reset. */
export async function withDesktopDestroyed<T>(
  userId: string,
  fn: (destroy: () => Promise<void>) => Promise<T>,
): Promise<T> {
  return withLifecycle(userId, () => fn(() => destroyDesktopInner(userId)))
}

async function destroyDesktopInner(userId: string) {
  markSlept(userId)
  stopFileWatch(userId)
  const n = names(userId)
  await sh(
    ["docker", "rm", "-f", n.computer, n.opencode, n.viking],
    undefined,
    60_000,
  )
  const volumes = await sh(
    ["docker", "volume", "rm", "-f", n.home, n.usrLocal, n.vikingData, n.x11],
    undefined,
    60_000,
  )
  if (volumes.code !== 0 && !/no such volume/i.test(volumes.stderr)) {
    throw new Error(volumes.stderr.trim() || "could not remove desktop volumes")
  }
  await sh(["docker", "network", "rm", n.network], undefined, 30_000)
}

export async function desktopPhase(
  userId: string,
  inventory?: (userId: string) => string | undefined,
) {
  if (starting.has(userId)) return phaseDuringStart(startingWarm.has(userId))
  if (inventory) {
    const state = inventory(userId)
    if (state === "running") return "running" as const
    if (state === undefined || state === "exited" || state === "created")
      return "sleeping" as const
    // Keep Docker's exact Running verdict for transitional states.
  }
  if (await isRunning(names(userId).opencode)) return "running" as const
  return "sleeping" as const
}

export type DesktopDeath = {
  running: boolean
  oomKilled: boolean
  exitCode: number | null
}

/**
 * Why a not-running desktop is not running: docker's own view of the opencode
 * container. Null when the answer is not definite (container gone mid-recreate,
 * docker unreachable) — callers keep their transient handling in that case.
 */
export async function desktopDeathInfo(
  userId: string,
): Promise<DesktopDeath | null> {
  const out = await sh(
    [
      "docker",
      "inspect",
      "-f",
      "{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}",
      names(userId).opencode,
    ],
    undefined,
    15_000,
  ).catch(() => null)
  if (!out || out.code !== 0) return null
  const [running, oomKilled, exitCode] = out.stdout.trim().split(/\s+/)
  if (running !== "true" && running !== "false") return null
  return {
    running: running === "true",
    oomKilled: oomKilled === "true",
    exitCode: Number.isFinite(Number(exitCode)) ? Number(exitCode) : null,
  }
}

export async function endpoint(
  userId: string,
  role: "opencode" | "computer" | "viking",
  port: number,
) {
  const n = names(userId)
  const name = n[role]
  const ip = await containerIp(name, n.network)
  return `http://${ip}:${port}`
}

const OAUTH_STAGING_RE =
  /^\/tmp\/ob-oauth-login-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function spawnLogin(
  userId: string,
  opts: PtyOptions & { provider?: string; method?: string; stagingHome?: string },
) {
  const env: string[] = []
  const staging =
    opts.stagingHome && OAUTH_STAGING_RE.test(opts.stagingHome)
      ? opts.stagingHome
      : null
  if (staging) {
    env.push(
      `HOME=${staging}`,
      `XDG_CONFIG_HOME=${staging}/.config`,
      `XDG_DATA_HOME=${staging}/.local/share`,
      "OPEN_BOT_OAUTH_STAGING=1",
    )
  }
  if (opts.provider) env.push(`OB_AUTH_PROVIDER=${opts.provider}`)
  if (opts.method) env.push(`OB_AUTH_METHOD=${opts.method}`)
  const command: [string, ...string[]] = staging
    ? [
        "/usr/bin/env",
        `HOME=${staging}`,
        "/opt/open-bot/opencode-auth.sh",
        "login",
      ]
    : ["/opt/open-bot/opencode-auth.sh", "login"]
  return spawnDesktopPty(userId, opts, command, env)
}

export const RESTART_DRAIN_MAX_MS = 600_000
const RESTART_DRAIN_POLL_MS = 5_000

async function killOpencode(userId: string, strict = false) {
  const n = names(userId)
  const result = await sh(
    ["docker", "exec", n.opencode, "pkill", "-TERM", "-f", "opencode serve"],
    undefined,
    30_000,
  )
  if (strict && result.code !== 0)
    throw new Error("opencode restart unconfirmed")
}

// True when the desktop's opencode server answers /session/status. A server
// that does not answer is either stopped or mid-restart; its next boot loads
// the pending config on its own, so no kill is needed.
async function opencodeServing(userId: string, desktop: Desktop | null) {
  if (!desktop) return false
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  try {
    const base = await endpoint(userId, "opencode", 4096)
    const response = await fetch(`${base}/session/status`, {
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    })
    void response.body?.cancel().catch(() => {})
    return response.ok
  } catch {
    return false
  }
}

// Concurrent callers share one drain per user. Confirmation watchers can
// wait for it without blocking the caller that requested the restart.
const deferredRestarts = new Map<
  string,
  { run: Promise<void>; guard: { current: () => boolean } }
>()

/** The pending deferred restart for a user, if one is scheduled. */
export function pendingRestart(userId: string) {
  return deferredRestarts.get(userId)?.run
}

function runDeferredRestart(
  userId: string,
  busy: (id: string) => Promise<boolean>,
  serving: (id: string) => Promise<boolean>,
  hub: EventHub | undefined,
  deadline: number,
  pollMs: number,
  current: () => boolean,
) {
  return (async () => {
    let announced = false
    while (await busy(userId)) {
      if (!current()) return
      if (!announced) {
        announced = true
        hub?.emit(userId, {
          type: "opencode.restart.pending",
          properties: {
            message: "waiting for running threads before restarting OpenCode",
          },
        })
      }
      if (Date.now() >= deadline) {
        hub?.emit(userId, {
          type: "opencode.restart.forced",
          properties: {
            message: "threads still running; restarting OpenCode anyway",
          },
        })
        break
      }
      await Bun.sleep(pollMs)
      if (!current()) return
    }
    if (current() && (await serving(userId)) && current())
      await killOpencode(userId)
  })()
}

// Restarts the desktop's opencode server. A bare kill aborts every in-flight
// turn and leaves tool parts frozen as "running", which then trips the
// stuck-command watchdog on the session's next turn. So when threads are
// busy, the restart is deferred: the caller returns at once, a poller waits
// for the desktop to go idle (cap maxWaitMs, then kills anyway), and the new
// config applies on the restart or — if the server dies first — on its next
// boot. `force` still kills immediately for genuine emergencies.
export async function restartOpencode(
  userId: string,
  opts: {
    db?: Db
    desktop?: Desktop | null
    hub?: EventHub
    force?: boolean
    strict?: boolean
    maxWaitMs?: number
    pollMs?: number
    busy?: (id: string) => Promise<boolean>
    serving?: (id: string) => Promise<boolean>
    /** Recheck a conditional restart after asynchronous probes and drains. */
    current?: () => boolean
  } = {},
) {
  const maxWaitMs = opts.force ? 0 : (opts.maxWaitMs ?? RESTART_DRAIN_MAX_MS)
  const desktop = opts.desktop ?? opts.db?.desktop(userId) ?? null
  const busy = opts.busy ?? ((id: string) => desktopBusy(id, desktop))
  const serving = opts.serving ?? ((id: string) => opencodeServing(id, desktop))
  if (opts.current && !opts.current()) return
  const defer = maxWaitMs > 0 && desktop && (await busy(userId))
  if (opts.current && !opts.current()) return
  if (defer) {
    const existing = deferredRestarts.get(userId)
    if (existing?.guard.current()) {
      // A conditional catalog check cannot cancel a separate configuration
      // change that joined the same drain.
      if (!opts.current) existing.guard.current = () => true
      return
    }
    // A replaced desktop needs new probes. Stop its previous poller even
    // if a busy or serving request has yet to return.
    if (existing) existing.guard.current = () => false
    const guard = { current: opts.current ?? (() => true) }
    const run = runDeferredRestart(
      userId,
      busy,
      serving,
      opts.hub,
      Date.now() + maxWaitMs,
      opts.pollMs ?? RESTART_DRAIN_POLL_MS,
      () => guard.current(),
    )
    deferredRestarts.set(userId, { run, guard })
    run
      .finally(() => {
        if (deferredRestarts.get(userId)?.run === run)
          deferredRestarts.delete(userId)
      })
      .catch(() => {})
    return
  }
  await killOpencode(userId, opts.strict)
}

export async function syncAgentInstructions(userId: string, mode: TeamMode) {
  const container = names(userId).opencode
  if (!(await isRunning(container))) return false
  await docker(
    [
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      container,
      "sh",
      "/opt/open-bot/seed/apply-agents.sh",
      mode,
    ],
    undefined,
    10_000,
  )
  return true
}

export async function syncImageAuth(
  userId: string,
  value: {
    provider: string
    accountId: string
    token: string
    model: string
  } | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const payload = JSON.stringify(
    value
      ? {
          provider: value.provider,
          accountId: value.accountId,
          token: value.token,
          model: value.model,
        }
      : {},
  )
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-image-auth.sh",
    ],
    payload,
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing cf-ai setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write image auth")
  }
  return true
}

export async function syncVideoAuth(
  userId: string,
  value: {
    provider: string
    accountId: string
    token: string
    model: string
    inventory?: VideoInventory
  } | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const payload = JSON.stringify(
    value
      ? {
          provider: value.provider,
          accountId: value.accountId,
          token: value.token,
          model: value.model,
          inventory: value.inventory,
        }
      : {},
  )
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-video-auth.sh",
    ],
    payload,
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing video setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write video auth")
  }
  return true
}

export async function syncModel3dAuth(
  userId: string,
  value: {
    provider: string
    accountId: string
    token: string
    model: string
  } | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const payload = JSON.stringify(
    value
      ? {
          provider: value.provider,
          accountId: value.accountId,
          token: value.token,
          model: value.model,
        }
      : {},
  )
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-model3d-auth.sh",
    ],
    payload,
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing model3d setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write model3d auth")
  }
  return true
}

export async function syncSystem1(
  userId: string,
  value: System1Provider | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const payload = JSON.stringify(
    value
      ? {
          provider: value.provider,
          endpoint: managedEndpoint(value.endpoint, n.network),
          model: value.model,
          apiKey: value.apiKey,
          gatewayToken: value.gatewayToken,
        }
      : {},
  )
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-system1.sh",
    ],
    payload,
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing system1 setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write system1 config")
  }
  return true
}

export type WatchdogContainerConfig = {
  enabled: boolean
  stopOnHigh: boolean
  provider: string
  accountId: string
  apiKey: string
  model: string
  baseUrl: string
}

// Push the watchdog daemon config into the desktop. `null` keeps only the
// toggles (rules-only mode); the daemon re-reads the file on mtime.
export async function syncWatchdogConfig(
  userId: string,
  value: WatchdogContainerConfig | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-watchdog.sh",
    ],
    JSON.stringify(value ?? { enabled: true, stopOnHigh: true }),
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing watchdog setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write watchdog config")
  }
  return true
}

// Push the per-user agent step cap into the desktop. Writes
// ~/.config/open-bot/agent-cap.json (read by the entrypoint on every boot),
// then live-merges agent.build.steps into the running opencode.json and
// restarts opencode when the live value differs — the daemon only reads its
// config at boot, same as MCP-server changes. Returns false when the desktop
// is not running; the DB value then applies at the next boot via the file
// this call could not write, re-pushed by the onDesktopUp sync.
export async function syncAgentCap(
  userId: string,
  stepCap: number | null,
  opts: { db?: Db; desktop?: Desktop | null; hub?: EventHub } = {},
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-agent-cap.sh",
    ],
    JSON.stringify({ stepCap }),
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing agent-cap setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write agent cap")
  }
  const effective = stepCap ?? DEFAULT_AGENT_STEP_CAP
  const current = await sh([
    "docker",
    "exec",
    "-u",
    "agent",
    "-e",
    "HOME=/home/agent",
    n.opencode,
    "sh",
    "-c",
    `jq -r '.agent.build.steps // 0' $HOME/.config/opencode/opencode.json`,
  ])
  if (current.code === 0 && Number(current.stdout.trim()) === effective)
    return true
  const merged = await sh([
    "docker",
    "exec",
    "-u",
    "agent",
    "-e",
    "HOME=/home/agent",
    n.opencode,
    "sh",
    "-c",
    `jq --argjson cap ${effective} '.agent.build.steps = $cap | .agent."build-unlimited" = (.agent.build | del(.steps))' $HOME/.config/opencode/opencode.json > /tmp/oc-cap.json && mv /tmp/oc-cap.json $HOME/.config/opencode/opencode.json`,
  ])
  if (merged.code !== 0) {
    const detail = merged.stderr.trim() || merged.stdout.trim()
    throw new Error(detail || "could not apply agent cap")
  }
  await restartOpencode(userId, {
    db: opts.db,
    desktop: opts.desktop,
    hub: opts.hub,
  })
  return true
}

type OpencodeConfig = Record<string, unknown> & {
  provider?: Record<string, unknown>
  disabled_providers?: string[]
}

function asOpencodeConfig(value: unknown): OpencodeConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as OpencodeConfig
}

/**
 * Disconnect a provider that `opencode auth logout` cannot remove because
 * it is not backed by an auth.json entry: a provider defined in
 * opencode.json loses its config entry, any other provider (env-var or
 * plugin-loaded) lands in `disabled_providers`. Returns true when the
 * config changed.
 */
export function applyProviderDisconnect(
  config: OpencodeConfig,
  providerId: string,
): boolean {
  if (config.provider && providerId in config.provider) {
    delete config.provider[providerId]
    return true
  }
  const disabled = Array.isArray(config.disabled_providers)
    ? config.disabled_providers
    : []
  if (disabled.includes(providerId)) return false
  config.disabled_providers = [...disabled, providerId]
  return true
}

/** Undo a disconnect: drop the provider from `disabled_providers`. */
export function applyProviderEnable(
  config: OpencodeConfig,
  providerId: string,
): boolean {
  const disabled = Array.isArray(config.disabled_providers)
    ? config.disabled_providers
    : []
  if (!disabled.includes(providerId)) return false
  config.disabled_providers = disabled.filter((id) => id !== providerId)
  return true
}

export function disabledProvidersOf(config: OpencodeConfig): string[] {
  return Array.isArray(config.disabled_providers)
    ? config.disabled_providers.filter(
        (id): id is string => typeof id === "string",
      )
    : []
}

async function readOpencodeConfig(
  userId: string,
): Promise<OpencodeConfig | null> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return null
  const result = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "cat",
      "/home/agent/.config/opencode/opencode.json",
    ],
    undefined,
    15_000,
  )
  if (result.code !== 0) return null
  try {
    return asOpencodeConfig(JSON.parse(result.stdout))
  } catch {
    return null
  }
}

async function writeOpencodeConfig(
  userId: string,
  config: OpencodeConfig,
): Promise<boolean> {
  const n = names(userId)
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "sh",
      "-c",
      'set -eu; dir="$HOME/.config/opencode"; tmp=$(mktemp "$dir/.provider.XXXXXX"); trap \'rm -f "$tmp"\' EXIT; cat > "$tmp"; mv "$tmp" "$dir/opencode.json"',
    ],
    JSON.stringify(config, null, 2),
    15_000,
  )
  return result.code === 0
}

/**
 * Config-level half of provider logout (see applyProviderDisconnect).
 * Returns false when the desktop is down, the config is unreadable, or
 * the provider was already disconnected.
 */
export async function disconnectOpencodeProvider(
  userId: string,
  providerId: string,
): Promise<boolean> {
  const config = await readOpencodeConfig(userId)
  if (!config || !applyProviderDisconnect(config, providerId)) return false
  return writeOpencodeConfig(userId, config)
}

/** Re-enable a provider disabled by disconnectOpencodeProvider. */
export async function enableOpencodeProvider(
  userId: string,
  providerId: string,
  current?: () => boolean,
): Promise<boolean> {
  const config = await readOpencodeConfig(userId)
  if (current && !current()) return false
  if (!config || !applyProviderEnable(config, providerId)) return false
  return writeOpencodeConfig(userId, config)
}

export const OPENAI_BROKER_BASE_URL = [
  "$",
  "{OPEN_BOT_CONTROL_URL}/llm/openai/v1",
].join("")

export function applyOpenAiBrokerToOpencodeConfig(
  config: OpencodeConfig,
  active: boolean,
): boolean {
  let changed = false
  if (active) {
    if (applyProviderEnable(config, "openai")) changed = true
    const providers =
      config.provider &&
      typeof config.provider === "object" &&
      !Array.isArray(config.provider)
        ? (config.provider as Record<string, unknown>)
        : {}
    const existing =
      providers.openai &&
      typeof providers.openai === "object" &&
      !Array.isArray(providers.openai)
        ? (providers.openai as Record<string, unknown>)
        : {}
    const options =
      existing.options &&
      typeof existing.options === "object" &&
      !Array.isArray(existing.options)
        ? (existing.options as Record<string, unknown>)
        : {}
    if (options.baseURL !== OPENAI_BROKER_BASE_URL) {
      config.provider = {
        ...providers,
        openai: {
          ...existing,
          options: {
            ...options,
            baseURL: OPENAI_BROKER_BASE_URL,
          },
        },
      }
      changed = true
    }
    return changed
  }
  const providers =
    config.provider &&
    typeof config.provider === "object" &&
    !Array.isArray(config.provider)
      ? (config.provider as Record<string, unknown>)
      : null
  const existing =
    providers?.openai &&
    typeof providers.openai === "object" &&
    !Array.isArray(providers.openai)
      ? (providers.openai as Record<string, unknown>)
      : null
  const options =
    existing?.options &&
    typeof existing.options === "object" &&
    !Array.isArray(existing.options)
      ? (existing.options as Record<string, unknown>)
      : null
  if (!options || options.baseURL !== OPENAI_BROKER_BASE_URL) return false
  const nextOptions = { ...options }
  delete nextOptions.baseURL
  const nextOpenAi = { ...existing }
  if (Object.keys(nextOptions).length === 0) delete nextOpenAi.options
  else nextOpenAi.options = nextOptions
  const nextProviders = { ...providers }
  if (Object.keys(nextOpenAi).length === 0) delete nextProviders.openai
  else nextProviders.openai = nextOpenAi
  if (Object.keys(nextProviders).length === 0) delete config.provider
  else config.provider = nextProviders
  return true
}

export async function syncOpenAiBrokerConfig(
  userId: string,
  active: boolean,
  current?: () => boolean,
): Promise<boolean> {
  const config = await readOpencodeConfig(userId)
  if (current && !current()) return false
  if (!config) throw new Error("broker config unavailable")
  if (!applyOpenAiBrokerToOpencodeConfig(config, active)) {
    return false
  }
  if (!(await writeOpencodeConfig(userId, config)))
    throw new Error("broker config write failed")
  const readback = await readOpencodeConfig(userId)
  if (!readback || applyOpenAiBrokerToOpencodeConfig(readback, active))
    throw new Error("broker config unverified")
  return true
}

async function writeOpencodeAuthFile(
  userId: string,
  expected: Record<string, unknown>,
  auth: Record<string, unknown>,
): Promise<boolean> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) throw new Error("desktop unavailable")
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "sh",
      "-c",
      'script=/opt/open-bot/apply-opencode-auth.sh; grep -q brokerVerified "$script" || exit 78; exec sh "$script"',
    ],
    JSON.stringify({ entries: {}, brokerEdit: { expected, next: auth } }),
    15_000,
  )
  if (result.code !== 0 || result.stdout.trim() !== '{"brokerVerified":true}')
    throw new Error("broker auth write failed")
  return true
}

export async function removeBrokerOpenAiAuth(
  userId: string,
  brokerToken: string,
): Promise<boolean> {
  const auth = await captureOpencodeAuth(userId, { missingAsEmpty: true })
  if (!auth) throw new Error("broker auth unavailable")
  const entry = auth.openai
  if (
    !entry ||
    typeof entry !== "object" ||
    Array.isArray(entry) ||
    (entry as { type?: unknown }).type !== "api" ||
    (entry as { key?: unknown }).key !== brokerToken
  ) {
    return false
  }
  const next = { ...auth }
  delete next.openai
  return writeOpencodeAuthFile(userId, auth, next)
}

export async function restoreOpenAiOauthAuth(
  userId: string,
  oauth: {
    refresh: string
    access: string
    expires: number
    accountId?: string
  },
  brokerToken: string,
): Promise<boolean> {
  const auth = await captureOpencodeAuth(userId, { missingAsEmpty: true })
  if (!auth) return false
  const entry = auth.openai
  const isBroker =
    entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    (entry as { type?: unknown }).type === "api" &&
    (entry as { key?: unknown }).key === brokerToken
  if (entry !== undefined && !isBroker)
    return (
      (entry as { type?: string })?.type === "oauth" &&
      (entry as { refresh?: string }).refresh === oauth.refresh
    )
  const next = {
    ...auth,
    openai: {
      type: "oauth",
      refresh: oauth.refresh,
      access: oauth.access,
      expires: oauth.expires,
      ...(oauth.accountId ? { accountId: oauth.accountId } : {}),
    },
  }
  return writeOpencodeAuthFile(userId, auth, next)
}

export async function opencodeDisabledProviders(
  userId: string,
): Promise<string[]> {
  const config = await readOpencodeConfig(userId)
  return config ? disabledProvidersOf(config) : []
}

export type ChatKeyEntry = { slug: string; key: string }

export async function syncChatAuth(
  userId: string,
  auth: string,
  entries: ChatKeyEntry[],
  revoke: ChatKeyEntry[] = [],
  current?: () => boolean,
): Promise<{ applied: boolean; changed: string[]; removed: string[] }> {
  const none = { applied: false, changed: [], removed: [] }
  if (entries.length === 0 && revoke.length === 0) return none
  const n = names(userId)
  if (!(await isRunning(n.opencode)) || (current && !current())) return none
  const known = new Set<string>()
  try {
    const base = await endpoint(userId, "opencode", 4096)
    if (current && !current()) return none
    const response = await fetch(`${base}/provider`, {
      headers: { authorization: auth },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    })
    if (!response.ok) void response.body?.cancel().catch(() => {})
    else {
      const body = (await response.json()) as { all?: { id?: string }[] }
      for (const item of body.all ?? []) {
        if (item.id) known.add(item.id)
      }
    }
  } catch {
    // catalog unreadable; sync by slug identity
  }
  if (current && !current()) return none
  const matches = (slug: string) => known.size === 0 || known.has(slug)
  const payloadEntries = entries
    .filter((item) => matches(item.slug))
    .map((item) => ({ provider: item.slug, key: item.key }))
  const payloadRevoke = revoke
    .filter((item) => matches(item.slug))
    .map((item) => ({ provider: item.slug, key: item.key }))
  if (payloadEntries.length === 0 && payloadRevoke.length === 0) return none
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-chat-auth.sh",
    ],
    JSON.stringify({ entries: payloadEntries, revoke: payloadRevoke }),
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing chat setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write chat auth")
  }
  let parsed: { changed?: string[]; removed?: string[] } = {}
  try {
    parsed = JSON.parse(result.stdout.trim() || "{}")
  } catch {
    parsed = {}
  }
  const changed = Array.isArray(parsed.changed) ? parsed.changed : []
  const removed = Array.isArray(parsed.removed) ? parsed.removed : []
  return { applied: changed.length > 0 || removed.length > 0, changed, removed }
}

/**
 * Probe the CLI subscription providers (Claude Code, Muse, Antigravity)
 * inside a desktop via cli-status.sh. Returns null when the container is
 * down or the image predates the probe — callers treat that as "unknown",
 * never as logged out.
 */
export async function probeCliProviders(
  userId: string,
): Promise<CliStatus[] | null> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return null
  const result = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/cli-status.sh",
    ],
    undefined,
    30_000,
  )
  if (result.code !== 0) return null
  try {
    return parseCliStatus(JSON.parse(result.stdout))
  } catch {
    return null
  }
}

const cliProbeCache = new Map<
  string,
  { at: number; status: CliStatus[] | null }
>()
const CLI_PROBE_TTL_MS = 30_000

/**
 * Cached probeCliProviders for hot read paths (/api/models runs on every
 * composer mount; the probe execs into the desktop). syncCliAuth refreshes
 * the entry, so a login/logout is visible immediately.
 */
export async function probeCliProvidersCached(
  userId: string,
): Promise<CliStatus[] | null> {
  const hit = cliProbeCache.get(userId)
  if (hit && Date.now() - hit.at < CLI_PROBE_TTL_MS) return hit.status
  const status = await probeCliProviders(userId)
  cliProbeCache.set(userId, { at: Date.now(), status })
  return status
}

/**
 * Fetch cached (or throttled-refreshed) subscription usage from the
 * in-desktop cli-bridge over container loopback. Returns null when the
 * container is not running or predates the endpoint — never wakes a desktop.
 */
export async function fetchDesktopSubscriptionUsage(
  userId: string,
  refresh = false,
): Promise<SubscriptionUsageSnapshot[] | null> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return null
  const endpoint = refresh
    ? "http://127.0.0.1:4760/v1/subscription-usage/refresh?force=1"
    : "http://127.0.0.1:4760/v1/subscription-usage"
  const result = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "curl",
      "-fsS",
      "--max-time",
      refresh ? "25" : "5",
      ...(refresh ? ["-X", "POST"] : []),
      endpoint,
    ],
    undefined,
    refresh ? 30_000 : 10_000,
  )
  if (result.code !== 0 || !result.stdout.trim()) return null
  try {
    const parsed = JSON.parse(result.stdout) as { items?: unknown }
    return Array.isArray(parsed?.items)
      ? (parsed.items as SubscriptionUsageSnapshot[])
      : null
  } catch {
    return null
  }
}

/**
 * Reflect the CLIs' login state in opencode's auth.json through the same
 * apply-chat-auth path as API keys: a logged-in CLI gets the dummy
 * bridge key (provider turns "connected"), a logged-out or missing CLI
 * gets revoked. An unreadable probe is a no-op.
 */
export async function syncCliAuth(
  userId: string,
  auth: string,
  current?: () => boolean,
): Promise<{ applied: boolean; status: CliStatus[] | null }> {
  const status = await probeCliProviders(userId)
  if (current && !current()) return { applied: false, status: null }
  cliProbeCache.set(userId, { at: Date.now(), status })
  if (!status) return { applied: false, status: null }
  const byId = new Map(status.map((row) => [row.id, row]))
  const entries: ChatKeyEntry[] = []
  const revoke: ChatKeyEntry[] = []
  for (const provider of cliProviders) {
    const row = byId.get(provider.id)
    if (row?.installed && row.loggedIn) {
      entries.push({ slug: provider.id, key: CLI_BRIDGE_KEY })
    } else {
      revoke.push({ slug: provider.id, key: CLI_BRIDGE_KEY })
    }
  }
  const synced = await syncChatAuth(userId, auth, entries, revoke, current)
  return { applied: synced.applied, status }
}

export function spawnCliLogin(
  userId: string,
  providerId: CliId,
  opts: PtyOptions & { stagingHome?: string },
) {
  const provider = cliProviderById(providerId)
  if (!provider) throw new Error("unknown CLI provider")
  const env: string[] = []
  const staging =
    opts.stagingHome && OAUTH_STAGING_RE.test(opts.stagingHome)
      ? opts.stagingHome
      : null
  if (staging) {
    env.push(
      `HOME=${staging}`,
      `XDG_CONFIG_HOME=${staging}/.config`,
      `XDG_DATA_HOME=${staging}/.local/share`,
      `CODEX_HOME=${staging}/.codex`,
      "OPEN_BOT_OAUTH_STAGING=1",
    )
  }
  const command: [string, ...string[]] = staging
    ? ["/usr/bin/env", `HOME=${staging}`, provider.bin, ...provider.loginArgs]
    : [provider.bin, ...provider.loginArgs]
  return spawnDesktopPty(userId, opts, command, env)
}

/**
 * Read the full OpenCode provider auth (api + oauth entries) from a desktop.
 * Returns null when the container is down or the file is absent/invalid —
 * callers treat that as "nothing to share", never as an empty snapshot.
 * setTeamOpencodeAuth keeps only shareable (api) entries from this capture.
 */
export async function captureOpencodeAuth(
  userId: string,
  options?: { allowSleeping?: boolean; missingAsEmpty?: boolean },
): Promise<Record<string, unknown> | null> {
  const n = names(userId)
  // Boot merges team credentials into this file before we could capture it.
  if (!(await isRunning(n.opencode)))
    return options?.allowSleeping
      ? readOpencodeAuthFromVolume(userId, true)
      : null
  const result = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      ...(options?.missingAsEmpty
        ? [
            "sh",
            "-c",
            'file="$HOME/.local/share/opencode/auth.json"; if [ -e "$file" ] || [ -L "$file" ]; then cat "$file"; else printf "{}"; fi',
          ]
        : ["cat", "/home/agent/.local/share/opencode/auth.json"]),
    ],
    undefined,
    15_000,
  )
  if (result.code !== 0) return null
  try {
    const parsed: unknown = JSON.parse(result.stdout)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Team fan-out half: merge the shared auth snapshot into a desktop via
 * apply-opencode-auth.sh (api entries only; same-provider ids overwritten,
 * other providers preserved). Returns the provider ids that changed.
 */
export async function syncOpencodeAuth(
  userId: string,
  entries: Record<string, unknown>,
  adminGrant?: string,
  legacy: string[] = [],
): Promise<{ changed: string[]; blocked?: boolean; openaiBlocked?: boolean }> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) throw new Error("desktop unavailable")
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "sh",
      "-c",
      'script=/opt/open-bot/apply-opencode-auth.sh; grep -q "openaiBlocked=" "$script" || exit 78; exec sh "$script"',
    ],
    JSON.stringify({ entries, verify: true, adminGrant, legacy }),
    120_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing opencode auth setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error("could not reconcile opencode auth")
  }
  let parsed: {
    changed?: string[]
    verified?: boolean
    blocked?: number
    legacyChecked?: boolean
    openaiBlocked?: boolean
  }
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error("invalid auth receipt")
  }
  if (
    parsed?.verified !== true ||
    parsed.legacyChecked !== true ||
    !Array.isArray(parsed.changed) ||
    !parsed.changed.every((id) => typeof id === "string") ||
    typeof parsed.openaiBlocked !== "boolean" ||
    (parsed.openaiBlocked && !parsed.blocked) ||
    !Number.isSafeInteger(parsed.blocked) ||
    Number(parsed.blocked) < 0 ||
    Number(parsed.blocked) > Object.keys(entries).length
  )
    throw new Error("unverified auth receipt")
  return {
    changed: parsed.changed,
    ...(parsed.blocked
      ? { blocked: true, openaiBlocked: parsed.openaiBlocked }
      : {}),
  }
}

export type PluginToolFile = {
  name: string
  content: string
  exec: boolean
  usesPluginServer?: boolean
}

// First sha256-looking token of a `sha256sum` output line, lowercased.
export function parseSha256Sum(stdout: string): string | null {
  const match = /\b[0-9a-fA-F]{64}\b/.exec(stdout)
  return match ? match[0].toLowerCase() : null
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

// Install files into /usr/local/bin (root). The container's /usr/local is a
// named volume, so the files survive desktop restarts. Every copy is
// checksum-verified in the container before it counts as installed: a
// same-version reinstall whose copy silently did not land left the stale
// binary in place while the install reported success, and a developer
// iterating without a version bump believed a fix was live when it was not.
export async function syncPluginTools(
  userId: string,
  pluginId: string,
  files: PluginToolFile[],
) {
  const n = names(userId)
  if (files.length === 0) return false
  if (!(await isRunning(n.opencode))) return false
  for (const file of files) {
    if (!/^[\w.-]{1,64}$/.test(file.name)) {
      throw new HttpError(400, `invalid tool name: ${file.name}`, "plugin_tool")
    }
    const dir = mkdtempSync(join(tmpdir(), "ob-plugin-"))
    const local = join(dir, file.name)
    const bin = `/usr/local/bin/ob-plugin-${pluginId}-${file.name}`
    const want = sha256Hex(file.content)
    try {
      writeFileSync(local, file.content, { mode: 0o755 })
      let verified = false
      for (let attempt = 0; attempt < 2 && !verified; attempt += 1) {
        const copied = await sh(
          ["docker", "cp", local, `${n.opencode}:${bin}`],
          undefined,
          60_000,
        )
        if (copied.code !== 0) {
          throw new HttpError(
            502,
            `could not install tool ${file.name}`,
            "plugin_tool",
          )
        }
        const chmod = await sh(
          [
            "docker",
            "exec",
            n.opencode,
            "chmod",
            file.exec ? "755" : "644",
            bin,
          ],
          undefined,
          60_000,
        )
        if (chmod.code !== 0) {
          throw new HttpError(
            502,
            `could not install tool ${file.name}`,
            "plugin_tool",
          )
        }
        const summed = await sh(
          ["docker", "exec", n.opencode, "sha256sum", "--", bin],
          undefined,
          60_000,
        )
        verified = summed.code === 0 && parseSha256Sum(summed.stdout) === want
      }
      if (!verified) {
        throw new HttpError(
          502,
          `installed tool ${file.name} did not verify after copy (checksum mismatch) — the previous copy may still be in place; re-run the install`,
          "plugin_tool_verify",
        )
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return true
}

export async function removePluginTools(
  userId: string,
  pluginId: string,
  toolNames: string[],
) {
  const n = names(userId)
  if (toolNames.length === 0) return false
  for (const name of toolNames) {
    if (!/^[\w.-]{1,64}$/.test(name)) continue
    await sh([
      "docker",
      "exec",
      n.opencode,
      "rm",
      "-f",
      `/usr/local/bin/ob-plugin-${pluginId}-${name}`,
    ])
  }
  return true
}

export function pluginToolPrefix(pluginId: string) {
  return `/usr/local/bin/ob-plugin-${pluginId}-`
}

// From an `ls -1` listing, the installed tool names this plugin owns that the
// given manifest no longer declares (renames/drops leak binaries otherwise).
export function stalePluginTools(
  pluginId: string,
  listing: string,
  keepNames: string[],
) {
  const prefix = pluginToolPrefix(pluginId)
  const keep = new Set(keepNames)
  const stale: string[] = []
  for (const line of listing.split("\n")) {
    const full = line.trim()
    if (!full.startsWith(prefix)) continue
    const name = full.slice(prefix.length)
    if (!name || keep.has(name) || !/^[\w.-]{1,64}$/.test(name)) continue
    stale.push(name)
  }
  return stale
}

// Removes installed payload files the current manifest no longer declares.
// Call on every install/reinstall so renamed files[] do not leave orphans.
export async function prunePluginTools(
  userId: string,
  pluginId: string,
  keepNames: string[],
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const prefix = pluginToolPrefix(pluginId)
  const listed = await sh([
    "docker",
    "exec",
    n.opencode,
    "sh",
    "-c",
    `ls -1 '${prefix}'* 2>/dev/null || true`,
  ])
  const stale = stalePluginTools(pluginId, listed.stdout, keepNames)
  if (stale.length === 0) return false
  await removePluginTools(userId, pluginId, stale)
  return true
}

// Uninstall sweep: removes every payload file the plugin ever installed,
// independent of the names recorded in the stored manifest snapshot.
export async function removeAllPluginTools(userId: string, pluginId: string) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const prefix = pluginToolPrefix(pluginId)
  await sh(["docker", "exec", n.opencode, "sh", "-c", `rm -f '${prefix}'*`])
  return true
}

// Fires after a desktop's opencode container is (re)created. Registered by the
// control server so plugins can re-apply their init commands; the container
// filesystem is wiped on recreate, so anything a plugin installed outside the
// /usr/local and /home volumes has to be redone.
let desktopReadyHook: ((userId: string) => Promise<void>) | null = null
let desktopStoppingHook: ((userId: string) => Promise<void>) | undefined
export function onDesktopStopping(hook: (userId: string) => Promise<void>) {
  desktopStoppingHook = hook
}

// Fires on every successful desktop start (create or wake), unlike the
// ready hook above which only fires on a recreate. Used for deferred
// re-syncs that could not reach a sleeping desktop.
let desktopUpHook: ((userId: string) => Promise<void>) | null = null
let desktopAccountSyncHook:
  | ((userId: string) => Promise<{ changed: boolean }>)
  | null = null

// Tracks the in-flight boot re-apply per user so callers that own the process
// lifetime (recycle) can wait for it instead of killing it on exit.
const pluginSetups = new Map<string, Promise<void>>()

export function onDesktopReady(hook: (userId: string) => Promise<void>) {
  desktopReadyHook = hook
}

export function onDesktopUp(hook: (userId: string) => Promise<void>) {
  desktopUpHook = hook
}

export function onDesktopAccountSync(
  hook: (userId: string) => Promise<{ changed: boolean }>,
) {
  desktopAccountSyncHook = hook
}

/**
 * Create an isolated `0700` staging HOME inside the user's desktop container
 * pre-seeded with minimal provider config so adding or re-authenticating an
 * OAuth account never touches live `/home/agent` credentials or stalls on
 * onboarding prompts.
 */
export async function prepareOauthStagingHome(
  userId: string,
  provider: string,
  stagingHome: string,
): Promise<void> {
  if (!OAUTH_STAGING_RE.test(stagingHome)) {
    throw new Error("invalid oauth staging directory")
  }
  const n = names(userId)
  if (!(await isRunning(n.opencode))) throw new Error("desktop unavailable")
  const script = `
set -eu
umask 077
d="$1"
p="$2"
rm -rf "$d"
mkdir -p "$d/.config/opencode" "$d/.local/share/opencode" "$d/.codex" "$d/.claude" "$d/.gemini/antigravity-cli"
chmod 700 "$d"
if [ "$p" = "openai" ]; then
  printf '{}\\n' > "$d/.config/opencode/opencode.json"
  chmod 600 "$d/.config/opencode/opencode.json"
elif [ "$p" = "codex" ]; then
  printf 'cli_auth_credentials_store = "file"\\n' > "$d/.codex/config.toml"
  chmod 600 "$d/.codex/config.toml"
elif [ "$p" = "claude-code" ]; then
  printf '{"hasCompletedOnboarding":true}\\n' > "$d/.claude.json"
  chmod 600 "$d/.claude.json"
fi
`
  const res = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      n.opencode,
      "sh",
      "-c",
      script,
      "_",
      stagingHome,
      provider,
    ],
    undefined,
    15_000,
  )
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || "could not prepare oauth staging dir")
  }
}

export async function cleanupOauthStagingHome(
  userId: string,
  stagingHome: string,
): Promise<void> {
  if (!OAUTH_STAGING_RE.test(stagingHome)) return
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return
  await sh(
    ["docker", "exec", "-u", "agent", n.opencode, "rm", "-rf", "--", stagingHome],
    undefined,
    10_000,
  ).catch(() => {})
}

export async function captureDesktopProviderOauth(
  userId: string,
  provider: "openai" | "codex" | "claude-code" | "antigravity",
  root?: string,
): Promise<{
  files: Record<string, string>
  claudeOauthAccount?: Record<string, unknown> | null
  openaiEntry?: Record<string, unknown> | null
} | null> {
  if (root && !OAUTH_STAGING_RE.test(root)) {
    throw new Error("invalid oauth capture root")
  }
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return null
  const res = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-provider-oauth.sh",
    ],
    JSON.stringify({ op: "capture", provider, ...(root ? { root } : {}) }),
    15_000,
  )
  if (res.code !== 0 || !res.stdout.trim()) return null
  try {
    return JSON.parse(res.stdout) as {
      files: Record<string, string>
      claudeOauthAccount?: Record<string, unknown> | null
      openaiEntry?: Record<string, unknown> | null
    }
  } catch {
    return null
  }
}

export async function applyDesktopProviderOauth(
  userId: string,
  provider: "openai" | "codex" | "claude-code" | "antigravity",
  payload: {
    files: Record<string, string>
    claudeOauthAccount?: Record<string, unknown>
    openaiEntry?: {
      type: "oauth"
      refresh: string
      access: string
      expires: number
      accountId?: string
    }
    marker: { accountId: string; revision: string }
    preserveCaches?: boolean
  },
): Promise<boolean> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const res = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-provider-oauth.sh",
    ],
    JSON.stringify({ op: "apply", provider, ...payload }),
    20_000,
  )
  return res.code === 0
}

export async function clearDesktopProviderOauth(
  userId: string,
  provider: "openai" | "codex" | "claude-code" | "antigravity",
): Promise<boolean> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const res = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-provider-oauth.sh",
    ],
    JSON.stringify({ op: "clear", provider }),
    15_000,
  )
  return res.code === 0
}

export async function cleanupStaleOauthStagingDirs(
  userId: string,
): Promise<void> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return
  await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      n.opencode,
      "sh",
      "-c",
      "rm -rf /tmp/ob-oauth-login-* 2>/dev/null || true",
    ],
    undefined,
    10_000,
  ).catch(() => {})
}

export async function readDesktopActiveAccountMarkers(
  userId: string,
): Promise<
  Record<
    string,
    { accountId: string; revision: string; hasCredentialFile?: boolean }
  >
> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return {}
  const res = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "python3",
      "-c",
      `import json, os, re
home = os.environ.get("HOME", "/home/agent")
f = os.path.join(home, ".open-bot/cli-bridge/active-accounts.json")
markers = {}
if os.path.isfile(f) and not os.path.islink(f):
  try:
    raw = json.load(open(f, "r", encoding="utf-8"))
    if isinstance(raw, dict): markers = raw
  except Exception:
    markers = {}
def has_file(p):
  if p == "codex":
    t = os.path.join(home, ".codex/auth.json")
    return os.path.isfile(t) and not os.path.islink(t)
  if p == "claude-code":
    t = os.path.join(home, ".claude/.credentials.json")
    return os.path.isfile(t) and not os.path.islink(t)
  if p == "openai":
    t = os.path.join(home, ".local/share/opencode/auth.json")
    if not (os.path.isfile(t) and not os.path.islink(t)): return False
    try:
      doc = json.load(open(t, "r", encoding="utf-8"))
      return isinstance(doc, dict) and isinstance(doc.get("openai"), dict) and doc["openai"].get("type") == "oauth"
    except Exception:
      return False
  if p == "antigravity":
    d = os.path.join(home, ".gemini/antigravity-cli")
    if not os.path.isdir(d) or os.path.islink(d): return False
    pat = re.compile(r"^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$")
    return any(pat.match(x) and os.path.isfile(os.path.join(d, x)) and not os.path.islink(os.path.join(d, x)) for x in os.listdir(d))
  return False
out = {}
for provider, val in markers.items():
  if isinstance(val, dict) and isinstance(val.get("accountId"), str) and isinstance(val.get("revision"), str):
    out[provider] = {"accountId": val["accountId"], "revision": val["revision"], "hasCredentialFile": has_file(provider)}
print(json.dumps(out))`,
    ],
    undefined,
    10_000,
  )
  if (res.code !== 0 || !res.stdout.trim()) return {}
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>
    const out: Record<
      string,
      { accountId: string; revision: string; hasCredentialFile?: boolean }
    > = {}
    for (const [k, v] of Object.entries(parsed ?? {})) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as { accountId?: unknown }).accountId === "string" &&
        typeof (v as { revision?: unknown }).revision === "string"
      ) {
        out[k] = {
          accountId: (v as { accountId: string }).accountId,
          revision: (v as { revision: string }).revision,
          hasCredentialFile:
            typeof (v as { hasCredentialFile?: unknown }).hasCredentialFile ===
            "boolean"
              ? (v as { hasCredentialFile: boolean }).hasCredentialFile
              : undefined,
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export async function fenceCliBridgeProvider(
  userId: string,
  provider: "codex" | "claude-code" | "antigravity",
  op: "begin" | "end",
  force = false,
): Promise<{ ok: boolean; busy?: boolean; activeCount?: number }> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return { ok: true }
  const url = `http://127.0.0.1:4760/v1/sessions/fence?provider=${encodeURIComponent(provider)}&op=${op}${force ? "&force=1" : ""}`
  const res = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      n.opencode,
      "curl",
      "-sS",
      "-w",
      "\n%{http_code}",
      "--max-time",
      "10",
      "-X",
      "POST",
      url,
    ],
    undefined,
    15_000,
  )
  if (res.code !== 0) {
    // Fail closed unless the desktop container actually stopped in the meantime.
    if (!(await isRunning(n.opencode))) return { ok: true }
    return { ok: false, busy: false }
  }
  const lines = res.stdout.trim().split("\n")
  const status = Number(lines.pop() ?? 0)
  const bodyText = lines.join("\n")
  if (status === 409) {
    try {
      const parsed = JSON.parse(bodyText) as { activeCount?: number }
      return { ok: false, busy: true, activeCount: parsed.activeCount ?? 1 }
    } catch {
      return { ok: false, busy: true, activeCount: 1 }
    }
  }
  return { ok: (status >= 200 && status < 300) || status === 404 }
}

export async function refreshCliProviderModels(
  userId: string,
  provider: "codex" | "claude-code" | "antigravity",
): Promise<boolean> {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const res = await sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "bun",
      "/opt/open-bot/cli-bridge/apply-config.ts",
      "--provider",
      provider,
    ],
    undefined,
    45_000,
  )
  return res.code === 0
}

// Resolves when the plugin boot re-apply started by the last desktop (re)create
// has finished — immediately when none is running.
export function pluginSetupDone(userId: string): Promise<void> {
  return pluginSetups.get(userId) ?? Promise.resolve()
}

// Whether the plugin boot re-apply of the user's last desktop (re)create is
// still running — the moment its payload files are being put back.
export function pluginSetupInFlight(userId: string): boolean {
  return pluginSetups.has(userId)
}

export type PluginInitResult = {
  ran: boolean
  ok: boolean
  timedOut: boolean
  output: string
}

const PLUGIN_INIT_TIMEOUT_MS = 8 * 60_000
const PLUGIN_INIT_OUTPUT_LIMIT = 32 * 1024

// Run a plugin's setup commands as root inside the desktop. Output is appended
// to /home/agent/.open-bot/plugin-init/<pluginId>.log (on the home volume, so
// it survives desktop recreation). Commands must be idempotent: they run at
// install and again after every desktop recreate.
export async function runPluginInitCommands(
  userId: string,
  pluginId: string,
  commands: string[],
  label = "init",
): Promise<PluginInitResult> {
  if (commands.length === 0) {
    return { ran: false, ok: true, timedOut: false, output: "" }
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) {
    throw new HttpError(400, "invalid plugin id", "plugin_id")
  }
  const n = names(userId)
  if (!(await isRunning(n.opencode))) {
    return {
      ran: false,
      ok: false,
      timedOut: false,
      output: "desktop is not running",
    }
  }
  const runFindChown = (roots: string[], timeoutMs: number) =>
    // Plugin commands run as root; make sure anything they dropped into the
    // agent's own directories stays writable by the agent — even if a setup
    // command failed or timed out midway (#394). Only entries that are not
    // already agent:agent are touched: a chown rewrites the ctime of every file
    // it visits, and desktop file guards compare ctime (#337). `-h` changes
    // symlinks themselves, never targets (preventing dangling-link failures).
    sh(
      [
        "docker",
        "exec",
        n.opencode,
        "find",
        ...roots,
        "(",
        "!",
        "-user",
        "agent",
        "-o",
        "!",
        "-group",
        "agent",
        ")",
        "-exec",
        "chown",
        "-h",
        "agent:agent",
        "{}",
        "+",
      ],
      undefined,
      timeoutMs,
    ).catch(() => {})
  const repairOwnership = async () => {
    // Repair small critical paths first so a large workspace tree can never
    // starve ~/.bun or the init log under a timeout (#394).
    await runFindChown(
      ["/home/agent/.bun", "/home/agent/.open-bot/plugin-init"],
      15_000,
    )
    await runFindChown(
      ["/home/agent/workspace", "/home/agent/plugins-create"],
      60_000,
    )
  }
  const echoed = commands.map((command) => command.replaceAll("\n", " "))
  const script = [
    "set -e -o pipefail",
    "install -d -o agent -g agent /home/agent/.open-bot/plugin-init",
    `log=/home/agent/.open-bot/plugin-init/${pluginId}.log`,
    'touch "$log" && chown agent:agent "$log"',
    'exec > >(tee -a "$log") 2>&1',
    `echo "=== plugin ${pluginId} ${label} at $(date -Is) ==="`,
    ...commands.flatMap((command, index) => [
      `echo "+ ${echoed[index]}"`,
      command,
    ]),
    'echo "=== done ==="',
    "",
  ].join("\n")
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        "-e",
        "HOME=/home/agent",
        // Keep root-invoked package manager caches out of /home/agent so a
        // plugin setup command cannot leave root-owned cache files for the
        // agent user (#394). disk-cleanup.sh prunes these /root caches.
        "-e",
        "BUN_INSTALL_CACHE_DIR=/root/.bun/install/cache",
        "-e",
        "npm_config_cache=/root/.npm",
        "-e",
        "PIP_CACHE_DIR=/root/.cache/pip",
        "-e",
        "XDG_CACHE_HOME=/root/.cache",
        n.opencode,
        "bash",
        "-s",
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    )
  } catch (caught) {
    return {
      ran: true,
      ok: false,
      timedOut: false,
      output:
        caught instanceof Error ? caught.message : "plugin setup failed to run",
    }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill()
    } catch {}
  }, PLUGIN_INIT_TIMEOUT_MS)
  let writeError: string | null = null
  try {
    const stdin = proc.stdin
    if (!stdin || typeof stdin === "number") {
      throw new Error("plugin setup failed to run")
    }
    stdin.write(script)
    await stdin.end()
  } catch (caught) {
    writeError =
      caught instanceof Error ? caught.message : "plugin setup failed to run"
  }
  try {
    const outStream = typeof proc.stdout === "number" ? null : proc.stdout
    const errStream = typeof proc.stderr === "number" ? null : proc.stderr
    const finished = Promise.all([
      readCapped(outStream, PLUGIN_INIT_OUTPUT_LIMIT),
      readCapped(errStream, PLUGIN_INIT_OUTPUT_LIMIT),
      proc.exited,
    ])
    const raced = await Promise.race([
      finished.then((value) => ({ done: true as const, value })),
      Bun.sleep(PLUGIN_INIT_TIMEOUT_MS + 5_000).then(() => ({
        done: false as const,
      })),
    ])
    if (!raced.done) {
      timedOut = true
      try {
        proc.kill()
      } catch {}
      return { ran: true, ok: false, timedOut: true, output: "" }
    }
    const [stdout, stderr, code] = raced.value
    const output = `${stdout}\n${stderr}`.trim()
    const ok = code === 0 && !timedOut
    return {
      ran: true,
      ok,
      timedOut,
      output: writeError ? `${output}\n${writeError}`.trim() : output,
    }
  } catch (caught) {
    return {
      ran: true,
      ok: false,
      timedOut,
      output:
        writeError ??
        (caught instanceof Error ? caught.message : "plugin setup failed"),
    }
  } finally {
    clearTimeout(timer)
    await repairOwnership()
  }
}

// Write the plugin's merged config (vault grants + settings) into the desktop,
// following the apply-*.sh pattern. data: null removes the file.
export async function syncPluginAuth(
  userId: string,
  pluginId: string,
  data: Record<string, unknown> | null,
) {
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      "/opt/open-bot/apply-plugin-auth.sh",
    ],
    JSON.stringify({ file: `plugin-${pluginId}.json`, data: data ?? null }),
    // A small file write through docker exec answers in well under a second;
    // a longer stall means the desktop is wedged, and the caller should hear
    // about it fast instead of holding the CLI past its own timeouts.
    30_000,
  )
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new Error(
        "desktop image is missing plugin setup. Rebuild images, then sleep and start the desktop.",
      )
    }
    throw new Error(detail || "could not write plugin config")
  }
  return true
}

// Persistent path (on the /home volume) of the instructions file a plugin's
// `opencode.agentsMd` text is written to; referenced from opencode.json's
// instructions array so it loads next to the seed AGENTS.md.
export function pluginAgentsMdPath(pluginId: string) {
  return `/home/agent/.config/open-bot/agents-md/plugin-${pluginId}.md`
}

// Write (or remove) a plugin's agentsMd instructions file in the desktop.
// data: null removes the file and prunes the directory best effort.
export async function syncPluginAgentsMd(
  userId: string,
  pluginId: string,
  text: string | null,
) {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) {
    throw new HttpError(400, "invalid plugin id", "plugin_id")
  }
  const n = names(userId)
  const dir = "/home/agent/.config/open-bot/agents-md"
  const file = pluginAgentsMdPath(pluginId)
  if (!(await isRunning(n.opencode))) return false
  if (text === null) {
    await sh(["docker", "exec", n.opencode, "rm", "-f", file])
    await sh([
      "docker",
      "exec",
      n.opencode,
      "rmdir",
      "--ignore-fail-on-non-empty",
      dir,
    ]).catch(() => {})
    return true
  }
  if (!text.trim() || text.length > 4000) {
    throw new HttpError(400, "invalid agentsMd text", "plugin_agents_md")
  }
  const local = mkdtempSync(join(tmpdir(), "ob-agentsmd-"))
  const tmp = join(local, `plugin-${pluginId}.md`)
  try {
    writeFileSync(
      tmp,
      `<!-- open-bot plugin: ${pluginId} -->\n\n${text.trim()}\n`,
      { mode: 0o644 },
    )
    const wrote = await sh(
      [
        "docker",
        "exec",
        n.opencode,
        "mkdir",
        "-p",
        "--",
        "/home/agent/.config/open-bot/agents-md",
      ],
      undefined,
      60_000,
    )
    if (wrote.code !== 0) {
      throw new HttpError(
        502,
        "could not create the agents-md directory",
        "plugin_agents_md",
      )
    }
    const copied = await sh(
      ["docker", "cp", tmp, `${n.opencode}:${file}`],
      undefined,
      60_000,
    )
    if (copied.code !== 0) {
      throw new HttpError(
        502,
        "could not write the plugin instructions file",
        "plugin_agents_md",
      )
    }
    const chown = await sh(
      ["docker", "exec", n.opencode, "chown", "agent:agent", file],
      undefined,
      60_000,
    )
    if (chown.code !== 0) {
      throw new HttpError(
        502,
        "could not set the instructions file owner",
        "plugin_agents_md",
      )
    }
  } finally {
    rmSync(local, { recursive: true, force: true })
  }
  return true
}

// Boot-time companion of syncPluginAgentsMd: writes the file only when it is
// missing (fresh /home volume, install while the desktop was asleep). Returns
// true when the file was (re)created.
export async function ensurePluginAgentsMd(
  userId: string,
  pluginId: string,
  text: string,
): Promise<boolean> {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) {
    throw new HttpError(400, "invalid plugin id", "plugin_id")
  }
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const check = await sh([
    "docker",
    "exec",
    n.opencode,
    "test",
    "-f",
    pluginAgentsMdPath(pluginId),
  ])
  if (check.code === 0) return false
  await syncPluginAgentsMd(userId, pluginId, text)
  return true
}

// Desktop path of a plugin's CONFIG.md configuration guide (the repo-root
// CONFIG.md shipped in the plugin project, aimed at the installing agent).
export function pluginConfigGuidePath(pluginId: string) {
  return `/home/agent/.config/open-bot/plugin-${pluginId}.CONFIG.md`
}

// Write (or remove) a plugin's CONFIG.md configuration guide in the desktop.
// data: null removes the file. No-ops (false) when the desktop is not
// running; the boot re-sync covers installs that happened offline.
export async function syncPluginConfigGuide(
  userId: string,
  pluginId: string,
  data: string | null,
) {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) {
    throw new HttpError(400, "invalid plugin id", "plugin_id")
  }
  const n = names(userId)
  const file = pluginConfigGuidePath(pluginId)
  if (!(await isRunning(n.opencode))) return false
  if (data === null) {
    await sh(["docker", "exec", n.opencode, "rm", "-f", file])
    return true
  }
  if (!data.trim() || data.length > 512 * 1024) {
    throw new HttpError(400, "invalid plugin CONFIG.md", "plugin_config_guide")
  }
  const local = mkdtempSync(join(tmpdir(), "ob-configguide-"))
  const tmp = join(local, `plugin-${pluginId}.CONFIG.md`)
  try {
    writeFileSync(tmp, data, { mode: 0o644 })
    const copied = await sh(
      ["docker", "cp", tmp, `${n.opencode}:${file}`],
      undefined,
      60_000,
    )
    if (copied.code !== 0) {
      throw new HttpError(
        502,
        "could not write the plugin config guide",
        "plugin_config_guide",
      )
    }
    const chown = await sh(
      ["docker", "exec", n.opencode, "chown", "agent:agent", file],
      undefined,
      60_000,
    )
    if (chown.code !== 0) {
      throw new HttpError(
        502,
        "could not set the config guide owner",
        "plugin_config_guide",
      )
    }
  } finally {
    rmSync(local, { recursive: true, force: true })
  }
  return true
}

// Merge (patch non-null) or remove (patch null) a plugin's OpenCode plugin
// packages, MCP servers, agent definitions, agent tool overrides, and
// instructions entries in the desktop's opencode.json. agents/agentTools use
// deep merges so patches to existing agents (e.g. tool denies on build)
// compose with each other; instructions is a set of file paths.
// Exported for docker.test.ts: the jq program behind syncOpencodePlugin.
// $rmM/$rmA are arrays (index is valid); $rmT[$n] is an object of glob→bool,
// so membership must use has() — index() on an object throws under jq 1.6/1.7.
export function opencodePatchProgram() {
  return [
    ".plugin = (((.plugin // []) + $addP) - $rmP | unique)",
    ".mcp = (((.mcp // {}) + $addM) | with_entries(select(.key as $k | ($rmM | index($k)) | not)))",
    ".agent = (((.agent // {}) * $addA) | with_entries(select(.key as $k | ($rmA | index($k)) | not)))",
    "reduce ($addT | keys_unsorted[]) as $n (.; (.agent[$n].tools) = (((.agent[$n].tools) // {}) + $addT[$n]))",
    "reduce ($rmT | keys_unsorted[]) as $n (.; if .agent[$n].tools then .agent[$n].tools = ((.agent[$n].tools) | with_entries(select(.key as $k | ($rmT[$n] | has($k)) | not))) | if (.agent[$n].tools | length) == 0 then del(.agent[$n].tools) else . end else . end)",
    ".instructions = (((.instructions // []) + $addI) - $rmI | unique)",
  ].join(" | ")
}

export async function syncOpencodePlugin(
  userId: string,
  patch: {
    addPlugins: string[]
    removePlugins: string[]
    addMcp: Record<string, unknown>
    removeMcp: string[]
    addAgents?: Record<string, Record<string, unknown>>
    removeAgents?: string[]
    addAgentTools?: Record<string, Record<string, boolean>>
    removeAgentTools?: Record<string, Record<string, boolean>>
    addInstructions?: string[]
    removeInstructions?: string[]
  } | null,
) {
  const n = names(userId)
  const empty =
    !patch ||
    (patch.addPlugins.length === 0 &&
      patch.removePlugins.length === 0 &&
      Object.keys(patch.addMcp).length === 0 &&
      patch.removeMcp.length === 0 &&
      Object.keys(patch.addAgents ?? {}).length === 0 &&
      (patch.removeAgents ?? []).length === 0 &&
      Object.keys(patch.addAgentTools ?? {}).length === 0 &&
      Object.keys(patch.removeAgentTools ?? {}).length === 0 &&
      (patch.addInstructions ?? []).length === 0 &&
      (patch.removeInstructions ?? []).length === 0)
  if (empty) return false
  if (!(await isRunning(n.opencode))) return false
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
  const program = opencodePatchProgram()
  const script = [
    "sh",
    "-c",
    `jq --argjson addP ${quote(JSON.stringify(patch.addPlugins))} --argjson rmP ${quote(JSON.stringify(patch.removePlugins))} --argjson addM ${quote(JSON.stringify(patch.addMcp))} --argjson rmM ${quote(JSON.stringify(patch.removeMcp))} --argjson addA ${quote(JSON.stringify(patch.addAgents ?? {}))} --argjson rmA ${quote(JSON.stringify(patch.removeAgents ?? []))} --argjson addT ${quote(JSON.stringify(patch.addAgentTools ?? {}))} --argjson rmT ${quote(JSON.stringify(patch.removeAgentTools ?? {}))} --argjson addI ${quote(JSON.stringify(patch.addInstructions ?? []))} --argjson rmI ${quote(JSON.stringify(patch.removeInstructions ?? []))} '${program}' $HOME/.config/opencode/opencode.json > /tmp/oc-plugin.json && mv /tmp/oc-plugin.json $HOME/.config/opencode/opencode.json`,
  ]
  const result = await sh([
    "docker",
    "exec",
    "-u",
    "agent",
    "-e",
    "HOME=/home/agent",
    n.opencode,
    ...script,
  ])
  if (result.code !== 0) {
    throw new HttpError(
      502,
      result.stderr.trim() ||
        result.stdout.trim() ||
        "could not update the agent config",
      "opencode_plugin",
    )
  }
  return true
}

export async function desktopExec(
  userId: string,
  role: "opencode" | "computer",
  args: string[],
  timeoutMs?: number,
) {
  const n = names(userId)
  return sh(["docker", "exec", n[role], ...args], undefined, timeoutMs)
}

// Mirrors one OpenViking skill to ~/.config/opencode/skills/<name>/SKILL.md
// so opencode's skill loader discovers custom/plugin skills, not only the
// seed set the entrypoint copies (#15/#19). OpenViking stays authoritative;
// `content: null` removes the mirror. Best-effort false when the desktop is
// asleep — the next wake re-syncs the whole set.
export async function writeVikingSkillFile(
  userId: string,
  name: string,
  content: string | null,
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return false
  const n = names(userId)
  if (!(await isRunning(n.opencode))) return false
  const dir = `/home/agent/.config/opencode/skills/${name}`
  if (content === null) {
    const removed = await sh(
      ["docker", "exec", "-u", "agent", n.opencode, "rm", "-rf", "--", dir],
      undefined,
      30_000,
    )
    return removed.code === 0
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "ob-skill-"))
  const local = join(tmpDir, "SKILL.md")
  try {
    writeFileSync(local, content)
    const made = await sh(
      ["docker", "exec", "-u", "agent", n.opencode, "mkdir", "-p", "--", dir],
      undefined,
      30_000,
    )
    if (made.code !== 0) return false
    const copied = await sh(
      ["docker", "cp", local, `${n.opencode}:${dir}/SKILL.md`],
      undefined,
      30_000,
    )
    if (copied.code !== 0) return false
    const owned = await sh(
      [
        "docker",
        "exec",
        "-u",
        "root",
        n.opencode,
        "chown",
        "agent:agent",
        "--",
        `${dir}/SKILL.md`,
      ],
      undefined,
      30_000,
    )
    return owned.code === 0
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function writeAgentUpload(
  userId: string,
  path: string,
  bytes: Uint8Array,
) {
  if (!isUploadPath(path))
    throw new HttpError(400, "invalid upload path", "invalid_upload")
  // Stage on the destination disk as the desktop user. Docker cp can leave
  // a truncated root-owned attachment behind when a write runs out of space.
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      names(userId).opencode,
      "/usr/bin/python3",
      "-IS",
      "-c",
      `
import errno, os, sys, tempfile
path, length = sys.argv[1:]
data = sys.stdin.buffer.read()
if len(data) != int(length):
    sys.exit(1)
directory = os.path.dirname(path)
try:
    os.makedirs(directory, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temp:
        try:
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
            os.replace(temp.name, path)
        except BaseException:
            os.unlink(temp.name)
            raise
except OSError as error:
    sys.exit(73 if error.errno in (errno.ENOSPC, errno.EDQUOT) else 1)
`,
      path,
      String(bytes.byteLength),
    ],
    bytes,
  )
  if (result.code === 73)
    throw new HttpError(
      507,
      "Desktop disk full. Free space and try again.",
      "disk_full",
    )
  if (result.code !== 0)
    throw new HttpError(502, "could not save the file", "upload_failed")
}

// `timeoutMs` kills the `docker exec` client when it expires: on a desktop
// saturated by a cold start the exec itself can hang, and a caller that
// only races the promise would leave one behind per call.
export const inferenceMergeScript = `
  const fs = require('node:fs')
  const path = process.env.HOME + '/.config/opencode/opencode.json'
  const incoming = JSON.parse(fs.readFileSync(0, 'utf8'))
  const cfg = JSON.parse(fs.readFileSync(path, 'utf8'))
  const plugin = /^obp-[a-z0-9-]+-[a-f0-9]{24}$/
  const owned = Object.entries(cfg.provider ?? {}).filter(([id]) =>
    plugin.test(id) || (id === 'open-bot-ai' && Object.hasOwn(incoming, id)))
  let changed = JSON.stringify(Object.fromEntries(owned)) !== JSON.stringify(incoming)
    for (const field of ['model', 'small_model']) {
      const ref = cfg[field]
      if (typeof ref !== 'string') continue
      const id = ref.split('/')[0]
      if ((plugin.test(id) || (id === 'open-bot-ai' && Object.hasOwn(incoming, id))) &&
          !Object.hasOwn(incoming[id]?.models ?? {}, ref.slice(id.length + 1))) {
        delete cfg[field]
        changed = true
      }
    }
  if (changed) {
    for (const [id] of owned) delete cfg.provider[id]
    cfg.provider = {...cfg.provider, ...incoming}
    const temp = path + '.' + crypto.randomUUID()
    fs.writeFileSync(temp, JSON.stringify(cfg, null, 2), {mode: 0o600, flag:'wx'})
    fs.renameSync(temp, path)
    console.log('changed')
  }`

export async function mergeInferenceProviders(userId: string, config: object) {
  const container = names(userId).opencode
  if (!(await isRunning(container))) return false
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      container,
      "bun",
      "-e",
      inferenceMergeScript,
    ],
    JSON.stringify(config),
    15000,
  )
  if (result.code) throw Error("Provider config sync failed")
  return result.stdout.trim() === "changed"
}

export async function opencodeExec(
  userId: string,
  args: string[],
  timeoutMs?: number,
) {
  const n = names(userId)
  return sh(
    [
      "docker",
      "exec",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      n.opencode,
      ...args,
    ],
    undefined,
    timeoutMs,
  )
}

export async function writeProjectFile(
  userId: string,
  path: string,
  bytes: Uint8Array,
) {
  // Callers validate the path against a registered project, which may live
  // anywhere under /home/agent (e.g. ~/plugins-create), not just ~/workspace.
  if (!path.startsWith("/home/agent/"))
    throw new HttpError(400, "invalid project path", "invalid_path")
  const n = names(userId)
  const dir = mkdtempSync(join(tmpdir(), "ob-project-"))
  const local = join(dir, "file")
  try {
    writeFileSync(local, bytes)
    const parent = path.slice(0, path.lastIndexOf("/")) || "/"
    const made = await sh([
      "docker",
      "exec",
      "-u",
      "agent",
      n.opencode,
      "mkdir",
      "-p",
      "--",
      parent,
    ])
    if (made.code !== 0)
      throw new HttpError(502, "could not save the file", "write_failed")
    const copied = await sh(["docker", "cp", local, `${n.opencode}:${path}`])
    if (copied.code !== 0)
      throw new HttpError(502, "could not save the file", "write_failed")
    const owned = await sh([
      "docker",
      "exec",
      "-u",
      "root",
      n.opencode,
      "chown",
      "agent:agent",
      "--",
      path,
    ])
    if (owned.code !== 0)
      throw new HttpError(502, "could not save the file", "write_failed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const SCRIPT_READ_LIMIT = 16_001

async function readCapped(
  stream: ReadableStream<Uint8Array> | null | undefined,
  max: number,
): Promise<string> {
  if (!stream) return ""
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || size >= max) continue
      const room = max - size
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value)
      size += Math.min(value.byteLength, room)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export async function opencodeScript(
  userId: string,
  script: string,
  timeoutMs: number,
  eventJson?: string,
) {
  const n = names(userId)
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        "-u",
        "agent",
        "-e",
        "HOME=/home/agent",
        ...(eventJson ? ["-e", `OPEN_BOT_EVENT=${eventJson}`] : []),
        "-w",
        "/home/agent/workspace",
        n.opencode,
        "bash",
        "-s",
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    )
  } catch (caught) {
    return {
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      spawnError:
        caught instanceof Error ? caught.message : "script failed to start",
    }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill()
    } catch {}
  }, timeoutMs)
  let writeError: string | null = null
  try {
    const stdin = proc.stdin
    if (!stdin || typeof stdin === "number")
      throw new Error("script failed to start")
    stdin.write(script)
    await stdin.end()
  } catch (caught) {
    writeError =
      caught instanceof Error ? caught.message : "script failed to start"
  }
  const outStream = typeof proc.stdout === "number" ? null : proc.stdout
  const errStream = typeof proc.stderr === "number" ? null : proc.stderr
  try {
    const finished = Promise.all([
      readCapped(outStream, SCRIPT_READ_LIMIT),
      readCapped(errStream, SCRIPT_READ_LIMIT),
      proc.exited,
    ])
    const result = await Promise.race([
      finished.then((value) => ({ done: true as const, value })),
      Bun.sleep(timeoutMs + 5_000).then(() => ({ done: false as const })),
    ])
    if (!result.done) {
      timedOut = true
      try {
        proc.kill()
      } catch {}
      return {
        code: null,
        stdout: "",
        stderr: "",
        timedOut: true,
        spawnError: null,
      }
    }
    const [stdout, stderr, code] = result.value
    return {
      code,
      stdout,
      stderr,
      timedOut,
      spawnError: stdout || stderr ? null : writeError,
    }
  } catch (caught) {
    return {
      code: null,
      stdout: "",
      stderr: "",
      timedOut,
      spawnError:
        writeError ??
        (caught instanceof Error ? caught.message : "script failed to start"),
    }
  } finally {
    clearTimeout(timer)
  }
}
