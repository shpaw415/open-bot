import {
  clearBlankDraft,
  type DraftStorage,
  readBlankDraft,
} from "./draft"
import {
  isEventSocketOpen,
  sendEventSocket,
  subscribeEventSocket,
} from "./hooks"
import { THREAD_KEY } from "./notify"

export const THREAD_DRAFT_ID_SHAPE = /^[A-Za-z0-9_-]{8,64}$/
export const MAX_LOCAL_DRAFTS = 50
export const DRAFT_TEXT_MAX = 65_536
const MAX_STORAGE_BYTES = 512_000
const SYNC_BATCH_MAX_BYTES = 160_000
const KEEPALIVE_MAX_BYTES = 56_000
const DRAFT_PUSH_DEBOUNCE_MS = 500
const STORAGE_WRITE_DEBOUNCE_MS = 250
const MAX_CONFLICT_RETRIES = 3
const MAX_CONSUMED_IDS = 200
const LAST_DRAFT_PREFIX = "draft:"

export type ThreadDraftFields = {
  text: string
  personaId: string
  dirId: string
  projectId: string
  unlimitedSteps: boolean
  sandboxProfile: string
  modelKey: string
  effort: string
}

export type ThreadDraft = ThreadDraftFields & {
  id: string
  version: number
  createdAt: number
  updatedAt: number
}

export type ThreadDraftPatch = Partial<ThreadDraftFields>

export type DraftChange = {
  kind: "local-text" | "local-meta" | "remote" | "sync" | "error"
  id?: string
}

type DraftRecord = ThreadDraft & {
  dirty?: boolean
  pendingDelete?: boolean
  permanentError?: boolean
  baseVersion?: number | null
  baseSnapshot?: ThreadDraftFields | null
}

type StoredDraftState = {
  v: 2
  cursor: number
  drafts: DraftRecord[]
}

export type LastChatTarget =
  | { kind: "thread"; id: string }
  | { kind: "draft"; id: string }
  | null

type DraftSocketEvent = {
  type: string
  properties: Record<string, unknown>
}

type DraftSocketDeps = {
  storage?: DraftStorage | null
  sendSocket?: (frame: {
    type: string
    properties: Record<string, unknown>
  }) => boolean
  subscribeSocket?: (handlers: {
    onOpen?: () => void
    onClose?: () => void
    onDraftEvent?: (event: DraftSocketEvent) => void
  }) => () => void
  isSocketOpen?: () => boolean
  fetchKeepalive?: (url: string, body: string) => void
  now?: () => number
  debounceMs?: number
}

export function defaultThreadDraftFields(): ThreadDraftFields {
  return {
    text: "",
    personaId: "assistant",
    dirId: "",
    projectId: "",
    unlimitedSteps: false,
    sandboxProfile: "",
    modelKey: "",
    effort: "",
  }
}

export function isThreadDraftId(value: unknown): value is string {
  return typeof value === "string" && THREAD_DRAFT_ID_SHAPE.test(value)
}

export function createThreadDraftId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
  return `d_${raw.slice(0, 16)}`
}

export function isThreadDraftMeaningful(fields: ThreadDraftFields): boolean {
  return (
    fields.text.trim().length > 0 ||
    (fields.personaId !== "" && fields.personaId !== "assistant") ||
    fields.dirId !== "" ||
    fields.projectId !== "" ||
    fields.unlimitedSteps ||
    fields.sandboxProfile !== "" ||
    fields.modelKey !== "" ||
    fields.effort !== ""
  )
}

export function threadDraftTitle(draft: Pick<ThreadDraft, "text">): string {
  const first = draft.text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
  if (!first) return ""
  return first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first
}

function fieldsOf(draft: ThreadDraftFields): ThreadDraftFields {
  return {
    text: draft.text,
    personaId: draft.personaId || "assistant",
    dirId: draft.dirId,
    projectId: draft.projectId,
    unlimitedSteps: Boolean(draft.unlimitedSteps),
    sandboxProfile: draft.sandboxProfile,
    modelKey: draft.modelKey,
    effort: draft.effort,
  }
}

function sameFields(a: ThreadDraftFields, b: ThreadDraftFields): boolean {
  return (
    a.text === b.text &&
    a.personaId === b.personaId &&
    a.dirId === b.dirId &&
    a.projectId === b.projectId &&
    a.unlimitedSteps === b.unlimitedSteps &&
    a.sandboxProfile === b.sandboxProfile &&
    a.modelKey === b.modelKey &&
    a.effort === b.effort
  )
}

function utf8Bytes(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).byteLength
  }
  return str.length * 2
}

/**
 * 3-way field-level merge when two tabs/devices edit the same draft concurrently.
 * Disjoint field edits (e.g. persona on device B + text on device A) both survive;
 * when the same field changed on both sides, the local editor's value is kept.
 */
export function mergeDraftConflict(
  base: ThreadDraftFields | null | undefined,
  local: ThreadDraftFields,
  server: ThreadDraftFields,
): ThreadDraftFields {
  const origin = base ?? defaultThreadDraftFields()
  const pick = <K extends keyof ThreadDraftFields>(
    key: K,
  ): ThreadDraftFields[K] => {
    if (local[key] === origin[key]) return server[key]
    if (server[key] === origin[key]) return local[key]
    return local[key]
  }
  return {
    text: pick("text"),
    personaId: pick("personaId") || "assistant",
    dirId: pick("dirId"),
    projectId: pick("projectId"),
    unlimitedSteps: pick("unlimitedSteps"),
    sandboxProfile: pick("sandboxProfile"),
    modelKey: pick("modelKey"),
    effort: pick("effort"),
  }
}

export function threadDraftsStorageKey(userId: string): string {
  return `ob-thread-drafts:v2:${userId}`
}

