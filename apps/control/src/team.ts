import type {
  Db,
  Role,
  TeamKey,
  VikingEmbedProvider,
  VikingProvider,
  VikingVlmSource,
} from "@open-bot/db"
import { isCliProviderId } from "./cli-bridge/providers"
import type { EventHub } from "./events"
import { type ImageProviderId, imageProviders } from "./image-providers"
import { retiredChatModel, retiredModel } from "./model-lifecycle"
import { type Model3dProviderId, model3dProviders } from "./model3d-providers"
import {
  type CatalogSpec,
  catalogById,
  modelAllowed,
  normalizeCatalogModel,
} from "./provider-catalog"
import { type System1ProviderId, system1Providers } from "./system1"
import { type VideoProviderId, videoProviders } from "./video-providers"
import {
  embedCatalogById,
  embedSupportsCustomVlm,
  isVikingEmbedProviderId,
} from "./viking-embedding-catalog"
import { supportedVlmProviderIds } from "./viking-models"
import {
  canonicalVoiceProviderId,
  normalizeVoiceModel,
  type SttProviderId,
  type TtsProviderId,
  voiceModelSpec,
  voiceProviderForKind,
} from "./voice-catalog"
import { incompatibleModel } from "./model-inventory-service"
import { speechSelection } from "./voice-selection"
import { type WatchdogProviderId, watchdogProviders } from "./watchdog-catalog"

export type TeamMode = "personal" | "team"

export type SharedVikingDeployment = "managed" | "external"
export type SharedVikingAuthMode = "trusted" | "api_key"
export type CompanyWritePolicy = "admin" | "all"

export type SharedVikingConfig = {
  enabled: boolean
  deployment: SharedVikingDeployment
  externalUrl: string | null
  externalAuthMode: SharedVikingAuthMode
  externalRootKey: string | null
  companyWritePolicy: CompanyWritePolicy
  autoRecallProjects: boolean
  memoryMb: number | null
  cpuCores: number | null
}

export const DEFAULT_SHARED_VIKING: SharedVikingConfig = {
  enabled: false,
  deployment: "managed",
  externalUrl: null,
  externalAuthMode: "trusted",
  externalRootKey: null,
  companyWritePolicy: "admin",
  autoRecallProjects: true,
  memoryMb: null,
  cpuCores: null,
}

export const SHARED_VIKING_DEFAULT_MEMORY_MB = 3072
export const SHARED_VIKING_DEFAULT_CPU_CORES = 2

// Provider ids are the catalog unions — `saveTeamConfig` rejects anything
// else before it can be stored, so the typed overlay cannot carry a
// hand-typed provider name. Chat stays a string: its providers are the
// desktop's live opencode ids, not a static catalog.
export type TeamProviderOverlay = {
  chat?: {
    provider?: string | null
    model?: string | null
  }
  viking?: {
    embedProvider?: VikingEmbedProvider | null
    embedAccountId?: string | null
    baseURL?: string | null
    apiKey?: string | null
    embedModel?: string | null
    embedDimension?: string | null
    vlmSource?: VikingVlmSource | null
    vlmProvider?: string | null
    vlmModel?: string | null
  }
  image?: {
    provider?: ImageProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
  }
  video?: {
    provider?: VideoProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
  }
  model3d?: {
    provider?: Model3dProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
  }
  system1?: {
    provider?: System1ProviderId | null
    endpoint?: string | null
    apiKey?: string | null
    gatewayToken?: string | null
    model?: string | null
    accountId?: string | null
    gatewayId?: string | null
    slug?: string | null
  }
  voice?: {
    sttProvider?: SttProviderId | null
    sttAccountId?: string | null
    sttApiKey?: string | null
    sttModel?: string | null
    ttsProvider?: TtsProviderId | null
    ttsAccountId?: string | null
    ttsApiKey?: string | null
    ttsModel?: string | null
  }
  watchdog?: {
    provider?: WatchdogProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
    baseUrl?: string | null
  }
}

export type TeamConfig = {
  mode: TeamMode
  lockModelPicker: boolean
  lockWatchdog: boolean
  quotaDefaultTokens: number | null
  quotaBehavior: "block" | "warn"
  sharedViking: SharedVikingConfig
  providers: TeamProviderOverlay
}

