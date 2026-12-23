import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { retiredChatModel } from "../../../../packages/ai/src/model-lifecycle"
import { useChatModelList } from "../chat-model-list"
import Stack from "../stack"

export type TeamChatFieldsProps = {
  // The `chat` overlay draft (flat provider/model fields).
  values: Record<string, string>
  onChange: (field: string, value: string) => void
}

export type OpencodeChatModel = {
  providerID: string
  modelID: string
  name?: string
  deprecated?: boolean
}

/** Connected OpenCode provider ids, in the order /api/models returns them. */
export function chatProviderIds(
  models: readonly OpencodeChatModel[],
): string[] {
  return [...new Set(models.map((model) => model.providerID))]
}

/** The models one OpenCode provider offers — the model list follows it. */
export function chatModelsForProvider(
  models: readonly OpencodeChatModel[],
  providerID: string,
): OpencodeChatModel[] {
  return models.filter((model) => model.providerID === providerID)
}

// Refresh only the choices. The parent owns the overlay draft.
export function TeamChatFields({ values, onChange }: TeamChatFieldsProps) {
  const providerId = values.provider ?? ""
  const model = values.model ?? ""
  const { models: all, loading, paused, error: modelsError, reload } = useChatModelList(true)
  const loaded = !paused && (!loading || all.length > 0)
  const providerIds = chatProviderIds(all.filter(m => !m.providerID.startsWith("obp-")))
  const providerModels = chatModelsForProvider(all, providerId)
  const providerKnown = providerId === "" || providerIds.includes(providerId)
  const modelKnown =
    model === "" || providerModels.some((item) => item.modelID === model)

  function pickProvider(id: string) {
    if (id === providerId || (id && !providerIds.includes(id))) return
    onChange("provider", id)
    // The previous provider's model id is meaningless under the new one:
    // take its first current model, or leave the selection blank.
    onChange("model", chatModelsForProvider(all, id).find((m) => !m.deprecated)?.modelID ?? "")
  }

  return (
    <Stack spacing={0.5} sx={{ mt: 0.5 }}>
      <div className="ob-provider-form">
        <Select
          name="team-chat-provider"
          label="OpenCode provider"
          value={providerId}
          disabled={!loaded}
          onSelect={pickProvider}
        >
          {[
            <option key="none" value="">
              Not set
            </option>,
            ...(providerKnown
              ? []
              : [
                  <option disabled key={providerId} value={providerId}>
                    {loaded && !modelsError ? `${providerId} (not connected or not shared)` : providerId}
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
          name="team-chat-model"
          label="Model"
          value={model}
          disabled={!loaded || !providerId}
          onSelect={(id: string) => {
            if (!id || providerModels.some((item) => item.modelID === id))
              onChange("model", id)
          }}
        >
          {[
            <option key="none" value="">
              Not set
            </option>,
            ...(modelKnown
              ? []
              : [
                  <option disabled key={model} value={model}>
                    {retiredChatModel(providerId, model) ? `${model} (retired)` : loaded && !modelsError ? `${model} (not in OpenCode setup)` : model}
                  </option>,
                ]),
            ...providerModels.map((item) => (
              <option key={item.modelID} value={item.modelID}>
                {item.name ? `${item.name} (${item.modelID})` : item.modelID}{item.deprecated && " · Deprecated"}
              </option>
            )),
          ]}
        </Select>
        <Button
          variant="text"
          disabled={loading}
          onClick={reload}
        >
          Reload list
        </Button>
      </div>
      {modelsError ? (
        <Alert severity="error">
          Could not load the OpenCode model list ({modelsError}). The selected
          provider and model above are kept.
        </Alert>
      ) : null}
      <Typography variant="caption" color="textSecondary">
        {paused
          ? "Desktop unavailable. Reload list starts it if asleep."
          : !loaded
          ? "Loading your desktop's OpenCode models…"
          : providerIds.length === 0 && !modelsError
            ? "No shared provider is available. Check Shared Keys or synchronize OpenCode credentials, then reload the list."
            : "Team chat uses shared credentials. CLI logins are desktop-only."}
      </Typography>
    </Stack>
  )
}
