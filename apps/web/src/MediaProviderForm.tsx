import { providerText } from "./provider-copy"
import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { MediaEndpoint } from "./MediaEndpoint"
import Select from "@shpaw415/mui-lite/Select"
import { type ReactNode, useState } from "react"
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import { type Editor, ProviderEditor, useProviderDraft } from "./ProviderEditor"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "./InventoryPicker"
import { CatalogFields, providerRequirements, useCredentialLock } from "./ProviderFields"
import {
  type ProviderFieldKey,
  type PublicCatalogSpec,
  specForId,
} from "./provider-catalog"
import Stack from "./stack"

export type MediaKind = "image" | "video" | "model3d"
export type MediaProviderFormProps = {
  kind: MediaKind
  icon: ReactNode
  title: string
  description: string
  saveLabel: string
  noun: string
  savedApplied: string
  readOnly?: boolean
}
type Props = Omit<MediaProviderFormProps, "kind"> & {
  kind: MediaKind | "system1"
}
type Setup = {
  providers: PublicCatalogSpec[]
  provider: string
  model: string
  hasKey: boolean
  hasGatewayToken?: boolean
  keySource?: "setup" | "vault" | null
  accountId: string
  gatewayId?: string
  slug?: string
  endpoint?: string
}
type Fields = Partial<Record<ProviderFieldKey, string>>

import { automaticEndpoint, clefAccount, clefUrl, followsClef } from "./clef"

export function composed(id: string, values: Fields, model: string) {
  const account = values.accountId?.trim() ?? ""
  const gateway = values.gatewayId?.trim() ?? ""
  const slug = (values.slug?.trim() || "jev").replace(/^custom-/, "")
  const valid = /^[A-Za-z0-9_-]+$/
  if (!valid.test(account)) return ""
  if (id === "cloudflare-clef")
    return clefUrl(account, model)
  if (id === "cloudflare-jev" && valid.test(gateway) && valid.test(slug))
    return `https://gateway.ai.cloudflare.com/v1/${account}/${gateway}/custom-${slug}/v1/systemone`
  return ""
}

export function MediaProviderForm(props: MediaProviderFormProps) {
  return <DesktopProviderForm {...props} />
}
export function DesktopProviderForm(props: Props) {
  return (
    <ProviderEditor<Setup> path={`/api/${props.kind}`} title={props.title}>
      {(editor) => <DesktopDraft {...props} {...editor} />}
    </ProviderEditor>
  )
}

