import { randomBytes, createHmac } from "node:crypto"
import { speechSelection } from "./voice-selection"
import type { Db, VoiceConfig } from "@open-bot/db"
import { inventorySource } from "./inventory-source"
import { cachedModels, isRetired, type Scope } from "./model-inventory-service"
import { sha256 } from "./passwords"
import { getTeamConfig } from "./team"
import {
  normalizeVoiceModel,
  parseTtsConfig,
  voiceProfileFor,
  voiceProviderForKind,
  withSpeechProfile,
  type VoiceKind,
} from "./voice-catalog"

// A stale tab may never approve a changed adapter or a different account.
// Restart invalidates edit tokens, but keeps approved policies.
const editSecret = randomBytes(32)
type Approval = { id: string; profile: string }
type Policy = {
  binding: string
  choices: Approval[]
  revision: string
  actor: string
}

function selection(db: Db, uid: string, scope: Scope, kind: VoiceKind) {
  if (process.env.OPEN_BOT_MODEL_AUTO === "0") return
  const voice =
    scope === "team"
      ? getTeamConfig(db).providers.voice
      : db.getVoiceConfig(uid)
  const provider = "cloudflare-" + kind
  if (!voice || voice[`${kind}Provider`] !== provider) return
  const source = inventorySource(db, uid, scope, kind, provider)
  if (!source?.apiKey || !source.accountId || source.baseUrl) return
  const model = normalizeVoiceModel(
    voiceProviderForKind(provider, kind)!,
    voice[`${kind}Model`] ?? "",
  )
  const slot = `speech_auto:${scope}:${scope === "team" ? "" : uid}:${kind}`
  const binding = sha256(JSON.stringify([slot, provider, model, source]))
  let policy: Policy | undefined
  try {
    const stored = JSON.parse(db.getSetting(slot) ?? "null")
    if (
      stored?.binding === binding &&
      Array.isArray(stored.choices) &&
      stored.choices.length <= 8 &&
      stored.choices.every(
        (c: Approval) =>
          typeof c?.id === "string" && typeof c.profile === "string",
      )
    )
      policy = stored
  } catch {
    /* invalid policy stays pinned */
  }
  return { slot, binding, provider, model, policy, source }
}

function candidates(
  db: Db,
  uid: string,
  scope: Scope,
  kind: VoiceKind,
  voice: VoiceConfig,
) {
  const provider = "cloudflare-" + kind
  const saved = speechSelection(
    db,
    uid,
    scope,
    kind,
    {
      model: voice[`${kind}Model`],
      apiKey: voice[`${kind}ApiKey`],
      accountId: voice[`${kind}AccountId`],
    },
    "compare",
  )
  if (saved?.profile)
    voice = withSpeechProfile(voice, kind, voice[`${kind}Model`], saved.profile)
  const primary = voiceProfileFor(voice, kind)
  if (!primary) return []
  const speaker = kind === "tts" ? parseTtsConfig(voice)?.voice : null
  if (kind === "tts" && !speaker) return []
  return cachedModels(db, uid, scope, kind, provider).flatMap((m) => {
    if (
      m.id === primary.id ||
      m.preview ||
      m.deprecated ||
      m.retired ||
      m.unsupported
    )
      return []
    let value = { ...voice, [kind + "Model"]: m.id }
    if (m.speech) value = withSpeechProfile(value, kind, m.id, m.speech)
    const profile = voiceProfileFor(value, kind)
    if (
      !profile ||
      primary.streaming !== profile.streaming ||
      primary.language !== profile.language
    )
      return []
    if (speaker) {
      value.ttsVoice = speaker
      if (parseTtsConfig(value)?.voice !== speaker) return []
    }
    return [{ id: m.id, profile: sha256(JSON.stringify(profile)), value }]
  })
}

export function speechPolicy(
  db: Db,
  uid: string,
  scope: Scope,
  kind: VoiceKind,
  provider: string,
) {
  const selected = selection(db, uid, scope, kind)
  if (!selected || provider !== selected.provider) return
  const { model, policy, source } = selected
  // Team members keep their own voice/language, rechecked at dispatch.
  const own = db.getVoiceConfig(uid)
  const voice = {
    ...own,
    [kind + "Provider"]: provider,
    [kind + "Model"]: model,
    [kind + "ApiKey"]: source.apiKey,
    [kind + "AccountId"]: source.accountId,
  }
  if (scope === "team") {
    voice.ttsVoice = ""
    voice.language = ""
    delete voice.sttLanguage
  }
  const options = candidates(db, uid, scope, kind, voice)
  const revision = createHmac("sha256", editSecret)
    .update(
      JSON.stringify([
        selected.binding,
        policy?.revision,
        options.map((o) => [o.id, o.profile]),
        kind === "stt" ? voice.sttLanguage ?? voice.language : voice.language,
        voice.ttsVoice,
      ]),
    )
    .digest("hex")
  return {
    kind,
    provider,
    scope,
    model,
    revision,
    choices: policy?.choices.map((c) => c.id) ?? [],
    options: options.map(({ id, profile }) => ({ id, profile })),
  }
}

export function saveSpeechPolicy(
  db: Db,
  uid: string,
  scope: Scope,
  kind: VoiceKind,
  provider: string,
  body: Record<string, unknown>,
) {
  const state = speechPolicy(db, uid, scope, kind, provider)
  const selected = selection(db, uid, scope, kind)
  if (
    !state ||
    !selected ||
    state.model !== body.model ||
    state.revision !== body.revision ||
    !Array.isArray(body.choices) ||
    body.choices.length > 8 ||
    new Set(body.choices).size !== body.choices.length
  )
    return false
  const choices: Approval[] = []
  for (const id of body.choices) {
    const approved = state.options.find((c) => c.id === id)
    if (!approved) return false
    choices.push(approved)
  }
  const policy: Policy = {
    binding: selected.binding,
    choices,
    revision: crypto.randomUUID(),
    actor: uid,
  }
  db.setSetting(selected.slot, JSON.stringify(policy))
  return true
}

// Resolve once for the next utterance. Never replay a failed synthesis or
// transcription, migrate a pin, or change an in-flight stream.
export function effectiveSpeech(
  db: Db,
  uid: string,
  scope: Scope,
  kind: VoiceKind,
  voice: VoiceConfig,
): VoiceConfig | null {
  const provider = voice[`${kind}Provider`]
  if (provider !== "cloudflare-" + kind) return voice
  const model = normalizeVoiceModel(
    voiceProviderForKind(provider, kind)!,
    voice[`${kind}Model`],
  )
  if (!isRetired(db, uid, scope, kind, provider, model)) {
    const supported = speechSelection(db, uid, scope, kind, {
      model,
      apiKey: voice[`${kind}ApiKey`],
      accountId: voice[`${kind}AccountId`],
    })
    return supported ? voice : null
  }
  const selected = selection(db, uid, scope, kind)
  if (
    !selected?.policy ||
    selected.model !== model ||
    selected.source.apiKey !== voice[`${kind}ApiKey`] ||
    selected.source.accountId !== voice[`${kind}AccountId`]
  )
    return null
  const available = candidates(db, uid, scope, kind, voice)
  for (const approval of selected.policy.choices) {
    const next = available.find(
      (c) => c.id === approval.id && c.profile === approval.profile,
    )
    if (next) return next.value
  }
  return null
}
