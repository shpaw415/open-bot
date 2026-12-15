import {
  type ChatMessage,
  type MediaMap,
  mediaKey,
  workspaceImagePath,
  workspaceModel3dPath,
  workspaceVideoPath,
} from "./chat-view"

// The thread's snapshot manifest: which media has an immutable, yearly
// cached copy on the control plane (`workspace_media`), with its pixel
// size. It rides localStorage so a reopened thread reserves every image
// box and pins every snapshot URL before any request is answered.
export type MediaEntry = {
  url: string
  /** Chat-size copy of the image (null: the snapshot is shown whole). */
  thumb: string | null
  width: number | null
  height: number | null
}

export type MediaRef = { messageId: string; path: string }

/** Mirrors the control plane's ADOPT_MAX. */
export const MEDIA_REFS_MAX = 200

const MARKDOWN_TARGET = /\[[^\]]*\]\((<[^>\n]+>|[^)\s]+)\)/g

function workspaceMediaPath(raw: string): string | null {
  return (
    workspaceImagePath(raw) ??
    workspaceVideoPath(raw) ??
    workspaceModel3dPath(raw)
  )
}

// Streaming replaces changed messages. Remember even empty scans, without
// retaining messages after their conversation leaves the cache.
const scanned = new WeakMap<ChatMessage, MediaRef[]>()

/**
 * Workspace media the loaded messages show — markdown targets, whole-line
 * paths and file parts — as (message id, path) pairs. The control plane
 * snapshots the ones that have no copy yet, so an older thread's images
 * stop going through the live route on every load.
 */
export function mediaRefs(
  messages: ChatMessage[],
  limit = MEDIA_REFS_MAX,
): MediaRef[] {
  if (limit !== MEDIA_REFS_MAX) return scanMediaRefs(messages, limit)
  const result: MediaRef[] = []
  const keys = new Set<string>()
  for (const message of messages) {
    let refs = scanned.get(message)
    if (!refs) {
      refs = scanMediaRefs([message], limit)
      scanned.set(message, refs)
    }
    for (const ref of refs) {
      const key = mediaKey(ref.messageId, ref.path)
      if (keys.has(key)) continue
      keys.add(key)
      result.push({ ...ref })
      if (result.length === limit) return result
    }
  }
  return result
}

function scanMediaRefs(messages: ChatMessage[], limit: number): MediaRef[] {
  const out: MediaRef[] = []
  const seen = new Set<string>()
  const add = (messageId: string, raw: string | undefined) => {
    if (typeof raw !== "string" || out.length >= limit) return
    const path = workspaceMediaPath(raw)
    if (!path) return
    const key = mediaKey(messageId, path)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ messageId, path })
  }
  for (const message of messages) {
    if (out.length >= limit) break
    const messageId =
      typeof message.info?.id === "string" ? message.info.id : ""
    if (!messageId) continue
    for (const part of message.parts ?? []) {
      if (out.length >= limit) break
      add(messageId, part.url)
      if (typeof part.text !== "string") continue
      for (const match of part.text.matchAll(MARKDOWN_TARGET))
        add(messageId, (match[1] ?? "").replace(/^<|>$/g, ""))
      for (const line of part.text.split("\n"))
        add(messageId, line.trim().replace(/^`|`$/g, ""))
    }
  }
  return out
}

function dimension(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null
}

const SNAPSHOT_URL = /^\/api\/workspace\/snapshot\/[^/]+\//
const SNAPSHOT_THUMB = /^\/api\/workspace\/snapshot\/[^/]+\/thumb\.webp$/

type MediaBody = {
  media: {
    messageId?: unknown
    path?: unknown
    url?: unknown
    thumb?: unknown
    width?: unknown
    height?: unknown
  }[]
}

