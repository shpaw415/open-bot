import type {
  Db,
  ThreadDraftRow,
  ThreadDraftTombstone,
  User,
} from "@open-bot/db"
import { csrfErrorForCookieMutation } from "./backup-api"
import type { EventHub, EventsSocketData, HubSocket } from "./events"
import { HttpError } from "./http-error"

export const DRAFT_ID_SHAPE = /^[A-Za-z0-9_-]{8,64}$/
export const DRAFT_TEXT_MAX = 65_536
export const DRAFT_FIELD_MAX = 160
export const MAX_SYNC_MUTATIONS = 60
const MAX_WS_FRAME_BYTES = 262_144
const RATE_WINDOW_MS = 10_000
const RATE_MAX_FRAMES = 120

export type ThreadDraftView = {
  id: string
  text: string
  personaId: string
  dirId: string
  projectId: string
  unlimitedSteps: boolean
  sandboxProfile: string
  modelKey: string
  effort: string
  version: number
  createdAt: number
  updatedAt: number
}

export type ThreadDraftFields = {
  id: string
  text: string
  personaId: string
  dirId: string | null
  projectId: string | null
  unlimitedSteps: boolean
  sandboxProfile: string | null
  modelKey: string | null
  effort: string | null
}

type DraftMutationResult =
  | { id: string; status: "ok"; draft: ThreadDraftView }
  | { id: string; status: "deleted"; tombstone: ThreadDraftTombstone }
  | {
      id: string
      status: "conflict"
      draft?: ThreadDraftView
      tombstone?: ThreadDraftTombstone
    }
  | { id: string; status: "limit"; error: string }
  | { id: string; status: "invalid"; error: string }

type PendingBroadcast =
  | { kind: "updated"; row: ThreadDraftRow }
  | { kind: "deleted"; tombstone: ThreadDraftTombstone }

const socketRate = new WeakMap<HubSocket, { start: number; count: number }>()

function checkSocketRate(ws: HubSocket, now = Date.now()): boolean {
  const entry = socketRate.get(ws)
  if (!entry || now - entry.start >= RATE_WINDOW_MS) {
    socketRate.set(ws, { start: now, count: 1 })
    return true
  }
  if (entry.count >= RATE_MAX_FRAMES) return false
  entry.count += 1
  return true
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function isDraftId(value: unknown): value is string {
  return typeof value === "string" && DRAFT_ID_SHAPE.test(value)
}

export function isMeaningfulDraftFields(fields: ThreadDraftFields): boolean {
  return (
    fields.text.trim().length > 0 ||
    (fields.personaId !== "" && fields.personaId !== "assistant") ||
    Boolean(fields.dirId) ||
    Boolean(fields.projectId) ||
    fields.unlimitedSteps ||
    Boolean(fields.sandboxProfile) ||
    Boolean(fields.modelKey) ||
    Boolean(fields.effort)
  )
}

export function draftView(row: ThreadDraftRow): ThreadDraftView {
  return {
    id: row.id,
    text: row.text,
    personaId: row.personaId || "assistant",
    dirId: row.dirId ?? "",
    projectId: row.projectId ?? "",
    unlimitedSteps: Boolean(row.unlimitedSteps),
    sandboxProfile: row.sandboxProfile ?? "",
    modelKey: row.modelKey ?? "",
    effort: row.effort ?? "",
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function parseOptionalString(
  raw: unknown,
  maxLen: number,
): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null
  if (typeof raw !== "string") return "invalid"
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > maxLen || /\0/.test(trimmed)) return "invalid"
  return trimmed
}

function parseDraftFields(
  raw: unknown,
  fallbackId?: string,
): ThreadDraftFields | { error: string } {
  if (!isPlainObject(raw)) return { error: "draft must be an object" }
  const id = raw.id ?? fallbackId
  if (!isDraftId(id)) return { error: "invalid draft id" }
  const textRaw = raw.text ?? ""
  if (typeof textRaw !== "string") return { error: "text must be a string" }
  if (textRaw.length > DRAFT_TEXT_MAX)
    return { error: "draft text exceeds size limit" }
  const personaRaw = raw.personaId ?? "assistant"
  if (typeof personaRaw !== "string")
    return { error: "personaId must be a string" }
  const personaId = personaRaw.trim() || "assistant"
  if (personaId.length > DRAFT_FIELD_MAX || /\0/.test(personaId))
    return { error: "invalid personaId" }
  const dirId = parseOptionalString(raw.dirId, DRAFT_FIELD_MAX)
  if (dirId === "invalid") return { error: "invalid dirId" }
  const projectId = parseOptionalString(raw.projectId, DRAFT_FIELD_MAX)
  if (projectId === "invalid") return { error: "invalid projectId" }
  const sandboxProfile = parseOptionalString(
    raw.sandboxProfile,
    DRAFT_FIELD_MAX,
  )
  if (sandboxProfile === "invalid") return { error: "invalid sandboxProfile" }
  const modelKey = parseOptionalString(raw.modelKey, DRAFT_FIELD_MAX)
  if (modelKey === "invalid") return { error: "invalid modelKey" }
  const effort = parseOptionalString(raw.effort, 32)
  if (effort === "invalid") return { error: "invalid effort" }
  const unlimitedRaw = raw.unlimitedSteps ?? false
  if (typeof unlimitedRaw !== "boolean")
    return { error: "unlimitedSteps must be a boolean" }
  return {
    id,
    text: textRaw,
    personaId,
    dirId,
    projectId,
    unlimitedSteps: unlimitedRaw,
    sandboxProfile,
    modelKey,
    effort,
  }
}

function parseBaseVersion(raw: unknown): number | null | "invalid" {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0)
    return "invalid"
  return raw
}

