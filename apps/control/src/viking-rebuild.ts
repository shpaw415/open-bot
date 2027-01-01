import { type Db, type VikingProvider, vikingProviderReady } from "@open-bot/db"
import {
  cleanupVikingVectorBackup,
  readDesktopVikingIndexEmbedding,
  readSharedVikingIndexEmbedding,
  rotateAndStartDesktopViking,
  rotateAndStartSharedViking,
} from "./docker"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { resolveDesktopProviders, resolveVikingProvider } from "./key-vault"
import { announceTeamChange, getTeamConfig, sharedVikingActive } from "./team"
import { resolveVikingEmbedding } from "./viking-embedding-catalog"
import {
  getSharedVikingStatus,
  resolveSharedVikingSpec,
  type SharedVikingStatus,
} from "./viking-shared"
import {
  checkVikingEmbeddingCompatibility,
  type VikingEmbeddingMismatch,
  type VikingIndexEmbedding,
} from "./viking-startup"
import { resetVikingAccountCache } from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { vikingUserKey } from "./viking-user"
import { redactSecrets } from "./watchdog-rules"

export type VikingRebuildPhase =
  | "idle"
  | "stopping"
  | "starting"
  | "reindexing"
  | "cleaning"
  | "done"
  | "error"

export type VikingRebuildStatus = {
  rebuilding: boolean
  phase: VikingRebuildPhase
  accountsTotal: number
  accountsDone: number
  scanned: number
  rebuilt: number
  failed: number
  warnings: string[]
  backupKept: boolean
  lastError: string | null
  startedAt: number | null
  finishedAt: number | null
}

export type ReindexStats = {
  scanned: number
  rebuilt: number
  failed: number
  warnings: string[]
}

const INDEX_CACHE_TTL_MS = 10_000
const REINDEX_REQUEST_TIMEOUT_MS = 15 * 60_000
const MAX_WARNINGS = 20

const indexCache = new Map<
  string,
  { at: number; value: VikingIndexEmbedding | null }
>()
const desktopRebuildState = new Map<string, VikingRebuildStatus>()
const desktopRebuildJobs = new Map<string, Promise<void>>()

let sharedRebuildState: VikingRebuildStatus = emptyRebuildStatus()
let sharedRebuildJob: Promise<void> | null = null

export function emptyRebuildStatus(): VikingRebuildStatus {
  return {
    rebuilding: false,
    phase: "idle",
    accountsTotal: 0,
    accountsDone: 0,
    scanned: 0,
    rebuilt: 0,
    failed: 0,
    warnings: [],
    backupKept: false,
    lastError: null,
    startedAt: null,
    finishedAt: null,
  }
}

export function invalidateVikingIndexCache(key?: string) {
  if (key) indexCache.delete(key)
  else indexCache.clear()
}

export function resetVikingRebuildForTest() {
  indexCache.clear()
  desktopRebuildState.clear()
  desktopRebuildJobs.clear()
  sharedRebuildState = emptyRebuildStatus()
  sharedRebuildJob = null
}

export function expectedVikingEmbedding(
  viking: VikingProvider | null,
): VikingIndexEmbedding | null {
  if (!vikingProviderReady(viking)) return null
  const resolved = resolveVikingEmbedding(viking)
  return {
    provider: resolved.provider,
    model: resolved.model,
    dimension: resolved.dimension,
  }
}

async function readCachedIndex(
  cacheKey: string,
  reader: () => Promise<VikingIndexEmbedding | null>,
): Promise<VikingIndexEmbedding | null> {
  const cached = indexCache.get(cacheKey)
  if (cached && Date.now() - cached.at < INDEX_CACHE_TTL_MS) {
    return cached.value
  }
  const value = await reader().catch(() => null)
  indexCache.set(cacheKey, { at: Date.now(), value })
  return value
}

export async function inspectDesktopVikingEmbedding(
  db: Db,
  userId: string,
): Promise<{
  indexEmbedding: VikingIndexEmbedding | null
  embeddingMismatch: VikingEmbeddingMismatch | null
}> {
  const resolved = resolveVikingProvider(db, userId)?.value ?? null
  const expected = expectedVikingEmbedding(resolved)
  const indexEmbedding = await readCachedIndex(`desktop:${userId}`, () =>
    readDesktopVikingIndexEmbedding(userId),
  )
  return {
    indexEmbedding,
    embeddingMismatch: checkVikingEmbeddingCompatibility(
      indexEmbedding,
      expected,
    ),
  }
}

