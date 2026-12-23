import { previousRuntimeDigest, reactBuilder } from "../../../packages/plugin-build/src/runtime"
import { buildReact, prepareReact } from "../../../packages/plugin-build/src"
import { createHash, randomUUID } from "node:crypto"
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { Db } from "@open-bot/db"
import {
  type ArchiveManifestVerdict,
  archiveManifestVerdict,
  isDevVersion,
  type PluginFile,
  type PluginManifest,
  readTarStream,
  type TarWanted,
} from "@open-bot/plugin-kit"
import { dataDir, marketplaceToken, marketplaceUrl } from "./env"
import { HttpError } from "./http-error"

const MARKET_KEY_SETTING = "marketplace_api_key"
// Lives on the DATA_DIR volume so cached tarballs survive control container
// recreates (every update) and boot re-syncs do not re-download from the
// marketplace.
const CACHE_DIR = join(dataDir, "plugin-artifacts")
export const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024
const MAX_EXTRACT_UNPACKED_BYTES = 1024 * 1024 * 1024
const MAX_EXTRACT_ENTRIES = 8192
const MAX_MANIFEST_FILE_BYTES = 1024 * 1024
const MAX_CONFIG_GUIDE_FILE_BYTES = 512 * 1024
const MAX_TEXT_PAYLOAD_FILE_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_TEXT_PAYLOAD_BYTES = 128 * 1024 * 1024
const TAR_EXTRACT_TIMEOUT_MS = 60_000
const REQUEST_TIMEOUT_MS = 45_000
const STALL_TIMEOUT_MS = 45_000
const MAX_DOWNLOAD_DURATION_MS = 20 * 60_000
const MAX_REDIRECTS = 4
const GITHUB_RELEASE_ALLOWED_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
])
const GITHUB_TAG_RE = /^[A-Za-z0-9._+-]{1,128}$/
const GITHUB_ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:tar\.gz|tgz)$/

function writeFileAtomic(filePath: string, content: string) {
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content)
    renameSync(tmp, filePath)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

function normalizeExpectedRepo(repo: string): string {
  return repo
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
}

export type ArtifactSource = "github_release" | "marketplace_r2"

export type ArtifactTransferProgress = {
  phase:
    | "downloading"
    | "verifying_integrity"
    | "verified"
    | "interrupted"
    | "integrity_failed"
  source: ArtifactSource
  downloadedBytes: number
  totalBytes: number | null
  resumedFromBytes: number
  resumable: boolean
  expectedSha256?: string | null
  verifiedSha256?: string | null
}

export class ArtifactTransferError extends HttpError {
  constructor(
    status: number,
    message: string,
    code: string,
    public readonly transfer: ArtifactTransferProgress,
  ) {
    super(status, message, code)
  }
}

export type FetchPluginArtifactOptions = {
  expectedRepo?: string
  restartDownload?: boolean
  onProgress?: (transfer: ArtifactTransferProgress) => void
  stallTimeoutMs?: number
}

export type FetchedPluginArtifact = {
  tarballPath: string
  sha256: string
  source?: ArtifactSource
  totalBytes?: number
  resumedFromBytes?: number
  /** Reviewed CONFIG.md SHA-256 hex, `null` when explicitly absent at tag, or `undefined` when unpinned/R2. */
  configGuideSha256?: string | null
}

type CachedArtifactMeta = {
  sha256: string
  source: ArtifactSource
  configGuideSha256?: string | null
}

type PartMeta = {
  expectedSha256: string
  source: ArtifactSource
  url: string
  etag: string | null
  totalBytes: number | null
  downloadedBytes: number
  configGuideSha256?: string | null
  updatedAt: number
}

const inFlightByCacheKey = new Map<string, Promise<unknown>>()

async function withCacheKeyLock<T>(
  cacheKey: string,
  run: () => Promise<T>,
): Promise<T> {
  const prev = inFlightByCacheKey.get(cacheKey)
  let release!: () => void
  const next = new Promise<void>((res) => {
    release = res
  })
  const chained = (prev ?? Promise.resolve()).then(() => next)
  inFlightByCacheKey.set(cacheKey, chained)
  if (prev) await prev.catch(() => {})
  try {
    return await run()
  } finally {
    release()
    if (inFlightByCacheKey.get(cacheKey) === chained) {
      inFlightByCacheKey.delete(cacheKey)
    }
  }
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256")
  const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
  for await (const chunk of stream) {
    hash.update(chunk as Uint8Array)
  }
  return hash.digest("hex")
}

export function validateGithubReleaseUrl(
  rawUrl: string,
  expectedRepo?: string,
  expectedVersion?: string,
): { url: string; repo: string; tag: string; asset: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new HttpError(
      502,
      "invalid GitHub release download URL",
      "artifact_untrusted_host",
    )
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new HttpError(
      502,
      "GitHub release download URL must be a plain https://github.com release asset URL",
      "artifact_untrusted_host",
    )
  }
  const match = parsed.pathname.match(
    /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/releases\/download\/([^/]+)\/([^/]+)$/,
  )
  if (!match) {
    throw new HttpError(
      502,
      "GitHub release download URL does not match a release asset path",
      "artifact_untrusted_host",
    )
  }
  const [, owner, name, rawTag, rawAsset] = match as [
    string,
    string,
    string,
    string,
    string,
  ]
  const repo = `${owner}/${name}`
  let tag: string
  let asset: string
  try {
    tag = decodeURIComponent(rawTag)
    asset = decodeURIComponent(rawAsset)
  } catch {
    throw new HttpError(
      502,
      "malformed GitHub release download path",
      "artifact_untrusted_host",
    )
  }
  if (
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    tag === "." ||
    tag === ".." ||
    tag.includes("/") ||
    !GITHUB_TAG_RE.test(tag) ||
    !GITHUB_ASSET_NAME_RE.test(asset) ||
    asset.includes("..")
  ) {
    throw new HttpError(
      502,
      "invalid GitHub release asset identifier",
      "artifact_untrusted_host",
    )
  }
  if (
    expectedRepo &&
    repo.toLowerCase() !== normalizeExpectedRepo(expectedRepo).toLowerCase()
  ) {
    throw new HttpError(
      502,
      `GitHub release repo "${repo}" does not match plugin repo "${expectedRepo}"`,
      "artifact_untrusted_host",
    )
  }
  if (expectedVersion && tag !== `v${expectedVersion}`) {
    throw new HttpError(
      502,
      `GitHub release tag "${tag}" does not match version "v${expectedVersion}"`,
      "artifact_untrusted_host",
    )
  }
  return { url: parsed.toString(), repo, tag, asset }
}

function validateRedirectTarget(currentUrl: string, location: string): string {
  let target: URL
  try {
    target = new URL(location, currentUrl)
  } catch {
    throw new HttpError(
      502,
      "GitHub release returned an invalid redirect URL",
      "artifact_untrusted_host",
    )
  }
  if (
    target.protocol !== "https:" ||
    target.username !== "" ||
    target.password !== "" ||
    target.port !== "" ||
    !GITHUB_RELEASE_ALLOWED_HOSTS.has(target.hostname.toLowerCase())
  ) {
    throw new HttpError(
      502,
      `GitHub release redirected to untrusted host "${target.hostname}"`,
      "artifact_untrusted_host",
    )
  }
  return target.toString()
}

async function fetchGithubReleaseResponse(
  initialUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  let url = initialUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(url, {
      headers,
      redirect: "manual",
      signal,
    })
    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get("location")
      await response.body?.cancel().catch(() => undefined)
      if (!location) {
        throw new HttpError(
          502,
          "GitHub release redirect missing Location header",
          "artifact_untrusted_host",
        )
      }
      if (hop === MAX_REDIRECTS) {
        throw new HttpError(
          502,
          "GitHub release exceeded maximum redirects",
          "artifact_untrusted_host",
        )
      }
      url = validateRedirectTarget(url, location)
      continue
    }
    return response
  }
  throw new HttpError(
    502,
    "GitHub release exceeded maximum redirects",
    "artifact_untrusted_host",
  )
}

function parseContentRange(
  header: string | null,
): { start: number; end: number; total: number } | { totalOnly: number } | null {
  if (!header) return null
  const star = header.trim().match(/^bytes\s+\*\/(\d+)$/i)
  if (star) {
    const totalOnly = Number(star[1])
    return Number.isSafeInteger(totalOnly) && totalOnly >= 0
      ? { totalOnly }
      : null
  }
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null
  }
  return { start, end, total }
}

function readCachedMeta(metaPath: string): CachedArtifactMeta | null {
  if (!existsSync(metaPath)) return null
  try {
    const parsed = JSON.parse(
      readFileSync(metaPath, "utf8"),
    ) as Partial<CachedArtifactMeta>
    if (
      typeof parsed.sha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(parsed.sha256) &&
      (parsed.source === "github_release" || parsed.source === "marketplace_r2")
    ) {
      const guide =
        parsed.configGuideSha256 === null
          ? null
          : typeof parsed.configGuideSha256 === "string" &&
              /^[0-9a-f]{64}$/i.test(parsed.configGuideSha256)
            ? parsed.configGuideSha256.toLowerCase()
            : undefined
      return {
        sha256: parsed.sha256.toLowerCase(),
        source: parsed.source,
        ...(guide !== undefined ? { configGuideSha256: guide } : {}),
      }
    }
  } catch {
    // ignore corrupt meta
  }
  return null
}

function readPartMeta(metaPath: string): PartMeta | null {
  if (!existsSync(metaPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<PartMeta>
    if (
      typeof parsed.expectedSha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(parsed.expectedSha256) &&
      (parsed.source === "github_release" || parsed.source === "marketplace_r2") &&
      typeof parsed.url === "string"
    ) {
      const guide =
        parsed.configGuideSha256 === null
          ? null
          : typeof parsed.configGuideSha256 === "string" &&
              /^[0-9a-f]{64}$/i.test(parsed.configGuideSha256)
            ? parsed.configGuideSha256.toLowerCase()
            : undefined
      return {
        expectedSha256: parsed.expectedSha256.toLowerCase(),
        source: parsed.source,
        url: parsed.url,
        etag: typeof parsed.etag === "string" ? parsed.etag : null,
        totalBytes:
          typeof parsed.totalBytes === "number" &&
          Number.isSafeInteger(parsed.totalBytes) &&
          parsed.totalBytes > 0
            ? parsed.totalBytes
            : null,
        downloadedBytes:
          typeof parsed.downloadedBytes === "number" &&
          Number.isSafeInteger(parsed.downloadedBytes) &&
          parsed.downloadedBytes >= 0
            ? parsed.downloadedBytes
            : 0,
        ...(guide !== undefined ? { configGuideSha256: guide } : {}),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      }
    }
  } catch {
    // ignore corrupt sidecar
  }
  return null
}

function cleanupPart(partPath: string, metaPath: string) {
  rmSync(partPath, { force: true })
  rmSync(metaPath, { force: true })
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function readChunkWithStallTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stallTimeoutMs: number,
  controller: AbortController,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const readPromise = reader.read()
  // Attach rejection handler so an abort after timeout cannot emit an
  // unhandled rejection if Promise.race already settled.
  void readPromise.catch(() => {})
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error("download stalled"))
        }, stallTimeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function marketToken(db: Db): string {
  return db.getSetting(MARKET_KEY_SETTING) || marketplaceToken
}

