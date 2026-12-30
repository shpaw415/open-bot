import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api, type Me } from "./api"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import { useMobile } from "./hooks"
import { BackupIcon, DeleteIcon, FactoryIcon, RestoreIcon } from "./icons"
import Stack from "./stack"
import TextField from "./TextField"

type BackupUser = {
  userId: string
  email: string
  files: number
  pluginDbs?: number
}
type BackupSummary = {
  id: string
  startedAt: number
  finishedAt: number
  trigger: string
  label: string | null
  totalBytes: number
  encrypted?: boolean
  hasControlDb: boolean
  hasSharedViking?: boolean
  hasSharedProjects?: boolean
  hasMediaVault?: boolean
  hasWorkspaceMedia?: boolean
  warnings?: string[]
  users: BackupUser[]
}
type RemoteListing = {
  backups: (BackupSummary & { presentLocally: boolean })[]
  unavailable?: number
}
type BackupStatusBody = {
  running: boolean
  lastRunAt: number | null
  lastError: string | null
  lastRemoteError?: string | null
}
type BucketConfig = {
  endpoint: string
  region: string
  provider: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  prefix: string
}
type BackupConfigBody = {
  enabled: boolean
  schedule: string | null
  keepLocal: number
  keepRemote: number
  bucket: BucketConfig | null
  encryptionPassphrase?: string
  encryptionEnabled?: boolean
}
type ListBody = {
  status: BackupStatusBody
  backups: BackupSummary[]
  config: Partial<BackupConfigBody>
  nextRunAt?: number | null
}
type ManifestVolume = { name: string; file: string; bytes: number }
type ManifestPluginDb = { pluginId: string; file: string; bytes: number }
type ManifestSharedProject = {
  slug: string
  volume: string
  file: string
  bytes: number
}
type ManifestBody = {
  manifest: {
    id: string
    startedAt: number
    trigger: string
    label: string | null
    encrypted?: boolean
    controlDb: { bytes: number } | null
    sharedPluginDbs?: ManifestPluginDb[]
    sharedViking?: { volume: string; file: string; bytes: number } | null
    sharedProjects?: ManifestSharedProject[]
    mediaVault?: { file: string; bytes: number } | null
    workspaceMedia?: { file: string; bytes: number } | null
    users: {
      userId: string
      email: string
      volumes: ManifestVolume[]
      pluginDbs?: ManifestPluginDb[]
    }[]
    totalBytes: number
  }
}
type ControlOpBody = {
  id: string
  kind: string
  userId: string | null
  state: "running" | "done" | "failed"
  error: string | null
  detail: string | null
}

const fullExclusions =
  "Full backups include desktops, synced plugin databases, control database, shared OpenViking, shared projects, media vault, and workspace snapshots. Protected secret vault entries and host .env files are excluded."

const desktopExclusions =
  "Desktop backups include your home, packages, personal OpenViking memory, and private synced plugin databases. Account settings, control-plane thread/cron metadata, media vault files, and protected secret vault entries are excluded."