const DEFAULT_CONFIG: TeamConfig = {
  mode: "personal",
  lockModelPicker: false,
  lockWatchdog: false,
  quotaDefaultTokens: null,
  quotaBehavior: "block",
  sharedViking: { ...DEFAULT_SHARED_VIKING },
  providers: {},
}

const PROVIDER_SECTIONS: Record<string, readonly string[]> = {
  chat: ["provider", "model"],
  viking: [
    "embedProvider",
    "embedAccountId",
    "baseURL",
    "apiKey",
    "embedModel",
    "embedDimension",
    "vlmSource",
    "vlmProvider",
    "vlmModel",
  ],
  image: ["provider", "accountId", "apiKey", "model"],
  video: ["provider", "accountId", "apiKey", "model"],
  model3d: ["provider", "accountId", "apiKey", "model"],
  system1: [
    "provider",
    "endpoint",
    "apiKey",
    "gatewayToken",
    "model",
    "accountId",
    "gatewayId",
    "slug",
  ],
  voice: [
    "sttProvider",
    "sttAccountId",
    "sttApiKey",
    "sttModel",
    "ttsProvider",
    "ttsAccountId",
    "ttsApiKey",
    "ttsModel",
  ],
  watchdog: ["provider", "accountId", "apiKey", "model", "baseUrl"],
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseProviders(
  value: unknown,
  strict: boolean,
): TeamProviderOverlay | null {
  if (!isObject(value)) {
    if (strict) throw new Error("invalid providers")
    return null
  }
  if (strict) {
    for (const key of Object.keys(value)) {
      if (!(key in PROVIDER_SECTIONS)) {
        throw new Error(`invalid providers.${key}`)
      }
    }
  }
  const out: Record<string, Record<string, string | null>> = {}
  for (const [section, fields] of Object.entries(PROVIDER_SECTIONS)) {
    const raw = value[section]
    if (raw === undefined) continue
    if (!isObject(raw)) {
      if (strict) throw new Error(`invalid providers.${section}`)
      continue
    }
    const cleaned: Record<string, string | null> = {}
    for (const [field, fieldValue] of Object.entries(raw)) {
      if (!fields.includes(field)) {
        if (strict) throw new Error(`invalid providers.${section}.${field}`)
        continue
      }
      if (
        section === "viking" &&
        field === "embedDimension" &&
        typeof fieldValue === "number" &&
        Number.isFinite(fieldValue)
      ) {
        cleaned[field] = String(fieldValue)
        continue
      }
      if (fieldValue !== null && typeof fieldValue !== "string") {
        if (strict) throw new Error(`invalid providers.${section}.${field}`)
        continue
      }
      cleaned[field] = fieldValue
    }
    if (section === "chat" && cleaned.provider?.trim().startsWith("obp-")) {
      if (strict) throw new Error("Plugin providers cannot be shared in team chat")
      continue
    }
    if (section === "chat" && isCliProviderId(cleaned.provider?.trim() ?? "")) {
      if (strict) throw new Error("CLI providers cannot be shared in team chat")
      continue // Ignore legacy per-desktop selections on read, too.
    }
    out[section] = cleaned
  }
  return out as TeamProviderOverlay
}

export function normalizeExternalVikingUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (!trimmed) return ""
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error("invalid sharedViking.externalUrl")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("sharedViking.externalUrl must use http or https")
  }
  if (parsed.username || parsed.password) {
    throw new Error("sharedViking.externalUrl must not include credentials")
  }
  return trimmed
}

