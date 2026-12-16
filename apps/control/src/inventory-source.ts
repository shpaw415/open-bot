import type { Db } from "@open-bot/db"
import { imageProviderById } from "./image-providers"
import { model3dProviderById } from "./model3d-providers"
import { system1ProviderById } from "./system1"
import { getTeamConfig } from "./team"
import { videoProviderById } from "./video-providers"
import {
  embedCatalogById,
  embedSupportsCustomVlm,
} from "./viking-embedding-catalog"
import { canonicalVoiceProviderId, voiceProviderForKind } from "./voice-catalog"
import { watchdogProviderById } from "./watchdog-catalog"

type Kind =
  | "image"
  | "video"
  | "model3d"
  | "system1"
  | "watchdog"
  | "stt"
  | "tts"
  | "embedding"
  | "vlm"

type Saved = {
  provider?: string | null
  apiKey?: string | null
  accountId?: string | null
  baseUrl?: string | null
}

// The caller authorizes team access. Inventory previews the requested scope,
// independent of the active host mode and the currently selected provider.
export function inventorySource(
  db: Db,
  userId: string,
  scope: "personal" | "team",
  kind: Kind,
  provider: string,
): {
  apiKey: string
  accountId?: string | null
  baseUrl?: string | null
  source: "vault" | "saved" | "none"
  hasVaultKey?: boolean
} | null {
  if (scope !== "team" && scope !== "personal") return null
  const team = scope === "team" ? getTeamConfig(db).providers : null
  let spec: { id: string; vaultSlug: string | null } | undefined
  let saved: Saved | null | undefined
  switch (kind) {
    case "image":
      spec = imageProviderById(provider)
      saved = team ? team.image : db.getRawImageProvider(userId)
      break
    case "video":
      spec = videoProviderById(provider)
      saved = team ? team.video : db.getRawVideoProvider(userId)
      break
    case "model3d":
      spec = model3dProviderById(provider)
      saved = team ? team.model3d : db.getRawModel3dProvider(userId)
      break
    case "system1": {
      spec = system1ProviderById(provider)
      const row = team ? team.system1 : db.getSystem1(userId)
      saved = { ...row, baseUrl: row?.endpoint }
      break
    }
    case "watchdog": {
      spec = watchdogProviderById(provider)
      const row = team ? team.watchdog : db.getWatchdogConfig(userId)
      saved = { ...row, baseUrl: provider === "custom" ? row?.baseUrl : null }
      break
    }
    case "stt":
    case "tts": {
      spec = voiceProviderForKind(provider, kind)
      const voice = team ? team.voice : db.getVoiceConfig(userId)
      saved = {
        provider: canonicalVoiceProviderId(voice?.[`${kind}Provider`] ?? ""),
        apiKey: voice?.[`${kind}ApiKey`],
        accountId: voice?.[`${kind}AccountId`],
      }
      break
    }
    case "embedding":
    case "vlm": {
      const entry = embedCatalogById(provider)
      if (!entry || (kind === "vlm" && !embedSupportsCustomVlm(provider)))
        return null
      spec = entry
      // The non-raw Viking getter can fall back to the legacy global row.
      const row = team ? team.viking : db.getRawVikingProvider(userId)
      if (row?.embedProvider === provider) {
        // OpenCode owns this VLM. Do not substitute an embedding vault key
        // or lose its custom endpoint by dropping just the saved row.
        if (kind === "vlm" && row.vlmSource === "opencode")
          return { source: "none", apiKey: "", accountId: null, baseUrl: null }
        const workers = provider === "cloudflare-workers-ai"
        const base = row.baseURL?.trim()
        const legacyAccount =
          workers && base
            ? /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([\w-]{1,64})\/ai(?:\/v1)?\/?$/.exec(
                base,
              )?.[1]
            : null
        saved = {
          provider: row.embedProvider,
          apiKey: entry.keyMode === "hidden" ? null : row.apiKey,
          accountId: row.embedAccountId?.trim() || legacyAccount,
          baseUrl: workers || entry.baseMode !== "hidden" ? base : null,
        }
      }
      break
    }
    default:
      return null
  }
  if (!spec || spec.id !== provider) return null
  const match = saved?.provider === provider ? saved : null
  const slug = spec.vaultSlug
  const vault = !slug
    ? null
    : scope === "team"
      ? db.getTeamKey(slug)
      : db.getUserKey(userId, slug)
  const key = match?.apiKey?.trim()
  const hasVaultKey = !!vault?.apiKey?.trim()
  const apiKey = key || vault?.apiKey?.trim() || ""
  const accountId =
    slug === "cloudflare"
      ? match?.accountId?.trim() || vault?.accountId?.trim() || null
      : null
  let baseUrl = match?.baseUrl?.trim() || null
  // A vault credential bound to a different host must never be tried at
  // a provider default. The adapter compares bases; it never fetches them.
  const vaultBase = !key && apiKey && vault?.baseUrl?.trim()
  if (
    vaultBase &&
    (!baseUrl || baseUrl.replace(/\/$/, "") !== vaultBase.replace(/\/$/, ""))
  ) {
    if (baseUrl) return { source: "none", apiKey: "", accountId, baseUrl, hasVaultKey }
    baseUrl = vaultBase
  }
  return {
    apiKey,
    source: key ? "saved" : apiKey ? "vault" : "none",
    hasVaultKey,
    accountId,
    baseUrl,
  }
}
