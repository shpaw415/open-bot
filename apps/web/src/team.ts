import { sourceText } from "./translate"
import { useEffect, useState } from "react"
import {
  api,
  type QuotaState,
  type TeamInfo,
  type TeamProviderOverlay,
} from "./api"
import { canonicalVoiceProviderId } from "./voice-catalog"

export const PERSONAL_TEAM: TeamInfo = {
  mode: "personal",
  lockModelPicker: false,
  lockWatchdog: false,
}

// Existing consumers gate shared writes on mode === "team". Until a
// verified response arrives, apply both locks without granting personal access.
type TeamPolicy = TeamInfo & { unavailable?: boolean }
const restricted: TeamPolicy = {
  mode: "team",
  lockModelPicker: true,
  lockWatchdog: true,
  unavailable: true,
}
let teamCache: Promise<TeamPolicy> | null = null
let retry: ReturnType<typeof setTimeout> | undefined
let delay = 1000

function cancelRetry() {
  clearTimeout(retry)
  retry = undefined
  delay = 1000
}
// Mounted `useTeamMode` consumers, re-resolved whenever the cache resets so a
// team change made in another view (or announced by the control plane)
// reaches views already rendered with the previous mode/lock.
const teamListeners = new Set<() => void>()
let notifyQueued = false

function notifyTeamListeners() {
  // One read per burst, however many views reset the cache in the same tick.
  if (notifyQueued) return
  notifyQueued = true
  queueMicrotask(() => {
    notifyQueued = false
    for (const listener of teamListeners) listener()
  })
}

/** Drop the cached mode/locks; every mounted `useTeamMode` re-reads them. */
export function resetTeamModeCache() {
  cancelRetry()
  teamCache = null
  notifyTeamListeners()
}

export function loadTeamMode(): Promise<TeamPolicy> {
  if (teamCache) return teamCache
  const request = api<{ team?: TeamInfo }>("/api/keys")
    .then(({ team }) => {
      if (
        !team || (team.mode !== "personal" && team.mode !== "team") ||
        typeof team.lockModelPicker !== "boolean" ||
        typeof team.lockWatchdog !== "boolean"
      ) throw new Error("Missing team policy")
      if (teamCache === request) {
        if (retry !== undefined) notifyTeamListeners()
        cancelRetry()
      }
      return team
    })
    .catch(() => {
      if (teamCache === request) {
        teamCache = null
        if (teamListeners.size && retry === undefined) {
          retry = setTimeout(() => {
            retry = undefined
            notifyTeamListeners()
          }, delay)
          delay = Math.min(delay * 2, 30000)
        }
      }
      return restricted
    })
  teamCache = request
  return request
}

export function useTeamMode(): TeamPolicy {
  const [team, setTeam] = useState<TeamPolicy>(restricted)
  useEffect(() => {
    let revision = 0
    const load = () => {
      const current = ++revision
      setTeam(restricted)
      void loadTeamMode().then((next) => {
        if (current === revision) setTeam(next)
      })
    }
    load()
    teamListeners.add(load)
    return () => {
      revision++
      teamListeners.delete(load)
      if (!teamListeners.size) cancelRetry()
    }
  }, [])
  return team
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

export type QuotaMeterView = {
  visible: boolean
  severity: "info" | "warning" | "error"
  text: string
}

export function quotaMeterView(quota: QuotaState | null): QuotaMeterView {
  if (!quota || quota.limitTokens === null)
    return { visible: false, severity: "info", text: "" }
  const used = `${formatTokenCount(quota.used)} / ${formatTokenCount(quota.limitTokens)} tokens this week`
  if (quota.over && quota.behavior === "block")
    return {
      visible: true,
      severity: "error",
      text: `${used}. Sending is paused until the week resets.`,
    }
  if (quota.over)
    return {
      visible: true,
      severity: "warning",
      text: `${used}. You are over the weekly cap.`,
    }
  return { visible: true, severity: "info", text: used }
}

export type ParsedQuotaCap = { ok: true; value: number | null } | { ok: false }

// Empty inherits the host default (null), 0 means unlimited, otherwise a
// weekly token cap.
export function parseQuotaCapInput(raw: string): ParsedQuotaCap {
  const text = raw.trim()
  if (text === "") return { ok: true, value: null }
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0) return { ok: false }
  return { ok: true, value: Math.floor(value) }
}