function parseSince(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined
  const num = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(num) || num < 0) return undefined
  return Math.floor(num)
}

function emitDraftUpdated(
  hub: EventHub | undefined,
  userId: string,
  row: ThreadDraftRow,
  originTabId?: string,
) {
  hub?.emit(userId, {
    type: "drafts.updated",
    properties: {
      draft: draftView(row),
      ...(originTabId ? { originTabId } : {}),
    },
  })
}

function emitDraftDeleted(
  hub: EventHub | undefined,
  userId: string,
  tombstone: ThreadDraftTombstone,
  originTabId?: string,
) {
  hub?.emit(userId, {
    type: "drafts.deleted",
    properties: {
      id: tombstone.id,
      version: tombstone.version,
      deletedAt: tombstone.deletedAt,
      ...(originTabId ? { originTabId } : {}),
    },
  })
}

function flushBroadcasts(
  hub: EventHub | undefined,
  userId: string,
  broadcasts: PendingBroadcast[],
  originTabId?: string,
) {
  for (const item of broadcasts) {
    if (item.kind === "updated") {
      emitDraftUpdated(hub, userId, item.row, originTabId)
    } else {
      emitDraftDeleted(hub, userId, item.tombstone, originTabId)
    }
  }
}

function applyUpsert(
  db: Db,
  userId: string,
  fields: ThreadDraftFields,
  baseVersion: number | null,
  broadcasts: PendingBroadcast[],
  now = Date.now(),
): DraftMutationResult {
  if (!isMeaningfulDraftFields(fields)) {
    // Respect baseVersion before auto-deleting so a stale client clearing text
    // never silently deletes concurrent remote edits.
    const del = db.deleteThreadDraft(userId, fields.id, now, { baseVersion })
    if (del.status === "conflict") {
      return {
        id: fields.id,
        status: "conflict",
        draft: draftView(del.draft),
      }
    }
    if (del.status === "deleted") {
      broadcasts.push({ kind: "deleted", tombstone: del.tombstone })
      return { id: fields.id, status: "deleted", tombstone: del.tombstone }
    }
    return {
      id: fields.id,
      status: "deleted",
      tombstone: { id: fields.id, version: 0, deletedAt: now },
    }
  }
  const result = db.upsertThreadDraft(userId, {
    ...fields,
    baseVersion,
    now,
  })
  if (result.status === "ok") {
    broadcasts.push({ kind: "updated", row: result.draft })
    return { id: fields.id, status: "ok", draft: draftView(result.draft) }
  }
  if (result.status === "conflict") {
    if (result.draft.deletedAt !== null) {
      return {
        id: fields.id,
        status: "conflict",
        tombstone: {
          id: result.draft.id,
          version: result.draft.version,
          deletedAt: result.draft.deletedAt,
        },
      }
    }
    return {
      id: fields.id,
      status: "conflict",
      draft: draftView(result.draft),
    }
  }
  return {
    id: fields.id,
    status: "limit",
    error: "Too many drafts saved (maximum 50)",
  }
}

function applyDelete(
  db: Db,
  userId: string,
  id: string,
  broadcasts: PendingBroadcast[],
  now = Date.now(),
): DraftMutationResult {
  const del = db.deleteThreadDraft(userId, id, now)
  if (del.status === "deleted") {
    broadcasts.push({ kind: "deleted", tombstone: del.tombstone })
    return { id, status: "deleted", tombstone: del.tombstone }
  }
  return {
    id,
    status: "deleted",
    tombstone: { id, version: 0, deletedAt: now },
  }
}