function parseSharedViking(
  value: unknown,
  base: SharedVikingConfig,
  strict: boolean,
): SharedVikingConfig {
  if (!isObject(value)) {
    if (strict) throw new Error("invalid sharedViking")
    return { ...base }
  }
  const allowed = new Set([
    "enabled",
    "deployment",
    "externalUrl",
    "externalAuthMode",
    "externalRootKey",
    "companyWritePolicy",
    "autoRecallProjects",
    "memoryMb",
    "cpuCores",
  ])
  if (strict) {
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw new Error(`invalid sharedViking.${key}`)
    }
  }
  const next: SharedVikingConfig = { ...base }
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") {
      if (strict) throw new Error("invalid sharedViking.enabled")
    } else {
      next.enabled = value.enabled
    }
  }
  if (value.deployment !== undefined) {
    if (value.deployment !== "managed" && value.deployment !== "external") {
      if (strict) throw new Error("invalid sharedViking.deployment")
    } else {
      next.deployment = value.deployment
    }
  }
  if (value.externalUrl !== undefined) {
    if (value.externalUrl === null || value.externalUrl === "") {
      next.externalUrl = null
    } else if (typeof value.externalUrl === "string") {
      try {
        next.externalUrl = normalizeExternalVikingUrl(value.externalUrl) || null
      } catch (error) {
        if (strict) throw error
      }
    } else if (strict) {
      throw new Error("invalid sharedViking.externalUrl")
    }
  }
  if (value.externalAuthMode !== undefined) {
    if (
      value.externalAuthMode !== "trusted" &&
      value.externalAuthMode !== "api_key"
    ) {
      if (strict) throw new Error("invalid sharedViking.externalAuthMode")
    } else {
      next.externalAuthMode = value.externalAuthMode
    }
  }
  if (next.externalUrl !== base.externalUrl) next.externalRootKey = null
  if (value.externalRootKey !== undefined) {
    if (value.externalRootKey === null || value.externalRootKey === "") {
      next.externalRootKey = null
    } else if (typeof value.externalRootKey === "string") {
      const trimmed = value.externalRootKey.trim()
      next.externalRootKey = trimmed || null
    } else if (strict) {
      throw new Error("invalid sharedViking.externalRootKey")
    }
  }
  if (value.companyWritePolicy !== undefined) {
    if (
      value.companyWritePolicy !== "admin" &&
      value.companyWritePolicy !== "all"
    ) {
      if (strict) throw new Error("invalid sharedViking.companyWritePolicy")
    } else {
      next.companyWritePolicy = value.companyWritePolicy
    }
  }
  if (value.autoRecallProjects !== undefined) {
    if (typeof value.autoRecallProjects !== "boolean") {
      if (strict) throw new Error("invalid sharedViking.autoRecallProjects")
    } else {
      next.autoRecallProjects = value.autoRecallProjects
    }
  }
  if (value.memoryMb !== undefined) {
    if (value.memoryMb === null || value.memoryMb === "") {
      next.memoryMb = null
    } else if (
      typeof value.memoryMb === "number" &&
      Number.isInteger(value.memoryMb) &&
      value.memoryMb >= 512 &&
      value.memoryMb <= 65536
    ) {
      next.memoryMb = value.memoryMb
    } else if (strict) {
      throw new Error(
        "sharedViking.memoryMb must be an integer between 512 and 65536",
      )
    }
  }
  if (value.cpuCores !== undefined) {
    if (value.cpuCores === null || value.cpuCores === "") {
      next.cpuCores = null
    } else if (
      typeof value.cpuCores === "number" &&
      Number.isFinite(value.cpuCores) &&
      value.cpuCores >= 0.5 &&
      value.cpuCores <= 64
    ) {
      next.cpuCores = value.cpuCores
    } else if (strict) {
      throw new Error("sharedViking.cpuCores must be between 0.5 and 64")
    }
  }
  if (strict && next.enabled && next.deployment === "external") {
    if (!next.externalUrl) {
      throw new Error(
        "sharedViking.externalUrl is required for external deployment",
      )
    }
    if (!next.externalRootKey) {
      throw new Error(
        "sharedViking.externalRootKey is required for external deployment",
      )
    }
  }
  return next
}