export function readLastChatTarget(storage?: DraftStorage | null): LastChatTarget {
  const store =
    storage ?? (typeof localStorage === "undefined" ? null : localStorage)
  if (!store) return null
  try {
    const raw = store.getItem(THREAD_KEY) ?? ""
    if (!raw) return null
    if (raw.startsWith(LAST_DRAFT_PREFIX)) {
      const id = raw.slice(LAST_DRAFT_PREFIX.length)
      return isThreadDraftId(id) ? { kind: "draft", id } : null
    }
    return { kind: "thread", id: raw }
  } catch {
    return null
  }
}

export function writeLastChatTarget(
  target: LastChatTarget,
  storage?: DraftStorage | null,
): void {
  const store =
    storage ?? (typeof localStorage === "undefined" ? null : localStorage)
  if (!store) return
  try {
    if (!target || !target.id) {
      store.removeItem(THREAD_KEY)
      return
    }
    store.setItem(
      THREAD_KEY,
      target.kind === "draft" ? `${LAST_DRAFT_PREFIX}${target.id}` : target.id,
    )
  } catch {}
}

function parseServerDraft(raw: unknown): ThreadDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!isThreadDraftId(r.id)) return null
  const version =
    typeof r.version === "number" && Number.isInteger(r.version) && r.version >= 0
      ? r.version
      : 1
  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
      ? r.createdAt
      : Date.now()
  const updatedAt =
    typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt)
      ? r.updatedAt
      : createdAt
  return {
    id: r.id,
    text: typeof r.text === "string" ? r.text : "",
    personaId:
      typeof r.personaId === "string" && r.personaId.trim()
        ? r.personaId.trim()
        : "assistant",
    dirId: typeof r.dirId === "string" ? r.dirId : "",
    projectId: typeof r.projectId === "string" ? r.projectId : "",
    unlimitedSteps: Boolean(r.unlimitedSteps),
    sandboxProfile:
      typeof r.sandboxProfile === "string" ? r.sandboxProfile : "",
    modelKey: typeof r.modelKey === "string" ? r.modelKey : "",
    effort: typeof r.effort === "string" ? r.effort : "",
    version,
    createdAt,
    updatedAt,
  }
}

function parseStoredRecord(raw: unknown): DraftRecord | null {
  const base = parseServerDraft(raw)
  if (!base) return null
  const r = raw as Record<string, unknown>
  const snap =
    r.baseSnapshot &&
    typeof r.baseSnapshot === "object" &&
    !Array.isArray(r.baseSnapshot)
      ? parseServerDraft({ ...r.baseSnapshot, id: base.id })
      : null
  return {
    ...base,
    dirty: Boolean(r.dirty),
    pendingDelete: Boolean(r.pendingDelete),
    permanentError: Boolean(r.permanentError),
    baseVersion:
      typeof r.baseVersion === "number" && Number.isInteger(r.baseVersion)
        ? r.baseVersion
        : null,
    baseSnapshot: snap ? fieldsOf(snap) : null,
  }
}

function toPublicDraft(record: DraftRecord): ThreadDraft {
  return {
    id: record.id,
    text: record.text,
    personaId: record.personaId || "assistant",
    dirId: record.dirId,
    projectId: record.projectId,
    unlimitedSteps: Boolean(record.unlimitedSteps),
    sandboxProfile: record.sandboxProfile,
    modelKey: record.modelKey,
    effort: record.effort,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function defaultKeepalive(url: string, body: string) {
  if (typeof fetch !== "function") return
  try {
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: true,
      credentials: "same-origin",
    }).catch(() => {})
  } catch {}
}

type InFlightEntry = {
  id: string
  kind: "upsert" | "delete"
  sentSnapshot?: ThreadDraftFields
  retries: number
}

export class ThreadDraftSyncClient {
  private records = new Map<string, DraftRecord>()
  private cursor = 0
  private tabId = ""
  private listeners = new Set<(change: DraftChange) => void>()
  private remoteDeleteListeners = new Set<(id: string) => void>()
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private storageTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight = new Map<string, InFlightEntry>() // requestId -> entry
  private inFlightByDraft = new Map<string, string>() // draftId -> requestId
  private syncInFlight = new Map<string, ThreadDraftFields | "delete">()
  private syncRequestId = ""
  private paused = new Set<string>()
  private consumedIds = new Set<string>()
  private activePriorityId = ""
  private reqSeq = 0
  private unsubSocket: (() => void) | null = null
  private started = false
  private storage: DraftStorage | null
  private sendSocket: NonNullable<DraftSocketDeps["sendSocket"]>
  private subscribeSocket: NonNullable<DraftSocketDeps["subscribeSocket"]>
  private isSocketOpen: NonNullable<DraftSocketDeps["isSocketOpen"]>
  private fetchKeepalive: NonNullable<DraftSocketDeps["fetchKeepalive"]>
  private now: () => number
  private debounceMs: number
  private lastError = ""
  private pagehideHandler: (() => void) | null = null
  private storageHandler: ((event: StorageEvent) => void) | null = null

  constructor(
    readonly userId: string,
    deps: DraftSocketDeps = {},
  ) {
    this.storage =
      deps.storage !== undefined
        ? deps.storage
        : typeof localStorage === "undefined"
          ? null
          : localStorage
    this.sendSocket = deps.sendSocket ?? sendEventSocket
    this.subscribeSocket = deps.subscribeSocket ?? subscribeEventSocket
    this.isSocketOpen = deps.isSocketOpen ?? isEventSocketOpen
    this.fetchKeepalive = deps.fetchKeepalive ?? defaultKeepalive
    this.now = deps.now ?? (() => Date.now())
    this.debounceMs = deps.debounceMs ?? DRAFT_PUSH_DEBOUNCE_MS
    this.loadFromStorage()
    this.migrateLegacyBlankDraft()
  }

