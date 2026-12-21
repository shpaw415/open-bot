// Offline rehearsal only. Never fetch, extract, import or run publisher code.
import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import {
  firstManifestDifference,
  readTarStream,
  reviewedWorkerManifest,
  REVIEW_MANIFEST_CHARS,
  REVIEW_PAYLOAD_FILE_CHARS,
  workerMarketplace,
  workerPermissionSummary,
} from "../packages/plugin-kit/src/index"
import { checkWorkerModule } from "../packages/plugin-kit/src/worker-module"

const MAX_ARCHIVE = 4 * 1024 * 1024
const manifestFile = "open-bot.plugin.json"
const digest = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex")
const invalid = () => new Error("Worker release verification failed")

export async function inspectWorkerArchive(
  submitted: unknown,
  archive: Uint8Array,
) {
  const manifest = reviewedWorkerManifest(submitted)
  const source = manifest?.files?.[0]?.source
  if (
    !manifest?.worker ||
    !source ||
    !archive.length ||
    archive.length > MAX_ARCHIVE
  )
    throw invalid()
  const frozen = Uint8Array.from(archive)
  let root: string | undefined
  const read = await readTarStream(
    new Blob([frozen]).stream().pipeThrough(new DecompressionStream("gzip")),
    new Map([
      [manifestFile, "bytes"],
      [source, "bytes"],
    ]),
    {
      maxUnpackedBytes: 16 * 1024 * 1024,
      tooLarge: "Archive too large",
      maxEntryBytes:
        4 * Math.max(REVIEW_MANIFEST_CHARS, REVIEW_PAYLOAD_FILE_CHARS),
      strictUstar: true,
      nameOf(name) {
        const [dir, ...parts] = name.replace(/\/$/, "").split("/")
        if (
          !dir ||
          dir === "." ||
          dir === ".." ||
          name.includes("\\") ||
          parts.some((p) => !p || p === "." || p === "..")
        )
          throw invalid()
        root ??= dir
        if (root !== dir || (!parts.length && !name.endsWith("/")))
          throw invalid()
        return parts.join("/")
      },
    },
  )
  if ("detail" in read || read.duplicated.size) throw invalid()
  const entry = read.entries.get(source),
    tag = read.entries.get(manifestFile)
  if (!entry || !("bytes" in entry) || !tag || !("bytes" in tag))
    throw invalid()
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(tag.bytes)
  if (raw.length > REVIEW_MANIFEST_CHARS) throw invalid()
  const archived = reviewedWorkerManifest(JSON.parse(raw))
  if (!archived || firstManifestDifference(archived, manifest)) throw invalid()
  checkWorkerModule(source, Buffer.from(entry.bytes))
  return {
    workerReview: workerMarketplace,
    id: manifest.id,
    version: manifest.version,
    repo: manifest.repo,
    artifactSha256: digest(frozen),
    manifestSha256: digest(tag.bytes),
    entrySha256: digest(entry.bytes),
    capabilities: workerPermissionSummary(manifest.worker),
  }
}

// Compare against a *fresh* marketplace detail, including the selected row.
// Matching evidence only says that a review still covers these bytes.
export async function recheckWorkerRelease(
  prior: unknown,
  detail: unknown,
  archive: Uint8Array,
) {
  const current = detail as {
    workerReview?: typeof workerMarketplace
    plugin?: { id: string; repo: string; version: string; status: string }
    security?: { status: string }
    manifest?: unknown
    versions?: {
      version: string
      securityStatus: string
      artifactSha256: string
    }[]
  }
  if (
    firstManifestDifference(current?.workerReview, workerMarketplace) ||
    current.plugin?.status !== "approved" ||
    current.security?.status !== "pass" ||
    !Array.isArray(current.versions)
  )
    throw invalid()
  const report = await inspectWorkerArchive(current.manifest, archive)
  const rows = current.versions.filter((row) => row.version === report.version)
  if (
    current.plugin.id !== report.id ||
    current.plugin.version !== report.version ||
    current.plugin.repo !== report.repo ||
    rows.length !== 1 ||
    rows[0].securityStatus !== "pass" ||
    rows[0].artifactSha256 !== report.artifactSha256 ||
    firstManifestDifference(prior, report)
  )
    throw invalid()
  return report
}

function read(file: string, limit = MAX_ARCHIVE) {
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > limit) throw invalid()
  return readFileSync(file)
}
const json = (file: string) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read(file)))
if (import.meta.main) {
  const [mode, ...args] = Bun.argv.slice(2)
  try {
    if (mode === "inspect" && args.length === 2)
      console.log(
        JSON.stringify(
          await inspectWorkerArchive(json(args[0]), read(args[1])),
        ),
      )
    else if (mode === "recheck" && args.length === 3)
      console.log(
        JSON.stringify(
          await recheckWorkerRelease(
            json(args[0]),
            json(args[1]),
            read(args[2]),
          ),
        ),
      )
    else {
      console.error(
        "Expected inspect MANIFEST ARCHIVE or recheck REPORT DETAIL ARCHIVE",
      )
      process.exitCode = 2
    }
  } catch {
    console.error(
      "Worker review refused. Check the contract, release status, manifest and archive. Distribution remains disabled.",
    )
    process.exitCode = 1
  }
}
