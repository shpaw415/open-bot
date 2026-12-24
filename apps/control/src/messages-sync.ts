import {
  contentVersion,
  type ScreenOutcomeSync,
  type SyncReply,
  type SyncRequest,
} from "../../../packages/message-sync"
import { readBoundedBytes } from "./body-limit"
import { HttpError } from "./http-error"
import type { HarnessSteps } from "./harness-steps"
import { trimDashboardMessages } from "./messages-trim"

const MAX_KNOWN = 100_000
const MAX_BODY = 12_000_000
const BATCH_SIZE = 100
const BATCH_BYTES = 2_000_000

type Row = { id: string; user: boolean; version: string; message: unknown }
type Scope = { userId: string; kind: "desktop" | "sandbox" }
type Snapshot = {
  scope: string
  digest: string
  orderDigest: string
  rows: Map<string, { position: number; payload: string; version: string }>
  size: number
  expires: number
  timer: ReturnType<typeof setTimeout>
}

// Hold only undelivered, trimmed bodies. Bound serialized storage, row
// overhead, count and lifetime even when clients abandon their backfills.
const MAX_CACHE = 64 * 1024 * 1024
const CACHE_TTL = 30_000
const snapshots = new Map<string, Snapshot>()
let cacheSize = 0

function discard(token: string) {
  const snapshot = snapshots.get(token)
  if (!snapshot) return
  clearTimeout(snapshot.timer)
  cacheSize -= snapshot.size
  snapshots.delete(token)
}

function remember(scope: string, digest: string, orderDigest: string, pending: Row[]) {
  if (pending.length > MAX_KNOWN) return
  const rows: Snapshot["rows"] = new Map()
  let size = 0
  for (const row of pending) {
    const payload = JSON.stringify(row.message)
    size += 2 * (payload.length + row.id.length) + 256
    if (size > MAX_CACHE / 2) return
    rows.set(row.id, { position: rows.size, payload, version: row.version })
  }
  while (snapshots.size >= 16 || cacheSize + size > MAX_CACHE)
    discard(snapshots.keys().next().value!)
  const token = crypto.randomUUID()
  const timer = setTimeout(() => discard(token), CACHE_TTL)
  timer.unref()
  snapshots.set(token, { scope, digest, orderDigest, rows, size, expires: Date.now() + CACHE_TTL, timer })
  cacheSize += size
  return token
}

function backfill(scope: string, request: SyncRequest, screenOutcome?: ScreenOutcomeSync | null): SyncReply | undefined {
  const token = request.backfill
  if (!token || !request.want?.length) return
  const snapshot = snapshots.get(token)
  if (!snapshot || snapshot.scope !== scope || snapshot.orderDigest !== request.orderDigest ||
    snapshot.expires <= Date.now()) return
  const ids = [...new Set(request.want)]
  if (ids.some(id => !snapshot.rows.has(id))) return
  ids.sort((a, b) => snapshot.rows.get(b)!.position - snapshot.rows.get(a)!.position)
  const updates: NonNullable<SyncReply["updates"]> = []
  let bytes = 0
  for (const id of ids) {
    const row = snapshot.rows.get(id)!
    if (updates.length && (updates.length >= (request.limit ?? BATCH_SIZE) ||
      bytes + row.payload.length > BATCH_BYTES)) break
    updates.push({ id, version: row.version, message: JSON.parse(row.payload) })
    bytes += row.payload.length
    snapshot.rows.delete(id)
  }
  if (!snapshot.rows.size) discard(token)
  const remaining = ids.slice(updates.length)
  return {
    digest: snapshot.digest, orderDigest: snapshot.orderDigest, backfill: token,
    updates, pending: remaining.length > 0,
    ...(remaining.length ? { remaining } : {}),
    ...(screenOutcome !== undefined ? { screenOutcome } : {}),
  }
}

export function parseSyncRequest(body: unknown): SyncRequest {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error("invalid sync request")
  const row = body as SyncRequest
  if (row.limit !== undefined &&
    (!Number.isInteger(row.limit) || row.limit < 1 || row.limit > 1000))
    throw new Error("invalid sync batch limit")
  for (const digest of [row.digest, row.orderDigest]) {
    if (
      digest !== undefined &&
      (typeof digest !== "string" ||
        (digest !== "" && !/^[a-f0-9]{64}$/.test(digest)))
    ) throw new Error("invalid sync digest")
  }
  if (
    row.known !== undefined &&
    (!Array.isArray(row.known) ||
      row.known.length > MAX_KNOWN ||
      row.known.some((item) =>
        !Array.isArray(item) || item.length !== 2 ||
        typeof item[0] !== "string" || !item[0] || item[0].length > 256 ||
        typeof item[1] !== "string" || !/^[a-f0-9]{64}$/.test(item[1]),
      ))
  ) throw new Error("invalid message manifest")
  if (
    row.want !== undefined &&
    (!Array.isArray(row.want) || row.want.length > 1000 ||
      row.want.some((id) => typeof id !== "string" || !id || id.length > 256))
  ) throw new Error("invalid missing message list")
  if (row.backfill !== undefined && (
    typeof row.backfill !== "string" || !/^[a-f0-9-]{36}$/.test(row.backfill) ||
    !row.want?.length || row.known !== undefined || row.digest !== undefined
  )) throw new Error("invalid backfill handle")
  return row
}