// The auth token for one artifact fetch: the installing user's marketplace
// API key when they set one (paid-plugin licenses belong to their account),
// falling back to the instance-wide key.
function artifactToken(db: Db, userId?: string): string {
  const userKey = userId
    ? (db.userById(userId)?.marketplaceApiKey ?? null)
    : null
  return userKey || marketToken(db)
}

// Downloads the release tarball for one plugin version (either from Marketplace
// R2 or directly from GitHub Releases for >64 MiB packages), streaming to disk
// with HTTP Range resume and verifying the full file's SHA-256 against the hash
// pinned by the marketplace before caching. Paid plugins 402 unless the resolved
// token's user holds a purchase — `userId` selects whose marketplace key rides along.
export async function fetchPluginArtifact(
  db: Db,
  pluginId: string,
  version: string,
  userId?: string,
  expectedSha?: string,
  organizationId?: string,
  options?: FetchPluginArtifactOptions,
): Promise<FetchedPluginArtifact> {
  const token = organizationId
    ? (db.getSetting(MARKET_KEY_SETTING) ?? "")
    : artifactToken(db, userId)
  if (marketplaceUrl === "" || token === "") {
    throw new HttpError(
      503,
      "the plugin marketplace is not configured on this instance",
      "marketplace_unconfigured",
    )
  }
  const normalizedExpected = expectedSha?.toLowerCase()
  // Always hash cache filenames (content-addressed by expectedSha when pinned,
  // or by pluginId + version) so untrusted IDs/versions can never escape CACHE_DIR.
  const cacheLeaf = normalizedExpected
    ? `${createHash("sha256").update(normalizedExpected).digest("hex")}.tgz`
    : `by-id-${createHash("sha256").update(`${pluginId}\0${version}`).digest("hex")}.tgz`
  const cached = join(CACHE_DIR, cacheLeaf)
  if (!resolve(cached).startsWith(`${resolve(CACHE_DIR)}/`)) {
    throw new HttpError(400, "invalid artifact cache path", "artifact_path")
  }
  const cachedSha = `${cached}.sha256`
  const cachedMetaPath = `${cached}.meta.json`
  const partPath = `${cached}.part`
  const metaPath = `${cached}.part.json`

  return withCacheKeyLock(cached, async () => {
    const stallTimeoutMs = options?.stallTimeoutMs ?? STALL_TIMEOUT_MS
    const onProgress = options?.onProgress

    if (options?.restartDownload) {
      cleanupPart(partPath, metaPath)
    }

    // Dev tags are mutable (republish overwrites the marketplace tarball), so
    // they bypass the cache and always re-download; stable versions are cached.
    // On cache hit, ALWAYS re-verify the full file's SHA-256 on disk and return
    // the persisted source + configGuideSha256 (never silently downgrading a
    // cached github_release to marketplace_r2).
    if (
      !isDevVersion(version) &&
      existsSync(cached) &&
      (existsSync(cachedMetaPath) || existsSync(cachedSha))
    ) {
      const cachedMeta = readCachedMeta(cachedMetaPath)
      const recordedSha =
        cachedMeta?.sha256 ??
        (existsSync(cachedSha)
          ? readFileSync(cachedSha, "utf8").trim().toLowerCase()
          : "")
      const targetSha = normalizedExpected ?? recordedSha
      if (targetSha && /^[0-9a-f]{64}$/.test(targetSha)) {
        const computedSha = await sha256File(cached)
        if (computedSha === targetSha) {
          const totalBytes = statSync(cached).size
          const cachedSource: ArtifactSource =
            cachedMeta?.source ?? "marketplace_r2"
          onProgress?.({
            phase: "verified",
            source: cachedSource,
            downloadedBytes: totalBytes,
            totalBytes,
            resumedFromBytes: totalBytes,
            resumable: true,
            expectedSha256: computedSha,
            verifiedSha256: computedSha,
          })
          return {
            tarballPath: cached,
            sha256: computedSha,
            source: cachedSource,
            totalBytes,
            resumedFromBytes: totalBytes,
            ...(cachedMeta?.configGuideSha256 !== undefined
              ? { configGuideSha256: cachedMeta.configGuideSha256 }
              : {}),
          }
        }
      }
      // Corrupted cache entry: evict and re-download cleanly.
      rmSync(cached, { force: true })
      rmSync(cachedSha, { force: true })
      rmSync(cachedMetaPath, { force: true })
    }

    mkdirSync(CACHE_DIR, { recursive: true })

    // Inspect any preserved partial file for HTTP Range resume.
    let existingPartBytes = 0
    let partMeta = readPartMeta(metaPath)
    if (
      !options?.restartDownload &&
      existsSync(partPath) &&
      partMeta &&
      (!normalizedExpected || partMeta.expectedSha256 === normalizedExpected)
    ) {
      const size = statSync(partPath).size
      if (size > 0 && size <= MAX_ARTIFACT_BYTES) {
        existingPartBytes = size
      } else {
        cleanupPart(partPath, metaPath)
        partMeta = null
      }
    } else if (existsSync(partPath) || existsSync(metaPath)) {
      cleanupPart(partPath, metaPath)
      partMeta = null
    }

    const marketplaceArtifactUrl = `${marketplaceUrl}/api/plugins/${encodeURIComponent(pluginId)}/artifact?version=${encodeURIComponent(version)}${organizationId ? `&organizationId=${encodeURIComponent(organizationId)}` : ""}`
    const marketHeaders: Record<string, string> = {
      authorization: `Bearer ${token}`,
    }
    if (
      existingPartBytes > 0 &&
      partMeta?.source === "marketplace_r2"
    ) {
      marketHeaders.range = `bytes=${existingPartBytes}-`
      if (partMeta.etag) {
        marketHeaders["if-range"] = partMeta.etag
      } else {
        marketHeaders["if-range"] = `"${normalizedExpected ?? partMeta.expectedSha256}"`
      }
    }

    const downloadController = new AbortController()
    const overallTimer = setTimeout(
      () => downloadController.abort(),
      MAX_DOWNLOAD_DURATION_MS,
    )

    try {
      let response: Response
      try {
        const headTimer = setTimeout(
          () => downloadController.abort(),
          REQUEST_TIMEOUT_MS,
        )
        try {
          response = await fetch(marketplaceArtifactUrl, {
            headers: marketHeaders,
            redirect: "error",
            signal: downloadController.signal,
          })
        } finally {
          clearTimeout(headTimer)
        }
      } catch (error) {
        if (existingPartBytes > 0 && partMeta?.source === "marketplace_r2") {
          const transfer: ArtifactTransferProgress = {
            phase: "interrupted",
            source: "marketplace_r2",
            downloadedBytes: existingPartBytes,
            totalBytes: partMeta.totalBytes,
            resumedFromBytes: existingPartBytes,
            resumable: true,
            expectedSha256: partMeta.expectedSha256,
          }
          onProgress?.(transfer)
          throw new ArtifactTransferError(
            502,
            `Marketplace download interrupted: ${
              error instanceof Error ? error.message : "request failed"
            }. Click Resume to continue.`,
            "download_interrupted",
            transfer,
          )
        }
        throw new HttpError(
          502,
          `marketplace unreachable: ${
            error instanceof Error ? error.message : "request failed"
          }`,
          "marketplace_unreachable",
        )
      }

      if (!response.ok && response.status !== 416) {
        const text = await response.text().catch(() => "")
        let message = text.slice(0, 300)
        try {
          const parsed = JSON.parse(text) as {
            error?: string
            code?: string
            priceCents?: number
          }
          if (parsed.error) message = parsed.error
        } catch {
          // keep raw text
        }
        if (
          response.status >= 500 &&
          existingPartBytes > 0 &&
          partMeta?.source === "marketplace_r2"
        ) {
          const transfer: ArtifactTransferProgress = {
            phase: "interrupted",
            source: "marketplace_r2",
            downloadedBytes: existingPartBytes,
            totalBytes: partMeta.totalBytes,
            resumedFromBytes: existingPartBytes,
            resumable: true,
            expectedSha256: partMeta.expectedSha256,
          }
          onProgress?.(transfer)
          throw new ArtifactTransferError(
            502,
            message || `artifact request failed (${response.status})`,
            "download_interrupted",
            transfer,
          )
        }
        throw new HttpError(
          response.status === 404 ? 404 : response.status === 402 ? 402 : 502,
          message || `artifact request failed (${response.status})`,
          response.status === 402 ? "purchase_required" : "marketplace_error",
        )
      }

      let source: ArtifactSource = "marketplace_r2"
      let downloadUrl = marketplaceArtifactUrl
      let declaredSha = (
        response.headers.get("x-artifact-sha256") ?? ""
      ).toLowerCase()
      let configGuideSha256: string | null | undefined

      // Check if Marketplace returned a direct GitHub Release artifact descriptor.
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
      const isGithubDescriptor =
        response.status === 200 &&
        (contentType.includes("application/vnd.open-bot.artifact+json") ||
          response.headers.get("x-artifact-source") === "github_release")

      if (isGithubDescriptor) {
        let descriptor: {
          source?: unknown
          url?: unknown
          sha256?: unknown
          repo?: unknown
          tag?: unknown
          asset?: unknown
          configGuideSha256?: unknown
        }
        try {
          descriptor = (await response.json()) as typeof descriptor
        } catch {
          throw new HttpError(
            502,
            "marketplace returned an invalid artifact descriptor",
            "marketplace_error",
          )
        }
        if (
          descriptor.source !== "github_release" ||
          typeof descriptor.url !== "string" ||
          typeof descriptor.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/i.test(descriptor.sha256)
        ) {
          throw new HttpError(
            502,
            "marketplace returned an incomplete GitHub release descriptor",
            "marketplace_error",
          )
        }
        if (descriptor.configGuideSha256 === null) {
          configGuideSha256 = null
        } else if (
          typeof descriptor.configGuideSha256 === "string" &&
          /^[0-9a-f]{64}$/i.test(descriptor.configGuideSha256)
        ) {
          configGuideSha256 = descriptor.configGuideSha256.toLowerCase()
        } else if (descriptor.configGuideSha256 !== undefined) {
          throw new HttpError(
            502,
            "marketplace returned an invalid CONFIG.md integrity hash",
            "marketplace_error",
          )
        }
        const validated = validateGithubReleaseUrl(
          descriptor.url,
          options?.expectedRepo,
          version,
        )
        declaredSha = descriptor.sha256.toLowerCase()
        if (normalizedExpected && declaredSha !== normalizedExpected) {
          cleanupPart(partPath, metaPath)
          throw new HttpError(
            409,
            "Release changed. Review this version again.",
            "plugin_review_changed",
          )
        }
        source = "github_release"
        downloadUrl = validated.url

        // Reset partial file if it belonged to a different source or URL.
        if (
          existingPartBytes > 0 &&
          partMeta &&
          (partMeta.source !== "github_release" ||
            partMeta.url !== downloadUrl ||
            partMeta.expectedSha256 !== declaredSha)
        ) {
          cleanupPart(partPath, metaPath)
          existingPartBytes = 0
          partMeta = null
        }

        const ghHeaders: Record<string, string> = {
          "user-agent": "open-bot",
          accept: "application/octet-stream",
        }
        if (existingPartBytes > 0) {
          ghHeaders.range = `bytes=${existingPartBytes}-`
          if (partMeta?.etag) ghHeaders["if-range"] = partMeta.etag
        }

        try {
          const headTimer = setTimeout(
            () => downloadController.abort(),
            REQUEST_TIMEOUT_MS,
          )
          try {
            response = await fetchGithubReleaseResponse(
              downloadUrl,
              ghHeaders,
              downloadController.signal,
            )
          } finally {
            clearTimeout(headTimer)
          }
        } catch (error) {
          if (error instanceof HttpError) throw error
          const transfer: ArtifactTransferProgress = {
            phase: "interrupted",
            source,
            downloadedBytes: existingPartBytes,
            totalBytes: partMeta?.totalBytes ?? null,
            resumedFromBytes: existingPartBytes,
            resumable: existingPartBytes > 0,
            expectedSha256: declaredSha,
          }
          onProgress?.(transfer)
          throw new ArtifactTransferError(
            502,
            `GitHub release download interrupted: ${
              error instanceof Error ? error.message : "request failed"
            }`,
            "download_interrupted",
            transfer,
          )
        }
        if (!response.ok && response.status !== 416) {
          await response.body?.cancel().catch(() => undefined)
          const transfer: ArtifactTransferProgress = {
            phase: "interrupted",
            source,
            downloadedBytes: existingPartBytes,
            totalBytes: partMeta?.totalBytes ?? null,
            resumedFromBytes: existingPartBytes,
            resumable: existingPartBytes > 0,
            expectedSha256: declaredSha,
          }
          onProgress?.(transfer)
          throw new ArtifactTransferError(
            502,
            `GitHub release download failed (${response.status})`,
            "download_interrupted",
            transfer,
          )
        }
      }

      // On 416 from an older marketplace deployment that omits x-artifact-sha256,
      // allow the 416 handler below to either verify against normalizedExpected
      // (already complete on disk) or restart cleanly from byte 0 and adopt the
      // fresh 200 response's x-artifact-sha256 header.
      const allowDeferred416Sha =
        response.status === 416 && source === "marketplace_r2" && !declaredSha
      if (!allowDeferred416Sha) {
        if (!declaredSha || !/^[0-9a-f]{64}$/i.test(declaredSha)) {
          await response.body?.cancel().catch(() => undefined)
          cleanupPart(partPath, metaPath)
          throw new HttpError(
            502,
            "plugin artifact is missing a valid reviewed sha256",
            "artifact_hash",
          )
        }
        if (normalizedExpected && declaredSha !== normalizedExpected) {
          await response.body?.cancel().catch(() => undefined)
          cleanupPart(partPath, metaPath)
          throw new HttpError(
            409,
            "Release changed. Review this version again.",
            "plugin_review_changed",
          )
        }
      }

      // Handle 416 Range Not Satisfiable: either we already downloaded 100% of
      // the file on disk (proceed straight to SHA-256 check), or the partial
      // file is stale and we retry cleanly once from byte 0.
      let alreadyCompleteOnDisk = false
      let totalBytes: number | null = partMeta?.totalBytes ?? null
      let resumedFromBytes = 0
      let downloadedBytes = 0
      let etag = response.headers.get("etag") ?? partMeta?.etag ?? null
      let resumable =
        (response.headers.get("accept-ranges") ?? "").toLowerCase() === "bytes" ||
        response.status === 206 ||
        source === "github_release"

      if (response.status === 416) {
        const rangeInfo = parseContentRange(response.headers.get("content-range"))
        await response.body?.cancel().catch(() => undefined)
        const eofSha = declaredSha || normalizedExpected || ""
        if (
          existingPartBytes > 0 &&
          eofSha &&
          /^[0-9a-f]{64}$/i.test(eofSha) &&
          rangeInfo &&
          "totalOnly" in rangeInfo &&
          rangeInfo.totalOnly === existingPartBytes
        ) {
          declaredSha = eofSha.toLowerCase()
          alreadyCompleteOnDisk = true
          totalBytes = rangeInfo.totalOnly
          downloadedBytes = existingPartBytes
          resumedFromBytes = existingPartBytes
        } else {
          // Stale partial file — discard and restart cleanly from byte 0.
          cleanupPart(partPath, metaPath)
          existingPartBytes = 0
          partMeta = null
          const freshHeaders: Record<string, string> =
            source === "github_release"
              ? { "user-agent": "open-bot", accept: "application/octet-stream" }
              : { authorization: `Bearer ${token}` }
          const retryHeadTimer = setTimeout(
            () => downloadController.abort(),
            REQUEST_TIMEOUT_MS,
          )
          try {
            response =
              source === "github_release"
                ? await fetchGithubReleaseResponse(
                    downloadUrl,
                    freshHeaders,
                    downloadController.signal,
                  )
                : await fetch(downloadUrl, {
                    headers: freshHeaders,
                    redirect: "error",
                    signal: downloadController.signal,
                  })
          } catch (error) {
            if (error instanceof HttpError) throw error
            const transfer: ArtifactTransferProgress = {
              phase: "interrupted",
              source,
              downloadedBytes: 0,
              totalBytes: null,
              resumedFromBytes: 0,
              resumable: false,
              expectedSha256: declaredSha || normalizedExpected || null,
            }
            onProgress?.(transfer)
            throw new ArtifactTransferError(
              502,
              `artifact restart failed: ${
                error instanceof Error ? error.message : "request failed"
              }`,
              "download_interrupted",
              transfer,
            )
          } finally {
            clearTimeout(retryHeadTimer)
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined)
            const transfer: ArtifactTransferProgress = {
              phase: "interrupted",
              source,
              downloadedBytes: 0,
              totalBytes: null,
              resumedFromBytes: 0,
              resumable: false,
              expectedSha256: declaredSha || normalizedExpected || null,
            }
            onProgress?.(transfer)
            throw new ArtifactTransferError(
              502,
              `artifact restart failed (${response.status})`,
              "download_interrupted",
              transfer,
            )
          }
          if (source === "marketplace_r2") {
            const retryCt = (
              response.headers.get("content-type") ?? ""
            ).toLowerCase()
            if (
              retryCt.includes("application/vnd.open-bot.artifact+json") ||
              response.headers.get("x-artifact-source") === "github_release"
            ) {
              await response.body?.cancel().catch(() => undefined)
              throw new HttpError(
                409,
                "Release changed. Review this version again.",
                "plugin_review_changed",
              )
            }
            const retrySha = (
              response.headers.get("x-artifact-sha256") ?? ""
            ).toLowerCase()
            if (!retrySha || !/^[0-9a-f]{64}$/.test(retrySha)) {
              await response.body?.cancel().catch(() => undefined)
              throw new HttpError(
                502,
                "plugin artifact is missing a valid reviewed sha256",
                "artifact_hash",
              )
            }
            if (
              (declaredSha && retrySha !== declaredSha) ||
              (normalizedExpected && retrySha !== normalizedExpected)
            ) {
              await response.body?.cancel().catch(() => undefined)
              throw new HttpError(
                409,
                "Release changed. Review this version again.",
                "plugin_review_changed",
              )
            }
            declaredSha = retrySha
          }
          etag = response.headers.get("etag") ?? null
          resumable =
            (response.headers.get("accept-ranges") ?? "").toLowerCase() ===
              "bytes" || source === "github_release"
        }
      }

      if (!alreadyCompleteOnDisk) {
        let appendMode = false
        if (response.status === 206) {
          const rangeInfo = parseContentRange(
            response.headers.get("content-range"),
          )
          if (
            !rangeInfo ||
            "totalOnly" in rangeInfo ||
            rangeInfo.start !== existingPartBytes ||
            rangeInfo.total > MAX_ARTIFACT_BYTES ||
            (partMeta && partMeta.expectedSha256 !== declaredSha)
          ) {
            await response.body?.cancel().catch(() => undefined)
            cleanupPart(partPath, metaPath)
            throw new HttpError(
              502,
              "artifact server returned an invalid Content-Range response",
              "artifact_size",
            )
          }
          appendMode = true
          resumedFromBytes = existingPartBytes
          downloadedBytes = existingPartBytes
          totalBytes = rangeInfo.total
          resumable = true
        } else {
          const contentLengthRaw = response.headers.get("content-length")
          const contentLength =
            contentLengthRaw !== null ? Number(contentLengthRaw) : null
          if (
            contentLength !== null &&
            (!Number.isSafeInteger(contentLength) ||
              contentLength <= 0 ||
              contentLength > MAX_ARTIFACT_BYTES)
          ) {
            await response.body?.cancel().catch(() => undefined)
            cleanupPart(partPath, metaPath)
            throw new HttpError(
              502,
              "artifact size is out of bounds",
              "artifact_size",
            )
          }
          totalBytes = contentLength
          resumedFromBytes = 0
          downloadedBytes = 0
        }

        if (!response.body) {
          throw new HttpError(
            502,
            "artifact response carried no body",
            "download_interrupted",
          )
        }

        const persistMeta = () => {
          const meta: PartMeta = {
            expectedSha256: declaredSha,
            source,
            url: downloadUrl,
            etag,
            totalBytes,
            downloadedBytes,
            ...(configGuideSha256 !== undefined ? { configGuideSha256 } : {}),
            updatedAt: Date.now(),
          }
          writeFileAtomic(metaPath, JSON.stringify(meta))
        }

        const reader = response.body.getReader()
        let handle: Awaited<ReturnType<typeof open>> | null = null
        let lastProgressAt = 0
        let lastMetaAt = 0
        let streamDone = false
        try {
          handle = await open(partPath, appendMode ? "a" : "w")
          if (appendMode) {
            const actualSize = (await handle.stat()).size
            if (actualSize !== existingPartBytes) {
              await handle.close().catch(() => {})
              handle = null
              cleanupPart(partPath, metaPath)
              const transfer: ArtifactTransferProgress = {
                phase: "interrupted",
                source,
                downloadedBytes: 0,
                totalBytes,
                resumedFromBytes: 0,
                resumable: false,
                expectedSha256: declaredSha,
              }
              onProgress?.(transfer)
              throw new ArtifactTransferError(
                409,
                "Partial download changed on disk; discarded. Restart the download.",
                "download_interrupted",
                transfer,
              )
            }
          }
          persistMeta()
          onProgress?.({
            phase: "downloading",
            source,
            downloadedBytes,
            totalBytes,
            resumedFromBytes,
            resumable,
            expectedSha256: declaredSha,
          })

          for (;;) {
            const { done, value } = await readChunkWithStallTimeout(
              reader,
              stallTimeoutMs,
              downloadController,
            )
            if (done) {
              streamDone = true
              break
            }
            if (!value || value.byteLength === 0) continue
            const nextBytes = downloadedBytes + value.byteLength
            if (
              nextBytes > MAX_ARTIFACT_BYTES ||
              (totalBytes !== null && nextBytes > totalBytes)
            ) {
              await reader.cancel().catch(() => undefined)
              streamDone = true
              await handle.close().catch(() => {})
              cleanupPart(partPath, metaPath)
              throw new HttpError(
                502,
                "artifact size exceeded limit during download",
                "artifact_size",
              )
            }
            let written = 0
            while (written < value.byteLength) {
              const res = await handle.write(
                value,
                written,
                value.byteLength - written,
              )
              if (res.bytesWritten <= 0) {
                throw new Error("short write to disk")
              }
              written += res.bytesWritten
            }
            downloadedBytes = nextBytes
            const now = Date.now()
            if (now - lastMetaAt >= 2000) {
              persistMeta()
              lastMetaAt = now
            }
            if (now - lastProgressAt >= 250) {
              onProgress?.({
                phase: "downloading",
                source,
                downloadedBytes,
                totalBytes,
                resumedFromBytes,
                resumable,
                expectedSha256: declaredSha,
              })
              lastProgressAt = now
            }
          }
        } catch (error) {
          if (error instanceof HttpError) throw error
          await handle?.close().catch(() => {})
          handle = null
          let metaSaved = false
          if (downloadedBytes > 0) {
            try {
              persistMeta()
              metaSaved = true
            } catch {
              cleanupPart(partPath, metaPath)
            }
          } else {
            cleanupPart(partPath, metaPath)
          }
          const transfer: ArtifactTransferProgress = {
            phase: "interrupted",
            source,
            downloadedBytes: metaSaved ? downloadedBytes : 0,
            totalBytes,
            resumedFromBytes,
            resumable: metaSaved && downloadedBytes > 0 && resumable,
            expectedSha256: declaredSha,
          }
          onProgress?.(transfer)
          const progressText =
            totalBytes !== null
              ? `${formatMiB(downloadedBytes)} / ${formatMiB(totalBytes)}`
              : formatMiB(downloadedBytes)
          throw new ArtifactTransferError(
            502,
            `Download interrupted at ${progressText} (${
              error instanceof Error ? error.message : "connection lost"
            }). ${
              transfer.resumable
                ? "Click Resume to continue from where it left off."
                : "Retry the download."
            }`,
            "download_interrupted",
            transfer,
          )
        } finally {
          if (!streamDone) await reader.cancel().catch(() => undefined)
          try {
            reader.releaseLock()
          } catch {
            // ignore if read is still settling after abort
          }
          await handle?.close().catch(() => {})
        }

        // Detect premature EOF when Content-Length / Content-Range declared a larger total.
        if (totalBytes !== null && downloadedBytes < totalBytes) {
          let metaSaved = false
          if (downloadedBytes > 0) {
            try {
              persistMeta()
              metaSaved = true
            } catch {
              cleanupPart(partPath, metaPath)
            }
          } else {
            cleanupPart(partPath, metaPath)
          }
          const transfer: ArtifactTransferProgress = {
            phase: "interrupted",
            source,
            downloadedBytes: metaSaved ? downloadedBytes : 0,
            totalBytes,
            resumedFromBytes,
            resumable: metaSaved && downloadedBytes > 0 && resumable,
            expectedSha256: declaredSha,
          }
          onProgress?.(transfer)
          throw new ArtifactTransferError(
            502,
            `Download ended early at ${formatMiB(downloadedBytes)} / ${formatMiB(totalBytes)}. ${
              transfer.resumable
                ? "Click Resume to continue."
                : "Retry the download."
            }`,
            "download_interrupted",
            transfer,
          )
        }
        if (downloadedBytes === 0) {
          cleanupPart(partPath, metaPath)
          throw new HttpError(
            502,
            "artifact size is out of bounds",
            "artifact_size",
          )
        }
      }

      // Mandatory full-file streaming SHA-256 integrity verification on disk
      // before promoting .part into the verified cache.
      onProgress?.({
        phase: "verifying_integrity",
        source,
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        resumedFromBytes,
        resumable,
        expectedSha256: declaredSha,
      })

      const computedSha = await sha256File(partPath)
      if (computedSha !== declaredSha) {
        cleanupPart(partPath, metaPath)
        const transfer: ArtifactTransferProgress = {
          phase: "integrity_failed",
          source,
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          resumedFromBytes,
          resumable: false,
          expectedSha256: declaredSha,
          verifiedSha256: null,
        }
        onProgress?.(transfer)
        throw new ArtifactTransferError(
          502,
          `Integrity check failed: expected SHA-256 ${declaredSha.slice(0, 12)}…, got ${computedSha.slice(0, 12)}…. Partial download discarded — restart from scratch.`,
          "artifact_integrity_failed",
          transfer,
        )
      }

      renameSync(partPath, cached)
      writeFileAtomic(cachedSha, `${computedSha}\n`)
      writeFileAtomic(
        cachedMetaPath,
        JSON.stringify({
          sha256: computedSha,
          source,
          ...(configGuideSha256 !== undefined ? { configGuideSha256 } : {}),
        } satisfies CachedArtifactMeta),
      )
      rmSync(metaPath, { force: true })

      onProgress?.({
        phase: "verified",
        source,
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        resumedFromBytes,
        resumable,
        expectedSha256: declaredSha,
        verifiedSha256: computedSha,
      })

      return {
        tarballPath: cached,
        sha256: computedSha,
        source,
        totalBytes: downloadedBytes,
        resumedFromBytes,
        ...(configGuideSha256 !== undefined ? { configGuideSha256 } : {}),
      }
    } finally {
      clearTimeout(overallTimer)
    }
  })
}

