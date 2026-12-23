import { createHash } from "node:crypto"
import type { Db, UserKeyFields } from "@open-bot/db"
import { voiceLanguages } from "../../../packages/ai/src/voice-languages"
import { keyVault, keyVaultFieldError } from "./key-vault"
import { cachedModels } from "./model-inventory-service"
import { selectedService } from "./plugin-providers"
import { effectiveSpeech } from "./speech-auto"
import { speechTestsFor } from "./speech-test"
import { teamMode } from "./team"
import {
  applyVoicePatch,
  canonicalVoiceProviderId,
  languageCode,
  parseTtsConfig,
  resolveVoice,
  resolveVoiceConfig,
  selectedSpec,
  type VoiceKind,
  voiceProfileFor,
  voiceLanguageError,
  voiceConfigError,
  voiceOptionsFor,
  voiceProviderForKind,
  voiceProviders,
  voiceReady,
  withVoiceLanguages,
} from "./voice-providers"

// Only these public fields go to the card. A snapshot of the affected setting
// stays on control so an outstanding request cannot overwrite a newer edit.
export type ProviderCard = {
  target: string
  label: string
  action: string
  scope: "voice" | "keys"
  account: boolean
  configured: boolean
  modelKind?: VoiceKind
  speaker?: string
}

export type ProviderSave = "refused" | "pending-sync" | "saved"

const slots = keyVault.flatMap((spec) =>
  spec.fields.flatMap(({ id, secret, label }) =>
    secret && (id === "apiKey" || id === "gatewayToken")
      ? [
          {
            spec,
            field: id,
            label,
            target: `keys/${spec.id}${id === "apiKey" ? "" : "/" + id}`,
          } as const,
        ]
      : [],
  ),
)