function applySyncBatch(
  db: Db,
  userId: string,
  rawMutations: unknown,
  since: number | undefined,
  opts?: { noSnapshot?: boolean },
): {
  results: DraftMutationResult[]
  drafts: ThreadDraftView[]
  deleted: ThreadDraftTombstone[]
  full: boolean
  serverNow: number
  broadcasts: PendingBroadcast[]
} {
  const results: DraftMutationResult[] = []
  const broadcasts: PendingBroadcast[] = []
  const now = Date.now()
  if (Array.isArray(rawMutations)) {
    for (const raw of rawMutations.slice(0, MAX_SYNC_MUTATIONS)) {
      if (!isPlainObject(raw)) {
        results.push({ id: "", status: "invalid", error: "invalid mutation" })
        continue
      }
      const kind = raw.kind
      if (kind === "delete") {
        if (!isDraftId(raw.id)) {
          results.push({
            id: typeof raw.id === "string" ? raw.id : "",
            status: "invalid",
            error: "invalid draft id",
          })
          continue
        }
        results.push(applyDelete(db, userId, raw.id, broadcasts, now))
        continue
      }
      if (kind === "upsert") {
        const parsed = parseDraftFields(
          raw.draft ?? raw,
          typeof raw.id === "string" ? raw.id : undefined,
        )
        if ("error" in parsed) {
          results.push({
            id: typeof raw.id === "string" ? raw.id : "",
            status: "invalid",
            error: parsed.error,
          })
          continue
        }
        const baseVersion = parseBaseVersion(raw.baseVersion)
        if (baseVersion === "invalid") {
          results.push({
            id: parsed.id,
            status: "invalid",
            error: "invalid baseVersion",
          })
          continue
        }
        results.push(
          applyUpsert(db, userId, parsed, baseVersion, broadcasts, now),
        )
        continue
      }
      results.push({
        id: typeof raw.id === "string" ? raw.id : "",
        status: "invalid",
        error: "unknown mutation kind",
      })
    }
  }
  const serverNow = Date.now()
  if (opts?.noSnapshot) {
    return {
      results,
      drafts: [],
      deleted: [],
      full: false,
      serverNow,
      broadcasts,
    }
  }
  const snapshot = db.threadDrafts(userId, { since, now: serverNow })
  return {
    results,
    drafts: snapshot.drafts.map(draftView),
    deleted: snapshot.deleted,
    full: snapshot.full,
    serverNow,
    broadcasts,
  }
}

function safeSend(ws: HubSocket, frame: { type: string; properties: unknown }) {
  try {
    ws.send(JSON.stringify(frame))
  } catch {
    // Socket closed; disconnect handler detaches it.
  }
}

/**
 * Announces this socket's `tabId` immediately on connect so the client can
 * reliably suppress its own echoed broadcasts before its first sync completes.
 */
export function sendDraftsHello(ws: HubSocket, data: EventsSocketData): void {
  if (!data.tabId) return
  safeSend(ws, {
    type: "drafts.hello",
    properties: { tabId: data.tabId },
  })
}

function activeSocketUser(
  ws: HubSocket,
  data: EventsSocketData,
  db: Db,
): User | null {
  const { userId, sessionTokenHash, sessionExpiresAt } = data
  if (!userId) return null
  if (sessionExpiresAt && sessionExpiresAt <= Date.now()) {
    try {
      ws.close?.(1008, "session_expired")
    } catch {}
    return null
  }
  if (sessionTokenHash) {
    const session = db.sessionByHash(sessionTokenHash)
    if (!session || session.userId !== userId || session.expiresAt <= Date.now()) {
      try {
        ws.close?.(1008, "session_revoked")
      } catch {}
      return null
    }
  }
  const user = db.userById(userId)
  if (!user || user.disabled || user.mustChangePassword) {
    try {
      ws.close?.(1008, "session_revoked")
    } catch {}
    return null
  }
  return user
}

/**
 * Bidirectional WebSocket handler for `drafts.*` frames on `/api/events`.
 * Returns true if the frame belonged to the drafts channel (handled or rejected),
 * false if it should pass through to other handlers (e.g. ui-control).
 */
