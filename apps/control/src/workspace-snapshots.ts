import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Db, WorkspaceMedia } from "@open-bot/db"
import { endpoint } from "./docker"
import { dataDir } from "./env"
import { imageSize } from "./image-size"
import { fileCapturedBytes, vaultCaptureFor } from "./media-vault"
import { decodeWorkspaceImage, workspaceImagePath } from "./workspace-image"
import {
  decodeWorkspaceModel3d,
  workspaceModel3dPath,
} from "./workspace-model3d"
import { decodeWorkspaceVideo, workspaceVideoPath } from "./workspace-video"

export const MEDIA_DIR = join(dataDir, "workspace-media")
export const MEDIA_CAP_KEY = "media_snapshot_cap_mb"
export const DEFAULT_MEDIA_CAP_MB = 3072
export const MAX_MEDIA_CAP_MB = 102400

// Only messages whose turn finished recently are snapshotted: their bytes are
// still the ones the message showed. Older messages fall back to the live path.
const RECENT_WINDOW_MS = 10 * 60_000
const FILE_TIMEOUT_MS = 30_000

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

/** Reads each target once and stores it; one already stored is left alone. */
export async function adoptTargets(
  db: Db,
  userId: string,
  sessionId: string,
  base: string,
  auth: HeadersInit,
  targets: { messageId: string; path: string; kind: Kind }[],
) {
  const existing = new Set(
    db
      .workspaceMediaForSession(userId, sessionId)
      .map((row) => `${row.messageId}\n${row.path}`),
  )
  for (const target of targets) {
    const key = `${target.messageId}\n${target.path}`
    if (existing.has(key)) continue
    existing.add(key)
    await snapshotOne(db, userId, sessionId, base, auth, target).catch(() => {})
  }
  pruneWorkspaceMedia(db)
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
  const previous = adoptQueues.get(userId) ?? Promise.resolve()
  const next = previous
    .catch(() => {})
    .then(async () => {
      try {
        const { base, auth } = await source()
        await adoptTargets(db, userId, sessionId, base, auth, pending)
      } catch {
        // the desktop stopped or would not answer: the next open asks again
      }
    })
    .finally(() => {
      if (adoptQueues.get(userId) === next) adoptQueues.delete(userId)
    })
  adoptQueues.set(userId, next)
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
  return `/api/workspace/snapshot/${row.id}/${encodeURIComponent(name)}`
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
    const image = workspaceImagePath(raw)
    if (image) return out.set(image, "image")
    const video = workspaceVideoPath(raw)
    if (video) return out.set(video, "video")
    const model = workspaceModel3dPath(raw)
    if (model) out.set(model, "model3d")
  }
  for (const part of message.parts ?? []) {
    if (typeof part?.url === "string") consider(part.url)
    if (typeof part?.text !== "string") continue
    for (const match of part.text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g))
      consider(match[1] ?? "")
    for (const line of part.text.split("\n")) consider(line.trim())
  }
  return [...out].map(([path, kind]) => ({ messageId, path, kind }))
}

type Kind = "image" | "video" | "model3d"

function decodeKind(kind: Kind, payload: unknown) {
  if (kind === "image") return decodeWorkspaceImage(payload)
  if (kind === "video") return decodeWorkspaceVideo(payload)
  return decodeWorkspaceModel3d(payload)
}

type Sharp = typeof import("sharp").default
let sharpModule: Sharp | null | undefined

/**
 * The image library behind thumbnails, or null where its native build
 * does not load: the dashboard then shows snapshots whole, as before.
 */
export async function loadSharp(): Promise<Sharp | null> {
  if (sharpModule === undefined)
    sharpModule = await import("sharp")
      .then((module) => module.default)
      .catch(() => null)
  return sharpModule
}

export type Raster = { bytes: Uint8Array; mime: string }

/**
 * A chat-size WebP of an image snapshot and the pixel size the image
 * shows at (EXIF orientation applied). Chat showed full-size files —
 * megabytes each for a few hundred pixels of column. Animated GIFs keep
 * their frames: they are served whole.
 */
