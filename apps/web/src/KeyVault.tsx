import { localizeVaultEntry } from "./provider-copy"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import { WebsiteAccounts } from "./WebsiteLogin"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Divider from "@shpaw415/mui-lite/Divider"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { ExtensionIcon, StoreIcon, VpnKeyIcon } from "./icons"
import type { VaultAutomation } from "./SecretDock"
import { normalizeSearchText } from "./search"
import Stack from "./stack"
import TextField from "./TextField"
import { useTeamMode } from "./team"

type VaultField = {
  id: string
  label: string
  placeholder: string
  required: boolean
  secret?: boolean
}

type VaultSpec = {
  id: string
  label: string
  description: string
  chatProvider: boolean
  fields: VaultField[]
  usedBy: string[]
  plugin?: boolean
  pluginIds?: string[]
  access?: "create" | "read"
  enabled?: boolean
}

type VaultEntry = {
  slug: string
  accountId: string
  gatewayId: string
  gatewaySlug: string
  baseUrl: string
  hasKey: boolean
  hasGatewayToken: boolean
  updatedAt: number
}

type KeyVaultForm = {
  catalog: VaultSpec[]
  entries: VaultEntry[]
  sources: Record<string, string | null>
}

// Falls back to the well-known secret ids for catalogs that predate the
// per-field `secret` flag.
const secretFields = new Set(["apiKey", "gatewayToken"])
const isSecretField = (field: VaultField) =>
  field.secret ?? secretFields.has(field.id)

function fieldSaved(entry: VaultEntry | undefined, field: string) {
  if (!entry) return false
  if (field === "apiKey") return entry.hasKey
  if (field === "gatewayToken") return entry.hasGatewayToken
  if (field === "accountId") return entry.accountId !== ""
  if (field === "gatewayId") return entry.gatewayId !== ""
  if (field === "gatewaySlug") return entry.gatewaySlug !== ""
  if (field === "baseUrl") return entry.baseUrl !== ""
  return false
}

