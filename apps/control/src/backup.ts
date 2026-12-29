import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  assertLocalBackupFile,
  type Db,
  pauseWorkerSnapshot,
} from "@open-bot/db"
import {
  createDecryptStream,
  decryptBuffer,
  encryptBuffer,
  gunzipBounded,
  isEncryptedBuffer,
  isEncryptedFile,
  sha256File,
  streamToFileWithHash,
  verifyEncryptedFileComplete,
} from "./backup-crypto"
import {
  checkControlLedgers,
  checkFile,
  checkLedgerInventory,
  checkSqlite,
  installPlugins,
  type PluginSnapshot,
  snapshotPlugins,
  stagePlugins,
} from "./backup-plugin-db"
import { readBoundedBytes } from "./body-limit"
import { nextCronTime, parseCron } from "./cron"
import { runningVerdict, listSharedProjectVolumes } from "./docker"
import { enabled as chromeProfilesEnabled } from "./chrome-binding"
import { lockUser } from "./screens"
import { dataDir, names, opencodeImage, teamVikingNames } from "./env"
import {
  pluginDbDir,
  sharedPluginDbDir,
  withPrivateDbRestore,
} from "./plugin-db"
import { sh } from "./shell"

export const BACKUP_CONFIG_KEY = "backup_config"
export const BACKUP_STATUS_KEY = "backup_status"
export const BACKUP_NEXT_RUN_KEY = "backup_next_run_at"
export const SECRET_MASK = "••••••••"

const RCLONE_IMAGE = process.env.RCLONE_IMAGE ?? "rclone/rclone:1.69.3"
const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000
const BACKUP_FORMAT_VERSION = 2
const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const VOLUME_FILES = [
  { volume: "home", file: "home.tar.gz" },
  { volume: "usrLocal", file: "usr-local.tar.gz" },
  { volume: "vikingData", file: "viking.tar.gz" },
] as const

const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/i
const CONTROL_OR_NEWLINE = /[\r\n\0]/

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
  "fd00:ec2::254",
  "::ffff:169.254.169.254",
  "::ffff:a9fe:a9fe",
  "::ffff:a9fe:aa02",
  "::ffff:6464:64c8",
])

export type BackupBucket = {
  endpoint: string
  region: string
  provider: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  prefix: string
}

export type BackupConfig = {
  enabled: boolean
  schedule: string | null
  keepLocal: number
  keepRemote: number
  bucket: BackupBucket | null
  encryptionPassphrase?: string | null
}

export type BackupVolumeEntry = {
  name: string
  file: string
  bytes: number
  sha256?: string
}

export type BackupSharedProjectEntry = {
  slug: string
  volume: string
  file: string
  bytes: number
  sha256?: string
}

export type BackupFileEntry = {
  file: string
  bytes: number
  sha256?: string
}

export type BackupUserEntry = {
  userId: string
  email: string
  key: string
  pluginDbs?: PluginSnapshot[]
  volumes: BackupVolumeEntry[]
}

export type BackupManifest = {
  version?: number
  id: string
  startedAt: number
  finishedAt: number
  trigger: "manual" | "schedule" | "pre-reset"
  label: string | null
  encrypted?: boolean
  schemaVersion?: number | null
  warnings?: string[]
  controlDb: { bytes: number; sha256?: string } | null
  sharedPluginDbs?: PluginSnapshot[]
  sharedViking?: {
    volume: string
    file: string
    bytes: number
    sha256?: string
  } | null
  sharedProjects?: BackupSharedProjectEntry[]
  mediaVault?: BackupFileEntry | null
  workspaceMedia?: BackupFileEntry | null
  users: BackupUserEntry[]
  totalBytes: number
}

export type BackupSummary = {
  id: string
  startedAt: number
  finishedAt: number
  trigger: string
  label: string | null
  totalBytes: number
  encrypted?: boolean
  hasControlDb: boolean
  hasSharedViking?: boolean
  hasSharedProjects?: boolean
  hasMediaVault?: boolean
  hasWorkspaceMedia?: boolean
  warnings?: string[]
  users: { userId: string; email: string; files: number; pluginDbs?: number }[]
}

export type RemoteBackupSummary = BackupSummary & {
  presentLocally: boolean
}

export type BackupRunState = {
  id: string
  state: "running" | "done" | "failed"
  error: string | null
  remoteError?: string | null
  manifest: BackupManifest | null
  userIds: string[]
  includeControlDb: boolean
}

export type BackupStatus = {
  running: boolean
  lastRunAt: number | null
  lastError: string | null
  lastRemoteError?: string | null
}

export function backupRoot() {
  return join(dataDir, "backups")
}

export function defaultBackupConfig(): BackupConfig {
  return {
    enabled: false,
    schedule: "0 4 * * *",
    keepLocal: 5,
    keepRemote: 20,
    bucket: null,
    encryptionPassphrase: null,
  }
}

