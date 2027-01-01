import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Divider from "@shpaw415/mui-lite/Divider"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Select from "@shpaw415/mui-lite/Select"
import Switch from "@shpaw415/mui-lite/Switch"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useState } from "react"
import AccessibleDialog, { DialogActions } from "./AccessibleDialog"
import { api } from "./api"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import type { InstalledPluginInfo } from "./plugin-ui"
import Stack from "./stack"
import TextField from "./TextField"

type VaultKeyStatus = {
  revision?: string
  slug: string
  hasKey: boolean
  access: "create" | "read"
  shared: boolean
  accountId: string
  baseUrl: string
}

type DraftReport = (id: string, dirty: boolean, busy: boolean) => void

export function pluginHasSettings(plugin: InstalledPluginInfo): boolean {
  return Boolean(
    plugin.manifest.dashboard?.pages?.public ||
      (plugin.manifest.configs?.length ?? 0) > 0 ||
      (plugin.manifest.permissions?.vaultCreate?.length ?? 0) > 0 ||
      (plugin.manifest.permissions?.vaultRead?.length ?? 0) > 0,
  )
}

function VaultKeyRow({
  status,
  pluginId,
  onSaved,
  report,
}: {
  status: VaultKeyStatus
  pluginId: string
  onSaved: (fields: Record<string, string>, revision?: string) => void
  report: DraftReport
}) {
  const { tr } = useDashboardText()
  const [apiKey, setApiKey] = useState("")
  const [accountId, setAccountId] = useState(status.accountId)
  const [baseUrl, setBaseUrl] = useState(status.baseUrl)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  async function save(fields: Record<string, string>) {
    setBusy(true)
    setError("")
    try {
      const saved = await api<{ revision?: string }>(
        `/api/plugins/installed/${encodeURIComponent(pluginId)}/vault`,
        {
          method: "POST",
          body: JSON.stringify({ slug: status.slug, value: fields, revision: status.revision }),
        },
      )
      setApiKey("")
      setAccountId(fields.accountId ?? "")
      setBaseUrl(fields.baseUrl ?? "")
      onSaved(fields, saved.revision)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("could not save"))
    } finally {
      setBusy(false)
    }
  }

  const dirty =
    apiKey !== "" ||
    accountId !== status.accountId ||
    baseUrl !== status.baseUrl
  useEffect(
    () => report(`vault:${status.slug}`, dirty, busy),
    [dirty, busy, status.slug, report],
  )

  if (status.shared) {
    return (
      <Stack spacing={0.5}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", rowGap: 0.5 }}
        >
          <Typography variant="body2" sx={{ fontFamily: "monospace" }}>
            {status.slug}
          </Typography>
          <Chip size="small" variant="outlined">
            {tr("shared provider key")}
          </Chip>
          <Chip
            size="small"
            variant="outlined"
            color={status.hasKey ? "success" : undefined}
            label={status.hasKey ? tr("set") : tr("not set")}
          />
        </Stack>
        <Typography variant="caption" color="textSecondary">
          {tr("Managed on the Config page Keys tab — set it there once and every plugin that reads it picks it up.")}
        </Typography>
      </Stack>
    )
  }

  return (
    <Stack spacing={1}>
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{ flexWrap: "wrap", rowGap: 0.5 }}
      >
        <Typography variant="body2" sx={{ fontFamily: "monospace" }}>
          {status.slug}
        </Typography>
        <Chip
          size="small"
          variant="outlined"
          label={status.access === "create" ? tr("plugin key") : tr("reads your key")}
        />
        <Chip
          size="small"
          variant="outlined"
          color={status.hasKey ? "success" : undefined}
          label={status.hasKey ? tr("set") : tr("not set")}
        />
      </Stack>
      <TextField
        label={tr("API key")}
        type="password"
        value={apiKey}
        disabled={busy}
        onChange={(event) => setApiKey(event.currentTarget.value)}
      />
      <Stack direction="row" spacing={1}>
        <TextField
          label={tr("Account ID (optional)")}
          value={accountId}
          disabled={busy}
          onChange={(event) => setAccountId(event.currentTarget.value)}
          sx={{ flex: 1 }}
        />
        <TextField
          label={tr("Base URL (optional)")}
          value={baseUrl}
          disabled={busy}
          onChange={(event) => setBaseUrl(event.currentTarget.value)}
          sx={{ flex: 1 }}
        />
      </Stack>
      {error ? <Alert severity="error">{error}</Alert> : null}
      <Stack direction="row" spacing={1}>
        <Button
          size="small"
          variant="contained"
          disabled={busy || !dirty}
          startIcon={busy ? <CircularProgress size={1} /> : undefined}
          onClick={() =>
            void save({
              ...(apiKey !== "" ? { apiKey } : {}),
              accountId,
              baseUrl,
            })
          }
        >
          {tr("Save")}
        </Button>
        {status.hasKey || dirty ? (
          <Button
            size="small"
            variant="text"
            disabled={busy}
            onClick={() =>
              void save({ apiKey: "", accountId: "", baseUrl: "" })
            }
          >
            {tr("Clear")}
          </Button>
        ) : null}
      </Stack>
    </Stack>
  )
}