export type PluginArtifactFile = {
  name: string
  content: string
  exec: boolean
  usesPluginServer?: boolean
}

const FORBIDDEN_BUILD_CONFIG_BASENAMES = new Set([
  "tsconfig.json",
  "jsconfig.json",
  "bunfig.toml",
  ".bunfig.toml",
  "package.json",
])

export function forbiddenPageBuildSource(source: string): string | null {
  const normalized = source.replace(/\\/g, "/").replace(/^\/+/, "")
  const segments = normalized.split("/").filter(Boolean)
  if (segments.some((seg) => seg.toLowerCase() === "node_modules")) {
    return `file ${source} cannot live inside node_modules`
  }
  const base = segments[segments.length - 1]?.toLowerCase() ?? ""
  if (FORBIDDEN_BUILD_CONFIG_BASENAMES.has(base)) {
    return `file ${source} is a forbidden runtime/bundler configuration file`
  }
  return null
}

// The installed name of the built dashboard UI (manifest dashboard.pages.ui):
// one self-contained HTML file the frozen page server serves via
// OPEN_BOT_PAGE_UI. Legacy local checkouts import HTML under bun --hot.
export const PLUGIN_UI_FILE_NAME = "ui.html"

const MAX_UI_BUNDLE_BYTES = 32 * 1024 * 1024
const UI_BUILD_TIMEOUT_MS = 120_000