  private emit(change: DraftChange) {
    for (const listener of [...this.listeners]) {
      try {
        listener(change)
      } catch {}
    }
  }

  private emitRemoteDeleted(id: string) {
    for (const listener of [...this.remoteDeleteListeners]) {
      try {
        listener(id)
      } catch {}
    }
  }

  private recordConsumed(id: string) {
    this.consumedIds.delete(id)
    this.consumedIds.add(id)
    while (this.consumedIds.size > MAX_CONSUMED_IDS) {
      const oldest = this.consumedIds.values().next().value
      if (!oldest) break
      this.consumedIds.delete(oldest)
    }
  }

  private storageKey() {
    return threadDraftsStorageKey(this.userId)
  }

  private loadFromStorage() {
    if (!this.storage || !this.userId) return
    try {
      const raw = this.storage.getItem(this.storageKey())
      if (!raw || raw.length > MAX_STORAGE_BYTES) return
      const parsed = JSON.parse(raw) as Partial<StoredDraftState>
      if (!parsed || parsed.v !== 2 || !Array.isArray(parsed.drafts)) return
      this.records.clear()
      this.cursor =
        typeof parsed.cursor === "number" && Number.isFinite(parsed.cursor)
          ? parsed.cursor
          : 0
      for (const item of parsed.drafts) {
        const rec = parseStoredRecord(item)
        if (rec) this.records.set(rec.id, rec)
      }
    } catch {
      // Corrupt storage; server sync will rebuild cleanly.
    }
  }

  /**
   * Non-destructive merge used ONLY when another tab writes storage while the
   * WebSocket is offline: merges clean records with newer server versions and
   * never clobbers local dirty/in-flight edits or imports remote dirty flags.
   */
  private mergeCleanFromStorage() {
    if (!this.storage || !this.userId || this.isSocketOpen()) return
    try {
      const raw = this.storage.getItem(this.storageKey())
      if (!raw || raw.length > MAX_STORAGE_BYTES) return
      const parsed = JSON.parse(raw) as Partial<StoredDraftState>
      if (!parsed || parsed.v !== 2 || !Array.isArray(parsed.drafts)) return
      let changed = false
      for (const item of parsed.drafts) {
        const rec = parseStoredRecord(item)
        if (!rec || rec.dirty || rec.pendingDelete) continue
        if (this.consumedIds.has(rec.id)) continue
        const local = this.records.get(rec.id)
        if (
          local &&
          (local.dirty ||
            local.pendingDelete ||
            this.inFlightByDraft.has(rec.id) ||
            this.syncInFlight.has(rec.id) ||
            local.version >= rec.version)
        ) {
          continue
        }
        this.records.set(rec.id, {
          ...rec,
          dirty: false,
          pendingDelete: false,
          baseVersion: rec.version,
          baseSnapshot: fieldsOf(rec),
        })
        changed = true
      }
      if (changed) this.emit({ kind: "remote" })
    } catch {}
  }

  private saveToStorageNow() {
    if (this.storageTimer) {
      clearTimeout(this.storageTimer)
      this.storageTimer = null
    }
    if (!this.storage || !this.userId) return
    const all = [...this.records.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    )
    const pending = all.filter((r) => r.dirty || r.pendingDelete)
    const clean = all.filter((r) => !r.dirty && !r.pendingDelete)
    // Always preserve dirty/pendingDelete records; evict oldest clean records
    // progressively if serialized payload would exceed MAX_STORAGE_BYTES.
    let keptClean = clean.slice(0, MAX_LOCAL_DRAFTS)
    for (;;) {
      const payload: StoredDraftState = {
        v: 2,
        cursor: this.cursor,
        drafts: [...pending, ...keptClean],
      }
      try {
        const serialized = JSON.stringify(payload)
        if (serialized.length <= MAX_STORAGE_BYTES || keptClean.length === 0) {
          if (serialized.length <= MAX_STORAGE_BYTES) {
            this.storage.setItem(this.storageKey(), serialized)
          } else {
            // Even pending records alone exceeded cap: drop baseSnapshot to fit.
            const slim: StoredDraftState = {
              v: 2,
              cursor: this.cursor,
              drafts: pending.map((r) => ({ ...r, baseSnapshot: null })),
            }
            const slimRaw = JSON.stringify(slim)
            if (slimRaw.length <= MAX_STORAGE_BYTES) {
              this.storage.setItem(this.storageKey(), slimRaw)
            }
          }
          return
        }
      } catch {
        return
      }
      keptClean = keptClean.slice(0, Math.floor(keptClean.length / 2))
    }
  }

  private scheduleStorageSave() {
    if (this.storageTimer) return
    this.storageTimer = setTimeout(() => {
      this.storageTimer = null
      this.saveToStorageNow()
    }, STORAGE_WRITE_DEBOUNCE_MS)
  }

  private migrateLegacyBlankDraft() {
    if (!this.storage || !this.userId) return
    const legacy = readBlankDraft(this.storage, this.userId)
    if (!legacy || !legacy.trim()) return
    const id = createThreadDraftId()
    const ts = this.now()
    const defaults = defaultThreadDraftFields()
    this.records.set(id, {
      ...defaults,
      id,
      text: legacy.slice(0, DRAFT_TEXT_MAX),
      version: 0,
      createdAt: ts,
      updatedAt: ts,
      dirty: true,
      baseVersion: null,
      baseSnapshot: defaults,
    })
    clearBlankDraft(this.storage, this.userId)
    this.saveToStorageNow()
  }