function WebhookSection({
  pluginId,
  report,
}: {
  pluginId: string
  report: DraftReport
}) {
  const { tr } = useDashboardText()
  const [path, setPath] = useState<string | null>(null)
  const [secured, setSecured] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [secret, setSecret] = useState("")
  useEffect(() => report("webhook", !!secret, busy), [secret, busy, report])
  const [error, setError] = useState("")

  useEffect(() => {
    api<{ enabled: boolean; secured?: boolean; path?: string }>(
      `/api/plugins/installed/${encodeURIComponent(pluginId)}/webhook`,
    )
      .then((body) => {
        setPath(body.enabled ? (body.path ?? null) : null)
        setSecured(Boolean(body.secured))
        setLoaded(true)
      })
      .catch(() => {
        setLoaded(true)
        setError(tr("could not load the webhook state"))
      })
  }, [pluginId])

  async function saveSecret(next: string) {
    setBusy(true)
    setError("")
    try {
      const body = await api<{ secured: boolean }>(
        `/api/plugins/installed/${encodeURIComponent(pluginId)}/webhook`,
        { method: "POST", body: JSON.stringify({ secret: next }) },
      )
      setSecured(body.secured)
      setSecret("")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("could not save"))
    } finally {
      setBusy(false)
    }
  }

  function generateSecret() {
    const bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    setSecret(
      Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    )
  }

  if (!loaded || !path)
    return error ? <Alert severity="error">{error}</Alert> : null
  const url = `${window.location.origin}${path}`
  return (
    <>
      <Divider />
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="subtitle2">{tr("Public endpoint")}</Typography>
        <Chip
          label={secured ? tr("secret-protected") : "public"}
          size="small"
          color={secured ? "success" : undefined}
        />
      </Stack>
      <Typography variant="caption" color="textSecondary">
        {tr("Your plugin's server, reachable like a normal website — pages, APIs, streams, and WebSockets. Requests wake the desktop if asleep. Append ?ob_async=1 to answer 202 immediately, or send the secret as the X-Open-Bot-Webhook-Secret header on /hooks/<user-id>/{0}/… instead.", pluginId)}
      </Typography>
      <Stack direction="row" spacing={1} alignItems="center">
        <TextField
          value={url}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
          onChange={() => {}}
          sx={{ flexGrow: 1 }}
        />
        <Button
          disabled={busy}
          onClick={() => void navigator.clipboard.writeText(url)}
        >
          {tr("Copy")}
        </Button>
      </Stack>
      <Stack direction="row" spacing={1} alignItems="center">
        <TextField
          label={tr("Optional secret")}
          value={secret}
          disabled={busy}
          type="password"
          onChange={(event) => setSecret(event.currentTarget.value)}
          sx={{ flexGrow: 1 }}
        />
        <Button disabled={busy} onClick={generateSecret}>
          {tr("Generate")}
        </Button>
        <Button
          variant="contained"
          disabled={busy || !secret.trim()}
          onClick={() => void saveSecret(secret)}
        >
          {secured ? tr("Replace") : tr("Set")}
        </Button>
        {secured ? (
          <Button
            disabled={busy}
            color="error"
            onClick={() => void saveSecret("")}
          >
            {tr("Remove")}
          </Button>
        ) : null}
      </Stack>
      {error ? <Alert severity="error">{error}</Alert> : null}
    </>
  )
}

