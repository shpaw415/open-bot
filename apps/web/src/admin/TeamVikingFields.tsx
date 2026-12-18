import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useState } from "react"
import type { TeamKeyState } from "../api"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "../InventoryPicker"
import { credentialSource, useCredentialLock, validEndpoint } from "../ProviderFields"
import Stack from "../stack"
import TextField from "../TextField"
import { customVlmOptions, savedDimension, VikingEmbeddingFields } from "../VikingEmbeddingFields"
import { useVikingOpenCodeModels } from "../VikingModels"
import { VaultOverrideCheckbox } from "../vault-lock"
import {
  embedSupportsCustomVlm,
  type VikingEmbedSpec,
} from "../viking-embed-catalog"
import {
  chatModelsForProvider,
  chatProviderIds,
} from "./TeamChatFields"
import { Requirements, type TeamProviderFieldsProps } from "./TeamProviderFields"

export type TeamVikingFieldsProps = {
  onValidity?: TeamProviderFieldsProps["onValidity"]
  embedProviders: VikingEmbedSpec[]
  supportedVlmProviders: string[]
  values: Record<string, string>
  secrets?: Record<string, boolean>
  keys?: TeamKeyState[]
  onChange: (field: string, value: string) => void
}

export function TeamVikingFields({
  onValidity,
  embedProviders,
  supportedVlmProviders,
  values,
  secrets,
  keys = [],
  onChange,
}: TeamVikingFieldsProps) {
  const embedProvider = values.embedProvider ?? ""
  const [initial] = useState(values)
  const spec = embedProviders.find((entry) => entry.id === embedProvider)
  const providerKnown = embedProvider === "" || Boolean(spec)
  const vlmCustomOk = embedSupportsCustomVlm(embedProvider)
  const vlmSource =
    values.vlmSource === "opencode"
      ? "opencode"
      : values.vlmSource === "custom"
        ? "custom"
        : spec
          ? vlmCustomOk
            ? "custom"
            : "opencode"
          : "custom"
  const vlmProvider = values.vlmProvider ?? ""
  const vlmModel = values.vlmModel ?? ""

  const credentialsDirty = credentialsChanged(values, embedProvider === initial.embedProvider ? initial : {},
    ["apiKey", "baseURL", "embedAccountId"])
  const embeddings = draftInventory(useInventory("team", "embedding", embedProvider, !!spec), credentialsDirty)
  const vlms = draftInventory(
    useInventory("team", "vlm", embedProvider, !!spec && vlmCustomOk && vlmSource === "custom"),
    credentialsDirty,
  )
  const { models, modelsError, reload } = useVikingOpenCodeModels(
    !!spec && vlmSource === "opencode", supportedVlmProviders,
  )

  const sharedKeyAvailable = keys.some(row => row.slug === spec?.vaultSlug && row.hasKey)
  const source = credentialSource(embeddings, embedProvider === initial.embedProvider && secrets?.apiKey ? "saved" : sharedKeyAvailable ? "vault" : "none")
  const sharedVaultKey = source === "vault"
  const hasVaultKey = (embeddings.hasVaultKey ?? sharedKeyAvailable) || sharedVaultKey
  const vault = useCredentialLock(embedProvider, hasVaultKey)
  if (embedProviders.length === 0) {
    return (
      <Typography variant="caption" color="error">
        Provider catalog unavailable — the control plane is older than this
        dashboard. Update it before editing these settings.
      </Typography>
    )
  }

  const keyStored = source === "saved"
  const missing: string[] = []
  if (!providerKnown) missing.push("Supported provider")
  if (spec) {
    const dim = Number(values.embedDimension)
    if (!Number.isSafeInteger(dim) || dim < 1) missing.push("Positive integer dimension")
    if (spec.keyMode === "required" && source === "none" && !values.apiKey?.trim()) missing.push("API key")
    if (spec.accountMode === "required" && !values.embedAccountId?.trim() && !(sharedVaultKey && embeddings.hasAccountId)) missing.push("Cloudflare account ID")
    if (spec.baseMode !== "hidden" && (spec.baseMode === "required" || values.baseURL?.trim()) && !validEndpoint(values.baseURL ?? "")) missing.push("HTTP or HTTPS base URL")
    if (!values.embedModel?.trim() || embeddings.models.some(m => m.id === values.embedModel?.trim() && m.unsupported)) missing.push("Embed model")
    if (!vlmModel.trim() || (vlmSource === "custom" && vlms.models.some(m => m.id === vlmModel.trim() && m.unsupported))) missing.push("VLM model")
    if (vlmSource === "opencode" ? !vlmProvider || !supportedVlmProviders.includes(vlmProvider) : !vlmCustomOk) missing.push("OpenCode provider")
  }
  const loaded = models !== null
  const supportedModels = models ?? []
  const providerIds = chatProviderIds(supportedModels)
  const providerModels = chatModelsForProvider(supportedModels, vlmProvider)
  const vlmProviderKnown =
    vlmProvider === "" || providerIds.includes(vlmProvider)
  const vlmModelKnown =
    vlmModel === "" || providerModels.some((item) => item.modelID === vlmModel)

  function pickEmbedProvider(id: string) {
    if (id === embedProvider) return
    const next = embedProviders.find((entry) => entry.id === id)
    onChange("embedProvider", id)
    onChange("apiKey", "")
    onChange("embedAccountId", "")
    onChange("baseURL", "")
    if (!next) {
      onChange("embedModel", "")
      onChange("embedDimension", "")
      onChange("vlmSource", "")
      onChange("vlmProvider", "")
      onChange("vlmModel", "")
      return
    }
    const restore = id === initial.embedProvider
    onChange("embedDimension", restore ? savedDimension(id, initial) : String(next.defaultDimension))
    onChange("embedModel", restore ? initial.embedModel ?? "" : "")
    if (restore) {
      onChange("embedAccountId", initial.embedAccountId ?? "")
      onChange("baseURL", initial.baseURL ?? "")
    }
    if (restore && !vlmModel && !vlmProvider) {
      onChange("vlmSource", initial.vlmSource ?? "")
      onChange("vlmProvider", initial.vlmProvider ?? "")
      onChange("vlmModel", initial.vlmModel ?? "")
    } else if (vlmSource !== "opencode" || !embedProvider) {
      onChange("vlmSource", embedSupportsCustomVlm(id) ? "custom" : "opencode")
      onChange("vlmProvider", "")
      onChange("vlmModel", restore && initial.vlmSource !== "opencode" ? initial.vlmModel ?? "" : "")
    }
  }

  function pickVlmSource(nextSource: string) {
    const normalized = nextSource === "opencode" ? "opencode" : "custom"
    if (normalized === vlmSource) return
    const restore = normalized === (initial.vlmSource || "custom") &&
      (normalized === "opencode" || embedProvider === initial.embedProvider)
    onChange("vlmModel", restore ? initial.vlmModel ?? "" : "")
    onChange("vlmProvider", restore ? initial.vlmProvider ?? "" : "")
    onChange("vlmSource", normalized)
  }

  function pickVlmProvider(id: string) {
    if (id === vlmProvider) return
    onChange("vlmProvider", id)
    onChange("vlmModel", id && initial.vlmSource === "opencode" && id === initial.vlmProvider ? initial.vlmModel ?? "" : "")
  }

  return (
    <Stack spacing={1} sx={{ mt: 0.5 }}>
      <div className="ob-provider-form">
        <Select
          name="team-viking-embed-provider"
          label="Embedding provider"
          value={embedProvider}
          onSelect={pickEmbedProvider}
        >
          {[
            <option key="none" value="">
              Not set
            </option>,
            ...(providerKnown
              ? []
              : [
                  <option key={embedProvider} value={embedProvider}>
                    {`${embedProvider} (unsupported)`}
                  </option>,
                ]),
            ...embedProviders.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label}
              </option>
            )),
          ]}
        </Select>
        {spec && spec.accountMode !== "hidden" ? (() => {
          const accountFromVault =
            sharedVaultKey && embeddings.hasAccountId && !values.embedAccountId
          const accountLocked = vault.locked && accountFromVault
          return (
            <TextField
              label={
                accountLocked
                  ? "Cloudflare account ID (from team vault)"
                  : accountFromVault
                    ? "Cloudflare account ID (optional override — blank uses team vault)"
                    : "Cloudflare account ID"
              }
              disabled={accountLocked}
              value={values.embedAccountId ?? ""}
              placeholder={
                sharedVaultKey
                  ? "(from shared Cloudflare key — optional override)"
                  : "1234…abcdef"
              }
              helpText={
                accountLocked
                  ? "Using the Account ID from Shared keys. Check the override box below to set a different one."
                  : accountFromVault
                    ? "Leave blank to use the Account ID from Shared keys, or enter a different one."
                    : undefined
              }
              onChange={(event) =>
                onChange("embedAccountId", event.currentTarget.value)
              }
            />
          )
        })() : null}
        {spec && spec.baseMode !== "hidden" ? (
          <TextField
            label={
              spec.baseMode === "required"
                ? "Base URL"
                : "Base URL (optional override)"
            }
            value={values.baseURL ?? ""}
            placeholder={
              spec.defaultBase || "http://host.docker.internal:11434/v1"
            }
            onChange={(event) => onChange("baseURL", event.currentTarget.value)}
          />
        ) : null}
        {spec && spec.keyMode !== "hidden" ? (
          <TextField
            label={
              vault.locked
                ? keyStored
                  ? "API key (using saved override)"
                  : "API key (using team vault key)"
                : keyStored
                  ? hasVaultKey
                    ? "API key (saved override — leave blank to keep)"
                    : "API key (stored — leave blank to keep)"
                  : hasVaultKey
                    ? "API key (override — leave blank for team vault)"
                    : "API key"
            }
            disabled={vault.locked}
            type="password"
            value={values.apiKey ?? ""}
            placeholder={
              keyStored
                ? "(stored — leave blank to keep)"
                : sharedVaultKey
                  ? "(using shared key — optional override)"
                  : "(not set)"
            }
            helpText={
              vault.locked
                ? keyStored
                  ? "Using a saved override key. Check the box below to replace it."
                  : "Using the key from Shared keys. Leave unchecked unless OpenViking needs a different key."
                : keyStored
                  ? "Leave blank to keep the stored key, or enter a new one."
                  : hasVaultKey
                    ? "Enter a key to override Shared keys, or leave blank to use the team vault."
                    : undefined
            }
            onChange={(event) => onChange("apiKey", event.currentTarget.value)}
          />
        ) : null}
        {spec && spec.keyMode !== "hidden" && hasVaultKey && (
          <VaultOverrideCheckbox
            checked={vault.checked}
            label={keyStored ? "Replace the saved override for the shared key" : "Override the shared key"}
            onChange={(checked) => {
              vault.setChecked(checked)
              if (!checked && values.apiKey) onChange("apiKey", "")
            }}
          />
        )}
        {spec ? (
          <VikingEmbeddingFields
            key={`embedding:${embedProvider}`}
            inventory={embeddings}
            spec={spec}
            initial={initial}
            model={values.embedModel ?? ""}
            dimension={values.embedDimension ?? ""}
            onModel={id => onChange("embedModel", id)}
            onDimension={value => onChange("embedDimension", value)}
          />
        ) : null}
      </div>
      <Requirements missing={missing} onValidity={onValidity} />
      {spec ? (
        <Stack spacing={0.5}>
          <div className="ob-provider-form">
            <Select
              name="team-viking-vlm-source"
              label="VLM source"
              value={vlmSource}
              onSelect={pickVlmSource}
            >
              {[
                <option key="custom" value="custom" disabled={!vlmCustomOk}>
                  {vlmCustomOk
                    ? "Embedding endpoint (above)"
                    : "Embedding endpoint (not a VLM endpoint)"}
                </option>,
                <option key="opencode" value="opencode">
                  OpenCode model (desktop setup)
                </option>,
              ]}
            </Select>
            {vlmSource === "custom" ? (
              <InventoryPicker
                key={`vlm:${embedProvider}`}
                inventory={vlms}
                options={customVlmOptions(embedProvider)}
                allowCustom
                label="VLM model"
                value={vlmModel}
                onChange={(id) => onChange("vlmModel", id)}
              />
            ) : (
              <>
                <Select
                  name="team-viking-vlm-provider"
                  label="OpenCode provider"
                  value={vlmProvider}
                  disabled={!loaded}
                  onSelect={pickVlmProvider}
                >
                  {[
                    <option key="none" value="">
                      Not set
                    </option>,
                    ...(vlmProviderKnown
                      ? []
                      : [
                          <option key={vlmProvider} value={vlmProvider}>
                            {loaded
                              ? `${vlmProvider} (not connected)`
                              : vlmProvider}
                          </option>,
                        ]),
                    ...providerIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    )),
                  ]}
                </Select>
                <Select
                  name="team-viking-vlm-model"
                  label="VLM model"
                  value={vlmModel}
                  disabled={!loaded || !vlmProvider}
                  onSelect={(id: string) => onChange("vlmModel", id)}
                >
                  {[
                    <option key="none" value="">
                      Not set
                    </option>,
                    ...(vlmModelKnown
                      ? []
                      : [
                          <option key={vlmModel} value={vlmModel}>
                            {loaded
                              ? `${vlmModel} (not in OpenCode setup)`
                              : vlmModel}
                          </option>,
                        ]),
                    ...providerModels.map((item) => (
                      <option key={item.modelID} value={item.modelID}>
                        {item.name
                          ? `${item.name} (${item.modelID})`
                          : item.modelID}
                      </option>
                    )),
                  ]}
                </Select>
                <Button
                  variant="text"
                  disabled={!loaded}
                  onClick={reload}
                >
                  Reload list
                </Button>
              </>
            )}
          </div>
          {vlmSource === "opencode" && modelsError ? (
            <Alert severity="error">
              Could not load the OpenCode model list ({modelsError}). The saved
              provider and model above are kept.
            </Alert>
          ) : null}
          {vlmSource === "opencode" ? (
            <Typography variant="caption" color="textSecondary">
              {!loaded
                ? "Loading your desktop's OpenCode models — this starts the desktop if it is asleep."
                : "API-key providers shared via OpenCode providers or Shared Keys work on every team desktop; OAuth logins stay per-desktop."}
            </Typography>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  )
}
