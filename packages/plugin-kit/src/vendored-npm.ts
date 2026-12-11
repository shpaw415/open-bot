// A `files[]` entry whose bytes are an unmodified file of a published npm
// package version (#292): `vendored: { name, version, path }`.
//
// A dashboard plugin that inlines a vendor renderer (KaTeX with its fonts) or
// a diagram library outgrows the security-review windows as one file, though
// nothing in it is the author's code. The trust anchor for saying so is the
// registry, not the author: the bytes are provenance-checked when they are
// byte-for-byte equal to a file inside the tarball the registry publishes for
// that exact version, and the tarball itself matches the integrity the
// registry lists for it. Anything else — a changed byte, a registry that
// cannot be reached, a version with no integrity — leaves the file an
// ordinary payload.
//
// This module is dependency-free and runs wherever plugin-kit runs: a
// desktop, the control plane, and the review Worker. It never throws: a
// verdict that is not `verified` is the caller's signal to apply the
// ordinary windows.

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
  const hasControlCharacter = Array.from(path).some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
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

// The declaration's shape, for the manifest validator. Unknown keys are left
// to the unknown-field check, which names the nearest known one.
export function vendoredDeclarationError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return "file.vendored must be an object {name, version, path}"
  const { name, version, path } = value as Record<string, unknown>
  if (
    typeof name !== "string" ||
    name.length > 214 ||
    !NPM_NAME_PATTERN.test(name)
  )
    return "file.vendored.name must be an npm package name (lowercase, optionally scoped)"
  if (typeof version !== "string" || !NPM_EXACT_VERSION_PATTERN.test(version))
    return "file.vendored.version must be an exact version (1.2.3, with an optional prerelease and build) — never a range or a tag"
  if (typeof path !== "string" || !isPackageFilePath(path))
    return "file.vendored.path must be a path inside the package (no leading /, no .. segment, no backslash)"
  return null
}

// `transient` marks an `unavailable` that says nothing about the
// declaration: the registry could not be asked (unreachable, a timeout) or
// is failing (a 429, a 5xx). A caller that retries its own failures may
// retry this one; every other reason is the author's to fix.
export type VendoredVerdict =
  | { state: "verified"; sha256: string }
  | { state: "mismatch"; expectedSha256: string; actualSha256: string }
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
  maxTarballBytes?: number
  maxUnpackedBytes?: number
  // The registry names the tarball host; a metadata document that points
  // anywhere else is not followed.
  allowedTarballHosts?: string[]
}

export const NPM_REGISTRY = "https://registry.npmjs.org"
export const VENDORED_MAX_TARBALL_BYTES = 50 * 1024 * 1024
// A small tarball can expand without limit. The largest package measured at
// the bound's choosing (monaco-editor 0.52.2: a 17.6 MiB tarball) unpacks
// to 95 MiB.
export const VENDORED_MAX_UNPACKED_BYTES = 128 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 20_000

const encoder = new TextDecoder()

function hex(bytes: Uint8Array): string {
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

async function digest(
  algorithm: "SHA-1" | "SHA-256" | "SHA-512",
  bytes: Uint8Array,
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest(algorithm, bytes as BufferSource),
  )
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await digest("SHA-256", bytes))
}

function base64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

// `sha512-<base64>`, as the registry writes it (npm's SSRI format).
function integrityMatches(
  integrity: string,
  tarball: Uint8Array,
): Promise<boolean> {
  const separator = integrity.indexOf("-")
  if (separator <= 0) return Promise.resolve(false)
  const algorithm = integrity.slice(0, separator)
  const expected = integrity.slice(separator + 1)
  const name =
    algorithm === "sha512"
      ? "SHA-512"
      : algorithm === "sha256"
        ? "SHA-256"
        : algorithm === "sha1"
          ? "SHA-1"
          : null
  if (!name) return Promise.resolve(false)
  return digest(name, tarball).then((hash) => base64(hash) === expected)
}

// ustar with the GNU long-name and pax path extensions — the three ways a
// tarball spells a long file name. Directories, links and any other type are
// skipped: only regular files are candidates.
export function tarFiles(
  bytes: Uint8Array,
): { name: string; data: Uint8Array }[] {
  const files: { name: string; data: Uint8Array }[] = []
  let offset = 0
  let longName: string | null = null
  let paxPath: string | null = null
  const field = (header: Uint8Array, start: number, length: number) =>
    encoder
      .decode(header.subarray(start, start + length))
      .replace(/\0[\s\S]*$/, "")
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    let name = field(header, 0, 100)
    const size = Number.parseInt(field(header, 124, 12).trim(), 8)
    const typeflag = String.fromCharCode(header[156] ?? 48)
    const prefix = field(header, 345, 155)
    if (prefix) name = `${prefix}/${name}`
    const dataStart = offset + 512
    if (!Number.isFinite(size) || size < 0 || dataStart + size > bytes.length)
      break
    const data = bytes.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / 512) * 512
    if (typeflag === "L") {
      longName = encoder.decode(data).replace(/\0+$/, "")
      continue
    }
    if (typeflag === "x") {
      const record = /\d+ path=([^\n]*)\n/.exec(encoder.decode(data))
      if (record?.[1] !== undefined) paxPath = record[1]
      continue
    }
    if (typeflag === "g") continue
    if (typeflag !== "0" && typeflag !== "\0") continue
    files.push({ name: paxPath ?? longName ?? name, data })
    longName = null
    paxPath = null
  }
  return files
}

