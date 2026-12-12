import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import TextField from "@shpaw415/mui-lite/TextField"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useState } from "react"
import { api, type TeamKeyState } from "../api"
import Stack from "../stack"
import {
  embedSupportsCustomVlm,
  type VikingEmbedSpec,
} from "../viking-embed-catalog"
import {
  chatModelsForProvider,
  chatProviderIds,
  type OpencodeChatModel,
} from "./TeamChatFields"

export type TeamVikingFieldsProps = {
  embedProviders: VikingEmbedSpec[]
  supportedVlmProviders: string[]
  values: Record<string, string>
  secrets?: Record<string, boolean>
  keys?: TeamKeyState[]
  onChange: (field: string, value: string) => void
}

export function TeamVikingFields({
  embedProviders,
  supportedVlmProviders,
  values,
  secrets,
  keys = [],
  onChange,
}: TeamVikingFieldsProps) {
  const [models, setModels] = useState<OpencodeChatModel[] | null>(null)
  const [modelsError, setModelsError] = useState("")

  const embedProvider = values.embedProvider ?? ""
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

  useEffect(() => {
    if (!spec || vlmSource !== "opencode" || models !== null) return
    let alive = true
    setModelsError("")
    void api<{ models?: OpencodeChatModel[] }>("/api/models")
      .then((body) => {
        if (alive) {
          setModels(
            (body.models ?? []).filter(
              (item) =>
                item.providerID &&
                item.modelID &&
                supportedVlmProviders.includes(item.providerID),
            ),
          )
        }
      })
      .catch((caught: unknown) => {
        if (alive) {
          setModels([])
          setModelsError(
            caught instanceof Error ? caught.message : "model list failed",
          )
        }
      })
    return () => {
      alive = false
    }
  }, [spec, vlmSource, models, supportedVlmProviders])

  if (embedProviders.length === 0) {
    return (
      <Typography variant="caption" color="error">
        Provider catalog unavailable — the control plane is older than this
        dashboard. Update it before editing these settings.
      </Typography>
    )
  }

  const sharedVaultKey =
    spec?.vaultSlug &&
    keys.some((row) => row.slug === spec.vaultSlug && row.hasKey)
  const keyStored = Boolean(secrets?.apiKey)
  const loaded = models !== null
  const supportedModels = models ?? []
  const providerIds = chatProviderIds(supportedModels)
  const providerModels = chatModelsForProvider(supportedModels, vlmProvider)
  const vlmProviderKnown =
    vlmProvider === "" || providerIds.includes(vlmProvider)
  const vlmModelKnown =
    vlmModel === "" || providerModels.some((item) => item.modelID === vlmModel)

  function pickEmbedProvider(id: string) {
    const next = embedProviders.find((entry) => entry.id === id)
    onChange("embedProvider", id)
    if (!next) {
      onChange("embedAccountId", "")
      onChange("baseURL", "")
      onChange("embedModel", "")
      onChange("embedDimension", "")
      onChange("vlmSource", "")
      onChange("vlmProvider", "")
      onChange("vlmModel", "")
      return
    }
    onChange("embedDimension", String(next.defaultDimension))
    if (next.baseMode === "hidden") onChange("baseURL", "")
    if (next.accountMode === "hidden") onChange("embedAccountId", "")
    const knownExample = embedProviders.some((entry) =>
      entry.exampleModels.includes(values.embedModel ?? ""),
    )
    if (knownExample && !next.exampleModels.includes(values.embedModel ?? "")) {
      onChange("embedModel", "")
    }
    if (!embedSupportsCustomVlm(next.id)) {
      onChange("vlmSource", "opencode")
    } else if (!values.vlmSource) {
      onChange("vlmSource", "custom")
    }
  }

  function pickVlmSource(nextSource: string) {
    const normalized = nextSource === "opencode" ? "opencode" : "custom"
    onChange("vlmSource", normalized)
    if (normalized === "custom") onChange("vlmProvider", "")
  }

  function pickVlmProvider(id: string) {
    onChange("vlmProvider", id)
    onChange(
      "vlmModel",
      chatModelsForProvider(supportedModels, id)[0]?.modelID ?? "",
    )
  }

  return (
    <Stack spacing={1} sx={{ mt: 0.5 }}>
      <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ rowGap: 1 }}>
        <Select
          name="team-viking-embed-provider"
          label="Embedding provider"
          value={embedProvider}
          sx={{ width: 240 }}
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
        {spec && spec.accountMode !== "hidden" ? (
          <TextField
            label="Cloudflare account ID"
            value={values.embedAccountId ?? ""}
            placeholder={
              sharedVaultKey
                ? "(from shared Cloudflare key — optional override)"
                : "1234…abcdef"
            }
            sx={{ width: 260 }}
            onChange={(event) =>
              onChange("embedAccountId", event.currentTarget.value)
            }
          />
        ) : null}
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
            sx={{ width: 260 }}
            onChange={(event) => onChange("baseURL", event.currentTarget.value)}
          />
        ) : null}
        {spec && spec.keyMode !== "hidden" ? (
          <TextField
            label="API key"
            type="password"
            value={values.apiKey ?? ""}
            placeholder={
              keyStored
                ? "(stored — leave blank to keep)"
                : sharedVaultKey
                  ? "(using shared key — optional override)"
                  : "(not set)"
            }
            sx={{ width: 260 }}
            onChange={(event) => onChange("apiKey", event.currentTarget.value)}
          />
        ) : null}
        {spec ? (
          <>
            <TextField
              label="Embed model"
              value={values.embedModel ?? ""}
              placeholder={spec.exampleModels[0] ?? "text-embedding-3-small"}
              sx={{ width: 240 }}
              onChange={(event) =>
                onChange("embedModel", event.currentTarget.value)
              }
            />
            <TextField
              label="Embed dimension"
              type="number"
              value={values.embedDimension ?? ""}
              placeholder={String(spec.defaultDimension)}
              sx={{ width: 150 }}
              onChange={(event) =>
                onChange("embedDimension", event.currentTarget.value)
              }
            />
          </>
        ) : null}
      </Stack>
      {spec ? (
        <Stack spacing={0.5}>
          <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ rowGap: 1 }}>
            <Select
              name="team-viking-vlm-source"
              label="VLM source"
              value={vlmSource}
              sx={{ width: 240 }}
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
              <TextField
                label="VLM model"
                value={vlmModel}
                sx={{ width: 260 }}
                onChange={(event) =>
                  onChange("vlmModel", event.currentTarget.value)
                }
              />
            ) : (
              <>
                <Select
                  name="team-viking-vlm-provider"
                  label="OpenCode provider"
                  value={vlmProvider}
                  sx={{ width: 220 }}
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
                  sx={{ width: 240 }}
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
                  onClick={() => setModels(null)}
                >
                  Reload list
                </Button>
              </>
            )}
          </Stack>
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