// Some legacy plugins ship a second project for a rendering engine. Its
// renamed metadata belongs in the installed payload, never in a build tree.
// Limit this to sibling projects of a verified, pre-versioning dashboard.
function legacyEngineMetadata(
  manifest: PluginManifest | undefined,
  files: PluginFile[],
  pageEntry?: string | null,
  uiSource?: string | null,
) {
  const sources = new Set<string>()
  const pages = manifest?.dashboard?.pages
  if (
    !pages ||
    manifest?.compatibility ||
    pages.uiRuntime ||
    !pageEntry ||
    pages.entry !== pageEntry ||
    !uiSource ||
    pages.ui !== uiSource
  )
    return sources
  const server = files.find((file) => file.name === pageEntry)
  if (!server) return sources
  for (const file of files) {
    const match = /^([a-zA-Z0-9_-]+)\/(package\.json|tsconfig\.json)$/.exec(
      file.source,
    )
    if (!match || match[1]?.toLowerCase() === "node_modules") continue
    const directory = match[1] + "/"
    if (
      file.name.endsWith("-" + match[2]) &&
      !server.source.startsWith(directory) &&
      !uiSource.startsWith(directory)
    )
      sources.add(file.source)
  }
  return sources
}

// Extracts the manifest-declared files from the unpacked release tarball.
// The tarball has a single GitHub root directory; sources are repo-relative
// below it. Payload files must be text (scripts, configs, small assets).
// With `uiSource` (manifest dashboard.pages.ui), the same unpack also runs
// `bun build --compile --target=browser` on the frontend entry and appends
// the single-file HTML bundle as PLUGIN_UI_FILE_NAME — the frozen install
// then needs no relative file structure at all.
export type ExtractPluginOptions = {
  restoreMarketplacePayload?: boolean
  reactPin?: string
  expectedManifest?: PluginManifest
  requireManifestMatch?: boolean
  includeConfigGuide?: boolean
  configGuideSha256?: string | null
}

