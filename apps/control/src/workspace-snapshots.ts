import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Db, WorkspaceMedia } from "@open-bot/db"
import { endpoint } from "./docker"
import { dataDir } from "./env"
import { fileCapturedBytes, vaultCapMb, vaultCaptureFor } from "./media-vault"
import { TAIL_MESSAGES } from "./stale-wake"
import { decodeWorkspaceImage, workspaceImagePath } from "./workspace-image"
import {
  decodeWorkspaceModel3d,
  workspaceModel3dPath,
} from "./workspace-model3d"
import { fetchWorkspaceContent, fetchWorkspaceJson } from "./workspace-read"
import { decodeWorkspaceVideo, workspaceVideoPath } from "./workspace-video"

export const MEDIA_DIR = join(dataDir, "workspace-media")
export const MEDIA_CAP_KEY = "media_snapshot_cap_mb"
export const DEFAULT_MEDIA_CAP_MB = 3072
export const MAX_MEDIA_CAP_MB = 102400

// Only messages whose turn finished recently are snapshotted: their bytes are
// still the ones the message showed. Older messages fall back to the live path.
const RECENT_WINDOW_MS = 10 * 60_000

export function mediaCapMb(db: Db): number {
  const raw = db.getSetting(MEDIA_CAP_KEY)
  if (raw == null) return DEFAULT_MEDIA_CAP_MB
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_MEDIA_CAP_MB
  return Math.min(value, MAX_MEDIA_CAP_MB)
}

/** One thread's snapshots as the dashboard pins them: key fields plus the serving URLs. */
export function mediaManifest(db: Db, userId: string, sessionId: string) {
  return db.workspaceMediaForSession(userId, sessionId).map((row) => ({
    messageId: row.messageId,
    path: row.path,
    url: snapshotUrlFor(row),
    thumb: existsSync(thumbFilePath(row.id)) ? thumbUrlFor(row) : null,
    width: row.width ?? null,
    height: row.height ?? null,
  }))
}

/** At most this many media per request are queued for adoption. */
export const ADOPT_MAX = 200

/** A (message id, workspace path) pair the dashboard asked to snapshot, or null. */
export function adoptTarget(
  messageId: unknown,
  path: unknown,
): { messageId: string; path: string; kind: Kind } | null {
  if (typeof messageId !== "string" || !messageId || messageId.length > 256)
    return null
  if (typeof path !== "string" || path.length > 4096) return null
  const image = workspaceImagePath(path)
  if (image) return { messageId, path: image, kind: "image" }
  const video = workspaceVideoPath(path)
  if (video) return { messageId, path: video, kind: "video" }
  const model = workspaceModel3dPath(path)
  if (model) return { messageId, path: model, kind: "model3d" }
  return null
}

/** What a request may queue: nothing while the store is off, else the first ADOPT_MAX. */
export function adoptable(
  db: Db,
  targets: { messageId: string; path: string; kind: Kind }[],
) {
  return mediaCapMb(db) <= 0 ? [] : targets.slice(0, ADOPT_MAX)
}

type MediaJob = {
  userId: string
  sessionId: string
  controller: AbortController
}
const jobs = new WeakMap<Db, Set<MediaJob>>()

// Register before waiting in the queue. A delete must cover work that has
// not reached the desktop yet, as well as active fetches and thumbnail work.
function mediaJob(db: Db, userId: string, sessionId: string) {
  const active = jobs.get(db) ?? new Set<MediaJob>()
  jobs.set(db, active)
  const job = { userId, sessionId, controller: new AbortController() }
  active.add(job)
  return {
    signal: job.controller.signal,
    [Symbol.dispose]() {
      active.delete(job)
    },
  }
}

function cancelMedia(db: Db, userId: string, sessionId?: string) {
  for (const job of jobs.get(db) ?? []) {
    if (job.userId !== userId) continue
    if (sessionId === undefined || job.sessionId === sessionId)
      job.controller.abort()
  }
}

function queueMedia(
  queue: Map<string, Promise<void>>,
  db: Db,
  userId: string,
  sessionId: string,
  work: (signal: AbortSignal) => Promise<void>,
) {
  const previous = queue.get(userId)
  async function start() {
    using job = mediaJob(db, userId, sessionId)
    await previous
    if (!job.signal.aborted) await work(job.signal)
  }
  const next = start()
    .catch(() => {
      // Best effort. A later visit can retry when the desktop is available.
    })
    .finally(() => {
      if (queue.get(userId) === next) queue.delete(userId)
    })
  queue.set(userId, next)
}