export function handleThreadDraftFrame(
  ws: HubSocket,
  data: EventsSocketData,
  rawMessage: string | Buffer | ArrayBuffer | Uint8Array,
  db: Db,
  hub: EventHub,
): boolean {
  // Check raw byte length BEFORE decoding binary payloads to UTF-8.
  const byteLength =
    typeof rawMessage === "string"
      ? Buffer.byteLength(rawMessage, "utf8")
      : rawMessage.byteLength
  if (byteLength > MAX_WS_FRAME_BYTES) {
    const head =
      typeof rawMessage === "string"
        ? rawMessage.slice(0, 128)
        : Buffer.from(
            rawMessage instanceof ArrayBuffer
              ? new Uint8Array(rawMessage, 0, Math.min(128, rawMessage.byteLength))
              : rawMessage.subarray(0, 128),
          ).toString("utf8")
    if (head.includes('"drafts.')) {
      safeSend(ws, {
        type: "drafts.error",
        properties: { code: "payload_too_large", error: "Draft frame too large" },
      })
      return true
    }
    return false
  }
  const text =
    typeof rawMessage === "string"
      ? rawMessage
      : Buffer.from(
          rawMessage instanceof ArrayBuffer
            ? new Uint8Array(rawMessage)
            : rawMessage,
        ).toString("utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== "string") return false
  if (!parsed.type.startsWith("drafts.")) return false

  const user = activeSocketUser(ws, data, db)
  if (!user) return true

  const props = isPlainObject(parsed.properties) ? parsed.properties : {}
  const requestId =
    typeof props.requestId === "string" ? props.requestId.slice(0, 64) : undefined
  const originTabId = data.tabId

  if (!checkSocketRate(ws)) {
    safeSend(ws, {
      type: "drafts.error",
      properties: {
        ...(requestId ? { requestId } : {}),
        code: "rate_limited",
        error: "Too many draft sync frames; retry shortly",
      },
    })
    return true
  }

  if (parsed.type === "drafts.sync") {
    const since = parseSince(props.since)
    const { broadcasts, ...synced } = applySyncBatch(
      db,
      user.id,
      props.mutations,
      since,
    )
    // Reply to originating socket BEFORE broadcasting so the caller processes
    // its own results and learns tabId before any fan-out arrives.
    safeSend(ws, {
      type: "drafts.synced",
      properties: {
        ...(requestId ? { requestId } : {}),
        ...(originTabId ? { tabId: originTabId } : {}),
        ...synced,
      },
    })
    flushBroadcasts(hub, user.id, broadcasts, originTabId)
    return true
  }

  if (parsed.type === "drafts.upsert") {
    const fields = parseDraftFields(props.draft ?? props)
    if ("error" in fields) {
      safeSend(ws, {
        type: "drafts.error",
        properties: {
          ...(requestId ? { requestId } : {}),
          code: "invalid_draft",
          error: fields.error,
        },
      })
      return true
    }
    const baseVersion = parseBaseVersion(props.baseVersion)
    if (baseVersion === "invalid") {
      safeSend(ws, {
        type: "drafts.error",
        properties: {
          ...(requestId ? { requestId } : {}),
          id: fields.id,
          code: "invalid_version",
          error: "invalid baseVersion",
        },
      })
      return true
    }
    const broadcasts: PendingBroadcast[] = []
    const result = applyUpsert(db, user.id, fields, baseVersion, broadcasts)
    if (result.status === "ok") {
      safeSend(ws, {
        type: "drafts.ack",
        properties: {
          ...(requestId ? { requestId } : {}),
          ...(originTabId ? { tabId: originTabId } : {}),
          id: result.id,
          draft: result.draft,
        },
      })
    } else if (result.status === "deleted") {
      safeSend(ws, {
        type: "drafts.ack",
        properties: {
          ...(requestId ? { requestId } : {}),
          ...(originTabId ? { tabId: originTabId } : {}),
          id: result.id,
          deleted: true,
          tombstone: result.tombstone,
        },
      })
    } else if (result.status === "conflict") {
      safeSend(ws, {
        type: "drafts.conflict",
        properties: {
          ...(requestId ? { requestId } : {}),
          id: result.id,
          ...(result.draft ? { draft: result.draft } : {}),
          ...(result.tombstone ? { tombstone: result.tombstone } : {}),
        },
      })
    } else {
      safeSend(ws, {
        type: "drafts.error",
        properties: {
          ...(requestId ? { requestId } : {}),
          id: result.id,
          code: result.status === "limit" ? "draft_limit" : "invalid_draft",
          error: result.error,
        },
      })
    }
    flushBroadcasts(hub, user.id, broadcasts, originTabId)
    return true
  }

  if (parsed.type === "drafts.delete") {
    if (!isDraftId(props.id)) {
      safeSend(ws, {
        type: "drafts.error",
        properties: {
          ...(requestId ? { requestId } : {}),
          code: "invalid_draft",
          error: "invalid draft id",
        },
      })
      return true
    }
    const broadcasts: PendingBroadcast[] = []
    const result = applyDelete(db, user.id, props.id, broadcasts)
    if (result.status === "deleted") {
      safeSend(ws, {
        type: "drafts.ack",
        properties: {
          ...(requestId ? { requestId } : {}),
          ...(originTabId ? { tabId: originTabId } : {}),
          id: result.id,
          deleted: true,
          tombstone: result.tombstone,
        },
      })
    }
    flushBroadcasts(hub, user.id, broadcasts, originTabId)
    return true
  }

  safeSend(ws, {
    type: "drafts.error",
    properties: {
      ...(requestId ? { requestId } : {}),
      code: "unknown_type",
      error: `unsupported draft frame: ${parsed.type.slice(0, 48)}`,
    },
  })
  return true
}

/**
 * Lightweight keepalive HTTP sync endpoint for pagehide/tab-close flush
 * when the browser tears down the WebSocket before buffered frames finish.
 * Live updates always travel over the /api/events WebSocket.
 */
async function readDraftSyncJson(req: Request, maxBytes: number): Promise<unknown> {
  const lengthHeader = req.headers.get("content-length")
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, "request body too large", "body_too_large")
    }
  }
  if (!req.body) return {}
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new HttpError(413, "request body too large", "body_too_large")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) return {}
  const combined =
    chunks.length === 1
      ? chunks[0]!
      : (() => {
          const out = new Uint8Array(total)
          let offset = 0
          for (const chunk of chunks) {
            out.set(chunk, offset)
            offset += chunk.byteLength
          }
          return out
        })()
  const text = new TextDecoder().decode(combined)
  if (!text) return {}
  return JSON.parse(text)
}

