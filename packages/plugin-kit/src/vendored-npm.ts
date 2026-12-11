// A `files[]` entry whose bytes are an unmodified file of a published npm
// package version (#292): `vendored: { name, version, path }`.
//
// A dashboard plugin that ships a vendor renderer (KaTeX with its fonts) or a
// diagram library outgrows the security-review windows as one file, though
// nothing in it is the author's code. What lets a reader skip those bytes is
// the registry, not the author: the bytes are provenance-checked when they
// are byte-for-byte equal to a file inside the tarball the registry
// publishes for that exact version, the tarball itself matches the
// integrity the registry lists for it, and the version has been published
// for VENDORED_MIN_AGE_DAYS. Anything else — a changed byte, a registry that
// cannot be reached, a version with no integrity or a young one — leaves the
// file an ordinary payload.
//
// This module is dependency-free and runs wherever plugin-kit runs: a
// desktop, the control plane, and the review Worker. It never throws: a
// verdict that is not `verified` is the caller's signal to apply the
// ordinary windows. The tarball is never held: it is hashed and unpacked as
// it flows, and only the bytes of the requested files are kept.

import { type HashAlgorithm, incrementalDigest } from "./incremental-hash"

export type VendoredNpmFile = {
  name: string
  version: string
  path: string
}

export const NPM_NAME_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
export const NPM_EXACT_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

// A path inside the package: relative, no `..` segment, no backslash, no
// control character. The characters a package may use are the registry's
// business; the path only has to name one file unambiguously.
export function isPackageFilePath(path: string): boolean {
  if (!path || path.length > 200 || path.includes("\\")) return false
  // C0, DEL, C1 (NEL included) and the Unicode line and paragraph
  // separators: each is a line break to some reader of a prompt or a log.
  const hasControlCharacter = Array.from(path).some((character) => {
    const code = character.charCodeAt(0)
    return (
      code < 32 ||
      (code >= 127 && code <= 159) ||
      code === 0x2028 ||
      code === 0x2029
    )
  })
  if (hasControlCharacter) return false
  if (path.startsWith("/")) return false
  const segments = path.split("/")
  return (
    segments.length <= 32 &&
    segments.every(
      (segment) => segment !== "" && segment !== "." && segment !== "..",
    )
  )
}

export function vendoredNameError(name: unknown): string | null {
  if (
    typeof name !== "string" ||
    name.length > 214 ||
    !NPM_NAME_PATTERN.test(name)
  )
    return "file.vendored.name must be an npm package name (lowercase, optionally scoped)"
  return null
}

export function vendoredVersionError(version: unknown): string | null {
  if (typeof version !== "string" || !NPM_EXACT_VERSION_PATTERN.test(version))
    return "file.vendored.version must be an exact version (1.2.3, with an optional prerelease and build) — never a range or a tag"
  return null
}

export function vendoredPathError(path: unknown): string | null {
  if (typeof path !== "string" || !isPackageFilePath(path))
    return "file.vendored.path must be a path inside the package (no leading /, no .. segment, no backslash)"
  return null
}

// The declaration's shape, for the manifest validator. Unknown keys are left
// to the unknown-field check, which names the nearest known one.
export function vendoredDeclarationError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return "file.vendored must be an object {name, version, path}"
  const { name, version, path } = value as Record<string, unknown>
  return (
    vendoredNameError(name) ??
    vendoredVersionError(version) ??
    vendoredPathError(path)
  )
}

// What may be vendored: a plain, non-executable payload asset. The page
// server, the dashboard UI entry and the config guide are the plugin's own
// code and instructions whatever their bytes say, so a manifest cannot
// exempt them.
export function vendoredEntryError(
  file: { source?: unknown; exec?: unknown; vendored?: unknown },
  manifest: { dashboard?: { pages?: { entry?: unknown; ui?: unknown } } },
): string | null {
  if (file.vendored === undefined || file.vendored === null) return null
  if (file.exec !== false)
    return "file.vendored requires exec: false — a vendored file is a plain payload asset, never an executable"
  const source = file.source
  const own = [manifest.dashboard?.pages?.entry, manifest.dashboard?.pages?.ui]
  if (
    typeof source === "string" &&
    (source === "CONFIG.md" || own.includes(source))
  )
    return `file.vendored cannot be declared on "${source}": the page server entry, the dashboard UI entry and CONFIG.md are reviewed whatever their bytes say`
  return null
}

