import { useDashboardText } from "../dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import {
  ApiHttpError,
  type CompanyWritePolicy,
  fetchAdminSharedVikingStatus,
  rebuildAdminSharedViking,
  restartAdminSharedViking,
  type SharedVikingAuthMode,
  type SharedVikingConfig,
  type SharedVikingDeployment,
  type SharedVikingStatus,
  saveTeamAdminConfig,
  type TeamAdminBody,
  testAdminSharedViking,
} from "../api"
import { Chip } from "../chip"
import { useDirtyFlag } from "../dirty-form"
import Stack from "../stack"
import TextField from "../TextField"
import { resetTeamModeCache } from "../team"
import { Actions, Panel, useOperation } from "./TeamSections"

type Props = {
  data: TeamAdminBody
  busy: boolean
  defaultOpen?: boolean
  onDirtyChange?: (dirty: boolean) => void
  onUpdated: (patch: {
    config?: TeamAdminBody["config"]
    secrets?: TeamAdminBody["secrets"]
    sharedVikingStatus?: SharedVikingStatus
  }) => void
}

const DEFAULT_SHARED: SharedVikingConfig = {
  enabled: false,
  deployment: "managed",
  externalUrl: null,
  externalAuthMode: "trusted",
  externalRootKey: null,
  companyWritePolicy: "admin",
  autoRecallProjects: true,
  memoryMb: null,
  cpuCores: null,
}