export function getTeamConfig(db: Db): TeamConfig {
  const raw = db.getSetting("team_config")
  if (raw === null)
    return {
      ...DEFAULT_CONFIG,
      sharedViking: { ...DEFAULT_SHARED_VIKING },
      providers: {},
    }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      ...DEFAULT_CONFIG,
      sharedViking: { ...DEFAULT_SHARED_VIKING },
      providers: {},
    }
  }
  if (!isObject(parsed))
    return {
      ...DEFAULT_CONFIG,
      sharedViking: { ...DEFAULT_SHARED_VIKING },
      providers: {},
    }
  const config: TeamConfig = {
    ...DEFAULT_CONFIG,
    sharedViking: { ...DEFAULT_SHARED_VIKING },
    providers: {},
  }
  if (parsed.mode === "personal" || parsed.mode === "team") {
    config.mode = parsed.mode
  }
  if (typeof parsed.lockModelPicker === "boolean") {
    config.lockModelPicker = parsed.lockModelPicker
  }
  if (typeof parsed.lockWatchdog === "boolean") {
    config.lockWatchdog = parsed.lockWatchdog
  }
  if (
    typeof parsed.quotaDefaultTokens === "number" &&
    Number.isFinite(parsed.quotaDefaultTokens) &&
    parsed.quotaDefaultTokens >= 0
  ) {
    config.quotaDefaultTokens = Math.floor(parsed.quotaDefaultTokens)
  }
  if (parsed.quotaBehavior === "block" || parsed.quotaBehavior === "warn") {
    config.quotaBehavior = parsed.quotaBehavior
  }
  if (parsed.sharedViking !== undefined) {
    config.sharedViking = parseSharedViking(
      parsed.sharedViking,
      DEFAULT_SHARED_VIKING,
      false,
    )
  }
  const providers = parseProviders(parsed.providers, false)
  if (providers) config.providers = providers
  return config
}

export type TeamSecretMarkers = Record<
  string,
  {
    hasKey: boolean
    hasGatewayToken?: boolean
    // Per secret field, for sections with more than one (voice has a key
    // per side) — `hasKey` alone cannot say which side is stored.
    fields?: Record<string, boolean>
  }
>

const SECRET_KEY_FIELDS = new Set(["apiKey", "sttApiKey", "ttsApiKey"])

// GET responses never carry overlay secrets: secret fields become null and a
// per-section marker map tells the admin UI whether a value is stored.
export function redactTeamConfig(config: TeamConfig): {
  config: TeamConfig
  secrets: TeamSecretMarkers
} {
  const providers: Record<string, Record<string, string | null>> = {}
  const secrets: TeamSecretMarkers = {}
  for (const [section, fields] of Object.entries(config.providers)) {
    const out: Record<string, string | null> = {}
    let hasKey = false
    let hasGatewayToken = false
    for (const [field, value] of Object.entries(fields)) {
      if (field === "gatewayToken") {
        hasGatewayToken = hasGatewayToken || Boolean(value)
        out[field] = null
      } else if (SECRET_KEY_FIELDS.has(field)) {
        hasKey = hasKey || Boolean(value)
        out[field] = null
      } else {
        out[field] = value
      }
    }
    providers[section] = out
    const declared = PROVIDER_SECTIONS[section] ?? []
    const marker: TeamSecretMarkers[string] = declared.includes("gatewayToken")
      ? { hasKey, hasGatewayToken }
      : { hasKey }
    const secretFields = declared.filter(
      (field) => field === "gatewayToken" || SECRET_KEY_FIELDS.has(field),
    )
    if (secretFields.length > 0) {
      const stored = fields as Record<string, string | null | undefined>
      marker.fields = Object.fromEntries(
        secretFields.map((field) => [field, Boolean(stored[field])]),
      )
    }
    secrets[section] = marker
  }
  secrets.sharedViking = {
    hasKey: Boolean(config.sharedViking.externalRootKey),
    fields: {
      externalRootKey: Boolean(config.sharedViking.externalRootKey),
    },
  }
  return {
    config: {
      ...config,
      sharedViking: {
        ...config.sharedViking,
        externalRootKey: null,
      },
      providers: providers as TeamProviderOverlay,
    },
    secrets,
  }
}

// Single-provider overlay sections obey their catalogs the same way: the
// provider must be a known id, a set model must be allowed for it (blank
// takes its default; custom models pass where the catalog allows them).
// Keys stay optional — the shared key set can supply them instead.
const OVERLAY_CATALOGS: Record<string, readonly CatalogSpec[]> = {
  image: imageProviders,
  video: videoProviders,
  model3d: model3dProviders,
  system1: system1Providers,
  watchdog: watchdogProviders,
}