const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;]*[a-zA-Z]`,
  "g",
)

export function sanitizeBackupLabel(raw: unknown): string | null {
  if (raw == null) return null
  const stripped = String(raw).replace(ANSI_ESCAPE_RE, "")
  let out = ""
  let prevSpace = false
  for (const ch of stripped) {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) {
      if (!prevSpace) {
        out += " "
        prevSpace = true
      }
    } else {
      out += ch
      prevSpace = false
    }
  }
  const cleaned = out.trim().slice(0, 80)
  return cleaned || null
}

function validateBucketEndpoint(endpoint: string): string | null {
  if (!endpoint) return null
  if (CONTROL_OR_NEWLINE.test(endpoint)) {
    return "bucket endpoint contains invalid control characters"
  }
  if (!/^https?:\/\//.test(endpoint)) {
    return "bucket endpoint must be an http(s) URL"
  }
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    return "bucket endpoint is not a valid URL"
  }
  if (parsed.username || parsed.password) {
    return "bucket endpoint must not include embedded credentials"
  }
  // Normalize IPv6 brackets and trailing DNS dots so variants cannot bypass checks.
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host.startsWith("169.254.") ||
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("::ffff:a9fe:") ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    host.endsWith(".metadata.google.internal")
  ) {
    return "bucket endpoint targets a blocked link-local/metadata address"
  }
  return null
}

export function parseBackupConfig(
  raw: unknown,
  existing?: BackupConfig | null,
): {
  error?: string
  value?: BackupConfig
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { error: "config must be an object" }
  const body = raw as Record<string, unknown>
  const enabled = Boolean(body.enabled)
  let schedule: string | null = null
  if (typeof body.schedule === "string" && body.schedule.trim()) {
    schedule = body.schedule.trim()
    try {
      parseCron(schedule)
    } catch (error) {
      return {
        error: `invalid schedule: ${error instanceof Error ? error.message : "bad cron"}`,
      }
    }
  } else if (body.schedule != null && body.schedule !== "") {
    return { error: "schedule must be a cron string or null" }
  }
  const keepLocal = Math.floor(Number(body.keepLocal ?? 5))
  if (!Number.isFinite(keepLocal) || keepLocal < 1 || keepLocal > 100)
    return { error: "keepLocal must be between 1 and 100" }
  const keepRemote = Math.floor(Number(body.keepRemote ?? 20))
  if (!Number.isFinite(keepRemote) || keepRemote < 1 || keepRemote > 1000)
    return { error: "keepRemote must be between 1 and 1000" }

  let encryptionPassphrase: string | null =
    existing?.encryptionPassphrase ?? null
  if ("encryptionPassphrase" in body) {
    if (body.encryptionPassphrase == null || body.encryptionPassphrase === "") {
      encryptionPassphrase = null
    } else if (typeof body.encryptionPassphrase !== "string") {
      return { error: "encryptionPassphrase must be a string or null" }
    } else if (body.encryptionPassphrase === SECRET_MASK) {
      encryptionPassphrase = existing?.encryptionPassphrase ?? null
    } else {
      const trimmed = body.encryptionPassphrase.trim()
      if (trimmed.length < 8) {
        return {
          error: "encryption passphrase must be at least 8 characters",
        }
      }
      encryptionPassphrase = trimmed
    }
  }

  let bucket: BackupBucket | null = null
  if (body.bucket != null) {
    if (typeof body.bucket !== "object" || Array.isArray(body.bucket))
      return { error: "bucket must be an object" }
    const rawBucket = body.bucket as Record<string, unknown>
    const endpoint = String(rawBucket.endpoint ?? "").trim()
    const region = String(rawBucket.region ?? "").trim()
    const provider = String(rawBucket.provider ?? "").trim() || "Other"
    const accessKeyId = String(rawBucket.accessKeyId ?? "").trim()
    let secretAccessKey = String(rawBucket.secretAccessKey ?? "").trim()
    if (secretAccessKey === SECRET_MASK) {
      secretAccessKey = existing?.bucket?.secretAccessKey ?? ""
    }
    const name = String(rawBucket.bucket ?? "").trim()
    const prefix = String(rawBucket.prefix ?? "")
      .trim()
      .replace(/^\/+|\/+$/g, "")
    if (
      [
        endpoint,
        region,
        provider,
        accessKeyId,
        secretAccessKey,
        name,
        prefix,
      ].some((v) => CONTROL_OR_NEWLINE.test(v))
    ) {
      return {
        error: "bucket fields must not contain newlines or control characters",
      }
    }
    if (!accessKeyId || !secretAccessKey || !name)
      return { error: "bucket needs accessKeyId, secretAccessKey, and bucket" }
    if (!BUCKET_NAME_PATTERN.test(name) || name.includes("..")) {
      return { error: "invalid bucket name" }
    }
    if (
      prefix &&
      (prefix.startsWith("-") ||
        prefix.includes("\\") ||
        prefix.split("/").includes(".."))
    ) {
      return { error: "invalid bucket prefix" }
    }
    const endpointError = validateBucketEndpoint(endpoint)
    if (endpointError) return { error: endpointError }
    bucket = {
      endpoint,
      region,
      provider,
      accessKeyId,
      secretAccessKey,
      bucket: name,
      prefix,
    }
  }
  return {
    value: {
      enabled,
      schedule,
      keepLocal,
      keepRemote,
      bucket,
      encryptionPassphrase,
    },
  }
}

export function publicBackupConfig(config: BackupConfig) {
  return {
    ...config,
    encryptionPassphrase: config.encryptionPassphrase ? SECRET_MASK : "",
    encryptionEnabled: Boolean(config.encryptionPassphrase),
    bucket: config.bucket
      ? {
          ...config.bucket,
          secretAccessKey: config.bucket.secretAccessKey ? SECRET_MASK : "",
        }
      : null,
  }
}

export function loadBackupConfig(db: Db): BackupConfig {
  const raw = db.getSetting(BACKUP_CONFIG_KEY)
  if (!raw) return defaultBackupConfig()
  try {
    const parsed = parseBackupConfig(JSON.parse(raw))
    return parsed.value ?? defaultBackupConfig()
  } catch {
    return defaultBackupConfig()
  }
}

export function saveBackupConfig(db: Db, config: BackupConfig) {
  const prev = loadBackupConfig(db)
  db.setSetting(BACKUP_CONFIG_KEY, JSON.stringify(config))
  // Recompute schedule due timestamp whenever enabled/schedule changes.
  if (prev.enabled !== config.enabled || prev.schedule !== config.schedule) {
    if (!config.enabled || !config.schedule) {
      db.setSetting(BACKUP_NEXT_RUN_KEY, "")
    } else {
      const next = nextBackupRunMs(config.schedule) ?? 0
      db.setSetting(BACKUP_NEXT_RUN_KEY, next ? String(next) : "")
    }
  }
}

export function backupStatus(db: Db): BackupStatus {
  const raw = db.getSetting(BACKUP_STATUS_KEY)
  if (!raw) {
    return {
      running: inFlight !== null,
      lastRunAt: null,
      lastError: null,
      lastRemoteError: null,
    }
  }
  try {
    const parsed = JSON.parse(raw) as {
      lastRunAt?: number | null
      lastError?: string | null
      lastRemoteError?: string | null
    }
    return {
      running: inFlight !== null,
      lastRunAt: parsed.lastRunAt ?? null,
      lastError: parsed.lastError ?? null,
      lastRemoteError: parsed.lastRemoteError ?? null,
    }
  } catch {
    return {
      running: inFlight !== null,
      lastRunAt: null,
      lastError: null,
      lastRemoteError: null,
    }
  }
}

function recordStatus(
  db: Db,
  error: string | null,
  remoteError: string | null = null,
) {
  db.setSetting(
    BACKUP_STATUS_KEY,
    JSON.stringify({
      lastRunAt: Date.now(),
      lastError: error,
      lastRemoteError: remoteError,
    }),
  )
}

/** Next fire time (ms) for a 5-field UTC cron expression, minute resolution. */
export function nextBackupRunMs(
  expr: string,
  fromMs = Date.now(),
): number | null {
  return nextCronTime(expr, fromMs)
}

const DEFAULT_STREAM_TIMEOUT_MS = 30 * 60 * 1000
const RCLONE_OP_TIMEOUT_MS = 2 * 60 * 1000

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let stopped = false
  async function worker() {
    while (!stopped && next < items.length) {
      const idx = next
      next += 1
      results[idx] = await fn(items[idx])
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker)
  try {
    await Promise.all(workers)
  } catch (error) {
    // Let active downloads finish before the caller removes their env file.
    stopped = true
    await Promise.allSettled(workers)
    throw error
  }
  return results
}

// GNU tar exits 1 when a file changes during a live backup. Recognize that
// warning even across pipe reads without keeping or publishing filenames.
async function liveFileChanged(stderr: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let tail = ""
  let changed = false
  for await (const chunk of stderr) {
    if (changed) continue
    const text = tail + decoder.decode(chunk)
    changed = /file changed as we read it|file removed before we read it/i.test(
      text,
    )
    tail = text.slice(-32)
  }
  return changed
}

// Reap the local tool before releasing staging directories and restore pins,
// even if the output consumer (e.g. a disk write or listing check) fails.
async function waitForArchive<T>(
  proc: Bun.Subprocess,
  operation: string,
  output: Promise<T>,
  options?: { changed?: Promise<boolean>; timeoutMs?: number },
) {
  let timedOut = false
  let force: ReturnType<typeof setTimeout> | undefined
  function stop() {
    if (force || proc.killed) return
    // Allow Docker to forward the signal to the attached container first.
    proc.kill("SIGTERM")
    force = setTimeout(() => proc.kill("SIGKILL"), 1_000)
    force.unref()
  }
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, options?.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS)
  timer.unref()
  try {
    const [result, warning, code] = await Promise.all([
      output,
      options?.changed,
      proc.exited,
    ])
    if (timedOut) throw new Error(`${operation} timed out`)
    if (code === 1 && warning) {
      return { result, warning: "live file changed during archive" }
    }
    if (code !== 0) throw new Error(`${operation} failed (${code})`)
    return { result }
  } catch (error) {
    stop()
    await Promise.allSettled([output, options?.changed, proc.exited])
    throw error
  } finally {
    clearTimeout(timer)
    clearTimeout(force)
  }
}

/** Stream an archive or remote file to disk with a checksum and optional encryption. */
async function streamToFile(
  args: string[],
  filePath: string,
  options?: { passphrase?: string | null; allowTarFileChanged?: boolean },
): Promise<{ bytes: number; sha256: string; warning?: string }> {
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: options?.allowTarFileChanged ? "pipe" : "ignore",
  })
  // Creation and remote pull discard their entire staging tree on failure.
  const { result, warning } = await waitForArchive(
    proc,
    options?.allowTarFileChanged
      ? "archive creation"
      : "remote backup download",
    streamToFileWithHash(proc.stdout, filePath, options?.passphrase),
    { changed: proc.stderr && liveFileChanged(proc.stderr) },
  )
  return warning ? { ...result, warning } : result
}

/** Stream a local file (decrypting on the fly if encrypted) into a process's stdin. */
async function streamFromFile(
  args: string[],
  filePath: string,
  options: {
    passphrase?: string | null
    raw?: boolean
    listing?: "host" | "volume"
  },
) {
  let decryptError: Error | null = null
  let reachedFinal = false
  const encrypted = !options.raw && isEncryptedFile(filePath)
  const stdin = encrypted
    ? createDecryptStream(
        filePath,
        options.passphrase ?? "",
        (err) => {
          decryptError = err
        },
        () => {
          reachedFinal = true
        },
      )
    : Bun.file(filePath).stream()
  try {
    const proc = Bun.spawn(args, {
      stdin,
      stdout: options.listing ? "pipe" : "ignore",
      stderr: "ignore",
    })
    await waitForArchive(
      proc,
      options.listing
        ? "archive preflight"
        : options.raw
          ? "remote backup upload"
          : "archive extraction",
      proc.stdout
        ? readListing(proc.stdout, (block) =>
            assertSafeTarListing(block, options.listing === "host"),
          )
        : Promise.resolve(),
    )
  } catch (error) {
    throw decryptError ?? error
  } finally {
    if (!stdin.locked) await stdin.cancel().catch(() => {})
  }
  if (decryptError) throw decryptError
  // If the consumer exited 0 before EOF, verify the remaining chunks/tags and EOF.
  if (encrypted && !reachedFinal) {
    await verifyEncryptedFileComplete(filePath, options.passphrase ?? "")
  }
}

/** Shared rclone hardening: no config file, bounded timeouts and retries. */
const RCLONE_GLOBAL = [
  "--config",
  "/dev/null",
  "--contimeout",
  "15s",
  "--timeout",
  "2m",
  "--retries",
  "2",
  "--low-level-retries",
  "3",
]

// These only parse after the subcommand in rclone.
const RCLONE_AFTER = ["--s3-no-check-bucket"]

// A status-only operation must not buffer a bucket listing or forward
// provider diagnostics into the public API or persisted backup state.
async function backupDockerAction(
  args: string[],
  operation: string,
  timeoutMs?: number,
) {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "ignore",
    stderr: "ignore",
  })
  await waitForArchive(proc, operation, Promise.resolve(), { timeoutMs })
}

async function ensureRcloneImage() {
  const inspect = await sh(
    ["docker", "image", "inspect", RCLONE_IMAGE],
    undefined,
    30_000,
  )
  if (inspect.code !== 0)
    await backupDockerAction(
      ["pull", RCLONE_IMAGE],
      "backup image pull",
      5 * 60_000,
    )
}

function rcloneEnvDir() {
  return join(backupRoot(), ".rclone-env")
}

/**
 * Pass S3 credentials via a 0600 temporary --env-file inside a 0700 directory
 * under dataDir (never world-shared /tmp and never `docker run -e` argv).
 */
async function withRcloneEnvFile<T>(
  bucket: BackupBucket,
  fn: (envArgs: string[]) => Promise<T>,
): Promise<T> {
  const dir = rcloneEnvDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const envPath = join(
    dir,
    `ob-rclone-${process.pid}-${randomBytes(8).toString("hex")}.env`,
  )
  const lines = [
    "RCLONE_CONFIG_OB_TYPE=s3",
    `RCLONE_CONFIG_OB_PROVIDER=${bucket.provider || "Other"}`,
    `RCLONE_CONFIG_OB_ACCESS_KEY_ID=${bucket.accessKeyId}`,
    `RCLONE_CONFIG_OB_SECRET_ACCESS_KEY=${bucket.secretAccessKey}`,
  ]
  if (bucket.endpoint) {
    lines.push(`RCLONE_CONFIG_OB_ENDPOINT=${bucket.endpoint}`)
  }
  if (bucket.region) {
    lines.push(`RCLONE_CONFIG_OB_REGION=${bucket.region}`)
  }
  try {
    writeFileSync(envPath, `${lines.join("\n")}\n`, { mode: 0o600 })
    return await fn(["--env-file", envPath])
  } finally {
    rmSync(envPath, { force: true })
  }
}

function remotePath(bucket: BackupBucket, rest: string) {
  return `ob:${bucket.bucket}${bucket.prefix ? `/${bucket.prefix}` : ""}/${rest}`
}

export async function testBucket(bucket: BackupBucket): Promise<string | null> {
  try {
    await ensureRcloneImage()
    await withRcloneEnvFile(bucket, async (envArgs) => {
      await backupDockerAction(
        [
          "run",
          "--rm",
          ...envArgs,
          RCLONE_IMAGE,
          ...RCLONE_GLOBAL,
          "lsf",
          "--max-depth",
          "1",
          remotePath(bucket, ""),
          ...RCLONE_AFTER,
        ],
        "bucket test",
        RCLONE_OP_TIMEOUT_MS,
      )
    })
    return null
  } catch (error) {
    return error instanceof Error ? error.message : "bucket test failed"
  }
}

function collectManifestFiles(
  manifest: BackupManifest,
  dir: string,
): { name: string; path: string; bytes: number; sha256?: string }[] {
  const files: {
    name: string
    path: string
    bytes: number
    sha256?: string
  }[] = []
  for (const snap of manifest.sharedPluginDbs ?? []) {
    files.push({
      name: snap.file,
      path: join(dir, snap.file),
      bytes: snap.bytes,
      sha256: snap.sha256,
    })
  }
  if (manifest.controlDb) {
    files.push({
      name: "control.sqlite.gz",
      path: join(dir, "control.sqlite.gz"),
      bytes: manifest.controlDb.bytes,
      sha256: manifest.controlDb.sha256,
    })
  }
  if (manifest.sharedViking) {
    files.push({
      name: manifest.sharedViking.file,
      path: join(dir, manifest.sharedViking.file),
      bytes: manifest.sharedViking.bytes,
      sha256: manifest.sharedViking.sha256,
    })
  }
  for (const proj of manifest.sharedProjects ?? []) {
    files.push({
      name: proj.file,
      path: join(dir, proj.file),
      bytes: proj.bytes,
      sha256: proj.sha256,
    })
  }
  if (manifest.mediaVault) {
    files.push({
      name: manifest.mediaVault.file,
      path: join(dir, manifest.mediaVault.file),
      bytes: manifest.mediaVault.bytes,
      sha256: manifest.mediaVault.sha256,
    })
  }
  if (manifest.workspaceMedia) {
    files.push({
      name: manifest.workspaceMedia.file,
      path: join(dir, manifest.workspaceMedia.file),
      bytes: manifest.workspaceMedia.bytes,
      sha256: manifest.workspaceMedia.sha256,
    })
  }
  for (const user of manifest.users) {
    for (const snap of user.pluginDbs ?? []) {
      files.push({
        name: `users/${user.key}/${snap.file}`,
        path: join(dir, "users", user.key, snap.file),
        bytes: snap.bytes,
        sha256: snap.sha256,
      })
    }
    for (const vol of user.volumes) {
      files.push({
        name: `users/${user.key}/${vol.file}`,
        path: join(dir, "users", user.key, vol.file),
        bytes: vol.bytes,
        sha256: vol.sha256,
      })
    }
  }
  return files
}

async function uploadToBucket(
  bucket: BackupBucket,
  manifest: BackupManifest,
  dir: string,
) {
  const { id } = manifest
  // Never publish a remote copy that our own pull would refuse.
  if (statSync(join(dir, "manifest.json")).size > MAX_REMOTE_MANIFEST_BYTES)
    throw new Error(remoteManifestLimit(id))
  await ensureRcloneImage()
  const manifestFiles = collectManifestFiles(manifest, dir)
  const files = [
    ...manifestFiles.map(({ name, path }) => ({ name, path })),
    { name: "manifest.json", path: join(dir, "manifest.json") },
  ]
  await withRcloneEnvFile(bucket, async (envArgs) => {
    for (const file of files) {
      await streamFromFile(
        [
          "docker",
          "run",
          "--rm",
          "-i",
          ...envArgs,
          RCLONE_IMAGE,
          ...RCLONE_GLOBAL,
          "rcat",
          remotePath(bucket, `${id}/${file.name}`),
          ...RCLONE_AFTER,
        ],
        file.path,
        { raw: true },
      )
    }
  })
}

function summaryFromManifest(manifest: BackupManifest): BackupSummary {
  return {
    id: manifest.id,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt,
    trigger: manifest.trigger,
    label: manifest.label,
    totalBytes: manifest.totalBytes,
    ...(manifest.encrypted ? { encrypted: true } : {}),
    hasControlDb: manifest.controlDb != null,
    ...(manifest.sharedViking ? { hasSharedViking: true } : {}),
    ...(manifest.sharedProjects?.length ? { hasSharedProjects: true } : {}),
    ...(manifest.mediaVault ? { hasMediaVault: true } : {}),
    ...(manifest.workspaceMedia ? { hasWorkspaceMedia: true } : {}),
    ...(manifest.warnings?.length ? { warnings: manifest.warnings } : {}),
    users: manifest.users.map((user) => ({
      userId: user.userId,
      email: user.email,
      files: user.volumes.length + (user.pluginDbs?.length ?? 0),
      pluginDbs: user.pluginDbs?.length ?? 0,
    })),
  }
}

// Four concurrent readers can each hold a manifest, its decoded text and
// parsed JSON. Bound only the metadata. Volume and media files stay streamed.
const MAX_REMOTE_MANIFEST_BYTES = 16 * 1024 * 1024
const remoteManifestLimit = (id: string) =>
  `Remote backup manifest ${id} exceeds 16 MiB`

async function remoteBackupIds(bucket: BackupBucket, envArgs: string[]) {
  const ids = new Set<string>()
  const proc = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      ...envArgs,
      RCLONE_IMAGE,
      ...RCLONE_GLOBAL,
      "lsf",
      "--dirs-only",
      "--max-depth",
      "1",
      remotePath(bucket, ""),
      ...RCLONE_AFTER,
    ],
    { stdout: "pipe", stderr: "ignore" },
  )
  await waitForArchive(
    proc,
    "remote bucket listing",
    readListing(proc.stdout, (block) => {
      for (const line of block.split(/\r?\n/)) {
        const id = line.replace(/\/$/, "").trim()
        if (backupIdOk(id)) ids.add(id)
      }
    }),
    { timeoutMs: RCLONE_OP_TIMEOUT_MS },
  )
  return [...ids].sort().reverse()
}

async function remoteManifest(
  bucket: BackupBucket,
  envArgs: string[],
  id: string,
  saveTo?: string,
) {
  const proc = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      ...envArgs,
      RCLONE_IMAGE,
      ...RCLONE_GLOBAL,
      "cat",
      remotePath(bucket, `${id}/manifest.json`),
      ...RCLONE_AFTER,
    ],
    { stdout: "pipe", stderr: "ignore" },
  )
  const { result: bytes } = await waitForArchive(
    proc,
    `remote backup manifest ${id} download`,
    readBoundedBytes(
      new Response(proc.stdout),
      MAX_REMOTE_MANIFEST_BYTES,
      "backup_manifest_too_large",
      remoteManifestLimit(id),
    ),
    { timeoutMs: RCLONE_OP_TIMEOUT_MS },
  )
  let manifest: BackupManifest
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error(`Invalid remote backup manifest ${id}`)
  }
  if (
    manifest?.id !== id ||
    !Array.isArray(manifest.users) ||
    manifest.users.some((user) => !user?.userId || !Array.isArray(user.volumes))
  ) {
    throw new Error(`Invalid remote backup manifest ${id}`)
  }
  if (saveTo) writeFileSync(saveTo, bytes, { mode: 0o600 })
  return manifest
}

/** List backups stored in the configured S3 bucket (only valid open-bot backup IDs). */
export async function listRemoteBackups(
  bucket: BackupBucket,
  onUnavailable?: (count: number) => void,
): Promise<RemoteBackupSummary[]> {
  await ensureRcloneImage()
  return withRcloneEnvFile(bucket, async (envArgs) => {
    const ids = await remoteBackupIds(bucket, envArgs)
    const localIds = new Set(listBackups().map((item) => item.id))
    // Upload commits the manifest last. An unfinished copy must not hide
    // other recovery points or make an incomplete inventory look complete.
    const fetched = await mapLimit(ids, 4, async (id) => {
      try {
        return {
          ...summaryFromManifest(await remoteManifest(bucket, envArgs, id)),
          presentLocally: localIds.has(id),
        }
      } catch {
        return null
      }
    })
    const backups = fetched.filter((item) => item !== null)
    onUnavailable?.(ids.length - backups.length)
    return backups
  })
}

/** Download a remote backup from S3 into local storage and verify every file's size and SHA-256. */
export async function pullRemoteBackup(
  bucket: BackupBucket,
  id: string,
): Promise<BackupManifest> {
  if (!backupIdOk(id)) throw new Error("invalid backup id")
  const finalDir = join(backupRoot(), id)
  if (existsSync(finalDir)) {
    const existing = readManifest(id)
    if (existing) return existing
    throw new Error("local backup directory already exists")
  }
  await ensureRcloneImage()
  mkdirSync(backupRoot(), { recursive: true })
  const staging = mkdtempSync(join(backupRoot(), `.staging-pull-${id}-`))
  try {
    const manifest = await withRcloneEnvFile(bucket, async (envArgs) => {
      const parsed = await remoteManifest(
        bucket,
        envArgs,
        id,
        join(staging, "manifest.json"),
      )
      const files = collectManifestFiles(parsed, staging)
      for (const file of files) {
        // Ensure no path escapes staging directory.
        if (
          file.name.includes("..") ||
          file.name.startsWith("/") ||
          file.name.includes("\\")
        ) {
          throw new Error("Invalid file path in remote manifest")
        }
        const parent = file.path.slice(0, file.path.lastIndexOf("/"))
        mkdirSync(parent, { recursive: true })
        const dl = await streamToFile(
          [
            "docker",
            "run",
            "--rm",
            ...envArgs,
            RCLONE_IMAGE,
            ...RCLONE_GLOBAL,
            "cat",
            remotePath(bucket, `${id}/${file.name}`),
            ...RCLONE_AFTER,
          ],
          file.path,
        )
        if (file.bytes > 0 && dl.bytes !== file.bytes) {
          throw new Error("Remote file size mismatch")
        }
        if (file.sha256 && dl.sha256 !== file.sha256) {
          throw new Error("Remote file checksum mismatch")
        }
      }
      return parsed
    })
    renameSync(staging, finalDir)
    return manifest
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

export async function uploadLocalBackup(
  db: Db,
  id: string,
): Promise<BackupManifest> {
  if (!backupIdOk(id)) throw new Error("invalid backup id")
  const manifest = readManifest(id)
  if (!manifest) throw new Error("backup not found")
  const { bucket } = loadBackupConfig(db)
  if (!bucket) throw new Error("no remote bucket configured")
  await withRestoreSource(id, async () => {
    await uploadToBucket(bucket, manifest, join(backupRoot(), id))
  })
  recordStatus(db, null, null)
  return manifest
}

function retentionScopeOfManifest(manifest: BackupManifest | null): string {
  if (!manifest) return "legacy"
  if (manifest.controlDb != null) return "full"
  if (manifest.users.length === 1) return `user:${manifest.users[0].userId}`
  return "multi"
}

async function purgeRemoteBackup(
  bucket: BackupBucket,
  envArgs: string[],
  id: string,
) {
  await backupDockerAction(
    [
      "run",
      "--rm",
      ...envArgs,
      RCLONE_IMAGE,
      ...RCLONE_GLOBAL,
      "purge",
      remotePath(bucket, id),
      ...RCLONE_AFTER,
    ],
    "remote backup removal",
    RCLONE_OP_TIMEOUT_MS,
  )
}

export async function pruneRemoteBackups(
  bucket: BackupBucket,
  keep: number,
): Promise<string[]> {
  await ensureRcloneImage()
  return withRcloneEnvFile(bucket, async (envArgs) => {
    const ids = await remoteBackupIds(bucket, envArgs)
    // Finish every scope check before any purge. A failed or oversized
    // manifest must never turn a known backup into a legacy candidate.
    const scopes = await mapLimit(ids, 4, async (id) => ({
      id,
      scope: retentionScopeOfManifest(
        await remoteManifest(bucket, envArgs, id),
      ),
    }))

    const groups = new Map<string, string[]>()
    for (const { id, scope } of scopes) {
      const list = groups.get(scope) ?? []
      list.push(id)
      groups.set(scope, list)
    }

    const removed: string[] = []
    for (const groupIds of groups.values()) {
      for (const id of groupIds.slice(keep)) {
        try {
          await purgeRemoteBackup(bucket, envArgs, id)
          removed.push(id)
        } catch {
          // keep pruning the rest
        }
      }
    }
    return removed
  })
}

export function backupIdOk(id: string) {
  return /^\d{8}T\d{6}Z-[a-z0-9]{4}$/.test(id)
}

export function backupId(at = Date.now()) {
  const stamp = new Date(at)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
  const bytes = randomBytes(4)
  let rand = ""
  for (let i = 0; i < 4; i += 1) {
    rand += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length]
  }
  return `${stamp}-${rand}`
}

export function pruneStaleStaging() {
  const root = backupRoot()
  if (!existsSync(root)) return
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith(".staging-")) continue
    const full = join(root, entry)
    try {
      if (Date.now() - statSync(full).mtimeMs > STAGING_MAX_AGE_MS)
        rmSync(full, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
  const envDir = rcloneEnvDir()
  if (existsSync(envDir)) {
    for (const file of readdirSync(envDir)) {
      const full = join(envDir, file)
      try {
        if (Date.now() - statSync(full).mtimeMs > 60 * 60 * 1000) {
          rmSync(full, { force: true })
        }
      } catch {
        // ignore
      }
    }
  }
}

// Several desktop restores may be reading the same backup concurrently.
const restoreReaders = new Map<string, number>()

export async function withRestoreSource<T>(id: string, read: () => Promise<T>) {
  restoreReaders.set(id, (restoreReaders.get(id) ?? 0) + 1)
  try {
    return await read()
  } finally {
    const remaining = (restoreReaders.get(id) ?? 1) - 1
    if (remaining) restoreReaders.set(id, remaining)
    else restoreReaders.delete(id)
  }
}

function readScopeForPrune(root: string, id: string): string {
  try {
    const path = join(root, id, "manifest.json")
    if (!existsSync(path)) return "legacy"
    return retentionScopeOfManifest(
      JSON.parse(readFileSync(path, "utf8")) as BackupManifest,
    )
  } catch {
    return "legacy"
  }
}

/**
 * Scope-aware local retention pruning:
 * - Only ever considers entries matching `backupIdOk` (ignores staging/unrelated files).
 * - Never removes a backup pinned by an active restore (`restoreReaders`).
 * - Prunes full-instance backups and per-user backups in separate pools so one
 *   user running repeated desktop backups can never evict full-instance backups
 *   or another user's backups.
 */
export function pruneLocalBackups(
  keep: number,
  root = backupRoot(),
  newest?: string,
): string[] {
  if (!existsSync(root)) return []
  const ids = readdirSync(root)
    .filter(
      (entry) =>
        !entry.startsWith(".") &&
        backupIdOk(entry) &&
        !restoreReaders.has(entry),
    )
    .sort()
    .reverse()
  // The random suffix does not order backups made in the same second.
  if (newest && ids.includes(newest)) {
    ids.splice(ids.indexOf(newest), 1)
    ids.unshift(newest)
  }

  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const scope = readScopeForPrune(root, id)
    const list = groups.get(scope) ?? []
    list.push(id)
    groups.set(scope, list)
  }

  const removed: string[] = []
  for (const groupIds of groups.values()) {
    for (const id of groupIds.slice(keep)) {
      try {
        rmSync(join(root, id), { recursive: true, force: true })
        removed.push(id)
      } catch {
        // keep pruning the rest
      }
    }
  }
  return removed
}

export function listBackups(): BackupSummary[] {
  const root = backupRoot()
  if (!existsSync(root)) return []
  const out: BackupSummary[] = []
  for (const id of readdirSync(root)
    .filter((e) => !e.startsWith(".") && backupIdOk(e))
    .sort()
    .reverse()) {
    try {
      const dir = join(root, id)
      const mPath = join(dir, "manifest.json")
      if (!lstatSync(dir).isDirectory() || !lstatSync(mPath).isFile()) continue
      const manifest = JSON.parse(readFileSync(mPath, "utf8")) as BackupManifest
      if (manifest.id !== id || !Array.isArray(manifest.users)) continue
      out.push(summaryFromManifest(manifest))
    } catch {
      // unreadable manifest; skip
    }
  }
  return out
}

export function readManifest(id: string): BackupManifest | null {
  try {
    if (!backupIdOk(id)) return null
    const dir = join(backupRoot(), id)
    const path = join(dir, "manifest.json")
    if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) return null
    const manifest = JSON.parse(readFileSync(path, "utf8")) as BackupManifest
    if (manifest.id !== id || !Array.isArray(manifest.users)) return null
    const keys = new Set<string>()
    for (const user of manifest.users) {
      if (
        !user.key ||
        user.key !== names(user.userId).key ||
        keys.has(user.key) ||
        !Array.isArray(user.volumes)
      )
        return null
      keys.add(user.key)
    }
    return manifest
  } catch {
    return null
  }
}

async function archiveVolume(
  volume: string,
  filePath: string,
  passphrase?: string | null,
): Promise<{ bytes: number; sha256: string; warning?: string }> {
  const inspect = await sh(["docker", "volume", "inspect", volume])
  if (inspect.code !== 0) {
    if (/no such volume/i.test(inspect.stderr)) {
      return { bytes: 0, sha256: "" }
    }
    throw new Error(`backup volume inspection unavailable (${inspect.code})`)
  }
  return streamToFile(
    [
      "docker",
      "run",
      "--rm",
      "-v",
      `${volume}:/src:ro`,
      "--entrypoint",
      "tar",
      opencodeImage,
      "-czf",
      "-",
      "-C",
      "/src",
      ".",
    ],
    filePath,
    { passphrase, allowTarFileChanged: true },
  )
}

async function archiveLocalDir(
  sourceDir: string,
  filePath: string,
  passphrase?: string | null,
): Promise<{ bytes: number; sha256: string; warning?: string }> {
  if (!existsSync(sourceDir)) return { bytes: 0, sha256: "" }
  const stat = lstatSync(sourceDir)
  if (!stat.isDirectory()) return { bytes: 0, sha256: "" }
  if (readdirSync(sourceDir).length === 0) return { bytes: 0, sha256: "" }
  return streamToFile(["tar", "-czf", "-", "-C", sourceDir, "."], filePath, {
    passphrase,
    allowTarFileChanged: true,
  })
}

// Keep just the unfinished record between reads. Allow room for escaped
// archive paths, link targets and tar metadata.
const MAX_LISTING_LINE = 64 * 1024

async function readListing(
  stdout: ReadableStream<Uint8Array>,
  consume: (completeLines: string) => void,
) {
  const decoder = new TextDecoder()
  let tail = ""
  for await (const chunk of stdout) {
    const text = tail + decoder.decode(chunk, { stream: true })
    const end = text.lastIndexOf("\n")
    if (end >= 0) consume(text.slice(0, end))
    tail = text.slice(end + 1)
    if (tail.length > MAX_LISTING_LINE)
      throw new Error("Listing entry too long")
  }
  consume(tail + decoder.decode())
}

function assertSafeMemberPath(memberPath: string) {
  if (memberPath.startsWith("/")) {
    throw new Error("Refusing archive with absolute path")
  }
  if (memberPath.split("/").includes("..")) {
    throw new Error("Refusing archive with path traversal entry")
  }
}

/**
 * Inspect `tar -tvzf` verbose output (also tolerates plain paths from test doubles).
 * - `strictHost: true` (archives extracted onto the control-plane host, such as
 *   `media-vault` and `workspace-media`): ONLY regular files (`-`) and directories
 *   (`d`) are permitted — symlinks (`l`), hardlinks (`h`), devices (`c`/`b`), and
 *   FIFOs (`p`) are strictly refused to prevent host LFI / arbitrary file read.
 * - `strictHost: false` (Docker volume archives): refuses device nodes (`c`/`b`),
 *   FIFOs (`p`), absolute/traversal member paths, and absolute/traversal hardlink
 *   targets.
 */
export function assertSafeTarListing(listing: string, strictHost = false) {
  const verboseRe =
    /^([a-zA-Z-])[-rwxstST]{9}[.+@]?\s+.+?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/
  for (const rawLine of listing.split(/\r?\n/)) {
    if (rawLine.length > MAX_LISTING_LINE)
      throw new Error("Listing entry too long")
    const line = rawLine.trim()
    if (!line) continue
    const m = verboseRe.exec(line)
    if (m) {
      const kind = m[1]
      const rest = m[2]
      if (strictHost) {
        if (kind !== "-" && kind !== "d") {
          throw new Error(
            `Refusing host archive entry of disallowed type '${kind}'`,
          )
        }
        assertSafeMemberPath(rest)
      } else {
        if (kind === "c" || kind === "b" || kind === "p") {
          throw new Error(
            `Refusing archive special device/FIFO entry '${kind}'`,
          )
        }
        if (kind === "h") {
          const idx = rest.lastIndexOf(" link to ")
          const name = idx >= 0 ? rest.slice(0, idx) : rest
          const target = idx >= 0 ? rest.slice(idx + " link to ".length) : ""
          assertSafeMemberPath(name)
          if (target) assertSafeMemberPath(target)
        } else if (kind === "l") {
          const idx = rest.indexOf(" -> ")
          const name = idx >= 0 ? rest.slice(0, idx) : rest
          assertSafeMemberPath(name)
        } else {
          assertSafeMemberPath(rest)
        }
      }
    } else if (strictHost || /^[a-zA-Z-][-rwxstST]{9}/.test(line)) {
      throw new Error("Refusing unparseable archive listing entry")
    } else {
      assertSafeMemberPath(line)
    }
  }
}

export function assertSafeExtractedDir(dir: string) {
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()!
    for (const name of readdirSync(cur)) {
      const full = join(cur, name)
      const st = lstatSync(full)
      if (st.isDirectory()) {
        stack.push(full)
      } else if (!st.isFile() || st.nlink > 1) {
        throw new Error(
          "Refusing non-regular or hardlinked file extracted to host directory",
        )
      }
    }
  }
}

async function verifyTarArchive(
  filePath: string,
  options?: {
    expectedBytes?: number
    expectedSha256?: string
    passphrase?: string | null
    useLocalTar?: boolean
  },
) {
  if (options?.expectedBytes !== undefined) {
    checkFile(filePath, options.expectedBytes)
  } else {
    const stat = lstatSync(filePath)
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Invalid backup file: ${filePath}`)
    }
  }
  if (options?.expectedSha256) {
    const actual = await sha256File(filePath)
    if (actual !== options.expectedSha256) {
      throw new Error(`Backup archive checksum mismatch: ${filePath}`)
    }
  }
  // Preflight verbose tar listing & decryption verification BEFORE wiping destination.
  await streamFromFile(
    options?.useLocalTar
      ? ["tar", "-tvzf", "-"]
      : [
          "docker",
          "run",
          "--rm",
          "-i",
          "--entrypoint",
          "tar",
          opencodeImage,
          "-tvzf",
          "-",
        ],
    filePath,
    {
      passphrase: options?.passphrase,
      listing: options?.useLocalTar ? "host" : "volume",
    },
  )
}

