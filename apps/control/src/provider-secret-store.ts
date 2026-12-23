import { createHash } from "node:crypto"
import type { Db, UserKeyFields } from "@open-bot/db"
import { keyVault, keyVaultFieldError } from "./key-vault"
import { cachedModels } from "./model-inventory-service"
import { selectedService } from "./plugin-providers"
import { teamMode } from "./team"
import {
  applyVoicePatch,
  canonicalVoiceProviderId,
  resolveVoice,
  selectedSpec,
  type VoiceKind,
  voiceProfileFor,
  voiceLanguageError,
  voiceConfigError,
  voiceProviders,
  voiceReady,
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
  function voiceAvailable(side: VoiceKind) {
    if (!db.desktop(owner) || teamMode(db) === "team") return false
    try {
      return !selectedService(db, owner, side)
    } catch {
      return false // A broken plugin selection still takes precedence.
    }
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
