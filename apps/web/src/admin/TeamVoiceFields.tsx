import Select from "@shpaw415/mui-lite/Select"
import TextField from "@shpaw415/mui-lite/TextField"
import Typography from "@shpaw415/mui-lite/Typography"
import { useState } from "react"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "../InventoryPicker"
import Stack from "../stack"
import { credentialSource, useCredentialLock } from "../ProviderFields"
import { VaultOverrideButton } from "../vault-lock"
import { Requirements, type TeamProviderFieldsProps } from "./TeamProviderFields"
import {
  canonicalVoiceProviderId,
  modelFor,
  normalizeVoiceModel,
  voiceModelOptions,
  specFor,
  type VoiceKind,
  type VoiceSpec,
} from "../voice-catalog"

export type TeamVoiceFieldsProps = {
  onValidity?: TeamProviderFieldsProps["onValidity"]
  providers: VoiceSpec[]
  // The `voice` overlay draft (sttProvider/sttAccountId/... flat fields).
  values: Record<string, string>
  // Per-field stored-secret markers (`secrets.voice.fields`).
  secrets?: Record<string, boolean>
  onChange: (field: string, value: string) => void
}

const SIDE_LABEL: Record<VoiceKind, string> = {
  stt: "Speech to text",
  tts: "Text to speech",
}

// The team voice overlay rendered from the same provider catalog as the
// per-user Voice tab: per side, a provider select, then only the credential
// fields and model select that provider takes. Voice and language have no
// overlay fields — they stay per-user even in team mode.
export function TeamVoiceFields({
  onValidity,
  providers,
  values,
  secrets,
  onChange,
}: TeamVoiceFieldsProps) {
  if (providers.length === 0) {
    return (
      <Typography variant="caption" color="error">
        Provider catalog unavailable — the control plane is older than this
        dashboard. Update it before editing these settings.
      </Typography>
    )
  }
  return (
    <Stack spacing={1.5} sx={{ mt: 0.5 }}>
      {(["stt", "tts"] as const).map((side) => (
        <TeamVoiceSide
          key={side}
          side={side}
          onValidity={onValidity}
          providers={providers}
          values={values}
          secrets={secrets}
          onChange={onChange}
        />
      ))}
    </Stack>
  )
}

function TeamVoiceSide({
  onValidity,
  side,
  providers,
  values,
  secrets,
  onChange,
}: TeamVoiceFieldsProps & { side: VoiceKind }) {
  const providerField = `${side}Provider`
  const accountField = `${side}AccountId`
  const apiKeyField = `${side}ApiKey`
  const modelField = `${side}Model`
  const providerId = canonicalVoiceProviderId(values[providerField] ?? "")
  const spec = specFor(providers, side, providerId)
  const model = spec
    ? normalizeVoiceModel(spec, values[modelField] ?? "")
    : (values[modelField] ?? "")
  const [initial] = useState(values)
  const savedProvider = canonicalVoiceProviderId(initial[providerField] ?? "")
  const inventory = draftInventory(
    useInventory("team", side, providerId, !!spec),
    credentialsChanged(values, providerId === savedProvider ? initial : {}, [accountField, apiKeyField]),
  )
  const source = credentialSource(inventory, providerId === savedProvider && secrets?.[apiKeyField] ? "saved" : "none")
  const keyStored = source === "saved"
  const vault = useCredentialLock(providerId, source === "vault", values[apiKeyField])
  const accountSupplied = source === "vault" && inventory.hasAccountId
  const missing = spec?.fields.filter(field => field.required && (field.key === "accountId"
    ? !values[accountField]?.trim() && !accountSupplied
    : !values[apiKeyField]?.trim() && source === "none")).map(field => field.label) ?? []
  if (providerId && !spec) missing.push("Supported provider")
  if (spec?.models.length && (!modelFor(spec, model) || inventory.models.some(m => m.id === model && m.unsupported))) missing.push("Model")

  function pickProvider(id: string) {
    if (id === providerId) return
    const next = specFor(providers, side, id)
    onChange(providerField, id)
    onChange(modelField, id === savedProvider ? initial[modelField] ?? "" : next?.defaultModel ?? "")
    onChange(accountField, id === savedProvider ? initial[accountField] ?? "" : "")
    onChange(apiKeyField, "")
  }

  return (
    <Stack spacing={0.5}>
      <Typography variant="caption" color="textSecondary">
        {SIDE_LABEL[side]}
      </Typography>
      <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ rowGap: 1 }}>
        <Select
          name={`team-voice-${side}-provider`}
          label={`${side.toUpperCase()} provider`}
          value={providerId}
          sx={{ width: 240 }}
          onSelect={pickProvider}
        >
          {[
            <option key="none" value="">
              Not set
            </option>,
            ...(providerId && !spec
              ? [
                  <option key={providerId} value={providerId}>
                    {`${providerId} (unsupported)`}
                  </option>,
                ]
              : []),
            ...providers
              .filter((item) => item.kind === side)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              )),
          ]}
        </Select>
        {spec
          ? spec.fields.map((field) =>
              field.key === "accountId" ? (
                <TextField
                  key={field.key}
                  label={field.label}
                  value={values[accountField] ?? ""}
                  disabled={vault.locked && accountSupplied && !values[accountField]}
                  placeholder={accountSupplied ? "From team vault" : field.placeholder}
                  helpText={field.hint}
                  sx={{ width: 240 }}
                  onChange={(event) =>
                    onChange(accountField, event.currentTarget.value)
                  }
                />
              ) : (
                <TextField
                  key={field.key}
                  label={field.label}
                  type="password"
                  disabled={vault.locked}
                  value={values[apiKeyField] ?? ""}
                  placeholder={
                    source === "vault"
                      ? "(blank uses team vault key)"
                      : keyStored
                        ? "(stored — leave blank to keep)"
                        : "(not set)"
                  }
                  sx={{ width: 240 }}
                  onChange={(event) =>
                    onChange(apiKeyField, event.currentTarget.value)
                  }
                />
              ),
            )
          : null}
        {vault.locked && <VaultOverrideButton onClick={vault.override} />}
        <Requirements missing={missing} part={side} onValidity={onValidity} />
        {spec && spec.models.length > 0 ? (
          <InventoryPicker
            key={providerId}
            inventory={{
              ...inventory,
              models: inventory.models.map((m) =>
                modelFor(spec, m.id) ? m : { ...m, unsupported: true },
              ),
            }}
            options={voiceModelOptions(spec)}
            allowCustom={false}
            label={`${side.toUpperCase()} model`}
            value={model}
            onChange={(id) => onChange(modelField, id)}
          />
        ) : null}
      </Stack>
    </Stack>
  )
}