export function TeamSharedViking({
  data,
  busy: parentBusy,
  defaultOpen = false,
  onDirtyChange,
  onUpdated,
}: Props) {
  const { tr } = useDashboardText()
  const saved = data.config.sharedViking ?? DEFAULT_SHARED
  const hasStoredKey = Boolean(data.secrets?.sharedViking?.hasKey)
  const op = useOperation()
  const [draft, setDraft] = useState<{
    enabled?: boolean
    deployment?: SharedVikingDeployment
    externalUrl?: string
    externalAuthMode?: SharedVikingAuthMode
    externalRootKey?: string
    clearRootKey?: boolean
    companyWritePolicy?: CompanyWritePolicy
    autoRecallProjects?: boolean
    memoryMb?: string
    cpuCores?: string
  }>({})
  const [confirmToggle, setConfirmToggle] = useState<boolean | null>(null)
  const [confirmRebuild, setConfirmRebuild] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    message: string
  } | null>(null)

  const enabled = draft.enabled ?? saved.enabled
  const deployment = draft.deployment ?? saved.deployment
  const externalUrl = draft.externalUrl ?? saved.externalUrl ?? ""
  const externalAuthMode = draft.externalAuthMode ?? saved.externalAuthMode
  const externalRootKey = draft.externalRootKey ?? ""
  const clearRootKey = Boolean(draft.clearRootKey)
  const companyWritePolicy =
    draft.companyWritePolicy ?? saved.companyWritePolicy
  const autoRecallProjects =
    draft.autoRecallProjects ?? saved.autoRecallProjects
  const savedMem = saved.memoryMb !== null ? String(saved.memoryMb) : ""
  const savedCpu = saved.cpuCores !== null ? String(saved.cpuCores) : ""
  const memoryMb = draft.memoryMb ?? savedMem
  const cpuCores = draft.cpuCores ?? savedCpu

  const dirty =
    enabled !== saved.enabled ||
    deployment !== saved.deployment ||
    externalUrl.trim() !== (saved.externalUrl ?? "") ||
    externalAuthMode !== saved.externalAuthMode ||
    externalRootKey.trim() !== "" ||
    clearRootKey ||
    companyWritePolicy !== saved.companyWritePolicy ||
    autoRecallProjects !== saved.autoRecallProjects ||
    memoryMb.trim() !== savedMem ||
    cpuCores.trim() !== savedCpu

  const busy = parentBusy || op.busy
  const team = data.config.mode === "team"
  const liveStatus = data.sharedVikingStatus
  const liveRebuild = liveStatus?.rebuild
  const mismatch = liveStatus?.embeddingMismatch ?? null
  const inProgress = Boolean(liveStatus?.applying || liveRebuild?.rebuilding)
  const onUpdatedRef = useRef(onUpdated)
  onUpdatedRef.current = onUpdated

  useDirtyFlag(dirty || op.busy)
  useEffect(() => {
    onDirtyChange?.(dirty || op.busy)
  }, [dirty, op.busy, onDirtyChange])

  useEffect(() => {
    if (!inProgress) return
    let active = true
    const poll = () => {
      void fetchAdminSharedVikingStatus()
        .then((next) => {
          if (active) onUpdatedRef.current({ sharedVikingStatus: next })
        })
        .catch(() => {})
    }
    const timer = setInterval(poll, 2_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [inProgress])

  function reset() {
    setDraft({})
    setTestResult(null)
    op.clear("shared")
    op.clear("test")
  }

  function buildPatch(): Partial<SharedVikingConfig> {
    const patch: Partial<SharedVikingConfig> = {}
    if (enabled !== saved.enabled) patch.enabled = enabled
    if (deployment !== saved.deployment) patch.deployment = deployment
    if (externalUrl.trim() !== (saved.externalUrl ?? "")) {
      patch.externalUrl = externalUrl.trim() || null
    }
    if (externalAuthMode !== saved.externalAuthMode) {
      patch.externalAuthMode = externalAuthMode
    }
    if (clearRootKey) {
      patch.externalRootKey = null
    } else if (externalRootKey.trim()) {
      patch.externalRootKey = externalRootKey.trim()
    }
    if (companyWritePolicy !== saved.companyWritePolicy) {
      patch.companyWritePolicy = companyWritePolicy
    }
    if (autoRecallProjects !== saved.autoRecallProjects) {
      patch.autoRecallProjects = autoRecallProjects
    }
    if (memoryMb.trim() !== savedMem) {
      const trimmed = memoryMb.trim()
      if (!trimmed) patch.memoryMb = null
      else {
        const parsed = Number(trimmed)
        if (!Number.isInteger(parsed) || parsed < 512 || parsed > 65536) {
          throw new Error(
            tr("Memory limit must be an integer between 512 and 65536 MB."),
          )
        }
        patch.memoryMb = parsed
      }
    }
    if (cpuCores.trim() !== savedCpu) {
      const trimmed = cpuCores.trim()
      if (!trimmed) patch.cpuCores = null
      else {
        const parsed = Number(trimmed)
        if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 64) {
          throw new Error(
            tr("CPU limit must be a number between 0.5 and 64 cores."),
          )
        }
        patch.cpuCores = parsed
      }
    }
    return patch
  }

  async function commitSave() {
    const patch = buildPatch()
    const toggledOff = patch.enabled === false && saved.enabled
    const toggledOn = patch.enabled === true && !saved.enabled
    const updated = await saveTeamAdminConfig({ sharedViking: patch })
    onUpdated({
      config: updated.config,
      secrets: updated.secrets,
      ...(updated.sharedVikingStatus
        ? { sharedVikingStatus: updated.sharedVikingStatus }
        : {}),
    })
    resetTeamModeCache()
    setDraft({})
    setTestResult(null)
    if (updated.sharedVikingError) {
      return {
        warning: true,
        message: tr("Saved, but syncing Shared OpenViking failed: {0}", updated.sharedVikingError),
      }
    }
    if (updated.sharedVikingApplying || updated.applying) {
      if (toggledOn && team) {
        return tr("Shared OpenViking enabled. Starting ob-vk-team and switching idle desktops in the background…")
      }
      if (toggledOff) {
        return tr("Shared OpenViking disabled. Applying changes in the background…")
      }
      return tr("Shared OpenViking settings saved. Applying changes in the background…")
    }
    if (toggledOff) {
      return tr("Shared OpenViking disabled. Existing volumes were kept.")
    }
    if (toggledOn && team) {
      return tr("Shared OpenViking enabled. Idle desktops switch automatically; busy desktops switch on next restart.")
    }
    return tr("Shared OpenViking settings saved.")
  }

  function onSaveClick() {
    if (enabled !== saved.enabled) {
      setConfirmToggle(enabled)
      return
    }
    void op.run("shared", commitSave)
  }

  const runtimeTag = liveRebuild?.rebuilding
    ? tr("Rebuilding index…")
    : liveStatus?.applying
      ? liveStatus.phase === "restarting"
        ? "Restarting…"
        : "Syncing…"
      : mismatch
        ? tr("Rebuild required")
        : liveStatus?.lastError
          ? "Error"
          : saved.enabled && team && saved.deployment === "managed"
            ? liveStatus?.running === true
              ? "Running"
              : liveStatus?.running === false
                ? "Stopped"
                : null
            : null

  const hint = saved.enabled
    ? [
        team ? tr("Active") : tr("Configured (Team mode off)"),
        saved.deployment,
        runtimeTag,
      ]
        .filter(Boolean)
        .join(" · ")
    : tr("Off (per-desktop OpenViking)")

  return (
    <Panel
      title={tr("Shared OpenViking (Company memory)")}
      hint={hint}
      dirty={dirty}
      defaultOpen={defaultOpen}
    >
      <Stack spacing={1}>
        <Typography variant="body2">
          {tr("Run one shared OpenViking server for the whole company in Team mode. Each employee keeps private personal memory and sessions, while sharing company knowledge, shared skills, and role-scoped projects.")}
        </Typography>
        {!team && (
          <Alert severity="info">
            {tr("Shared OpenViking takes effect only while Application mode is set to Team. You can configure it now before switching.")}
          </Alert>
        )}
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <FormControlLabel
            label={tr("Enable shared OpenViking for Team mode")}
            control={
              <CheckBox
                disabled={busy}
                checked={enabled}
                onChange={(e) => {
                  op.clear("shared")
                  setDraft((prev) => ({
                    ...prev,
                    enabled: e.currentTarget.checked,
                  }))
                }}
              />
            }
          />
          {saved.enabled && team && (
            <Chip size="small" color="success">
              {tr("Active")}
            </Chip>
          )}
          {inProgress && (
            <Chip size="small" color="primary">
              {liveRebuild?.rebuilding
                ? tr("Rebuilding index…")
                : liveStatus?.phase === "restarting"
                  ? tr("Restarting…")
                  : tr("Syncing…")}
            </Chip>
          )}
          {!inProgress &&
            saved.enabled &&
            team &&
            saved.deployment === "managed" &&
            liveStatus?.running === true && (
              <Chip size="small" color="success">
                {tr("Running")}
              </Chip>
            )}
          {!inProgress &&
            saved.enabled &&
            team &&
            saved.deployment === "managed" &&
            liveStatus?.running === false && (
              <Chip size="small" color="warning">
                {tr("Stopped")}
              </Chip>
            )}
        </Stack>
        {mismatch && !liveRebuild?.rebuilding && (
          <Alert severity="warning">
            <strong>{tr("Shared memory index rebuild required:")}</strong>{tr(" the existing index was built with")}{" "}
            <code>{mismatch.existing.model || tr("unknown model")}</code> (
            {mismatch.existing.dimension}{tr(" dimensions), while Team OpenViking models now selects ")}<code>{mismatch.expected.model}</code> (
            {mismatch.expected.dimension}{tr(" dimensions). Documents, memories, and skills stay intact; click ")}<strong>{tr("Rebuild memory index")}</strong>{" "}
            {tr("below to re-embed all accounts.")}
          </Alert>
        )}
        {liveRebuild?.rebuilding && (
          <Alert severity="info">
            {tr("Rebuilding shared memory index (")}{liveRebuild.phase})…{" "}
            {liveRebuild.accountsTotal > 0
              ? tr("accounts {0}/{1}", liveRebuild.accountsDone, liveRebuild.accountsTotal)
              : tr("preparing container")}
            {liveRebuild.scanned > 0
              ? tr(" · {0}/{1} record(s) re-embedded", liveRebuild.rebuilt, liveRebuild.scanned)
              : ""}
            {tr(". Status updates automatically.")}
          </Alert>
        )}
        {!liveRebuild?.rebuilding && liveRebuild?.phase === "done" && (
          <Alert severity={liveRebuild.failed > 0 ? "warning" : "success"}>
            {tr("Shared memory index rebuilt across ")}{liveRebuild.accountsDone}{" "}
            {tr("account(s) (")}{liveRebuild.rebuilt}{tr(" of ")}{liveRebuild.scanned}{tr(" record(s) re-embedded")}
            {liveRebuild.failed > 0 ? tr(", {0} failed", liveRebuild.failed) : ""}).
            {liveRebuild.backupKept
              ? tr(" Previous index backup was kept because some records failed.")
              : ""}
          </Alert>
        )}
        {!liveRebuild?.rebuilding &&
          liveRebuild?.phase === "error" &&
          liveRebuild.lastError && (
            <Alert severity="error">
              {tr("Shared memory index rebuild failed: ")}{liveRebuild.lastError}
            </Alert>
          )}
        {!liveRebuild?.rebuilding && liveStatus?.applying && (
          <Alert severity="info">
            {liveStatus.phase === "restarting"
              ? tr("Restarting ob-vk-team in the background… Status updates automatically.")
              : tr("Applying Shared OpenViking container changes in the background… Status updates automatically.")}
          </Alert>
        )}
        {!inProgress && liveStatus?.lastError && (
          <Alert severity="error">
            {tr("Shared OpenViking sync failed: ")}{liveStatus.lastError}
          </Alert>
        )}
        {liveStatus?.indexEmbedding && !mismatch && (
          <Typography variant="caption" color="textSecondary">
            {tr("Active shared index:")}{" "}
            <code>{liveStatus.indexEmbedding.model || "legacy"}</code> (
            {liveStatus.indexEmbedding.dimension} dimensions)
          </Typography>
        )}
        <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ rowGap: 1 }}>
          <Select
            name="shared-viking-deployment"
            label={tr("Deployment")}
            value={deployment}
            disabled={busy}
            sx={{ width: 240 }}
            onSelect={(value: string) =>
              setDraft((prev) => ({
                ...prev,
                deployment: value === "external" ? "external" : "managed",
              }))
            }
          >
            <option value="managed">{tr("Managed container (ob-vk-team)")}</option>
            <option value="external">{tr("External OpenViking server")}</option>
          </Select>
          <Select
            name="shared-viking-company-write"
            label={tr("Company-wide write policy")}
            value={companyWritePolicy}
            disabled={busy}
            sx={{ width: 240 }}
            onSelect={(value: string) =>
              setDraft((prev) => ({
                ...prev,
                companyWritePolicy: value === "all" ? "all" : "admin",
              }))
            }
          >
            <option value="admin">{tr("Admins only")}</option>
            <option value="all">{tr("All employees")}</option>
          </Select>
        </Stack>
        <FormControlLabel
          label={tr("Include accessible/active project context in automatic session recall")}
          control={
            <CheckBox
              disabled={busy}
              checked={autoRecallProjects}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  autoRecallProjects: e.currentTarget.checked,
                }))
              }
            />
          }
        />
        {deployment === "managed" ? (
          <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ rowGap: 1 }}>
            <TextField
              label={tr("Container RAM (MB)")}
              type="number"
              placeholder="3072"
              value={memoryMb}
              disabled={busy}
              sx={{ width: 180 }}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  memoryMb: e.currentTarget.value,
                }))
              }
            />
            <TextField
              label={tr("Container CPU cores")}
              type="number"
              placeholder="2"
              value={cpuCores}
              disabled={busy}
              sx={{ width: 180 }}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  cpuCores: e.currentTarget.value,
                }))
              }
            />
            {saved.enabled && team && (
              <>
                <Button
                  variant="outlined"
                  disabled={busy || dirty || inProgress}
                  onClick={() =>
                    void op.run("shared", async () => {
                      const res = await restartAdminSharedViking()
                      if (res.status) {
                        onUpdated({ sharedVikingStatus: res.status })
                      }
                      if (res.applying) {
                        return tr("Restart started for ob-vk-team. Waiting for container health…")
                      }
                      return res.running
                        ? tr("Shared OpenViking container restarted.")
                        : tr("Restart requested, but container is not running yet.")
                    })
                  }
                >
                  {liveStatus?.applying && liveStatus.phase === "restarting"
                    ? tr("Restarting ob-vk-team…")
                    : tr("Restart ob-vk-team")}
                </Button>
                <Button
                  variant={mismatch ? "contained" : "outlined"}
                  color={mismatch ? "warning" : "primary"}
                  disabled={busy || dirty || inProgress}
                  onClick={() => setConfirmRebuild(true)}
                >
                  {liveRebuild?.rebuilding
                    ? tr("Rebuilding memory index…")
                    : tr("Rebuild memory index")}
                </Button>
              </>
            )}
          </Stack>
        ) : (
          <Stack spacing={1}>
            <Stack
              direction="row"
              spacing={1}
              flexWrap="wrap"
              sx={{ rowGap: 1 }}
            >
              <TextField
                label={tr("External OpenViking URL")}
                placeholder="https://viking.company.internal"
                value={externalUrl}
                disabled={busy}
                sx={{ width: 280 }}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    externalUrl: e.currentTarget.value,
                  }))
                }
              />
              <Select
                name="shared-viking-auth-mode"
                label={tr("Upstream auth mode")}
                value={externalAuthMode}
                disabled={busy}
                sx={{ width: 200 }}
                onSelect={(value: string) =>
                  setDraft((prev) => ({
                    ...prev,
                    externalAuthMode:
                      value === "api_key" ? "api_key" : "trusted",
                  }))
                }
              >
                <option value="trusted">{tr("Trusted gateway mode")}</option>
                <option value="api_key">{tr("API key mode")}</option>
              </Select>
              <TextField
                label={tr("Root API key")}
                type="password"
                placeholder={
                  clearRootKey
                    ? tr("(will be cleared on save)")
                    : hasStoredKey
                      ? tr("(stored — leave blank to keep)")
                      : tr("Required")
                }
                value={externalRootKey}
                disabled={busy}
                sx={{ width: 240 }}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    externalRootKey: e.currentTarget.value,
                    clearRootKey: false,
                  }))
                }
              />
            </Stack>
            <Stack direction="row" spacing={1} flexWrap="wrap">
              <Button
                variant="outlined"
                disabled={busy || !externalUrl.trim()}
                onClick={() =>
                  void op.run("test", async () => {
                    setTestResult(null)
                    try {
                      const res = await testAdminSharedViking({
                        url: externalUrl.trim(),
                        authMode: externalAuthMode,
                        rootKey: externalRootKey.trim() || undefined,
                      })
                      const msg = res.ok
                        ? tr("Connected — health ok, admin API ok{0}.", res.accounts !== null ? tr(" ({0} accounts)", res.accounts) : "")
                        : res.error || tr("Connection test failed.")
                      setTestResult({ ok: res.ok, message: msg })
                      return { message: msg, warning: !res.ok }
                    } catch (error) {
                      const detail =
                        error instanceof ApiHttpError &&
                        error.body &&
                        typeof error.body === "object" &&
                        typeof (error.body as { error?: unknown }).error ===
                          "string"
                          ? (error.body as { error: string }).error
                          : error instanceof Error
                            ? error.message
                            : tr("Connection test failed.")
                      setTestResult({ ok: false, message: detail })
                      throw new Error(detail)
                    }
                  })
                }
              >
                {tr("Test connection")}
              </Button>
              {hasStoredKey && !clearRootKey && (
                <Button
                  variant="text"
                  color="error"
                  disabled={busy}
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      externalRootKey: "",
                      clearRootKey: true,
                    }))
                  }
                >
                  {tr("Clear stored key")}
                </Button>
              )}
            </Stack>
            {testResult ? (
              <Alert severity={testResult.ok ? "success" : "error"}>
                {testResult.message}
              </Alert>
            ) : (
              op.feedback("test")
            )}
          </Stack>
        )}
        <Actions
          label={tr("Save shared OpenViking")}
          busy={busy}
          dirty={dirty}
          cancel={reset}
          save={onSaveClick}
        />
        {op.feedback("shared")}
      </Stack>
      {confirmToggle !== null && (
        <AccessibleDialog open onClose={() => setConfirmToggle(null)}>
          <DialogTitle>
            {confirmToggle
              ? tr("Enable Shared OpenViking?")
              : tr("Disable Shared OpenViking?")}
          </DialogTitle>
          <DialogContent>
            {confirmToggle
              ? tr("All Team desktops will route memory through the shared OpenViking gateway with per-employee private memory and project access control. Idle desktops restart onto the shared endpoint; busy desktops switch on their next restart. Existing per-desktop OpenViking volumes are kept intact.")
              : tr("Desktops will return to individual per-desktop OpenViking containers on their next idle restart. The shared OpenViking volume is kept intact.")}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirmToggle(null)}>{tr("Cancel")}</Button>
            <Button
              variant="contained"
              disabled={busy}
              onClick={() => {
                setConfirmToggle(null)
                void op.run("shared", commitSave)
              }}
            >
              {confirmToggle ? tr("Enable") : tr("Disable")}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
      {confirmRebuild && (
        <AccessibleDialog open onClose={() => setConfirmRebuild(false)}>
          <DialogTitle>{tr("Rebuild shared OpenViking memory index?")}</DialogTitle>
          <DialogContent>
            <code>ob-vk-team</code>{tr(" will restart with a fresh vector collection matching the configured Team embedding model, and re-embed every company and project account. All stored documents, memories, and skills stay intact, and the previous vector index is backed up until the new container boots cleanly.")}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirmRebuild(false)}>{tr("Cancel")}</Button>
            <Button
              variant="contained"
              disabled={busy || inProgress}
              onClick={() => {
                setConfirmRebuild(false)
                void op.run("shared", async () => {
                  const res = await rebuildAdminSharedViking()
                  if (res.status) {
                    onUpdated({ sharedVikingStatus: res.status })
                  }
                  if (res.rebuilding) {
                    return tr("Shared memory index rebuild started in the background…")
                  }
                  return tr("Shared memory index rebuilt ({0} of {1} record(s) re-embedded).", res.rebuild.rebuilt, res.rebuild.scanned)
                })
              }}
            >
              {tr("Rebuild index")}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </Panel>
  )
}