  start() {
    if (this.started || !this.userId) return
    this.started = true
    this.unsubSocket = this.subscribeSocket({
      onOpen: () => {
        this.requestSync()
      },
      onClose: () => {
        // Clear in-flight tracking; dirty/pendingDelete flags stay set so the
        // next onOpen replays them via drafts.sync.
        this.inFlight.clear()
        this.inFlightByDraft.clear()
        this.syncInFlight.clear()
        this.syncRequestId = ""
        this.emit({ kind: "sync" })
      },
      onDraftEvent: (event) => {
        this.handleSocketEvent(event)
      },
    })
    if (typeof window !== "undefined") {
      this.pagehideHandler = () => this.flushKeepalive()
      this.storageHandler = (event: StorageEvent) => {
        if (event.key !== this.storageKey() && event.key !== null) return
        this.mergeCleanFromStorage()
      }
      window.addEventListener("pagehide", this.pagehideHandler)
      window.addEventListener("storage", this.storageHandler)
    }
  }

  stop() {
    if (!this.started) return
    this.started = false
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    this.saveToStorageNow()
    this.inFlight.clear()
    this.inFlightByDraft.clear()
    this.syncInFlight.clear()
    this.syncRequestId = ""
    this.unsubSocket?.()
    this.unsubSocket = null
    if (typeof window !== "undefined") {
      if (this.pagehideHandler) {
        window.removeEventListener("pagehide", this.pagehideHandler)
        this.pagehideHandler = null
      }
      if (this.storageHandler) {
        window.removeEventListener("storage", this.storageHandler)
        this.storageHandler = null
      }
    }
  }

  setActiveDraftId(id: string) {
    this.activePriorityId = id
  }