function assertLocalTarget(dir = dataDir) {
  const path = join(dir, "open-bot.sqlite")
  if (lstatSync(path, { throwIfNoEntry: false })) assertLocalBackupFile(path)
}

export async function restoreVolumeFromFile(
  volume: string,
  filePath: string,
  options?: {
    expectedBytes?: number
    expectedSha256?: string
    passphrase?: string | null
    skipVerify?: boolean
  },
) {
  if (!options?.skipVerify) {
    await verifyTarArchive(filePath, options)
  }
  assertLocalTarget()
  await backupDockerAction(
    ["volume", "create", volume],
    "restore volume creation",
  )
  assertLocalTarget()
  await streamFromFile(
    [
      "docker",
      "run",
      "--rm",
      "-i",
      "-v",
      `${volume}:/dst`,
      "--entrypoint",
      "sh",
      opencodeImage,
      "-c",
      "find /dst -mindepth 1 -delete && tar -xzf - -C /dst --no-same-owner --no-same-permissions",
    ],
    filePath,
    { passphrase: options?.passphrase },
  )
  if (volume.startsWith("ob-home-")) {
    // A restored home can carry root-owned files; ask the next desktop boot
    // for a full recursive chown before the agent starts. Refuse symlinks.
    await backupDockerAction(
      [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        "-v",
        `${volume}:/dst`,
        opencodeImage,
        "-c",
        "[ ! -L /dst/.open-bot ] && mkdir -p /dst/.open-bot && [ ! -L /dst/.open-bot/need-full-chown ] && touch /dst/.open-bot/need-full-chown",
      ],
      "marking restored home for chown",
      60_000,
    )
  }
}