type ProtectedSlot = {
  exhausted?: boolean
  binding?: {
    method: string
    destination: string
    expiresAt: number
    authHeader?: string
    endpoints?: string[]
    automation?: VaultAutomation
  }
  uses?: number
  history?: { at: number; endpoint: string }[]
  label: string
  target: string
  revision: string | null
  linked: boolean
}
type GitLease = {
  id: string
  repo: string
  mode: "read" | "push"
  kind: "oneshot" | "lease"
  createdAt: number
  expiresAt: number
  uses: number
}
function expired({ binding }: ProtectedSlot) {
  return (
    !!binding &&
    !binding.automation?.untilRevoked &&
    binding.expiresAt <= Date.now()
  )
}
function ProtectedKeys() {
  const { tr } = useDashboardText()
  const [rows, setRows] = useState<ProtectedSlot[]>([])
  const [gitLeases, setGitLeases] = useState<GitLease[]>([])
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [version, reload] = useState(0)
  const path = "/api/secrets/vault"
  useEffect(() => {
    void version
    let active = true
    fetch(path, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw Error()
        const data = (await res.json()) as {
          slots: ProtectedSlot[]
          gitLeases?: GitLease[]
        }
        if (active) {
          setRows(data.slots)
          setGitLeases(data.gitLeases ?? [])
          setError(false)
        }
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [version])
  async function revokeGitLease(lease: GitLease) {
    if (revokingId === lease.id) return
    setRevokingId(lease.id)
    setError(false)
    try {
      const res = await fetch(`/api/secrets/git/leases/${lease.id}/revoke`, {
        method: "POST",
        redirect: "error",
      })
      setError(!res.ok)
    } catch {
      setError(true)
    } finally {
      setRevokingId(null)
      reload((v) => v + 1)
    }
  }
  async function change(row: ProtectedSlot, mode: string) {
    if (
      mode === "delete" &&
      !window.confirm(tr("Delete protected {0} and unlink it?", row.label))
    )
      return
    setError(false)
    try {
      const res = await fetch(path, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode,
          target: row.target,
          revision: row.revision,
        }),
      })
      setError(!res.ok)
    } catch {
      setError(true)
    } finally {
      reload((v) => v + 1)
    }
  }
  return (
    <Stack spacing={1}>
      <WebsiteAccounts />
      <Typography variant="h6">{tr("Protected secrets")}</Typography>
      <Typography variant="body2">
        {tr("Save or replace a token through a secure chat request. Approval is required by default. To restart disabled or exhausted automation, save the credential again with a new authorization.")}
      </Typography>
      {rows.map((row) => (
        <Stack
          key={row.target}
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
        >
          <strong>{row.label}</strong>
          {row.binding && (
            <div style={{ overflowWrap: "anywhere", minWidth: 0 }}>
              {(
                row.binding.endpoints ?? [
                  `${row.binding.method} ${row.binding.destination}`,
                ]
              ).map((pair) => (
                <code key={pair} style={{ display: "block" }}>
                  {pair}
                </code>
              ))}
              {row.binding.authHeader ?? tr("Authorization: Bearer")} ·{" "}
              {row.binding.automation?.untilRevoked
                ? tr("Until revoked")
                : `${expired(row) ? tr("Expired") : tr("Expires")} ${new Date(row.binding.expiresAt).toLocaleString(tr.locale)}`}
              {row.binding.automation ? (
                <>
                  <div>
                    <strong>{tr("Automatic requests")}</strong> · {row.uses ?? 0} /{" "}
                    {row.binding.automation.maxUses ?? "unlimited"}{tr(" uses")}
                  </div>
                  <div>
                    {tr("Parameters:")}{" "}
                    {row.binding.automation.parameters.join(", ") || tr("none")}
                  </div>
                  <div>
                    {tr("Returned fields:")}{" "}
                    {row.binding.automation.fields.join(", ") || tr("status only")}
                  </div>
                </>
              ) : (
                <div>{tr("Manual approval")}</div>
              )}
              {!!row.history?.length && (
                <details>
                  <summary>{tr("Recent dispatches (")}{row.history.length})</summary>
                  {row.history.map(({ at, endpoint }) => (
                    <div key={`${at}-${endpoint}`}>
                      {new Date(at).toLocaleString(tr.locale)} · <code>{endpoint}</code>
                    </div>
                  ))}
                </details>
              )}
            </div>
          )}
          <span>
            {!row.revision
              ? tr("Not saved")
              : row.exhausted
                ? tr("Usage limit reached")
                : expired(row)
                  ? tr("Inactive")
                  : row.linked
                    ? tr("API access enabled")
                    : row.binding?.automation
                      ? tr("Disabled")
                      : tr("Saved")}
          </span>
          {row.revision && (
            <>
              <Button
                disabled={
                  !row.linked && (expired(row) || !!row.binding?.automation)
                }
                onClick={() => void change(row, row.linked ? "revoke" : "link")}
              >
                {row.linked ? tr("Disable API access") : tr("Enable API access")}
              </Button>
              <Button onClick={() => void change(row, "delete")}>{tr("Delete")}</Button>
            </>
          )}
          {row.target === "api/github/GITHUB_TOKEN" && gitLeases.length > 0 && (
            <div style={{ flexBasis: "100%", paddingLeft: 12 }}>
              <Typography variant="caption" sx={{ display: "block", mb: 0.5 }}>
                {tr("Active Git repository grants")}
              </Typography>
              <Stack spacing={0.5}>
                {gitLeases.map((lease) => (
                  <Stack
                    key={lease.id}
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    flexWrap="wrap"
                  >
                    <code>{lease.repo}</code>
                    <span>
                      git {lease.mode} ·{" "}
                      {lease.kind === "lease" ? tr("Lease") : tr("One-shot")} ·{" "}
                      {lease.uses} {lease.uses === 1 ? tr("use") : tr("uses")}{tr(" · Expires")}{" "}
                      {new Date(lease.expiresAt).toLocaleString(tr.locale)}
                    </span>
                    <Button
                      size="small"
                      disabled={revokingId === lease.id}
                      aria-label={tr("Revoke git {0} grant for {1}", lease.mode, lease.repo)}
                      onClick={() => void revokeGitLease(lease)}
                    >
                      {tr("Revoke")}
                    </Button>
                  </Stack>
                ))}
              </Stack>
            </div>
          )}
        </Stack>
      ))}
      {error && (
        <div role="alert">
          {tr("Unable to confirm vault state. Refresh and check your connection.")}
        </div>
      )}
    </Stack>
  )
}

export function VaultShortcut({
  language = "en",
  isAdmin = false,
}: {
  language?: string
  isAdmin?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        type="button"
        startIcon={<VpnKeyIcon />}
        data-ob-ui-protected="true"
        onClick={() => setOpen(true)}
      >
        {language === "fr" ? "Gérer les clés API" : "Manage API keys"}
      </Button>
      {open && <KeyVault isAdmin={isAdmin} onClose={() => setOpen(false)} />}
    </>
  )
}