export async function inspectSharedVikingEmbedding(db: Db): Promise<{
  indexEmbedding: VikingIndexEmbedding | null
  embeddingMismatch: VikingEmbeddingMismatch | null
}> {
  const cfg = getTeamConfig(db).sharedViking
  if (!sharedVikingActive(db) || cfg.deployment !== "managed") {
    return { indexEmbedding: null, embeddingMismatch: null }
  }
  const resolved = resolveVikingProvider(db, "__team__")?.value ?? null
  const expected = expectedVikingEmbedding(resolved)
  const indexEmbedding = await readCachedIndex("shared", () =>
    readSharedVikingIndexEmbedding(),
  )
  return {
    indexEmbedding,
    embeddingMismatch: checkVikingEmbeddingCompatibility(
      indexEmbedding,
      expected,
    ),
  }
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function pushWarnings(target: string[], incoming: unknown) {
  if (!Array.isArray(incoming)) return
  for (const item of incoming) {
    if (target.length >= MAX_WARNINGS) break
    if (typeof item === "string" && item.trim()) {
      target.push(redactSecrets(item.trim().slice(0, 300)))
    }
  }
}

async function reindexSingleUri(
  baseUrl: string,
  headers: Record<string, string>,
  uri: string,
  optional: boolean,
  fetchImpl: typeof fetch,
): Promise<ReindexStats> {
  const res = await fetchImpl(
    `${baseUrl.replace(/\/+$/, "")}/api/v1/content/reindex`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify({
        uri,
        mode: "vectors_only",
        force: true,
        recursive: true,
        wait: true,
      }),
      signal: AbortSignal.timeout(REINDEX_REQUEST_TIMEOUT_MS),
    },
  )
  const text = await res.text().catch(() => "")
  let parsed: Record<string, unknown> | null = null
  try {
    const raw = JSON.parse(text) as unknown
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>
    }
  } catch {
    parsed = null
  }
  if (!res.ok) {
    const errObj =
      parsed && typeof parsed.error === "object" && parsed.error
        ? (parsed.error as Record<string, unknown>)
        : null
    const errCode = typeof errObj?.code === "string" ? errObj.code : ""
    const errMsg =
      typeof errObj?.message === "string" ? errObj.message : text.slice(0, 240)
    if (
      optional &&
      (res.status === 404 ||
        errCode === "NOT_FOUND" ||
        errCode === "UNSUPPORTED_URI")
    ) {
      return { scanned: 0, rebuilt: 0, failed: 0, warnings: [] }
    }
    throw new Error(
      `OpenViking reindex for ${uri} failed (HTTP ${res.status}${errMsg ? `: ${redactSecrets(errMsg)}` : ""})`,
    )
  }
  const result =
    parsed && typeof parsed.result === "object" && parsed.result
      ? (parsed.result as Record<string, unknown>)
      : parsed
  const warnings: string[] = []
  pushWarnings(warnings, result?.warnings)
  return {
    scanned: asNumber(result?.scanned_records),
    rebuilt: asNumber(result?.rebuilt_records),
    failed: asNumber(result?.failed_records),
    warnings,
  }
}