/** Reads each target once and stores it; one already stored is left alone. */
export async function adoptTargets(
  db: Db,
  userId: string,
  sessionId: string,
  base: string,
  auth: HeadersInit,
  targets: { messageId: string; path: string; kind: Kind }[],
  vault?: { albumTitle: string } | null,
) {
  using job = mediaJob(db, userId, sessionId)
  const existing = new Set(
    db
      .workspaceMediaForSession(userId, sessionId)
      .map((row) => `${row.messageId}\n${row.path}`),
  )
  for (const target of targets) {
    if (job.signal.aborted) return
    const key = `${target.messageId}\n${target.path}`
    if (existing.has(key)) continue
    existing.add(key)
    await snapshotOne(db, userId, sessionId, base, auth, target, vault).catch(
      () => {},
    )
  }
}

export type AdoptSource = { base: string; auth: HeadersInit }

const adoptQueues = new Map<string, Promise<void>>()

/**
 * Snapshots media a thread shows that has none yet. Only replies that
 * just finished are captured at idle, so an older thread's images kept
 * loading through the live route — a desktop round trip and the whole
 * file every time, never cached. Each is read once here and served from
 * the snapshot store after (immutable, browser-cacheable). Serialized per
 * user like the idle capture, so many threads cannot stampede a desktop.
 * Returns how many were queued.
 */
export function adoptSessionMedia(
  db: Db,
  userId: string,
  sessionId: string,
  targets: { messageId: string; path: string; kind: Kind }[],
  source: () => Promise<AdoptSource> = () => desktopSource(db, userId),
): number {
  const pending = adoptable(db, targets)
  if (pending.length === 0) return 0
  queueMedia(adoptQueues, db, userId, sessionId, async (signal) => {
    const { base, auth } = await source()
    if (!signal.aborted)
      await adoptTargets(db, userId, sessionId, base, auth, pending)
  })
  return pending.length
}

/** Resolves when nothing is queued for the user any more. */
export function adoptionDone(userId: string): Promise<void> {
  return adoptQueues.get(userId) ?? Promise.resolve()
}

async function desktopSource(db: Db, userId: string): Promise<AdoptSource> {
  const desktop = db.desktop(userId)
  if (!desktop) throw new Error("desktop record missing")
  return {
    base: await endpoint(userId, "opencode", 4096),
    auth: basicAuth(desktop.opencodePassword),
  }
}

export function snapshotUrlFor(row: Pick<WorkspaceMedia, "id" | "path">) {
  const name = row.path.slice(row.path.lastIndexOf("/") + 1)
  // The thumbnail's reserved name is also a valid source filename. Give
  // the original a distinct cache key while keeping its download name.
  const prefix = name === THUMB_NAME ? "original/" : ""
  return `/api/workspace/snapshot/${row.id}/${prefix}${encodeURIComponent(name)}`
}

/** Chat-size copy of a snapshot (its own URL, served like the original). */
export const THUMB_NAME = "thumb.webp"
/** Thumbnails are at most this wide: the chat column, with room for denser screens. */
export const THUMB_WIDTH = 1280

export function thumbUrlFor(row: Pick<WorkspaceMedia, "id">) {
  return `/api/workspace/snapshot/${row.id}/${THUMB_NAME}`
}

function mediaFilePath(id: string) {
  return join(MEDIA_DIR, id)
}

function thumbFilePath(id: string) {
  return `${join(MEDIA_DIR, id)}.thumb`
}

function removeMediaFile(id: string) {
  for (const file of [mediaFilePath(id), thumbFilePath(id)])
    try {
      unlinkSync(file)
    } catch {
      // already gone
    }
}

function basicAuth(password: string) {
  return {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
  }
}

type MessageLike = {
  info?: { id?: unknown; role?: unknown; time?: { completed?: unknown } }
  parts?: { type?: unknown; text?: unknown; url?: unknown }[] | undefined
}[]