export async function handleThreadDraftsHttp(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
  expectedOrigin: string,
): Promise<Response | null> {
  if (url.pathname !== "/api/thread-drafts/sync" || req.method !== "POST") {
    return null
  }
  const csrfError = csrfErrorForCookieMutation(req, url, expectedOrigin)
  if (csrfError) return json({ error: csrfError }, 403)
  let rawBody: unknown
  try {
    rawBody = await readDraftSyncJson(req, MAX_WS_FRAME_BYTES)
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status)
    return json({ error: "invalid json" }, 400)
  }
  if (!isPlainObject(rawBody)) return json({ error: "invalid json" }, 400)
  const originTabId =
    typeof rawBody.originTabId === "string"
      ? rawBody.originTabId.slice(0, 64)
      : undefined
  const since = parseSince(rawBody.since)
  const noSnapshot = rawBody.noSnapshot === true
  const { broadcasts, ...synced } = applySyncBatch(
    db,
    user.id,
    rawBody.mutations,
    since,
    { noSnapshot },
  )
  flushBroadcasts(hub, user.id, broadcasts, originTabId)
  if (noSnapshot) return json({ ok: true, serverNow: synced.serverNow })
  return json(synced)
}

/**
 * Atomically consumes a draft when its first message creates a server session.
 * Writes a tombstone even when the draft had not yet reached SQLite so a
 * racing WebSocket `drafts.upsert` can never resurrect an already-sent draft.
 */
export function consumeThreadDraft(
  db: Db,
  userId: string,
  rawDraftId: unknown,
  hub?: EventHub,
): void {
  if (!isDraftId(rawDraftId) || typeof db.deleteThreadDraft !== "function")
    return
  const res = db.deleteThreadDraft(userId, rawDraftId, Date.now(), {
    createTombstoneIfMissing: true,
  })
  if (res.status === "deleted") emitDraftDeleted(hub, userId, res.tombstone)
}

/**
 * Broadcasts drafts updated or tombstoned by a server-side cascading cleanup
 * (persona, folder, project, or sandbox profile deletion) over the WebSocket.
 */
export function broadcastUpdatedDraftsSince(
  db: Db,
  userId: string,
  hub: EventHub | undefined,
  since: number,
): void {
  if (!hub || typeof db.threadDrafts !== "function") return
  const { drafts, deleted } = db.threadDrafts(userId, { since })
  for (const row of drafts) emitDraftUpdated(hub, userId, row)
  for (const tombstone of deleted) emitDraftDeleted(hub, userId, tombstone)
}

/**
 * Notifies all connected tabs/devices for a user that their desktop state
 * (including drafts) was reset so they drop cached drafts immediately.
 */
export function broadcastDraftsReset(
  hub: EventHub | undefined,
  userId: string,
): void {
  hub?.emit(userId, {
    type: "drafts.reset",
    properties: { serverNow: Date.now() },
  })
}
