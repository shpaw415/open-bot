import { createHmac } from "node:crypto"
import type { Db } from "@open-bot/db"
import { endpoint, sharedVikingEndpoint } from "./docker"
import { userKey } from "./env"
import { HttpError } from "./http-error"
import { randomToken } from "./passwords"
import { SHARED_VIKING_ROOT_KEY_SETTING } from "./runtime-keys"
import {
  getTeamConfig,
  type SharedVikingAuthMode,
  type SharedVikingDeployment,
  sharedVikingActive,
} from "./team"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import {
  ensureVikingAccount,
  ensureVikingAccountUser,
  vikingAccountUserKey,
  vikingUserKey,
} from "./viking-user"

export { SHARED_VIKING_ROOT_KEY_SETTING }

export type SharedVikingUpstream = {
  deployment: SharedVikingDeployment
  baseUrl: string
  authMode: SharedVikingAuthMode
  rootKey: string
}

export type UpstreamIdentity = {
  accountId: string
  userId: string
  role: "user" | "admin"
  actorPeerId?: string
}

export type VikingDirectTarget = {
  shared: boolean
  baseUrl: string
  authMode: SharedVikingAuthMode
  rootKey: string
  headersFor: (
    identity?: Partial<UpstreamIdentity>,
  ) => Promise<Record<string, string>>
}

const ensuredAccounts = new Set<string>()
const ensuredUsers = new Set<string>()

export function resetVikingAccountCache() {
  ensuredAccounts.clear()
  ensuredUsers.clear()
}

export function evictVikingAccountUserCache(accountId: string, userId: string) {
  const needle = `\0${accountId}\0${userId}\0`
  for (const key of ensuredUsers) {
    if (key.includes(needle)) ensuredUsers.delete(key)
  }
}

export function vikingPersonalSkillsRoot(userId: string): string {
  return `viking://user/${vikingEmployeeUserId(userId)}/skills`
}

export function sharedVikingRootKey(db: Db): string {
  const existing = db.getSetting(SHARED_VIKING_ROOT_KEY_SETTING)
  if (existing) return existing
  const generated = randomToken()
  db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, generated)
  return generated
}

export function vikingEmployeeUserId(userId: string): string {
  return `u_${userKey(userId)}`
}

export function derivedAccountSeed(rootKey: string, accountId: string): string {
  return createHmac("sha256", rootKey)
    .update(`ov-account:${accountId}`)
    .digest("hex")
}

export async function resolveSharedVikingUpstream(
  db: Db,
): Promise<SharedVikingUpstream> {
  const cfg = getTeamConfig(db).sharedViking
  if (cfg.deployment === "external") {
    if (!cfg.externalUrl || !cfg.externalRootKey) {
      throw new HttpError(
        503,
        "External shared OpenViking URL and root key are not configured.",
        "shared_viking_unconfigured",
      )
    }
    return {
      deployment: "external",
      baseUrl: cfg.externalUrl.replace(/\/+$/, ""),
      authMode: cfg.externalAuthMode,
      rootKey: cfg.externalRootKey,
    }
  }
  const baseUrl = await sharedVikingEndpoint()
  return {
    deployment: "managed",
    baseUrl: baseUrl.replace(/\/+$/, ""),
    authMode: "trusted",
    rootKey: sharedVikingRootKey(db),
  }
}

export async function ensureUpstreamAccountIdentity(
  upstream: SharedVikingUpstream,
  accountId: string,
  userId: string,
  role: "user" | "admin",
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const seed = derivedAccountSeed(upstream.rootKey, accountId)
  const acctCacheKey = `${upstream.baseUrl}\0${accountId}`
  if (!ensuredAccounts.has(acctCacheKey)) {
    await ensureVikingAccount(
      upstream.baseUrl,
      upstream.rootKey,
      accountId,
      "ob_admin",
      upstream.authMode === "api_key" ? seed : undefined,
      fetchImpl,
    )
    ensuredAccounts.add(acctCacheKey)
  }
  const userCacheKey = `${acctCacheKey}\0${userId}\0${role}`
  if (!ensuredUsers.has(userCacheKey)) {
    await ensureVikingAccountUser(
      upstream.baseUrl,
      upstream.rootKey,
      accountId,
      userId,
      role,
      upstream.authMode === "api_key" ? seed : undefined,
      fetchImpl,
    )
    ensuredUsers.add(userCacheKey)
  }
  if (upstream.authMode === "trusted") return upstream.rootKey
  return vikingAccountUserKey(accountId, userId, upstream.rootKey, seed)
}

export async function buildUpstreamHeaders(
  upstream: SharedVikingUpstream,
  identity: UpstreamIdentity,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {}
  const key = await ensureUpstreamAccountIdentity(
    upstream,
    identity.accountId,
    identity.userId,
    identity.role,
    fetchImpl,
  )
  if (upstream.authMode === "trusted") {
    headers["x-api-key"] = upstream.rootKey
    headers["x-openviking-account"] = identity.accountId
    headers["x-openviking-user"] = identity.userId
    headers["x-openviking-role"] = identity.role
  } else {
    headers["x-api-key"] = key
    headers.authorization = `Bearer ${key}`
  }
  if (identity.actorPeerId) {
    headers["x-openviking-actor-peer"] = identity.actorPeerId
  }
  return headers
}

export async function resolveVikingTargetForUser(
  db: Db,
  userId: string,
  userRole: "admin" | "user" = "user",
  fetchImpl: typeof fetch = fetch,
): Promise<VikingDirectTarget> {
  if (sharedVikingActive(db)) {
    const upstream = await resolveSharedVikingUpstream(db)
    const empUserId = vikingEmployeeUserId(userId)
    return {
      shared: true,
      baseUrl: upstream.baseUrl,
      authMode: upstream.authMode,
      rootKey: upstream.rootKey,
      headersFor: (override) =>
        buildUpstreamHeaders(
          upstream,
          {
            accountId: override?.accountId ?? COMPANY_ACCOUNT_ID,
            userId: override?.userId ?? empUserId,
            role: override?.role ?? userRole,
            actorPeerId: override?.actorPeerId,
          },
          fetchImpl,
        ),
    }
  }
  const desktop = db.desktop(userId)
  if (!desktop) {
    throw new HttpError(404, "desktop record missing", "desktop_missing")
  }
  const baseUrl = await endpoint(userId, "viking", 1933)
  const key = vikingUserKey(desktop.vikingKey)
  return {
    shared: false,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    authMode: "api_key",
    rootKey: desktop.vikingKey,
    headersFor: async (override) => ({
      "x-api-key": key,
      authorization: `Bearer ${key}`,
      ...(override?.actorPeerId
        ? { "x-openviking-actor-peer": override.actorPeerId }
        : {}),
    }),
  }
}