// Two entries on one source install as one file: the second would hide
// behind the first (an executable exempt through a vendored twin).
export function duplicateFileSourceError(sources: unknown[]): string | null {
  const seen = new Set<unknown>()
  for (const source of sources) {
    if (seen.has(source))
      return `files[] lists the source "${String(source)}" twice — each source is declared once`
    seen.add(source)
  }
  return null
}

export type VendoredVerdict =
  // `transient` marks an `unavailable` that says nothing about the
  // declaration: the registry could not be asked (unreachable, a timeout) or
  // is failing (a 429, a 5xx). A caller that retries its own failures may
  // retry this one; every other reason is the author's to fix.
  | { state: "verified"; sha256: string; publishedAt: string }
  | {
      state: "mismatch"
      expectedSha256: string
      actualSha256: string
      publishedAt: string
    }
  | { state: "unavailable"; detail: string; transient?: true }

// What the verifier needs from fetch: callers inject one in tests, and the
// default is the global.
export type FetchLike = (
  input: URL | RequestInfo,
  init?: RequestInit,
) => Promise<Response>

export type VerifyVendoredOptions = {
  fetch?: FetchLike
  registry?: string
  timeoutMs?: number
  // Ends the registry requests from outside, under a caller's own budget.
  signal?: AbortSignal
  maxTarballBytes?: number
  maxUnpackedBytes?: number
  maxMetadataBytes?: number
  // The registry names the tarball host; a metadata document that points
  // anywhere else is not followed.
  allowedTarballHosts?: string[]
  // What "now" is, for the publication floor.
  now?: number
}

export const NPM_REGISTRY = "https://registry.npmjs.org"
export const VENDORED_MAX_TARBALL_BYTES = 50 * 1024 * 1024
// A small tarball can expand without limit. The largest package measured at
// the bound's choosing (monaco-editor 0.52.2: a 17.6 MiB tarball) unpacks
// to 95 MiB.
export const VENDORED_MAX_UNPACKED_BYTES = 128 * 1024 * 1024
// The registry's document for a package lists every version; the largest
// measured (typescript) is under 4 MiB.
export const VENDORED_MAX_METADATA_BYTES = 8 * 1024 * 1024
// A version published yesterday can be the author's own upload, arranged so
// that its bytes are "a published package's". Two weeks make that a
// different thing to arrange.
export const VENDORED_MIN_AGE_DAYS = 14
export const VENDORED_TIMEOUT_MS = 20_000

const DAY_MS = 86_400_000
const encoder = new TextDecoder()

function hex(bytes: Uint8Array): string {
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as BufferSource),
    ),
  )
}