function formatBytes(value: number) {
  if (value >= 1_073_741_824) return `${(value / 1_073_741_824).toFixed(1)} GB`
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1)} MB`
  if (value >= 1_024) return `${(value / 1_024).toFixed(0)} KB`
  return `${value} B`
}

function formatDate(ts: number) {
  return new Date(ts).toLocaleString()
}

function emptyBucket(): BucketConfig {
  return {
    endpoint: "",
    region: "",
    provider: "Other",
    accessKeyId: "",
    secretAccessKey: "",
    bucket: "",
    prefix: "",
  }
}

const SECRET_MASK = "••••••••"

function AdminConfig({
  config,
  nextRunAt,
  lastRunAt,
  onSaved,
}: {
  config: BackupConfigBody
  nextRunAt: number | null
  lastRunAt: number | null
  onSaved: () => void
}) {
  const { tr } = useDashboardText()
  const [form, setForm] = useState(config)
  const [dirty, setDirty] = useState(false)
  const [newPassphrase, setNewPassphrase] = useState("")
  const [clearEncryption, setClearEncryption] = useState(false)
  const [newBucketSecret, setNewBucketSecret] = useState("")
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    error: string | null
  } | null>(null)

  const hasSavedPassphrase = Boolean(
    config.encryptionEnabled && !clearEncryption,
  )
  const hasSavedBucketSecret = Boolean(
    config.bucket?.secretAccessKey && form.bucket,
  )

  // Only sync server config updates when the admin has no unsaved edits.
  useEffect(() => {
    if (!dirty) {
      setForm(config)
      setNewPassphrase("")
      setClearEncryption(false)
      setNewBucketSecret("")
    }
  }, [config, dirty])

  const set = (patch: Partial<BackupConfigBody>) => {
    setDirty(true)
    setForm((prev) => ({ ...prev, ...patch }))
  }
  const setBucket = (patch: Partial<BucketConfig>) => {
    setDirty(true)
    setForm((prev) => ({
      ...prev,
      bucket: { ...(prev.bucket ?? emptyBucket()), ...patch },
    }))
  }

  function resolvedBucketPayload(): BucketConfig | null {
    if (!form.bucket) return null
    return {
      ...form.bucket,
      secretAccessKey: newBucketSecret
        ? newBucketSecret
        : hasSavedBucketSecret
          ? SECRET_MASK
          : "",
    }
  }

  async function save() {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      const encryptionPassphrase = clearEncryption
        ? ""
        : newPassphrase
          ? newPassphrase
          : hasSavedPassphrase
            ? SECRET_MASK
            : ""
      const body = await api<{ config: BackupConfigBody }>(
        "/api/backup/config",
        {
          method: "PUT",
          body: JSON.stringify({
            ...form,
            encryptionPassphrase,
            bucket: resolvedBucketPayload(),
          }),
        },
      )
      setForm(body.config)
      setNewPassphrase("")
      setClearEncryption(false)
      setNewBucketSecret("")
      setDirty(false)
      setSaved(tr("Backup settings saved."))
      onSaved()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("save failed"))
    } finally {
      setBusy(false)
    }
  }

  async function test() {
    setError("")
    setTestResult(null)
    setBusy(true)
    try {
      const result = await api<{ ok: boolean; error: string | null }>(
        "/api/backup/config/test",
        { method: "POST", body: JSON.stringify(resolvedBucketPayload() ?? {}) },
      )
      setTestResult(result)
    } catch (caught) {
      setTestResult({
        ok: false,
        error: caught instanceof Error ? caught.message : tr("test failed"),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfigSection
      icon={<BackupIcon />}
      title={tr("Backup destination, encryption and schedule")}
      description={tr("Scheduled backups include all desktops, synced plugin databases, shared OpenViking, shared projects, media, and the control database. Enable archive encryption before storing backups in a cloud bucket.")}
    >
      <Stack spacing={1.5} data-ob-ui-protected="true">
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {testResult ? (
          testResult.ok ? (
            <Alert severity="success">{tr("Bucket connection works.")}</Alert>
          ) : (
            <Alert severity="error">
              {testResult.error ?? tr("bucket test failed")}
            </Alert>
          )
        ) : null}
        <Alert severity="info">{fullExclusions}</Alert>
        {(lastRunAt || nextRunAt) && (
          <Typography variant="caption" color="textSecondary">
            {lastRunAt ? tr("Last run: {0}", formatDate(lastRunAt)) : ""}
            {lastRunAt && nextRunAt ? " · " : ""}
            {nextRunAt ? tr("Next scheduled run: {0}", formatDate(nextRunAt)) : ""}
          </Typography>
        )}
        <FormControlLabel
          control={
            <CheckBox
              checked={form.enabled}
              onChange={(event) =>
                set({ enabled: event.currentTarget.checked })
              }
            />
          }
          label={tr("Run scheduled backups")}
        />
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label={tr("Schedule (5-field UTC cron)")}
            value={form.schedule ?? ""}
            placeholder="0 4 * * *"
            onChange={(event) => set({ schedule: event.currentTarget.value })}
            sx={{ flex: 1 }}
          />
          <TextField
            label={tr("Keep local (1–100)")}
            type="number"
            min={1}
            max={100}
            value={String(form.keepLocal)}
            onChange={(event) =>
              set({ keepLocal: Number(event.currentTarget.value) })
            }
            sx={{ maxWidth: 160 }}
          />
          <TextField
            label={tr("Keep in bucket (1–1000)")}
            type="number"
            min={1}
            max={1000}
            value={String(form.keepRemote)}
            onChange={(event) =>
              set({ keepRemote: Number(event.currentTarget.value) })
            }
            sx={{ maxWidth: 170 }}
          />
        </Stack>

        <Typography variant="subtitle2">
          {tr("Archive encryption (AES-256-GCM)")}
        </Typography>
        <Stack direction="row" spacing={1} alignItems="center">
          <TextField
            label={tr("Encryption passphrase (8+ chars, recommended)")}
            type="password"
            placeholder={
              hasSavedPassphrase
                ? tr("Configured — leave blank to keep current")
                : tr("Optional passphrase to encrypt archives at rest and in S3")
            }
            value={newPassphrase}
            onChange={(event) => {
              setDirty(true)
              setClearEncryption(false)
              setNewPassphrase(event.currentTarget.value)
            }}
            sx={{ flex: 1 }}
          />
          {hasSavedPassphrase || newPassphrase ? (
            <Button
              variant="text"
              color="error"
              disabled={busy}
              onClick={() => {
                setDirty(true)
                setNewPassphrase("")
                setClearEncryption(true)
              }}
            >
              {tr("Disable")}
            </Button>
          ) : null}
        </Stack>
        <Typography variant="caption" color="textSecondary">
          {tr("Store this passphrase outside open-bot. Encrypted archives cannot be restored on a fresh host without it.")}
        </Typography>

        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="space-between"
        >
          <Typography variant="subtitle2">{tr("S3-compatible bucket")}</Typography>
          {form.bucket ? (
            <Button
              size="small"
              variant="text"
              color="error"
              disabled={busy}
              onClick={() => {
                set({ bucket: null })
                setTestResult(null)
              }}
            >
              {tr("Remove bucket")}
            </Button>
          ) : null}
        </Stack>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label={tr("Endpoint (blank for AWS)")}
            value={form.bucket?.endpoint ?? ""}
            placeholder="https://<account>.r2.cloudflarestorage.com"
            onChange={(event) =>
              setBucket({ endpoint: event.currentTarget.value })
            }
            sx={{ flex: 2, minWidth: 220 }}
          />
          <TextField
            label={tr("Provider")}
            value={form.bucket?.provider ?? "Other"}
            placeholder={tr("Other / AWS / Minio / Wasabi")}
            onChange={(event) =>
              setBucket({ provider: event.currentTarget.value })
            }
            sx={{ flex: 1, minWidth: 180 }}
          />
          <TextField
            label={tr("Region")}
            value={form.bucket?.region ?? ""}
            placeholder="auto"
            onChange={(event) =>
              setBucket({ region: event.currentTarget.value })
            }
            sx={{ flex: 1, minWidth: 140 }}
          />
        </Stack>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label={tr("Access key ID")}
            value={form.bucket?.accessKeyId ?? ""}
            onChange={(event) =>
              setBucket({ accessKeyId: event.currentTarget.value })
            }
            sx={{ flex: 1 }}
          />
          <TextField
            label={tr("Secret access key")}
            type="password"
            placeholder={
              hasSavedBucketSecret
                ? tr("Configured — leave blank to keep current")
                : ""
            }
            value={newBucketSecret}
            onChange={(event) => {
              setDirty(true)
              setNewBucketSecret(event.currentTarget.value)
              if (!form.bucket) setBucket({ secretAccessKey: "" })
            }}
            sx={{ flex: 1 }}
          />
        </Stack>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label={tr("Bucket")}
            value={form.bucket?.bucket ?? ""}
            onChange={(event) =>
              setBucket({ bucket: event.currentTarget.value })
            }
            sx={{ flex: 1 }}
          />
          <TextField
            label={tr("Prefix (optional)")}
            value={form.bucket?.prefix ?? ""}
            onChange={(event) =>
              setBucket({ prefix: event.currentTarget.value })
            }
            sx={{ flex: 1 }}
          />
        </Stack>
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            disabled={busy}
            onClick={() => void save()}
          >
            {tr("Save")}
          </Button>
          <Button
            variant="outlined"
            disabled={busy || !form.bucket?.bucket}
            onClick={() => void test()}
          >
            {tr("Test bucket")}
          </Button>
        </Stack>
      </Stack>
    </ConfigSection>
  )
}

function RestoreDialog({
  backupId,
  me,
  onClose,
  onStarted,
}: {
  backupId: string
  me: Me
  onClose: () => void
  onStarted: (info: {
    kind: "control" | "desktop" | "shared-viking" | "shared-project"
    opIds: string[]
    message?: string
  }) => void
}) {
  const { tr } = useDashboardText()
  const titleId = useId()
  const admin = me.role === "admin"
  const [manifest, setManifest] = useState<ManifestBody["manifest"] | null>(
    null,
  )
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [preBackup, setPreBackup] = useState(true)
  const [confirmText, setConfirmText] = useState("")
  const [password, setPassword] = useState("")
  const [passphrase, setPassphrase] = useState("")
  // Control restore exits the server; desktop safety backups must run separately.
  const [target, setTarget] = useState<string | null>(null)

  const controlDb =
    admin && target === "control" && Boolean(manifest?.controlDb)
  const sharedViking =
    admin && target === "shared-viking" && Boolean(manifest?.sharedViking)
  const sharedProjectSlug =
    admin && target?.startsWith("project:")
      ? target.slice("project:".length)
      : null
  const desktop = manifest?.users.find(
    (user) =>
      user.userId === target &&
      (user.volumes.length > 0 || (user.pluginDbs?.length ?? 0) > 0),
  )

  useEffect(() => {
    api<ManifestBody | { run: { manifest: ManifestBody["manifest"] | null } }>(
      `/api/backup/${encodeURIComponent(backupId)}`,
    )
      .then((body) => {
        const snapshot = "run" in body ? body.run.manifest : body.manifest
        if (!snapshot)
          throw new Error(tr("Backup unavailable. Check its status and try again."))
        const users = snapshot.users.filter(
          (user) => admin || user.userId === me.id,
        )
        setManifest({ ...snapshot, users })
        if (!admin) setTarget(me.id)
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : tr("failed")),
      )
  }, [backupId, admin, me.id])

  async function restore() {
    if (
      !manifest ||
      (!controlDb && !desktop && !sharedViking && !sharedProjectSlug)
    )
      return
    setError("")
    setBusy(true)
    try {
      if (sharedViking) {
        await api("/api/admin/team/viking/restore", {
          method: "POST",
          body: JSON.stringify({
            backupId,
            ...(passphrase.trim() ? { passphrase: passphrase.trim() } : {}),
          }),
        })
        onStarted({
          kind: "shared-viking",
          opIds: [],
          message: tr("Shared OpenViking restored."),
        })
        onClose()
        return
      }
      const body: Record<string, unknown> = {
        backup: !controlDb && !sharedProjectSlug && preBackup,
        controlDb,
        userIds: controlDb || sharedProjectSlug ? [] : [target],
        ...(passphrase.trim() ? { passphrase: passphrase.trim() } : {}),
      }
      if (controlDb) {
        body.confirm = confirmText
        body.password = password
      }
      if (sharedProjectSlug) {
        body.sharedProjectSlug = sharedProjectSlug
      }
      const res = await api<{ opIds?: string[] }>(
        `/api/backup/${encodeURIComponent(backupId)}/restore`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      )
      onStarted({
        kind: controlDb
          ? "control"
          : sharedProjectSlug
            ? "shared-project"
            : "desktop",
        opIds: res.opIds ?? [],
      })
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("restore failed"))
    } finally {
      setBusy(false)
    }
  }

  const canSubmit =
    !busy &&
    Boolean(
      sharedViking ||
        sharedProjectSlug ||
        desktop ||
        (controlDb && confirmText === "RESTORE" && password.length > 0),
    )

  return (
    <AccessibleDialog
      open
      uiProtected
      onClose={onClose}
      aria-labelledby={titleId}
    >
      <DialogTitle id={titleId}>{tr("Restore backup")}</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ mt: 0.5 }}>
          {error ? <Alert severity="error">{error}</Alert> : null}
          {manifest ? (
            <>
              <Typography variant="body2">
                {formatDate(manifest.startedAt)} ·{" "}
                {formatBytes(manifest.totalBytes)}
                {manifest.encrypted ? tr(" · Encrypted") : ""}
                {admin
                  ? tr(" · Choose one target at a time.")
                  : tr(" · Your desktop only")}
              </Typography>
              {manifest.users.map((user) => {
                const items = [
                  ...user.volumes.map((v) => v.file),
                  ...(user.pluginDbs?.length
                    ? [tr("{0} plugin DB(s)", user.pluginDbs.length)]
                    : []),
                ]
                const restorable = items.length > 0
                return (
                  <label
                    key={user.userId}
                    htmlFor={`${titleId}-${user.userId}`}
                  >
                    {admin ? (
                      <input
                        type="radio"
                        id={`${titleId}-${user.userId}`}
                        name={titleId}
                        disabled={busy || !restorable}
                        checked={target === user.userId}
                        onChange={() => setTarget(user.userId)}
                      />
                    ) : null}{" "}
                    {user.email} — {items.join(", ") || tr("No data available")}
                  </label>
                )
              })}
              {admin && manifest.sharedViking ? (
                <label>
                  <input
                    type="radio"
                    name={titleId}
                    disabled={busy}
                    checked={sharedViking}
                    onChange={() => setTarget("shared-viking")}
                  />{" "}
                  {tr("Shared OpenViking memory (")}
                  {formatBytes(manifest.sharedViking.bytes)})
                </label>
              ) : null}
              {admin &&
                (manifest.sharedProjects ?? []).map((proj) => (
                  <label key={proj.slug}>
                    <input
                      type="radio"
                      name={titleId}
                      disabled={busy}
                      checked={sharedProjectSlug === proj.slug}
                      onChange={() => setTarget(`project:${proj.slug}`)}
                    />{" "}
                    {tr("Shared project: ")}{proj.slug} ({formatBytes(proj.bytes)})
                  </label>
                ))}
              {admin && manifest.controlDb ? (
                <label>
                  <input
                    type="radio"
                    name={titleId}
                    disabled={busy}
                    checked={controlDb}
                    onChange={() => setTarget("control")}
                  />{" "}
                  {tr("Control database (all accounts")}
                  {manifest.sharedPluginDbs?.length
                    ? tr(", {0} shared plugin DB(s)", manifest.sharedPluginDbs.length)
                    : ""}
                  {manifest.mediaVault || manifest.workspaceMedia
                    ? tr(", media")
                    : ""}
                  )
                </label>
              ) : null}
              <Alert severity="info">
                {admin ? fullExclusions : desktopExclusions}
              </Alert>
              {manifest.encrypted ? (
                <TextField
                  label={tr("Decryption passphrase (optional override)")}
                  type="password"
                  placeholder={tr("Uses saved backup passphrase if blank")}
                  value={passphrase}
                  disabled={busy}
                  onChange={(event) => setPassphrase(event.currentTarget.value)}
                />
              ) : null}
              {controlDb ? (
                <>
                  <Alert severity="error">
                    {tr("Replaces accounts, sign-in methods, settings, and shared plugin databases for everyone, stops running desktops, and restarts open-bot. Desktop volumes stay unchanged.")}
                  </Alert>
                  <TextField
                    label={tr("Type \"RESTORE\" to confirm")}
                    value={confirmText}
                    disabled={busy}
                    onChange={(event) =>
                      setConfirmText(event.currentTarget.value)
                    }
                  />
                  <TextField
                    label={tr("Your account password")}
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    disabled={busy}
                    onChange={(event) => setPassword(event.currentTarget.value)}
                  />
                </>
              ) : desktop ? (
                <>
                  <Alert severity="warning">
                    {tr("Overwrites the listed desktop volumes and private synced plugin databases. Newer changes will be lost. Running desktops stop and restart. Account settings stay unchanged.")}
                  </Alert>
                  <FormControlLabel
                    control={
                      <CheckBox
                        checked={preBackup}
                        onChange={(event) =>
                          setPreBackup(event.currentTarget.checked)
                        }
                      />
                    }
                    label={tr("Require a desktop backup before restoring")}
                  />
                  {preBackup ? (
                    <Typography variant="caption">
                      {tr("If the backup is busy or fails, the restore stops before overwriting your desktop.")}
                    </Typography>
                  ) : (
                    <Alert severity="error">
                      {tr("No backup will be made before overwriting.")}
                    </Alert>
                  )}
                </>
              ) : sharedViking ? (
                <Alert severity="warning">
                  {tr("Stops shared OpenViking, replaces its volume with the archived snapshot, and restarts it.")}
                </Alert>
              ) : sharedProjectSlug ? (
                <Alert severity="warning">
                  {tr("Replaces the shared project volume")}{" "}
                  <strong>{sharedProjectSlug}</strong>{tr(" with the archived snapshot.")}
                </Alert>
              ) : null}
            </>
          ) : error ? null : (
            <Typography variant="body2" color="textSecondary">
              {tr("Loading…")}
            </Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="text" onClick={onClose}>
          {tr("Cancel")}
        </Button>
        <Button
          variant="contained"
          color="error"
          startIcon={<RestoreIcon />}
          disabled={!canSubmit}
          onClick={() => void restore()}
        >
          {controlDb
            ? tr("Restore database and restart")
            : sharedViking
              ? tr("Restore shared memory")
              : sharedProjectSlug
                ? tr("Restore project")
                : tr("Restore desktop")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function DeleteBackupDialog({
  backupId,
  onClose,
  onConfirm,
}: {
  backupId: string
  onClose: () => void
  onConfirm: () => Promise<void>
}) {
  const { tr } = useDashboardText()
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  return (
    <AccessibleDialog
      open
      uiProtected
      onClose={busy ? undefined : onClose}
      aria-labelledby={titleId}
    >
      <DialogTitle id={titleId}>{tr("Delete backup ")}{backupId}?</DialogTitle>
      <DialogContent>
        <Typography variant="body2">
          {tr("This permanently removes the local archive for all users it covers and requests deletion from the configured S3 bucket.")}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button variant="text" disabled={busy} onClick={onClose}>
          {tr("Cancel")}
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void onConfirm().finally(() => setBusy(false))
          }}
        >
          {tr("Delete backup")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function ResetDesktopDialog({
  me,
  onClose,
  onStarted,
}: {
  me: Me
  onClose: () => void
  onStarted: (opId: string | null) => void
}) {
  const { tr } = useDashboardText()
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [preBackup, setPreBackup] = useState(true)
  const [confirmed, setConfirmed] = useState(false)

  async function reset() {
    setError("")
    setBusy(true)
    try {
      const res = await api<{ opId?: string }>("/api/desktop/reset", {
        method: "POST",
        body: JSON.stringify({ backup: preBackup }),
      })
      onStarted(res.opId ?? null)
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("reset failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccessibleDialog
      open
      uiProtected
      onClose={onClose}
      aria-labelledby={titleId}
    >
      <DialogTitle id={titleId}>{tr("Reset your desktop?")}</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ mt: 0.5 }}>
          {error ? <Alert severity="error">{error}</Alert> : null}
          <Typography variant="body2">
            {tr("This destroys every container and volume of")}{" "}
            <strong>{me.email}</strong>{tr("'s desktop: chat history, installed packages, browser logins, workspace files, private synced plugin databases, and this desktop's memory. Sandboxes and scheduled jobs are removed. Your account stays active.")}
          </Typography>
          <Alert severity="warning">
            {tr("A desktop backup saves your desktop volumes and private synced plugin databases, but excludes media vault files, chat snapshots, and control-plane thread/cron metadata. Save media vault files separately first.")}
          </Alert>
          <FormControlLabel
            control={
              <CheckBox
                checked={preBackup}
                onChange={(event) => setPreBackup(event.currentTarget.checked)}
              />
            }
            label={tr("Require a desktop backup before resetting")}
          />
          {!preBackup ? (
            <Alert severity="error">{tr("No backup will be made before reset.")}</Alert>
          ) : null}
          <FormControlLabel
            control={
              <CheckBox
                checked={confirmed}
                onChange={(event) => setConfirmed(event.currentTarget.checked)}
              />
            }
            label={tr("I understand that this reset cannot be undone.")}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="text" onClick={onClose}>
          {tr("Cancel")}
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={busy || !confirmed}
          onClick={() => void reset()}
        >
          {tr("Reset desktop")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

export function Backup({ me }: { me: Me }) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const admin = me.role === "admin"
  const mobile = useMobile()
  const [data, setData] = useState<ListBody | null>(null)
  const [config, setConfig] = useState<BackupConfigBody | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [label, setLabel] = useState("")
  const [full, setFull] = useState(false)
  const [restoreId, setRestoreId] = useState<string | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [notice, setNotice] = useState("")
  const [activeOps, setActiveOps] = useState<string[]>([])
  const [remote, setRemote] = useState<RemoteListing | null>(null)
  const [remoteBusy, setRemoteBusy] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const activeOpsRef = useRef<string[]>([])
  const opMissesRef = useRef<Map<string, number>>(new Map())
  activeOpsRef.current = activeOps

  const load = useCallback(() => {
    return api<ListBody>("/api/backup")
      .then((body) => {
        setData(body)
        if (admin && body.config) setConfig(body.config as BackupConfigBody)
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : liveText.current.tr("failed")),
      )
  }, [liveText, admin])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (data?.status.running && !pollRef.current) {
      pollRef.current = setInterval(() => void load(), 3000)
    }
    if (!data?.status.running && pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
  }, [data?.status.running, load])

  // Poll tracked restore/reset operation IDs without clobbering newly added ops
  // or dropping tracking on a single transient network/502 error.
  const hasActiveOps = activeOps.length > 0
  useEffect(() => {
    if (!hasActiveOps) return
    let cancelled = false
    const timer = setInterval(async () => {
      const currentIds = [...activeOpsRef.current]
      if (currentIds.length === 0) return
      const finished = new Set<string>()
      for (const opId of currentIds) {
        try {
          const op = await api<ControlOpBody>(
            `/api/reset-ops/${encodeURIComponent(opId)}`,
          )
          if (cancelled) return
          opMissesRef.current.delete(opId)
          if (op.state === "done") {
            finished.add(opId)
            setNotice(tr("Finished: {0}", op.detail ?? (tr.base === "fr" ? "terminé" : "done")))
            void load()
          } else if (op.state === "failed") {
            finished.add(opId)
            setError(op.error ?? tr("operation failed"))
          }
        } catch {
          const misses = (opMissesRef.current.get(opId) ?? 0) + 1
          if (misses >= 3) {
            opMissesRef.current.delete(opId)
            finished.add(opId)
          } else {
            opMissesRef.current.set(opId, misses)
          }
        }
      }
      if (!cancelled && finished.size > 0) {
        setActiveOps((prev) => prev.filter((id) => !finished.has(id)))
      }
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [hasActiveOps, load])

  async function runBackup() {
    setError("")
    setBusy(true)
    try {
      await api("/api/backup/run", {
        method: "POST",
        body: JSON.stringify({ full: admin && full, label: label || null }),
      })
      setLabel("")
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("backup failed"))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string) {
    setError("")
    setBusy(true)
    try {
      await api(`/api/backup/${encodeURIComponent(id)}`, { method: "DELETE" })
      setDeleteId(null)
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("delete failed"))
    } finally {
      setBusy(false)
    }
  }

  async function retryUpload(id: string) {
    setError("")
    setBusy(true)
    try {
      await api(`/api/backup/${encodeURIComponent(id)}/upload`, {
        method: "POST",
      })
      setNotice(tr("Uploaded {0} to bucket.", id))
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("upload failed"))
    } finally {
      setBusy(false)
    }
  }

  async function loadRemote() {
    setError("")
    setRemoteBusy(true)
    try {
      setRemote(await api<RemoteListing>("/api/backup/remote"))
    } catch (caught) {
      setRemote(null)
      setError(
        caught instanceof Error ? caught.message : tr("failed to list bucket"),
      )
    } finally {
      setRemoteBusy(false)
    }
  }

  async function pullRemote(id: string) {
    setError("")
    setRemoteBusy(true)
    try {
      await api(`/api/backup/remote/${encodeURIComponent(id)}/pull`, {
        method: "POST",
      })
      setNotice(tr("Pulled {0} from bucket to local storage.", id))
      await load()
      await loadRemote()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("pull failed"))
    } finally {
      setRemoteBusy(false)
    }
  }

  const backups = data?.backups ?? []
  const status = data?.status

  return (
    <Stack spacing={2}>
      {error ? (
        <Alert severity="error" onClose={() => setError("")}>
          {error}
        </Alert>
      ) : null}
      {notice ? (
        <Alert severity="success" onClose={() => setNotice("")}>
          {notice}
        </Alert>
      ) : null}
      {activeOps.length > 0 ? (
        <Alert severity="info">
          {tr("Restore/reset operation in progress… (")}{activeOps.length}{tr(" active)")}
        </Alert>
      ) : null}
      {status?.lastError ? (
        <Alert severity="warning">{tr("Last backup failed: ")}{status.lastError}</Alert>
      ) : null}
      {status?.lastRemoteError ? (
        <Alert severity="warning">
          {tr("Local backup saved, but remote S3 upload failed:")}{" "}
          {status.lastRemoteError}
        </Alert>
      ) : null}
      <ConfigSection
        icon={<BackupIcon />}
        title={tr("Backups")}
        description={
          admin && full
            ? tr("All desktops, synced plugin databases, shared OpenViking, shared projects, media, and the control database.")
            : tr("Your desktop only: home, packages, personal OpenViking memory, and private synced plugin databases.")
        }
        status={
          status?.running
            ? { label: tr("running…"), color: "warning" }
            : backups.length > 0
              ? { label: tr("{0} kept", backups.length), color: "success" }
              : { label: tr("no backups yet") }
        }
      >
        <Stack spacing={1.5}>
          <Alert severity="info">
            {admin && full ? fullExclusions : desktopExclusions}
          </Alert>
          <Stack direction={mobile ? "column" : "row"} spacing={1}>
            <TextField
              label={tr("Label (optional)")}
              maxLength={80}
              value={label}
              onChange={(event) => setLabel(event.currentTarget.value)}
              sx={{ flex: 1 }}
            />
            <Button
              variant="contained"
              startIcon={<BackupIcon />}
              disabled={busy || Boolean(status?.running)}
              onClick={() => void runBackup()}
            >
              {status?.running
                ? tr("Backup running…")
                : admin && full
                  ? tr("Back up instance")
                  : tr("Back up my desktop")}
            </Button>
          </Stack>
          {admin ? (
            <FormControlLabel
              control={
                <CheckBox
                  checked={full}
                  onChange={(event) => setFull(event.currentTarget.checked)}
                />
              }
              label={tr("Include all users, shared memory/projects, media, and the control-plane database")}
            />
          ) : null}
          {status?.running ? (
            <Typography variant="caption" color="textSecondary">
              {tr("Archives are being streamed to disk")}
              {config?.bucket?.bucket ? tr(" and pushed to the bucket") : ""}{tr(". Large desktops take a few minutes.")}
            </Typography>
          ) : null}
          {backups.length === 0 ? (
            <Typography variant="body2" color="textSecondary">
              {tr("No local backups yet.")}
            </Typography>
          ) : (
            backups.map((backup, index) => (
              <Box key={backup.id}>
                {index > 0 ? <Box sx={{ mt: 1 }} /> : null}
                <Paper variant="outlined" sx={{ p: 1.25 }}>
                  <Stack
                    direction={mobile ? "column" : "row"}
                    spacing={1}
                    alignItems={mobile ? "flex-start" : "center"}
                  >
                    <Stack sx={{ flex: 1, minWidth: 0 }} spacing={0.25}>
                      <Stack
                        direction="row"
                        spacing={1}
                        alignItems="center"
                        flexWrap="wrap"
                      >
                        <Typography variant="body2" className="ob-mono">
                          {backup.id}
                        </Typography>
                        <Chip size="small">{backup.trigger}</Chip>
                        {backup.encrypted ? (
                          <Chip size="small">{tr("encrypted")}</Chip>
                        ) : null}
                        {backup.hasControlDb ? (
                          <Chip size="small">{tr("+control db")}</Chip>
                        ) : null}
                        {backup.hasSharedViking ? (
                          <Chip size="small">{tr("+shared memory")}</Chip>
                        ) : null}
                        {backup.hasSharedProjects ? (
                          <Chip size="small">{tr("+projects")}</Chip>
                        ) : null}
                        {backup.warnings?.length ? (
                          <Chip size="small" color="warning">
                            {backup.warnings.length}{tr(" warning(s)")}
                          </Chip>
                        ) : null}
                      </Stack>
                      <Typography variant="caption" color="textSecondary">
                        {formatDate(backup.startedAt)} ·{" "}
                        {formatBytes(backup.totalBytes)}
                        {backup.label ? ` · ${backup.label}` : ""}
                        {admin && backup.users.length > 0
                          ? ` · ${backup.users.map((u) => u.email).join(", ")}`
                          : ""}
                      </Typography>
                      {backup.warnings?.length ? (
                        <Typography variant="caption" color="warning">
                          {tr("Warnings: ")}{backup.warnings.join("; ")}
                        </Typography>
                      ) : null}
                    </Stack>
                    <Stack direction="row" spacing={1}>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<RestoreIcon />}
                        disabled={busy || Boolean(status?.running)}
                        onClick={() => setRestoreId(backup.id)}
                      >
                        {tr("Restore")}
                      </Button>
                      {admin &&
                      config?.bucket?.bucket &&
                      status?.lastRemoteError ? (
                        <Button
                          size="small"
                          variant="text"
                          disabled={busy}
                          onClick={() => void retryUpload(backup.id)}
                        >
                          {tr("Push to S3")}
                        </Button>
                      ) : null}
                      {admin ? (
                        <Button
                          size="small"
                          variant="text"
                          color="error"
                          startIcon={<DeleteIcon />}
                          disabled={busy}
                          onClick={() => setDeleteId(backup.id)}
                        >
                          {tr("Delete")}
                        </Button>
                      ) : null}
                    </Stack>
                  </Stack>
                </Paper>
              </Box>
            ))
          )}
        </Stack>
      </ConfigSection>
      {admin && config?.bucket?.bucket ? (
        <ConfigSection
          icon={<BackupIcon />}
          title={tr("Remote bucket backups (disaster recovery)")}
          description={tr("List off-site snapshots in your S3 bucket and pull any archive back to local storage for restoration.")}
        >
          <Stack spacing={1.5}>
            <div>
              <Button
                variant="outlined"
                disabled={remoteBusy}
                onClick={() => void loadRemote()}
              >
                {remoteBusy ? tr("Loading bucket…") : tr("List bucket backups")}
              </Button>
            </div>
            {remote?.unavailable ? (
              <Alert severity="warning">
                {tr("Couldn’t read ")}{remote.unavailable}{tr(" backup")}
                {remote.unavailable === 1 ? tr(" manifest") : tr(" manifests")}{tr(". Check the bucket and try again.")}
              </Alert>
            ) : remote?.backups.length === 0 ? (
              <Typography variant="body2" color="textSecondary">
                {tr("No remote backups found in bucket.")}
              </Typography>
            ) : null}
            {remote?.backups.map((item) => (
              <Paper key={item.id} variant="outlined" sx={{ p: 1.25 }}>
                <Stack
                  direction={mobile ? "column" : "row"}
                  spacing={1}
                  alignItems={mobile ? "flex-start" : "center"}
                >
                  <Stack sx={{ flex: 1 }} spacing={0.25}>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <Typography variant="body2" className="ob-mono">
                        {item.id}
                      </Typography>
                      {item.encrypted ? (
                        <Chip size="small">{tr("encrypted")}</Chip>
                      ) : null}
                      {item.hasControlDb ? (
                        <Chip size="small">{tr("+control db")}</Chip>
                      ) : null}
                    </Stack>
                    <Typography variant="caption" color="textSecondary">
                      {formatDate(item.startedAt)} ·{" "}
                      {formatBytes(item.totalBytes)}
                      {item.label ? ` · ${item.label}` : ""}
                    </Typography>
                  </Stack>
                  {item.presentLocally ? (
                    <Chip size="small">{tr("Local copy exists")}</Chip>
                  ) : (
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={remoteBusy}
                      onClick={() => void pullRemote(item.id)}
                    >
                      {tr("Pull to local")}
                    </Button>
                  )}
                </Stack>
              </Paper>
            ))}
          </Stack>
        </ConfigSection>
      ) : null}
      {admin && config ? (
        <AdminConfig
          config={config}
          nextRunAt={data?.nextRunAt ?? null}
          lastRunAt={status?.lastRunAt ?? null}
          onSaved={() => void load()}
        />
      ) : null}
      <ConfigSection
        icon={<FactoryIcon />}
        title={tr("Danger zone · Reset my desktop")}
        description={tr("Start fresh on this desktop only. Your account and other desktops are kept.")}
      >
        <Alert severity="warning">
          {tr("Reset clears your desktop volumes, private synced plugin databases, media vault files, and thread/cron metadata. A pre-reset desktop backup preserves volumes and private plugin databases, but media vault files and control-plane metadata are not recoverable from a desktop backup.")}
        </Alert>
        <Button
          variant="outlined"
          color="error"
          disabled={busy || Boolean(status?.running)}
          onClick={() => setResetOpen(true)}
        >
          {tr("Reset my desktop")}
        </Button>
      </ConfigSection>
      {restoreId ? (
        <RestoreDialog
          backupId={restoreId}
          me={me}
          onClose={() => setRestoreId(null)}
          onStarted={({ kind, opIds, message }) => {
            if (opIds.length > 0) {
              setActiveOps((prev) => Array.from(new Set([...prev, ...opIds])))
            }
            setNotice(
              message ??
                (kind === "control"
                  ? tr("Database restore requested. Expect a server restart.")
                  : kind === "shared-project"
                    ? tr("Shared project restore requested.")
                    : tr("Desktop restore requested.")),
            )
            void load()
          }}
        />
      ) : null}
      {deleteId ? (
        <DeleteBackupDialog
          backupId={deleteId}
          onClose={() => setDeleteId(null)}
          onConfirm={() => remove(deleteId)}
        />
      ) : null}
      {resetOpen ? (
        <ResetDesktopDialog
          me={me}
          onClose={() => setResetOpen(false)}
          onStarted={(opId) => {
            if (opId)
              setActiveOps((prev) => Array.from(new Set([...prev, opId])))
            setNotice(tr("Desktop reset started."))
            void load()
          }}
        />
      ) : null}
    </Stack>
  )
}
