import type { Db, VoiceConfig } from "@open-bot/db"
import { inventorySource } from "./inventory-source"
import {
  cachedModels,
  isRetired,
  type Scope,
  verifiedSpeechLimit,
} from "./model-inventory-service"
import { sha256 } from "./passwords"
import {
  type VoiceKind,
  voiceModelSpec,
  voiceProfileFor,
  voiceProviderForKind,
  withSpeechLimits,
  withSpeechProfile,
} from "./voice-catalog"
import { type SpeechProfile, validSpeechProfile } from "./voice-profile"

type Binding = {
  model: string
  apiKey?: string | null
  accountId?: string | null
}
export type SpeechSelection = { profile?: SpeechProfile; save?: () => void }

// Keep one validated adapter per saved side. A new model, key, account or
// owner cannot inherit it. The cache remains disposable during outages.
export function speechSelection(
  db: Db,
  userId: string,
  scope: Scope,
  kind: VoiceKind,
  binding: Binding,
  purpose: "dispatch" | "compare" = "dispatch",
): SpeechSelection | undefined {
  const provider = `cloudflare-${kind}`
  const { model } = binding
  const spec = voiceProviderForKind(provider, kind)
  if (!spec) return
  const retired = isRetired(db, userId, scope, kind, provider, model)
  if (retired && purpose !== "compare") return
  const builtin = voiceModelSpec(spec, model)
  const vault =
    scope === "team"
      ? db.getTeamKey("cloudflare")
      : db.getUserKey(userId, "cloudflare")
  const apiKey = binding.apiKey?.trim() || vault?.apiKey?.trim()
  const accountId = binding.accountId?.trim() || vault?.accountId?.trim()
  if (!apiKey || !accountId) return builtin ? {} : undefined
  const slot = `speech_profile_v1:${scope}:${scope === "team" ? "" : userId}:${kind}`
  const fingerprint = sha256(JSON.stringify([slot, accountId, apiKey, model]))
  const source = inventorySource(db, userId, scope, kind, provider)
  if (!retired && source?.apiKey === apiKey && source.accountId === accountId) {
    const row = cachedModels(db, userId, scope, kind, provider).find(
      (item) => item.id === model,
    )
    if (row?.retired || (row?.unsupported && !row.pendingSchema)) return
    if (row && validSpeechProfile(kind, model, row.speech)) {
      const profile = row.speech
      return {
        profile,
        save: () =>
          db.setSetting(slot, JSON.stringify({ fingerprint, profile })),
      }
    }
  }
  if (builtin) return {}
  try {
    const saved = JSON.parse(db.getSetting(slot) ?? "null")
    if (
      saved?.fingerprint === fingerprint &&
      validSpeechProfile(kind, model, saved.profile)
    )
      return { profile: saved.profile }
  } catch {
    // A damaged or obsolete profile cannot authorize an unrecognized format.
  }
}

export function resolvedSpeechProfiles(
  db: Db,
  userId: string,
  scope: Scope,
  value: VoiceConfig,
) {
  for (const kind of ["stt", "tts"] as const) {
    const provider = value[`${kind}Provider`]
    const model = value[`${kind}Model`]
    if (
      provider !== `cloudflare-${kind}` ||
      !model ||
      voiceProfileFor(value, kind)
    )
      continue
    const selection = speechSelection(db, userId, scope, kind, {
      model,
      accountId: value[`${kind}AccountId`],
      apiKey: value[`${kind}ApiKey`],
    })
    if (selection?.profile)
      value = withSpeechProfile(value, kind, model, selection.profile)
  }
  if (value.ttsProvider === "cloudflare-tts") {
    const source = inventorySource(db, userId, scope, "tts", value.ttsProvider)
    if (
      source?.apiKey &&
      source.apiKey === value.ttsApiKey.trim() &&
      source.accountId === value.ttsAccountId.trim()
    )
      return withSpeechLimits(value, (id) =>
        verifiedSpeechLimit(db, userId, scope, id),
      )
  }
  return value
}