async function stageLocalTarArchive(
  sourceFile: string,
  stageDir: string,
  options?: {
    expectedBytes?: number
    expectedSha256?: string
    passphrase?: string | null
  },
) {
  await verifyTarArchive(sourceFile, { ...options, useLocalTar: true })
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })
  await streamFromFile(
    [
      "tar",
      "-xzf",
      "-",
      "-C",
      stageDir,
      "--no-same-owner",
      "--no-same-permissions",
    ],
    sourceFile,
    { passphrase: options?.passphrase },
  )
  // Defense in depth: confirm zero symlinks/special files exist on disk before swap.
  assertSafeExtractedDir(stageDir)
}

async function snapshotControlDb(
  filePath: string,
  passphrase?: string | null,
): Promise<{ bytes: number; sha256: string; schemaVersion: number | null }> {
  const tmp = `${filePath}.tmp`
  const { Database } = await import("bun:sqlite")
  const live = new Database(join(dataDir, "open-bot.sqlite"), {
    readonly: true,
  })
  let schemaVersion: number | null = null
  try {
    live.run("PRAGMA busy_timeout = 10000")
    try {
      const row = live
        .query("SELECT COUNT(*) AS n FROM __drizzle_migrations")
        .get() as { n?: number } | null
      if (typeof row?.n === "number") schemaVersion = row.n
    } catch {
      // schema table absent in minimal test databases
    }
    // VACUUM INTO reads the live database and writes a compact standalone copy.
    live.run("VACUUM INTO ?", [tmp])
  } finally {
    live.close()
  }
  assertLocalBackupFile(tmp)
  pauseWorkerSnapshot(tmp)
  const gz = Bun.gzipSync(readFileSync(tmp))
  rmSync(tmp, { force: true })
  const payload = passphrase ? encryptBuffer(gz, passphrase) : gz
  writeFileSync(filePath, payload, { mode: 0o600 })
  const sha256 = createHash("sha256").update(payload).digest("hex")
  return { bytes: payload.byteLength, sha256, schemaVersion }
}