export function PluginSettingsDialog({
  plugin,
  onClose,
  onRefresh,
}: {
  plugin: InstalledPluginInfo
  onClose: () => void
  onRefresh?: () => Promise<void> | void
}) {
  const { tr } = useDashboardText()
  const settingsTitleId = useId()
  const [initialVersion] = useState(plugin.settingsVersion)
  const [initial] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {}
    for (const config of plugin.manifest.configs ?? [])
      out[config.key] = plugin.settings?.[config.key] ?? config.def
    return out
  })
  const [values, setValues] = useState(initial)
  const locked = new Set(plugin.lockedSettings)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const vaultSlugs = [
    ...new Set([
      ...(plugin.manifest.permissions?.vaultCreate ?? []),
      ...(plugin.manifest.permissions?.vaultRead ?? []),
    ]),
  ]
  const changes = Object.fromEntries(
    Object.entries(values).filter(([key, value]) => !locked.has(key) && initial[key] !== value),
  )
  const settingsDirty = Object.keys(changes).length > 0
  const [drafts, setDrafts] = useState<
    Record<string, { dirty: boolean; busy: boolean }>
  >({})
  const report = useCallback<DraftReport>(
    (id, dirty, busy) =>
      setDrafts((prev) => ({ ...prev, [id]: { dirty, busy } })),
    [],
  )
  const pending = Object.values(drafts).some((d) => d.busy)
  const otherDraft = Object.values(drafts).some((d) => d.dirty)
  const dirty = settingsDirty || otherDraft
  useDirtyFlag(dirty || pending || busy)
  function close() {
    if (
      !busy &&
      !pending &&
      (!dirty || window.confirm(tr("Discard unsaved plugin changes?")))
    )
      onClose()
  }
  const [vault, setVault] = useState<VaultKeyStatus[] | null>(null)
  const [vaultError, setVaultError] = useState(false)

  const loadVault = useCallback(() => {
    setVaultError(false)
    api<{ slugs: VaultKeyStatus[] }>(
      `/api/plugins/installed/${encodeURIComponent(plugin.pluginId)}/vault`,
    )
      .then((body) => setVault(body.slugs ?? []))
      .catch(() => setVaultError(true))
  }, [plugin.pluginId])

  useEffect(() => {
    if (vaultSlugs.length > 0) loadVault()
  }, [loadVault, vaultSlugs.length])

  async function save() {
    setBusy(true)
    setError("")
    try {
      await api(
        `/api/plugins/installed/${encodeURIComponent(plugin.pluginId)}/settings`,
        {
          method: "PUT",
          body: JSON.stringify({ settings: initialVersion ? changes : values, revision: initialVersion }),
        },
      )
      void onRefresh?.()
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("could not save"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccessibleDialog
      open
      uiProtected
      onClose={close}
      aria-labelledby={settingsTitleId}
      fullWidth
    >
      <Stack spacing={2} sx={{ p: 3 }}>
        <Typography variant="h6" id={settingsTitleId}>
          {plugin.name} {vaultSlugs.length > 0 ? tr("settings & keys") : tr("settings")}
        </Typography>
        {(plugin.manifest.configs ?? []).map((config) => {
          const type = config.type ?? (config.secret ? "secret" : "string")
          const disabled = busy || locked.has(config.key)
          if (type === "bool") {
            return (
              <Stack
                key={config.key}
                direction="row"
                spacing={1}
                alignItems="center"
                justifyContent="space-between"
              >
                <Typography variant="body2">{config.label}</Typography>
                <Switch
                  checked={values[config.key] === "true"}
                  disabled={disabled}
                  aria-label={config.label}
                  onChange={() =>
                    setValues({
                      ...values,
                      [config.key]:
                        values[config.key] === "true" ? "false" : "true",
                    })
                  }
                />
              </Stack>
            )
          }
          if (type === "enum" && (config.options?.length ?? 0) > 0) {
            return (
              <Select
                key={config.key}
                name={config.key}
                label={config.label}
                value={values[config.key] ?? ""}
                disabled={disabled}
                onSelect={(next) =>
                  setValues({ ...values, [config.key]: next })
                }
              >
                {(config.options ?? []).map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </Select>
            )
          }
          return (
            <TextField
              key={config.key}
              label={config.label}
              value={values[config.key] ?? ""}
              disabled={disabled}
              type={
                type === "secret"
                  ? "password"
                  : type === "number"
                    ? "number"
                    : "text"
              }
              onChange={(event) =>
                setValues({
                  ...values,
                  [config.key]: event.currentTarget.value,
                })
              }
            />
          )
        })}
        <fieldset
          disabled={busy}
          style={{ minWidth: 0, border: 0, padding: 0, margin: 0 }}
        >
          {plugin.manifest.dashboard?.pages?.public ? (
            <WebhookSection pluginId={plugin.pluginId} report={report} />
          ) : null}
          {vaultSlugs.length > 0 ? (
            <>
              <Divider />
              <Typography variant="subtitle2">{tr("Vault keys")}</Typography>
              <Typography variant="caption" color="textSecondary">
                {tr("Secrets this plugin uses. Values are write-only — never shown again after saving.")}
              </Typography>
              {vaultError ? (
                <Alert
                  severity="error"
                  action={<Button onClick={loadVault}>{tr("Retry")}</Button>}
                >
                  {tr("Could not load vault keys.")}
                </Alert>
              ) : null}
              {vault?.map((status) => (
                <VaultKeyRow
                  key={status.slug}
                  report={report}
                  status={status}
                  pluginId={plugin.pluginId}
                  onSaved={(fields, revision) => {
                    // Other drafts retain the revision their owner actually saw.
                    setVault(
                      (prev) =>
                        prev?.map((row) =>
                          row.slug === status.slug
                            ? {
                                ...row,
                                revision: revision ?? row.revision,
                                accountId: fields.accountId ?? "",
                                baseUrl: fields.baseUrl ?? "",
                                hasKey:
                                  fields.apiKey === undefined
                                    ? row.hasKey
                                    : !!fields.apiKey,
                              }
                            : row,
                        ) ?? null,
                    )
                  }}
                />
              ))}
            </>
          ) : null}
        </fieldset>
        {otherDraft ? (
          <Alert severity="info">
            {tr("Save your key or endpoint changes separately before saving settings.")}
          </Alert>
        ) : null}
        {error ? <Alert severity="error">{error}</Alert> : null}
      </Stack>
      <DialogActions>
        <Button onClick={close} disabled={busy || pending}>
          {tr("Cancel")}
        </Button>
        <Button
          variant="contained"
          disabled={busy || pending || otherDraft || !settingsDirty}
          startIcon={busy ? <CircularProgress size={1} /> : undefined}
          onClick={() => void save()}
        >
          {busy ? tr("Saving…") : tr("Save")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}
