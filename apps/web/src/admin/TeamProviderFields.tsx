import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useLayoutEffect, useState } from "react"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "../InventoryPicker"
import { CatalogFields, providerRequirements, useCredentialLock } from "../ProviderFields"
import {
  normalizeModel,
  type PublicCatalogSpec,
  specForId,
} from "../provider-catalog"
import Stack from "../stack"

export type TeamProviderFieldsProps = {
  onValidity?: (part: string, valid: boolean) => void
  section: string
  providers: PublicCatalogSpec[]
  // The section's overlay draft (provider/accountId/apiKey/model/...).
  values: Record<string, string>
  // Per-field stored-secret markers (`secrets[section].fields`).
  secrets?: Record<string, boolean>
  onChange: (field: string, value: string) => void
}

export function Requirements({ missing, part = "provider", onValidity }: {
  missing: string[]
  part?: string
  onValidity?: TeamProviderFieldsProps["onValidity"]
}) {
  const valid = !missing.length
  useLayoutEffect(() => { onValidity?.(part, valid) }, [onValidity, part, valid])
  return valid ? null : <small role="status">Required: {missing.join(", ")}</small>
}

// A single-provider team overlay section (image, video, model3d, system1,
// watchdog) rendered from its catalog: a provider select, then only the
// credential fields and model select that provider takes.
export function TeamProviderFields({
  section,
  providers,
  values,
  secrets,
  onValidity,
  onChange,
}: TeamProviderFieldsProps) {
  const providerId = values.provider ?? ""
  const spec = specForId(providers, providerId)
  const model = spec
    ? normalizeModel(spec, values.model ?? "")
    : (values.model ?? "")
  const [initial] = useState(values)
  const same = providerId === initial.provider
  const inventory = draftInventory(useInventory(
    "team",
    section as "image" | "video" | "model3d" | "system1" | "watchdog",
    providerId,
    !!spec,
  ), credentialsChanged(values, same ? initial : {}, spec?.fields.map(f => f.key) ?? []))

  const { missing, vaultKey, supplied, stored } = providerRequirements(spec, values, model, inventory,
    same ? { hasKey: !!secrets?.apiKey, hasGatewayToken: !!secrets?.gatewayToken } : undefined)
  if (providerId && !spec) missing.push("Supported provider")
  if (spec && section !== "system1" && !model.trim() && !missing.includes("Model")) missing.push("Model")
  const vault = useCredentialLock(providerId, vaultKey, values.apiKey)

  function pickProvider(id: string) {
    if (id === providerId) return
    const next = specForId(providers, id)
    onChange("provider", id)
    const restore = id === initial.provider
    onChange("model", restore ? initial.model ?? "" : next?.defaultModel ?? "")
    for (const key of [
      "accountId",
      "apiKey",
      "gatewayToken",
      "gatewayId",
      "slug",
      "endpoint",
      "baseUrl",
    ]) {
      const value = restore && key !== "apiKey" && key !== "gatewayToken" ? initial[key] ?? "" : ""
      if ((values[key] ?? "") !== value) onChange(key, value)
    }
  }

  const providerKnown =
    providerId === "" || Boolean(specForId(providers, providerId))

  if (providers.length === 0) {
    return (
      <Typography variant="caption" color="error">
        Provider catalog unavailable — the control plane is older than this
        dashboard. Update it before editing these settings.
      </Typography>
    )
  }

  return (
    <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ rowGap: 1 }}>
      <Select
        name={`team-${section}-provider`}
        label="Provider"
        value={providerId}
        sx={{ width: 240 }}
        onSelect={pickProvider}
      >
        {[
          <option key="none" value="">
            Not set
          </option>,
          ...(providerKnown
            ? []
            : [
                <option key={providerId} value={providerId}>
                  {`${providerId} (unsupported)`}
                </option>,
              ]),
          ...providers.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          )),
        ]}
      </Select>
      {spec ? (
        <>
          <CatalogFields
            spec={spec}
            values={values}
            width={240}
            lockField={(key) => vault.locked && (key === "apiKey" || (key === "accountId" && supplied(key) && !values.accountId))}
            onOverride={vault.override}
            secretStored={(key) => key === "apiKey" ? stored : same && !!secrets?.[key]}
            onChange={(key, value) => onChange(key, value)}
          />
          {inventory.source === "vault" && !values.apiKey && (
            <small>Using the team vault key unless overridden.</small>
          )}
          <InventoryPicker
            key={providerId}
            inventory={inventory}
            label="Model"
            options={spec.models}
            value={model}
            allowCustom={spec.allowCustomModel}
            placeholder={spec.defaultModel || "Model id"}
            onChange={(next) => onChange("model", next)}
          />
        </>
      ) : null}
      <Requirements missing={missing} onValidity={onValidity} />
    </Stack>
  )
}