// Mirrors MEMORY_MIN_MB / MEMORY_MAX_MB in @open-bot/db (the web app does not
// depend on that package): the admin RAM field is GB, 0.5–64.
const MEMORY_MIN_MB = 512
const MEMORY_MAX_MB = 65_536

// Empty inherits the 4 GB container default (null), otherwise a desktop RAM
// cap in GB (one decimal allowed) parsed into MB.
export function parseMemoryInput(raw: string): ParsedQuotaCap {
  const text = raw.trim()
  if (text === "") return { ok: true, value: null }
  const gb = Number(text)
  if (!Number.isFinite(gb) || gb <= 0) return { ok: false }
  const mb = Math.round(gb * 1024)
  if (mb < MEMORY_MIN_MB || mb > MEMORY_MAX_MB) return { ok: false }
  return { ok: true, value: mb }
}

// Mirrors CPU_MIN_CORES in @open-bot/db: the admin CPU field is cores,
// 0.5 minimum, one decimal allowed. The host core count is the real upper
// bound and is validated by the control plane where the host is known.
export function parseCpuCoresInput(raw: string): ParsedQuotaCap {
  const text = raw.trim()
  if (text === "") return { ok: true, value: null }
  const cores = Number(text)
  if (!Number.isFinite(cores) || cores < 0.5) return { ok: false }
  return { ok: true, value: Math.round(cores * 10) / 10 }
}

// Mirrors SECRET_KEY_FIELDS + gatewayToken in apps/control/src/team.ts.
// The voice keys belong here: without them a blank field clears the stored
// shared key on every overlay save instead of keeping it.
const TEAM_SECRET_FIELDS = new Set([
  "apiKey",
  "gatewayToken",
  "sttApiKey",
  "ttsApiKey",
])

export function isTeamSecretField(field: string): boolean {
  return TEAM_SECRET_FIELDS.has(field)
}

// Present-set write where blank secret fields are omitted so a saved shared
// key survives an edit of the other fields.
export function teamKeysPayload(
  slug: string,
  fields: readonly { id: string }[],
  values: Record<string, string>,
): Record<string, string> {
  const body: Record<string, string> = { slug }
  for (const field of fields) {
    const value = values[field.id] ?? ""
    if (isTeamSecretField(field.id)) {
      if (value !== "") body[field.id] = value
    } else {
      body[field.id] = value
    }
  }
  return body
}

export type TeamOverlayField = {
  field: string
  label: string
  placeholder?: string
}

export type TeamOverlaySection = {
  section: keyof TeamProviderOverlay & string
  title: string
  description: string
  fields: TeamOverlayField[]
}

