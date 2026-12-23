import { serviceAccess } from "./managed-services"
import { controlBase } from "./docker"
import { names, teamVikingNames } from "./env"
import {
  cloudflareAccountIdFromBaseURL,
  type Db,
  type ImageProvider,
  inferVikingEmbedProvider,
  type Model3dProvider,
  type System1Provider,
  type UserKey,
  type VideoProvider,
  type VikingProvider,
  vikingProviderReady,
} from "@open-bot/db"
import { imageProviderById } from "./image-providers"
import { model3dProviderById } from "./model3d-providers"
import { composeClefEndpoint, composeCloudflareEndpoint, system1FieldError, system1ProviderById } from "./system1"
import {
  effectiveUserKey,
  getTeamConfig,
  getTeamOpencodeAuth,
  saveTeamConfig,
  TEAM_VIKING_SEEDED_KEY,
  teamMode,
  vikingOverlayFromProvider,
} from "./team"
import { videoInventory } from "./video-inventory-sync"
import { videoProviderById } from "./video-providers"
import {
  embedCatalogById,
  isVikingEmbedProviderId,
  vikingEmbedVaultSlug,
} from "./viking-embedding-catalog"
import type { OpencodeAuthEntry } from "./viking-models"
import { personalVikingEmbedding } from "./plugin-embedding"

type VaultFill = Pick<
  UserKey,
  "apiKey" | "accountId" | "gatewayId" | "gatewayToken" | "gatewaySlug"
>

// Team mode: the overlay is authoritative. The effective shared fields come
// from the overlay section alone (null → unset); a missing section leaves the
// surface unconfigured. Personal mode keeps the raw per-user row.
function overlayValue(
  overlay: Record<string, string | null> | undefined,
  fields: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of fields) out[field] = overlay?.[field] ?? ""
  return out
}

const MEDIA_FIELDS = ["provider", "accountId", "apiKey", "model"] as const

function resolveMedia<
  T extends {
    provider: string
    accountId: string
    apiKey: string
    model: string
  },
>(
  db: Db,
  userId: string,
  section: "image" | "video" | "model3d",
  raw: T | null,
  vaultSlug: (providerId: string) => string,
  fill: (value: T, vault: VaultFill | null) => T,
): Resolved<T> | null {
  const config = getTeamConfig(db)
  if (config.mode === "team") {
    const overlay = config.providers[section]
    if (!overlay) return null
    const base = overlayValue(
      overlay as Record<string, string | null>,
      MEDIA_FIELDS,
    ) as unknown as T
    const vault = effectiveUserKey(db, userId, vaultSlug(base.provider))
    return {
      value: fill(base, vault),
      keySource: keySourceOf(base.apiKey, vault),
    }
  }
  if (!raw) return null
  const vault = effectiveUserKey(db, userId, vaultSlug(raw.provider))
  return { value: fill(raw, vault), keySource: keySourceOf(raw.apiKey, vault) }
}

export type KeyVaultFieldId =
  | "apiKey"
  | "accountId"
  | "gatewayId"
  | "gatewayToken"
  | "gatewaySlug"
  | "baseUrl"

export type KeyVaultField = {
  id: KeyVaultFieldId
  label: string
  placeholder: string
  required: boolean
  secret?: boolean
}

export type KeyVaultSlug =
  | "cloudflare"
  | "openai"
  | "google"
  | "xai"
  | "anthropic"
  | "openrouter"
  | "stability"
  | "replicate"
  | "fal"
  | "meshy"
  | "tripo"
  | "laya"

export type KeyVaultSpec = {
  id: KeyVaultSlug
  label: string
  description: string
  chatProvider: boolean
  fields: KeyVaultField[]
  usedBy: string[]
}

const apiKeyField = (label: string, placeholder: string): KeyVaultField => ({
  id: "apiKey",
  label,
  placeholder,
  required: true,
  secret: true,
})