export function hasSharedVikingInBackup(id: string): boolean {
  const manifest = readManifest(id)
  if (!manifest?.sharedViking) return false
  const filePath = join(backupRoot(), id, manifest.sharedViking.file)
  try {
    return lstatSync(filePath).isFile()
  } catch {
    return false
  }
}

export async function restoreSharedVikingVolume(
  id: string,
  passphrase?: string | null,
  beforeRestore?: () => Promise<void>,
): Promise<boolean> {
  assertLocalTarget()
  const manifest = readManifest(id)
  if (!manifest?.sharedViking) return false
  const entry = manifest.sharedViking
  if (entry.file !== "shared-viking.tar.gz") {
    throw new Error("Invalid shared Viking manifest entry")
  }
  const filePath = join(backupRoot(), id, entry.file)
  if (!existsSync(filePath)) return false
  // Preflight verify checksum + decryption + tar BEFORE stopping ob-vk-team.
  await verifyTarArchive(filePath, {
    expectedBytes: entry.bytes,
    expectedSha256: entry.sha256,
    passphrase,
  })
  assertLocalTarget()
  await beforeRestore?.()
  await restoreVolumeFromFile(teamVikingNames().volume, filePath, {
    expectedBytes: entry.bytes,
    expectedSha256: entry.sha256,
    passphrase,
    skipVerify: true,
  })
  return true
}