function DesktopDraft({
  initial,
  shared,
  cancel,
  saved,
  kind,
  icon,
  title,
  description,
  saveLabel,
  noun,
  savedApplied,
  readOnly,
}: Props & Editor<Setup>) {
  const { tr } = useDashboardText()
  const catalog = initial.providers ?? []
  const original = specForId(catalog, initial.provider)
  const [provider, setProvider] = useState(initial.provider || catalog[0]?.id || "")
  const spec = specForId(catalog, provider)
  const same = provider === initial.provider
  const navigation = kind === "system1"
  function fieldsFor(id: string): Fields {
    if (id !== initial.provider) return navigation ? { slug: "jev" } : {}
    return navigation
      ? {
          accountId: initial.accountId,
          gatewayId: initial.gatewayId,
          slug: initial.slug || "jev",
          endpoint: initial.endpoint,
        }
      : { accountId: initial.accountId }
  }
  const [values, setValues] = useState(() => fieldsFor(provider))
  const [model, setModel] = useState(
    (same && initial.model) || spec?.defaultModel || "",
  )
  const managed = shared || readOnly
  const inventory = draftInventory(
    useInventory("personal", kind, provider, !managed && !!spec),
    !managed && credentialsChanged(values, fieldsFor(provider), spec?.fields.map(f => f.key).filter(key =>
      key !== "endpoint" || !followsClef(provider, values.endpoint) || !followsClef(provider, initial.endpoint) || clefAccount(values.endpoint) !== clefAccount(initial.endpoint))),
  )
  const { busy, dirty, error, run } = useProviderDraft({
    provider,
    values,
    model,
  })
  const disabled = busy || managed
  const configured = navigation
    ? Boolean(initial.endpoint)
    : Boolean(initial.hasKey || initial.keySource)
  const path = `/api/${kind}`
  function change(key: ProviderFieldKey, value: string) {
    const next = { ...values, [key]: value }
    if (
      navigation &&
      key !== "endpoint" &&
      automaticEndpoint(provider, values.endpoint)
    )
      next.endpoint = composed(provider, next, model)
    setValues(next)
  }
  const { missing, vaultKey, supplied, stored, fromVault } = providerRequirements(
    spec,
    values,
    model,
    inventory,
    same && !managed ? initial : undefined,
  )
  const vault = useCredentialLock(provider, vaultKey)
  if (!model.trim() && !navigation && !missing.includes("Model"))
    missing.push("Model")
  async function save() {
    const fields = Object.fromEntries(
      spec?.fields.map(({ key }) => [key, values[key]?.trim() ?? ""]) ?? [],
    )
    const result = await api<{ applied?: boolean }>(path, {
      method: "PUT",
      body: JSON.stringify({ provider, model: model.trim(), ...fields }),
    })
    saved(
      result.applied
        ? savedApplied
        : tr("Saved. Desktop application was not confirmed. Start or restart the desktop to apply."),
      !result.applied,
    )
  }
  async function remove() {
    await api(path, { method: "DELETE" })
    saved(tr("Removed the {0} setup.", noun))
  }
  return (
    <ConfigSection
      icon={icon}
      title={title}
      description={description}
      status={
        managed
          ? { label: tr("Team managed") }
          : configured
            ? { label: original?.label ? providerText(original.label, tr) : tr("Configured"), color: "success" }
            : { label: tr("Not set") }
      }
    >
      <div className="ob-provider-form">
        {managed ? (
          <Alert severity="info">
            {tr("Managed by your admin. Team settings override personal {0} settings. The saved values below may differ from the active setup.", noun)}
          </Alert>
        ) : null}
        <Select
          name={`${kind}-provider`}
          label={tr("Provider")}
          disabled={disabled || !catalog.length}
          value={provider}
          onSelect={(id) => {
            if (id === provider) return
            const next = specForId(catalog, id)
            setProvider(id)
            setModel(
              (id === initial.provider && initial.model) ||
                next?.defaultModel ||
                "",
            )
            setValues(fieldsFor(id))
          }}
        >
          {[
          ...(provider && !spec ? [<option key={provider} value={provider}>{provider}{tr(" (unsupported)")}</option>] : []),
          ...catalog.map((item) => (
            <option key={item.id} value={item.id}>
              {providerText(item.label, tr)}
            </option>
          ))]}
        </Select>
        {!spec && <Alert severity="warning">{catalog.length ? tr("Choose a supported provider.") : tr("Provider catalog unavailable.")}</Alert>}
        {spec && (
          <>
            <div data-ob-ui-protected="true">
            <CatalogFields
              spec={spec}
              values={values}
              disabled={disabled}
              lockField={(key) =>
                fromVault && vault.locked &&
                key !== "endpoint" &&
                (supplied(key) ||
                  (same &&
                    (key === "accountId" ||
                      key === "gatewayId" ||
                      key === "slug") &&
                    !!initial[key]))
              }
              credentialLock={vaultKey ? vault : undefined}
              onChange={change}
              secretStored={(key) =>
                key === "gatewayToken" ? same && Boolean(initial.hasGatewayToken) : stored
              }
            />
            </div>
            {navigation &&
              composed(provider, values, model) &&
              values.endpoint !== composed(provider, values, model) &&
              !managed && (
                <Button
                  disabled={busy}
                  data-ob-ui-protected="true"
                  onClick={() => change("endpoint", composed(provider, values, model))}
                >
                  {tr("Use generated endpoint")}
                </Button>
              )}
            <InventoryPicker
              key={provider}
              inventory={inventory}
              label={tr("Model")}
              options={spec.models}
              allowCustom={spec.allowCustomModel}
              disabled={disabled}
              value={model}
              onChange={next => {
                setModel(next)
                if (followsClef(provider, values.endpoint))
                  change("endpoint", clefUrl(values.accountId || clefAccount(values.endpoint), next))
              }}
            />
            {(kind === "image" || kind === "model3d") && (
              <MediaEndpoint provider={provider} model={model} accountId={values.accountId} vaulted={inventory.hasAccountId} />
            )}
          </>
        )}
        {error && <Alert severity="error">{error}</Alert>}
        {!managed && (
          <>
            {missing.length > 0 && (
              <small>{tr("Required: ")}{missing.map((label) => providerText(label, tr)).join(", ")}</small>
            )}
            <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
              <Button
                variant="contained"
                disabled={busy || !spec || missing.length > 0}
                onClick={() => void run(save)}
              >
                {saveLabel}
              </Button>
              {dirty && (
                <Button disabled={busy} onClick={cancel}>
                  {tr("Cancel")}
                </Button>
              )}
              {configured && (
                <Button
                  color="error"
                  disabled={busy || dirty}
                  onClick={() => {
                    if (window.confirm(tr("Remove the saved {0} provider?", noun)))
                      void run(remove)
                  }}
                >
                  {tr("Remove")}
                </Button>
              )}
            </Stack>
          </>
        )}
      </div>
    </ConfigSection>
  )
}