export function collectTargets(
  message: MessageLike[number],
  now: number,
): { messageId: string; path: string; kind: Kind }[] {
  const info = message?.info
  const messageId = typeof info?.id === "string" ? info.id : ""
  if (!messageId || info?.role !== "assistant") return []
  const completed =
    typeof info?.time?.completed === "number" ? info.time.completed : null
  if (completed == null || now - completed > RECENT_WINDOW_MS) return []
  const out = new Map<string, Kind>()
  const consider = (raw: string) => {
    if (raw.length > 4096 || out.size >= ADOPT_MAX) return
    const image = workspaceImagePath(raw)
    if (image) return out.set(image, "image")
    const video = workspaceVideoPath(raw)
    if (video) return out.set(video, "video")
    const model = workspaceModel3dPath(raw)
    if (model) out.set(model, "model3d")
  }
  for (const part of message.parts ?? []) {
    if (out.size >= ADOPT_MAX) break
    if (typeof part?.url === "string") consider(part.url)
    if (typeof part?.text !== "string") continue
    for (const match of part.text.matchAll(/\[[^[\]]*\]\(([^)\s]+)\)/g)) {
      if (out.size >= ADOPT_MAX) break
      consider(match[1] ?? "")
    }
    for (const [line] of part.text.matchAll(/[^\n]+/g)) {
      if (out.size >= ADOPT_MAX) break
      consider(line.trim())
    }
  }
  return [...out].map(([path, kind]) => ({ messageId, path, kind }))
}

type Kind = "image" | "video" | "model3d"

function decodeKind(kind: Kind, payload: unknown) {
  if (kind === "image") return decodeWorkspaceImage(payload)
  if (kind === "video") return decodeWorkspaceVideo(payload)
  return decodeWorkspaceModel3d(payload)
}

export type Raster = { bytes: Uint8Array; mime: string }

const THUMBNAIL_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])

/**
 * The runtime's own image pipeline (`Bun.Image`), or null on a runtime
 * without it: snapshots are then served whole, as before.
 */
function imageApi(): typeof Bun.Image | null {
  return typeof Bun.Image === "function" ? Bun.Image : null
}

/**
 * A chat-size WebP of an image snapshot and the pixel size the image
 * shows at (EXIF orientation applied). Chat showed full-size files —
 * megabytes each for a few hundred pixels of column. Animated GIFs keep
 * their frames: they are served whole. The decode and the encode run off
 * the JavaScript thread; null when there is nothing to show but the
 * original.
 */
export async function thumbnailOf(image: Raster): Promise<{
  webp: Uint8Array
  width: number
  height: number
} | null> {
  const Image = imageApi()
  if (!Image || !THUMBNAIL_MIMES.has(image.mime)) return null
  try {
    // Bytes, never a path: a path would read any file. The runtime sniffs
    // the format from them and refuses images past its pixel budget.
    const sized = await new Image(image.bytes).metadata()
    if (sized.width <= 0 || sized.height <= 0) return null
    const webp = await new Image(image.bytes)
      .resize(Math.min(THUMB_WIDTH, sized.width))
      .webp({ quality: 80 })
      .bytes()
    return { webp, width: sized.width, height: sized.height }
  } catch {
    // not decodable: the original is served whole
    return null
  }
}

export async function snapshotOne(
  db: Db,
  userId: string,
  sessionId: string,
  base: string,
  auth: HeadersInit,
  target: { messageId: string; path: string; kind: Kind },
  vault?: { albumTitle: string } | null,
) {
  if (mediaCapMb(db) === 0 && (!vault || vaultCapMb(db) === 0)) return
  using job = mediaJob(db, userId, sessionId)
  const upstream = await fetchWorkspaceContent(
    `${base}/file/content?path=${encodeURIComponent(target.path)}`,
    auth,
    target.kind,
    job.signal,
  )
  if (!upstream || job.signal.aborted) return
  const decoded = decodeKind(target.kind, upstream.payload)
  if (!decoded) return
  // A single item that cannot fit would evict the entire store, then
  // itself. The vault has a separate cap and may still want this item.
  const fits = () => decoded.bytes.byteLength <= mediaCapMb(db) * 1024 * 1024
  const raster = fits() ? await thumbnailOf(decoded).catch(() => null) : null
  if (job.signal.aborted) return
  if (fits()) {
    const id = crypto.randomUUID()
    mkdirSync(MEDIA_DIR, { recursive: true })
    let created = false
    try {
      writeFileSync(mediaFilePath(id), decoded.bytes)
      if (raster?.webp) writeFileSync(thumbFilePath(id), raster.webp)
      created = db.createWorkspaceMedia({
        id,
        userId,
        sessionId,
        messageId: target.messageId,
        path: target.path,
        mime: decoded.mime,
        bytes: decoded.bytes.byteLength,
        width: raster?.width ?? null,
        height: raster?.height ?? null,
        createdAt: Date.now(),
      })
    } finally {
      if (!created) removeMediaFile(id)
    }
    if (created) pruneWorkspaceMedia(db)
  }
  if (!vault) return
  try {
    fileCapturedBytes(db, {
      userId,
      sessionId,
      messageId: target.messageId,
      path: target.path,
      bytes: decoded.bytes,
      mime: decoded.mime,
      kind: target.kind,
      albumTitle: vault.albumTitle,
    })
  } catch {
    return
  }
}

