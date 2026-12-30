import { localizeField } from "./provider-copy"
import { useDashboardText } from "./dashboard-language"
import { useLayoutEffect, useState } from "react"
import type { useInventory } from "./InventoryPicker"
import {
  modelFor,
  type ProviderFieldKey,
  type PublicCatalogSpec,
} from "./provider-catalog"
import Stack from "./stack"
import TextField from "./TextField"
import { VaultOverrideCheckbox } from "./vault-lock"

type Inventory = ReturnType<typeof useInventory>
export function credentialSource(inventory: Inventory, fallback: Inventory["source"]) {
  return inventory.status === "loading" || (inventory.status === "failed" && inventory.source === "none")
    ? fallback : inventory.source
}

export function useCredentialLock(provider: string, vault: boolean) {
  const [checked, setChecked] = useState(false)
  useLayoutEffect(() => setChecked(false), [provider])
  return { locked: vault && !checked, checked, setChecked }
}

export function validEndpoint(value: string) {
  try {
    const url = new URL(value.trim())
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
  } catch {
    return false
  }
}

import { automaticEndpoint } from "./clef"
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
  const vaultKey = source === "vault" || !!inventory.hasVaultKey
  const supplied = (key: ProviderFieldKey) => {
    if (key === "endpoint" && spec && automaticEndpoint(spec.id, values.endpoint)) return true
    if (key === "gatewayId") return !!inventory.hasGatewayId
    if (key === "apiKey")
      return vaultKey || source === "saved"
    if (key === "accountId") return inventory.hasAccountId && source === "vault"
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
  return { missing, vaultKey, supplied, stored: source === "saved", fromVault: source === "vault" }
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
  credentialLock?: ReturnType<typeof useCredentialLock>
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
  credentialLock,
  hasSavedSecret = false,
  secretStored,
  width,
}: CatalogFieldsProps) {
  const { tr } = useDashboardText()
  const sx = width ? { width } : undefined
  // Inventory can arrive after typing starts. Never submit a hidden draft.
  useLayoutEffect(() => {
    if (credentialLock?.locked && values.apiKey) onChange("apiKey", "")
  }, [credentialLock?.locked, values.apiKey, onChange])
  return (
    <>
      {spec.fields.map((field) => localizeField(field, tr)).map((field) => {
        if (field.key === "endpoint" && automaticEndpoint(spec.id, values.endpoint)) {
          return <small key={field.key} className="ob-endpoint-preview">
            {tr("Automatic endpoint")}{values.endpoint ? <code>{values.endpoint}</code> : <span>{tr("Generated from your Cloudflare settings on save.")}</span>}
          </small>
        }
        const locked = field.key === "apiKey" && credentialLock
          ? credentialLock.locked : lockField?.(field.key) ?? lockAll
        const stored = secretStored?.(field.key) ?? false
        const input = field.secret ? (
          <TextField
            key={field.key}
            label={
              locked
                ? field.key === "apiKey"
                  ? stored || hasSavedSecret ? tr("Using the saved local key") : tr("Using the vault key")
                  : tr("{0} (from vault)", field.label)
                : hasSavedSecret
                  ? tr("{0} (blank keeps the saved key)", field.label)
                  : field.label
            }
            type={locked ? undefined : "password"}
            value={locked ? "" : (values[field.key] ?? "")}
            placeholder={
              locked
                ? "••••••••"
                : stored
                  ? tr("(stored — leave blank to keep)")
                  : secretStored
                    ? tr("(not set)")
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
                ? tr("{0} (from vault)", field.label)
                : field.label
            }
            value={values[field.key] ?? ""}
            placeholder={field.placeholder}
            disabled={disabled || (locked && field.key !== "endpoint")}
            sx={sx}
            onChange={(event) => onChange(field.key, event.currentTarget.value)}
          />
        )
        return field.key === "apiKey" && credentialLock ? (
          <Stack
            key={field.key}
            spacing={0.5}
          >
            {input}
            <VaultOverrideCheckbox
              checked={credentialLock.checked}
              disabled={disabled}
              onChange={credentialLock.setChecked}
            />
          </Stack>
        ) : (
          <span key={field.key} style={{ display: "contents" }}>
            {input}
            {!field.secret && field.hint && <small className="ob-field-hint">{field.hint}</small>}
          </span>
        )
      })}
    </>
  )
}