function normalizeCatalogOverlay(
  previous: Record<string, Record<string, string | null>>,
  providers: Record<string, Record<string, string | null>>,
): void {
  for (const [section, catalog] of Object.entries(OVERLAY_CATALOGS)) {
    const values = providers[section]
    if (!values) continue
    const raw = values.provider
    if (raw === null || raw === undefined || raw === "") continue
    const spec = catalogById(catalog, raw)
    if (!spec) throw new Error(`unsupported ${section} provider: ${raw}`)
    values.provider = spec.id
    const model = values.model
    if (model === null || model === undefined || model === "") {
      values.model = spec.defaultModel || null
      continue
    }
    if (retiredModel(model) && previous[section]?.provider === spec.id &&
        previous[section]?.model === model) continue
    if (!modelAllowed(spec, model)) {
      throw new Error(`unsupported model for ${spec.label}: ${model}`)
    }
    values.model = normalizeCatalogModel(spec, model)
  }
}

// The shared voice overlay obeys the same provider catalog as the per-user
// Voice tab: provider ids canonicalize (legacy Workers AI ids included), a
// provider must belong to its side, and a set model must be one that
// provider offers (blank takes its default). Keys/accounts stay optional —
// the shared key set can supply them through the vault fallback instead.
function normalizeVoiceOverlay(
  db: Db, save: Array<() => void>,
  providers: Record<string, Record<string, string | null>>,
): void {
  const voice = providers.voice
  if (!voice) return
  for (const side of ["stt", "tts"] as const) {
    const raw = voice[`${side}Provider`]
    if (raw === null || raw === undefined || raw === "") continue
    const spec = voiceProviderForKind(raw, side)
    if (!spec) throw new Error("unsupported speech provider")
    voice[`${side}Provider`] = spec.id
    const model = voice[`${side}Model`]
    if (!model && !spec.defaultModel) {
      voice[`${side}Model`] = null
      continue
    }
    if (spec.models.length === 0) {
      throw new Error(`${spec.label} does not take a model`)
    }
    const normalized = normalizeVoiceModel(spec, model ?? "")
    if (spec.id === `cloudflare-${side}`) {
      const selection = speechSelection(db, "", "team", side, {
        model: normalized, apiKey: voice[`${side}ApiKey`], accountId: voice[`${side}AccountId`],
      })
      if (!selection) throw new Error("unsupported model for Cloudflare Workers AI")
      if (selection.save) save.push(selection.save)
    } else if (!voiceModelSpec(spec, normalized)) {
      throw new Error(`unsupported model for ${spec.label}: ${model}`)
    }
    voice[`${side}Model`] = normalized
  }
}

export const TEAM_VIKING_SEEDED_KEY = "team_viking_seeded"

export function vikingOverlayFromProvider(
  viking: VikingProvider,
  vault: Pick<TeamKey, "apiKey" | "accountId"> | null,
  preferVaultKey = false,
): NonNullable<TeamProviderOverlay["viking"]> {
  const entry = embedCatalogById(viking.embedProvider)
  const keyMatchesVault =
    Boolean(vault?.apiKey) &&
    (preferVaultKey || viking.apiKey === vault?.apiKey)
  const accountMatchesVault =
    viking.embedProvider === "cloudflare-workers-ai" &&
    Boolean(vault?.accountId) &&
    (preferVaultKey || viking.embedAccountId === vault?.accountId)
  return {
    embedProvider: viking.embedProvider,
    embedAccountId:
      entry?.accountMode === "hidden" || accountMatchesVault
        ? null
        : viking.embedAccountId || null,
    baseURL: entry?.baseMode === "hidden" ? null : viking.baseURL || null,
    apiKey:
      entry?.keyMode === "hidden" || keyMatchesVault
        ? null
        : viking.apiKey || null,
    embedModel: viking.embedModel || null,
    embedDimension:
      Number.isInteger(viking.embedDimension) && viking.embedDimension > 0
        ? String(viking.embedDimension)
        : null,
    vlmSource: viking.vlmSource,
    vlmProvider:
      viking.vlmSource === "opencode" ? viking.vlmProvider || null : null,
    vlmModel: viking.vlmModel || null,
  }
}

