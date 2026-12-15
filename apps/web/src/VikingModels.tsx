import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import TextField from "@shpaw415/mui-lite/TextField"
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
import { MemoryIcon } from "./icons"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "./InventoryPicker"
import { type Editor, ProviderEditor, useProviderDraft } from "./ProviderEditor"
import Stack from "./stack"
import { VaultOverrideButton } from "./vault-lock"
import { credentialSource, useCredentialLock, validEndpoint } from "./ProviderFields"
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
        setModelsError(caught instanceof Error ? caught.message : "model list failed")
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
  return (
    <ProviderEditor<VikingForm>
      key={endpoint}
      path={endpoint}
      title="OpenViking models"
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
    String(initial.embedDimension || 1536),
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
  const vault = useCredentialLock(embedProvider, !shared && vaultReady, apiKey)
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
      setEmbedDimension(String(id === savedProvider ? initial.embedDimension || next.defaultDimension : next.defaultDimension))
      if (next.baseMode === "hidden") setBaseURL("")
      if (next.accountMode === "hidden") setEmbedAccountId("")
      setEmbedModel(id === savedProvider ? initial.embedModel ?? "" : "")
    }
    if (vlmSource === "custom") {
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
          "Saved, but the existing memory index uses a different embedding model/dimension. Click Rebuild memory index below to re-embed.",
        true,
      )
      return
    }
    saved(
      body.applied
        ? "Saved and applied to your running OpenViking instance."
        : "Saved. Restart a running desktop to apply.",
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
          : "Could not start memory index rebuild.",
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
    (!Number.isSafeInteger(Number(embedDimension)) || Number(embedDimension) < 1) && "Positive integer dimension",
    accountMode === "required" && !embedAccountId.trim() && !vaultAccount && "Cloudflare account ID",
    baseMode !== "hidden" && (baseMode === "required" || baseURL.trim()) && !validEndpoint(baseURL) && "HTTP or HTTPS base URL",
    (!embedModel.trim() || embeddings.models.some(m => m.id === embedModel.trim() && m.unsupported)) && "Embed model",
    (!vlmModel.trim() || (vlmSource === "custom" && vlms.models.some(m => m.id === vlmModel.trim() && m.unsupported))) && "VLM model",
    (vlmSource === "opencode" ? !vlmProvider || (supported.length && !supported.includes(vlmProvider)) : !vlmCustomOk) && "OpenCode provider",
  ].filter(Boolean)
  const saveDisabled = busy || shared || missing.length > 0 || rebuildBusy || !!rebuild?.rebuilding

  return (
    <Stack spacing={1.5}>
      <Typography variant="h6">
        <MemoryIcon fontSize="small" style={{ verticalAlign: "middle" }} />{" "}
        OpenViking models
      </Typography>
      <Typography variant="body2" color="textSecondary">
        Embedding and VLM models used by this user's OpenViking instance.
        Restart a running desktop to apply. Pick an embedding provider — the
        form shows only the fields that provider needs — and either the same
        custom endpoint for the VLM or a model already connected in OpenCode
        (including a Codex subscription, xAI, or Z.AI) with its existing login.
      </Typography>
      {shared ? (
        <Alert severity="info">
          {isAdmin
            ? "This host is in team mode — edit the shared OpenViking models on the Admin page (Team tab)."
            : "Managed by your admin — the team's shared OpenViking models apply to everyone."}
        </Alert>
      ) : null}
      {sharedInfo?.shared ? (
        <Alert severity="info">
          <Stack spacing={0.5}>
            <Typography variant="body2">
              <strong>Company Shared OpenViking is active.</strong> Your
              personal memories stay private under{" "}
              <code>viking://~/memories/</code>. Company resources live under{" "}
              <code>viking://resources/company/</code> (
              {sharedInfo.companyWrite ? "read-write" : "read-only"}).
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
                    {`${p.name} (${p.archived ? "archived · read-only" : p.canWrite ? p.role : "read-only"})`}
                  </Chip>
                ))}
              </Stack>
            ) : (
              <Typography variant="caption" color="textSecondary">
                No company projects assigned yet.
              </Typography>
            )}
          </Stack>
        </Alert>
      ) : null}
      {embeddingMismatch ? (
        <Alert severity="warning">
          <Stack spacing={0.75}>
            <Typography variant="body2">
              <strong>Memory index rebuild required:</strong> the existing index
              was built with{" "}
              <code>{embeddingMismatch.existing.model || "unknown model"}</code>{" "}
              ({embeddingMismatch.existing.dimension} dimensions), while the
              configured embedder is{" "}
              <code>{embeddingMismatch.expected.model}</code> (
              {embeddingMismatch.expected.dimension} dimensions).
              {initial.sharedViking
                ? " An admin can rebuild the shared memory index in Admin → Team → Shared OpenViking."
                : " Documents, memories, and skills stay intact; rebuilding only re-embeds vectors for the configured model."}
            </Typography>
            {!initial.sharedViking ? (
              <Stack direction="row" spacing={1}>
                <Button
                  variant="contained"
                  color="warning"
                  disabled={busy || rebuildBusy || Boolean(rebuild?.rebuilding)}
                  onClick={() => setConfirmRebuild(true)}
                >
                  {rebuild?.rebuilding
                    ? "Rebuilding memory index…"
                    : "Rebuild memory index"}
                </Button>
              </Stack>
            ) : null}
          </Stack>
        </Alert>
      ) : null}
      {rebuildError ? <Alert severity="error">{rebuildError}</Alert> : null}
      {rebuild?.rebuilding ? (
        <Alert severity="info">
          Rebuilding memory index ({rebuild.phase})…{" "}
          {rebuild.scanned > 0
            ? `${rebuild.rebuilt}/${rebuild.scanned} record(s) re-embedded`
            : "Documents and skills are kept intact."}
        </Alert>
      ) : rebuild?.phase === "error" && rebuild.lastError ? (
        <Alert severity="error">
          Memory index rebuild failed: {rebuild.lastError}
        </Alert>
      ) : rebuild?.phase === "done" ? (
        <Alert severity={rebuild.failed > 0 ? "warning" : "success"}>
          Memory index rebuilt ({rebuild.rebuilt} of {rebuild.scanned} record(s)
          re-embedded
          {rebuild.failed > 0 ? `, ${rebuild.failed} failed` : ""}).
          {rebuild.backupKept
            ? " Previous index backup was kept because some records failed."
            : ""}
        </Alert>
      ) : null}
      {indexEmbedding && !embeddingMismatch ? (
        <Typography variant="caption" color="textSecondary">
          Active memory index: <code>{indexEmbedding.model || "legacy"}</code> (
          {indexEmbedding.dimension} dimensions)
        </Typography>
      ) : null}
      {error ? <Alert severity="error">{error}</Alert> : null}
      <div inert={busy} style={{ display: "contents" }}>
        <Typography variant="subtitle2">Embedding</Typography>
        <Select
          name="viking-embed-provider"
          label="Embedding provider"
          value={embedProvider}
          disabled={shared}
          onSelect={pickEmbedProvider}
        >
          {VIKING_EMBED_SPECS.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </Select>
        {spec?.note ? (
          <Typography variant="caption" color="textSecondary">
            {spec.note}
          </Typography>
        ) : null}
        {accountMode !== "hidden" ? (
          <TextField
            label={
              accountLocked
                ? "Cloudflare account id (from vault)"
                : "Cloudflare account id"
            }
            value={embedAccountId}
            disabled={shared || accountLocked}
            onChange={(event) => setEmbedAccountId(event.currentTarget.value)}
            placeholder="1234…abcdef"
          />
        ) : null}
        {baseMode !== "hidden" ? (
          <TextField
            label={
              baseMode === "required"
                ? "Base URL"
                : "Base URL (optional override)"
            }
            value={baseURL}
            disabled={shared}
            onChange={(event) => setBaseURL(event.currentTarget.value)}
            placeholder={
              spec?.defaultBase || "http://host.docker.internal:11434/v1"
            }
          />
        ) : null}
        {keyMode !== "hidden" ? (
          <Stack direction="row" spacing={1} alignItems="center">
            <TextField
              label={
                vaultLocked
                  ? "Using the vault key"
                  : keyMode === "required"
                    ? keyKept
                      ? "API key (blank keeps the saved key)"
                      : "API key"
                    : keyKept
                      ? "API key — optional (blank keeps the saved key)"
                      : "API key — optional"
              }
              type="password"
              value={apiKey}
              disabled={shared || vaultLocked}
              onChange={(event) => setApiKey(event.currentTarget.value)}
              sx={{ flex: 1 }}
            />
            {vaultLocked ? (
              <VaultOverrideButton onClick={vault.override} />
            ) : null}
          </Stack>
        ) : null}
        <InventoryPicker
          key={`embedding:${embedProvider}`}
          inventory={embeddings}
          options={(spec?.exampleModels ?? []).map((id) => ({ id, label: id }))}
          allowCustom
          label="Embed model"
          value={embedModel}
          disabled={shared}
          onChange={(id) => {
            setEmbedModel(id)
            const hint = embeddings.models.find((model) => model.id === id)?.dimensions
            if (hint && Number.isSafeInteger(hint) && hint > 0) setEmbedDimension(String(hint))
          }}
          placeholder={spec?.exampleModels[0] ?? "text-embedding-3-small"}
        />
        <TextField
          label="Embed dimension"
          type="number"
          value={embedDimension}
          disabled={shared}
          onChange={(event) => setEmbedDimension(event.currentTarget.value)}
        />
        <Typography variant="subtitle2">VLM</Typography>
        <Select
          name="viking-vlm-source"
          label="VLM source"
          value={vlmSource}
          disabled={shared}
          onSelect={(value) => {
            if (value === vlmSource) return
            setVlmModel("")
            setVlmProvider("")
            setVlmSource(value === "opencode" ? "opencode" : "custom")
          }}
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
        {vlmSource === "custom" && !vlmCustomOk ? (
          <Alert severity="info">
            This embedding provider has no VLM endpoint — pick an OpenCode model
            for the VLM.
          </Alert>
        ) : null}
        {vlmSource === "custom" && !credentialsDirty && vlms.status === "failed" && !vlms.models.length ? (
          <Stack spacing={0.5}>
            <TextField
              label="VLM model"
              value={vlmModel}
              disabled={shared}
              onChange={(event) => setVlmModel(event.currentTarget.value)}
            />
            <Button disabled={shared || busy || vlms.loading} onClick={vlms.refresh}>
              Retry VLM inventory
            </Button>
          </Stack>
        ) : vlmSource === "custom" ? (
          <InventoryPicker
            key={`vlm:${embedProvider}`}
            inventory={vlms}
            options={[]}
            allowCustom
            label="VLM model"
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
                {requested ? "Retry" : "Load OpenCode models"} (wakes a sleeping
                desktop)
              </Button>
            )}
            <Select
              name="viking-vlm-provider"
              label="OpenCode provider"
              value={vlmProvider}
              disabled={shared || models === null}
              onSelect={(value) => {
                setVlmProvider(value)
                const first = supportedModels.find(
                  (model) => model.providerID === value,
                )
                setVlmModel(first?.modelID ?? "")
              }}
            >
              {[
                ...(vlmProvider && !providerIds.includes(vlmProvider)
                  ? [
                      <option key={vlmProvider} value={vlmProvider}>
                        {shared || !models || modelsError
                          ? vlmProvider
                          : `${vlmProvider} (not connected)`}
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
              label="VLM model"
              value={vlmModel}
              disabled={shared || models === null || !vlmProvider}
              onSelect={setVlmModel}
            >
              {[
                ...(vlmModel &&
                !providerModels.some((model) => model.modelID === vlmModel)
                  ? [
                      <option key={vlmModel} value={vlmModel}>
                        {shared || !models || modelsError
                          ? vlmModel
                          : `${vlmModel} (not in OpenCode setup)`}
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
                  ? "Loading the desktop's OpenCode models — this starts the desktop if it is asleep."
                  : "Credentials come from the desktop's existing OpenCode login for that provider — nothing to paste. A Codex subscription keeps refreshing through OpenCode."}
              </Typography>
            )}
          </>
        )}
      </div>
      {shared ? (
        !initial.sharedViking && indexEmbedding ? (
          <Stack direction="row" spacing={1}>
            <Button
              variant="outlined"
              disabled={busy || rebuildBusy || Boolean(rebuild?.rebuilding)}
              onClick={() => setConfirmRebuild(true)}
            >
              {rebuild?.rebuilding
                ? "Rebuilding memory index…"
                : "Rebuild memory index"}
            </Button>
          </Stack>
        ) : null
      ) : (
        <Stack direction="row" spacing={1} flexWrap="wrap">
          {!!missing.length && <small role="status">Required: {missing.join(", ")}</small>}
          <Button
            variant="contained"
            disabled={saveDisabled}
            onClick={() => void run(save)}
            sx={{ alignSelf: "flex-start" }}
          >
            Save OpenViking models
          </Button>
          {dirty && (
            <Button disabled={busy} onClick={cancel}>
              Cancel
            </Button>
          )}
          {!initial.sharedViking && indexEmbedding && !dirty ? (
            <Button
              variant="outlined"
              disabled={busy || rebuildBusy || Boolean(rebuild?.rebuilding)}
              onClick={() => setConfirmRebuild(true)}
            >
              {rebuild?.rebuilding
                ? "Rebuilding memory index…"
                : "Rebuild memory index"}
            </Button>
          ) : null}
        </Stack>
      )}
      {confirmRebuild ? (
        <AccessibleDialog open onClose={() => setConfirmRebuild(false)}>
          <DialogTitle>Rebuild OpenViking memory index?</DialogTitle>
          <DialogContent>
            Your OpenViking container will restart with a fresh vector
            collection matching the configured embedding model, and re-embed all
            existing memories, documents, and skills. All stored files stay
            untouched, and the previous vector index is backed up until the new
            server boots cleanly.
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirmRebuild(false)}>Cancel</Button>
            <Button
              variant="contained"
              disabled={rebuildBusy}
              onClick={() => void startRebuild()}
            >
              Rebuild index
            </Button>
          </DialogActions>
        </AccessibleDialog>
      ) : null}
    </Stack>
  )
}