export async function syncMessages(
  messages: unknown[],
  request: SyncRequest,
  screenOutcome?: ScreenOutcomeSync | null,
  live?: HarnessSteps,
  cacheScope?: string,
): Promise<SyncReply> {
  trimDashboardMessages(messages, undefined, live)
  const rows: Row[] = []
  // Sequential hashing avoids allocating a second full transcript worth of
  // canonical JSON at once on large conversations.
  for (const message of messages) {
    const info = (message as { info?: { id?: unknown; role?: string } })?.info
    if (typeof info?.id !== "string" || !info.id) continue
    rows.push({
      id: info.id,
      user: info.role === "user",
      version: await contentVersion(message),
      message,
    })
  }
  const order: [string, boolean][] = rows.map((row) => [row.id, row.user])
  const digest = await contentVersion(rows.map((row) => [row.id, row.version]))
  const outcomeField =
    screenOutcome !== undefined ? { screenOutcome } : {}
  if (request.digest === digest) return { digest, unchanged: true, ...outcomeField }
  // Warm, unchanged syncs use one digest in each direction, not N hashes.
  if (!request.known && !request.want?.length) return { digest, needsManifest: true }
  const known = new Map(request.known)
  const wanted = request.want?.length ? new Set(request.want) : null
  const changed = rows.filter((row) =>
    wanted ? wanted.has(row.id) : known.get(row.id) !== row.version,
  )
  const updates: NonNullable<SyncReply["updates"]> = []
  const batchSize = Math.min(request.limit ?? BATCH_SIZE, 1000)
  let bytes = 0
  // Newest first: a cold browser paints the latest page before backfilling.
  for (let i = changed.length - 1; i >= 0; i--) {
    const row = changed[i]
    const size = JSON.stringify(row.message).length
    if (
      updates.length &&
      (updates.length >= batchSize || bytes + size > BATCH_BYTES)
    ) break
    updates.push({ id: row.id, version: row.version, message: row.message })
    bytes += size
  }
  const orderDigest = await contentVersion(order)
  const pending = changed.slice(0, changed.length - updates.length)
  const token = cacheScope && !wanted && pending.length
    ? remember(cacheScope, digest, orderDigest, pending) : undefined
  return {
    digest,
    orderDigest,
    // Never rewrite order during want-only backfill batches: a new tip message
    // added concurrently is outside `wanted`, so emitting a newer order here
    // would insert NULL-payload rows at the top of SQLite and stall page().
    ...(!wanted && request.orderDigest !== orderDigest ? { order } : {}),
    ...(pending.length ? { remaining: pending.reverse().map((row) => row.id) } : {}),
    ...(token ? { backfill: token } : {}),
    updates,
    pending: updates.length < changed.length,
    ...outcomeField,
  }
}

/** Runs only behind the same session-cookie routing as the message list. */
export async function serveMessageSync(
  req: Request,
  base: string,
  headers: HeadersInit,
  sessionId: string,
  screenOutcome?: ScreenOutcomeSync | null,
  live?: HarnessSteps,
  scope?: Scope,
): Promise<Response> {
  const request = await readSyncRequest(req)
  if (request instanceof Response) return request
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } })
  try {
    // The route reauthorizes every request. Bind a continuation to that
    // account, daemon incarnation and thread without retaining credentials.
    const auth = new Headers(headers).get("authorization")
    const key = scope && auth && (request.known || request.backfill)
      ? await contentVersion([scope.userId, scope.kind, base, auth, sessionId])
      : undefined
    if (key && request.backfill) {
      const cached = backfill(key, request, screenOutcome)
      if (cached) return json(cached)
    }
    const upstream = await fetch(
      new URL(`/session/${encodeURIComponent(sessionId)}/message`, base),
      {
        headers,
        signal: req.signal
          ? AbortSignal.any([req.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      },
    )
    if (!upstream.ok)
      return json({ error: "message sync failed" }, upstream.status === 404 ? 404 : 502)
    const messages: unknown = await upstream.json()
    if (!Array.isArray(messages))
      return json({ error: "invalid message list" }, 502)
    return json(await syncMessages(messages, request, screenOutcome, live, key))
  } catch {
    return json({ error: "message sync failed" }, 502)
  }
}

export async function readSyncRequest(
  req: Request,
  signal?: AbortSignal,
): Promise<SyncRequest | Response> {
  try {
    const bytes = await readBoundedBytes(req, MAX_BODY, undefined, undefined, signal)
    return parseSyncRequest(JSON.parse(new TextDecoder().decode(bytes)))
  } catch (error) {
    const tooLarge = error instanceof HttpError && error.status === 413
    return Response.json(
      { error: tooLarge ? "sync manifest too large" : "invalid message sync request" },
      { status: tooLarge ? 413 : 400, headers: { "cache-control": "no-store" } },
    )
  }
}
