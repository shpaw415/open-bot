import { providerText } from "./provider-copy"
import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useReducer, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import {
  api,
  fetchDesktopVikingRebuildStatus,
  fetchUserVikingProjects,
  rebuildDesktopVikingIndex,
  type UserVikingProjectsBody,
  type VikingEmbeddingMismatch,
  type VikingIndexEmbedding,
  type VikingRebuildStatus,
} from "./api"
import { Chip } from "./chip"
import { useEventStream } from "./hooks"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "./InventoryPicker"
import { MemoryIcon } from "./icons"
import { type Editor, ProviderEditor, useProviderDraft } from "./ProviderEditor"
import { credentialSource, useCredentialLock, validEndpoint } from "./ProviderFields"
import Stack from "./stack"
import TextField from "./TextField"
import { customVlmOptions, savedDimension, VikingEmbeddingFields } from "./VikingEmbeddingFields"
import { VaultOverrideCheckbox } from "./vault-lock"
import {
  embedSupportsCustomVlm,
  VIKING_EMBED_SPECS,
  vikingEmbedSpec,
} from "./viking-embed-catalog"

type VikingForm = {
  baseURL?: string
  hasKey?: boolean
  keySource?: "setup" | "vault" | null
  embedProvider?: string
  embedAccountId?: string
  embedModel?: string
  embedDimension?: number
  vlmModel?: string
  vlmSource?: "custom" | "opencode"
  vlmProvider?: string
  supportedVlmProviders?: string[]
  sharedViking?: boolean
  indexEmbedding?: VikingIndexEmbedding | null
  embeddingMismatch?: VikingEmbeddingMismatch | null
  rebuild?: VikingRebuildStatus
}

type OpencodeModel = {
  providerID: string
  modelID: string
  name?: string
}

type VlmSource = "custom" | "opencode"

const FALLBACK_PROVIDER = "custom-openai-compatible"

export function useVikingOpenCodeModels(enabled: boolean, supported: string[]) {
  const { tr } = useDashboardText()
  const { subscribe, reconnects } = useEventStream(enabled)
  const [revision, reload] = useReducer((n: number) => n + 1, 0)
  const [models, setModels] = useState<OpencodeModel[] | null>(null)
  const [modelsError, setModelsError] = useState("")
  useEffect(() => subscribe(({ type }) => {
    if (type === "models.changed") reload()
  }), [subscribe])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const { signal } = controller
    setModelsError("")
    void api<{ models: OpencodeModel[]; connected?: string[] }>("/api/models", { signal })
      .then(({ models, connected }) => {
        if (!signal.aborted) setModels(models.filter(({ providerID, modelID }) =>
          providerID && modelID && (!connected || connected.includes(providerID)),
        ))
      })
      .catch((caught: unknown) => {
        if (signal.aborted) return
        setModels((previous) => previous ?? [])
        setModelsError(caught instanceof Error ? caught.message : tr("model list failed"))
      })
    return () => controller.abort()
  }, [enabled, revision, reconnects])
  return {
    models: models?.filter((model) => supported.includes(model.providerID)) ?? null,
    modelsError,
    reload,
  }
}

export function VikingModels({
  endpoint,
  isAdmin = false,
}: {
  endpoint: string
  isAdmin?: boolean
}) {
  const { tr } = useDashboardText()
  return (
    <ProviderEditor<VikingForm>
      key={endpoint}
      path={endpoint}
      title={tr("OpenViking models")}
    >
      {(editor) => (
        <VikingDraft {...editor} endpoint={endpoint} isAdmin={isAdmin} />
      )}
    </ProviderEditor>
  )
}