export async function reindexVikingAccount(
  baseUrl: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<ReindexStats> {
  const targets: Array<{ uri: string; optional: boolean }> = [
    { uri: "viking://", optional: false },
    { uri: "viking://agent/skills", optional: true },
    { uri: "viking://agent/memories", optional: true },
  ]
  const total: ReindexStats = {
    scanned: 0,
    rebuilt: 0,
    failed: 0,
    warnings: [],
  }
  for (const target of targets) {
    const stats = await reindexSingleUri(
      baseUrl,
      headers,
      target.uri,
      target.optional,
      fetchImpl,
    )
    total.scanned += stats.scanned
    total.rebuilt += stats.rebuilt
    total.failed += stats.failed
    for (const warning of stats.warnings) {
      if (total.warnings.length < MAX_WARNINGS) total.warnings.push(warning)
    }
  }
  return total
}

export async function discoverSharedAccounts(
  db: Db,
  baseUrl: string,
  rootKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const accounts = new Set<string>([COMPANY_ACCOUNT_ID])
  for (const project of db.listVikingProjects(true)) {
    if (project.accountId) accounts.add(project.accountId)
  }
  try {
    const res = await fetchImpl(
      `${baseUrl.replace(/\/+$/, "")}/api/v1/admin/accounts`,
      {
        headers: { "x-api-key": rootKey },
        signal: AbortSignal.timeout(15_000),
      },
    )
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as {
        result?: unknown
      } | null
      const list = Array.isArray(body?.result)
        ? body.result
        : Array.isArray(body)
          ? body
          : []
      for (const item of list) {
        if (typeof item === "string" && item.trim()) {
          accounts.add(item.trim())
        } else if (
          item &&
          typeof item === "object" &&
          typeof (item as { account_id?: unknown }).account_id === "string"
        ) {
          const id = (item as { account_id: string }).account_id.trim()
          if (id) accounts.add(id)
        }
      }
    }
  } catch {
    // Fall back to known company + DB project accounts.
  }
  return [...accounts]
}

export function getDesktopVikingRebuildStatus(
  userId: string,
): VikingRebuildStatus {
  const current = desktopRebuildState.get(userId)
  return current
    ? { ...current, warnings: [...current.warnings] }
    : emptyRebuildStatus()
}

export function getSharedVikingRebuildStatus(): VikingRebuildStatus {
  return { ...sharedRebuildState, warnings: [...sharedRebuildState.warnings] }
}

export type SharedVikingFullStatus = SharedVikingStatus & {
  indexEmbedding: VikingIndexEmbedding | null
  embeddingMismatch: VikingEmbeddingMismatch | null
  rebuild: VikingRebuildStatus
}

export async function getSharedVikingFullStatus(
  db: Db,
): Promise<SharedVikingFullStatus> {
  const [status, inspected] = await Promise.all([
    getSharedVikingStatus(db),
    inspectSharedVikingEmbedding(db),
  ])
  const rebuild = getSharedVikingRebuildStatus()
  return {
    ...status,
    applying: status.applying || rebuild.rebuilding,
    indexEmbedding: inspected.indexEmbedding,
    embeddingMismatch: inspected.embeddingMismatch,
    rebuild,
  }
}

export function startDesktopVikingRebuild(
  db: Db,
  userId: string,
  hub?: EventHub,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const existing = desktopRebuildJobs.get(userId)
  if (existing) return existing

  const desktop = db.desktop(userId)
  if (!desktop) {
    throw new HttpError(404, "desktop record missing", "desktop_missing")
  }
  const auth = resolveDesktopProviders(db, userId)
  if (!vikingProviderReady(auth.viking)) {
    throw new HttpError(
      503,
      "Set OpenViking models in Config before rebuilding the memory index.",
      "viking_models_missing",
    )
  }

  const state: VikingRebuildStatus = {
    ...emptyRebuildStatus(),
    rebuilding: true,
    phase: "stopping",
    accountsTotal: 1,
    startedAt: Date.now(),
  }
  desktopRebuildState.set(userId, state)

  const job = (async () => {
    let backupDir: string | null = null
    let volume = ""
    try {
      state.phase = "starting"
      const backupTag = String(Date.now())
      const started = await rotateAndStartDesktopViking(
        userId,
        desktop,
        auth.viking,
        backupTag,
        auth.chatKeys,
        auth.teamOpencodeAuth,
        db,
      )
      backupDir = started.backupDir
      volume = started.volume
      invalidateVikingIndexCache(`desktop:${userId}`)

      state.phase = "reindexing"
      const key = vikingUserKey(desktop.vikingKey)
      const stats = await reindexVikingAccount(
        started.baseUrl,
        {
          "x-api-key": key,
          authorization: `Bearer ${key}`,
        },
        fetchImpl,
      )
      state.scanned = stats.scanned
      state.rebuilt = stats.rebuilt
      state.failed = stats.failed
      state.warnings = stats.warnings
      state.accountsDone = 1

      if (backupDir && volume) {
        if (stats.failed === 0) {
          state.phase = "cleaning"
          await cleanupVikingVectorBackup(volume, backupDir)
          state.backupKept = false
        } else {
          state.backupKept = true
          state.warnings = [
            ...state.warnings,
            `Kept previous vector index backup (${backupDir}) because ${stats.failed} record(s) failed to re-embed.`,
          ].slice(0, MAX_WARNINGS)
        }
      }
      state.phase = "done"
    } catch (error) {
      state.phase = "error"
      state.lastError = redactSecrets(
        error instanceof Error ? error.message : "memory index rebuild failed",
      )
      console.error(`desktop viking rebuild ${userId}: ${state.lastError}`)
    } finally {
      state.rebuilding = false
      state.finishedAt = Date.now()
      invalidateVikingIndexCache(`desktop:${userId}`)
      desktopRebuildJobs.delete(userId)
      hub?.emit(userId, { type: "catalog.changed" })
    }
  })()

  desktopRebuildJobs.set(userId, job)
  return job
}

