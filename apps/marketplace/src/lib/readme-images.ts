// README image inlining for plugin listings (publish time).
//
// The marketplace renders README images only from self-contained base64
// data URIs (see lib/markdown.tsx: no remote loads from marketplace pages).
// At publish time we rewrite the README's image references — repo-relative
// paths and absolute http(s) URLs — into `data:image/<type>;base64,...`
// strings by fetching each image once from the repository tag (or its URL),
// so the plugin page shows the screenshots the author inserted.
//
// Budgets keep one README from blowing up the D1 row or the page: a byte cap
// per image, a total byte cap, and an image count cap. Anything that cannot
// be fetched or does not fit stays a plain reference (it renders as a link).

const IMAGE_RE = /!\[([^\[\]\r\n]*)\]\(((?:[^()\[\]\r\n]|\([^()\[\]\r\n]*\))+)\)/g

const MAX_IMAGE_BYTES = 150_000
const MAX_TOTAL_BYTES = 500_000
const MAX_IMAGES = 10
const MAX_IMAGE_ATTEMPTS = 15
const FETCH_TIMEOUT_MS = 10_000

const EXT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
}

export interface InlineImagesOptions {
  repo: string
  tag: string
  githubToken?: string
  fetchImpl?: typeof fetch
}

export function stripInlineImages(readme: string): string {
  if (!readme.includes("data:image/")) return readme
  return readme.replace(
    /(!\[[^\[\]\r\n]*\]\()data:image\/[^)\s\[\]]*\)/g,
    "$1base64 image omitted)",
  )
}

// Resolve a README-relative image reference to a repo-root path, or null when
// it is not a plain repo path (absolute URLs, queries, escapes).
function resolveRepoPath(url: string): string | null {
  // Reject anything scheme-like (data:, javascript:, mailto:) — http(s) is
  // handled by the caller before this runs.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null
  const clean = url.split("#")[0]?.split("?")[0]?.replace(/\\/g, "/") ?? ""
  const segments: string[] = []
  for (const segment of clean.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      if (segments.length === 0) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  if (segments.length === 0) return null
  return segments.map(encodeURIComponent).join("/")
}

function imageTypeFromUrl(url: string): string | null {
  const clean = url.split("#")[0]?.split("?")[0] ?? ""
  const dot = clean.lastIndexOf(".")
  if (dot < 0) return null
  return EXT_TYPES[clean.slice(dot + 1).toLowerCase()] ?? null
}

function toBase64(bytes: Uint8Array): string {
  let out = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(out)
}

function concatBytes(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

async function fetchImage(
  url: string,
  githubToken: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  try {
    const response = await fetchImpl(url, {
      headers: githubToken
        ? { authorization: `Bearer ${githubToken}` }
        : undefined,
      // Never follow redirects when attaching Authorization so GITHUB_TOKEN
      // cannot be forwarded off-origin.
      ...(githubToken ? { redirect: "manual" as const } : {}),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    const contentType = (response.headers.get("content-type") ?? "")
      .trim()
      .toLowerCase()
    if (
      contentType &&
      (!contentType.startsWith("image/") || contentType.startsWith("image/svg"))
    ) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    const declared = Number(response.headers.get("content-length") ?? 0)
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    if (response.body) {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      let streamDone = false
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            streamDone = true
            break
          }
          if (!value || value.byteLength === 0) continue
          total += value.byteLength
          if (total > MAX_IMAGE_BYTES) {
            await reader.cancel().catch(() => undefined)
            streamDone = true
            return null
          }
          chunks.push(value)
        }
      } finally {
        if (!streamDone) await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
      if (total === 0) return null
      return toBase64(concatBytes(chunks, total))
    }
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_IMAGE_BYTES) {
      return null
    }
    return toBase64(new Uint8Array(buffer))
  } catch {
    return null
  }
}

// Char offsets of fenced code blocks, so the sample image syntax a README
// documents inside ``` fences is never rewritten.
function fencedRanges(readme: string): [number, number][] {
  const ranges: [number, number][] = []
  let offset = 0
  let open: number | null = null
  for (const line of readme.split("\n")) {
    if (/^```/.test(line.trim())) {
      if (open === null) open = offset
      else {
        ranges.push([open, offset + line.length])
        open = null
      }
    }
    offset += line.length + 1
  }
  if (open !== null) ranges.push([open, readme.length])
  return ranges
}

function inFence(ranges: [number, number][], offset: number): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const [start, end] = ranges[mid]!
    if (offset < start) hi = mid - 1
    else if (offset >= end) lo = mid + 1
    else return true
  }
  return false
}

export async function inlineReadmeImages(
  readme: string,
  options: InlineImagesOptions,
): Promise<string> {
  const repo = options.repo
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/, "")
  if (!readme || !repo) return readme
  const fetchImpl = options.fetchImpl ?? fetch
  const fences = fencedRanges(readme)

  const dataUris = new Map<string, string>()
  const attempted = new Set<string>()
  let totalBytes = 0
  let fetched = 0
  let attempts = 0
  for (const match of readme.matchAll(IMAGE_RE)) {
    if (inFence(fences, match.index ?? 0)) continue
    const url = match[2]?.trim() ?? ""
    if (!url || attempted.has(url)) continue
    // Already self-contained: the renderer decides whether the type is safe.
    if (/^data:image\//i.test(url)) continue
    let rawUrl: string | null = null
    let type: string | null = null
    let isRepoRelative = false
    if (/^https:\/\//i.test(url)) {
      rawUrl = url
      type = imageTypeFromUrl(url)
    } else if (/^http:\/\//i.test(url)) {
      // Never fetch plaintext HTTP external image URLs.
      continue
    } else {
      const path = resolveRepoPath(url)
      if (!path) continue
      type = imageTypeFromUrl(path)
      if (type) {
        isRepoRelative = true
        rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(
          options.tag,
        )}/${path}`
      }
    }
    if (!rawUrl || !type) continue
    if (
      attempts >= MAX_IMAGE_ATTEMPTS ||
      fetched >= MAX_IMAGES ||
      totalBytes + MAX_IMAGE_BYTES > MAX_TOTAL_BYTES
    )
      break
    attempted.add(url)
    attempts += 1
    // Only attach GITHUB_TOKEN for repo-relative raw.githubusercontent.com URLs,
    // NEVER for arbitrary external URLs from untrusted READMEs.
    const base64 = await fetchImage(
      rawUrl,
      isRepoRelative ? options.githubToken : undefined,
      fetchImpl,
    )
    if (!base64) continue
    fetched += 1
    totalBytes += Math.ceil((base64.length * 3) / 4)
    dataUris.set(url, `data:${type};base64,${base64}`)
  }

  if (dataUris.size === 0) return readme
  return readme.replace(
    IMAGE_RE,
    (match, alt: string, url: string, offset: number) => {
      if (inFence(fences, offset)) return match
      const dataUri = dataUris.get(url.trim())
      return dataUri ? `![${alt}](${dataUri})` : match
    },
  )
}