// A refusal says which of the three it is and the way out. The one difference
// an archive may carry is the author the marketplace resolves on its stored
// copy (`archiveManifestVerdict`); every other is a tag that is not the
// reviewed manifest, or a manifest this control plane's validator refuses —
// a plane older than the marketplace refuses what the marketplace accepted.
// Until this named them, all three read "does not match the reviewed
// marketplace manifest", and three approved plugins were reported broken.
function manifestMismatchError(
  verdict: Extract<ArchiveManifestVerdict, { ok: false }>,
): HttpError {
  const issue = verdict.issues[0]
  const issueText = issue
    ? `${issue.path}: ${issue.message}`
    : "the manifest is not valid"
  if (verdict.reason === "content_differs") {
    const field =
      verdict.path === "author" ? "the author" : `\`${verdict.path}\``
    const detail =
      verdict.archive === verdict.expected
        ? `${field} differs between the tag and the reviewed manifest`
        : `${field} is ${verdict.archive} on the tag and ${verdict.expected} in the reviewed manifest`
    return new HttpError(
      409,
      `Plugin archive manifest does not match the reviewed marketplace manifest: ${detail}`,
      "artifact_manifest_mismatch",
      {
        reason: verdict.reason,
        path: verdict.path,
        archive: verdict.archive,
        expected: verdict.expected,
        next: [
          "the tag's open-bot.plugin.json is not the manifest the review approved — the publisher publishes the tag's content again (ob-plugin publish, from the tag's checkout)",
          "a local install (ob-plugin install --path) is not bound to the marketplace copy and is not affected",
        ],
      },
    )
  }
  const side =
    verdict.reason === "archive_invalid"
      ? "Plugin archive manifest"
      : "Reviewed marketplace manifest"
  return new HttpError(
    409,
    `${side} is not valid on this control plane (${issueText})`,
    "artifact_manifest_mismatch",
    {
      reason: verdict.reason,
      issues: verdict.issues,
      next: [
        "run bun run update on this instance: a control plane older than the marketplace refuses manifest fields the marketplace accepted",
        ...(verdict.reason === "archive_invalid"
          ? [
              "if this control plane is current, the tag carries a field the reviewed manifest did not — the publisher fixes the tag's open-bot.plugin.json and publishes a new version",
            ]
          : []),
      ],
    },
  )
}

function verifyManifestText(raw: string, expectedManifest: PluginManifest) {
  if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_FILE_BYTES) {
    throw new HttpError(
      409,
      "Plugin archive open-bot.plugin.json exceeds the 1 MiB limit",
      "artifact_manifest_mismatch",
    )
  }
  const verdict = archiveManifestVerdict(raw, expectedManifest)
  if (!verdict.ok) throw manifestMismatchError(verdict)
}

function verifyConfigGuideBytes(
  guideBytes: Uint8Array | null,
  options?: ExtractPluginOptions,
): string | null {
  if (guideBytes && guideBytes.byteLength > MAX_CONFIG_GUIDE_FILE_BYTES) {
    throw new HttpError(
      409,
      "Plugin archive CONFIG.md exceeds the 512 KiB limit",
      "artifact_manifest_mismatch",
    )
  }
  const expected = options?.configGuideSha256
  if (expected === null) {
    if (guideBytes !== null) {
      throw new HttpError(
        409,
        "Plugin archive includes an unreviewed CONFIG.md that was absent on the reviewed git tag",
        "artifact_manifest_mismatch",
      )
    }
    return null
  }
  if (typeof expected === "string") {
    if (!guideBytes) {
      throw new HttpError(
        409,
        "Plugin archive is missing the reviewed CONFIG.md",
        "artifact_manifest_mismatch",
      )
    }
    const actual = createHash("sha256").update(guideBytes).digest("hex")
    if (actual !== expected.toLowerCase()) {
      throw new HttpError(
        409,
        "Plugin archive CONFIG.md does not match the reviewed git tag",
        "artifact_manifest_mismatch",
      )
    }
    return new TextDecoder().decode(guideBytes)
  }
  if (options?.requireManifestMatch) {
    // Legacy github_release locator without a pinned CONFIG.md hash:
    // never inject unverified agent instructions.
    return null
  }
  return guideBytes ? new TextDecoder().decode(guideBytes) : null
}

async function spawnBounded(
  cmd: string[],
  timeoutMs: number,
  opts?: { cwd?: string; env?: Record<string, string> },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn(cmd, {
    cwd: opts?.cwd,
    env: opts?.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill("SIGKILL")
    } catch {
      // ignore
    }
  }, timeoutMs)
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { exitCode, stdout, stderr, timedOut }
  } finally {
    clearTimeout(timer)
  }
}