export async function restoreSharedProjectVolume(
  id: string,
  slug: string,
  passphrase?: string | null,
  beforeRestore?: () => Promise<void>,
): Promise<boolean> {
  if (!SLUG_PATTERN.test(slug)) throw new Error("Invalid shared project slug")
  assertLocalTarget()
  const manifest = readManifest(id)
  const entry = manifest?.sharedProjects?.find((p) => p.slug === slug)
  if (!entry) return false
  const expectedFile = `shared-projects/${slug}.tar.gz`
  if (entry.file !== expectedFile || entry.volume !== `ob-proj-${slug}`) {
    throw new Error("Invalid shared project manifest entry")
  }
  const filePath = join(backupRoot(), id, entry.file)
  if (!existsSync(filePath)) return false
  await verifyTarArchive(filePath, {
    expectedBytes: entry.bytes,
    expectedSha256: entry.sha256,
    passphrase,
  })
  assertLocalTarget()
  await beforeRestore?.()
  await restoreVolumeFromFile(entry.volume, filePath, {
    expectedBytes: entry.bytes,
    expectedSha256: entry.sha256,
    passphrase,
    skipVerify: true,
  })
  return true
}

export async function stageMediaRestoreArchives(
  id: string,
  passphrase?: string | null,
) {
  assertLocalTarget()
  const manifest = readManifest(id)
  if (!manifest) throw new Error(`backup ${id} not found`)
  const dir = join(backupRoot(), id)
  const mediaRestore = join(dataDir, "media-vault.restore")
  const workspaceRestore = join(dataDir, "workspace-media.restore")
  const stagedMedia: string[] = []
  const isV2 = (manifest.version ?? 1) >= 2
  try {
    if (manifest.mediaVault) {
      if (manifest.mediaVault.file !== "media-vault.tar.gz") {
        throw new Error("Invalid media vault manifest entry")
      }
      const mediaStage = `${mediaRestore}.${crypto.randomUUID()}`
      stagedMedia.push(mediaStage)
      await stageLocalTarArchive(
        join(dir, manifest.mediaVault.file),
        mediaStage,
        {
          expectedBytes: manifest.mediaVault.bytes,
          expectedSha256: manifest.mediaVault.sha256,
          passphrase,
        },
      )
      rmSync(mediaRestore, { recursive: true, force: true })
      renameSync(mediaStage, mediaRestore)
    } else if (isV2 && manifest.mediaVault === null) {
      // Explicit null in v2 full backups clears newer orphaned media blobs on swap.
      rmSync(mediaRestore, { recursive: true, force: true })
      mkdirSync(mediaRestore, { recursive: true })
    }

    if (manifest.workspaceMedia) {
      if (manifest.workspaceMedia.file !== "workspace-media.tar.gz") {
        throw new Error("Invalid workspace media manifest entry")
      }
      const wsStage = `${workspaceRestore}.${crypto.randomUUID()}`
      stagedMedia.push(wsStage)
      await stageLocalTarArchive(
        join(dir, manifest.workspaceMedia.file),
        wsStage,
        {
          expectedBytes: manifest.workspaceMedia.bytes,
          expectedSha256: manifest.workspaceMedia.sha256,
          passphrase,
        },
      )
      rmSync(workspaceRestore, { recursive: true, force: true })
      renameSync(wsStage, workspaceRestore)
    } else if (isV2 && manifest.workspaceMedia === null) {
      rmSync(workspaceRestore, { recursive: true, force: true })
      mkdirSync(workspaceRestore, { recursive: true })
    }
  } catch (error) {
    rmSync(mediaRestore, { recursive: true, force: true })
    rmSync(workspaceRestore, { recursive: true, force: true })
    throw error
  } finally {
    for (const dirPath of stagedMedia) {
      rmSync(dirPath, { recursive: true, force: true })
    }
  }
}

