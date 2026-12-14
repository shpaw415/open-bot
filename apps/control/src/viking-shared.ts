import { type Db, vikingProviderReady } from "@open-bot/db"
import {
  type DesktopSharedVikingMode,
  ensureSharedViking,
  type SharedVikingSpec,
  sharedVikingRunning,
  stopSharedViking,
  syncSharedViking,
} from "./docker"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { resolveVikingProvider } from "./key-vault"
import { getTeamOpenAiOauth } from "./openai-oauth-broker"
import {
  announceTeamChange,
  getTeamConfig,
  getTeamOpencodeAuth,
  type SharedVikingDeployment,
  sharedVikingActive,
} from "./team"
import {
  codexBootstrapFromOpencodeAuth,
  type OpencodeAuthEntry,
  resolveVikingVlm,
} from "./viking-models"
import {
  resetVikingAccountCache,
  resolveSharedVikingUpstream,
  sharedVikingRootKey,
} from "./viking-target"
import { redactSecrets } from "./watchdog-rules"

export type SharedVikingPhase = "idle" | "syncing" | "restarting"

export type SharedVikingStatus = {
  enabled: boolean
  active: boolean
  deployment: SharedVikingDeployment
  applying: boolean
  phase: SharedVikingPhase
  running: boolean | null
  lastError: string | null
  lastErrorCode: string | null
  updatedAt: number | null
}

type RuntimeState = {
  applying: boolean
  phase: SharedVikingPhase
  lastError: string | null
  lastErrorCode: string | null
  updatedAt: number | null
}

type QueuedJob = {
  db: Db
  hub?: EventHub
  restart: boolean
  afterSync: Array<(syncFailed: boolean) => Promise<void>>
  waiters: Array<() => void>
}

const DEFAULT_ADMIN_APPLY_WAIT_MS = 2_500
const MAX_ADMIN_APPLY_WAIT_MS = 15_000

const runtimeState: RuntimeState = {
  applying: false,
  phase: "idle",
  lastError: null,
  lastErrorCode: null,
  updatedAt: null,
}

let activeJob: Promise<void> | null = null
let queuedJob: QueuedJob | null = null

export function adminApplyWaitMs(): number {
  const raw = process.env.OPEN_BOT_ADMIN_APPLY_WAIT_MS
  if (raw === undefined || raw.trim() === "") return DEFAULT_ADMIN_APPLY_WAIT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_ADMIN_APPLY_WAIT_MS
  return Math.min(Math.floor(parsed), MAX_ADMIN_APPLY_WAIT_MS)
}

export function resetSharedVikingRuntimeForTest() {
  runtimeState.applying = false
  runtimeState.phase = "idle"
  runtimeState.lastError = null
  runtimeState.lastErrorCode = null
  runtimeState.updatedAt = null
  activeJob = null
  queuedJob = null
}

function recordSharedVikingError(error: unknown) {
  const raw =
    error instanceof Error ? error.message : "shared OpenViking sync failed"
  runtimeState.lastError = redactSecrets(raw)
  runtimeState.lastErrorCode =
    error instanceof HttpError ? (error.code ?? null) : null
  runtimeState.updatedAt = Date.now()
}

function clearSharedVikingError() {
  runtimeState.lastError = null
  runtimeState.lastErrorCode = null
  runtimeState.updatedAt = Date.now()
}

