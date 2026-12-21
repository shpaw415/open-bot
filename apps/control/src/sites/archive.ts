import { createHash } from "node:crypto"
import { siteDigest, siteLimits } from "@open-bot/db"

export const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024
const manifest = "open-bot.app.json"
const block = 512

export function isSitePath(path: string) {
  if (!path || path.length > 255) return false
  const parts = path.split("/")
  return (
    parts.length <= 16 &&
    parts.every(
      (part) =>
        /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) && !part.endsWith("."),
    )
  )
}

export function reservedSitePath(path: string) {
  return /^(?:api|worker-hooks|_openbot|_ob|__openbot|desktop|ws|auth|\.well-known|_api)(?:\/|$)/i.test(
    path,
  )
}

function invalid(): never {
  throw Error("Expected a complete, uncompressed POSIX ustar archive")
}

function octal(field: Buffer) {
  const raw = field.toString("latin1")
  if (!/^ *[0-7]+[ \0]+$/.test(raw)) invalid()
  return Number.parseInt(raw, 8)
}

function fieldText(field: Buffer) {
  const end = field.indexOf(0)
  if (end < 0) return field.toString("latin1")
  if (field.subarray(end).some(Boolean)) invalid()
  return field.toString("latin1", 0, end)
}

type Entry = { path: string; directory: boolean; data: Buffer }

// No extraction. The only accepted records are plain files and directories.
// PAX, sparse, link and GNU extension records cannot override these names.
function inventory(bytes: Uint8Array) {
  if (bytes.length > MAX_ARCHIVE_BYTES) throw Error("Archive exceeds 10 MiB")
  if (bytes.length % block) invalid()
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entries: Entry[] = []
  const paths = new Map<string, string>()
  const declared = new Set<string>()
  let offset = 0
  while (offset < raw.length) {
    const header = raw.subarray(offset, offset + block)
    if (!header.some(Boolean)) {
      if (raw.length - offset < 2 * block || raw.subarray(offset).some(Boolean))
        invalid()
      return entries
    }
    if (entries.length >= 512) throw Error("Too many archive entries")
    if (
      header.toString("latin1", 257, 265) !== "ustar\x0000" ||
      header.subarray(157, 257).some(Boolean) ||
      header.subarray(500).some(Boolean)
    )
      invalid()
    let checksum = 0
    for (let i = 0; i < block; i++)
      checksum += i >= 148 && i < 156 ? 32 : header[i]
    if (octal(header.subarray(148, 156)) !== checksum) invalid()
    const type = header[156]
    const directory = type === 53
    if (!directory && type !== 0 && type !== 48)
      throw Error("Only regular files and directories are allowed")
    const prefix = fieldText(header.subarray(345, 500))
    const name = fieldText(header.subarray(0, 100))
    if (!name) invalid()
    const full = prefix ? `${prefix}/${name}` : name
    const path = directory && full.endsWith("/") ? full.slice(0, -1) : full
    if (!isSitePath(path)) throw Error("Invalid archive path")
    // Track implicit directories too, even when their headers appear later.
    const parts = path.split("/")
    for (let i = 1; i <= parts.length; i++) {
      const current = parts.slice(0, i).join("/")
      const spelling = directory || i < parts.length ? `${current}/` : current
      const key = current.toLowerCase()
      if (paths.has(key) && paths.get(key) !== spelling)
        throw Error("Archive paths collide")
      paths.set(key, spelling)
    }
    if (declared.has(path)) throw Error("Duplicate archive path")
    declared.add(path)
    const size = octal(header.subarray(124, 136))
    if (directory && size) invalid()
    if (size > siteLimits.fileBytes) throw Error("File exceeds 2 MiB")
    const start = offset + block
    const end = start + size
    offset = start + Math.ceil(size / block) * block
    if (offset > raw.length || raw.subarray(end, offset).some(Boolean))
      invalid()
    entries.push({ path, directory, data: raw.subarray(start, end) })
  }
  invalid()
}

function project(data?: Buffer) {
  if (!data || data.length > 4096)
    throw Error("Archive needs a root open-bot.app.json of at most 4 KiB")
  let value: unknown, text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data)
    value = JSON.parse(text)
  } catch {
    throw Error("Invalid project JSON")
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid project manifest")
  const fields = Object.keys(value)
  const { version, name, assets, spaFallback } = value as Record<
    string,
    unknown
  >
  // No accepted key or value contains a colon. Count all separators so
  // duplicate JSON fields cannot silently replace a reviewed value.
  if (
    text.split(":").length !== fields.length + 1 ||
    fields.some(
      (k) => !["version", "name", "assets", "spaFallback"].includes(k),
    ) ||
    version !== 1 ||
    typeof name !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ||
    typeof assets !== "string" ||
    !assets.startsWith("./") ||
    !isSitePath(assets.slice(2)) ||
    (spaFallback !== undefined && typeof spaFallback !== "boolean")
  )
    throw Error("Invalid version 1 site manifest")
  return { name, root: assets.slice(2), spaFallback: spaFallback === true }
}

// Reject common accidental disclosures. The owner still needs to review
// all content, including the bundled scripts, before making a site public.
function publishable(path: string, data: Buffer) {
  if (
    reservedSitePath(path) ||
    !/\.(?:html|css|js|mjs|json|webmanifest|txt|xml|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|wasm|mp3|ogg|wav|mp4|webm|pdf)$/i.test(
      path,
    ) ||
    /(?:^|\/)(?:open-bot\.(?:app|plugin)|package(?:-lock)?|node_modules|server|worker|private|secrets?|credentials?|service[-_]?account(?:[-_]?key)?|api[-_]?keys?|passwords?|(?:access[-_]?)?tokens?|env|id_rsa)(?:[./]|$)/i.test(
      path,
    ) ||
    /\.(?:map|pem|key|env|server|php|ts|tsx)\./i.test(path)
  )
    throw Error("Unsupported or private file in site assets")
  const text = data.toString("latin1")
  if (
    /sourceMappingURL\s*=|-----BEGIN [A-Z ]{0,32}PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bBearer [A-Za-z0-9._~+/-]{24,}/.test(
      text,
    ) ||
    /["']?(?:private_key|client_secret|access_token|api[_-]?key|password|secret)["']?\s*[:=]\s*["'][^"']+["']/i.test(
      text,
    )
  )
    throw Error("Possible credentials or source map in site assets")
}

export function parseSiteArchive(bytes: Uint8Array) {
  const entries = inventory(bytes)
  const { name, root, spaFallback } = project(
    entries.find((e) => e.path === manifest && !e.directory)?.data,
  )
  const files: { path: string; digest: string; bytes: Uint8Array }[] = []
  let total = 0
  for (const entry of entries) {
    if (entry.path === manifest) continue
    if (
      entry.directory &&
      (entry.path === root || root.startsWith(`${entry.path}/`))
    )
      continue
    if (!entry.path.startsWith(`${root}/`))
      throw Error("Unexpected entry outside site assets")
    if (entry.directory) continue
    const path = entry.path.slice(root.length + 1)
    total += entry.data.length
    if (files.length >= siteLimits.files || total > siteLimits.buildBytes)
      throw Error("Site exceeds 256 files or 8 MiB")
    publishable(path, entry.data)
    files.push({
      path,
      digest: createHash("sha256").update(entry.data).digest("hex"),
      bytes: new Uint8Array(entry.data),
    })
  }
  if (!files.some((f) => f.path === "index.html" && f.bytes.length))
    throw Error("Site needs a nonempty index.html")
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    name,
    spaFallback,
    digest: siteDigest(name, spaFallback, files),
    files,
  }
}