// Asynchronous, zip-bomb-safe, O(1)-memory streaming plugin archive extractor.
// 1. Streams the gzipped tar through `readTarStream` enforcing 1 GiB unpacked
//    ceiling, 8,192 entry cap, single root directory, no path traversal, no
//    duplicate wanted entries, and bounded entry sizes.
// 2. Verifies `open-bot.plugin.json` (canonical deep equality) and `CONFIG.md`
//    (SHA-256 pin for direct GitHub Releases) BEFORE ever touching /tmp.
// 3. When `uiSource` is absent, returns `{ files, configGuide }` in a single
//    streaming pass without unpacking anything to /tmp or blocking the loop.
// 4. When `uiSource` is present, unpacks and runs `bun build` asynchronously
//    with hard timeouts only after the streaming safety gate passes.
export async function extractPluginFilesAsync(
  tarballPath: string,
  files: PluginFile[],
  uiSource?: string | null,
  pageEntry?: string | null,
  options?: ExtractPluginOptions,
): Promise<{ files: PluginArtifactFile[]; configGuide: string | null }> {
  const wantGuide = Boolean(
    options?.includeConfigGuide || options?.configGuideSha256 !== undefined,
  )
  const wantManifest = Boolean(options?.expectedManifest)
  if (
    files.length === 0 &&
    !uiSource &&
    !options?.requireManifestMatch &&
    !wantGuide
  ) {
    return { files: [], configGuide: null }
  }

  const wanted = new Map<string, TarWanted>()
  if (wantManifest) wanted.set("open-bot.plugin.json", "bytes")
  if (wantGuide) wanted.set("CONFIG.md", "bytes")
  for (const file of files) wanted.set(file.source, "bytes")

  let rootDir: string | null = null
  let entryCount = 0
  let streamResult: Awaited<ReturnType<typeof readTarStream>>
  try {
    const gzStream = Bun.file(tarballPath)
      .stream()
      .pipeThrough(new DecompressionStream("gzip"))
    streamResult = await readTarStream(gzStream, wanted, {
      maxUnpackedBytes: MAX_EXTRACT_UNPACKED_BYTES,
      maxEntryBytes: MAX_TEXT_PAYLOAD_FILE_BYTES,
      maxTotalKeptBytes: MAX_TOTAL_TEXT_PAYLOAD_BYTES,
      exemptTotalBytesPaths: new Set(["open-bot.plugin.json", "CONFIG.md"]),
      tooLarge: "plugin artifact unpacked size exceeds 1 GiB limit",
      nameOf(rawName) {
        entryCount += 1
        if (entryCount > MAX_EXTRACT_ENTRIES) {
          throw new HttpError(
            502,
            `plugin artifact exceeds ${MAX_EXTRACT_ENTRIES} entries`,
            "artifact_layout",
          )
        }
        const cleaned = rawName.replace(/^\.\//, "")
        if (
          cleaned.startsWith("/") ||
          cleaned.includes("\0") ||
          cleaned.split("/").some((seg) => seg === "..")
        ) {
          throw new HttpError(
            502,
            "plugin artifact contains an unsafe path",
            "artifact_layout",
          )
        }
        const slash = cleaned.indexOf("/")
        if (slash <= 0) {
          // Allow the single root directory entry itself ("repo-v1" or "repo-v1/")
          if (cleaned === "" || cleaned === ".") return ""
          const candidateRoot = cleaned.replace(/\/+$/, "")
          if (!rootDir) rootDir = candidateRoot
          else if (rootDir !== candidateRoot) {
            throw new HttpError(
              502,
              "plugin artifact has an unexpected layout",
              "artifact_layout",
            )
          }
          return ""
        }
        const candidateRoot = cleaned.slice(0, slash)
        if (!rootDir) rootDir = candidateRoot
        else if (rootDir !== candidateRoot) {
          throw new HttpError(
            502,
            "plugin artifact has an unexpected layout",
            "artifact_layout",
          )
        }
        return cleaned.slice(slash + 1)
      },
    })
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(
      502,
      error instanceof Error && error.message.includes("1 GiB")
        ? error.message
        : "could not unpack the plugin artifact",
      "artifact_unpack",
    )
  }

  if ("detail" in streamResult) {
    throw new HttpError(
      502,
      `could not unpack the plugin artifact: ${streamResult.detail}`,
      "artifact_unpack",
    )
  }
  if (streamResult.duplicated.size > 0) {
    throw new HttpError(
      409,
      `plugin artifact contains duplicate entries: ${[...streamResult.duplicated].join(", ")}`,
      "artifact_manifest_mismatch",
    )
  }

  const decoder = new TextDecoder()
  if (options?.expectedManifest) {
    const manifestEntry = streamResult.entries.get("open-bot.plugin.json")
    if (!manifestEntry) {
      if (options.requireManifestMatch) {
        throw new HttpError(
          409,
          "Plugin archive is missing open-bot.plugin.json — refusing unverified release asset",
          "artifact_manifest_mismatch",
        )
      }
    } else if ("oversize" in manifestEntry || !("bytes" in manifestEntry)) {
      throw new HttpError(
        409,
        "Plugin archive open-bot.plugin.json is unreadable or exceeds the size limit",
        "artifact_manifest_mismatch",
      )
    } else {
      verifyManifestText(
        decoder.decode(manifestEntry.bytes),
        options.expectedManifest,
      )
    }
  }

  let configGuide: string | null = null
  if (wantGuide) {
    const guideEntry = streamResult.entries.get("CONFIG.md")
    if (guideEntry && ("oversize" in guideEntry || !("bytes" in guideEntry))) {
      throw new HttpError(
        409,
        "Plugin archive CONFIG.md exceeds the size limit",
        "artifact_manifest_mismatch",
      )
    }
    configGuide = verifyConfigGuideBytes(
      guideEntry && "bytes" in guideEntry ? guideEntry.bytes : null,
      options,
    )
  }

  const staged = files.map((file) => {
    const entry = streamResult.entries.get(file.source)
    if (!entry) {
      throw new HttpError(
        404,
        `file ${file.source} is not in the plugin artifact`,
        "artifact_file",
      )
    }
    if ("oversize" in entry || !("bytes" in entry)) {
      const msg =
        "oversize" in entry && entry.oversize <= MAX_TEXT_PAYLOAD_FILE_BYTES
          ? `plugin text payload files exceed the ${MAX_TOTAL_TEXT_PAYLOAD_BYTES / (1024 * 1024)} MiB total limit (at ${file.source})`
          : `file ${file.source} exceeds the ${MAX_TEXT_PAYLOAD_FILE_BYTES / (1024 * 1024)} MiB text payload limit`
      throw new HttpError(400, msg, "artifact_size")
    }
    return {
      name: file.name,
      source: file.source,
      content: decoder.decode(entry.bytes),
      exec: file.exec !== false,
    }
  })

  const payloadOnly =
    options?.restoreMarketplacePayload &&
    streamResult.entries.has("open-bot.plugin.json")
      ? legacyEngineMetadata(
          options.expectedManifest,
          files,
          pageEntry,
          uiSource,
        )
      : new Set<string>()
  // V1 and V2 share the original staging code and SDK. Control prepares
  // both under Bun 1.5, then runs the pinned executable for both bundles.
  const retained = reactBuilder(options?.reactPin).binary
  const compiler = retained ?? process.execPath
  const bundledServer = pageEntry
    ? await buildPluginPageServerAsync(
        staged.filter((file) => !payloadOnly.has(file.source)),
        pageEntry,
        compiler,
      )
    : null
  const resolved: PluginArtifactFile[] = staged.map((item) => ({
    name: item.name,
    content:
      bundledServer !== null && item.name === pageEntry
        ? bundledServer.content
        : item.content,
    exec: item.exec,
    ...(bundledServer !== null &&
    item.name === pageEntry &&
    bundledServer.usesPluginServer
      ? { usesPluginServer: true }
      : {}),
  }))

  if (
    uiSource &&
    options?.expectedManifest?.dashboard?.pages?.uiRuntime === "react-v1"
  ) {
    try {
      const job = prepareReact(
        staged,
        uiSource,
        options.expectedManifest.dashboard.database,
        retained ? previousRuntimeDigest : options.reactPin,
      )
      try {
        job.cmd[0] = compiler
        const result = await spawnBounded(job.cmd, UI_BUILD_TIMEOUT_MS, {
          cwd: job.cwd,
          env: { HOME: job.cwd },
        })
        if (result.timedOut || result.exitCode !== 0)
          throw Error(
            result.timedOut
              ? "React build timed out"
              : result.stderr.slice(0, 500),
          )
        resolved.push({
          name: PLUGIN_UI_FILE_NAME,
          content: job.finish(),
          exec: false,
        })
      } finally {
        job.cleanup()
      }
    } catch (error) {
      throw new HttpError(
        400,
        "React UI build failed: " + String(error).slice(0, 500),
        "ui_build_failed",
      )
    }
  } else if (uiSource) {
    const dir = mkdtempSync(join(tmpdir(), "ob-artifact-"))
    try {
      const tar = await spawnBounded(
        [
          "tar",
          "-xzf",
          tarballPath,
          "--no-same-owner",
          "--no-same-permissions",
          "-C",
          dir,
        ],
        TAR_EXTRACT_TIMEOUT_MS,
      )
      if (tar.timedOut || tar.exitCode !== 0) {
        throw new HttpError(
          502,
          tar.timedOut
            ? "plugin artifact extraction timed out"
            : "could not unpack the plugin artifact",
          "artifact_unpack",
        )
      }
      const entries = readdirSync(dir)
      const rootName = entries[0]
      if (entries.length !== 1 || !rootName) {
        throw new HttpError(
          502,
          "plugin artifact has an unexpected layout",
          "artifact_layout",
        )
      }
      const root = join(dir, rootName)
      if (lstatSync(root).isSymbolicLink() || !statSync(root).isDirectory()) {
        throw new HttpError(
          502,
          "plugin artifact has an unexpected layout",
          "artifact_layout",
        )
      }
      for (const source of payloadOnly) {
        const path = join(root, source)
        if (realpathSync(path) !== join(realpathSync(root), source)) {
          throw new HttpError(
            400,
            "Invalid engine metadata path",
            "artifact_layout",
          )
        }
        rmSync(path)
      }
      resolved.push(await buildPluginUiAsync(root, uiSource))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  return { files: resolved, configGuide }
}

export function extractPluginFiles(
  tarballPath: string,
  files: PluginFile[],
  uiSource?: string | null,
  pageEntry?: string | null,
  options?: ExtractPluginOptions,
): PluginArtifactFile[] {
  if (files.length === 0 && !uiSource && !options?.requireManifestMatch) {
    return []
  }
  const dir = mkdtempSync(join(tmpdir(), "ob-artifact-"))
  try {
    const tar = Bun.spawnSync(
      [
        "tar",
        "-xzf",
        tarballPath,
        "--no-same-owner",
        "--no-same-permissions",
        "-C",
        dir,
      ],
      { timeout: TAR_EXTRACT_TIMEOUT_MS },
    )
    if (tar.exitCode !== 0) {
      throw new HttpError(
        502,
        "could not unpack the plugin artifact",
        "artifact_unpack",
      )
    }
    const entries = readdirSync(dir)
    const rootName = entries[0]
    if (entries.length !== 1 || !rootName) {
      throw new HttpError(
        502,
        "plugin artifact has an unexpected layout",
        "artifact_layout",
      )
    }
    const root = join(dir, rootName)
    if (lstatSync(root).isSymbolicLink() || !statSync(root).isDirectory()) {
      throw new HttpError(
        502,
        "plugin artifact has an unexpected layout",
        "artifact_layout",
      )
    }
    const realRoot = realpathSync(root)
    if (options?.expectedManifest) {
      const manifestPath = join(root, "open-bot.plugin.json")
      const hasManifest = existsSync(manifestPath)
      if (!hasManifest) {
        if (options.requireManifestMatch) {
          throw new HttpError(
            409,
            "Plugin archive is missing open-bot.plugin.json — refusing unverified release asset",
            "artifact_manifest_mismatch",
          )
        }
      } else {
        const st = statSync(manifestPath)
        if (
          lstatSync(manifestPath).isSymbolicLink() ||
          !st.isFile() ||
          !realpathSync(manifestPath).startsWith(`${realRoot}/`)
        ) {
          throw new HttpError(
            409,
            "Plugin archive open-bot.plugin.json is not a regular file",
            "artifact_manifest_mismatch",
          )
        }
        if (st.size > MAX_MANIFEST_FILE_BYTES) {
          throw new HttpError(
            409,
            "Plugin archive open-bot.plugin.json exceeds the 1 MiB limit",
            "artifact_manifest_mismatch",
          )
        }
        verifyManifestText(
          readFileSync(manifestPath, "utf8"),
          options.expectedManifest,
        )
      }
    }
    if (options?.configGuideSha256 !== undefined) {
      const guidePath = join(root, "CONFIG.md")
      let guideBytes: Uint8Array | null = null
      if (existsSync(guidePath)) {
        const st = statSync(guidePath)
        if (
          lstatSync(guidePath).isSymbolicLink() ||
          !st.isFile() ||
          !realpathSync(guidePath).startsWith(`${realRoot}/`) ||
          st.size > MAX_CONFIG_GUIDE_FILE_BYTES
        ) {
          throw new HttpError(
            409,
            "Plugin archive CONFIG.md is invalid or exceeds the 512 KiB limit",
            "artifact_manifest_mismatch",
          )
        }
        guideBytes = readFileSync(guidePath)
      }
      verifyConfigGuideBytes(guideBytes, options)
    }
    if (files.length === 0 && !uiSource) return []
    const staged = files.map((file) => {
      const source = join(root, file.source)
      if (
        !source.startsWith(`${root}/`) ||
        !existsSync(source) ||
        lstatSync(source).isSymbolicLink()
      ) {
        throw new HttpError(
          404,
          `file ${file.source} is not in the plugin artifact`,
          "artifact_file",
        )
      }
      const st = statSync(source)
      if (!st.isFile() || !realpathSync(source).startsWith(`${realRoot}/`)) {
        throw new HttpError(
          404,
          `file ${file.source} is not in the plugin artifact`,
          "artifact_file",
        )
      }
      if (st.size > MAX_TEXT_PAYLOAD_FILE_BYTES) {
        throw new HttpError(
          400,
          `file ${file.source} exceeds the 32 MiB text payload limit`,
          "artifact_size",
        )
      }
      return {
        name: file.name,
        source: file.source,
        content: readFileSync(source, "utf8"),
        exec: file.exec !== false,
      }
    })
    const bundledServer = pageEntry
      ? buildPluginPageServer(staged, pageEntry)
      : null
    const resolved: PluginArtifactFile[] = staged.map((item) => ({
      name: item.name,
      content:
        bundledServer !== null && item.name === pageEntry
          ? bundledServer.content
          : item.content,
      exec: item.exec,
      ...(bundledServer !== null &&
      item.name === pageEntry &&
      bundledServer.usesPluginServer
        ? { usesPluginServer: true }
        : {}),
    }))
    if (
      uiSource &&
      options?.expectedManifest?.dashboard?.pages?.uiRuntime === "react-v1"
    ) {
      try {
        resolved.push({
          name: PLUGIN_UI_FILE_NAME,
          content: buildReact(
            staged,
            uiSource,
            options.expectedManifest.dashboard.database,
            options.reactPin,
          ),
          exec: false,
        })
      } catch (error) {
        throw new HttpError(
          400,
          "React UI build failed: " + String(error).slice(0, 500),
          "ui_build_failed",
        )
      }
    } else if (uiSource) resolved.push(buildPluginUi(root, uiSource))
    return resolved
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export type BuiltPluginPageServer = {
  content: string
  usesPluginServer: boolean
}

// Bundles a frozen plugin's page-server entry (and any relative modules it
// imports from declared `files[]`) into a single self-contained JS module so
// flat `/usr/local/bin/ob-plugin-<id>-<name>` installs never fail to resolve
// relative imports (#384). Stages ONLY declared `files[]` so unreviewed repo
// files can never be smuggled into the bundle, blocks runtime/bundler config
// shadowing (tsconfig.json, jsconfig.json, bunfig.toml, .bunfig.toml,
// package.json, node_modules), and verifies metafile inputs + imports.
function verifyPageServerBuildOutput(
  outFile: string,
  metaFile: string,
  declaredSources: Set<string>,
): BuiltPluginPageServer {
  if (!existsSync(outFile) || !existsSync(metaFile)) {
    throw new HttpError(
      502,
      "the dashboard page server build produced no output",
      "page_build_failed",
    )
  }
  let usesPluginServer = false
  try {
    const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
      inputs?: Record<
        string,
        { imports?: { path?: string; external?: boolean }[] }
      >
    }
    for (const [inputKey, info] of Object.entries(meta.inputs ?? {})) {
      const normalizedKey = inputKey.replace(/\\/g, "/").replace(/^\.\//, "")
      if (
        !normalizedKey.startsWith("src/") ||
        !declaredSources.has(normalizedKey)
      ) {
        throw new HttpError(
          400,
          `page server build referenced undeclared input: ${normalizedKey}`,
          "page_build_failed",
        )
      }
      for (const imp of info?.imports ?? []) {
        const p = imp.path ?? ""
        if (p.startsWith("@open-bot/plugin-server/")) {
          throw new HttpError(
            400,
            `subpath import "${p}" from @open-bot/plugin-server is forbidden`,
            "page_build_failed",
          )
        }
        if (p === "@open-bot/plugin-server" && imp.external === true) {
          usesPluginServer = true
        }
      }
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(
      502,
      "could not verify page server build metadata",
      "page_build_failed",
    )
  }
  if (statSync(outFile).size > MAX_UI_BUNDLE_BYTES) {
    throw new HttpError(
      400,
      `the dashboard page server bundle is larger than ${MAX_UI_BUNDLE_BYTES} bytes`,
      "page_build_size",
    )
  }
  const content = readFileSync(outFile, "utf8")
  if (content.length === 0) {
    throw new HttpError(
      502,
      "the dashboard page server build produced an empty file",
      "page_build_failed",
    )
  }
  if (Buffer.byteLength(content) > MAX_UI_BUNDLE_BYTES) {
    throw new HttpError(
      400,
      `the dashboard page server bundle is larger than ${MAX_UI_BUNDLE_BYTES} bytes`,
      "page_build_size",
    )
  }
  return { content, usesPluginServer }
}

async function buildPluginPageServerAsync(
  files: { name: string; source: string; content: string; exec?: boolean }[],
  entryName: string,
  compiler: string,
): Promise<BuiltPluginPageServer> {
  const entry = files.find((f) => f.name === entryName)
  if (!entry) {
    throw new HttpError(
      404,
      `dashboard.pages.entry "${entryName}" is not declared in files[]`,
      "artifact_file",
    )
  }
  for (const file of files) {
    const issue = forbiddenPageBuildSource(file.source)
    if (issue) {
      throw new HttpError(400, issue, "page_build_failed")
    }
  }
  const stage = mkdtempSync(join(tmpdir(), "ob-page-build-"))
  try {
    const srcRoot = join(stage, "src")
    mkdirSync(srcRoot, { recursive: true })
    const declaredSources = new Set<string>()
    for (const file of files) {
      const dest = join(srcRoot, file.source)
      if (!dest.startsWith(`${srcRoot}/`)) {
        throw new HttpError(
          400,
          `invalid file source path: ${file.source}`,
          "page_build_failed",
        )
      }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.content, "utf8")
      declaredSources.add(
        `src/${file.source.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")}`,
      )
    }
    const emptyTsconfig = join(stage, "empty-tsconfig.json")
    const emptyBunfig = join(stage, "empty-bunfig.toml")
    const metaFile = join(stage, "meta.json")
    writeFileSync(emptyTsconfig, "{}\n", "utf8")
    writeFileSync(emptyBunfig, "\n", "utf8")
    const stagedEntry = join(srcRoot, entry.source)
    const outFile = join(stage, "out.js")
    const build = await spawnBounded(
      [
        compiler,
        "build",
        "--target=bun",
        "--packages=external",
        "--external=@open-bot/plugin-server",
        "--external=*.html",
        "--no-macros",
        "--no-env-file",
        "--no-install",
        `--config=${emptyBunfig}`,
        `--tsconfig-override=${emptyTsconfig}`,
        `--metafile=${metaFile}`,
        stagedEntry,
        "--outfile",
        outFile,
      ],
      UI_BUILD_TIMEOUT_MS,
      { cwd: stage, env: { HOME: stage } },
    )
    if (build.timedOut || build.exitCode !== 0) {
      const detail = build.timedOut
        ? "build timed out"
        : build.stderr.trim() || build.stdout.trim()
      throw new HttpError(
        400,
        `could not bundle dashboard page server (${entry.source}): ${detail.slice(0, 400)}`,
        "page_build_failed",
      )
    }
    return verifyPageServerBuildOutput(outFile, metaFile, declaredSources)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

export function buildPluginPageServer(
  files: { name: string; source: string; content: string; exec?: boolean }[],
  entryName: string,
): BuiltPluginPageServer {
  const entry = files.find((f) => f.name === entryName)
  if (!entry) {
    throw new HttpError(
      404,
      `dashboard.pages.entry "${entryName}" is not declared in files[]`,
      "artifact_file",
    )
  }
  for (const file of files) {
    const issue = forbiddenPageBuildSource(file.source)
    if (issue) {
      throw new HttpError(400, issue, "page_build_failed")
    }
  }
  const stage = mkdtempSync(join(tmpdir(), "ob-page-build-"))
  try {
    const srcRoot = join(stage, "src")
    mkdirSync(srcRoot, { recursive: true })
    const declaredSources = new Set<string>()
    for (const file of files) {
      const dest = join(srcRoot, file.source)
      if (!dest.startsWith(`${srcRoot}/`)) {
        throw new HttpError(
          400,
          `invalid file source path: ${file.source}`,
          "page_build_failed",
        )
      }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.content, "utf8")
      declaredSources.add(
        `src/${file.source.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")}`,
      )
    }
    const emptyTsconfig = join(stage, "empty-tsconfig.json")
    const emptyBunfig = join(stage, "empty-bunfig.toml")
    const metaFile = join(stage, "meta.json")
    writeFileSync(emptyTsconfig, "{}\n", "utf8")
    writeFileSync(emptyBunfig, "\n", "utf8")

    const stagedEntry = join(srcRoot, entry.source)
    const outFile = join(stage, "out.js")
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--target=bun",
        "--packages=external",
        "--external=@open-bot/plugin-server",
        "--external=*.html",
        "--no-macros",
        "--no-env-file",
        "--no-install",
        `--config=${emptyBunfig}`,
        `--tsconfig-override=${emptyTsconfig}`,
        `--metafile=${metaFile}`,
        stagedEntry,
        "--outfile",
        outFile,
      ],
      {
        cwd: stage,
        env: { HOME: stage },
        timeout: UI_BUILD_TIMEOUT_MS,
      },
    )
    if (build.exitCode !== 0) {
      const detail =
        build.stderr.toString().trim() || build.stdout.toString().trim()
      throw new HttpError(
        400,
        `could not bundle dashboard page server (${entry.source}): ${detail.slice(0, 400)}`,
        "page_build_failed",
      )
    }
    if (!existsSync(outFile) || !existsSync(metaFile)) {
      throw new HttpError(
        502,
        "the dashboard page server build produced no output",
        "page_build_failed",
      )
    }
    let usesPluginServer = false
    try {
      const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
        inputs?: Record<
          string,
          { imports?: { path?: string; external?: boolean }[] }
        >
      }
      for (const [inputKey, info] of Object.entries(meta.inputs ?? {})) {
        const normalizedKey = inputKey.replace(/\\/g, "/").replace(/^\.\//, "")
        if (!normalizedKey.startsWith("src/") || !declaredSources.has(normalizedKey)) {
          throw new HttpError(
            400,
            `page server build referenced undeclared input: ${normalizedKey}`,
            "page_build_failed",
          )
        }
        for (const imp of info?.imports ?? []) {
          const p = imp.path ?? ""
          if (p.startsWith("@open-bot/plugin-server/")) {
            throw new HttpError(
              400,
              `subpath import "${p}" from @open-bot/plugin-server is forbidden`,
              "page_build_failed",
            )
          }
          if (p === "@open-bot/plugin-server" && imp.external === true) {
            usesPluginServer = true
          }
        }
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(
        502,
        "could not verify page server build metadata",
        "page_build_failed",
      )
    }
    const content = readFileSync(outFile, "utf8")
    if (content.length === 0) {
      throw new HttpError(
        502,
        "the dashboard page server build produced an empty file",
        "page_build_failed",
      )
    }
    if (Buffer.byteLength(content) > MAX_UI_BUNDLE_BYTES) {
      throw new HttpError(
        400,
        `the dashboard page server bundle is larger than ${MAX_UI_BUNDLE_BYTES} bytes`,
        "page_build_size",
      )
    }
    return { content, usesPluginServer }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

// Bun's HTML bundler emits <script src>-derived code as deferred
// <script type="module"> blocks while inline classic scripts stay in place —
// and deferred modules always execute after every classic script, no matter
// where each tag sits. Page code that consumes vendor globals (the classic
// <script src> library pattern) would therefore run before its dependencies.
// When both kinds exist, rewrite the classic inline bodies into one module
// script placed after the last module script: deferred scripts execute in
// document order, restoring "vendors first, then page code". Classic
// top-level var/function declarations stay shared across the merged body;
// non-executable typed scripts (importmap, application/json, ...) and
// external URL scripts are left untouched.
export function fixUiScriptOrder(html: string): string {
  const scriptRe = /<script\b[^>]*\/>|<script\b[^>]*>([\s\S]*?)<\/script>/gi
  const openRe = /<script\b[^>]*>?/i
  type Block = {
    start: number
    end: number
    kind: "module" | "classic" | "skip"
    body: string
  }
  const blocks: Block[] = []
  for (const match of html.matchAll(scriptRe)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    const open = openRe.exec(match[0])?.[0] ?? ""
    const src = /\ssrc\s*=/i.test(open)
    const type =
      /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
        .exec(open)
        ?.slice(1)
        .find((part) => part !== undefined)
        ?.toLowerCase() ?? ""
    const body = match[1] ?? ""
    let kind: Block["kind"] = "skip"
    if (!src && (type === "" || type === "text/javascript")) {
      kind = body.trim() === "" ? "skip" : "classic"
    } else if (!src && type === "module" && body.trim() !== "") {
      kind = "module"
    }
    blocks.push({ start, end, kind, body })
  }
  const classics = blocks.filter((block) => block.kind === "classic")
  const modules = blocks.filter((block) => block.kind === "module")
  if (classics.length === 0 || modules.length === 0) return html
  // Rebuild the document without the classic inline blocks, tracking where
  // the last module script ends — the insertion point for the merged body.
  let out = ""
  let insertAt = -1
  let cursor = 0
  for (const block of blocks) {
    if (block.kind === "classic") {
      out += html.slice(cursor, block.start)
      cursor = block.end
      continue
    }
    out += html.slice(cursor, block.end)
    cursor = block.end
    if (block.kind === "module") insertAt = out.length
  }
  out += html.slice(cursor)
  const merged =
    `<script type="module">` +
    classics.map((block) => block.body).join("\n;\n") +
    `</script>`
  return out.slice(0, insertAt) + merged + out.slice(insertAt)
}

// Bundles one frontend entry (inside the unpacked artifact root) into a
// single self-contained HTML file. Bun inlines every script/stylesheet/asset
// the entry references by relative path; external URLs stay untouched. The
// build is static (no code runs), so untrusted frontend sources are safe to
// bundle — the same property the security review relies on reading them.
async function buildPluginUiAsync(
  root: string,
  uiSource: string,
): Promise<PluginArtifactFile> {
  const realRoot = realpathSync(root)
  const entry = join(root, uiSource)
  if (
    !entry.startsWith(`${root}/`) ||
    !existsSync(entry) ||
    lstatSync(entry).isSymbolicLink() ||
    !statSync(entry).isFile() ||
    !realpathSync(entry).startsWith(`${realRoot}/`)
  ) {
    throw new HttpError(
      404,
      `file ${uiSource} is not in the plugin artifact`,
      "artifact_file",
    )
  }
  const out = mkdtempSync(join(tmpdir(), "ob-ui-build-"))
  try {
    const emptyTsconfig = join(out, "empty-tsconfig.json")
    const emptyBunfig = join(out, "empty-bunfig.toml")
    const metaFile = join(out, "meta.json")
    writeFileSync(emptyTsconfig, "{}\n", "utf8")
    writeFileSync(emptyBunfig, "\n", "utf8")
    const build = await spawnBounded(
      [
        process.execPath,
        "build",
        "--compile",
        "--target=browser",
        "--no-install",
        "--no-macros",
        "--no-env-file",
        `--config=${emptyBunfig}`,
        `--tsconfig-override=${emptyTsconfig}`,
        `--metafile=${metaFile}`,
        entry,
        "--outdir",
        out,
      ],
      UI_BUILD_TIMEOUT_MS,
      { cwd: out, env: { HOME: out } },
    )
    if (build.timedOut || build.exitCode !== 0) {
      const detail = build.timedOut
        ? "build timed out"
        : build.stderr.trim() || build.stdout.trim()
      throw new HttpError(
        400,
        `could not build the dashboard UI (${uiSource}): ${detail.slice(0, 400)}`,
        "ui_build_failed",
      )
    }
    if (!existsSync(metaFile)) {
      throw new HttpError(
        502,
        `dashboard UI build did not emit metafile for ${uiSource}`,
        "ui_build_failed",
      )
    }
    let meta: { inputs?: Record<string, unknown> }
    try {
      meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
        inputs?: Record<string, unknown>
      }
    } catch {
      throw new HttpError(
        502,
        `could not parse dashboard UI build metafile for ${uiSource}`,
        "ui_build_failed",
      )
    }
    for (const inputKey of Object.keys(meta.inputs ?? {})) {
      const resolvedInput = resolve(out, inputKey)
      let realInput = ""
      try {
        if (lstatSync(resolvedInput).isSymbolicLink()) {
          throw new HttpError(
            400,
            `dashboard UI build referenced symlink outside plugin archive: ${inputKey}`,
            "ui_build_failed",
          )
        }
        realInput = realpathSync(resolvedInput)
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(
          400,
          `dashboard UI build referenced unreadable input: ${inputKey}`,
          "ui_build_failed",
        )
      }
      if (!realInput.startsWith(`${realRoot}/`) && realInput !== realRoot) {
        throw new HttpError(
          400,
          `dashboard UI build referenced file outside plugin archive: ${inputKey}`,
          "ui_build_failed",
        )
      }
    }
    const produced = readdirSync(out).filter((name) => name.endsWith(".html"))
    if (produced.length !== 1) {
      throw new HttpError(
        502,
        `the dashboard UI build produced ${produced.length} HTML files`,
        "ui_build_failed",
      )
    }
    const outPath = join(out, produced[0]!)
    if (statSync(outPath).size > MAX_UI_BUNDLE_BYTES) {
      throw new HttpError(
        400,
        `dashboard UI bundle exceeds the ${MAX_UI_BUNDLE_BYTES / (1024 * 1024)} MiB limit`,
        "ui_build_size",
      )
    }
    const built = readFileSync(outPath, "utf8")
    const content = fixUiScriptOrder(built)
    if (content.length === 0) {
      throw new HttpError(
        502,
        `dashboard UI build produced an empty bundle for ${uiSource}`,
        "ui_build_failed",
      )
    }
    if (Buffer.byteLength(content, "utf8") > MAX_UI_BUNDLE_BYTES) {
      throw new HttpError(
        400,
        `dashboard UI bundle exceeds the ${MAX_UI_BUNDLE_BYTES / (1024 * 1024)} MiB limit`,
        "ui_build_size",
      )
    }
    return { name: PLUGIN_UI_FILE_NAME, content, exec: false }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

function buildPluginUi(root: string, uiSource: string): PluginArtifactFile {
  const realRoot = realpathSync(root)
  const entry = join(root, uiSource)
  if (
    !entry.startsWith(`${root}/`) ||
    !existsSync(entry) ||
    lstatSync(entry).isSymbolicLink() ||
    !statSync(entry).isFile() ||
    !realpathSync(entry).startsWith(`${realRoot}/`)
  ) {
    throw new HttpError(
      404,
      `file ${uiSource} is not in the plugin artifact`,
      "artifact_file",
    )
  }
  const out = mkdtempSync(join(tmpdir(), "ob-ui-build-"))
  try {
    const emptyTsconfig = join(out, "empty-tsconfig.json")
    const emptyBunfig = join(out, "empty-bunfig.toml")
    const metaFile = join(out, "meta.json")
    writeFileSync(emptyTsconfig, "{}\n", "utf8")
    writeFileSync(emptyBunfig, "\n", "utf8")
    // process.execPath is the control container's own bun — no PATH lookup.
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--target=browser",
        "--no-install",
        "--no-macros",
        "--no-env-file",
        `--config=${emptyBunfig}`,
        `--tsconfig-override=${emptyTsconfig}`,
        `--metafile=${metaFile}`,
        entry,
        "--outdir",
        out,
      ],
      { cwd: out, env: { HOME: out }, timeout: UI_BUILD_TIMEOUT_MS },
    )
    if (build.exitCode !== 0) {
      const detail =
        build.stderr.toString().trim() || build.stdout.toString().trim()
      throw new HttpError(
        400,
        `could not build the dashboard UI (${uiSource}): ${detail.slice(0, 400)}`,
        "ui_build_failed",
      )
    }
    if (!existsSync(metaFile)) {
      throw new HttpError(
        502,
        `dashboard UI build did not emit metafile for ${uiSource}`,
        "ui_build_failed",
      )
    }
    let meta: { inputs?: Record<string, unknown> }
    try {
      meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
        inputs?: Record<string, unknown>
      }
    } catch {
      throw new HttpError(
        502,
        `could not parse dashboard UI build metafile for ${uiSource}`,
        "ui_build_failed",
      )
    }
    for (const inputKey of Object.keys(meta.inputs ?? {})) {
      const resolvedInput = resolve(out, inputKey)
      let realInput = ""
      try {
        if (lstatSync(resolvedInput).isSymbolicLink()) {
          throw new HttpError(
            400,
            `dashboard UI build referenced symlink outside plugin archive: ${inputKey}`,
            "ui_build_failed",
          )
        }
        realInput = realpathSync(resolvedInput)
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(
          400,
          `dashboard UI build referenced unreadable input: ${inputKey}`,
          "ui_build_failed",
        )
      }
      if (!realInput.startsWith(`${realRoot}/`) && realInput !== realRoot) {
        throw new HttpError(
          400,
          `dashboard UI build referenced file outside plugin archive: ${inputKey}`,
          "ui_build_failed",
        )
      }
    }
    const produced = readdirSync(out).filter((name) => name.endsWith(".html"))
    if (produced.length !== 1) {
      throw new HttpError(
        502,
        `the dashboard UI build produced ${produced.length} HTML files`,
        "ui_build_failed",
      )
    }
    const built = readFileSync(join(out, produced[0]), "utf8")
    const content = fixUiScriptOrder(built)
    if (content.length === 0) {
      throw new HttpError(
        502,
        "the dashboard UI build produced an empty file",
        "ui_build_failed",
      )
    }
    if (Buffer.byteLength(content) > MAX_UI_BUNDLE_BYTES) {
      throw new HttpError(
        400,
        `the dashboard UI bundle is larger than ${MAX_UI_BUNDLE_BYTES} bytes — inline fewer or smaller assets`,
        "ui_build_size",
      )
    }
    return { name: PLUGIN_UI_FILE_NAME, content, exec: false }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}