export async function waitForJob(
  job: Promise<void>,
  waitMs: number,
): Promise<boolean> {
  if (waitMs <= 0) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      job.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function sharedVikingRuntimeSnapshot() {
  return { ...runtimeState }
}

export async function getSharedVikingStatus(
  db: Db,
): Promise<SharedVikingStatus> {
  const cfg = getTeamConfig(db).sharedViking
  const active = sharedVikingActive(db)
  const running =
    active && cfg.deployment === "managed"
      ? await sharedVikingRunning().catch(() => false)
      : null
  return {
    enabled: cfg.enabled,
    active,
    deployment: cfg.deployment,
    applying: runtimeState.applying,
    phase: runtimeState.phase,
    running,
    lastError: runtimeState.lastError,
    lastErrorCode: runtimeState.lastErrorCode,
    updatedAt: runtimeState.updatedAt,
  }
}

export function scheduleSharedVikingJob(
  db: Db,
  opts: {
    hub?: EventHub
    restart?: boolean
    afterSync?: (syncFailed: boolean) => Promise<void>
  } = {},
): Promise<void> {
  if (activeJob) {
    return new Promise<void>((resolve) => {
      if (!queuedJob) {
        queuedJob = {
          db,
          hub: opts.hub,
          restart: Boolean(opts.restart),
          afterSync: opts.afterSync ? [opts.afterSync] : [],
          waiters: [resolve],
        }
      } else {
        queuedJob.db = db
        if (opts.hub) queuedJob.hub = opts.hub
        queuedJob.restart = queuedJob.restart || Boolean(opts.restart)
        if (opts.afterSync) queuedJob.afterSync.push(opts.afterSync)
        queuedJob.waiters.push(resolve)
      }
    })
  }

  let resolveFirst!: () => void
  const firstDone = new Promise<void>((resolve) => {
    resolveFirst = resolve
  })

  let current: QueuedJob | null = {
    db,
    hub: opts.hub,
    restart: Boolean(opts.restart),
    afterSync: opts.afterSync ? [opts.afterSync] : [],
    waiters: [resolveFirst],
  }

  const runLoop = (async () => {
    let lastDb = db
    let lastHub = opts.hub
    while (current) {
      const turn = current
      current = null
      lastDb = turn.db
      if (turn.hub) lastHub = turn.hub
      runtimeState.applying = true
      runtimeState.phase = turn.restart ? "restarting" : "syncing"
      runtimeState.lastError = null
      runtimeState.lastErrorCode = null
      runtimeState.updatedAt = Date.now()
      let syncFailed = false
      try {
        if (turn.restart) {
          await stopSharedViking()
          resetVikingAccountCache()
          await ensureManagedSharedViking(turn.db)
        } else {
          await syncManagedSharedViking(turn.db)
        }
        clearSharedVikingError()
      } catch (error) {
        syncFailed = true
        recordSharedVikingError(error)
        console.error(
          `team shared viking ${turn.restart ? "restart" : "sync"}: ${runtimeState.lastError}`,
        )
      }
      for (const callback of turn.afterSync) {
        try {
          await callback(syncFailed)
        } catch (error) {
          console.error(
            `team shared viking follow-up: ${error instanceof Error ? error.message : error}`,
          )
        }
      }
      if (queuedJob) {
        for (const notify of turn.waiters) notify()
        current = queuedJob
        queuedJob = null
      } else {
        runtimeState.applying = false
        runtimeState.phase = "idle"
        runtimeState.updatedAt = Date.now()
        activeJob = null
        for (const notify of turn.waiters) notify()
        if (lastHub) announceTeamChange(lastDb, lastHub)
      }
    }
  })()

  activeJob = runLoop
  return firstDone
}

function teamVlmAuth(db: Db): Record<string, OpencodeAuthEntry> | null {
  const entries = (getTeamOpencodeAuth(db)?.entries ?? {}) as Record<
    string,
    OpencodeAuthEntry
  >
  const oauth = getTeamOpenAiOauth(db)
  const merged: Record<string, OpencodeAuthEntry> = { ...entries }
  if (oauth && !merged.openai) {
    merged.openai = {
      type: "oauth",
      access: oauth.access,
      refresh: oauth.refresh,
      ...(oauth.accountId ? { accountId: oauth.accountId } : {}),
    }
  }
  return Object.keys(merged).length > 0 ? merged : null
}

export function resolveSharedVikingSpec(db: Db): SharedVikingSpec {
  const cfg = getTeamConfig(db)
  const resolved = resolveVikingProvider(db, "__team__")?.value ?? null
  if (!vikingProviderReady(resolved)) {
    throw new HttpError(
      503,
      "Configure shared OpenViking embedding and VLM models in Admin → Team before enabling shared OpenViking.",
      "viking_models_missing",
    )
  }
  const auth = resolved.vlmSource === "opencode" ? teamVlmAuth(db) : null
  const vlm = resolveVikingVlm(
    resolved,
    auth,
    (slug) => db.getTeamKey(slug)?.apiKey ?? "",
  )
  if ("error" in vlm) {
    throw new HttpError(503, vlm.error, "viking_vlm_unresolved")
  }
  return {
    rootKey: sharedVikingRootKey(db),
    viking: resolved,
    vlm: vlm.vlm,
    memoryMb: cfg.sharedViking.memoryMb,
    cpuCores: cfg.sharedViking.cpuCores,
    codexBootstrap:
      vlm.vlm.backend === "openai-codex"
        ? codexBootstrapFromOpencodeAuth(auth)
        : null,
  }
}

export function resolveDesktopSharedVikingMode(
  db: Db,
): DesktopSharedVikingMode {
  if (!sharedVikingActive(db)) return null
  const cfg = getTeamConfig(db).sharedViking
  if (cfg.deployment === "external") return { mode: "external" }
  return { mode: "managed", spec: resolveSharedVikingSpec(db) }
}

export async function ensureManagedSharedViking(db: Db): Promise<boolean> {
  if (!sharedVikingActive(db)) return false
  if (getTeamConfig(db).sharedViking.deployment !== "managed") return false
  const spec = resolveSharedVikingSpec(db)
  await ensureSharedViking(spec)
  if (!runtimeState.applying) clearSharedVikingError()
  return true
}

export async function syncManagedSharedViking(db: Db): Promise<boolean> {
  if (!sharedVikingActive(db)) {
    if (await sharedVikingRunning().catch(() => false)) {
      await stopSharedViking().catch(() => {})
      resetVikingAccountCache()
    }
    if (!runtimeState.applying) clearSharedVikingError()
    return false
  }
  if (getTeamConfig(db).sharedViking.deployment !== "managed") {
    if (await sharedVikingRunning().catch(() => false)) {
      await stopSharedViking().catch(() => {})
      resetVikingAccountCache()
    }
    if (!runtimeState.applying) clearSharedVikingError()
    return false
  }
  const spec = resolveSharedVikingSpec(db)
  const changed = await syncSharedViking(spec)
  if (changed) resetVikingAccountCache()
  if (!runtimeState.applying) clearSharedVikingError()
  return changed
}

export async function testSharedVikingConnection(
  input: {
    url: string
    authMode: "trusted" | "api_key"
    rootKey: string
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  ok: boolean
  health: boolean
  adminOk: boolean
  accounts: number | null
  error?: string
}> {
  const base = input.url.trim().replace(/\/+$/, "")
  try {
    const healthRes = await fetchImpl(`${base}/health`, {
      signal: AbortSignal.timeout(8_000),
    })
    if (!healthRes.ok) {
      return {
        ok: false,
        health: false,
        adminOk: false,
        accounts: null,
        error: `health endpoint answered HTTP ${healthRes.status}`,
      }
    }
    const adminRes = await fetchImpl(`${base}/api/v1/admin/accounts`, {
      headers: { "x-api-key": input.rootKey },
      signal: AbortSignal.timeout(8_000),
    })
    if (!adminRes.ok) {
      const detail = (await adminRes.text().catch(() => "")).slice(0, 200)
      return {
        ok: false,
        health: true,
        adminOk: false,
        accounts: null,
        error: `admin API answered HTTP ${adminRes.status}${detail ? `: ${detail}` : ""}`,
      }
    }
    const body = (await adminRes.json().catch(() => null)) as {
      result?: unknown
    } | null
    const list = Array.isArray(body?.result)
      ? body.result
      : Array.isArray(body)
        ? body
        : null
    return {
      ok: true,
      health: true,
      adminOk: true,
      accounts: list ? list.length : null,
    }
  } catch (error) {
    return {
      ok: false,
      health: false,
      adminOk: false,
      accounts: null,
      error: error instanceof Error ? error.message : "connection failed",
    }
  }
}

export async function verifyExternalSharedViking(
  db: Db,
  fetchImpl: typeof fetch = fetch,
) {
  const upstream = await resolveSharedVikingUpstream(db)
  return testSharedVikingConnection(
    {
      url: upstream.baseUrl,
      authMode: upstream.authMode,
      rootKey: upstream.rootKey,
    },
    fetchImpl,
  )
}
