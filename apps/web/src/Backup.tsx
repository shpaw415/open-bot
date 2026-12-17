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

type BackupUser = { userId: string; email: string; files: number }
type BackupSummary = {
  id: string
  startedAt: number
  finishedAt: number
  trigger: string
  label: string | null
  totalBytes: number
  hasControlDb: boolean
  users: BackupUser[]
}
type BackupStatusBody = {
  running: boolean
  lastRunAt: number | null
  lastError: string | null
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
}
type ListBody = {
  status: BackupStatusBody
  backups: BackupSummary[]
  config: Partial<BackupConfigBody>
}
type ManifestVolume = { name: string; file: string; bytes: number }
type ManifestBody = {
  manifest: {
    id: string
    startedAt: number
    trigger: string
    label: string | null
    controlDb: { bytes: number } | null
    users: { userId: string; email: string; volumes: ManifestVolume[] }[]
    totalBytes: number
  }
}

const exclusions =
  "Backups exclude synced plugin databases and media vault files. Save those separately."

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

function AdminConfig({
  config,
  onSaved,
}: {
  config: BackupConfigBody
  onSaved: () => void
}) {
  const [form, setForm] = useState(config)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    error: string | null
  } | null>(null)
  useEffect(() => setForm(config), [config])

  const set = (patch: Partial<BackupConfigBody>) =>
    setForm((prev) => ({ ...prev, ...patch }))
  const setBucket = (patch: Partial<BucketConfig>) =>
    setForm((prev) => ({
      ...prev,
      bucket: { ...(prev.bucket ?? emptyBucket()), ...patch },
    }))

  async function save() {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      const body = await api<{ config: BackupConfigBody }>(
        "/api/backup/config",
        {
          method: "PUT",
          body: JSON.stringify({
            ...form,
            bucket: form.bucket,
          }),
        },
      )
      setForm(body.config)
      setSaved("Backup settings saved.")
      onSaved()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "save failed")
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
        { method: "POST", body: JSON.stringify(form.bucket ?? {}) },
      )
      setTestResult(result)
    } catch (caught) {
      setTestResult({
        ok: false,
        error: caught instanceof Error ? caught.message : "test failed",
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfigSection
      icon={<BackupIcon />}
      title="Backup destination and schedule"
      description="Scheduled backups include all desktops and the control database. An optional S3-compatible bucket receives every backup. Protect access: archives can contain credentials. Only local copies appear here."
    >
      <Stack spacing={1.5} data-ob-ui-protected="true">
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {testResult ? (
          testResult.ok ? (
            <Alert severity="success">Bucket connection works.</Alert>
          ) : (
            <Alert severity="error">
              {testResult.error ?? "bucket test failed"}
            </Alert>
          )
        ) : null}
        <Alert severity="warning">{exclusions}</Alert>
        <FormControlLabel
          control={
            <CheckBox
              checked={form.enabled}
              onChange={(event) =>
                set({ enabled: event.currentTarget.checked })
              }
            />
          }
          label="Run scheduled backups"
        />
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label="Schedule (5-field UTC cron)"
            value={form.schedule ?? ""}
            placeholder="0 4 * * *"
            onChange={(event) => set({ schedule: event.currentTarget.value })}
            sx={{ flex: 1 }}
          />
          <TextField
            label="Keep local"
            type="number"
            value={String(form.keepLocal)}
            onChange={(event) =>
              set({ keepLocal: Number(event.currentTarget.value) })
            }
            sx={{ maxWidth: 140 }}
          />
          <TextField
            label="Keep in bucket"
            type="number"
            value={String(form.keepRemote)}
            onChange={(event) =>
              set({ keepRemote: Number(event.currentTarget.value) })
            }
            sx={{ maxWidth: 140 }}
          />
        </Stack>
        <Typography variant="subtitle2">S3-compatible bucket</Typography>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label="Endpoint (blank for AWS)"
            value={form.bucket?.endpoint ?? ""}
            placeholder="https://<account>.r2.cloudflarestorage.com"
            onChange={(event) =>
              setBucket({ endpoint: event.currentTarget.value })
            }
            sx={{ flex: 2, minWidth: 220 }}
          />
          <TextField
            label="Provider"
            value={form.bucket?.provider ?? "Other"}
            placeholder="Other / AWS / Minio / Wasabi"
            onChange={(event) =>
              setBucket({ provider: event.currentTarget.value })
            }
            sx={{ flex: 1, minWidth: 180 }}
          />
          <TextField
            label="Region"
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
            label="Access key ID"
            value={form.bucket?.accessKeyId ?? ""}
            onChange={(event) =>
              setBucket({ accessKeyId: event.currentTarget.value })
            }
            sx={{ flex: 1 }}
          />
          <TextField
            label="Secret access key"
            type="password"
            value={form.bucket?.secretAccessKey ?? ""}
            onChange={(event) =>
              setBucket({ secretAccessKey: event.currentTarget.value })
            }
            sx={{ flex: 1 }}
          />
        </Stack>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
          <TextField
            label="Bucket"
            value={form.bucket?.bucket ?? ""}
            onChange={(event) =>
              setBucket({ bucket: event.currentTarget.value })
            }
            sx={{ flex: 1 }}
          />
          <TextField
            label="Prefix (optional)"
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
            Save
          </Button>
          <Button
            variant="outlined"
            disabled={busy || !form.bucket?.bucket}
            onClick={() => void test()}
          >
            Test bucket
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
  onStarted: (controlDb: boolean) => void
}) {
  const titleId = useId()
  const admin = me.role === "admin"
  const [manifest, setManifest] = useState<ManifestBody["manifest"] | null>(
    null,
  )
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [preBackup, setPreBackup] = useState(true)
  // Control restore exits the server; desktop safety backups must run separately.
  const [target, setTarget] = useState<string | null>(null)
  const controlDb =
    admin && target === "control" && Boolean(manifest?.controlDb)
  const desktop = manifest?.users.find(
    (user) => user.userId === target && user.volumes.length,
  )

  useEffect(() => {
    api<ManifestBody | { run: { manifest: ManifestBody["manifest"] | null } }>(
      `/api/backup/${encodeURIComponent(backupId)}`,
    )
      .then((body) => {
        const snapshot = "run" in body ? body.run.manifest : body.manifest
        if (!snapshot)
          throw new Error("Backup unavailable. Check its status and try again.")
        const users = snapshot.users.filter(
          (user) => admin || user.userId === me.id,
        )
        setManifest({ ...snapshot, users })
        if (!admin) setTarget(me.id)
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : "failed"),
      )
  }, [backupId, admin, me.id])

  async function restore() {
    if (!manifest || (!controlDb && !desktop)) return
    setError("")
    setBusy(true)
    try {
      const body = {
        backup: !controlDb && preBackup,
        controlDb,
        userIds: controlDb ? [] : [target],
      }
      await api(`/api/backup/${encodeURIComponent(backupId)}/restore`, {
        method: "POST",
        body: JSON.stringify(body),
      })
      onStarted(controlDb)
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "restore failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccessibleDialog open uiProtected onClose={onClose} aria-labelledby={titleId}>
      <DialogTitle id={titleId}>Restore backup</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ mt: 0.5 }}>
          {error ? <Alert severity="error">{error}</Alert> : null}
          {manifest ? (
            <>
              <Typography variant="body2">
                {formatDate(manifest.startedAt)} ·{" "}
                {formatBytes(manifest.totalBytes)}
                {admin
                  ? " · Choose one target at a time."
                  : " · Your desktop only"}
              </Typography>
              {manifest.users.map((user) => (
                <label key={user.userId} htmlFor={`${titleId}-${user.userId}`}>
                  {admin ? (
                    <input
                      type="radio"
                      id={`${titleId}-${user.userId}`}
                      name={titleId}
                      disabled={busy || !user.volumes.length}
                      checked={target === user.userId}
                      onChange={() => setTarget(user.userId)}
                    />
                  ) : null}
                  {user.email} —{" "}
                  {user.volumes.map((volume) => volume.file).join(", ") ||
                    "No volumes available"}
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
                  />
                  Control database only (all accounts)
                </label>
              ) : null}
              <Alert severity="warning">
                {exclusions} Restoring cannot recover them.
              </Alert>
              {controlDb ? (
                <Alert severity="error">
                  Replaces accounts, sign-in methods and settings for everyone
                  and restarts open-bot. Desktop volumes stay unchanged. No
                  automatic database backup is made.
                </Alert>
              ) : desktop ? (
                <>
                  <Alert severity="warning">
                    Overwrites the listed desktop volumes. Newer changes will be
                    lost. Running desktops stop and restart. Account settings
                    stay unchanged.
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
                    label="Require a desktop backup before restoring"
                  />
                  {preBackup ? (
                    <Typography variant="caption">
                      If the backup is busy or fails, the restore stops before
                      overwriting your desktop.
                    </Typography>
                  ) : (
                    <Alert severity="error">
                      No backup will be made before overwriting.
                    </Alert>
                  )}
                </>
              ) : null}
            </>
          ) : error ? null : (
            <Typography variant="body2" color="textSecondary">
              Loading…
            </Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="text" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          color="error"
          startIcon={<RestoreIcon />}
          disabled={busy || (!controlDb && !desktop)}
          onClick={() => void restore()}
        >
          {controlDb ? "Restore database and restart" : "Restore desktop"}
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
  onStarted: () => void
}) {
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [preBackup, setPreBackup] = useState(true)
  const [confirmed, setConfirmed] = useState(false)

  async function reset() {
    setError("")
    setBusy(true)
    try {
      await api("/api/desktop/reset", {
        method: "POST",
        body: JSON.stringify({ backup: preBackup }),
      })
      onStarted()
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "reset failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccessibleDialog open uiProtected onClose={onClose} aria-labelledby={titleId}>
      <DialogTitle id={titleId}>Reset your desktop?</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ mt: 0.5 }}>
          {error ? <Alert severity="error">{error}</Alert> : null}
          <Typography variant="body2">
            This destroys every container and volume of{" "}
            <strong>{me.email}</strong>'s desktop: chat history, installed
            packages, browser logins, workspace files, and this desktop's
            memory. Sandboxes and scheduled jobs are removed. Your account stays
            active.
          </Typography>
          <Alert severity="error">
            Reset permanently deletes your synced plugin databases and media
            vault files. Even a full backup cannot restore them. Save them
            separately first.
          </Alert>
          <FormControlLabel
            control={
              <CheckBox
                checked={preBackup}
                onChange={(event) => setPreBackup(event.currentTarget.checked)}
              />
            }
            label="Require a desktop backup before resetting"
          />
          {!preBackup ? (
            <Alert severity="error">No backup will be made before reset.</Alert>
          ) : null}
          <FormControlLabel
            control={
              <CheckBox
                checked={confirmed}
                onChange={(event) => setConfirmed(event.currentTarget.checked)}
              />
            }
            label="I understand that this reset cannot be undone."
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="text" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={busy || !confirmed}
          onClick={() => void reset()}
        >
          Reset desktop
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

export function Backup({ me }: { me: Me }) {
  const admin = me.role === "admin"
  const mobile = useMobile()
  const [data, setData] = useState<ListBody | null>(null)
  const [config, setConfig] = useState<BackupConfigBody | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [label, setLabel] = useState("")
  const [full, setFull] = useState(false)
  const [restoreId, setRestoreId] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [notice, setNotice] = useState("")
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const load = useCallback(() => {
    return api<ListBody>("/api/backup")
      .then((body) => {
        setData(body)
        if (admin && body.config) setConfig(body.config as BackupConfigBody)
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : "failed"),
      )
  }, [admin])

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
      setError(caught instanceof Error ? caught.message : "backup failed")
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string) {
    if (
      !window.confirm(
        `Delete backup ${id} for all users it covers? This removes the local archive and requests deletion from the configured bucket.`,
      )
    )
      return
    setError("")
    setBusy(true)
    try {
      await api(`/api/backup/${encodeURIComponent(id)}`, { method: "DELETE" })
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "delete failed")
    } finally {
      setBusy(false)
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
      {status?.lastError ? (
        <Alert severity="warning">Last backup failed: {status.lastError}</Alert>
      ) : null}
      <ConfigSection
        icon={<BackupIcon />}
        title="Backups"
        description={
          admin && full
            ? "All desktops (home, packages and memory) plus the control database, including accounts and settings."
            : "Your desktop only: available home, packages and memory volumes. Account settings are excluded."
        }
        status={
          status?.running
            ? { label: "running…", color: "warning" }
            : backups.length > 0
              ? { label: `${backups.length} kept`, color: "success" }
              : { label: "no backups yet" }
        }
      >
        <Stack spacing={1.5}>
          <Alert severity="warning">{exclusions}</Alert>
          <Stack direction={mobile ? "column" : "row"} spacing={1}>
            <TextField
              label="Label (optional)"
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
                ? "Backup running…"
                : admin && full
                  ? "Back up instance"
                  : "Back up my desktop"}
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
              label="Include all users and the control-plane database"
            />
          ) : null}
          {status?.running ? (
            <Typography variant="caption" color="textSecondary">
              Archives are being written
              {config?.bucket?.bucket ? " and pushed to the bucket" : ""}. Large
              desktops take a few minutes.
            </Typography>
          ) : null}
          {backups.length === 0 ? (
            <Typography variant="body2" color="textSecondary">
              No backups yet.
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
                        {backup.hasControlDb ? (
                          <Chip size="small">+control db</Chip>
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
                    </Stack>
                    <Stack direction="row" spacing={1}>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<RestoreIcon />}
                        disabled={busy || Boolean(status?.running)}
                        onClick={() => setRestoreId(backup.id)}
                      >
                        Restore
                      </Button>
                      {admin ? (
                        <Button
                          size="small"
                          variant="text"
                          color="error"
                          startIcon={<DeleteIcon />}
                          disabled={busy}
                          onClick={() => void remove(backup.id)}
                        >
                          Delete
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
      {admin && config ? (
        <AdminConfig config={config} onSaved={() => void load()} />
      ) : null}
      <ConfigSection
        icon={<FactoryIcon />}
        title="Danger zone · Reset my desktop"
        description="Start fresh on this desktop only. Your account and other desktops are kept."
      >
        <Alert severity="error">
          Reset deletes synced plugin databases and media vault files
          permanently. Backups cannot recover them.
        </Alert>
        <Button
          variant="outlined"
          color="error"
          disabled={busy || Boolean(status?.running)}
          onClick={() => setResetOpen(true)}
        >
          Reset my desktop
        </Button>
      </ConfigSection>
      {restoreId ? (
        <RestoreDialog
          backupId={restoreId}
          me={me}
          onClose={() => setRestoreId(null)}
          onStarted={(controlDb) =>
            setNotice(
              controlDb
                ? "Database restore requested. Expect a server restart."
                : "Desktop restore requested.",
            )
          }
        />
      ) : null}
      {resetOpen ? (
        <ResetDesktopDialog
          me={me}
          onClose={() => setResetOpen(false)}
          onStarted={() => setNotice("Desktop reset started.")}
        />
      ) : null}
    </Stack>
  )
}