// The decompressed bytes, or null past the bound: the stream is read in
// chunks and cut there, so no caller holds more of an expanding tarball
// than it chose to. A stream that is not gzip data rejects the read.
async function gunzip(
  bytes: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const unpacked = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    unpacked.set(part, offset)
    offset += part.byteLength
  }
  return unpacked
}

// A status the registry fails on, as opposed to one that answers the
// question ("no such version").
function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500
}

// What the registry publishes at `package/<path>` for that exact version:
// the tarball is proven to be the one the registry hashed before any file is
// read from it. Never throws.
export type PublishedNpmFile =
  | { state: "found"; sha256: string }
  | { state: "unavailable"; detail: string; transient?: true }

export async function publishedNpmFileSha256(
  declaration: VendoredNpmFile,
  options: VerifyVendoredOptions = {},
): Promise<PublishedNpmFile> {
  const unavailable = (
    detail: string,
    transient = false,
  ): PublishedNpmFile => ({
    state: "unavailable",
    detail,
    ...(transient ? { transient: true as const } : {}),
  })
  const shape = vendoredDeclarationError(declaration)
  if (shape) return unavailable(shape)
  const fetchImpl = options.fetch ?? fetch
  const registry = (options.registry ?? NPM_REGISTRY).replace(/\/+$/, "")
  const allowedHosts = new Set(
    options.allowedTarballHosts ?? [
      new URL(registry).host,
      "registry.npmjs.org",
    ],
  )
  const maxBytes = options.maxTarballBytes ?? VENDORED_MAX_TARBALL_BYTES
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  let metadata: unknown
  try {
    const response = await fetchImpl(
      `${registry}/${declaration.name}/${declaration.version}`,
      { headers: { accept: "application/vnd.npm.install-v1+json" }, signal },
    )
    if (!response.ok)
      return unavailable(
        `the registry answered ${response.status} for ${declaration.name}@${declaration.version}`,
        isTransientStatus(response.status),
      )
    metadata = await response.json()
  } catch (error) {
    return unavailable(
      `the registry could not be reached (${error instanceof Error ? error.message : String(error)})`,
      true,
    )
  }
  const dist = (
    metadata as { dist?: { tarball?: unknown; integrity?: unknown } } | null
  )?.dist
  if (typeof dist?.tarball !== "string" || typeof dist.integrity !== "string")
    return unavailable(
      `the registry lists no tarball or no integrity for ${declaration.name}@${declaration.version}`,
    )

  let tarballUrl: URL
  try {
    tarballUrl = new URL(dist.tarball)
  } catch {
    return unavailable("the registry named a tarball URL that does not parse")
  }
  if (tarballUrl.protocol !== "https:" || !allowedHosts.has(tarballUrl.host))
    return unavailable(
      `the tarball is not on a trusted host (${tarballUrl.host})`,
    )

  let tarball: Uint8Array
  try {
    const response = await fetchImpl(tarballUrl, { signal })
    const declared = Number(
      response.headers.get("content-length") ?? Number.NaN,
    )
    if (!response.ok)
      return unavailable(
        `the tarball could not be fetched (${response.status})`,
        isTransientStatus(response.status),
      )
    if (declared > maxBytes)
      return unavailable("the tarball is larger than the limit")
    tarball = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    return unavailable(
      `the tarball could not be fetched (${error instanceof Error ? error.message : String(error)})`,
      true,
    )
  }
  if (tarball.byteLength > maxBytes)
    return unavailable("the tarball is larger than the limit")
  if (!(await integrityMatches(dist.integrity, tarball)))
    return unavailable(
      "the tarball does not match the integrity the registry lists for it",
    )

  let unpacked: Uint8Array | null
  try {
    unpacked = await gunzip(
      tarball,
      options.maxUnpackedBytes ?? VENDORED_MAX_UNPACKED_BYTES,
    )
  } catch {
    return unavailable("the tarball is not gzip data")
  }
  if (!unpacked) return unavailable("the tarball unpacks larger than the limit")
  const published = tarFiles(unpacked).find(
    (file) => file.name === `package/${declaration.path}`,
  )
  if (!published)
    return unavailable(
      `${declaration.path} is not a file in ${declaration.name}@${declaration.version}`,
    )
  return { state: "found", sha256: await sha256Hex(published.data) }
}

// Is a digest the published file's? The caller computed it — a CLI reading
// its checkout, a control plane sent one per file — so the registry is asked
// once per package version, however many of its files are declared. A digest
// is compared as written; nothing but an equal one verifies.
export async function verifyVendoredNpmDigest(
  declaration: VendoredNpmFile,
  actualSha256: string,
  options: VerifyVendoredOptions = {},
): Promise<VendoredVerdict> {
  const published = await publishedNpmFileSha256(declaration, options)
  if (published.state === "unavailable") return published
  return published.sha256 === actualSha256
    ? { state: "verified", sha256: published.sha256 }
    : {
        state: "mismatch",
        expectedSha256: published.sha256,
        actualSha256,
      }
}

// Are the bytes the published file? Never throws.
export async function verifyVendoredNpmFile(
  declaration: VendoredNpmFile,
  bytes: Uint8Array,
  options: VerifyVendoredOptions = {},
): Promise<VendoredVerdict> {
  return verifyVendoredNpmDigest(declaration, await sha256Hex(bytes), options)
}