export async function thumbnailOf(image: Raster): Promise<{
  webp: Buffer | null
  width: number
  height: number
} | null> {
  if (
    image.mime !== "image/png" &&
    image.mime !== "image/jpeg" &&
    image.mime !== "image/webp"
  )
    return null
  const stored = imageSize(image.bytes)
  if (!stored) return null
  const sharp = await loadSharp()
  if (!sharp) return { webp: null, ...stored }
  try {
    const webp = await sharp(image.bytes)
      .rotate()
      .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer()
    const sized = imageSize(new Uint8Array(webp))
    if (!sized) return { webp: null, ...stored }
    // A downscaled thumbnail keeps the shown aspect, so the shown size is
    // the stored one — swapped when the orientation turned the image. One
    // that was not downscaled is the shown size itself.
    const aspect = sized.width / sized.height
    const turned =
      Math.abs(aspect - stored.height / stored.width) <
      Math.abs(aspect - stored.width / stored.height)
    const shown =
      sized.width >= THUMB_WIDTH
        ? turned
          ? { width: stored.height, height: stored.width }
          : stored
        : sized
    return { webp, ...shown }
  } catch {
    return { webp: null, ...stored }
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
  const upstream = await fetch(
    `${base}/file/content?path=${encodeURIComponent(target.path)}`,
    { headers: auth, signal: AbortSignal.timeout(FILE_TIMEOUT_MS) },
  )
  if (!upstream.ok) return
  const decoded = decodeKind(
    target.kind,
    await upstream.json().catch(() => null),
  )
  if (!decoded) return
  const id = crypto.randomUUID()
  const raster = await thumbnailOf(decoded).catch(() => null)
  mkdirSync(MEDIA_DIR, { recursive: true })
  writeFileSync(mediaFilePath(id), decoded.bytes)
  if (raster?.webp) writeFileSync(thumbFilePath(id), raster.webp)
  const pixels = raster
  const created = db.createWorkspaceMedia({
    id,
    userId,
    sessionId,
    messageId: target.messageId,
    path: target.path,
    mime: decoded.mime,
    bytes: decoded.bytes.byteLength,
    width: pixels?.width ?? null,
    height: pixels?.height ?? null,
    createdAt: Date.now(),
  })
  if (!created) removeMediaFile(id)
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
) {
  try {
    const res = await fetch(
      `${base}/session/${encodeURIComponent(sessionId)}`,
      {
        headers: auth,
        signal: AbortSignal.timeout(10_000),
      },
    )
    if (!res.ok) return ""
    const body = (await res.json().catch(() => null)) as {
      title?: unknown
    } | null
    return typeof body?.title === "string" ? body.title : ""
  } catch {
    return ""
  }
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
    const desktop = db.desktop(userId)
    if (!desktop) return
    const base = await endpoint(userId, "opencode", 4096)
    const auth = basicAuth(desktop.opencodePassword)
    const res = await fetch(
      `${base}/session/${encodeURIComponent(sessionId)}/message`,
      { headers: auth, signal: AbortSignal.timeout(10_000) },
    )
    if (!res.ok) return
    const body = (await res.json().catch(() => null)) as MessageLike | null
    if (!Array.isArray(body)) return
    const now = Date.now()
    const pending = body.flatMap((message) => collectTargets(message, now))
    if (pending.length === 0) return
    const remoteTitle = await sessionTitle(base, auth, sessionId)
    const storedTitle = db.threadTitle(userId, sessionId)?.title ?? ""
    const vault = vaultCaptureFor(storedTitle, remoteTitle)
    const existing = new Set(
      db
        .workspaceMediaForSession(userId, sessionId)
        .map((row) => `${row.messageId}\n${row.path}`),
    )
    for (const target of pending) {
      if (existing.has(`${target.messageId}\n${target.path}`)) continue
      existing.add(`${target.messageId}\n${target.path}`)
      await snapshotOne(db, userId, sessionId, base, auth, target, vault).catch(
        () => {},
      )
    }
  } catch {
    // capture is best-effort; the chat falls back to the live path
  } finally {
    pruneWorkspaceMedia(db)
  }
}

const queues = new Map<string, Promise<void>>()

/** Serializes capture per user so many idle events cannot stampede the desktop. */
export function queueCapture(db: Db, userId: string, sessionId: string) {
  const prev = queues.get(userId) ?? Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(() => captureSessionMedia(db, userId, sessionId))
    .finally(() => {
      if (queues.get(userId) === next) queues.delete(userId)
    })
  queues.set(userId, next)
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
  const rows = db.workspaceMediaForSession(userId, sessionId)
  db.deleteWorkspaceMedia(rows.map((row) => row.id))
  for (const row of rows) removeMediaFile(row.id)
}

/** Deletes every snapshot (rows + files) a user owns. */
export function deleteUserMedia(db: Db, userId: string) {
  const rows = db.workspaceMediaForUser(userId)
  db.deleteWorkspaceMedia(rows.map((row) => row.id))
  for (const row of rows) removeMediaFile(row.id)
}