function base64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const limit = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${Math.round(bytes / (1024 * 1024))} MiB`
    : `${Math.max(1, Math.round(bytes / 1024))} KiB`

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

// A status the registry fails on, as opposed to one that answers the
// question ("no such version").
function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500
}

// Why a stream stopped, for the catch that names it: a cap was passed (the
// author's to fix), the network failed (a retry's), or the bytes were not
// what they claim (the registry's, and not a retry's).
class TooLarge extends Error {}
class Unreachable extends Error {}

// The strongest integrity the registry lists that this reader verifies.
function integrityOf(integrity: string): {
  algorithm: HashAlgorithm
  expected: string
} | null {
  const tokens = integrity.split(/\s+/)
  for (const algorithm of ["SHA-512", "SHA-256", "SHA-1"] as const) {
    // `sha512-<base64>`: the algorithm's name without its hyphen.
    const prefix = `${algorithm.toLowerCase().replace("-", "")}-`
    const token = tokens.find((candidate) => candidate.startsWith(prefix))
    if (token) return { algorithm, expected: token.slice(prefix.length) }
  }
  return null
}

// The bytes of a response, read only up to a cap: the length the response
// announces is checked before anything is read, and counted again as it
// arrives (a stream may announce nothing, or less).
async function readBounded(
  response: Response,
  maxBytes: number,
  tooLarge: string,
): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel()
    throw new TooLarge(tooLarge)
  }
  if (!response.body) return new Uint8Array(await response.arrayBuffer())
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read().catch(throwUnreachable)
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new TooLarge(tooLarge)
    }
    parts.push(value)
  }
  reader.releaseLock()
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

// The network's own failure, marked so the catch that names it does not
// blame the bytes.
function throwUnreachable(error: unknown): never {
  throw new Unreachable(messageOf(error), { cause: error })
}

// The compressed tarball as it arrives: counted against its cap and fed to
// the integrity digest, never kept.
function counted(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: string,
  hash: ReturnType<typeof incrementalDigest>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let total = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read().catch(throwUnreachable)
      if (done) {
        controller.close()
        return
      }
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        controller.error(new TooLarge(tooLarge))
        return
      }
      hash.update(value)
      controller.enqueue(value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

// Reads a decompressed tar as it flows and keeps only the bytes of the
// wanted entries; everything else is dropped unread, and unpacked bytes are
// counted as they arrive. The stream is read to its end even once every
// wanted entry is held: the integrity digest covers the whole tarball.
async function readTarEntries(
  stream: ReadableStream<Uint8Array>,
  wanted: Set<string>,
  maxUnpacked: number,
  tooLarge: string,
): Promise<Map<string, Uint8Array>> {
  const reader = stream.getReader()
  const found = new Map<string, Uint8Array>()
  const chunks: Uint8Array[] = []
  let queued = 0
  let unpacked = 0
  // Waits for at least one more chunk; false when the stream ended.
  const arrive = async (): Promise<boolean> => {
    const { done, value } = await reader.read()
    if (done) return false
    unpacked += value.byteLength
    if (unpacked > maxUnpacked) {
      await reader.cancel()
      throw new TooLarge(tooLarge)
    }
    chunks.push(value)
    queued += value.byteLength
    return true
  }
  // Drops `count` bytes; false when the stream ended first.
  const drop = async (count: number): Promise<boolean> => {
    while (count > 0) {
      if (queued === 0 && !(await arrive())) return false
      const head = chunks[0]
      if (!head) return false
      const taken = Math.min(count, head.byteLength)
      if (taken === head.byteLength) chunks.shift()
      else chunks[0] = head.subarray(taken)
      queued -= taken
      count -= taken
    }
    return true
  }
  // Takes `count` bytes, filled chunk by chunk; null when the stream ended
  // first. Only a wanted entry is taken: a header, a long name, a file.
  const take = async (count: number): Promise<Uint8Array | null> => {
    const out = new Uint8Array(count)
    let offset = 0
    while (offset < count) {
      if (queued === 0 && !(await arrive())) return null
      const head = chunks[0]
      if (!head) return null
      const taken = Math.min(count - offset, head.byteLength)
      out.set(
        taken === head.byteLength ? head : head.subarray(0, taken),
        offset,
      )
      offset += taken
      if (taken === head.byteLength) chunks.shift()
      else chunks[0] = head.subarray(taken)
      queued -= taken
    }
    return out
  }

  let longName: string | null = null
  let paxPath: string | null = null
  try {
    for (;;) {
      const header = await take(512)
      if (!header) break
      let empty = true
      for (const byte of header) {
        if (byte !== 0) {
          empty = false
          break
        }
      }
      if (empty) continue
      const field = (at: number, length: number) =>
        encoder
          .decode(header.subarray(at, at + length))
          .replace(/\0[\s\S]*$/, "")
      let name = field(0, 100)
      const prefix = field(345, 155)
      if (prefix) name = `${prefix}/${name}`
      const typeflag = String.fromCharCode(header[156] ?? 0x30)
      // GNU base-256 for a size past the octal field: never met at these
      // caps, and not walked past — a tarball that uses it is refused.
      if ((header[124] ?? 0) === 0x80) break
      const size = Number.parseInt(field(124, 12).trim(), 8)
      if (!Number.isFinite(size) || size < 0) break
      const padded = Math.ceil(size / 512) * 512
      if (typeflag === "L" || typeflag === "x") {
        // The three ways a tarball spells a long file name: the name rides
        // the entry before the one it names.
        const data = await take(padded)
        if (!data) break
        const record = encoder.decode(data.subarray(0, size))
        if (typeflag === "L") longName = record.replace(/\0+$/, "")
        else {
          const path = /\d+ path=([^\n]*)\n/.exec(record)?.[1]
          if (path !== undefined) paxPath = path
        }
        continue
      }
      if (typeflag === "g") {
        if (!(await drop(padded))) break
        continue
      }
      const entryName = paxPath ?? longName ?? name
      longName = null
      paxPath = null
      if (typeflag !== "0" && typeflag !== "\0") {
        if (!(await drop(padded))) break
        continue
      }
      if (wanted.has(entryName) && !found.has(entryName)) {
        const data = await take(padded)
        if (!data) break
        found.set(entryName, data.subarray(0, size))
      } else if (!(await drop(padded))) break
    }
    return found
  } finally {
    reader.releaseLock()
  }
}

// One file asked of a package version: its path inside the package, and
// what the caller holds — the digest of the file (a control plane was sent
// one per file) or the file itself (a review holds the release's).
export type VendoredFileClaim = {
  path: string
  sha256?: string
  bytes?: Uint8Array
}

// What the registry vouched for, or did not, in one request for one package
// version: a verdict per claim, in the claim's order.
export type VendoredPackageProof = {
  name: string
  version: string
  // The registry's publication time for the version; null when it could
  // not vouch for the version at all.
  publishedAt: string | null
  files: (VendoredNpmFile & VendoredVerdict)[]
}

const DIGEST_PATTERN = /^[0-9a-fA-F]{64}$/

// The trust floor, as the words of an `unavailable`: null once the version
// is old enough.
export function publicationAgeError(
  name: string,
  version: string,
  publishedAt: number,
  now: number,
): string | null {
  const age = now - publishedAt
  if (age >= VENDORED_MIN_AGE_DAYS * DAY_MS) return null
  const days = Math.floor(age / DAY_MS)
  return `${name}@${version} was published ${
    days < 1 ? "less than a day" : `${days} day${days === 1 ? "" : "s"}`
  } ago; a vendored file must come from a version published at least ${VENDORED_MIN_AGE_DAYS} days ago`
}

// Proves, for one package version, that each claim's file is the one the
// registry publishes: the packument names the version, its tarball and its
// integrity, and says when it was published; the tarball is then streamed —
// hashed whole, unpacked without being held — and every requested path is
// read from that one pass. Never throws: anything it cannot vouch for is
// `unavailable`, with a reason that says which of them failed.
export async function verifyVendoredPackage(
  source: { name: string; version: string },
  claims: VendoredFileClaim[],
  options: VerifyVendoredOptions = {},
): Promise<VendoredPackageProof> {
  const { name, version } = source
  const named = `${name}@${version}`
  const unavailable = (detail: string, transient = false): VendoredVerdict => ({
    state: "unavailable",
    detail,
    ...(transient ? { transient: true as const } : {}),
  })
  // What each claim brings: the digest of the file its caller holds, or a
  // reason of its own that needs no registry.
  const digests = new Map<number, string>()
  const own = new Map<number, string>()
  for (const [index, claim] of claims.entries()) {
    if (!isPackageFilePath(claim.path))
      own.set(
        index,
        "file.vendored.path must be a path inside the package (no leading /, no .. segment, no backslash)",
      )
    else if (claim.bytes) digests.set(index, await sha256Hex(claim.bytes))
    else if (
      typeof claim.sha256 === "string" &&
      DIGEST_PATTERN.test(claim.sha256)
    )
      digests.set(index, claim.sha256)
    else own.set(index, "no digest of the file to compare with")
  }
  const answer = (verdicts: Map<number, VendoredVerdict>) => ({
    name,
    version,
    publishedAt: null as string | null,
    files: claims.map((claim, index): VendoredNpmFile & VendoredVerdict => {
      const problem = own.get(index)
      return {
        name,
        version,
        path: claim.path,
        ...(problem === undefined
          ? (verdicts.get(index) ??
            unavailable("the registry check did not answer"))
          : unavailable(problem)),
      }
    }),
  })
  if (digests.size === 0) return answer(new Map())

  const fetchImpl = options.fetch ?? fetch
  const registry = (options.registry ?? NPM_REGISTRY).replace(/\/+$/, "")
  const allowedHosts = new Set(
    options.allowedTarballHosts ?? [
      new URL(registry).host,
      "registry.npmjs.org",
    ],
  )
  const maxTarball = options.maxTarballBytes ?? VENDORED_MAX_TARBALL_BYTES
  const maxUnpacked = options.maxUnpackedBytes ?? VENDORED_MAX_UNPACKED_BYTES
  const maxMetadata = options.maxMetadataBytes ?? VENDORED_MAX_METADATA_BYTES
  const deadline = AbortSignal.timeout(options.timeoutMs ?? VENDORED_TIMEOUT_MS)
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline
  const everyone = (detail: string, transient = false) =>
    answer(
      new Map(
        [...digests.keys()].map((index) => [
          index,
          unavailable(detail, transient),
        ]),
      ),
    )
  // Every claim is answered alike when the package version is the problem.
  const isShape = vendoredNameError(name) ?? vendoredVersionError(version)
  if (isShape) return everyone(isShape)
  // A caller whose budget already ran out is not kept waiting.
  if (signal.aborted)
    return everyone("the check was ended before it began", true)

  let document: unknown
  try {
    const response = await fetchImpl(
      `${registry}/${encodeURIComponent(name)}`,
      { headers: { accept: "application/json" }, redirect: "error", signal },
    )
    if (!response.ok)
      return everyone(
        `the registry answered ${response.status} for ${named}`,
        isTransientStatus(response.status),
      )
    const bytes = await readBounded(
      response,
      maxMetadata,
      `the registry's document for ${name} is larger than the ${limit(maxMetadata)} limit`,
    )
    document = JSON.parse(new TextDecoder().decode(bytes))
  } catch (error) {
    if (error instanceof TooLarge) return everyone(error.message)
    if (error instanceof SyntaxError)
      return everyone(`the registry's document for ${name} is not JSON`)
    return everyone(
      `the registry could not be reached (${messageOf(error)})`,
      true,
    )
  }
  const record = document as {
    versions?: Record<
      string,
      { dist?: { tarball?: unknown; integrity?: unknown } }
    >
    time?: Record<string, unknown>
  } | null
  const dist = record?.versions?.[version]?.dist
  if (!dist)
    return everyone(`the registry lists no version ${version} for ${name}`)
  if (typeof dist.tarball !== "string" || typeof dist.integrity !== "string")
    return everyone(
      `the registry lists no tarball or no integrity for ${named}`,
    )
  const integrity = integrityOf(dist.integrity)
  if (!integrity)
    return everyone(
      `the registry lists an integrity for ${named} that this reader does not verify (${dist.integrity.slice(0, 40)})`,
    )
  // The trust floor.
  const published = record?.time?.[version]
  const publishedAt =
    typeof published === "string" ? Date.parse(published) : Number.NaN
  if (!Number.isFinite(publishedAt))
    return everyone(`the registry lists no publication time for ${named}`)
  const publishedIso = new Date(publishedAt).toISOString()
  const tooYoung = publicationAgeError(
    name,
    version,
    publishedAt,
    options.now ?? Date.now(),
  )
  if (tooYoung) return everyone(tooYoung)

  let tarballUrl: URL
  try {
    tarballUrl = new URL(dist.tarball)
  } catch {
    return everyone("the registry named a tarball URL that does not parse")
  }
  if (tarballUrl.protocol !== "https:" || !allowedHosts.has(tarballUrl.host))
    return everyone(`the tarball is not on a trusted host (${tarballUrl.host})`)

  // One pass over the tarball: hashed whole for the integrity, unpacked
  // without being held, every requested path read from it.
  const hash = incrementalDigest(integrity.algorithm)
  let entries: Map<string, Uint8Array>
  try {
    const response = await fetchImpl(tarballUrl, {
      redirect: "error",
      signal,
    }).catch(throwUnreachable)
    if (!response.ok)
      return everyone(
        `the tarball could not be fetched (${response.status})`,
        isTransientStatus(response.status),
      )
    if (!response.body) return everyone("the registry sent no tarball")
    const tooLarge = `the package's tarball is larger than the ${limit(maxTarball)} limit`
    if (Number(response.headers.get("content-length")) > maxTarball) {
      await response.body.cancel()
      return everyone(tooLarge)
    }
    const compressed = counted(response.body, maxTarball, tooLarge, hash)
    entries = await readTarEntries(
      compressed.pipeThrough(
        new DecompressionStream("gzip") as unknown as TransformStream<
          Uint8Array,
          Uint8Array
        >,
      ),
      new Set(
        claims.flatMap((claim, index) =>
          digests.has(index) ? [`package/${claim.path}`] : [],
        ),
      ),
      maxUnpacked,
      `the package's tarball unpacks to more than the ${limit(maxUnpacked)} limit`,
    )
  } catch (error) {
    if (error instanceof TooLarge) return everyone(error.message)
    if (error instanceof Unreachable)
      return everyone(
        `the tarball could not be fetched (${error.message})`,
        true,
      )
    // The decompressor refused the bytes.
    return everyone("the tarball is not valid gzip data")
  }
  if (base64(hash.digest()) !== integrity.expected)
    return everyone(
      "the tarball does not match the integrity the registry lists for it",
    )

  const verdicts = new Map<number, VendoredVerdict>()
  for (const [index, claim] of claims.entries()) {
    const publishedFile = entries.get(`package/${claim.path}`)
    if (!publishedFile) {
      verdicts.set(
        index,
        unavailable(`${claim.path} is not a file in ${named}`),
      )
      continue
    }
    const expectedSha256 = await sha256Hex(publishedFile)
    const actualSha256 = digests.get(index) ?? ""
    verdicts.set(
      index,
      expectedSha256 === actualSha256
        ? {
            state: "verified",
            sha256: expectedSha256,
            publishedAt: publishedIso,
          }
        : {
            state: "mismatch",
            expectedSha256,
            actualSha256,
            publishedAt: publishedIso,
          },
    )
  }
  return { ...answer(verdicts), publishedAt: publishedIso }
}

// The verdict without the claim's own name, version and path.
function verdictOf(
  file: (VendoredNpmFile & VendoredVerdict) | undefined,
): VendoredVerdict {
  if (!file) return { state: "unavailable", detail: "no claim was made" }
  const { name, version, path, ...verdict } = file
  void name
  void version
  void path
  return verdict as VendoredVerdict
}

// One file against a digest the caller computed — a CLI's, sent through a
// control plane. Never throws.
export async function verifyVendoredNpmDigest(
  declaration: VendoredNpmFile,
  actualSha256: string,
  options: VerifyVendoredOptions = {},
): Promise<VendoredVerdict> {
  return verdictOf(
    (
      await verifyVendoredPackage(
        declaration,
        [{ path: declaration.path, sha256: actualSha256 }],
        options,
      )
    ).files[0],
  )
}

// One file against its bytes. Never throws.
export async function verifyVendoredNpmFile(
  declaration: VendoredNpmFile,
  bytes: Uint8Array,
  options: VerifyVendoredOptions = {},
): Promise<VendoredVerdict> {
  return verdictOf(
    (
      await verifyVendoredPackage(
        declaration,
        [{ path: declaration.path, bytes }],
        options,
      )
    ).files[0],
  )
}