/** Validated entries of a manifest answer, keyed `${messageId}\n${path}`. */
export function manifestEntries(body: unknown): Map<string, MediaEntry> {
  const out = new Map<string, MediaEntry>()
  const rows =
    body && typeof body === "object" && Array.isArray((body as MediaBody).media)
      ? (body as MediaBody).media
      : []
  for (const row of rows) {
    if (
      !row ||
      typeof row.messageId !== "string" ||
      typeof row.path !== "string" ||
      typeof row.url !== "string" ||
      !SNAPSHOT_URL.test(row.url)
    )
      continue
    out.set(mediaKey(row.messageId, row.path), {
      url: row.url,
      thumb:
        typeof row.thumb === "string" && SNAPSHOT_THUMB.test(row.thumb)
          ? row.thumb
          : null,
      width: dimension(row.width),
      height: dimension(row.height),
    })
  }
  return out
}

/** Pixel size by serving URL (original and thumbnail), for the box reserved before an image loads. */
export function mediaSizesOf(
  entries: ReadonlyMap<string, MediaEntry>,
): Map<string, { width: number | null; height: number | null }> {
  const out = new Map<string, { width: number | null; height: number | null }>()
  for (const entry of entries.values()) {
    const size = { width: entry.width, height: entry.height }
    out.set(entry.url, size)
    if (entry.thumb) out.set(entry.thumb, size)
  }
  return out
}

/** Serving URL → original URL, so a thumbnail's failure is reported against its snapshot. */
export function mediaSourcesOf(
  entries: ReadonlyMap<string, MediaEntry>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const entry of entries.values())
    if (entry.thumb) out.set(entry.thumb, entry.url)
  return out
}

/** The pinning map the transcript renders with (`mediaKey` → snapshot URL). */
export function mediaMapOf(entries: ReadonlyMap<string, MediaEntry>): MediaMap {
  return new Map([...entries].map(([key, entry]) => [key, entry.url]))
}

const INDEX_KEY = "ob-media-index"
const entryKey = (sessionId: string) => `ob-media:${sessionId}`
/** Threads kept locally, oldest dropped first. */
const KEEP_THREADS = 24

type Stored = { v: 1; media: [string, MediaEntry][] }

function index(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(INDEX_KEY) ?? "[]")
    return Array.isArray(parsed)
      ? parsed.filter((id) => typeof id === "string")
      : []
  } catch {
    return []
  }
}

export function readManifest(
  sessionId: string,
): Map<string, MediaEntry> | null {
  try {
    const raw = localStorage.getItem(entryKey(sessionId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Stored>
    if (parsed.v !== 1 || !Array.isArray(parsed.media)) return null
    const out = new Map<string, MediaEntry>()
    for (const pair of parsed.media) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string") continue
      const [key, entry] = pair as [string, MediaEntry]
      if (
        entry &&
        SNAPSHOT_URL.test(typeof entry.url === "string" ? entry.url : "") &&
        (entry.thumb === null ||
          (typeof entry.thumb === "string" && SNAPSHOT_THUMB.test(entry.thumb)))
      )
        out.set(key, { ...entry, thumb: entry.thumb ?? null })
    }
    return out
  } catch {
    return null
  }
}

export function writeManifest(
  sessionId: string,
  entries: ReadonlyMap<string, MediaEntry>,
): void {
  try {
    const ids = [sessionId, ...index().filter((id) => id !== sessionId)]
    const kept = ids.slice(0, KEEP_THREADS)
    for (const dropped of ids.slice(kept.length))
      localStorage.removeItem(entryKey(dropped))
    localStorage.setItem(
      entryKey(sessionId),
      JSON.stringify({ v: 1, media: [...entries] } satisfies Stored),
    )
    localStorage.setItem(INDEX_KEY, JSON.stringify(kept))
  } catch {
    // full or blocked storage: the thread asks the control plane instead
  }
}

export function forgetManifest(sessionId: string): void {
  try {
    localStorage.removeItem(entryKey(sessionId))
    localStorage.setItem(
      INDEX_KEY,
      JSON.stringify(index().filter((id) => id !== sessionId)),
    )
  } catch {
    // nothing stored
  }
}