export const keyVault: KeyVaultSpec[] = [
  {
    id: "cloudflare",
    label: "Cloudflare",
    description:
      "Account-wide Cloudflare token, account ID, and AI Gateway details. Shared by Workers AI, xAI Gateway, and desktop navigation.",
    chatProvider: false,
    fields: [
      apiKeyField("API token", "Cloudflare API token"),
      {
        id: "accountId",
        label: "Account ID",
        placeholder: "Cloudflare account ID",
        required: true,
      },
      {
        id: "gatewayId",
        label: "Gateway ID",
        placeholder: "AI Gateway id (optional)",
        required: false,
      },
      {
        id: "gatewayToken",
        label: "Gateway token",
        placeholder: "cf-aig-authorization token (optional)",
        required: false,
        secret: true,
      },
      {
        id: "gatewaySlug",
        label: "Custom provider slug",
        placeholder: "jev (optional)",
        required: false,
      },
    ],
    usedBy: [
      "OpenViking memory",
      "Image · Cloudflare Workers AI",
      "Image & video · xAI (Cloudflare Gateway)",
      "Desktop navigation · Cloudflare Jev / Clef",
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    description: "OpenAI API key for chat and media models.",
    chatProvider: true,
    fields: [apiKeyField("API key", "OpenAI API key")],
    usedBy: ["Chat models", "OpenViking memory", "Image & video · OpenAI"],
  },
  {
    id: "google",
    label: "Google",
    description: "Gemini API key for chat and media models.",
    chatProvider: true,
    fields: [apiKeyField("API key", "Gemini API key")],
    usedBy: ["Chat models", "OpenViking memory", "Image & video · Google"],
  },
  {
    id: "xai",
    label: "xAI",
    description: "xAI API key for chat and image models.",
    chatProvider: true,
    fields: [apiKeyField("API key", "xAI API key")],
    usedBy: ["Chat models", "Image & video · xAI"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    description: "Anthropic API key for chat models.",
    chatProvider: true,
    fields: [apiKeyField("API key", "Anthropic API key")],
    usedBy: ["Chat models"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "OpenRouter API key, optionally with a custom base URL.",
    chatProvider: true,
    fields: [
      apiKeyField("API key", "OpenRouter API key"),
      {
        id: "baseUrl",
        label: "Base URL",
        placeholder: "https://openrouter.ai/api/v1 (optional)",
        required: false,
      },
    ],
    usedBy: ["Chat models"],
  },
  {
    id: "stability",
    label: "Stability AI",
    description: "Stability API key for image models.",
    chatProvider: false,
    fields: [apiKeyField("API key", "Stability API key")],
    usedBy: ["Image · Stability"],
  },
  {
    id: "replicate",
    label: "Replicate",
    description: "Replicate API token for image and video models.",
    chatProvider: false,
    fields: [apiKeyField("API token", "Replicate API token")],
    usedBy: ["Image & video · Replicate", "3D · Replicate"],
  },
  {
    id: "fal",
    label: "fal",
    description: "fal API key for video and 3D models.",
    chatProvider: false,
    fields: [apiKeyField("API key", "fal API key")],
    usedBy: ["Video & 3D · fal"],
  },
  {
    id: "meshy",
    label: "Meshy",
    description: "Meshy API key for 3D models.",
    chatProvider: false,
    fields: [apiKeyField("API key", "Meshy API key")],
    usedBy: ["3D · Meshy"],
  },
  {
    id: "tripo",
    label: "Tripo",
    description: "Tripo API key for 3D models.",
    chatProvider: false,
    fields: [apiKeyField("API key", "Tripo API key")],
    usedBy: ["3D · Tripo"],
  },
  {
    id: "laya",
    label: "Laya",
    description:
      "Optional self-hosted Laya key and base URL for desktop navigation.",
    chatProvider: false,
    fields: [
      apiKeyField("API key", "Laya API key (optional)"),
      {
        id: "baseUrl",
        label: "Base URL",
        placeholder: "http://laya:8010 (optional)",
        required: false,
      },
    ],
    usedBy: ["Desktop navigation · Laya"],
  },
]

export function keyVaultSpecById(id: string) {
  return keyVault.find((item) => item.id === id)
}

export function keyVaultPublic() {
  return keyVault.map(
    ({ id, label, description, chatProvider, fields, usedBy }) => ({
      id,
      label,
      description,
      chatProvider,
      fields,
      usedBy,
    }),
  )
}

// Vault slugs live on each provider's catalog spec — one source of truth.
export function imageVaultSlug(providerId: string) {
  return imageProviderById(providerId)?.vaultSlug ?? ""
}

export function videoVaultSlug(providerId: string) {
  return videoProviderById(providerId)?.vaultSlug ?? ""
}

export function model3dVaultSlug(providerId: string) {
  return model3dProviderById(providerId)?.vaultSlug ?? ""
}

export function system1VaultSlug(providerId: string) {
  return system1ProviderById(providerId)?.vaultSlug ?? ""
}

export function chatVaultSlugs() {
  return keyVault.filter((item) => item.chatProvider).map((item) => item.id)
}

export function fillImageFromVault(
  value: ImageProvider,
  vault: VaultFill | null,
): ImageProvider {
  return {
    ...value,
    apiKey: value.apiKey || vault?.apiKey || "",
    accountId: value.accountId || vault?.accountId || "",
  }
}

export function fillVideoFromVault(
  value: VideoProvider,
  vault: VaultFill | null,
): VideoProvider {
  return {
    ...value,
    apiKey: value.apiKey || vault?.apiKey || "",
    accountId: value.accountId || vault?.accountId || "",
  }
}

export function fillModel3dFromVault(
  value: Model3dProvider,
  vault: VaultFill | null,
): Model3dProvider {
  return {
    ...value,
    apiKey: value.apiKey || vault?.apiKey || "",
    accountId: value.accountId || vault?.accountId || "",
  }
}

export function fillSystem1FromVault(
  value: System1Provider,
  vault: VaultFill | null,
): System1Provider {
  const accountId = value.accountId || vault?.accountId || ""
  const gatewayId = value.gatewayId || vault?.gatewayId || ""
  const slug = value.slug || vault?.gatewaySlug || ""
  let endpoint = value.endpoint
  if (!endpoint && value.provider === "cloudflare-clef")
    endpoint = composeClefEndpoint(accountId, value.model || "clef")
  if (!endpoint && value.provider === "cloudflare-jev")
    endpoint = composeCloudflareEndpoint(accountId, gatewayId, slug)
  return {
    ...value,
    endpoint,
    apiKey: value.apiKey || vault?.apiKey || "",
    gatewayToken: value.gatewayToken || vault?.gatewayToken || "",
    accountId, gatewayId, slug,
  }
}

export type KeySource = "setup" | "vault" | null
export type Resolved<T> = { value: T; keySource: KeySource }

function keySourceOf(setupKey: string, vault: VaultFill | null): KeySource {
  if (setupKey) return "setup"
  return vault?.apiKey ? "vault" : null
}

export function resolveImageProvider(
  db: Db,
  userId: string,
): Resolved<ImageProvider> | null {
  return resolveMedia(
    db,
    userId,
    "image",
    db.getRawImageProvider(userId),
    imageVaultSlug,
    fillImageFromVault,
  )
}

export function resolveVideoProvider(
  db: Db,
  userId: string,
): Resolved<VideoProvider> | null {
  return resolveMedia(
    db,
    userId,
    "video",
    db.getRawVideoProvider(userId),
    videoVaultSlug,
    fillVideoFromVault,
  )
}

export function resolveModel3dProvider(
  db: Db,
  userId: string,
): Resolved<Model3dProvider> | null {
  return resolveMedia(
    db,
    userId,
    "model3d",
    db.getRawModel3dProvider(userId),
    model3dVaultSlug,
    fillModel3dFromVault,
  )
}

const SYSTEM1_FIELDS = [
  "provider",
  "endpoint",
  "apiKey",
  "gatewayToken",
  "model",
  "accountId",
  "gatewayId",
  "slug",
] as const

function managedNavigation(db: Db, uid: string): Resolved<System1Provider> | null {
  const access = serviceAccess(db, uid, "navigation")
  if (!access) return null
  return { keySource: "setup", value: {
    provider: "cloudflare-clef", model: "clef", apiKey: access.token,
    endpoint: controlBase(names(uid).network) + access.path + "/systemone",
    gatewayToken: "", accountId: "", gatewayId: "", slug: "",
  }}
}

function managedMemory(db: Db, uid: string): Resolved<VikingProvider> | null {
  const access = serviceAccess(db, uid, "memory")
  if (!access) return null
  const network = uid === "__team__" ? teamVikingNames().network : names(uid).network
  const value: VikingProvider = {
    baseURL: controlBase(network) + access.path, apiKey: access.token,
    embedProvider: "custom-openai-compatible", embedAccountId: "",
    embedModel: "bge-m3", embedDimension: 1024, vlmModel: "mistral", vlmSource: "custom", vlmProvider: "",
  }
  return { keySource: "setup", value: uid === "__team__" ? value : personalVikingEmbedding(db, uid, value) }
}

export function resolveSystem1(
  db: Db,
  userId: string,
): Resolved<System1Provider> | null {
  const config = getTeamConfig(db)
  if (config.mode === "team") {
    const overlay = config.providers.system1
    if (!overlay) return managedNavigation(db, userId)
    const base = overlayValue(
      overlay as Record<string, string | null>,
      SYSTEM1_FIELDS,
    ) as unknown as System1Provider
    const vault = effectiveUserKey(db, userId, system1VaultSlug(base.provider))
    const hasOwn = Boolean(base.apiKey)
    return {
      value: fillSystem1FromVault(base, vault),
      keySource: hasOwn ? "setup" : vault?.apiKey ? "vault" : null,
    }
  }
  const raw = db.getSystem1(userId)
  if (!raw) return managedNavigation(db, userId)
  const vault = effectiveUserKey(db, userId, system1VaultSlug(raw.provider))
  const hasOwn = Boolean(raw.apiKey)
  return {
    value: fillSystem1FromVault(raw, vault),
    keySource: hasOwn ? "setup" : vault?.apiKey ? "vault" : null,
  }
}

export function resolveChatKeys(
  db: Db,
  userId: string,
): { slug: string; key: string }[] {
  return chatVaultSlugs()
    .map((slug) => ({
      slug,
      key: effectiveUserKey(db, userId, slug)?.apiKey ?? "",
    }))
    .filter((item) => item.key !== "")
}

export function fillVikingFromVault(
  value: VikingProvider,
  vault: Pick<UserKey, "apiKey" | "accountId"> | null,
): VikingProvider {
  const entry = embedCatalogById(value.embedProvider)
  const embedAccountId =
    value.embedProvider === "cloudflare-workers-ai"
      ? value.embedAccountId || vault?.accountId || ""
      : value.embedAccountId
  const apiKey =
    entry?.keyMode === "hidden" ? "" : value.apiKey || vault?.apiKey || ""
  return {
    ...value,
    apiKey,
    embedAccountId,
  }
}

export function resolveVikingProvider(
  db: Db,
  userId: string,
): Resolved<VikingProvider> | null {
  const config = getTeamConfig(db)
  if (config.mode === "team") {
    const overlay = config.providers.viking
    if (
      !overlay ||
      !(overlay.embedProvider || overlay.embedModel || overlay.baseURL)
    ) {
      return managedMemory(db, userId)
    }
    const baseURL = overlay.baseURL ?? ""
    const embedModel = overlay.embedModel ?? ""
    const embedProvider =
      overlay.embedProvider && isVikingEmbedProviderId(overlay.embedProvider)
        ? overlay.embedProvider
        : inferVikingEmbedProvider(baseURL, embedModel)
    const entry = embedCatalogById(embedProvider)
    const parsedDim = Number(overlay.embedDimension ?? "")
    const embedDimension =
      Number.isInteger(parsedDim) && parsedDim > 0
        ? parsedDim
        : (entry?.defaultDimension ?? 1536)
    const vlmSource = overlay.vlmSource === "opencode" ? "opencode" : "custom"
    const base: VikingProvider = {
      baseURL,
      apiKey: overlay.apiKey ?? "",
      embedProvider,
      embedAccountId:
        overlay.embedAccountId ??
        (embedProvider === "cloudflare-workers-ai"
          ? cloudflareAccountIdFromBaseURL(baseURL)
          : ""),
      embedModel,
      embedDimension,
      vlmModel: overlay.vlmModel ?? "",
      vlmSource,
      vlmProvider: vlmSource === "opencode" ? (overlay.vlmProvider ?? "") : "",
    }
    const slug = vikingEmbedVaultSlug(base.embedProvider)
    const vault = slug ? effectiveUserKey(db, userId, slug) : null
    const filled = fillVikingFromVault(base, vault)
    return {
      value: filled,
      keySource:
        entry?.keyMode === "hidden" ? null : keySourceOf(base.apiKey, vault),
    }
  }
  const raw = db.getVikingProvider(userId)
  if (!raw) return managedMemory(db, userId)
  const entry = embedCatalogById(raw.embedProvider)
  const slug = vikingEmbedVaultSlug(raw.embedProvider)
  const vault = slug ? effectiveUserKey(db, userId, slug) : null
  const filled = fillVikingFromVault(raw, vault)
  return {
    value: personalVikingEmbedding(db, userId, filled),
    keySource:
      entry?.keyMode === "hidden" ? null : keySourceOf(raw.apiKey, vault),
  }
}

export function ensureTeamVikingOverlay(db: Db): boolean {
  const config = getTeamConfig(db)
  if (config.mode !== "team") return false
  if (config.providers.viking !== undefined) return false
  if (db.getSetting(TEAM_VIKING_SEEDED_KEY) === "1") return false
  const admins = db
    .listUsers()
    .filter((u) => u.role === "admin" && !u.disabled)
    .sort((a, b) => a.createdAt - b.createdAt)
  let source: VikingProvider | null = null
  let fromLegacy = false
  for (const admin of admins) {
    const own = db.getRawVikingProvider(admin.id)
    if (!own) continue
    const slug = vikingEmbedVaultSlug(own.embedProvider)
    const teamVault = slug ? db.getTeamKey(slug) : null
    if (vikingProviderReady(fillVikingFromVault(own, teamVault))) {
      source = own
      break
    }
  }
  if (!source) {
    const legacy = db.getVikingProvider()
    if (legacy) {
      const slug = vikingEmbedVaultSlug(legacy.embedProvider)
      const teamVault = slug ? db.getTeamKey(slug) : null
      if (vikingProviderReady(fillVikingFromVault(legacy, teamVault))) {
        source = legacy
        fromLegacy = true
      }
    }
  }
  db.setSetting(TEAM_VIKING_SEEDED_KEY, "1")
  if (!source) return false
  const slug = vikingEmbedVaultSlug(source.embedProvider)
  const teamVault = slug ? db.getTeamKey(slug) : null
  const viking = vikingOverlayFromProvider(source, teamVault, fromLegacy)
  saveTeamConfig(db, { providers: { viking } })
  return true
}

export function resolveDesktopProviders(db: Db, userId: string) {
  const video = resolveVideoProvider(db, userId)?.value
  const inventory = video && videoInventory(db, userId, video)
  const mode = teamMode(db)
  const teamAuth =
    mode === "team"
      ? ((getTeamOpencodeAuth(db)?.entries as
          | Record<string, OpencodeAuthEntry>
          | undefined) ?? null)
      : null
  return {
    mode,
    viking: resolveVikingProvider(db, userId)?.value ?? null,
    image: resolveImageProvider(db, userId)?.value ?? null,
    system1: resolveSystem1(db, userId)?.value ?? null,
    video: video && inventory ? { ...video, inventory } : video ?? null,
    model3d: resolveModel3dProvider(db, userId)?.value ?? null,
    chatKeys: resolveChatKeys(db, userId),
    teamOpencodeAuth: teamAuth,
  }
}

export function keyVaultFieldError(
  slug: string,
  field: string,
  value: string,
): string | null {
  if (
    (field === "gatewayId" || field === "gatewaySlug") &&
    slug === "cloudflare"
  ) {
    return system1FieldError(
      field === "gatewaySlug" ? "slug" : "gateway",
      value,
    )
  }
  return null
}
