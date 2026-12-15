import Select from "@shpaw415/mui-lite/Select"
import TextField from "@shpaw415/mui-lite/TextField"
import { useLayoutEffect, useState } from "react"
import type { useInventory } from "./InventoryPicker"
import {
  CUSTOM_MODEL,
  modelFor,
  type ProviderFieldKey,
  type PublicCatalogSpec,
} from "./provider-catalog"
import Stack from "./stack"
import { VaultOverrideButton } from "./vault-lock"

type Inventory = ReturnType<typeof useInventory>
export function credentialSource(inventory: Inventory, fallback: Inventory["source"]) {
  return inventory.status === "loading" || (inventory.status === "failed" && inventory.source === "none")
    ? fallback : inventory.source
}

export function useCredentialLock(provider: string, vault: boolean, draft?: string) {
  const [override, setOverride] = useState(false)
  useLayoutEffect(() => setOverride(false), [provider, vault])
  return { locked: vault && !override && !draft, override: () => setOverride(true) }
}

export function validEndpoint(value: string) {
  try {
    const url = new URL(value.trim())
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
  } catch {
    return false
  }
}

export function providerRequirements(
  spec: PublicCatalogSpec | undefined,
  values: CatalogFieldsProps["values"],
  model: string,
  inventory: ReturnType<typeof useInventory>,
  saved:
    | { hasKey: boolean; keySource?: string | null; hasGatewayToken?: boolean }
    | undefined,
) {
  const source = credentialSource(inventory, saved?.keySource === "vault" ? "vault" : saved?.hasKey ? "saved" : "none")
  const vaultKey = source === "vault"
  const supplied = (key: ProviderFieldKey) => {
    if (key === "apiKey")
      return vaultKey || source === "saved"
    if (key === "accountId") return inventory.hasAccountId && vaultKey
    if (key === "gatewayToken") return !!saved?.hasGatewayToken
    return false
  }
  const missing =
    spec?.fields
      .filter((f) => f.required && !values[f.key]?.trim() && !supplied(f.key))
      .map((f) => f.label) ?? []
  const selected = inventory.models.find((m) => m.id === model.trim())
  for (const { key, label } of spec?.fields ?? []) {
    const value = values[key]?.trim()
    if (value && (key === "endpoint" || key === "baseUrl") && !validEndpoint(value))
      missing.push(`${label} (HTTP or HTTPS URL)`)
  }
  if (
    spec &&
    (selected?.unsupported || (!model.trim() && !!spec.defaultModel) ||
      (!spec.allowCustomModel && !modelFor(spec, model.trim())))
  )
    missing.push("Model")
  return { missing, vaultKey, supplied, stored: source === "saved" }
}

export type CatalogFieldsProps = {
  spec: PublicCatalogSpec
  values: Partial<Record<ProviderFieldKey, string>>
  onChange: (key: ProviderFieldKey, value: string) => void
  disabled?: boolean
  // User forms: the vault supplies the credentials, fields stay locked
  // until the explicit override.
  locked?: boolean
  lockField?: (key: ProviderFieldKey) => boolean
  onOverride?: () => void
  // User forms: a saved key exists for the currently selected provider.
  hasSavedSecret?: boolean
  // Admin forms: a secret value is stored server-side for this field.
  secretStored?: (key: ProviderFieldKey) => boolean
  width?: number
}