function revision(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function providerSecretsFor(
  db: Db,
  owner: string,
  authorized: () => boolean,
  sync: (change: {
    slug: string
    key: string
  }) => Promise<Record<string, unknown>>,
) {
  function builtinVoice(side: VoiceKind) {
    if (!db.desktop(owner)) return false
    try {
      return !selectedService(db, owner, side)
    } catch {
      return false // A broken plugin selection still takes precedence.
    }
  }

  function voiceAvailable(side: VoiceKind) {
    return teamMode(db) !== "team" && builtinVoice(side)
  }

  // Transcription hints are independent of playback profile constraints.
  // The unscoped command still changes both and must satisfy playback.
  function languageState() {
    if (!db.desktop(owner)) return null
    const scope = teamMode(db)
    const { value } = resolveVoiceConfig(db, owner)
    const active = effectiveSpeech(db, owner, scope, "tts", value)
    const stt = languageCode(value.sttLanguage ?? value.language) || "auto"
    const tts = languageCode(value.language) || "auto"
    const languages = voiceLanguages.map(([code, label]) => ({ code, label }))
    const playback = languages.filter(
      ({ code: language }) =>
        !voiceLanguageError({ ...value, language }) &&
        (!active ||
          active === value ||
          !voiceLanguageError({ ...active, language })),
    )
    const catalog = {
      current: stt === tts ? stt : null,
      languages: playback,
      stt: { current: stt, languages },
      tts: {
        current: tts,
        languages: playback.map((item) =>
          item.code === "auto"
            ? { code: item.code, label: "Provider default" }
            : item,
        ),
      },
    }
    return {
      catalog,
      revision: revision([scope, value, active?.ttsModel, catalog]),
    }
  }

  function reviewLanguage(target: string) {
    const match = /^(?:(stt|tts)\/)?(auto|[a-z]{2})$/.exec(target)
    if (!match) return null
    const state = languageState()
    if (!state) return null
    const side = match[1] === "stt" || match[1] === "tts" ? match[1] : null
    const choices = side ? state.catalog[side] : state.catalog
    const choice = choices.languages.find(({ code }) => code === match[2])
    if (!choice) return null
    return { ...choice, side, revision: revision([state.revision, target]) }
  }

  // Team providers are shared, but the speaker belongs to the listener.
  // Resolve the actual playback route, including verified Cloudflare profiles.
  function speakerState() {
    if (!builtinVoice("tts")) return null
    const scope = teamMode(db)
    const { value } = resolveVoiceConfig(db, owner)
    const active = effectiveSpeech(db, owner, scope, "tts", value)
    if (!active) return null
    const config = parseTtsConfig(active)
    const spec = voiceProviderForKind(active.ttsProvider, "tts")
    if (!config || !spec) return null
    const model = "model" in config ? config.model : ""
    const options = voiceOptionsFor(selectedSpec(spec, active), model)
    if (!options) return null
    // A different speaker can invalidate an Auto fallback. Only offer
    // choices that keep the same effective model in that case.
    const voices = options.options
      .map((v) => v.id)
      .filter((voice) => {
        if (active.ttsModel === value.ttsModel) return true
        const next = effectiveSpeech(db, owner, scope, "tts", {
          ...value,
          ttsVoice: voice,
        })
        return (
          next &&
          next.ttsModel === active.ttsModel &&
          parseTtsConfig(next)?.voice === voice
        )
      })
    // A custom voice ID is private, including when already selected.
    const catalog = {
      provider: spec.id,
      model,
      voices,
      current: voices.includes(config.voice) ? config.voice : null,
      allowCustom: !!options.allowCustom,
    }
    return {
      catalog,
      revision: revision([scope, value, catalog]),
    }
  }

  function reviewSpeaker(speaker: string) {
    const state = speakerState()
    if (!state) return null
    const { provider, model, voices, allowCustom } = state.catalog
    const custom = speaker === "--custom"
    if (custom ? !allowCustom : !voices.includes(speaker)) return null
    const card: ProviderCard = {
      scope: "voice",
      target: model ? `${provider}/${model}` : provider,
      speaker,
      configured: true,
      account: false,
      label: "Playback voice",
      action: custom
        ? "Enter a private voice ID for your account."
        : `Use ${speaker} for playback across your account.`,
    }
    return { card, revision: revision([state.revision, speaker]) }
  }

  // Preview through the same model/profile checks as Settings. Keep the raw
  // config separate from the resolved credentials so a vault key stays linked.
  function prepareModel(target: string) {
    const match = /^(stt|tts)\/([a-z0-9-]+)\/([@a-zA-Z0-9._/-]{1,256})$/.exec(
      target,
    )
    if (!match) return null
    const spec = voiceProviders.find(
      (v) => v.kind === match[1] && v.id === match[2],
    )
    const model = match[3]
    if (!spec || !model || !voiceAvailable(spec.kind)) return null
    const side = spec.kind
    const current = db.getVoiceConfig(owner)
    const save: Array<() => void> = []
    const { next, error } = applyVoicePatch(
      current,
      { [side]: { provider: spec.id, model } },
      { db, userId: owner, save },
    )
    // Reject aliases, silent defaulting, incompatible languages and models
    // without a built-in or validated account-bound speech adapter.
    if (
      error ||
      next[`${side}Model`] !== model ||
      !voiceProfileFor(next, side) ||
      (side === "tts" && voiceLanguageError(next))
    )
      return null
    const same =
      canonicalVoiceProviderId(current[`${side}Provider`]) === spec.id
    if (side === "tts" && same)
      next.ttsVoice = resolveVoice(
        selectedSpec(spec, next),
        model,
        current.ttsVoice,
      )
    const vault = spec.vaultSlug ? db.getUserKey(owner, spec.vaultSlug) : null
    const keyField = `${side}ApiKey` as const
    const accountField = `${side}AccountId` as const
    const key = next[keyField] || vault?.apiKey || ""
    const account = next[accountField] || vault?.accountId || ""
    const needsAccount =
      !account && spec.fields.some((f) => f.key === "accountId" && f.required)
    const purpose = side === "stt" ? "speech-to-text" : "text-to-speech"
    const action = [`Set the account’s ${purpose} model.`]
    if (!same && current[`${side}Provider`])
      action.push(
        "This replaces the previous provider and its settings for this service.",
      )
    if (
      side === "tts" &&
      current.ttsVoice &&
      next.ttsVoice !== current.ttsVoice
    )
      action.push("Playback will use the model’s default speaker.")
    action.push(
      key ? "Reuse the saved key." : "Save a key for this service only.",
    )
    const card: ProviderCard = {
      target,
      scope: "voice",
      modelKind: side,
      label: `${spec.label} · ${purpose}`,
      action: action.join(" "),
      account: needsAccount,
      configured: !!key,
    }
    return {
      card,
      revision: revision([
        current,
        target,
        key,
        account,
        voiceProfileFor(next, side),
        next.ttsVoice,
      ]),
      persist(token?: string, accountId?: string): ProviderSave {
        if (Boolean(token) !== !key || Boolean(accountId) !== needsAccount)
          return "refused"
        if (token) next[keyField] = token
        if (accountId) next[accountField] = accountId
        const resolved = {
          ...next,
          [keyField]: next[keyField] || key,
          [accountField]: next[accountField] || account,
        }
        if (voiceConfigError(resolved) || !voiceReady(resolved, side))
          return "refused"
        for (const persist of save) persist()
        db.setVoiceConfig(owner, next)
        return "saved"
      },
    }
  }

  function voiceModels() {
    const choices: Record<VoiceKind, string[]> = { stt: [], tts: [] }
    for (const spec of voiceProviders) {
      const side = spec.kind
      if (!voiceAvailable(side)) continue
      const models = new Set(spec.models.map((m) => m.id))
      if (spec.id === `cloudflare-${side}`) {
        for (const row of cachedModels(db, owner, "personal", side, spec.id))
          if (row.speech) models.add(row.id)
        const current = db.getVoiceConfig(owner)
        if (canonicalVoiceProviderId(current[`${side}Provider`]) === spec.id)
          models.add(current[`${side}Model`])
      }
      for (const model of models) {
        const pair = `${spec.id}/${model}`
        if (prepareModel(`${side}/${pair}`)) choices[side].push(pair)
      }
    }
    return choices
  }

  function review(
    target: string,
  ): { card: ProviderCard; revision: string } | null {
    if (teamMode(db) === "team") return null
    const voice = voiceProviders.find((item) => target === `voice/${item.id}`)
    if (voice) {
      const side = voice.kind
      if (!voiceAvailable(side)) return null
      const current = db.getVoiceConfig(owner)
      const provider = current[`${side}Provider`]
      if (side === "tts") {
        const preview = applyVoicePatch(current, {
          tts: { provider: voice.id },
        })
        if (preview.error || voiceLanguageError(preview.next)) return null
      }
      const configured =
        provider === voice.id &&
        !!(
          current[`${side}ApiKey`] ||
          (voice.vaultSlug && db.getUserKey(owner, voice.vaultSlug)?.apiKey)
        )
      const purpose = side === "stt" ? "speech-to-text" : "text-to-speech"
      return {
        card: {
          target,
          scope: "voice",
          label: `${voice.label} · ${purpose}`,
          action:
            provider === voice.id
              ? `${configured ? "Replace" : "Save"} the key for ${purpose} only`
              : `Switch ${purpose} to ${voice.label} with its defaults and replace the previous settings for this service`,
          account: voice.fields.some(
            (field) => field.key === "accountId" && field.required,
          ),
          configured,
        },
        revision: revision([current, configured]),
      }
    }
    const slot = slots.find((item) => item.target === target)
    if (!slot) return null
    const { spec, field, label } = slot
    const current = db.getUserKey(owner, spec.id)
    const configured = !!current?.[field]
    return {
      card: {
        target,
        scope: "keys",
        label: `${spec.label} · ${label}`,
        action: `${configured ? "Replace" : "Save"} in API Keys for ${spec.usedBy.join(", ")}${current?.baseUrl ? ". A custom base URL is configured. Check it in Settings before saving." : ""}`,
        account:
          field === "apiKey" &&
          !current?.accountId &&
          spec.fields.some((f) => f.id === "accountId" && f.required),
        configured,
      },
      revision: revision(current),
    }
  }

  return {
    review,
    tests: speechTestsFor(db, owner, authorized),
    speechLanguages: () => languageState()?.catalog ?? null,
    reviewLanguage,
    applyLanguage(target: string, expected: string): ProviderSave {
      if (!authorized()) return "refused"
      const fresh = reviewLanguage(target)
      if (!fresh || fresh.revision !== expected) return "refused"
      const field = fresh.side ? `${fresh.side}Language` : "language"
      db.setVoiceLanguages(
        owner,
        withVoiceLanguages(db.getVoiceConfig(owner), {
          [field]: fresh.code,
        }),
      )
      return "saved"
    },
    ttsVoices: () => speakerState()?.catalog ?? null,
    reviewSpeaker,
    applySpeaker(
      speaker: string,
      expected: string,
      customVoice?: string,
    ): ProviderSave {
      if (!authorized()) return "refused"
      const fresh = reviewSpeaker(speaker)
      if (!fresh || fresh.revision !== expected) return "refused"
      if ((speaker === "--custom") !== (customVoice !== undefined))
        return "refused"
      db.setTtsVoice(owner, customVoice ?? speaker)
      return "saved"
    },
    reviewModel(target: string) {
      const prepared = prepareModel(target)
      return prepared && { card: prepared.card, revision: prepared.revision }
    },
    voiceModels,
    list() {
      const targets = [
        ...voiceProviders.map((item) => `voice/${item.id}`),
        ...slots.map((item) => item.target),
      ]
      return targets.flatMap((target) => review(target)?.card ?? [])
    },
    applyModel(
      target: string,
      expected: string,
      token?: string,
      accountId?: string,
    ): ProviderSave {
      if (!authorized()) return "refused"
      const fresh = prepareModel(target)
      if (!fresh || fresh.revision !== expected) return "refused"
      return fresh.persist(token, accountId)
    },
    async apply(
      target: string,
      expected: string,
      token: string,
      accountId?: string,
    ): Promise<ProviderSave> {
      if (!authorized()) return "refused"
      const fresh = review(target)
      if (!fresh || fresh.revision !== expected) return "refused"
      const voice = voiceProviders.find((item) => target === `voice/${item.id}`)
      if (voice) {
        const save: Array<() => void> = []
        const { next, error } = applyVoicePatch(
          db.getVoiceConfig(owner),
          {
            [voice.kind]: { provider: voice.id, apiKey: token, accountId },
          },
          { db, userId: owner, save },
        )
        if (error || voiceConfigError(next) || !voiceReady(next, voice.kind))
          return "refused"
        for (const persist of save) persist()
        db.setVoiceConfig(owner, next)
        return "saved"
      }
      const slot = slots.find((item) => item.target === target)
      if (!slot) return "refused"
      const slug = slot.spec.id
      const current = db.getUserKey(owner, slug)
      const fields: UserKeyFields = {
        apiKey: current?.apiKey ?? "",
        accountId: accountId ?? current?.accountId ?? "",
        gatewayToken: current?.gatewayToken ?? "",
        gatewayId: current?.gatewayId ?? "",
        gatewaySlug: current?.gatewaySlug ?? "",
        baseUrl: current?.baseUrl ?? "",
        [slot.field]: token,
      }
      for (const name of ["gatewayId", "gatewaySlug"] as const) {
        if (keyVaultFieldError(slug, name, fields[name])) return "refused"
      }
      db.setUserKey(owner, slug, fields)
      // The write is durable even when the desktop cannot refresh. Keep all
      // exception text, sync results and credentials out of the receipt.
      try {
        const applied = await sync({ slug, key: fields.apiKey })
        if (
          Object.keys(applied).some(
            (k) => k.endsWith("Error") || k === "pluginVaultResync",
          )
        )
          return "pending-sync"
        return "saved"
      } catch {
        return "pending-sync"
      }
    },
  }
}