  subscribe(listener: (change: DraftChange) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribeRemoteDelete(listener: (id: string) => void): () => void {
    this.remoteDeleteListeners.add(listener)
    return () => {
      this.remoteDeleteListeners.delete(listener)
    }
  }

  list(): ThreadDraft[] {
    const out: ThreadDraft[] = []
    for (const rec of this.records.values()) {
      if (rec.pendingDelete) continue
      if (!isThreadDraftMeaningful(rec)) continue
      out.push(toPublicDraft(rec))
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    return out
  }

  get(id: string): ThreadDraft | null {
    const rec = this.records.get(id)
    if (!rec || rec.pendingDelete) return null
    return toPublicDraft(rec)
  }

  isConsumed(id: string): boolean {
    return this.consumedIds.has(id)
  }

  isPendingSync(id: string): boolean {
    const rec = this.records.get(id)
    if (!rec) return false
    return Boolean(
      (rec.dirty || rec.pendingDelete) && !this.isSocketOpen(),
    )
  }

  getLastError(): string {
    return this.lastError
  }

  clearLastError(): void {
    if (!this.lastError) return
    this.lastError = ""
    this.emit({ kind: "error" })
  }

  private nextRequestId(): string {
    this.reqSeq += 1
    return `dr_${this.reqSeq}_${this.now().toString(36)}`
  }

  pausePush(id: string) {
    this.paused.add(id)
    const timer = this.debounceTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
  }

  resumePush(id: string) {
    if (!this.paused.delete(id)) return
    const rec = this.records.get(id)
    if (rec && (rec.dirty || rec.pendingDelete) && !rec.permanentError) {
      this.pushDraftNow(id)
    }
  }

  /**
   * Local-first write: updates replica synchronously and schedules a live WS
   * push (immediate for option changes, debounced for text typing).
   */
  upsertLocal(
    id: string,
    patch: ThreadDraftPatch,
    opts?: { immediate?: boolean },
  ): ThreadDraft | null {
    if (!isThreadDraftId(id) || this.consumedIds.has(id)) return null
    const existing = this.records.get(id)
    const now = this.now()
    const baseFields =
      existing && !existing.pendingDelete
        ? fieldsOf(existing)
        : defaultThreadDraftFields()
    const rawText = patch.text !== undefined ? patch.text : baseFields.text
    const tooLarge =
      rawText.length > DRAFT_TEXT_MAX || utf8Bytes(rawText) > 200_000
    const nextFields: ThreadDraftFields = {
      text: rawText,
      personaId:
        patch.personaId !== undefined
          ? patch.personaId.trim() || "assistant"
          : baseFields.personaId,
      dirId: patch.dirId !== undefined ? patch.dirId : baseFields.dirId,
      projectId:
        patch.projectId !== undefined ? patch.projectId : baseFields.projectId,
      unlimitedSteps:
        patch.unlimitedSteps !== undefined
          ? Boolean(patch.unlimitedSteps)
          : baseFields.unlimitedSteps,
      sandboxProfile:
        patch.sandboxProfile !== undefined
          ? patch.sandboxProfile
          : baseFields.sandboxProfile,
      modelKey:
        patch.modelKey !== undefined ? patch.modelKey : baseFields.modelKey,
      effort: patch.effort !== undefined ? patch.effort : baseFields.effort,
    }

    if (!isThreadDraftMeaningful(nextFields)) {
      if (existing) {
        this.deleteLocal(id)
      }
      return null
    }

    const wasSaved = Boolean(existing && !existing.pendingDelete)
    const prevTitle = existing ? threadDraftTitle(existing) : ""
    const nextTitle = threadDraftTitle(nextFields)
    const textOnly =
      !opts?.immediate &&
      patch.text !== undefined &&
      patch.personaId === undefined &&
      patch.dirId === undefined &&
      patch.projectId === undefined &&
      patch.unlimitedSteps === undefined &&
      patch.sandboxProfile === undefined &&
      patch.modelKey === undefined &&
      patch.effort === undefined

    const wasSyncedClean =
      existing && !existing.dirty && !existing.pendingDelete && existing.version > 0
    const nextRecord: DraftRecord = {
      ...nextFields,
      id,
      version: existing?.version ?? 0,
      createdAt:
        existing && !existing.pendingDelete ? existing.createdAt : now,
      updatedAt: Math.max(now, (existing?.updatedAt ?? 0) + 1),
      dirty: true,
      pendingDelete: false,
      permanentError: tooLarge,
      baseVersion: wasSyncedClean
        ? existing.version
        : (existing?.baseVersion ?? (existing?.version ? existing.version : null)),
      baseSnapshot: wasSyncedClean
        ? fieldsOf(existing)
        : (existing?.baseSnapshot ?? defaultThreadDraftFields()),
    }

    this.records.set(id, nextRecord)
    if (tooLarge) {
      this.lastError = "Le brouillon dépasse la taille maximale (64 Ko)."
    } else if (existing?.permanentError) {
      this.lastError = ""
    }

    if (textOnly && wasSaved) {
      this.scheduleStorageSave()
    } else {
      this.saveToStorageNow()
    }

    // Avoid full-Workspace re-render on every keystroke when the draft was
    // already listed and its sidebar title/error state did not change.
    const needsMetaEmit =
      !textOnly ||
      !wasSaved ||
      prevTitle !== nextTitle ||
      tooLarge ||
      Boolean(existing?.permanentError)
    this.emit({ kind: needsMetaEmit ? "local-meta" : "local-text", id })

    if (!tooLarge && !this.paused.has(id)) {
      const existingTimer = this.debounceTimers.get(id)
      if (existingTimer) {
        clearTimeout(existingTimer)
        this.debounceTimers.delete(id)
      }
      if (opts?.immediate) {
        this.pushDraftNow(id)
      } else {
        const timer = setTimeout(() => {
          this.debounceTimers.delete(id)
          this.saveToStorageNow()
          this.pushDraftNow(id)
        }, this.debounceMs)
        this.debounceTimers.set(id, timer)
      }
    }

    return toPublicDraft(nextRecord)
  }

  flush(id: string) {
    const timer = this.debounceTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
    this.saveToStorageNow()
    if (!this.paused.has(id)) {
      this.pushDraftNow(id)
    }
  }

  deleteLocal(id: string) {
    if (!isThreadDraftId(id)) return
    const timer = this.debounceTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
    const existing = this.records.get(id)
    if (!existing) return
    const now = this.now()
    const everSent =
      existing.version > 0 ||
      this.inFlightByDraft.has(id) ||
      this.syncInFlight.has(id)
    if (!everSent) {
      // Never left the browser: remove locally without consuming the ID so
      // typing -> backspacing to empty -> typing again reuses it seamlessly.
      this.records.delete(id)
      this.saveToStorageNow()
      this.emit({ kind: "local-meta", id })
      return
    }
    this.recordConsumed(id)
    this.records.set(id, {
      ...existing,
      ...defaultThreadDraftFields(),
      updatedAt: Math.max(now, existing.updatedAt + 1),
      dirty: false,
      pendingDelete: true,
      permanentError: false,
    })
    this.saveToStorageNow()
    this.emit({ kind: "local-meta", id })
    if (!this.paused.has(id)) {
      this.pushDraftNow(id)
    }
  }

  /**
   * Called immediately after server-side session creation consumes the draft.
   * Records `id` in `consumedIds` so late `drafts.ack`/`drafts.updated` frames
   * can never resurrect the already-sent draft.
   */
  markConsumed(id: string) {
    this.recordConsumed(id)
    this.paused.delete(id)
    const timer = this.debounceTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
    const reqId = this.inFlightByDraft.get(id)
    if (reqId) {
      this.inFlight.delete(reqId)
      this.inFlightByDraft.delete(id)
    }
    this.syncInFlight.delete(id)
    if (this.records.delete(id)) {
      this.saveToStorageNow()
      this.emit({ kind: "local-meta", id })
    }
  }

  private pushDraftNow(id: string, retries = 0) {
    if (this.paused.has(id)) return
    if (this.inFlightByDraft.has(id) || this.syncInFlight.has(id)) return
    const rec = this.records.get(id)
    if (!rec || rec.permanentError) return
    if (!rec.dirty && !rec.pendingDelete) return
    if (!this.isSocketOpen()) return

    const requestId = this.nextRequestId()
    if (rec.pendingDelete) {
      // Register in-flight BEFORE sendSocket so synchronous transports/tests
      // receiving drafts.ack re-entrantly clear the entry cleanly.
      this.inFlight.set(requestId, { id, kind: "delete", retries })
      this.inFlightByDraft.set(id, requestId)
      const sent = this.sendSocket({
        type: "drafts.delete",
        properties: { requestId, id },
      })
      if (!sent) {
        this.inFlight.delete(requestId)
        if (this.inFlightByDraft.get(id) === requestId) {
          this.inFlightByDraft.delete(id)
        }
      }
      return
    }

    const snapshot = fieldsOf(rec)
    this.inFlight.set(requestId, {
      id,
      kind: "upsert",
      sentSnapshot: snapshot,
      retries,
    })
    this.inFlightByDraft.set(id, requestId)
    const sent = this.sendSocket({
      type: "drafts.upsert",
      properties: {
        requestId,
        draft: { id: rec.id, ...snapshot },
        ...(rec.baseVersion != null ? { baseVersion: rec.baseVersion } : {}),
      },
    })
    if (!sent) {
      this.inFlight.delete(requestId)
      if (this.inFlightByDraft.get(id) === requestId) {
        this.inFlightByDraft.delete(id)
      }
    }
  }

  private flushDirtyQueue() {
    if (!this.isSocketOpen()) return
    for (const rec of this.records.values()) {
      if (rec.permanentError || this.paused.has(rec.id)) continue
      if (rec.dirty || rec.pendingDelete) {
        this.pushDraftNow(rec.id)
      }
    }
  }

  private buildMutationEntry(rec: DraftRecord): Record<string, unknown> {
    if (rec.pendingDelete) {
      return { kind: "delete", id: rec.id }
    }
    return {
      kind: "upsert",
      id: rec.id,
      draft: { id: rec.id, ...fieldsOf(rec) },
      ...(rec.baseVersion != null ? { baseVersion: rec.baseVersion } : {}),
    }
  }

  private collectBoundedMutations(
    maxBytes: number,
    maxCount: number,
    priorityId?: string,
    includeInFlight = false,
  ): {
    mutations: Record<string, unknown>[]
    tracked: Map<string, ThreadDraftFields | "delete">
  } {
    const candidates = [...this.records.values()]
      .filter(
        (rec) =>
          !rec.permanentError &&
          !this.paused.has(rec.id) &&
          (includeInFlight || !this.inFlightByDraft.has(rec.id)) &&
          (rec.dirty || rec.pendingDelete),
      )
      .sort((a, b) => {
        if (priorityId) {
          if (a.id === priorityId && b.id !== priorityId) return -1
          if (b.id === priorityId && a.id !== priorityId) return 1
        }
        return b.updatedAt - a.updatedAt
      })

    const mutations: Record<string, unknown>[] = []
    const tracked = new Map<string, ThreadDraftFields | "delete">()
    let usedBytes = 256 // envelope overhead
    for (const rec of candidates) {
      if (mutations.length >= maxCount) break
      const entry = this.buildMutationEntry(rec)
      const size = utf8Bytes(JSON.stringify(entry)) + 2
      if (usedBytes + size > maxBytes) continue
      usedBytes += size
      mutations.push(entry)
      tracked.set(rec.id, rec.pendingDelete ? "delete" : fieldsOf(rec))
    }
    return { mutations, tracked }
  }

  requestSync() {
    if (!this.isSocketOpen()) return
    for (const [id, timer] of [...this.debounceTimers.entries()]) {
      if (this.paused.has(id)) continue
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
    const { mutations, tracked } = this.collectBoundedMutations(
      SYNC_BATCH_MAX_BYTES,
      50,
      this.activePriorityId,
    )
    const requestId = this.nextRequestId()
    this.syncRequestId = requestId
    this.syncInFlight = tracked
    const sent = this.sendSocket({
      type: "drafts.sync",
      properties: {
        requestId,
        ...(this.cursor > 0 ? { since: this.cursor } : {}),
        ...(mutations.length > 0 ? { mutations } : {}),
      },
    })
    if (!sent) {
      if (this.syncRequestId === requestId) {
        this.syncRequestId = ""
        this.syncInFlight.clear()
      }
    }
  }

  /**
   * Last-resort flush on tab close / full page navigation (`pagehide`) when
   * the browser tears down the WebSocket before buffered frames flush.
   * Respects the browser's 64 KB `keepalive` body cap and sets `noSnapshot: true`
   * so the server skips returning a discarded snapshot.
   */
  flushKeepalive() {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    this.saveToStorageNow()
    const { mutations } = this.collectBoundedMutations(
      KEEPALIVE_MAX_BYTES,
      30,
      this.activePriorityId,
      true,
    )
    if (mutations.length === 0) return
    const body = JSON.stringify({
      ...(this.tabId ? { originTabId: this.tabId } : {}),
      noSnapshot: true,
      mutations,
    })
    this.fetchKeepalive("/api/thread-drafts/sync", body)
  }

  /** Clears local persisted state for this user on explicit logout. */
  clearLocalForLogout() {
    this.flushKeepalive()
    this.stop()
    this.records.clear()
    this.cursor = 0
    this.tabId = ""
    this.lastError = ""
    this.consumedIds.clear()
    try {
      this.storage?.removeItem(this.storageKey())
    } catch {}
    writeLastChatTarget(null, this.storage)
  }

  private applyRemoteUpsert(remote: ThreadDraft) {
    if (this.consumedIds.has(remote.id)) return
    const local = this.records.get(remote.id)
    if (local?.pendingDelete) {
      return
    }
    if (local?.dirty) {
      if (remote.version <= local.version) return
      const merged = mergeDraftConflict(
        local.baseSnapshot,
        fieldsOf(local),
        fieldsOf(remote),
      )
      const clean = sameFields(merged, fieldsOf(remote))
      this.records.set(remote.id, {
        ...remote,
        ...merged,
        dirty: !clean,
        pendingDelete: false,
        permanentError: false,
        baseVersion: remote.version,
        baseSnapshot: fieldsOf(remote),
      })
      if (!clean && !this.paused.has(remote.id)) {
        this.pushDraftNow(remote.id)
      }
      return
    }
    if (local && local.version > remote.version) return
    this.records.set(remote.id, {
      ...remote,
      dirty: false,
      pendingDelete: false,
      permanentError: false,
      baseVersion: remote.version,
      baseSnapshot: fieldsOf(remote),
    })
  }

  private applyRemoteDelete(id: string, notifyRemote = true) {
    this.recordConsumed(id)
    const timer = this.debounceTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
    const reqId = this.inFlightByDraft.get(id)
    if (reqId) {
      this.inFlight.delete(reqId)
      this.inFlightByDraft.delete(id)
    }
    this.syncInFlight.delete(id)
    const existed = this.records.delete(id)
    if (notifyRemote && (existed || this.activePriorityId === id)) {
      this.emitRemoteDeleted(id)
    }
  }

  private handleConflict(
    id: string,
    serverDraft: ThreadDraft | null,
    isTombstone: boolean,
    retries: number,
  ) {
    const local = this.records.get(id)
    if (!local) return
    if (isTombstone || !serverDraft) {
      // Sent or deleted remotely: honor server deletion so dead IDs never resurrect.
      this.applyRemoteDelete(id, true)
      return
    }
    const merged = mergeDraftConflict(
      local.baseSnapshot,
      fieldsOf(local),
      fieldsOf(serverDraft),
    )
    const clean = sameFields(merged, fieldsOf(serverDraft))
    this.records.set(id, {
      ...serverDraft,
      ...merged,
      dirty: !clean,
      pendingDelete: false,
      permanentError: false,
      baseVersion: serverDraft.version,
      baseSnapshot: fieldsOf(serverDraft),
    })
    if (!clean && retries < MAX_CONFLICT_RETRIES && !this.paused.has(id)) {
      this.pushDraftNow(id, retries + 1)
    }
  }

  private handleSocketEvent(event: DraftSocketEvent) {
    const props = event.properties
    if (typeof props.tabId === "string" && props.tabId) {
      this.tabId = props.tabId
    }

    if (event.type === "drafts.hello") {
      return
    }

    if (event.type === "drafts.reset") {
      // Desktop reset wipes all pre-reset state (including unsynced dirty
      // drafts) so stale pre-reset work is never re-uploaded into a fresh desktop.
      for (const timer of this.debounceTimers.values()) clearTimeout(timer)
      this.debounceTimers.clear()
      this.inFlight.clear()
      this.inFlightByDraft.clear()
      this.syncInFlight.clear()
      this.syncRequestId = ""
      this.records.clear()
      this.cursor = 0
      this.lastError = ""
      this.saveToStorageNow()
      this.emitRemoteDeleted("*")
      this.emit({ kind: "remote" })
      this.requestSync()
      return
    }

    if (event.type === "drafts.synced") {
      this.lastError = ""
      const reqId = typeof props.requestId === "string" ? props.requestId : ""
      const batchTracked =
        reqId && reqId === this.syncRequestId
          ? new Map(this.syncInFlight)
          : new Map<string, ThreadDraftFields | "delete">()
      if (!reqId || reqId === this.syncRequestId) {
        this.syncInFlight.clear()
        this.syncRequestId = ""
      }

      const selfDeletedStillEdited = new Set<string>()
      const results = Array.isArray(props.results) ? props.results : []
      for (const raw of results) {
        if (!raw || typeof raw !== "object") continue
        const res = raw as Record<string, unknown>
        const id = typeof res.id === "string" ? res.id : ""
        if (!id) continue
        const sentBefore = batchTracked.get(id)
        if (res.status === "ok") {
          const serverDraft = parseServerDraft(res.draft)
          if (serverDraft && !this.consumedIds.has(id)) {
            const current = this.records.get(id)
            if (current?.pendingDelete) {
              this.records.set(id, { ...current, version: serverDraft.version })
            } else if (
              current &&
              current.dirty &&
              sentBefore &&
              sentBefore !== "delete" &&
              !sameFields(fieldsOf(current), sentBefore)
            ) {
              // User kept editing while sync was in flight; rebase and keep dirty.
              this.records.set(id, {
                ...current,
                version: serverDraft.version,
                baseVersion: serverDraft.version,
                baseSnapshot: fieldsOf(serverDraft),
                dirty: true,
              })
            } else {
              this.records.set(id, {
                ...serverDraft,
                dirty: false,
                pendingDelete: false,
                permanentError: false,
                baseVersion: serverDraft.version,
                baseSnapshot: fieldsOf(serverDraft),
              })
            }
          }
        } else if (res.status === "deleted") {
          const current = this.records.get(id)
          if (!current || current.pendingDelete || !current.dirty) {
            this.records.delete(id)
          } else {
            selfDeletedStillEdited.add(id)
          }
        } else if (res.status === "conflict") {
          this.handleConflict(
            id,
            parseServerDraft(res.draft),
            Boolean(res.tombstone),
            0,
          )
        } else if (
          (res.status === "limit" || res.status === "invalid") &&
          typeof res.error === "string"
        ) {
          this.lastError = res.error
          const current = this.records.get(id)
          if (current && res.status === "invalid") {
            this.records.set(id, { ...current, permanentError: true })
          }
        }
      }

      const incomingDrafts = Array.isArray(props.drafts) ? props.drafts : []
      const incomingDeleted = Array.isArray(props.deleted) ? props.deleted : []
      const isFullSnapshot = props.full === true
      const seenIds = new Set<string>()

      for (const raw of incomingDrafts) {
        const draft = parseServerDraft(raw)
        if (!draft) continue
        seenIds.add(draft.id)
        this.applyRemoteUpsert(draft)
      }
      for (const raw of incomingDeleted) {
        if (!raw || typeof raw !== "object") continue
        const id = (raw as { id?: unknown }).id
        if (isThreadDraftId(id) && !selfDeletedStillEdited.has(id)) {
          this.applyRemoteDelete(id, true)
        }
      }
      if (isFullSnapshot) {
        for (const [id, rec] of [...this.records.entries()]) {
          if (!rec.dirty && !rec.pendingDelete && !seenIds.has(id)) {
            this.applyRemoteDelete(id, true)
          }
        }
      }
      if (
        typeof props.serverNow === "number" &&
        Number.isFinite(props.serverNow)
      ) {
        this.cursor = Math.max(this.cursor, props.serverNow)
      }
      this.saveToStorageNow()
      this.emit({ kind: "sync" })
      // Drain any remaining dirty/pendingDelete rows (chunked batches or edits
      // made while drafts.sync was in flight).
      this.flushDirtyQueue()
      return
    }

    if (event.type === "drafts.ack") {
      this.lastError = ""
      const requestId =
        typeof props.requestId === "string" ? props.requestId : ""
      const tracked = requestId ? this.inFlight.get(requestId) : undefined
      if (requestId) this.inFlight.delete(requestId)
      const id =
        (typeof props.id === "string" ? props.id : "") || tracked?.id || ""
      if (id && this.inFlightByDraft.get(id) === requestId) {
        this.inFlightByDraft.delete(id)
      }
      if (!id) return
      if (props.deleted) {
        const current = this.records.get(id)
        if (!current || current.pendingDelete || !current.dirty) {
          this.records.delete(id)
        }
        const tombstone = props.tombstone as { deletedAt?: unknown } | undefined
        if (typeof tombstone?.deletedAt === "number") {
          this.cursor = Math.max(this.cursor, tombstone.deletedAt)
        }
      } else {
        if (this.consumedIds.has(id)) {
          // Late ack for an already-sent or discarded draft — never resurrect!
          return
        }
        const serverDraft = parseServerDraft(props.draft)
        if (serverDraft) {
          this.cursor = Math.max(this.cursor, serverDraft.updatedAt)
          const current = this.records.get(id)
          if (!current) {
            // Draft was removed locally while ack was in flight.
            return
          }
          if (current.pendingDelete) {
            this.records.set(id, { ...current, version: serverDraft.version })
            this.pushDraftNow(id)
          } else if (
            tracked?.sentSnapshot &&
            !sameFields(fieldsOf(current), tracked.sentSnapshot)
          ) {
            this.records.set(id, {
              ...current,
              version: serverDraft.version,
              baseVersion: serverDraft.version,
              baseSnapshot: fieldsOf(serverDraft),
              dirty: true,
            })
            this.pushDraftNow(id)
          } else {
            this.records.set(id, {
              ...serverDraft,
              dirty: false,
              pendingDelete: false,
              permanentError: false,
              baseVersion: serverDraft.version,
              baseSnapshot: fieldsOf(serverDraft),
            })
          }
        }
      }
      this.saveToStorageNow()
      this.emit({ kind: "sync", id })
      return
    }

    if (event.type === "drafts.conflict") {
      const requestId =
        typeof props.requestId === "string" ? props.requestId : ""
      const tracked = requestId ? this.inFlight.get(requestId) : undefined
      if (requestId) this.inFlight.delete(requestId)
      const id =
        (typeof props.id === "string" ? props.id : "") || tracked?.id || ""
      if (id && this.inFlightByDraft.get(id) === requestId) {
        this.inFlightByDraft.delete(id)
      }
      if (!id) return
      this.handleConflict(
        id,
        parseServerDraft(props.draft),
        Boolean(props.tombstone),
        tracked?.retries ?? 0,
      )
      this.saveToStorageNow()
      this.emit({ kind: "remote", id })
      return
    }

    if (event.type === "drafts.updated") {
      const originTabId =
        typeof props.originTabId === "string" ? props.originTabId : ""
      if (originTabId && this.tabId && originTabId === this.tabId) return
      const draft = parseServerDraft(props.draft)
      if (!draft || this.consumedIds.has(draft.id)) return
      this.cursor = Math.max(this.cursor, draft.updatedAt)
      this.applyRemoteUpsert(draft)
      this.saveToStorageNow()
      this.emit({ kind: "remote", id: draft.id })
      return
    }

    if (event.type === "drafts.deleted") {
      const originTabId =
        typeof props.originTabId === "string" ? props.originTabId : ""
      if (originTabId && this.tabId && originTabId === this.tabId) return
      if (!isThreadDraftId(props.id)) return
      if (typeof props.deletedAt === "number") {
        this.cursor = Math.max(this.cursor, props.deletedAt)
      }
      this.applyRemoteDelete(props.id, true)
      this.saveToStorageNow()
      this.emit({ kind: "remote", id: props.id })
      return
    }

    if (event.type === "drafts.error") {
      const requestId =
        typeof props.requestId === "string" ? props.requestId : ""
      const tracked = requestId ? this.inFlight.get(requestId) : undefined
      if (requestId) this.inFlight.delete(requestId)
      if (requestId && requestId === this.syncRequestId) {
        this.syncInFlight.clear()
        this.syncRequestId = ""
      }
      const id =
        (typeof props.id === "string" ? props.id : "") || tracked?.id || ""
      if (id && this.inFlightByDraft.get(id) === requestId) {
        this.inFlightByDraft.delete(id)
      }
      const code = typeof props.code === "string" ? props.code : ""
      if (
        id &&
        (code === "invalid_draft" ||
          code === "payload_too_large" ||
          code === "invalid_version")
      ) {
        const rec = this.records.get(id)
        if (rec) this.records.set(id, { ...rec, permanentError: true })
      }
      if (typeof props.error === "string") {
        this.lastError = props.error
        this.saveToStorageNow()
        this.emit({ kind: "error", id: id || undefined })
      }
    }
  }
}

// ---------------------------------------------------------------------------
// App-wide user-scoped client registry (shared by App.tsx & split Workspaces)
// ---------------------------------------------------------------------------

const clients = new Map<string, ThreadDraftSyncClient>()

export function threadDraftClient(userId: string): ThreadDraftSyncClient {
  let client = clients.get(userId)
  if (!client) {
    client = new ThreadDraftSyncClient(userId)
    clients.set(userId, client)
  }
  return client
}

export function startThreadDraftSync(userId: string): ThreadDraftSyncClient {
  for (const [otherId, other] of clients) {
    if (otherId !== userId) other.stop()
  }
  const client = threadDraftClient(userId)
  client.start()
  return client
}

export function stopThreadDraftSync(): void {
  for (const client of clients.values()) client.stop()
}

export function clearThreadDraftSession(userId?: string): void {
  if (userId) {
    const client = clients.get(userId)
    client?.clearLocalForLogout()
    clients.delete(userId)
    return
  }
  for (const client of clients.values()) client.clearLocalForLogout()
  clients.clear()
}

export function resetThreadDraftClientsForTest(): void {
  stopThreadDraftSync()
  clients.clear()
}