export function restoreControlDbSnapshot(
  id: string,
  passphrase?: string | null,
) {
  assertLocalTarget()
  const manifest = readManifest(id)
  if (!manifest?.controlDb) throw new Error(`backup ${id} has no control db`)
  const dir = join(backupRoot(), id)
  const source = join(dir, "control.sqlite.gz")
  checkFile(source, manifest.controlDb.bytes)
  const raw = readFileSync(source)
  if (manifest.controlDb.sha256) {
    const actual = createHash("sha256").update(raw).digest("hex")
    if (actual !== manifest.controlDb.sha256) {
      throw new Error("Control database snapshot checksum mismatch")
    }
  }
  const target = join(dataDir, "open-bot.sqlite.restore")
  if (existsSync(target)) throw new Error("Control restore already pending")
  const tmp = `${target}.${crypto.randomUUID()}`
  const shared = `${sharedPluginDbDir()}.restore`
  const stage = stagePlugins(
    dir,
    manifest.sharedPluginDbs,
    undefined,
    passphrase,
  )
  try {
    const gz = isEncryptedBuffer(raw)
      ? decryptBuffer(raw, passphrase ?? "")
      : raw
    writeFileSync(tmp, gunzipBounded(gz), { mode: 0o600 })
    checkSqlite(tmp)
    assertLocalBackupFile(tmp)
    checkControlLedgers(tmp)
    rmSync(shared, { recursive: true, force: true })
    if (stage) renameSync(stage, shared)
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
    if (stage) rmSync(stage, { recursive: true, force: true })
  }
  return target
}

function swapStagedDir(dir: string, name: string) {
  const staged = join(dir, `${name}.restore`)
  if (!existsSync(staged)) return
  const live = join(dir, name)
  const backup = join(dir, `${name}.pre-restore`)
  rmSync(backup, { recursive: true, force: true })
  if (existsSync(live)) renameSync(live, backup)
  try {
    renameSync(staged, live)
  } catch (error) {
    if (existsSync(backup) && !existsSync(live)) renameSync(backup, live)
    throw error
  }
}