function normalizeVikingOverlay(
  providers: Record<string, Record<string, string | null>>,
): void {
  const viking = providers.viking
  if (!viking) return
  const rawProvider = viking.embedProvider?.trim() ?? ""
  const spec = rawProvider ? embedCatalogById(rawProvider) : undefined
  if (rawProvider && (!isVikingEmbedProviderId(rawProvider) || !spec)) {
    throw new Error(`unsupported viking embedding provider: ${rawProvider}`)
  }
  if (spec) {
    viking.embedProvider = spec.id
    if (spec.baseMode === "hidden") viking.baseURL = null
    if (spec.accountMode === "hidden") viking.embedAccountId = null
    if (spec.keyMode === "hidden") viking.apiKey = null
  }
  const rawDim = viking.embedDimension?.trim() ?? ""
  if (rawDim) {
    const dim = Number(rawDim)
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new Error("invalid viking embedDimension")
    }
    viking.embedDimension = String(dim)
  } else if (spec) {
    viking.embedDimension = String(spec.defaultDimension)
  }
  const rawSource = viking.vlmSource?.trim() ?? ""
  if (rawSource && rawSource !== "custom" && rawSource !== "opencode") {
    throw new Error(`invalid viking vlmSource: ${rawSource}`)
  }
  const vlmSource =
    rawSource ||
    (spec ? (embedSupportsCustomVlm(spec.id) ? "custom" : "opencode") : "")
  if (vlmSource) viking.vlmSource = vlmSource
  if (spec && vlmSource === "custom" && !embedSupportsCustomVlm(spec.id)) {
    throw new Error(
      `${spec.label} cannot serve a custom VLM — set vlmSource to opencode`,
    )
  }
  if (vlmSource === "opencode") {
    const rawVlmProvider = viking.vlmProvider?.trim() ?? ""
    if (rawVlmProvider && !supportedVlmProviderIds().includes(rawVlmProvider)) {
      throw new Error(`unsupported viking VLM provider: ${rawVlmProvider}`)
    }
    if (rawVlmProvider) viking.vlmProvider = rawVlmProvider
  } else if (vlmSource === "custom") {
    viking.vlmProvider = null
  }
  if (Object.values(viking).every((value) => value === null)) {
    delete providers.viking
  }
}

// Reset inherited fields before applying explicit replacements. Speech sides
// and an independently configured OpenCode VLM have separate providers.
function resetChangedProviders(
  section: string,
  base: Record<string, string | null>,
  patch: Record<string, string | null>,
) {
  if (section === "voice") {
    for (const side of ["stt", "tts"] as const) {
      const key = `${side}Provider`
      if (patch[key] === undefined) continue
      if (
        canonicalVoiceProviderId(patch[key] ?? "") !==
        canonicalVoiceProviderId(base[key] ?? "")
      ) {
        for (const field of Object.keys(base)) {
          if (field.startsWith(side)) base[field] = null
        }
      }
    }
    return
  }
  const key = section === "viking" ? "embedProvider" : "provider"
  if (patch[key] === undefined || patch[key]?.trim() === base[key]) return
  for (const field of Object.keys(base)) {
    if (base.vlmSource === "opencode" && field.startsWith("vlm")) continue
    base[field] = null
  }
}

export type TeamConfigPatch = Omit<Partial<TeamConfig>, "sharedViking"> & {
  sharedViking?: Partial<SharedVikingConfig>
}

