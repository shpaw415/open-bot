import { type Db, vikingProviderReady } from "@open-bot/db"
import {
  type DesktopSharedVikingMode,
  ensureSharedViking,
  type SharedVikingSpec,
  sharedVikingRunning,
  stopSharedViking,
  syncSharedViking,
} from "./docker"
import { HttpError } from "./http-error"
import { resolveVikingProvider } from "./key-vault"
import { getTeamOpenAiOauth } from "./openai-oauth-broker"
import { getTeamConfig, getTeamOpencodeAuth, sharedVikingActive } from "./team"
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
  return true
}

export async function syncManagedSharedViking(db: Db): Promise<boolean> {
  if (!sharedVikingActive(db)) {
    if (await sharedVikingRunning().catch(() => false)) {
      await stopSharedViking().catch(() => {})
      resetVikingAccountCache()
    }
    return false
  }
  if (getTeamConfig(db).sharedViking.deployment !== "managed") {
    if (await sharedVikingRunning().catch(() => false)) {
      await stopSharedViking().catch(() => {})
      resetVikingAccountCache()
    }
    return false
  }
  const spec = resolveSharedVikingSpec(db)
  const changed = await syncSharedViking(spec)
  if (changed) resetVikingAccountCache()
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