export function startSharedVikingRebuild(
  db: Db,
  hub?: EventHub,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (sharedRebuildJob) return sharedRebuildJob

  if (!sharedVikingActive(db)) {
    throw new HttpError(
      400,
      "shared OpenViking is not enabled",
      "shared_viking_disabled",
    )
  }
  const cfg = getTeamConfig(db).sharedViking
  if (cfg.deployment !== "managed") {
    throw new HttpError(
      400,
      "cannot rebuild an external OpenViking server from open-bot",
      "shared_viking_external",
    )
  }
  const spec = resolveSharedVikingSpec(db)

  sharedRebuildState = {
    ...emptyRebuildStatus(),
    rebuilding: true,
    phase: "stopping",
    startedAt: Date.now(),
  }

  const job = (async () => {
    let backupDir: string | null = null
    let volume = ""
    try {
      sharedRebuildState.phase = "starting"
      const backupTag = String(Date.now())
      const started = await rotateAndStartSharedViking(spec, backupTag)
      backupDir = started.backupDir
      volume = started.volume
      resetVikingAccountCache()
      invalidateVikingIndexCache("shared")

      sharedRebuildState.phase = "reindexing"
      const accounts = await discoverSharedAccounts(
        db,
        started.baseUrl,
        spec.rootKey,
        fetchImpl,
      )
      sharedRebuildState.accountsTotal = accounts.length

      for (const accountId of accounts) {
        const stats = await reindexVikingAccount(
          started.baseUrl,
          {
            "x-api-key": spec.rootKey,
            "x-openviking-account": accountId,
            "x-openviking-user": "ob_admin",
            "x-openviking-role": "admin",
          },
          fetchImpl,
        )
        sharedRebuildState.scanned += stats.scanned
        sharedRebuildState.rebuilt += stats.rebuilt
        sharedRebuildState.failed += stats.failed
        for (const warning of stats.warnings) {
          if (sharedRebuildState.warnings.length < MAX_WARNINGS) {
            sharedRebuildState.warnings.push(`[${accountId}] ${warning}`)
          }
        }
        sharedRebuildState.accountsDone += 1
      }

      if (backupDir && volume) {
        if (sharedRebuildState.failed === 0) {
          sharedRebuildState.phase = "cleaning"
          await cleanupVikingVectorBackup(volume, backupDir)
          sharedRebuildState.backupKept = false
        } else {
          sharedRebuildState.backupKept = true
          sharedRebuildState.warnings = [
            ...sharedRebuildState.warnings,
            `Kept previous vector index backup (${backupDir}) because ${sharedRebuildState.failed} record(s) failed to re-embed.`,
          ].slice(0, MAX_WARNINGS)
        }
      }
      sharedRebuildState.phase = "done"
    } catch (error) {
      sharedRebuildState.phase = "error"
      sharedRebuildState.lastError = redactSecrets(
        error instanceof Error
          ? error.message
          : "shared memory index rebuild failed",
      )
      console.error(`shared viking rebuild: ${sharedRebuildState.lastError}`)
    } finally {
      sharedRebuildState.rebuilding = false
      sharedRebuildState.finishedAt = Date.now()
      invalidateVikingIndexCache("shared")
      sharedRebuildJob = null
      if (hub) announceTeamChange(db, hub)
    }
  })()

  sharedRebuildJob = job
  return job
}