export function saveTeamConfig(db: Db, patch: TeamConfigPatch): TeamConfig {
  const current = getTeamConfig(db)
  const next: TeamConfig = {
    ...current,
    sharedViking: { ...current.sharedViking },
    providers: { ...current.providers },
  }
  if (patch.mode !== undefined) {
    if (patch.mode !== "personal" && patch.mode !== "team") {
      throw new Error("invalid mode")
    }
    next.mode = patch.mode
  }
  if (patch.lockModelPicker !== undefined) {
    if (typeof patch.lockModelPicker !== "boolean") {
      throw new Error("invalid lockModelPicker")
    }
    next.lockModelPicker = patch.lockModelPicker
  }
  if (patch.lockWatchdog !== undefined) {
    if (typeof patch.lockWatchdog !== "boolean") {
      throw new Error("invalid lockWatchdog")
    }
    next.lockWatchdog = patch.lockWatchdog
  }
  if (patch.quotaDefaultTokens !== undefined) {
    if (
      patch.quotaDefaultTokens !== null &&
      (typeof patch.quotaDefaultTokens !== "number" ||
        !Number.isFinite(patch.quotaDefaultTokens) ||
        patch.quotaDefaultTokens < 0)
    ) {
      throw new Error("invalid quotaDefaultTokens")
    }
    next.quotaDefaultTokens =
      patch.quotaDefaultTokens === null
        ? null
        : Math.floor(patch.quotaDefaultTokens)
  }
  if (patch.quotaBehavior !== undefined) {
    if (patch.quotaBehavior !== "block" && patch.quotaBehavior !== "warn") {
      throw new Error("invalid quotaBehavior")
    }
    next.quotaBehavior = patch.quotaBehavior
  }
  if (patch.sharedViking !== undefined) {
    next.sharedViking = parseSharedViking(
      patch.sharedViking,
      current.sharedViking,
      true,
    )
  }
  const saveProfiles: Array<() => void> = []
  if (patch.providers !== undefined) {
    const patchProviders = (parseProviders(patch.providers, true) ??
      {}) as Record<string, Record<string, string | null>>
    const merged: Record<string, Record<string, string | null>> = {
      ...(current.providers as Record<string, Record<string, string | null>>),
    }
    for (const [section, fields] of Object.entries(patchProviders)) {
      const base = { ...(merged[section] ?? {}) }
      resetChangedProviders(section, base, fields)
      for (const [field, raw] of Object.entries(fields)) {
        base[field] = raw === "" ? null : raw
      }
      if (Object.values(base).every((value) => value === null)) {
        delete merged[section]
      } else {
        merged[section] = base
      }
    }
    const chat = merged.chat
    if (patchProviders.chat && retiredChatModel(chat?.provider?.trim(), chat?.model?.trim()) &&
        (chat?.provider !== current.providers?.chat?.provider || chat?.model !== current.providers?.chat?.model))
      throw new Error("This chat model has retired. Choose another model.")
    normalizeCatalogOverlay(current.providers as typeof merged, merged)
    if (patchProviders.voice) normalizeVoiceOverlay(db, saveProfiles, merged)
    normalizeVikingOverlay(merged)
    for (const kind of ["image","video","model3d","system1","watchdog","embedding","vlm"] as const) {
      const viking=kind==="embedding" || kind==="vlm"
      const section=viking?"viking":kind
      const row=merged[section]
      if (!row || !patchProviders[section] || (kind==="vlm" && row.vlmSource==="opencode")) continue
      const field=kind==="embedding"?"embedModel":kind==="vlm"?"vlmModel":"model"
      const providerField=viking?"embedProvider":"provider"
      const old=(current.providers as typeof merged)[section]
      if(old?.[providerField]===row[providerField] && old?.[field]===row[field]) continue
      if(incompatibleModel(db,"","team",kind,row[providerField]??"",row[field]??"",{
        apiKey:row.apiKey,accountId:viking?row.embedAccountId:row.accountId,
      })) throw new Error("Choose a compatible model for "+kind)
    }
    next.providers = merged as TeamProviderOverlay
  }
  for (const save of saveProfiles) save()
  db.setSetting("team_config", JSON.stringify(next))
  if (patch.providers && "viking" in patch.providers) {
    db.setSetting(TEAM_VIKING_SEEDED_KEY, "1")
  }
  return next
}

export function teamMode(db: Db): TeamMode {
  return getTeamConfig(db).mode
}

export function sharedVikingActive(db: Db): boolean {
  const config = getTeamConfig(db)
  return config.mode === "team" && config.sharedViking.enabled
}

export function teamWriteLocked(db: Db, role: Role): boolean {
  return teamMode(db) === "team" && role !== "admin"
}

/**
 * Tell every user's open dashboard that the team config moved. The web app
 * caches the mode and the picker/watchdog locks for its page session
 * (`useTeamMode`), so without this an unlocked model picker stays "locked"
 * in already-open tabs until a full reload. Pure notification: a user with
 * no attached dashboard has no pump and simply misses it.
 */
export function announceTeamChange(db: Db, hub: EventHub | undefined) {
  if (!hub) return
  for (const user of db.listUsers()) hub.emit(user.id, { type: "team.changed" })
}