function VikingDraft({
  initial,
  shared,
  saved,
  cancel,
  isAdmin,
  endpoint,
}: Editor<VikingForm> & { isAdmin: boolean; endpoint: string }) {
  const { tr } = useDashboardText()
  const { hasKey, keySource, supportedVlmProviders: supported = [] } = initial
  const savedProvider = initial.embedProvider || FALLBACK_PROVIDER
  const [embedProvider, setEmbedProvider] = useState(savedProvider)
  const [baseURL, setBaseURL] = useState(initial.baseURL ?? "")
  const [apiKey, setApiKey] = useState("")
  const [embedAccountId, setEmbedAccountId] = useState(
    initial.embedAccountId ?? "",
  )
  const [embedModel, setEmbedModel] = useState(initial.embedModel ?? "")
  const [embedDimension, setEmbedDimension] = useState(
    savedDimension(savedProvider, initial),
  )
  const [vlmSource, setVlmSource] = useState<VlmSource>(
    initial.vlmSource ?? "custom",
  )
  const [vlmProvider, setVlmProvider] = useState(initial.vlmProvider ?? "")
  const [vlmModel, setVlmModel] = useState(initial.vlmModel ?? "")
  const { busy, error, dirty, run } = useProviderDraft({
    embedAccountId,
    embedModel,
    embedDimension,
    embedProvider,
    baseURL,
    apiKey,
    vlmSource,
    vlmProvider,
    vlmModel,
  })
  const [requested, setRequested] = useState(false)
  const { models, modelsError, reload } = useVikingOpenCodeModels(
    requested && !shared && vlmSource === "opencode", supported,
  )
  const [sharedInfo, setSharedInfo] = useState<UserVikingProjectsBody | null>(
    null,
  )
  const [indexEmbedding, setIndexEmbedding] =
    useState<VikingIndexEmbedding | null>(initial.indexEmbedding ?? null)
  const [embeddingMismatch, setEmbeddingMismatch] =
    useState<VikingEmbeddingMismatch | null>(initial.embeddingMismatch ?? null)
  const [rebuild, setRebuild] = useState<VikingRebuildStatus | null>(
    initial.rebuild ?? null,
  )
  const [rebuildBusy, setRebuildBusy] = useState(false)
  const [rebuildError, setRebuildError] = useState("")
  const [confirmRebuild, setConfirmRebuild] = useState(false)

  useEffect(() => {
    setIndexEmbedding(initial.indexEmbedding ?? null)
    setEmbeddingMismatch(initial.embeddingMismatch ?? null)
    setRebuild(initial.rebuild ?? null)
  }, [initial.indexEmbedding, initial.embeddingMismatch, initial.rebuild])

  useEffect(() => {
    if (!rebuild?.rebuilding) return
    let alive = true
    const timer = setInterval(() => {
      void fetchDesktopVikingRebuildStatus()
        .then((body) => {
          if (!alive) return
          setRebuild(body.status)
          if (body.indexEmbedding !== undefined) {
            setIndexEmbedding(body.indexEmbedding)
          }
          if (body.embeddingMismatch !== undefined) {
            setEmbeddingMismatch(body.embeddingMismatch)
          }
        })
        .catch(() => {})
    }, 2_000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [rebuild?.rebuilding])

  useEffect(() => {
    if (!initial.sharedViking) {
      setSharedInfo(null)
      return
    }
    let alive = true
    void fetchUserVikingProjects()
      .then((body) => {
        if (alive) setSharedInfo(body)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [initial.sharedViking])

  const spec = vikingEmbedSpec(embedProvider)
  const baseMode = spec?.baseMode ?? "required"
  const keyMode = spec?.keyMode ?? "optional"
  const accountMode = spec?.accountMode ?? "hidden"
  const vlmCustomOk = embedSupportsCustomVlm(embedProvider)
  const sameProvider = embedProvider === savedProvider
  const credentialsDirty = !shared && credentialsChanged(
    { apiKey, baseURL, embedAccountId },
    sameProvider ? { baseURL: initial.baseURL, embedAccountId: initial.embedAccountId } : {},
  )
  const embeddings = draftInventory(
    useInventory("personal", "embedding", embedProvider, !shared), credentialsDirty,
  )
  const vlms = draftInventory(
    useInventory("personal", "vlm", embedProvider, !shared && vlmCustomOk && vlmSource === "custom"),
    credentialsDirty,
  )
  const source = credentialSource(embeddings, !sameProvider ? "none" : keySource === "vault" ? "vault" : hasKey ? "saved" : "none")
  const vaultReady = source === "vault"
  const hasVaultKey = !shared && (embeddings.hasVaultKey || vaultReady)
  const vault = useCredentialLock(embedProvider, hasVaultKey)
  const vaultAccount = vaultReady && embeddings.hasAccountId
  const vaultLocked = vault.locked
  const accountLocked = vaultLocked && (vaultAccount || (sameProvider && !!initial.embedAccountId))

  const supportedModels = models ?? []
  const providerIds = [...new Set(supportedModels.map((m) => m.providerID))]
  const providerModels = supportedModels.filter(
    (model) => model.providerID === vlmProvider,
  )

  function pickEmbedProvider(id: string) {
    if (id === embedProvider) return
    setApiKey("")
    setEmbedAccountId(id === savedProvider ? (initial.embedAccountId ?? "") : "")
    setBaseURL(id === savedProvider ? (initial.baseURL ?? "") : "")
    setEmbedProvider(id)
    const next = vikingEmbedSpec(id)
    if (next) {
      setEmbedDimension(id === savedProvider ? savedDimension(id, initial) : String(next.defaultDimension))
      if (next.baseMode === "hidden") setBaseURL("")
      if (next.accountMode === "hidden") setEmbedAccountId("")
      setEmbedModel(id === savedProvider ? initial.embedModel ?? "" : "")
    }
    if (id === savedProvider && !vlmModel && !vlmProvider) {
      setVlmSource(initial.vlmSource ?? "custom")
      setVlmProvider(initial.vlmProvider ?? "")
      setVlmModel(initial.vlmModel ?? "")
    } else if (vlmSource === "custom") {
      setVlmModel(id === savedProvider && initial.vlmSource !== "opencode" ? initial.vlmModel ?? "" : "")
      setVlmProvider("")
      if (!embedSupportsCustomVlm(id)) setVlmSource("opencode")
    }
  }

  async function save() {
    const body = await api<{
      applied?: boolean
      rebuildRequired?: boolean
      warning?: string
      keySource?: "setup" | "vault" | null
      indexEmbedding?: VikingIndexEmbedding | null
      embeddingMismatch?: VikingEmbeddingMismatch | null
    }>(endpoint, {
      method: "PUT",
      body: JSON.stringify({
        baseURL: baseMode === "hidden" ? "" : baseURL.trim(),
        apiKey: keyMode === "hidden" ? "" : apiKey.trim(),
        embedProvider,
        embedAccountId: accountMode === "hidden" ? "" : embedAccountId.trim(),
        embedModel: embedModel.trim(),
        embedDimension: Number(embedDimension),
        vlmModel,
        vlmSource,
        vlmProvider: vlmSource === "opencode" ? vlmProvider : "",
      }),
    })
    if (body.indexEmbedding !== undefined)
      setIndexEmbedding(body.indexEmbedding)
    setEmbeddingMismatch(body.embeddingMismatch ?? null)
    if (body.rebuildRequired) {
      saved(
        body.warning ||
          tr("Saved, but the existing memory index uses a different embedding model/dimension. Click Rebuild memory index below to re-embed."),
        true,
      )
      return
    }
    saved(
      body.applied
        ? tr("Saved and applied to your running OpenViking instance.")
        : tr("Saved. Restart a running desktop to apply."),
      !body.applied,
    )
  }

  async function startRebuild() {
    setConfirmRebuild(false)
    setRebuildBusy(true)
    setRebuildError("")
    try {
      const body = await rebuildDesktopVikingIndex()
      setRebuild(body.status)
      if (body.indexEmbedding !== undefined) {
        setIndexEmbedding(body.indexEmbedding)
      }
      if (body.embeddingMismatch !== undefined) {
        setEmbeddingMismatch(body.embeddingMismatch)
      }
    } catch (caught) {
      setRebuildError(
        caught instanceof Error
          ? caught.message
          : tr("Could not start memory index rebuild."),
      )
    } finally {
      setRebuildBusy(false)
    }
  }

  const keyKept = source === "saved"
  const missingKey =
    keyMode === "required" && !keyKept && !apiKey.trim() && !vaultReady
  const missing = [
    !spec && "Supported provider",
    missingKey && "API key",
    (!Number.isSafeInteger(Number(embedDimension)) || Number(embedDimension) < 1) && tr("Positive integer dimension"),
    accountMode === "required" && !embedAccountId.trim() && !vaultAccount && "Cloudflare account ID",
    baseMode !== "hidden" && (baseMode === "required" || baseURL.trim()) && !validEndpoint(baseURL) && tr("HTTP or HTTPS base URL"),
    (!embedModel.trim() || embeddings.models.some(m => m.id === embedModel.trim() && m.unsupported)) && "Embed model",
    (!vlmModel.trim() || (vlmSource === "custom" && vlms.models.some(m => m.id === vlmModel.trim() && m.unsupported))) && "VLM model",
    (vlmSource === "opencode" ? !vlmProvider || (supported.length && !supported.includes(vlmProvider)) : !vlmCustomOk) && "OpenCode provider",
  ].filter((label): label is string => typeof label === "string" && !!label)
  const saveDisabled = busy || shared || missing.length > 0 || rebuildBusy || !!rebuild?.rebuilding

  return (
    <div className="ob-provider-form">
      <Typography variant="h6">
        <MemoryIcon fontSize="small" style={{ verticalAlign: "middle" }} />{" "}
        {tr("OpenViking models")}
      </Typography>
      <Typography variant="body2" color="textSecondary">
        {tr("Choose an embedding model for search and a vision model for images. Use the same endpoint or an OpenCode login for vision. Restart a running desktop to apply.")}
      </Typography>
      {shared ? (
        <Alert severity="info">
          {isAdmin
            ? tr("This host is in team mode — edit the shared OpenViking models on the Admin page (Team tab).")
            : tr("Managed by your admin — the team's shared OpenViking models apply to everyone.")}
        </Alert>
      ) : null}
      {sharedInfo?.shared ? (
        <Alert severity="info">
          <Stack spacing={0.5}>
            <Typography variant="body2">
              <strong>{tr("Company Shared OpenViking is active.")}</strong>{tr(" Your personal memories stay private under")}{" "}
              <code>viking://~/memories/</code>{tr(". Company resources live under")}{" "}
              <code>viking://resources/company/</code> (
              {sharedInfo.companyWrite ? tr("read-write") : tr("read-only")}).
            </Typography>
            {sharedInfo.projects.length > 0 ? (
              <Stack
                direction="row"
                spacing={0.75}
                flexWrap="wrap"
                sx={{ rowGap: 0.5 }}
              >
                {sharedInfo.projects.map((p) => (
                  <Chip key={p.id} size="small" variant="outlined">
                    {`${p.name} (${p.archived ? tr("archived · read-only") : p.canWrite ? (tr.base === "fr" && p.role === "editor" ? "éditeur" : p.role) : tr("read-only")})`}
                  </Chip>
                ))}
              </Stack>
            ) : (
              <Typography variant="caption" color="textSecondary">
                {tr("No company projects assigned yet.")}
              </Typography>
            )}
          </Stack>
        </Alert>
      ) : null}
      {embeddingMismatch ? (
        <Alert severity="warning">
          <Stack spacing={0.75}>
            <Typography variant="body2">
              <strong>{tr("Memory index rebuild required:")}</strong>{tr(" the existing index was built with")}{" "}
              <code>{embeddingMismatch.existing.model || tr("unknown model")}</code>{" "}
              ({embeddingMismatch.existing.dimension}{tr(" dimensions), while the configured embedder is")}{" "}
              <code>{embeddingMismatch.expected.model}</code> (
              {embeddingMismatch.expected.dimension}{tr(" dimensions).")}
              {initial.sharedViking
                ? tr(" An admin can rebuild the shared memory index in Admin → Team → Shared OpenViking.")
                : tr(" Documents, memories, and skills stay intact; rebuilding only re-embeds vectors for the configured model.")}
            </Typography>
            {!initial.sharedViking && !dirty ? (
              <Stack direction="row" spacing={1}>
                <Button
                  variant="contained"
                  color="warning"
                  disabled={busy || rebuildBusy || Boolean(rebuild?.rebuilding)}
                  onClick={() => setConfirmRebuild(true)}
                >
                  {rebuild?.rebuilding
                    ? tr("Rebuilding memory index…")
                    : tr("Rebuild memory index")}
                </Button>
              </Stack>
            ) : null}
          </Stack>
        </Alert>
      ) : null}
      {rebuildError ? <Alert severity="error">{rebuildError}</Alert> : null}
      {rebuild?.rebuilding ? (
        <Alert severity="info">
          {tr("Rebuilding memory index (")}{rebuild.phase})…{" "}
          {rebuild.scanned > 0
            ? `${rebuild.rebuilt}/${rebuild.scanned} record(s) re-embedded`
            : tr("Documents and skills are kept intact.")}
        </Alert>
      ) : rebuild?.phase === "error" && rebuild.lastError ? (
        <Alert severity="error">
          {tr("Memory index rebuild failed: ")}{rebuild.lastError}
        </Alert>
      ) : rebuild?.phase === "done" ? (
        <Alert severity={rebuild.failed > 0 ? "warning" : "success"}>
          {tr("Memory index rebuilt (")}{rebuild.rebuilt}{tr(" of ")}{rebuild.scanned}{tr(" record(s) re-embedded")}
          {rebuild.failed > 0 ? tr(", {0} failed", rebuild.failed) : ""}).
          {rebuild.backupKept
            ? tr(" Previous index backup was kept because some records failed.")
            : ""}
        </Alert>
      ) : null}
      {indexEmbedding && !embeddingMismatch ? (
        <Typography variant="caption" color="textSecondary">
          {tr("Active memory index: ")}<code>{indexEmbedding.model || "legacy"}</code> (
          {indexEmbedding.dimension} dimensions)
        </Typography>
      ) : null}
      {error ? <Alert severity="error">{error}</Alert> : null}
      <div inert={busy} style={{ display: "contents" }}>
        <Typography variant="subtitle2">{tr("Embedding")}</Typography>
        <Select
          name="viking-embed-provider"
          label={tr("Embedding provider")}
          value={embedProvider}
          disabled={shared}
          onSelect={pickEmbedProvider}
        >
          {VIKING_EMBED_SPECS.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {providerText(entry.label, tr)}
            </option>
          ))}
        </Select>
        {spec?.note ? (
          <Typography variant="caption" color="textSecondary">
            {spec.note}
          </Typography>
        ) : null}
        {accountMode !== "hidden" ? (
          <div data-ob-ui-protected="true">
            <TextField
              label={
                accountLocked
                  ? tr("Cloudflare account id (from vault)")
                  : tr("Cloudflare account id")
              }
              value={embedAccountId}
              disabled={shared || accountLocked}
              onChange={(event) => setEmbedAccountId(event.currentTarget.value)}
              placeholder="1234…abcdef"
            />
          </div>
        ) : null}
        {baseMode !== "hidden" ? (
          <div data-ob-ui-protected="true">
          <TextField
            label={
              baseMode === "required"
                ? tr("Base URL")
                : tr("Base URL (optional override)")
            }
            value={baseURL}
            disabled={shared}
            onChange={(event) => setBaseURL(event.currentTarget.value)}
            placeholder={
              spec?.defaultBase || "http://host.docker.internal:11434/v1"
            }
          />
          </div>
        ) : null}
        {keyMode !== "hidden" ? (
          <Stack spacing={0.5} data-ob-ui-protected="true">
            <TextField
              label={
                vaultLocked && vaultReady
                  ? tr("Using the vault key")
                  : keyMode === "required"
                    ? keyKept
                      ? tr("API key (blank keeps the saved key)")
                      : tr("API key")
                    : keyKept
                      ? tr("API key — optional (blank keeps the saved key)")
                      : tr("API key — optional")
              }
              type="password"
              value={apiKey}
              disabled={shared || vaultLocked}
              onChange={(event) => setApiKey(event.currentTarget.value)}
              sx={{ flex: 1 }}
            />
            {hasVaultKey ? (
              <VaultOverrideCheckbox
                checked={vault.checked}
                disabled={busy}
                label={keyKept ? tr("Replace the saved override for the vault key") : undefined}
                onChange={(checked) => {
                  vault.setChecked(checked)
                  if (!checked) setApiKey("")
                }}
              />
            ) : null}
          </Stack>
        ) : null}
        <VikingEmbeddingFields
          key={`embedding:${embedProvider}`}
          inventory={embeddings}
          spec={spec}
          initial={{ ...initial, embedProvider: savedProvider }}
          model={embedModel}
          dimension={embedDimension}
          disabled={shared}
          onModel={setEmbedModel}
          onDimension={setEmbedDimension}
        />
        <Typography variant="subtitle2">VLM</Typography>
        <Select
          name="viking-vlm-source"
          label={tr("VLM source")}
          value={vlmSource}
          disabled={shared}
          onSelect={(value) => {
            if (value === vlmSource) return
            const restore = value === (initial.vlmSource ?? "custom") && (value === "opencode" || sameProvider)
            setVlmModel(restore ? initial.vlmModel ?? "" : "")
            setVlmProvider(restore ? initial.vlmProvider ?? "" : "")
            setVlmSource(value === "opencode" ? "opencode" : "custom")
          }}
        >
          {[
            <option key="custom" value="custom" disabled={!vlmCustomOk}>
              {vlmCustomOk
                ? tr("Embedding endpoint (above)")
                : tr("Embedding endpoint (not a VLM endpoint)")}
            </option>,
            <option key="opencode" value="opencode">
              {tr("OpenCode model (desktop setup)")}
            </option>,
          ]}
        </Select>
        {vlmSource === "custom" && !vlmCustomOk ? (
          <Alert severity="info">
            {tr("This embedding provider has no VLM endpoint — pick an OpenCode model for the VLM.")}
          </Alert>
        ) : null}
        {vlmSource === "custom" ? (
          <InventoryPicker
            key={`vlm:${embedProvider}`}
            inventory={vlms}
            options={customVlmOptions(embedProvider)}
            allowCustom
            label={tr("VLM model")}
            value={vlmModel}
            disabled={shared}
            onChange={setVlmModel}
          />
        ) : (
          <>
            {modelsError ? <Alert severity="error">{modelsError}</Alert> : null}
            {!shared && (!requested || models?.length === 0 || modelsError) && (
              <Button
                onClick={() => {
                  if (requested) reload()
                  else setRequested(true)
                }}
              >
                {requested ? tr("Retry") : tr("Load OpenCode models")}{tr(" (wakes a sleeping desktop)")}
              </Button>
            )}
            <Select
              name="viking-vlm-provider"
              label={tr("OpenCode provider")}
              value={vlmProvider}
              disabled={shared || models === null}
              onSelect={(value) => {
                if (value === vlmProvider) return
                setVlmProvider(value)
                setVlmModel(value && initial.vlmSource === "opencode" && value === initial.vlmProvider ? initial.vlmModel ?? "" : "")
              }}
            >
              {[
                <option key="" value="">{tr("Choose a provider")}</option>,
                ...(vlmProvider && !providerIds.includes(vlmProvider)
                  ? [
                      <option key={vlmProvider} value={vlmProvider}>
                        {shared || !models || modelsError
                          ? vlmProvider
                          : tr("{0} (not connected)", vlmProvider)}
                      </option>,
                    ]
                  : []),
                ...providerIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                )),
              ]}
            </Select>
            <Select
              name="viking-vlm-model"
              label={tr("VLM model")}
              value={vlmModel}
              disabled={shared || models === null || !vlmProvider}
              onSelect={setVlmModel}
            >
              {[
                <option key="" value="">{tr("Choose a model")}</option>,
                ...(vlmModel &&
                !providerModels.some((model) => model.modelID === vlmModel)
                  ? [
                      <option key={vlmModel} value={vlmModel}>
                        {shared || !models || modelsError
                          ? vlmModel
                          : tr("{0} (not in OpenCode setup)", vlmModel)}
                      </option>,
                    ]
                  : []),
                ...providerModels.map((model) => (
                  <option key={model.modelID} value={model.modelID}>
                    {model.name
                      ? `${model.name} (${model.modelID})`
                      : model.modelID}
                  </option>
                )),
              ]}
            </Select>
            {shared ? null : (
              <Typography variant="caption" color="textSecondary">
                {requested && models === null
                  ? tr("Loading the desktop's OpenCode models — this starts the desktop if it is asleep.")
                  : tr("Credentials come from the desktop's existing OpenCode login for that provider — nothing to paste. A Codex subscription keeps refreshing through OpenCode.")}
              </Typography>
            )}
          </>
        )}
      </div>
      {shared ? (
        !initial.sharedViking && indexEmbedding && !embeddingMismatch ? (
          <Stack direction="row" spacing={1}>
            <Button
              variant="outlined"
              disabled={busy || rebuildBusy || Boolean(rebuild?.rebuilding)}
              onClick={() => setConfirmRebuild(true)}
            >
              {rebuild?.rebuilding
                ? tr("Rebuilding memory index…")
                : tr("Rebuild memory index")}
            </Button>
          </Stack>
        ) : null
      ) : (
        <Stack direction="row" spacing={1} flexWrap="wrap">
          {!!missing.length && <small role="status">{tr("Required: ")}{missing.map((label) => providerText(label, tr)).join(", ")}</small>}
          <Button
            variant="contained"
            disabled={saveDisabled}
            onClick={() => void run(save)}
            sx={{ alignSelf: "flex-start" }}
          >
            {tr("Save OpenViking models")}
          </Button>
          {dirty && (
            <Button disabled={busy} onClick={cancel}>
              {tr("Cancel")}
            </Button>
          )}
          {!initial.sharedViking && indexEmbedding && !embeddingMismatch && !dirty ? (
            <Button
              variant="outlined"
              disabled={busy || rebuildBusy || Boolean(rebuild?.rebuilding)}
              onClick={() => setConfirmRebuild(true)}
            >
              {rebuild?.rebuilding
                ? tr("Rebuilding memory index…")
                : tr("Rebuild memory index")}
            </Button>
          ) : null}
        </Stack>
      )}
      {confirmRebuild ? (
        <AccessibleDialog open onClose={() => setConfirmRebuild(false)}>
          <DialogTitle>{tr("Rebuild OpenViking memory index?")}</DialogTitle>
          <DialogContent>
            {tr("Your OpenViking container will restart with a fresh vector collection matching the configured embedding model, and re-embed all existing memories, documents, and skills. All stored files stay untouched, and the previous vector index is backed up until the new server boots cleanly.")}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirmRebuild(false)}>{tr("Cancel")}</Button>
            <Button
              variant="contained"
              disabled={rebuildBusy}
              onClick={() => void startRebuild()}
            >
              {tr("Rebuild index")}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      ) : null}
    </div>
  )
}