type MarketKeyInfo = {
  configured: boolean
  hint: string | null
  source: "account" | "instance"
}

type MarketUserKeyInfo = { set: boolean; hint: string | null }

// The marketplace keys are not vault entries (they live in their own store on
// the control plane), but they belong here so every key has one home. Both
// write through the same routes the Plugins tab's Policies section uses, so
// the two surfaces cannot drift.
function MarketplaceKeys({ isAdmin }: { isAdmin: boolean }) {
  const { tr } = useDashboardText()
  const [info, setInfo] = useState<MarketKeyInfo | null>(null)
  const [userKey, setUserKey] = useState<MarketUserKeyInfo | null>(null)
  const [userValue, setUserValue] = useState("")
  const [instanceValue, setInstanceValue] = useState("")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [warn, setWarn] = useState("")
  useDirtyFlag(!!userValue || !!instanceValue || !!busy)

  const load = useCallback(() => {
    return Promise.all([
      api<MarketKeyInfo>("/api/plugins/marketplace/key").catch(() => null),
      api<MarketUserKeyInfo>("/api/plugins/marketplace/user-key").catch(
        () => null,
      ),
    ]).then(([keyInfo, ownKey]) => {
      setInfo(keyInfo)
      setUserKey(ownKey)
    })
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(
    step: string,
    action: () => Promise<void | { warning?: string; verified?: boolean }>,
    note: string,
  ) {
    setBusy(step)
    setError("")
    setSaved("")
    setWarn("")
    try {
      const body = await action()
      setUserValue("")
      setInstanceValue("")
      await load()
      if (body?.warning) setWarn(body.warning)
      else if (body?.verified === false) setWarn(tr("Your key was saved, but the marketplace did not verify it. It may not license paid installs."))
      else setSaved(note)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("request failed"))
    } finally {
      setBusy("")
    }
  }

  const userRow = (
    <Stack spacing={1}>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
        <Chip
          size="small"
          color={userKey?.set ? "success" : undefined}
          label={userKey?.set ? tr("Your key …{0}", userKey.hint ?? "") : tr("Not set")}
        />
        <Typography variant="body2" color="textSecondary">
          {tr("Paid plugin installs check the marketplace account this key belongs to, and agent publishes attribute to it — the instance fallback key never licenses a paid install. Stays personal in team mode.")}
        </Typography>
      </Stack>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
        <TextField
          label={tr("Your marketplace key (obm_…)")}
          type="password"
          value={userValue}
          disabled={busy !== ""}
          onChange={(event) => setUserValue(event.currentTarget.value)}
          sx={{ flex: 1, minWidth: 220 }}
        />
        <Button
          variant="contained"
          disabled={busy !== "" || !userValue.trim()}
          onClick={() =>
            void run(
              "user",
              () =>
                api<{ warning?: string; verified?: boolean }>(
                  "/api/plugins/marketplace/user-key",
                  {
                    method: "PUT",
                    body: JSON.stringify({ key: userValue.trim() }),
                  },
                ),
              tr("Saved your marketplace key."),
            )
          }
        >
          {tr("Save")}
        </Button>
        {userKey?.set ? (
          <Button
            variant="text"
            disabled={busy !== ""}
            onClick={() =>
              void run(
                "user",
                () =>
                  api("/api/plugins/marketplace/user-key", {
                    method: "DELETE",
                  }).then(() => undefined),
                tr("Removed your marketplace key."),
              )
            }
          >
            {tr("Remove")}
          </Button>
        ) : null}
      </Stack>
    </Stack>
  )

  return (
    <ConfigSection
      icon={<StoreIcon />}
      title={tr("Marketplace account")}
      description={tr("Sign in at market.open-bot.app → Account to create an API key, then paste it here. Same keys as the Plugins tab's Policies section.")}
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {warn ? <Alert severity="warning">{warn}</Alert> : null}
        {userRow}
        {isAdmin ? (
          <Stack spacing={1}>
            <Divider />
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
            >
              <Chip
                size="small"
                variant="outlined"
                label={
                  info?.configured && info.source === "account"
                    ? tr("Instance key …{0}", info.hint ?? "")
                    : info?.configured
                      ? tr("env token")
                      : tr("Not set")
                }
              />
              <Typography variant="body2" color="textSecondary">
                {tr("Instance fallback key (admin) — used for free-plugin installs when a user has no personal key. It never licenses a paid install. Empty falls back to the OPEN_BOT_MARKETPLACE_TOKEN control-plane env.")}
              </Typography>
            </Stack>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
            >
              <TextField
                label={tr("Instance fallback key (obm_…, not your personal key)")}
                type="password"
                value={instanceValue}
                disabled={busy !== ""}
                onChange={(event) =>
                  setInstanceValue(event.currentTarget.value)
                }
                sx={{ flex: 1, minWidth: 220 }}
              />
              <Button
                variant="contained"
                disabled={busy !== "" || !instanceValue.trim()}
                onClick={() =>
                  void run(
                    "instance",
                    () =>
                      api<{ warning?: string; verified?: boolean }>(
                        "/api/plugins/marketplace/key",
                        {
                          method: "PUT",
                          body: JSON.stringify({ key: instanceValue.trim() }),
                        },
                      ),
                    tr("Saved the instance fallback key — your own paid installs still need your personal key above."),
                  )
                }
              >
                {tr("Save")}
              </Button>
              {info?.source === "account" ? (
                <Button
                  variant="text"
                  disabled={busy !== ""}
                  onClick={() =>
                    void run(
                      "instance",
                      () =>
                        api("/api/plugins/marketplace/key", {
                          method: "DELETE",
                        }).then(() => undefined),
                      tr("Removed the instance fallback key."),
                    )
                  }
                >
                  {tr("Remove")}
                </Button>
              ) : null}
            </Stack>
          </Stack>
        ) : null}
      </Stack>
    </ConfigSection>
  )
}

export function KeyVault({
  isAdmin = false,
  onClose,
}: {
  isAdmin?: boolean
  onClose?: () => void
}) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const [catalog, setCatalog] = useState<VaultSpec[]>([])
  const [entries, setEntries] = useState<VaultEntry[]>([])
  const [sources, setSources] = useState<Record<string, string | null>>({})
  const [values, setValues] = useState<Record<string, string>>({})
  const [baseline, setBaseline] = useState<Record<string, string>>({})
  const [query, setQuery] = useState("")
  const [removing, setRemoving] = useState("")
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState("")
  const dirty = Object.keys(values).length > 0
  useDirtyFlag(dirty || !!busy)
  const team = useTeamMode()
  const shared = team.mode === "team"
  const adminNote =
    tr("Team mode is on — shared keys are managed on the Admin page's Team section.")

  const load = useCallback(() => {
    setError("")
    return api<KeyVaultForm>("/api/keys")
      .then((body) => {
        setCatalog(body.catalog ?? [])
        setEntries(body.entries ?? [])
        setSources(body.sources ?? {})
        const next: Record<string, string> = {}
        for (const entry of body.entries ?? []) {
          for (const field of [
            "accountId",
            "gatewayId",
            "gatewaySlug",
            "baseUrl",
          ]) {
            const value = (entry as unknown as Record<string, string>)[field]
            if (value) next[`${entry.slug}:${field}`] = value
          }
        }
        setBaseline(next)
      })
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : liveText.current.tr("failed"))
      })
  }, [liveText])

  useEffect(() => {
    void load()
  }, [load])

  const needle = normalizeSearchText(query.trim())
  const visible = catalog.map((spec) => spec.plugin ? spec : localizeVaultEntry(spec, tr)).filter((spec) =>
    normalizeSearchText(
      [
        spec.id,
        spec.label,
        spec.description,
        ...spec.usedBy,
        ...(spec.pluginIds ?? []),
        ...spec.fields.map((f) => f.label),
      ].join(" "),
    ).includes(needle),
  )
  const providerSpecs = visible.filter((spec) => !spec.plugin)
  const pluginSpecs = visible.filter((spec) => spec.plugin)

  function fieldValue(slug: string, field: string) {
    return values[`${slug}:${field}`] ?? baseline[`${slug}:${field}`] ?? ""
  }

  function setFieldValue(slug: string, field: string, value: string) {
    setRemoving("")
    setSaved("")
    const key = `${slug}:${field}`
    setValues((prev) => {
      const next = { ...prev }
      if (value === (baseline[key] ?? "")) delete next[key]
      else next[key] = value
      return next
    })
  }

  function resetDraft(spec: VaultSpec) {
    setRemoving("")
    setValues((prev) => {
      const next = { ...prev }
      for (const field of spec.fields) delete next[`${spec.id}:${field.id}`]
      return next
    })
  }

  async function saveEntry(spec: VaultSpec) {
    setRemoving("")
    setError("")
    setSaved("")
    setBusy(spec.id)
    try {
      const body: Record<string, string> = { slug: spec.id }
      for (const field of spec.fields) {
        const draft = values[`${spec.id}:${field.id}`]?.trim()
        if (draft) body[field.id] = draft
      }
      await api("/api/keys", { method: "PUT", body: JSON.stringify(body) })
      resetDraft(spec)
      await load()
      setSaved(
        spec.plugin
          ? tr("Saved. The {0} key reaches the plugin on its next run.", spec.label)
          : spec.chatProvider
            ? tr("Saved. {0} keys sync to chat providers when the desktop starts.", spec.label)
            : tr("Saved. {0} keys now back the matching provider setups.", spec.label),
      )
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("save failed"))
    } finally {
      setBusy("")
    }
  }

  async function removeEntry(spec: VaultSpec) {
    setRemoving("")
    setError("")
    setSaved("")
    setBusy(spec.id)
    try {
      await api(`/api/keys?slug=${encodeURIComponent(spec.id)}`, {
        method: "DELETE",
      })
      resetDraft(spec)
      await load()
      setSaved(tr("Removed the {0} entry.", spec.label))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("remove failed"))
    } finally {
      setBusy("")
    }
  }

  const vaultUsers = Object.entries(sources).filter(
    ([, source]) => source === "vault",
  )

  function renderEntry(spec: VaultSpec, index: number) {
    const entry = entries.find((item) => item.slug === spec.id)
    const anySaved = spec.fields.some((field) => fieldSaved(entry, field.id))
    const changed = spec.fields.some(
      (field) => values[`${spec.id}:${field.id}`] !== undefined,
    )
    const savable = spec.fields.some((field) =>
      values[`${spec.id}:${field.id}`]?.trim(),
    )
    // Team mode locks the shared provider keys only — plugin-declared keys
    // stay per-user, so their owner keeps editing them.
    const locked = shared && !spec.plugin
    return (
      <Box key={spec.id}>
        {index > 0 ? <Divider sx={{ mb: 1.5 }} /> : null}
        <Stack spacing={1}>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
          >
            <Typography
              variant="subtitle2"
              sx={spec.plugin ? { fontFamily: "monospace" } : undefined}
            >
              {spec.label}
            </Typography>
            {changed && (
              <Chip size="small" color="warning">
                {tr("Unsaved")}
              </Chip>
            )}
            {spec.plugin ? (
              <Chip
                size="small"
                variant="outlined"
                icon={<ExtensionIcon />}
                label={tr("Plugin key")}
              />
            ) : null}
            {spec.plugin && spec.access === "create" ? (
              <Chip size="small" variant="outlined">
                {tr("agent can set")}
              </Chip>
            ) : null}
            {spec.plugin && spec.enabled === false ? (
              <Chip size="small" color="warning">
                {tr("plugin disabled")}
              </Chip>
            ) : null}
            {entry?.hasKey ? (
              <Chip size="small" color="success">
                {tr("Key saved")}
              </Chip>
            ) : anySaved ? (
              <Chip size="small" color="warning">
                {tr("Partial")}
              </Chip>
            ) : (
              <Chip size="small">{tr("Not set")}</Chip>
            )}
          </Stack>
          <Typography variant="body2" color="textSecondary">
            {spec.description}
            {spec.usedBy.length > 0
              ? tr(" Can be used by: {0}.", spec.usedBy.join(", "))
              : ""}
          </Typography>
          <div className="ob-provider-form">
            {spec.fields.map((field) => {
              const hasSaved = fieldSaved(entry, field.id)
              if (locked) {
                return hasSaved ? (
                  <Chip key={field.id} size="small" variant="outlined">
                    {field.label}{tr(" saved")}
                  </Chip>
                ) : null
              }
              return (
                <TextField
                  key={field.id}
                  disabled={busy === spec.id}
                  label={
                    hasSaved && isSecretField(field)
                      ? tr("{0} (blank keeps the saved key)", field.label)
                      : field.label
                  }
                  type={isSecretField(field) ? "password" : "text"}
                  value={fieldValue(spec.id, field.id)}
                  placeholder={field.placeholder}
                  onChange={(event) =>
                    setFieldValue(spec.id, field.id, event.currentTarget.value)
                  }
                />
              )
            })}
          </div>
          {locked ? null : (
            <Stack direction="row" spacing={1} flexWrap="wrap">
              <Button
                variant="contained"
                disabled={!!busy || !savable}
                onClick={() => void saveEntry(spec)}
              >
                {tr("Save")}
              </Button>
              {changed && (
                <Button disabled={!!busy} onClick={() => resetDraft(spec)}>
                  {tr("Reset draft")}
                </Button>
              )}
              {anySaved && removing !== spec.id ? (
                <Button
                  variant="text"
                  disabled={!!busy}
                  onClick={() => setRemoving(spec.id)}
                >
                  {tr("Remove")}
                </Button>
              ) : null}
            </Stack>
          )}
          {!locked && removing === spec.id && (
            <Alert severity="warning">
              {tr("Remove all saved fields and drafts for ")}{spec.label}?{" "}
              {spec.usedBy.join(", ") || "Services"}{tr(" and plugins relying on this entry may stop working. This does not revoke the key at its issuer.")}
              <Stack direction="row" flexWrap="wrap">
                <Button onClick={() => setRemoving("")}>{tr("Cancel")}</Button>
                <Button
                  color="error"
                  disabled={!!busy}
                  onClick={() => void removeEntry(spec)}
                >
                  {tr("Confirm removal")}
                </Button>
              </Stack>
            </Alert>
          )}
        </Stack>
      </Box>
    )
  }

  const content = (
    <Stack spacing={3} data-ob-ui-protected="true">
      <ProtectedKeys />
      <ConfigSection
        icon={<VpnKeyIcon />}
        title={tr("Provider keys")}
        description={
          shared
            ? isAdmin
              ? adminNote
              : tr("Managed by your admin — this host runs in team mode on one shared key set, so these entries are read-only here.")
            : tr("A setup’s own key takes priority over the vault. Blank fields keep saved values. Your desktop agent can read vault keys.")
        }
        status={
          shared
            ? { label: tr("Team"), color: "primary" }
            : vaultUsers.length > 0
              ? { label: tr("{0} in use", vaultUsers.length), color: "primary" }
              : null
        }
      >
        <Stack spacing={1.5}>
          {shared ? (
            <Alert severity="info">
              {isAdmin
                ? adminNote
                : tr("Managed by your admin — key changes are handled on the host, not here.")}
            </Alert>
          ) : null}
          <TextField
            label={tr("Search by provider, plugin or feature")}
            value={query}
            onChange={(e) => {
              setQuery(e.currentTarget.value)
              setRemoving("")
            }}
          />
          {needle && (
            <Button onClick={() => setQuery("")}>
              {tr("Clear search (")}{visible.length}/{catalog.length})
            </Button>
          )}
          {needle && !visible.length && (
            <Typography>{tr("No matching keys")}</Typography>
          )}
          {error ? (
            <Alert
              severity="error"
              action={<Button onClick={() => void load()}>{tr("Refresh")}</Button>}
            >
              {error}
            </Alert>
          ) : null}
          {saved ? <Alert severity="success">{saved}</Alert> : null}
          {Object.values(sources).some(Boolean) ? (
            <Stack direction="row" spacing={0.5} flexWrap="wrap">
              {Object.entries(sources)
                .filter(([, source]) => source)
                .map(([kind, source]) => (
                  <Chip
                    key={kind}
                    size="small"
                  >{tr("{0}: {1} key", kind, source)}</Chip>
                ))}
            </Stack>
          ) : null}
          {providerSpecs.map((spec, index) => renderEntry(spec, index))}
        </Stack>
      </ConfigSection>
      {pluginSpecs.length > 0 ? (
        <ConfigSection
          icon={<ExtensionIcon />}
          title={tr("Plugin keys")}
          description={
            shared
              ? tr("Plugin keys stay personal in team mode — each user keeps their own, and only the provider keys above are shared.")
              : tr("API keys declared by installed plugins and merged into this vault, so every key lives in one place. Shared provider keys a plugin reads stay in the list above.")
          }
        >
          <Stack spacing={1.5}>
            {pluginSpecs.map((spec, index) => renderEntry(spec, index))}
          </Stack>
        </ConfigSection>
      ) : null}
      <MarketplaceKeys isAdmin={isAdmin} />
    </Stack>
  )
  if (!onClose) return content
  function close() {
    if (!busy && (!dirty || window.confirm(tr("Discard unsaved key changes?"))))
      onClose?.()
  }
  return (
    <AccessibleDialog
      open
      uiProtected
      onClose={close}
      suspendEscape={!!busy}
      aria-label={tr("API keys")}
    >
      <DialogTitle>{tr("API keys")}</DialogTitle>
      <DialogContent>{content}</DialogContent>
      <DialogActions>
        <Button disabled={!!busy} onClick={close}>
          {tr("Return to setup")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}