async function sessionTitle(
  base: string,
  auth: HeadersInit,
  sessionId: string,
  signal: AbortSignal,
) {
  const result = await fetchWorkspaceJson(
    `${base}/session/${encodeURIComponent(sessionId)}`,
    auth,
    1024 * 1024,
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  ).catch(() => null)
  const body = result?.payload as { title?: unknown } | null
  return typeof body?.title === "string" ? body.title : null
}

/** Prune oldest snapshots until total size fits under the configured cap. */
export function pruneWorkspaceMedia(db: Db) {
  let total = db.workspaceMediaUsedBytes()
  const capBytes = mediaCapMb(db) * 1024 * 1024
  while (total > capBytes) {
    const rows = db.workspaceMediaOldest(20)
    if (rows.length === 0) break
    for (const row of rows) {
      if (total <= capBytes) return
      db.deleteWorkspaceMedia([row.id])
      removeMediaFile(row.id)
      total -= row.bytes
    }
  }
}

export async function captureSessionMedia(
  db: Db,
  userId: string,
  sessionId: string,
) {
  try {
    if (!mediaCapMb(db) && !vaultCapMb(db)) return
    using job = mediaJob(db, userId, sessionId)
    const desktop = db.desktop(userId)
    if (!desktop) return
    const base = await endpoint(userId, "opencode", 4096)
    if (job.signal.aborted) return
    const auth = basicAuth(desktop.opencodePassword)
    // Idle capture only needs recently completed turns. Older media is
    // adopted separately from the dashboard's visible message window.
    const result = await fetchWorkspaceJson(
      `${base}/session/${encodeURIComponent(sessionId)}/message?limit=${TAIL_MESSAGES}`,
      auth,
      32 * 1024 * 1024,
      AbortSignal.any([job.signal, AbortSignal.timeout(10_000)]),
    )
    if (job.signal.aborted) return
    const body = result?.payload as MessageLike | null
    if (!Array.isArray(body)) return
    const now = Date.now()
    const pending = body
      .slice(-TAIL_MESSAGES)
      .flatMap((message) => collectTargets(message, now))
    if (pending.length === 0) return
    const remoteTitle = vaultCapMb(db)
      ? await sessionTitle(base, auth, sessionId, job.signal)
      : null
    if (job.signal.aborted) return
    const storedTitle = db.threadTitle(userId, sessionId)?.title ?? ""
    // A missing title cannot rule out a hidden worker or cron session.
    const vault =
      remoteTitle === null ? null : vaultCaptureFor(storedTitle, remoteTitle)
    await adoptTargets(
      db,
      userId,
      sessionId,
      base,
      auth,
      pending.slice(-ADOPT_MAX),
      vault,
    )
  } catch {
    // capture is best-effort; the chat falls back to the live path
  }
}

const queues = new Map<string, Promise<void>>()

/** Serializes capture per user so many idle events cannot stampede the desktop. */
export function queueCapture(db: Db, userId: string, sessionId: string) {
  queueMedia(queues, db, userId, sessionId, () =>
    captureSessionMedia(db, userId, sessionId),
  )
}

/** EventHub observer entry: capture media when a turn goes idle. */
export function onUpstreamEvent(
  db: Db,
  userId: string,
  event: {
    type?: unknown
    properties?: unknown
  },
) {
  if (event.type !== "session.idle") return
  const props = event.properties as { sessionID?: unknown } | undefined
  const sessionId = props?.sessionID
  if (typeof sessionId === "string" && sessionId)
    queueCapture(db, userId, sessionId)
}

/** Deletes snapshots (rows + files) for one thread. */
export function deleteSessionMedia(db: Db, userId: string, sessionId: string) {
  cancelMedia(db, userId, sessionId)
  const rows = db.workspaceMediaForSession(userId, sessionId)
  db.deleteWorkspaceMedia(rows.map((row) => row.id))
  for (const row of rows) removeMediaFile(row.id)
}

/** Deletes every snapshot (rows + files) a user owns. */
export function deleteUserMedia(db: Db, userId: string) {
  cancelMedia(db, userId)
  const rows = db.workspaceMediaForUser(userId)
  db.deleteWorkspaceMedia(rows.map((row) => row.id))
  for (const row of rows) removeMediaFile(row.id)
}