export function teamOverlaySections(tr = sourceText): TeamOverlaySection[] {
  return [
    {
      section: "chat",
      title: tr("Chat"),
      description:
        tr("Provider and model used as everyone's chat default, picked from your desktop's OpenCode setup."),
      fields: [
        { field: "provider", label: "Provider", placeholder: "openai" },
        { field: "model", label: "Model", placeholder: "model id" },
      ],
    },
    {
      section: "viking",
      title: tr("OpenViking (memory)"),
      description:
        tr("Shared embedding and VLM models for every user's OpenViking memory instance. Cloudflare, OpenAI, and Gemini reuse their Shared Keys entry when no key is entered here."),
      fields: [
        { field: "embedProvider", label: "Embedding provider" },
        { field: "embedAccountId", label: "Cloudflare account ID" },
        { field: "baseURL", label: "Base URL" },
        { field: "apiKey", label: "API key" },
        { field: "embedModel", label: "Embed model" },
        { field: "embedDimension", label: "Embed dimension" },
        { field: "vlmSource", label: "VLM source" },
        { field: "vlmProvider", label: "VLM provider" },
        { field: "vlmModel", label: "VLM model" },
      ],
    },
    {
      section: "image",
      title: tr("Image generation"),
      description: tr("Shared image provider setup."),
      fields: [
        { field: "provider", label: "Provider", placeholder: "cloudflare" },
        { field: "accountId", label: "Account ID" },
        { field: "apiKey", label: "API key" },
        { field: "model", label: "Model" },
      ],
    },
    {
      section: "video",
      title: tr("Video generation"),
      description: tr("Shared video provider setup."),
      fields: [
        { field: "provider", label: "Provider", placeholder: "cloudflare" },
        { field: "accountId", label: "Account ID" },
        { field: "apiKey", label: "API key" },
        { field: "model", label: "Model" },
      ],
    },
    {
      section: "model3d",
      title: tr("3D model generation"),
      description: tr("Shared 3D model provider setup."),
      fields: [
        { field: "provider", label: "Provider", placeholder: "cloudflare" },
        { field: "accountId", label: "Account ID" },
        { field: "apiKey", label: "API key" },
        { field: "model", label: "Model" },
      ],
    },
    {
      section: "system1",
      title: tr("System 1"),
      description: tr("Shared System 1 decision-model provider."),
      fields: [
        { field: "provider", label: "Provider", placeholder: "cloudflare" },
        { field: "endpoint", label: "Endpoint URL" },
        { field: "apiKey", label: "API key" },
        { field: "gatewayToken", label: "Gateway token" },
        { field: "model", label: "Model" },
        { field: "accountId", label: "Account ID" },
        { field: "gatewayId", label: "Gateway ID" },
        { field: "slug", label: "Gateway slug" },
      ],
    },
    {
      section: "voice",
      title: tr("Voice"),
      description:
        tr("Shared speech providers. Each user keeps their own voice and language."),
      fields: [
        {
          field: "sttProvider",
          label: "STT provider",
          placeholder: "openai-stt · groq-stt · xai-stt · cloudflare-stt",
        },
        {
          field: "sttAccountId",
          label: "STT account ID (Cloudflare only)",
        },
        { field: "sttApiKey", label: "STT API key" },
        {
          field: "sttModel",
          label: "STT model",
          placeholder: "@cf/openai/whisper-large-v3-turbo",
        },
        {
          field: "ttsProvider",
          label: "TTS provider",
          placeholder: "openai-tts · xai-tts · cloudflare-tts",
        },
        {
          field: "ttsAccountId",
          label: "TTS account ID (Cloudflare only)",
        },
        { field: "ttsApiKey", label: "TTS API key" },
        {
          field: "ttsModel",
          label: "TTS model (none for xAI)",
          placeholder: "@cf/deepgram/aura-2-en",
        },
      ],
    },
    {
      section: "watchdog",
      title: tr("Watchdog verdict provider"),
      description: tr("Shared watchdog LLM verdict provider."),
      fields: [
        { field: "provider", label: "Provider" },
        { field: "accountId", label: "Account ID" },
        { field: "apiKey", label: "API key" },
        { field: "model", label: "Model" },
        { field: "baseUrl", label: "Base URL" },
      ],
    },
  ]
}
export const TEAM_OVERLAY_SECTIONS = teamOverlaySections()

export function overlayDraft(
  providers: TeamProviderOverlay,
): Record<string, Record<string, string>> {
  const draft: Record<string, Record<string, string>> = {}
  for (const { section, fields } of TEAM_OVERLAY_SECTIONS) {
    const values = providers[section] as
      | Record<string, string | null | undefined>
      | undefined
    draft[section] = Object.fromEntries(
      fields.map((field) => [field.field, values?.[field.field] ?? ""]),
    )
  }
  // Stored overlays can still carry the pre-consolidation Workers AI ids;
  // the voice selects only speak the canonical ones.
  const voice = draft.voice
  if (voice) {
    voice.sttProvider = canonicalVoiceProviderId(voice.sttProvider ?? "")
    voice.ttsProvider = canonicalVoiceProviderId(voice.ttsProvider ?? "")
  }
  return draft
}

// Blank secret fields are omitted (keep the stored value); other blank fields
// clear (null).
export function overlayPatch(
  draft: Record<string, Record<string, string>>,
): TeamProviderOverlay {
  const providers: Record<string, Record<string, string | null>> = {}
  for (const [section, fields] of Object.entries(draft)) {
    const cleaned: Record<string, string | null> = {}
    for (const [field, raw] of Object.entries(fields)) {
      const value = raw.trim()
      if (isTeamSecretField(field)) {
        if (value !== "") cleaned[field] = value
      } else {
        cleaned[field] = value === "" ? null : value
      }
    }
    providers[section] = cleaned
  }
  return providers as TeamProviderOverlay
}
