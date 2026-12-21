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
// it flows, and only the digests (or bounded bytes, when asked) of the
// requested files are kept.

import { createHash } from "node:crypto"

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
  file: {
    name?: unknown
    source?: unknown
    exec?: unknown
    vendored?: unknown
  },
  manifest: { dashboard?: { pages?: { entry?: unknown; ui?: unknown } } },
): string | null {
  if (file.vendored === undefined || file.vendored === null) return null
  if (file.exec !== false)
    return "file.vendored requires exec: false — a vendored file is a plain payload asset, never an executable"
  // `dashboard.pages.entry` names a `files[].name`; `dashboard.pages.ui` is
  // a source.
  const pages = manifest.dashboard?.pages
  const isPageServer =
    typeof file.name === "string" && file.name === pages?.entry
  const source = file.source
  const refused =
    isPageServer ||
    (typeof source === "string" &&
      (source === "CONFIG.md" || source === pages?.ui))
  if (!refused) return null
  return `file.vendored cannot be declared on "${isPageServer ? file.name : source}": the page server entry, the dashboard UI entry and CONFIG.md are reviewed whatever their bytes say`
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
  // Package review only: one bounded file, delivered after integrity checks.
  onPublishedFile?: (bytes: Uint8Array) => void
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
export const VENDORED_MAX_TARBALL_BYTES = 100 * 1024 * 1024
// A small tarball can expand without limit. Large media/editor packages
// (e.g. monaco-editor, video/codec runtimes) can unpack past 128 MiB; the
// reader streams entries without holding the whole archive in memory.
export const VENDORED_MAX_UNPACKED_BYTES = 256 * 1024 * 1024
// Single published vendored file cap for shared package review.
export const VENDORED_MAX_FILE_BYTES = 16_000_000
// The registry's document for a package lists every version; the largest
// measured (typescript) is under 4 MiB.
export const VENDORED_MAX_METADATA_BYTES = 8 * 1024 * 1024
// A version published yesterday can be the author's own upload, arranged so
// that its bytes are "a published package's". Two weeks make that a
// different thing to arrange.
export const VENDORED_MIN_AGE_DAYS = 14
export const VENDORED_TIMEOUT_MS = 45_000

const DAY_MS = 86_400_000

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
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

// The network's own failure, marked so the catch that names it does not
// blame the bytes.
function throwUnreachable(error: unknown): never {
  throw new Unreachable(messageOf(error), { cause: error })
}

// The strongest integrity the registry lists that this reader verifies, as
// node's `createHash` names it: `sha512-<base64>` is the algorithm's name
// without its hyphen.
function integrityOf(integrity: string): {
  algorithm: "sha512" | "sha256" | "sha1"
  expected: string
} | null {
  const tokens = integrity.split(/\s+/)
  for (const algorithm of ["sha512", "sha256", "sha1"] as const) {
    const token = tokens.find((candidate) =>
      candidate.startsWith(`${algorithm}-`),
    )
    if (token) return { algorithm, expected: token.slice(algorithm.length + 1) }
  }
  return null
}

// A registry that sends us elsewhere is not followed, on either request.
// Workers answer a manual redirect with status 0 and the type
// "opaqueredirect" (a type their own declarations do not list); a runtime
// that exposes the status answers 3xx.
function isRedirect(response: Response): boolean {
  const type = (response as { type?: unknown }).type
  return (
    type === "opaqueredirect" ||
    response.status === 0 ||
    (response.status >= 300 && response.status < 400)
  )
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
  if (!response.body) {
    const whole = new Uint8Array(await response.arrayBuffer())
    if (whole.byteLength > maxBytes) throw new TooLarge(tooLarge)
    return whole
  }
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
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
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

// The compressed tarball as it arrives: counted against its cap and fed to
// the integrity digest, never kept.
function counted(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: string,
  hash: ReturnType<typeof createHash>,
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

// How a wanted entry is kept: its bytes (small, and read in full — an
// ordinary payload), or only its digest (hashed as its bytes stream, never
// buffered whole).
export type TarWanted = "bytes" | "digest"

export type TarEntry =
  | { bytes: Uint8Array }
  | { sha256: string }
  // A `bytes` entry past the caller's bound: how large it claims to be,
  // and nothing of it kept.
  | { oversize: number }

export type TarEntries = {
  // By wanted name.
  entries: Map<string, TarEntry>
  // Wanted names the archive lists more than once: npm and tar extract
  // last-wins, and this reader does not guess.
  duplicated: Set<string>
}

// The reader refused the archive it was given: its own verdict, never a throw.
export type TarRefused = { detail: string }

// A name, a path record or a link target rides an entry before the one it
// names; larger than this, it is not a name.
export const TAR_MAX_RECORD_BYTES = 64 * 1024

// The size field of a header: eleven octal digits and a pad, or GNU base-256
// (the leading byte's high bit). Anything else is not a size.
function tarSize(field: Uint8Array, regular: boolean): number | null {
  const first = field[0]
  if (first === undefined) return null
  if (first === 0x80 || first === 0xff) {
    // Negative sizes are not followed.
    if (first === 0xff) return null
    let value = first & 0x7f
    for (let at = 1; at < 12; at++) {
      // Past what a budget could allow, the claim is what is compared.
      if (value > Number.MAX_SAFE_INTEGER / 256) return Number.MAX_SAFE_INTEGER
      value = value * 256 + (field[at] ?? 0)
    }
    return value
  }
  // Octal: spaces may lead, digits follow, and nothing but NUL or space
  // pads the rest of the field — "100xyz" is not a size.
  let at = 0
  while (at < 12 && field[at] === 0x20) at += 1
  let value = 0
  let digits = 0
  while (at < 12) {
    const byte = field[at]
    if (byte === undefined || byte < 0x30 || byte > 0x37) break
    value = value * 8 + (byte - 0x30)
    digits += 1
    at += 1
  }
  for (; at < 12; at++) {
    const byte = field[at]
    if (byte !== 0 && byte !== 0x20) return null
  }
  // No digits at all: no size on a regular file, nothing to skip otherwise.
  if (digits === 0) return regular ? null : 0
  return value
}

// The `path` of a pax header, from records of `<length> <key>=<value>\n`.
function paxPath(records: Uint8Array): string | null {
  const decoder = new TextDecoder()
  let at = 0
  let path: string | null = null
  while (at < records.byteLength) {
    const space = records.indexOf(0x20, at)
    if (space === -1) return path
    // The record's length, in bytes: decimal digits and nothing else, and
    // it counts the length itself, the key, the value and the line feed.
    const lengthField = decoder.decode(records.subarray(at, space))
    if (!/^[1-9][0-9]*$/.test(lengthField)) return path
    const length = Number(lengthField)
    if (at + length > records.byteLength) return path
    const record = decoder.decode(records.subarray(space + 1, at + length))
    if (!record.endsWith("\n")) return path
    const equals = record.indexOf("=")
    if (equals !== -1 && record.slice(0, equals) === "path")
      path = record.slice(equals + 1, -1)
    at += length
  }
  return path
}

export type TarStreamOptions = {
  // Offline Worker review accepts a single complete ustar, with no
  // extensions, links or nonzero bytes after the terminator.
  strictUstar?: boolean
  // The unpacked bytes the archive may claim in all: an entry that would
  // take it past this is refused before anything is allocated for it.
  maxUnpackedBytes: number
  tooLarge: string
  // A `bytes` entry may claim at most this; past it only its size is kept.
  maxEntryBytes: number
  // Optional total cap across all kept `bytes` entries (excluding paths in
  // `exemptTotalBytesPaths`). Once exceeded, further `bytes` entries are
  // recorded as `{ oversize: size }` instead of buffering tens of MiB in RAM.
  maxTotalKeptBytes?: number
  exemptTotalBytesPaths?: ReadonlySet<string>
  // Optional streaming hooks invoked for `{ oversize: size }` entries with the
  // entry's exact data bytes (excluding tar padding) so callers can run O(1)
  // static/secret scans without buffering the file.
  onOversizeChunk?: (entryName: string, chunk: Uint8Array) => void
  onOversizeEnd?: (entryName: string) => void
  // What an entry is named, for matching against `wanted`: the archive's
  // own name unless a caller strips a root directory.
  nameOf?: (name: string) => string
}

// Reads a decompressed tar as it flows and keeps only what was asked for: a
// `bytes` entry, read in full under its bound, or the digest of a `digest`
// entry, hashed as its bytes stream. Everything else is dropped unread, and
// unpacked bytes are counted as they arrive. A header is never trusted: its
// size is checked against the budget that is left before anything is
// allocated, a size that does not parse is refused, and an entry listed
// twice under one wanted name is not guessed at. The stream is read to its
// end even once every wanted entry is held — an integrity digest computed
// over the compressed bytes covers the whole tarball — and every early exit
// cancels the stream it was reading. Never throws for the archive's sake: a
// refusal is returned, and only a cap passed or a stream that failed throws.
export async function readTarStream(
  stream: ReadableStream<Uint8Array>,
  wanted: Map<string, TarWanted>,
  options: TarStreamOptions,
): Promise<TarEntries | TarRefused> {
  const reader = stream.getReader()
  const entries = new Map<string, TarEntry>()
  const duplicated = new Set<string>()
  const seen = new Set<string>()
  const decoder = new TextDecoder("utf-8", { fatal: options.strictUstar })
  const nameOf = options.nameOf ?? ((name: string) => name)
  const chunks: Uint8Array[] = []
  let queued = 0
  // What the archive has delivered, and what it has claimed so far.
  let arrived = 0
  let consumed = 0
  let keptBytesTotal = 0
  let finished = false
  // Waits for at least one more chunk; false when the stream ended.
  const arrive = async (): Promise<boolean> => {
    const { done, value } = await reader.read()
    // The stream ended: nothing is left to cancel.
    if (done) {
      finished = true
      return false
    }
    arrived += value.byteLength
    if (arrived > options.maxUnpackedBytes) {
      await reader.cancel()
      throw new TooLarge(options.tooLarge)
    }
    chunks.push(value)
    queued += value.byteLength
    return true
  }
  // Drops `count` bytes; false when the stream ended first.
  const drop = async (count: number): Promise<boolean> => {
    consumed += count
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
  // Streams `count` bytes into `onChunk` without buffering the whole entry.
  const streamThrough = async (
    count: number,
    onChunk: (chunk: Uint8Array) => void,
  ): Promise<boolean> => {
    consumed += count
    while (count > 0) {
      if (queued === 0 && !(await arrive())) return false
      const head = chunks[0]
      if (!head) return false
      const taken = Math.min(count, head.byteLength)
      onChunk(taken === head.byteLength ? head : head.subarray(0, taken))
      if (taken === head.byteLength) chunks.shift()
      else chunks[0] = head.subarray(taken)
      queued -= taken
      count -= taken
    }
    return true
  }
  // Takes exactly `count` bytes into one buffer — a header, a record, or a
  // wanted entry under its bound; null when the stream ended first.
  const take = async (count: number): Promise<Uint8Array | null> => {
    consumed += count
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
  // Hashes `count` bytes as they flow; false when the stream ended first.
  const digestOf = async (count: number): Promise<string | null> => {
    consumed += count
    const hash = createHash("sha256")
    let remaining = count
    while (remaining > 0) {
      if (queued === 0 && !(await arrive())) return null
      const head = chunks[0]
      if (!head) return null
      const taken = Math.min(remaining, head.byteLength)
      hash.update(taken === head.byteLength ? head : head.subarray(0, taken))
      remaining -= taken
      if (taken === head.byteLength) chunks.shift()
      else chunks[0] = head.subarray(taken)
      queued -= taken
    }
    return hash.digest("hex")
  }
  // Drops every remaining byte in the stream (bounded by `maxUnpackedBytes`)
  // so an integrity digest computed upstream still sees the whole tarball.
  const drain = async (): Promise<void> => {
    chunks.length = 0
    queued = 0
    while (await arrive()) {
      chunks.length = 0
      queued = 0
    }
  }
  // An entry's padded data, refused unless it fits the budget that is left.
  const claim = (size: number): number | TarRefused => {
    const padded = Math.ceil(size / 512) * 512
    if (consumed + padded > options.maxUnpackedBytes)
      return { detail: options.tooLarge }
    return padded
  }
  try {
    let longName: string | null = null
    let pax: string | null = null
    let zeroBlocks = 0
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
      if (empty) {
        zeroBlocks += 1
        // Two consecutive 512-byte zero blocks mark POSIX end-of-archive:
        // stop parsing headers and drain any trailing record padding so the
        // compressed-stream integrity digest covers every byte.
        if (zeroBlocks >= 2) {
          if (options.strictUstar) {
            while (queued || (await arrive())) {
              const chunk = chunks.shift()
              if (!chunk || chunk.some((b) => b !== 0))
                return { detail: "Invalid archive padding" }
              queued -= chunk.length
            }
          } else await drain()
          break
        }
        continue
      }
      if (options.strictUstar && zeroBlocks)
        return { detail: "Incomplete archive terminator" }
      zeroBlocks = 0
      const field = (at: number, length: number) =>
        decoder
          .decode(header.subarray(at, at + length))
          .replace(/\0[\s\S]*$/, "")
      let name = field(0, 100)
      const prefix = field(345, 155)
      if (prefix) name = `${prefix}/${name}`
      const typeflag = String.fromCharCode(header[156] ?? 0x30)
      const regular = typeflag === "0" || typeflag === "\0"
      if (options.strictUstar) {
        const checksum = field(148, 8).trim()
        const sum = header.reduce(
          (n, b, i) => n + (i >= 148 && i < 156 ? 32 : b),
          0,
        )
        if (
          field(257, 6) !== "ustar" ||
          (!regular && typeflag !== "5") ||
          (regular && name.endsWith("/")) ||
          !/^[0-7]+$/.test(checksum) ||
          parseInt(checksum, 8) !== sum
        )
          return { detail: "Invalid ustar header" }
      }
      const size = tarSize(header.subarray(124, 136), regular)
      if (options.strictUstar && !regular && size !== 0)
        return { detail: "Invalid directory size" }
      // A size that is not one: nothing after it can be walked past.
      if (size === null)
        return { detail: "a tar header carries a size that does not parse" }
      if (typeflag === "L" || typeflag === "x" || typeflag === "g") {
        if (size > TAR_MAX_RECORD_BYTES)
          return { detail: "a tar header record is larger than 64 KiB" }
        const padded = claim(size)
        if (typeof padded !== "number") return padded
        const record = await take(padded)
        // A record is padded with zeros past its size.
        const data = record?.subarray(0, size)
        if (!data) break
        if (typeflag === "L")
          longName = decoder.decode(data).replace(/\0+$/, "")
        else if (typeflag === "x") pax = paxPath(data)
        continue
      }
      // Every entry's claimed size — wanted, duplicated, or skipped — is
      // checked against the unpacked budget that is left before reading or
      // dropping a byte of it.
      const padded = claim(size)
      if (typeof padded !== "number") return padded
      const entryName = nameOf(pax ?? longName ?? name)
      longName = null
      pax = null
      const keep = wanted.get(entryName)
      if (keep && seen.has(entryName)) {
        // Listed twice (whether regular or link/other): the first is
        // forgotten and the entry is not trusted.
        entries.delete(entryName)
        duplicated.add(entryName)
      } else if (keep) {
        seen.add(entryName)
        if (regular && !duplicated.has(entryName)) {
          const exemptFromTotal =
            options.exemptTotalBytesPaths?.has(entryName) ?? false
          const exceedsTotal =
            keep === "bytes" &&
            !exemptFromTotal &&
            options.maxTotalKeptBytes !== undefined &&
            keptBytesTotal + size > options.maxTotalKeptBytes
          if (keep === "bytes" && (size > options.maxEntryBytes || exceedsTotal)) {
            if (options.onOversizeChunk) {
              if (
                !(await streamThrough(size, (chunk) =>
                  options.onOversizeChunk!(entryName, chunk),
                ))
              )
                break
              options.onOversizeEnd?.(entryName)
              if (!(await drop(padded - size))) break
            } else {
              // Nothing of it is kept but its size.
              if (!(await drop(padded))) break
            }
            entries.set(entryName, { oversize: size })
            continue
          }
          if (keep === "bytes") {
            const data = await take(padded)
            if (!data) break
            if (!exemptFromTotal) keptBytesTotal += size
            entries.set(entryName, { bytes: data.subarray(0, size) })
          } else {
            // The file's bytes, and not the zeros that pad its last block.
            const sha256 = await digestOf(size)
            if (sha256 === null) break
            if (!(await drop(padded - size))) break
            entries.set(entryName, { sha256 })
          }
          continue
        }
      }
      if (!(await drop(padded))) break
    }
    if (options.strictUstar && (zeroBlocks !== 2 || arrived % 512))
      return { detail: "Incomplete archive" }
    finished = true
    return { entries, duplicated }
  } catch (error) {
    if (error instanceof TooLarge) return { detail: error.message }
    throw error
  } finally {
    // An exit before the end leaves a stream mid-read: it is cancelled, not
    // left to deliver what nobody will read.
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

// One file asked of a package version: its path inside the package, and
// what the caller holds — the digest of the file (a control plane was sent
// one per file, a review hashed its bytes as they streamed) or the file
// itself.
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

// What the packument says of one version. The document itself — megabytes
// for a long-lived package — does not outlive this function: three fields
// leave it, so the document is released before the tarball is fetched.
type PackumentVersion =
  | {
      state: "found"
      tarball: unknown
      integrity: unknown
      published: unknown
    }
  | { state: "refused"; detail: string; transient?: true }

async function readVersion(
  fetchImpl: FetchLike,
  registry: string,
  name: string,
  version: string,
  signal: AbortSignal,
  maxMetadata: number,
): Promise<PackumentVersion> {
  const named = `${name}@${version}`
  const refused = (detail: string, transient = false): PackumentVersion => ({
    state: "refused",
    detail,
    ...(transient ? { transient: true as const } : {}),
  })
  try {
    const response = await fetchImpl(
      `${registry}/${encodeURIComponent(name)}`,
      { headers: { accept: "application/json" }, redirect: "manual", signal },
    )
    // A registry that sends us elsewhere is not followed.
    if (isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined)
      return refused(
        `the registry redirected the request for ${named}, and redirects are not followed`,
      )
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return refused(
        `the registry answered ${response.status} for ${named}`,
        isTransientStatus(response.status),
      )
    }
    const bytes = await readBounded(
      response,
      maxMetadata,
      `the registry's document for ${name} is larger than the ${limit(maxMetadata)} limit`,
    )
    const document = JSON.parse(new TextDecoder().decode(bytes)) as {
      versions?: Record<
        string,
        { dist?: { tarball?: unknown; integrity?: unknown } }
      >
      time?: Record<string, unknown>
    } | null
    const dist = document?.versions?.[version]?.dist
    if (!dist)
      return refused(`the registry lists no version ${version} for ${name}`)
    return {
      state: "found",
      tarball: dist.tarball,
      integrity: dist.integrity,
      published: document?.time?.[version],
    }
  } catch (error) {
    if (error instanceof TooLarge) return refused(error.message)
    if (error instanceof SyntaxError)
      return refused(`the registry's document for ${name} is not JSON`)
    return refused(
      `the registry could not be reached (${messageOf(error)})`,
      true,
    )
  }
}

// Proves, for one package version, that each claim's file is the one the
// registry publishes: the packument names the version, its tarball and its
// integrity, and says when it was published; the tarball is then streamed —
// hashed whole, unpacked without being held — and every requested path is
// digested from that one pass. Never throws: anything it cannot vouch for is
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
    else if (claim.bytes) digests.set(index, sha256Hex(claim.bytes))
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
  // Every claim is answered alike when the package version is the problem.
  const everyone = (detail: string, transient = false) =>
    answer(
      new Map(
        [...digests.keys()].map((index) => [
          index,
          unavailable(detail, transient),
        ]),
      ),
    )
  const isShape = vendoredNameError(name) ?? vendoredVersionError(version)
  if (isShape) return everyone(isShape)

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
  // A caller whose budget already ran out is not kept waiting.
  if (signal.aborted)
    return everyone("the check was ended before it began", true)

  const record = await readVersion(
    fetchImpl,
    registry,
    name,
    version,
    signal,
    maxMetadata,
  )
  if (record.state === "refused")
    return everyone(record.detail, record.transient)
  if (
    typeof record.tarball !== "string" ||
    typeof record.integrity !== "string"
  )
    return everyone(
      `the registry lists no tarball or no integrity for ${named}`,
    )
  const integrity = integrityOf(record.integrity)
  if (!integrity)
    return everyone(
      `the registry lists an integrity for ${named} that this reader does not verify (${record.integrity.slice(0, 40)})`,
    )
  // The trust floor.
  const publishedAt =
    typeof record.published === "string"
      ? Date.parse(record.published)
      : Number.NaN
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
    tarballUrl = new URL(record.tarball)
  } catch {
    return everyone("the registry named a tarball URL that does not parse")
  }
  if (tarballUrl.protocol !== "https:" || !allowedHosts.has(tarballUrl.host))
    return everyone(`the tarball is not on a trusted host (${tarballUrl.host})`)

  // One pass over the tarball: hashed whole for the integrity, unpacked
  // without being held, every requested path digested from it.
  let hash: ReturnType<typeof createHash>
  try {
    hash = createHash(integrity.algorithm)
  } catch (error) {
    return everyone(
      `this runtime cannot compute ${integrity.algorithm} (${messageOf(error)})`,
    )
  }
  let read: TarEntries | TarRefused
  try {
    const response = await fetchImpl(tarballUrl, {
      redirect: "manual",
      signal,
    }).catch(throwUnreachable)
    if (isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined)
      return everyone(
        `the registry redirected the tarball request for ${named}, and redirects are not followed`,
      )
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return everyone(
        `the tarball could not be fetched (${response.status})`,
        isTransientStatus(response.status),
      )
    }
    if (!response.body) return everyone("the registry sent no tarball")
    const tooLarge = `the package's tarball is larger than the ${limit(maxTarball)} limit`
    if (Number(response.headers.get("content-length")) > maxTarball) {
      await response.body.cancel()
      return everyone(tooLarge)
    }
    const compressed = counted(response.body, maxTarball, tooLarge, hash)
    read = await readTarStream(
      compressed.pipeThrough(
        new DecompressionStream("gzip") as unknown as TransformStream<
          Uint8Array,
          Uint8Array
        >,
      ),
      new Map<string, TarWanted>(
        claims.flatMap((claim, index) =>
          digests.has(index)
            ? [
                [
                  `package/${claim.path}`,
                  options.onPublishedFile && claims.length === 1
                    ? "bytes"
                    : "digest",
                ] as const,
              ]
            : [],
        ),
      ),
      {
        maxUnpackedBytes: maxUnpacked,
        tooLarge: `the package's tarball unpacks to more than the ${limit(maxUnpacked)} limit`,
        maxEntryBytes: options.onPublishedFile ? VENDORED_MAX_FILE_BYTES : 0,
      },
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
  if ("detail" in read) return everyone(read.detail)
  if (hash.digest("base64") !== integrity.expected)
    return everyone(
      "the tarball does not match the integrity the registry lists for it",
    )

  const verdicts = new Map<number, VendoredVerdict>()
  for (const [index, claim] of claims.entries()) {
    const key = `package/${claim.path}`
    const entry = read.entries.get(key)
    if (read.duplicated.has(key)) {
      verdicts.set(
        index,
        unavailable(
          `${claim.path} is listed more than once in ${named}, and the reader does not guess which one is the published file`,
        ),
      )
      continue
    }
    if (!entry || "oversize" in entry) {
      verdicts.set(
        index,
        unavailable(
          entry
            ? `${claim.path} exceeds the ${Math.round(VENDORED_MAX_FILE_BYTES / 1_000_000)} MB package review limit`
            : `${claim.path} is not a file in ${named}`,
        ),
      )
      continue
    }
    const expectedSha256 =
      "bytes" in entry ? sha256Hex(entry.bytes) : entry.sha256
    if ("bytes" in entry) options.onPublishedFile?.(entry.bytes)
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