// The credential fields a catalog provider declares — nothing else renders.
// Secret fields are passwords whose blank value keeps the stored key.
export function CatalogFields({
  spec,
  values,
  onChange,
  disabled = false,
  locked: lockAll = false,
  lockField,
  onOverride,
  hasSavedSecret = false,
  secretStored,
  width,
}: CatalogFieldsProps) {
  const sx = width ? { width } : undefined
  return (
    <>
      {spec.fields.map((field) => {
        const locked = lockField?.(field.key) ?? lockAll
        const stored = secretStored?.(field.key) ?? false
        const input = field.secret ? (
          <TextField
            key={field.key}
            label={
              locked
                ? field.key === "apiKey"
                  ? "Using the vault key"
                  : `${field.label} (from vault)`
                : hasSavedSecret
                  ? `${field.label} (blank keeps the saved key)`
                  : field.label
            }
            type={locked ? undefined : "password"}
            value={locked ? "" : (values[field.key] ?? "")}
            placeholder={
              locked
                ? "••••••••"
                : stored
                  ? "(stored — leave blank to keep)"
                  : secretStored
                    ? "(not set)"
                    : field.placeholder
            }
            helpText={field.hint}
            disabled={disabled || locked}
            sx={width ? sx : { flex: 1 }}
            onChange={(event) => onChange(field.key, event.currentTarget.value)}
          />
        ) : (
          <TextField
            key={field.key}
            label={
              locked && field.key !== "endpoint"
                ? `${field.label} (from vault)`
                : field.label
            }
            value={values[field.key] ?? ""}
            placeholder={field.placeholder}
            helpText={field.hint}
            disabled={disabled || (locked && field.key !== "endpoint")}
            sx={sx}
            onChange={(event) => onChange(field.key, event.currentTarget.value)}
          />
        )
        return locked && field.key === "apiKey" && !disabled && onOverride ? (
          <Stack
            key={field.key}
            direction="row"
            spacing={1}
            alignItems="center"
          >
            {input}
            <VaultOverrideButton onClick={onOverride} />
          </Stack>
        ) : (
          <span key={field.key} style={{ display: "contents" }}>
            {input}
          </span>
        )
      })}
    </>
  )
}

export type CatalogModelSelectProps = {
  name: string
  label?: string
  spec: PublicCatalogSpec
  model: string
  custom: boolean
  disabled?: boolean
  width?: number
  // Text-field placeholder when the provider has no model list.
  freePlaceholder?: string
  onPick: (model: string, custom: boolean) => void
}

// The model picker for a catalog provider: a select of its models, plus a
// "Custom model…" escape hatch (free text) where the catalog allows it.
// Providers with no model list render the free text field alone. A saved
// model the catalog no longer lists shows as unsupported instead of
// vanishing.
export function CatalogModelSelect({
  name,
  label = "Model",
  spec,
  model,
  custom,
  disabled = false,
  width,
  freePlaceholder,
  onPick,
}: CatalogModelSelectProps) {
  const sx = width ? { width } : undefined
  if (spec.models.length === 0) {
    return (
      <TextField
        label={label}
        value={model}
        placeholder={freePlaceholder ?? spec.defaultModel}
        disabled={disabled}
        sx={sx}
        onChange={(event) => onPick(event.currentTarget.value, true)}
      />
    )
  }
  const known = model === "" || Boolean(modelFor(spec, model))
  return (
    <>
      <Select
        name={name}
        label={label}
        value={custom ? CUSTOM_MODEL : model}
        disabled={disabled}
        sx={sx}
        onSelect={(id) => {
          if (id === CUSTOM_MODEL) onPick(model, true)
          else onPick(id, false)
        }}
      >
        {[
          ...(known || custom
            ? []
            : [
                <option key={model} value={model}>
                  {`${model} (unsupported — pick a listed model)`}
                </option>,
              ]),
          ...spec.models.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          )),
          ...(spec.allowCustomModel
            ? [
                <option key={CUSTOM_MODEL} value={CUSTOM_MODEL}>
                  Custom model…
                </option>,
              ]
            : []),
        ]}
      </Select>
      {spec.allowCustomModel && custom ? (
        <TextField
          label="Custom model"
          value={model}
          placeholder={spec.defaultModel}
          disabled={disabled}
          sx={sx}
          onChange={(event) => onPick(event.currentTarget.value, true)}
        />
      ) : null}
    </>
  )
}
