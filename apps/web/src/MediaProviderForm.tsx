import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import { type ReactNode, useState } from "react"
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import { type Editor, ProviderEditor, useProviderDraft } from "./ProviderEditor"
import { CatalogFields, CatalogModelSelect } from "./ProviderFields"
import {
  hasField,
  isCustomModel,
  modelFor,
  type ProviderFieldKey,
  type PublicCatalogSpec,
  specForId,
} from "./provider-catalog"
import Stack from "./stack"
import { useVaultOverride } from "./vault-lock"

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

function composed(id: string, values: Fields) {
  const account = values.accountId?.trim() ?? ""
  const gateway = values.gatewayId?.trim() ?? ""
  const slug = (values.slug?.trim() || "jev").replace(/^custom-/, "")
  const valid = /^[A-Za-z0-9_-]+$/
  if (!valid.test(account)) return ""
  if (id === "cloudflare-clef")
    return `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/cloudflare/clef`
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
  const catalog = initial.providers ?? []
  const original = specForId(catalog, initial.provider)
  const [provider, setProvider] = useState(original?.id ?? catalog[0]?.id ?? "")
  const spec = specForId(catalog, provider)
  const same = provider === initial.provider
  const navigation = kind === "system1"
  const [values, setValues] = useState<Fields>(() =>
    navigation
      ? {
          accountId: initial.accountId,
          gatewayId: initial.gatewayId,
          slug: initial.slug || "jev",
          endpoint: initial.endpoint,
        }
      : { accountId: initial.accountId },
  )
  const [model, setModel] = useState(initial.model || spec?.defaultModel || "")
  const [custom, setCustom] = useState(isCustomModel(spec, model))
  const vault = useVaultOverride(same ? initial.keySource : null)
  const { busy, dirty, error, run } = useProviderDraft({
    provider,
    values,
    model,
    custom,
  })
  const managed = shared || readOnly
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
      (!values.endpoint || values.endpoint === composed(provider, values))
    )
      next.endpoint = composed(provider, next)
    setValues(next)
  }
  const missing =
    spec?.fields
      .filter(
        (field) =>
          field.required &&
          !values[field.key]?.trim() &&
          !(
            same &&
            field.key === "apiKey" &&
            (initial.hasKey || initial.keySource === "vault")
          ) &&
          !(vault.locked && field.key !== "endpoint"),
      )
      .map((field) => field.label) ?? []
  if (
    (custom && !model.trim()) ||
    (spec?.models.length && !custom && !modelFor(spec, model))
  )
    missing.push("Model")
  async function save() {
    const fields = Object.fromEntries(
      spec?.fields.map(({ key }) => [key, values[key] ?? ""]) ?? [],
    )
    const result = await api<{ applied?: boolean }>(path, {
      method: "PUT",
      body: JSON.stringify({ provider, model, ...fields }),
    })
    saved(
      result.applied
        ? savedApplied
        : "Saved. Desktop application was not confirmed. Start or restart the desktop to apply.",
      !result.applied,
    )
  }
  async function remove() {
    await api(path, { method: "DELETE" })
    saved(`Removed the ${noun} setup.`)
  }
  return (
    <ConfigSection
      icon={icon}
      title={title}
      description={description}
      status={
        managed
          ? { label: "Team managed" }
          : configured
            ? { label: original?.label ?? "Configured", color: "success" }
            : { label: "Not set" }
      }
    >
      <Stack spacing={1.5}>
        {managed ? (
          <Alert severity="info">
            Managed by your admin. Team settings override personal {noun}{" "}
            settings. The saved values below may differ from the active setup.
          </Alert>
        ) : null}
        <Select
          name={`${kind}-provider`}
          label="Provider"
          disabled={disabled || !catalog.length}
          value={provider}
          onSelect={(id) => {
            if (id === provider) return
            const next = specForId(catalog, id)
            setProvider(id)
            setModel(next?.defaultModel ?? "")
            setCustom(false)
            setValues({
              accountId:
                hasField(next, "accountId") && id === initial.provider
                  ? initial.accountId
                  : "",
              ...(navigation ? { slug: "jev", endpoint: "" } : {}),
            })
          }}
        >
          {catalog.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </Select>
        {spec && (
          <>
            <CatalogFields
              spec={spec}
              values={values}
              disabled={disabled}
              locked={vault.locked}
              onOverride={vault.override}
              onChange={change}
              secretStored={(key) =>
                same &&
                (key === "gatewayToken"
                  ? Boolean(initial.hasGatewayToken)
                  : initial.hasKey)
              }
            />
            {navigation &&
              composed(provider, values) &&
              values.endpoint !== composed(provider, values) &&
              !managed && (
                <Button
                  disabled={busy}
                  onClick={() => change("endpoint", composed(provider, values))}
                >
                  Use generated endpoint
                </Button>
              )}
            <CatalogModelSelect
              name={`${kind}-model`}
              spec={spec}
              disabled={disabled}
              model={model}
              custom={custom}
              onPick={(id, custom) => {
                setModel(id)
                setCustom(custom)
              }}
            />
          </>
        )}
        {error && <Alert severity="error">{error}</Alert>}
        {!managed && (
          <>
            {missing.length > 0 && (
              <small>Required: {missing.join(", ")}</small>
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
                  Cancel
                </Button>
              )}
              {configured && (
                <Button
                  color="error"
                  disabled={busy || dirty}
                  onClick={() => {
                    if (window.confirm(`Remove the saved ${noun} provider?`))
                      void run(remove)
                  }}
                >
                  Remove
                </Button>
              )}
            </Stack>
          </>
        )}
      </Stack>
    </ConfigSection>
  )
}