// Team-mode shared OpenCode provider auth: a snapshot of the admin desktop's
// auth.json api-key entries merged into every desktop. Stored in
// app_settings like every other shared secret; never returned to a browser.
// OAuth entries are never shared: their refresh tokens rotate on every use,
// so a snapshot copy is stale the moment any desktop refreshes, and replaying
// it trips the provider's reuse detection and revokes the whole grant
// (OpenAI/ChatGPT "Token refresh failed: 401" on every reply). Each desktop
// keeps its own OAuth login, like the CLI subscription logins.
const OPENCODE_AUTH_KEY = "team_opencode_auth"

export type TeamOpencodeAuth = {
  entries: Record<string, unknown>
  capturedAt: number
}

// Only static api-key entries may ride the shared snapshot. Anything else —
// oauth entries, entries with no/other type that may carry a refresh token —
// fails closed and stays on its own desktop. The CLI subscription providers'
// dummy bridge-key entries are also per-desktop (they would mark other
// desktops connected without a CLI login there).
function shareableOpencodeEntries(
  entries: Record<string, unknown>,
): Record<string, unknown> {
  const shared: Record<string, unknown> = {}
  for (const [id, entry] of Object.entries(entries)) {
    if (isCliProviderId(id) || id.startsWith("obp-")) continue
    if (!isObject(entry) || entry.type !== "api") continue
    shared[id] = entry
  }
  return shared
}

export function getTeamOpencodeAuth(db: Db): TeamOpencodeAuth | null {
  const raw = db.getSetting(OPENCODE_AUTH_KEY)
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObject(parsed) || !isObject(parsed.entries)) return null
    return {
      // Filter on read too, so a legacy snapshot stored before oauth entries
      // were excluded stops fanning them out with no migration needed.
      entries: shareableOpencodeEntries(parsed.entries),
      capturedAt:
        typeof parsed.capturedAt === "number" && parsed.capturedAt > 0
          ? parsed.capturedAt
          : 0,
    }
  } catch {
    return null
  }
}

export function setTeamOpencodeAuth(
  db: Db,
  entries: Record<string, unknown>,
): TeamOpencodeAuth {
  const snapshot: TeamOpencodeAuth = {
    entries: shareableOpencodeEntries(entries),
    capturedAt: Date.now(),
  }
  db.setSetting(OPENCODE_AUTH_KEY, JSON.stringify(snapshot))
  return snapshot
}

export function teamOpencodeAuthPublic(auth: TeamOpencodeAuth | null): {
  hasAuth: boolean
  providers: string[]
  capturedAt: number | null
} {
  if (!auth) return { hasAuth: false, providers: [], capturedAt: null }
  const providers = Object.keys(auth.entries)
  return {
    hasAuth: providers.length > 0,
    providers,
    capturedAt: auth.capturedAt || null,
  }
}

export function objectHasAnyField(
  value: unknown,
  fields: readonly string[],
): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  return fields.some((field) => record[field] !== undefined)
}

export function effectiveUserKey(
  db: Db,
  userId: string,
  slug: string,
): TeamKey | null {
  if (teamMode(db) === "team") return db.getTeamKey(slug)
  const key = db.getUserKey(userId, slug)
  if (!key) return null
  const { userId: _userId, ...rest } = key
  return rest
}

export function weeklyWindowStart(now: number): number {
  const date = new Date(now)
  return (
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) -
    ((date.getUTCDay() + 6) % 7) * 86400000
  )
}

export function userWeeklyUsage(db: Db, userId: string, now: number): number {
  return db.usageSumSince(userId, weeklyWindowStart(now))
}

export type ResolvedQuota = {
  limitTokens: number | null
  used: number
  over: boolean
  behavior: "block" | "warn"
}

export function resolveQuota(
  db: Db,
  userId: string,
  now: number,
): ResolvedQuota {
  const config = getTeamConfig(db)
  const quota = db.getUserQuota(userId)
  // 0 means unlimited for both the per-user override and the host default.
  const fallback =
    config.quotaDefaultTokens !== null && config.quotaDefaultTokens > 0
      ? config.quotaDefaultTokens
      : null
  const limit =
    quota && quota.weeklyTokens !== null
      ? quota.weeklyTokens === 0
        ? null
        : quota.weeklyTokens
      : fallback
  const used = db.usageSumSince(userId, weeklyWindowStart(now))
  return {
    limitTokens: limit,
    used,
    over: limit !== null && used >= limit,
    behavior: config.quotaBehavior,
  }
}