/** Boot hook: swap a staged restore into place before the database opens. */
export function applyPendingRestore(dir = dataDir): boolean {
  const restore = join(dir, "open-bot.sqlite.restore")
  if (!existsSync(restore)) return false
  assertLocalTarget(dir)
  assertLocalBackupFile(restore)
  pauseWorkerSnapshot(restore)
  checkControlLedgers(
    restore,
    dir === dataDir ? undefined : join(dir, "plugin-db"),
  )
  const live = join(dir, "open-bot.sqlite")
  // Clear stale .pre-restore sidecars so old WAL/SHM never pair with a new DB copy.
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${live}.pre-restore${suffix}`, { force: true })
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    const from = `${live}${suffix}`
    if (existsSync(from)) renameSync(from, `${live}.pre-restore${suffix}`)
  }
  try {
    renameSync(restore, live)
  } catch (error) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const pre = `${live}.pre-restore${suffix}`
      if (existsSync(pre) && !existsSync(`${live}${suffix}`)) {
        renameSync(pre, `${live}${suffix}`)
      }
    }
    throw error
  }
  const shared =
    dir === dataDir ? sharedPluginDbDir() : join(dir, "plugin-db", "shared")
  if (existsSync(`${shared}.restore`)) {
    installPlugins(`${shared}.restore`, shared, { keepPreRestore: true })
  }
  swapStagedDir(dir, "media-vault")
  swapStagedDir(dir, "workspace-media")
  return true
}

let inFlight: Promise<BackupManifest> | null = null

export function backupInFlight() {
  return inFlight !== null
}

export function runState(id: string): BackupRunState | null {
  return runs.get(id) ?? null
}

const runs = new Map<string, BackupRunState>()

export type BackupOptions = {
  db: Db
  trigger: BackupManifest["trigger"]
  label?: string | null
  userIds: string[]
  includeControlDb: boolean
}

export function startBackup(options: BackupOptions): BackupRunState {
  const id = backupId()
  const state: BackupRunState = {
    id,
    state: "running",
    error: null,
    remoteError: null,
    manifest: null,
    userIds: options.userIds,
    includeControlDb: options.includeControlDb,
  }
  runs.set(id, state)
  void createBackup({ ...options, id })
    .then((manifest) => {
      state.state = "done"
      state.manifest = manifest
      const status = backupStatus(options.db)
      state.remoteError = status.lastRemoteError ?? null
    })
    .catch((error) => {
      state.state = "failed"
      state.error = error instanceof Error ? error.message : "backup failed"
    })
    .finally(() => {
      setTimeout(() => runs.delete(id), 30 * 60 * 1000).unref?.()
    })
  return state
}

export async function createBackup(
  options: BackupOptions & { id?: string },
): Promise<BackupManifest> {
  if (inFlight) throw new Error("a backup is already running")
  const run = (async () => {
    const id = options.id ?? backupId()
    const startedAt = Date.now()
    const config = loadBackupConfig(options.db)
    const passphrase = config.encryptionPassphrase ?? null
    pruneStaleStaging()
    const staging = join(backupRoot(), `.staging-${id}`)
    mkdirSync(backupRoot(), { recursive: true })
    mkdirSync(staging, { mode: 0o700 })
    const warnings: string[] = []
    const manifest: BackupManifest = {
      version: BACKUP_FORMAT_VERSION,
      id,
      startedAt,
      finishedAt: startedAt,
      trigger: options.trigger,
      label: sanitizeBackupLabel(options.label),
      ...(passphrase ? { encrypted: true } : {}),
      controlDb: null,
      users: [],
      totalBytes: 0,
    }
    try {
      // A local Docker lookup silently skips absent remote volumes.
      options.db.assertLocalBackup()
      if (options.includeControlDb) {
        const control = await snapshotControlDb(
          join(staging, "control.sqlite.gz"),
          passphrase,
        )
        manifest.controlDb = { bytes: control.bytes, sha256: control.sha256 }
        manifest.schemaVersion = control.schemaVersion
        manifest.totalBytes += control.bytes
        manifest.sharedPluginDbs = snapshotPlugins(
          staging,
          undefined,
          passphrase,
        )
        for (const snapshot of manifest.sharedPluginDbs)
          manifest.totalBytes += snapshot.bytes

        const tv = teamVikingNames()
        const shared = await archiveVolume(
          tv.volume,
          join(staging, "shared-viking.tar.gz"),
          passphrase,
        )
        if (shared.warning) warnings.push(`shared-viking: ${shared.warning}`)
        if (shared.bytes > 0) {
          manifest.sharedViking = {
            volume: tv.volume,
            file: "shared-viking.tar.gz",
            bytes: shared.bytes,
            sha256: shared.sha256,
          }
          manifest.totalBytes += shared.bytes
        }

        // Archive shared team project volumes (ob-proj-*).
        const projVolumes = await listSharedProjectVolumes().catch(() => [])
        if (projVolumes.length > 0) {
          const projDir = join(staging, "shared-projects")
          mkdirSync(projDir, { recursive: true })
          const archivedProjects: BackupSharedProjectEntry[] = []
          for (const vol of projVolumes) {
            const slug = vol.slice("ob-proj-".length)
            if (!SLUG_PATTERN.test(slug)) continue
            const file = `shared-projects/${slug}.tar.gz`
            const res = await archiveVolume(
              vol,
              join(staging, file),
              passphrase,
            )
            if (res.warning) warnings.push(`${vol}: ${res.warning}`)
            if (res.bytes > 0) {
              archivedProjects.push({
                slug,
                volume: vol,
                file,
                bytes: res.bytes,
                sha256: res.sha256,
              })
              manifest.totalBytes += res.bytes
            }
          }
          if (archivedProjects.length > 0) {
            manifest.sharedProjects = archivedProjects
          } else {
            rmSync(projDir, { recursive: true, force: true })
          }
        }

        // Archive control-plane media vault & workspace media blobs so DB rows stay consistent.
        const media = await archiveLocalDir(
          join(dataDir, "media-vault"),
          join(staging, "media-vault.tar.gz"),
          passphrase,
        )
        if (media.warning) warnings.push(`media-vault: ${media.warning}`)
        if (media.bytes > 0) {
          manifest.mediaVault = {
            file: "media-vault.tar.gz",
            bytes: media.bytes,
            sha256: media.sha256,
          }
          manifest.totalBytes += media.bytes
        } else {
          manifest.mediaVault = null
        }

        const wsMedia = await archiveLocalDir(
          join(dataDir, "workspace-media"),
          join(staging, "workspace-media.tar.gz"),
          passphrase,
        )
        if (wsMedia.warning)
          warnings.push(`workspace-media: ${wsMedia.warning}`)
        if (wsMedia.bytes > 0) {
          manifest.workspaceMedia = {
            file: "workspace-media.tar.gz",
            bytes: wsMedia.bytes,
            sha256: wsMedia.sha256,
          }
          manifest.totalBytes += wsMedia.bytes
        } else {
          manifest.workspaceMedia = null
        }
      }
      for (const userId of options.userIds) {
        const user = options.db.userById(userId)
        if (!user) continue
        const n = names(userId)
        const userDir = join(staging, "users", n.key)
        if (!n.key || manifest.users.some((u) => u.key === n.key))
          throw new Error("Invalid or duplicate backup user key")
        mkdirSync(userDir, { recursive: true })
        const pluginDbs = snapshotPlugins(userDir, userId, passphrase)
        for (const snapshot of pluginDbs) manifest.totalBytes += snapshot.bytes
        const entry: BackupUserEntry = {
          userId,
          email: user.email,
          key: n.key,
          pluginDbs,
          volumes: [],
        }
        for (const { volume, file } of VOLUME_FILES) {
          const archive = () =>
            archiveVolume(n[volume], join(userDir, file), passphrase)
          // A live browser can write SQLite and IndexedDB while tar walks
          // the home. Include first-time creation in the screen lock too.
          const guarded =
            volume === "home" &&
            (chromeProfilesEnabled(userId) || options.db.chrome?.list(userId).length)
          const archived = guarded
            ? await lockUser(userId, async () => {
                const writers = options.db.chrome.bindings(userId).some(
                  (b) => b.selected !== "default" && !["idle", "paused"].includes(b.phase),
                )
                if (writers) {
                  const probe = await sh(
                    ["docker", "inspect", "-f", "{{.State.Running}}", n.opencode],
                    undefined,
                    30_000,
                  )
                  if (runningVerdict(probe) !== false)
                    throw Error("Release named Chrome profiles or sleep the desktop before taking a home backup.")
                }
                return archive()
              })
            : await archive()
          if (archived.warning) {
            warnings.push(`${n[volume]}: ${archived.warning}`)
          }
          if (archived.bytes === 0) continue
          entry.volumes.push({
            name: n[volume],
            file,
            bytes: archived.bytes,
            sha256: archived.sha256,
          })
          manifest.totalBytes += archived.bytes
        }
        manifest.users.push(entry)
      }
      // Registration during an archive invalidates even a partial backup.
      options.db.assertLocalBackup()
      if (warnings.length > 0) manifest.warnings = warnings
      manifest.finishedAt = Date.now()
      writeFileSync(
        join(staging, "manifest.json"),
        JSON.stringify(manifest, null, 2),
        { mode: 0o600 },
      )

      // Commit the local backup FIRST so an S3 outage never destroys a valid
      // local snapshot or blocks safety-backed resets/restores.
      const finalDir = join(backupRoot(), id)
      renameSync(staging, finalDir)
      pruneLocalBackups(config.keepLocal, backupRoot(), id)

      let remoteError: string | null = null
      const { bucket } = config
      if (bucket) {
        try {
          await withRestoreSource(id, () =>
            uploadToBucket(bucket, manifest, finalDir),
          )
          void pruneRemoteBackups(bucket, config.keepRemote).catch(() => {})
        } catch (uploadErr) {
          remoteError =
            uploadErr instanceof Error
              ? uploadErr.message
              : "remote bucket upload failed"
        }
      }
      recordStatus(options.db, null, remoteError)
      return manifest
    } catch (error) {
      rmSync(staging, { recursive: true, force: true })
      const message = error instanceof Error ? error.message : "backup failed"
      recordStatus(options.db, message, null)
      throw error
    }
  })()
  inFlight = run
  try {
    return await run
  } finally {
    inFlight = null
  }
}

export function backupInUse(id: string) {
  return restoreReaders.has(id)
}

export function deleteBackup(id: string, db?: Db): boolean {
  if (!backupIdOk(id)) return false
  if (backupInUse(id)) return false
  const dir = join(backupRoot(), id)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  runs.delete(id)
  if (db) {
    const bucket = loadBackupConfig(db).bucket
    if (bucket) {
      void ensureRcloneImage()
        .then(() =>
          withRcloneEnvFile(bucket, (envArgs) =>
            purgeRemoteBackup(bucket, envArgs, id),
          ),
        )
        .catch(() => {})
    }
  }
  return true
}

/** Restore one user's desktop volumes from a backup directory. */
export async function restoreUserVolumes(
  id: string,
  userId: string,
  beforeRestore?: () => Promise<void>,
  passphrase?: string | null,
) {
  assertLocalTarget()
  const manifest = readManifest(id)
  const entry = manifest?.users.find((user) => user.userId === userId)
  if (!entry) throw new Error("Invalid backup manifest or missing user")
  const users = join(backupRoot(), id, "users")
  const dir = join(users, entry.key)
  if (!lstatSync(users).isDirectory() || !lstatSync(dir).isDirectory())
    throw new Error("Invalid backup directory")
  const n = names(userId)
  const seen = new Set<string>()
  const volumes = entry.volumes.map(({ file, name, bytes, sha256 }) => {
    const spec = VOLUME_FILES.find((item) => item.file === file)
    if (!spec || seen.has(file) || n[spec.volume] !== name)
      throw new Error("Invalid volume manifest")
    seen.add(file)
    checkFile(join(dir, file), bytes)
    return { ...spec, bytes, sha256 }
  })
  // Preflight-verify all volume archives (checksum + decryption + tar listing)
  // BEFORE stopping the desktop or wiping any live volume.
  for (const vol of volumes) {
    await verifyTarArchive(join(dir, vol.file), {
      expectedBytes: vol.bytes,
      expectedSha256: vol.sha256,
      passphrase,
    })
  }
  const stage = stagePlugins(dir, entry.pluginDbs, userId, passphrase)
  async function restore() {
    if (!stage && !volumes.length) return []
    if (stage)
      checkLedgerInventory(stage, userId, join(dataDir, "open-bot.sqlite"))
    assertLocalTarget()
    await beforeRestore?.()
    const restored: string[] = []
    for (const { volume, file, bytes, sha256 } of volumes) {
      await restoreVolumeFromFile(n[volume], join(dir, file), {
        expectedBytes: bytes,
        expectedSha256: sha256,
        passphrase,
        skipVerify: true,
      })
      restored.push(volume)
    }
    if (stage) {
      // Plugin-only restores never pass through the Docker volume guard.
      assertLocalTarget()
      installPlugins(stage, pluginDbDir(userId))
      restored.push("plugin-db")
    }
    return restored
  }
  if (!stage) return restore()
  try {
    return await withPrivateDbRestore(userId, restore)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Schedule loop: fires due backups and stores the next run time. */
export function startBackupScheduler(db: Db) {
  const tick = () => {
    try {
      const config = loadBackupConfig(db)
      if (!config.enabled || !config.schedule) {
        db.setSetting(BACKUP_NEXT_RUN_KEY, "")
        return
      }
      const raw = db.getSetting(BACKUP_NEXT_RUN_KEY)
      let due = Number(raw ?? 0)
      if (!due) {
        due = nextBackupRunMs(config.schedule) ?? 0
        if (!due) return
        db.setSetting(BACKUP_NEXT_RUN_KEY, String(due))
        return
      }
      if (Date.now() < due) return
      const next = nextBackupRunMs(config.schedule) ?? 0
      db.setSetting(BACKUP_NEXT_RUN_KEY, String(next))
      if (inFlight) return
      startBackup({
        db,
        trigger: "schedule",
        userIds: db.desktopUserIds(),
        includeControlDb: true,
      })
    } catch {
      // scheduler must never crash the process
    }
  }
  tick()
  return setInterval(tick, 30_000)
}
