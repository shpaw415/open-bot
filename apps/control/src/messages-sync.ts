import {
  contentVersion,
  type ScreenOutcomeSync,
  type SyncReply,
  type SyncRequest,
} from "../../../packages/message-sync"
import type { HarnessSteps } from "./harness-steps"
import { trimDashboardMessages } from "./messages-trim"

const MAX_KNOWN = 100_000
const MAX_BODY = 12_000_000
const BATCH_SIZE = 100
const BATCH_BYTES = 2_000_000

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
  return row
}

export async function syncMessages(
  messages: unknown[],
  request: SyncRequest,
  screenOutcome?: ScreenOutcomeSync | null,
  live?: HarnessSteps,
): Promise<SyncReply> {
  trimDashboardMessages(messages, undefined, live)
  const rows: { id: string; user: boolean; version: string; message: unknown }[] = []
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
  const delivered = new Set(updates.map((row) => row.id))
  return {
    digest,
    orderDigest,
    // Never rewrite order during want-only backfill batches: a new tip message
    // added concurrently is outside `wanted`, so emitting a newer order here
    // would insert NULL-payload rows at the top of SQLite and stall page().
    ...(!wanted && request.orderDigest !== orderDigest ? { order } : {}),
    ...(updates.length < changed.length ? {
      remaining: changed.filter((row) => !delivered.has(row.id))
        .reverse().map((row) => row.id),
    } : {}),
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
): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } })
  let request: SyncRequest
  try {
    if (Number(req.headers.get("content-length")) > MAX_BODY)
      return json({ error: "sync manifest too large" }, 413)
    const reader = req.body?.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    if (reader) {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > MAX_BODY) {
          await reader.cancel().catch(() => {})
          return json({ error: "sync manifest too large" }, 413)
        }
        chunks.push(chunk.value)
      }
    }
    request = parseSyncRequest(
      JSON.parse(await new Blob(chunks as BlobPart[]).text()),
    )
  } catch {
    return json({ error: "invalid message sync request" }, 400)
  }
  try {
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
    return json(await syncMessages(messages, request, screenOutcome, live))
  } catch {
    return json({ error: "message sync failed" }, 502)
  }
}
