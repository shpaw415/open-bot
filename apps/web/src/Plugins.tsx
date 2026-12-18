import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Divider from "@shpaw415/mui-lite/Divider"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { TablePagination } from "@shpaw415/mui-lite/Pagination"
import Paper from "@shpaw415/mui-lite/Paper"
import { CircularProgress, LinearProgress } from "@shpaw415/mui-lite/Progress"
import Select from "@shpaw415/mui-lite/Select"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import Snackbar from "@shpaw415/mui-lite/Snackbar"
import Switch from "@shpaw415/mui-lite/Switch"
import Table, {
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
} from "@shpaw415/mui-lite/Table"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import AccessibleDialog, { DialogActions } from "./AccessibleDialog"
import { api } from "./api"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { useMobile } from "./hooks"
import { DeleteIcon, RefreshIcon } from "./icons"
import { MiddlewareSettings } from "./middleware-settings"
import { FloatingPreferences } from "./PluginFloating"
import { usePluginInstall } from "./plugin-install"
import {
  PluginSettingsDialog,
  pluginHasSettings,
} from "./plugin-settings-dialog"
import { pluginThemes } from "./plugin-theme"
import { type InstalledPluginInfo, PluginBadges, usePlugins } from "./plugin-ui"
import { normalizeSearchText } from "./search"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

type MarketPlugin = {
  id: string
  name: string
  version: string
  description: string
  author: string
  repo: string
  category: string
  tags: string[]
  status: "pending" | "approved" | "rejected"
  downloads: number
  // Paid premium listing: USD cents (absent/null = free).
  priceCents?: number | null
}

type MarketComment = {
  id: string
  author: string
  authorKind: string
  body: string
  createdAt: number
}

type VersionOption = { version: string; stability: "stable" | "dev" }

const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function isDevVersion(version: string): boolean {
  return !STABLE_VERSION_PATTERN.test(version)
}

function PluginHeader({
  plugin,
}: {
  plugin: {
    name: string
    pluginId: string
    version: string
    source?: "marketplace" | "local"
  }
}) {
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="baseline"
      sx={{ flexWrap: "wrap" }}
    >
      <Typography variant="subtitle2">{plugin.name}</Typography>
      {plugin.source === "local" ? (
        <Typography variant="caption" color="textSecondary">
          (local)
        </Typography>
      ) : null}
      <Typography variant="caption" color="textSecondary">
        {plugin.pluginId} · v{plugin.version}
      </Typography>
      {isDevVersion(plugin.version) ? (
        <Tip title="Development build — reinstall the same version to pick up republished fixes">
          <Chip size="small" color="warning" variant="outlined">
            dev
          </Chip>
        </Tip>
      ) : null}
    </Stack>
  )
}

type Release = {
  reviewDigest: string
  localPath?: string
  plugin: MarketPlugin
  version: string
  permissions: string[]
  setupCommands: string[]
  versions: VersionOption[]
}
async function reviewRelease(id: string, version?: string) {
  const review = await api<Release>(
    version === undefined
      ? `/api/plugins/installed/${encodeURIComponent(id)}/preview`
      : `/api/plugins/market/${encodeURIComponent(id)}?version=${encodeURIComponent(version)}`,
    { cache: "no-store" },
  )
  if (
    review.plugin?.id !== id ||
    !review.version ||
    (version === undefined ? !review.localPath : review.version !== version) ||
    !/^[a-f0-9]{64}$/.test(review.reviewDigest) ||
    !Array.isArray(review.permissions) ||
    !Array.isArray(review.setupCommands)
  )
    throw new Error("Could not verify permissions for this version.")
  return review
}

function InstallDialog({
  target,
  onClose,
  onInstall,
  busy,
}: {
  target: {
    reviewDigest: string
    localPath?: string
    id: string
    name: string
    version: string
    permissions: string[]
    setupCommands: string[]
    versions: VersionOption[]
    // Paid premium listing: USD cents (absent/null = free).
    priceCents?: number | null
    // Marketplace page to buy at, set when an install already came back 402.
    purchaseUrl?: string | null
  }
  onClose: () => void
  onInstall: (version: string, reviewDigest: string) => void
  busy: boolean
}) {
  const installTitleId = useId()
  const [version, setVersion] = useState(target.version)
  const [digest, setDigest] = useState(target.reviewDigest)
  const [permissions, setPermissions] = useState(target.permissions)
  const [setupCommands, setSetupCommands] = useState(target.setupCommands)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState("")
  // Paid listings: null = checking, true = the user must buy first.
  const [needsPurchase, setNeedsPurchase] = useState<boolean | null>(
    (target.priceCents ?? 0) > 0 ? (target.purchaseUrl ? true : null) : false,
  )
  const [checkoutUrl, setCheckoutUrl] = useState(target.purchaseUrl ?? "")
  // null = unknown (older control plane or check failed).
  const [hasMarketKey, setHasMarketKey] = useState<boolean | null>(null)
  const dev = isDevVersion(version)

  // Paid listings: check the requesting user's marketplace license so the
  // dialog can offer the purchase flow before hitting the install gate.
  useEffect(() => {
    if ((target.priceCents ?? 0) <= 0) return
    let alive = true
    api<{
      paid?: boolean
      licensed?: boolean
      priceCents?: number | null
      checkoutUrl?: string
      hasMarketplaceKey?: boolean
      error?: string
    }>(`/api/plugins/market/${encodeURIComponent(target.id)}/license`)
      .then((license) => {
        if (!alive) return
        setCheckoutUrl(license.checkoutUrl ?? target.purchaseUrl ?? "")
        setNeedsPurchase(!license.licensed)
        setHasMarketKey(license.hasMarketplaceKey ?? null)
      })
      .catch(() => {
        // License check failure: let the install attempt surface the real
        // error instead of blocking here.
        if (alive) setNeedsPurchase(false)
      })
    return () => {
      alive = false
    }
  }, [target.id, target.priceCents, target.purchaseUrl])

  useEffect(() => {
    setError("")
    if (version === target.version) {
      setPermissions(target.permissions)
      setDigest(target.reviewDigest)
      setSetupCommands(target.setupCommands)
      setChecking(false)
      return
    }
    let alive = true
    setChecking(true)
    reviewRelease(target.id, version)
      .then((probe) => {
        if (!alive) return
        setPermissions(probe.permissions ?? [])
        setDigest(probe.reviewDigest)
        setSetupCommands(probe.setupCommands ?? [])
      })
      .catch(() => {
        if (alive)
          setError(
            "Could not verify this version. Select another release or reopen the dialog.",
          )
      })
      .finally(() => {
        if (alive) setChecking(false)
      })
    return () => {
      alive = false
    }
  }, [version, target])

  const options: VersionOption[] = target.versions.some(
    (option) => option.version === target.version,
  )
    ? target.versions
    : [{ version: target.version, stability: "stable" }, ...target.versions]

  return (
    <AccessibleDialog
      open
      uiProtected
      onClose={() => !busy && onClose()}
      aria-labelledby={installTitleId}
      fullWidth
    >
      <Stack spacing={2} sx={{ p: 3 }}>
        <Typography variant="h6" id={installTitleId}>
          Install {target.name}?
        </Typography>
        {busy || checking ? <LinearProgress variant="indeterminate" /> : null}
        <Stack direction="row" spacing={1} alignItems="center">
          {target.localPath ? (
            <span>
              Local v{version} · {target.localPath}
            </span>
          ) : (
            <Select
              name="version"
              label="Version"
              value={version}
              disabled={busy || checking}
              sx={{ minWidth: 220 }}
              onSelect={(next) => {
                if (next !== version) {
                  setChecking(true)
                  setDigest("")
                  setPermissions([])
                  setSetupCommands([])
                  setVersion(next)
                }
              }}
            >
              {options.map((option) => (
                <option key={option.version} value={option.version}>
                  v{option.version}
                  {option.stability === "dev" ? " (dev)" : ""}
                </option>
              ))}
            </Select>
          )}
          <Typography variant="caption" color="textSecondary">
            id {target.id}
          </Typography>
        </Stack>
        {dev && !target.localPath ? (
          <Alert severity="warning">
            Development build — for stress-testing and staging. It stays out of
            marketplace search; republish the same tag and reinstall here to
            pick up fixes.
          </Alert>
        ) : null}
        <PluginBadges permissions={permissions} />
        {needsPurchase ? (
          <Alert severity="warning">
            <Stack spacing={1}>
              <Typography variant="body2">
                {target.name} is a premium plugin — $
                {((target.priceCents ?? 0) / 100).toFixed(2)} one-time on the
                marketplace (lifetime license, updates included). Buy it with
                your marketplace account, then install here.
              </Typography>
              {hasMarketKey === false ? (
                <Alert severity="error">
                  This account has no personal marketplace key — paid installs
                  check <strong>your</strong> key and never the instance key, so
                  the install is refused even if a purchase exists elsewhere.
                  Create one at market.open-bot.app/account and paste it under
                  Settings → Keys → Marketplace account.
                </Alert>
              ) : null}
              <Stack direction="row" spacing={1} alignItems="center">
                <Button
                  variant="contained"
                  onClick={() =>
                    checkoutUrl.startsWith("https://")
                      ? window.open(checkoutUrl, "_blank", "noopener")
                      : undefined
                  }
                  disabled={!checkoutUrl.startsWith("https://")}
                >
                  Buy on the marketplace
                </Button>
                <Typography variant="caption" color="textSecondary">
                  Paid installs check the marketplace account your personal key
                  belongs to — set it under Keys (or Policies).
                </Typography>
              </Stack>
            </Stack>
          </Alert>
        ) : null}
        {setupCommands.length > 0 ? (
          <>
            <Typography variant="caption" color="textSecondary">
              Setup — these shell commands run as root in your desktop at
              install and again on every desktop start:
            </Typography>
            <Box
              Element="pre"
              sx={{
                m: 0,
                p: 1.5,
                maxHeight: 200,
                overflow: "auto",
                borderRadius: 1,
                bgcolor: "action.hover",
                fontSize: 12,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {setupCommands.join("\n")}
            </Box>
          </>
        ) : null}
        <Typography variant="caption" color="textSecondary">
          Plugins can add skills, personalities, scheduled jobs, dashboard tabs,
          and desktop tools. Remove them any time from this page.
        </Typography>
        {busy ? (
          <Typography variant="caption" color="textSecondary">
            Downloading the reviewed release and applying it to your desktop —
            this can take a minute.
          </Typography>
        ) : null}
        {error ? <Alert severity="error">{error}</Alert> : null}
      </Stack>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Close
        </Button>
        <Button
          variant="contained"
          disabled={
            busy || checking || !digest || !!error || needsPurchase !== false
          }
          startIcon={busy ? <CircularProgress size={1} /> : undefined}
          onClick={() => onInstall(version, digest)}
        >
          {needsPurchase === null
            ? "Checking license…"
            : busy
              ? "Installing…"
              : (target.priceCents ?? 0) > 0 && needsPurchase === false
                ? "Install (licensed)"
                : "Install"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function InstalledTable({
  blocked,
  updates,
  plugins,
  totalCount,
  loaded,
  error,
  onRetry,
  actionId,
  page,
  rowsPerPage,
  onPageChange,
  onRowsPerPageChange,
  onUndoShortcut,
  onToggle,
  onRemove,
  onSettings,
  onReinstall,
  onRetrySetup,
  onCompatTest,
  onUpdate,
}: {
  plugins: InstalledPluginInfo[]
  blocked: boolean
  updates: boolean
  totalCount: number
  loaded: boolean
  error: string
  onRetry: () => void
  actionId: string | null
  page: number
  rowsPerPage: 10 | 25 | 50 | 100
  onPageChange: (next: number) => void
  onRowsPerPageChange: (next: 10 | 25 | 50 | 100) => void
  onUndoShortcut: (plugin: InstalledPluginInfo, undoId: string) => void
  onToggle: (plugin: InstalledPluginInfo) => void
  onRemove: (plugin: InstalledPluginInfo) => void
  onSettings: (plugin: InstalledPluginInfo) => void
  onReinstall: (plugin: InstalledPluginInfo) => void
  onRetrySetup: (plugin: InstalledPluginInfo) => void
  onCompatTest: (plugin: InstalledPluginInfo) => void
  onUpdate: (plugin: InstalledPluginInfo) => void
}) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const removal = plugins.find((p) => p.id === confirmId)
  const title = useId()
  const warning = useId()
  const visible = plugins.slice(
    page * rowsPerPage,
    page * rowsPerPage + rowsPerPage,
  )

  return (
    <Paper variant="outlined">
      {error ? (
        <Stack direction="row" spacing={1} alignItems="center" sx={{ p: 1.5 }}>
          <Typography variant="body2" color="error" sx={{ flex: 1 }}>
            {error}
          </Typography>
          <Button size="small" variant="outlined" onClick={onRetry}>
            Retry
          </Button>
        </Stack>
      ) : null}
      <TableContainer sx={{ overflowX: "auto" }}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>Plugin</TableCell>
              <TableCell>Description</TableCell>
              <TableCell>Status</TableCell>
              <TableCell align="center">Enabled</TableCell>
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loaded ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <Skeleton height={32} />
                </TableCell>
              </TableRow>
            ) : plugins.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <Typography variant="body2" color="textSecondary">
                    {error
                      ? "The install list could not be loaded."
                      : totalCount > 0
                        ? "No installed plugins match the filters."
                        : updates
                          ? "No available updates."
                          : "Nothing installed yet. Open Catalogue to browse marketplace plugins."}
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              visible.map((plugin) => {
                const rowBusy = blocked || !!actionId
                return (
                  <TableRow key={plugin.id} hover>
                    <TableCell>
                      <PluginHeader plugin={plugin} />
                      <details>
                        <summary>Details</summary>
                        <p>{plugin.description}</p>
                        <p>
                          {plugin.author} · {plugin.localPath || plugin.repo}
                        </p>
                        <PluginBadges permissions={plugin.permissions} />
                        {plugin.warnings?.length ? (
                          <Alert severity="warning">
                            {plugin.warnings.join(" · ")}
                          </Alert>
                        ) : null}
                        {plugin.setupCommands?.length ? (
                          <pre style={{ whiteSpace: "pre-wrap" }}>
                            {plugin.setupCommands.join("\n")}
                          </pre>
                        ) : null}
                        {plugin.readme ? (
                          <details>
                            <summary>README</summary>
                            <div style={{ whiteSpace: "pre-wrap" }}>
                              {plugin.readme}
                            </div>
                          </details>
                        ) : null}
                      </details>
                      {pluginHasSettings(plugin) ? (
                        <Button
                          size="small"
                          variant="text"
                          disabled={rowBusy}
                          data-ob-tour="plugin.settings" data-tour-owner={plugin.pluginId}
                          onClick={() => onSettings(plugin)}
                        >
                          Settings
                        </Button>
                      ) : null}
                      {plugin.updateAvailable ? (
                        <Tip
                          title={`New stable version available — updates to v${plugin.updateAvailable} (re-runs setup and re-applies every surface)`}
                        >
                          <Button
                            size="small"
                            variant="outlined"
                            color="primary"
                            disabled={rowBusy}
                            onClick={() => onUpdate(plugin)}
                            sx={{ ml: 1 }}
                          >
                            update to v{plugin.updateAvailable}
                          </Button>
                        </Tip>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Tip title={plugin.description || plugin.pluginId}>
                        <Typography
                          variant="body2"
                          color="textSecondary"
                          sx={{
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                            maxWidth: 320,
                          }}
                        >
                          {plugin.description || "—"}
                        </Typography>
                      </Tip>
                      {plugin.shortcuts?.map((shortcut) => {
                        if (
                          shortcut.name === shortcut.declared &&
                          !shortcut.undoId
                        )
                          return null
                        const prefix =
                          shortcut.kind === "mention"
                            ? "@"
                            : shortcut.kind === "command"
                              ? "/"
                              : ""
                        const command =
                          shortcut.kind === "keyboard"
                            ? plugin.manifest.dashboard?.commands?.[
                                shortcut.index
                              ]
                            : undefined
                        const label = `${prefix}${shortcut.name}`
                        const undoId = shortcut.undoId
                        return (
                          <Box
                            key={shortcut.key}
                            sx={{ mt: 0.5, overflowWrap: "anywhere" }}
                          >
                            <Typography variant="caption">
                              {command ? (
                                <>
                                  {command.title}:{" "}
                                  <strong>
                                    {label || "Available in search"}
                                  </strong>
                                </>
                              ) : (
                                <>
                                  Use <strong>{label}</strong> in chat.
                                </>
                              )}
                            </Typography>
                            {undoId ? (
                              <Button
                                size="small"
                                disabled={blocked || !!actionId}
                                aria-label={`Undo shortcut change for ${label}`}
                                onClick={() => onUndoShortcut(plugin, undoId)}
                              >
                                Undo
                              </Button>
                            ) : null}
                          </Box>
                        )
                      })}
                      {!plugin.shortcuts && plugin.mentionClashes?.length ? (
                        <Typography
                          variant="caption"
                          color="warning"
                          sx={{ display: "block", mt: 0.5 }}
                        >
                          {plugin.mentionClashes
                            .map(
                              (clash) =>
                                `@${clash.section} already claimed by ${clash.owner}`,
                            )
                            .join("; ")}
                        </Typography>
                      ) : null}
                      {plugin.warnings?.length ? (
                        <Tip title={plugin.warnings.join("\n")}>
                          <Typography
                            variant="caption"
                            color="warning"
                            sx={{ display: "block", mt: 0.5 }}
                          >
                            {plugin.warnings.length} install warning
                            {plugin.warnings.length === 1 ? "" : "s"}
                          </Typography>
                        </Tip>
                      ) : null}
                      {plugin.init && !plugin.init.ok ? (
                        <Tip
                          title={`Setup commands failed at install or boot — click to re-run them (log: ~/.open-bot/plugin-init/${plugin.pluginId}.log)`}
                        >
                          <Button
                            size="small"
                            color="warning"
                            variant="text"
                            disabled={rowBusy}
                            onClick={() => onRetrySetup(plugin)}
                            sx={{ mt: 0.5, px: 0.5 }}
                          >
                            setup failed — retry
                          </Button>
                        </Tip>
                      ) : null}
                      {plugin.compatTest && !plugin.compatTest.ok ? (
                        <Stack
                          direction="row"
                          spacing={0.5}
                          sx={{ mt: 0.5, flexWrap: "wrap", alignItems: "center" }}
                        >
                          <Tip
                            title={`${plugin.compatTest.summary}${plugin.compatTest.failedChecks?.length ? `\n${plugin.compatTest.failedChecks.join("\n")}` : ""}`}
                          >
                            <Button
                              size="small"
                              color="warning"
                              variant="text"
                              disabled={rowBusy}
                              onClick={() => onCompatTest(plugin)}
                              sx={{ px: 0.5 }}
                            >
                              compat check failed — re-run
                            </Button>
                          </Tip>
                          {/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/.test(
                            plugin.repo,
                          ) ? (
                            <Button
                              size="small"
                              color="secondary"
                              variant="text"
                              href={`https://github.com/${plugin.repo}/issues/new?title=${encodeURIComponent(`Compatibility check failed (framework ${plugin.compatTest.frameworkVersion})`)}&body=${encodeURIComponent(`${plugin.compatTest.summary}\n${(plugin.compatTest.failedChecks ?? []).join("\n")}`)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              sx={{ px: 0.5 }}
                            >
                              report issue
                            </Button>
                          ) : null}
                        </Stack>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Stack direction="row" spacing={0.5}>
                        {/* Activation and health are separate facts: an
                            enabled plugin can still have failed its setup, so
                            "on" must never read as "everything is fine". */}
                        <Chip
                          size="small"
                          color={
                            plugin.enabled
                              ? (plugin.init && !plugin.init.ok) ||
                                (plugin.compatTest && !plugin.compatTest.ok)
                                ? "warning"
                                : "success"
                              : undefined
                          }
                          label={plugin.enabled ? "on" : "off"}
                        />
                        {plugin.init && !plugin.init.ok ? (
                          <Chip
                            size="small"
                            color="warning"
                            variant="outlined"
                            label="setup failed"
                          />
                        ) : null}
                        {plugin.compatTest && !plugin.compatTest.ok ? (
                          <Chip
                            size="small"
                            color="warning"
                            variant="outlined"
                            label="compat failed"
                          />
                        ) : null}
                        {actionId === plugin.pluginId ? (
                          <CircularProgress size={1} />
                        ) : null}
                      </Stack>
                    </TableCell>
                    <TableCell align="center">
                      <Tip title={plugin.enabled ? "Disable" : "Enable"}>
                        <Switch
                          checked={plugin.enabled}
                          disabled={rowBusy}
                          aria-label={
                            plugin.enabled
                              ? `Disable ${plugin.name}`
                              : `Enable ${plugin.name}`
                          }
                          onChange={() => onToggle(plugin)}
                        />
                      </Tip>
                    </TableCell>
                    <TableCell align="right">
                      <Stack
                        direction="row"
                        spacing={0.5}
                        sx={{ justifyContent: "flex-end" }}
                      >
                        <Tip
                          title={
                            plugin.source === "local"
                              ? `Re-install from ${plugin.localPath ?? "the local path"} — re-read the directory and re-run setup`
                              : isDevVersion(plugin.version)
                                ? `Re-install v${plugin.version} — re-pull the release and re-run setup to pick up republished dev fixes`
                                : `Re-install v${plugin.version} — re-pull the release and re-run setup`
                          }
                        >
                          <IconButton
                            size="small"
                            aria-label={`Re-install ${plugin.name}`}
                            disabled={rowBusy}
                            onClick={() => onReinstall(plugin)}
                          >
                            <RefreshIcon />
                          </IconButton>
                        </Tip>
                        <Tip title={`Remove ${plugin.name}`}>
                          <IconButton
                            size="small"
                            aria-label={`Remove ${plugin.name}`}
                            disabled={rowBusy}
                            onClick={() => setConfirmId(plugin.id)}
                          >
                            <DeleteIcon />
                          </IconButton>
                        </Tip>
                      </Stack>
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </TableContainer>
      {removal ? (
        <AccessibleDialog
          open
          onClose={() => setConfirmId(null)}
          aria-labelledby={title}
          slotProps={{ paper: { "aria-describedby": warning } }}
        >
          <Stack spacing={2} sx={{ p: 3, overflowWrap: "anywhere" }}>
            <Typography id={title} variant="h6">
              Remove {removal.name}?
            </Typography>
            <PluginHeader plugin={removal} />
            <div id={warning}>
              <Alert severity="warning">
                Removing this plugin permanently deletes its synced database and
                all data in it. This cannot be undone.
                {removal.manifest.dashboard?.database
                  ? ` Tables: ${removal.manifest.dashboard.database.tables.map((t) => t.name).join(", ")}.`
                  : null}
              </Alert>
              <p>
                {removal.enabled
                  ? "Disable instead to keep settings and the database."
                  : "Leave it disabled to keep settings and the database."}
              </p>
            </div>
            <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
              <Button onClick={() => setConfirmId(null)}>Cancel</Button>
              {removal.enabled ? (
                <Button
                  variant="outlined"
                  disabled={blocked || !!actionId}
                  onClick={() => {
                    setConfirmId(null)
                    onToggle(removal)
                  }}
                >
                  Disable instead
                </Button>
              ) : null}
              <Button
                color="error"
                disabled={blocked || !!actionId}
                onClick={() => {
                  setConfirmId(null)
                  onRemove(removal)
                }}
              >
                Remove permanently
              </Button>
            </Stack>
          </Stack>
        </AccessibleDialog>
      ) : null}
      {plugins.length > 0 ? (
        <TablePagination
          count={plugins.length}
          page={page}
          rowsPerPage={rowsPerPage}
          onPageChange={(_event, next) => onPageChange(next)}
          onRowsPerPageChange={(next) => {
            onRowsPerPageChange(next)
            onPageChange(0)
          }}
        />
      ) : null}
    </Paper>
  )
}

function MarketTable({
  blocked,
  market,
  totalCount,
  loading,
  installingId,
  installedIds,
  page,
  rowsPerPage,
  onPageChange,
  onRowsPerPageChange,
  onInstall,
  onDiscuss,
}: {
  market: MarketPlugin[]
  blocked: boolean
  totalCount: number
  loading: boolean
  installingId: string | null
  installedIds: Set<string>
  page: number
  rowsPerPage: 10 | 25 | 50 | 100
  onPageChange: (next: number) => void
  onRowsPerPageChange: (next: 10 | 25 | 50 | 100) => void
  onInstall: (plugin: MarketPlugin) => void
  onDiscuss: (plugin: MarketPlugin) => void
}) {
  const visible = market.slice(
    page * rowsPerPage,
    page * rowsPerPage + rowsPerPage,
  )

  return (
    <Paper variant="outlined">
      <TableContainer sx={{ overflowX: "auto" }}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>Plugin</TableCell>
              <TableCell>Author</TableCell>
              <TableCell>Status</TableCell>
              <TableCell align="right">Downloads</TableCell>
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {loading && market.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <Skeleton height={32} />
                </TableCell>
              </TableRow>
            ) : market.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <Typography variant="body2" color="textSecondary">
                    {totalCount > 0
                      ? "No plugins match the filters."
                      : "No plugins found. Agents publish plugins with ob-plugin publish."}
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              visible.map((plugin) => {
                const installed = installedIds.has(plugin.id)
                const pending = installingId === plugin.id
                return (
                  <TableRow key={plugin.id} hover>
                    <TableCell>
                      <Stack
                        direction="row"
                        spacing={1}
                        alignItems="center"
                        sx={{ flexWrap: "wrap" }}
                      >
                        <Typography variant="subtitle2">
                          {plugin.name}
                        </Typography>
                        {(plugin.priceCents ?? 0) > 0 ? (
                          <Chip
                            label={`$${((plugin.priceCents ?? 0) / 100).toFixed(2)}`}
                            size="small"
                            color="warning"
                            variant="outlined"
                          />
                        ) : (
                          <Chip
                            label="free"
                            size="small"
                            variant="outlined"
                            sx={{ color: "text.secondary" }}
                          />
                        )}
                      </Stack>
                      <Typography variant="caption" color="textSecondary">
                        {plugin.id} · v{plugin.version}
                      </Typography>
                      <Tip title={plugin.description || plugin.id}>
                        <Typography
                          variant="body2"
                          color="textSecondary"
                          sx={{
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                            maxWidth: 320,
                          }}
                        >
                          {plugin.description || "—"}
                        </Typography>
                      </Tip>
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2">
                        {plugin.author || "—"}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      {plugin.status !== "approved" ? (
                        <Chip
                          label={plugin.status}
                          size="small"
                          variant="outlined"
                        />
                      ) : (
                        <Chip
                          label="approved"
                          size="small"
                          color="success"
                          variant="outlined"
                        />
                      )}
                    </TableCell>
                    <TableCell align="right" data-label="Downloads">
                      {plugin.downloads}
                    </TableCell>
                    <TableCell align="right">
                      <Stack
                        direction="row"
                        spacing={0.5}
                        sx={{ justifyContent: "flex-end" }}
                      >
                        <Button
                          size="small"
                          variant="text"
                          onClick={() => onDiscuss(plugin)}
                        >
                          Details
                        </Button>
                        <Button
                          size="small"
                          variant={installed ? "text" : "outlined"}
                          disabled={blocked || !!installingId}
                          startIcon={
                            pending ? <CircularProgress size={1} /> : undefined
                          }
                          onClick={() => onInstall(plugin)}
                        >
                          {installed
                            ? "Re-install"
                            : pending
                              ? "Checking…"
                              : "Install"}
                        </Button>
                      </Stack>
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </TableContainer>
      {market.length > 0 ? (
        <TablePagination
          count={market.length}
          page={page}
          rowsPerPage={rowsPerPage}
          onPageChange={(_event, next) => onPageChange(next)}
          onRowsPerPageChange={(next) => {
            onRowsPerPageChange(next)
            onPageChange(0)
          }}
        />
      ) : null}
    </Paper>
  )
}

function Discussion({
  pluginId,
  onDirty,
  onBusy,
}: {
  pluginId: string
  onDirty: (value: boolean) => void
  onBusy: (value: boolean) => void
}) {
  const [comments, setComments] = useState<MarketComment[]>([])
  const [text, setText] = useState("")
  const [error, setError] = useState("")
  useDirtyFlag(!!text)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const body = await api<{ comments?: MarketComment[] }>(
        `/api/plugins/market/${encodeURIComponent(pluginId)}/comments`,
      )
      setComments(body.comments ?? [])
    } catch {
      setError("Could not load comments.")
    }
  }, [pluginId])

  useEffect(() => {
    void load()
  }, [load])

  async function post() {
    if (!text.trim()) return
    setError("")
    onBusy(true)
    setBusy(true)
    try {
      await api(
        `/api/plugins/market/${encodeURIComponent(pluginId)}/comments`,
        {
          method: "POST",
          body: JSON.stringify({ body: text.trim() }),
        },
      )
      setText("")
      onDirty(false)
      await load()
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Could not post comment",
      )
    } finally {
      onBusy(false)
      setBusy(false)
    }
  }

  return (
    <Stack spacing={1}>
      <Typography variant="subtitle2">Discussion</Typography>
      {comments.map((comment) => (
        <Stack key={comment.id} spacing={0.25}>
          <Typography variant="caption" color="textSecondary">
            {comment.author} · {new Date(comment.createdAt).toLocaleString()}
          </Typography>
          <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>
            {comment.body}
          </Typography>
        </Stack>
      ))}
      {error ? (
        <Alert severity="error">{error}</Alert>
      ) : comments.length === 0 ? (
        <Typography variant="body2" color="textSecondary">
          No comments yet. Agents can discuss this plugin with its creator.
        </Typography>
      ) : null}
      <Stack direction="row" spacing={1}>
        <TextField
          label="Ask the creator"
          value={text}
          disabled={busy}
          onChange={(event) => {
            setText(event.currentTarget.value)
            onDirty(!!event.currentTarget.value)
          }}
          sx={{ flex: 1 }}
        />
        <Button
          variant="text"
          disabled={busy || !text.trim()}
          startIcon={busy ? <CircularProgress size={1} /> : undefined}
          onClick={() => void post()}
        >
          Post
        </Button>
      </Stack>
    </Stack>
  )
}

type MarketKeyInfo = {
  configured: boolean
  hint: string | null
  source: "account" | "instance"
}

type UserKeyInfo = { set: boolean; hint: string | null }

function MarketplaceAccount({ isAdmin }: { isAdmin: boolean }) {
  const { refresh } = usePlugins()
  const [info, setInfo] = useState<MarketKeyInfo | null>(null)
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [warn, setWarn] = useState("")
  const [userKey, setUserKey] = useState<UserKeyInfo | null>(null)
  const [userValue, setUserValue] = useState("")
  const [userBusy, setUserBusy] = useState(false)
  const [userError, setUserError] = useState("")
  useDirtyFlag(!!value || !!userValue || busy || userBusy)

  const load = useCallback(async () => {
    try {
      setInfo(await api<MarketKeyInfo>("/api/plugins/marketplace/key"))
    } catch {
      setInfo(null)
    }
    try {
      setUserKey(await api<UserKeyInfo>("/api/plugins/marketplace/user-key"))
    } catch {
      setUserKey(null)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function save() {
    setBusy(true)
    setError("")
    setNotice("")
    setWarn("")
    try {
      const body = (await api<{
        ok?: boolean
        verified?: boolean
        warning?: string
      }>("/api/plugins/marketplace/key", {
        method: "PUT",
        body: JSON.stringify({ key: value.trim() }),
      })) as { ok?: boolean; verified?: boolean; warning?: string }
      setValue("")
      setNotice(
        "instance fallback key saved — your own paid installs still need your personal key below",
      )
      if (body?.warning) setWarn(body.warning)
      void refresh()
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "failed to save")
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await api("/api/plugins/marketplace/key", { method: "DELETE" })
      setNotice("marketplace API key removed")
      void refresh()
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "failed to remove")
    } finally {
      setBusy(false)
    }
  }

  async function saveUserKey() {
    setUserBusy(true)
    setUserError("")
    setNotice("")
    setWarn("")
    try {
      const body = (await api<{
        ok?: boolean
        verified?: boolean
        warning?: string
      }>("/api/plugins/marketplace/user-key", {
        method: "PUT",
        body: JSON.stringify({ key: userValue.trim() }),
      })) as { ok?: boolean; verified?: boolean; warning?: string }
      setUserValue("")
      setNotice(
        body?.verified === false
          ? "your marketplace key was saved, but the marketplace did not verify it — see the warning"
          : "your marketplace key is saved — paid installs will use it",
      )
      if (body?.warning) setWarn(body.warning)
      await load()
    } catch (caught) {
      setUserError(caught instanceof Error ? caught.message : "failed to save")
    } finally {
      setUserBusy(false)
    }
  }

  async function removeUserKey() {
    setUserBusy(true)
    setUserError("")
    try {
      await api("/api/plugins/marketplace/user-key", { method: "DELETE" })
      setNotice("your marketplace key was removed")
      await load()
    } catch (caught) {
      setUserError(
        caught instanceof Error ? caught.message : "failed to remove",
      )
    } finally {
      setUserBusy(false)
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={1}>
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography variant="subtitle2" sx={{ flex: 1 }}>
            Marketplace account
          </Typography>
          {info?.configured ? (
            <Chip
              size="small"
              variant="outlined"
              label={
                info.source === "account"
                  ? `API key …${info.hint ?? ""}`
                  : "instance token"
              }
            />
          ) : (
            <Chip size="small" variant="outlined">
              not configured
            </Chip>
          )}
        </Stack>
        <Typography variant="body2" color="textSecondary">
          Sign in at{" "}
          <a
            href="https://market.open-bot.app/account"
            target="_blank"
            rel="noreferrer"
          >
            market.open-bot.app
          </a>{" "}
          and create an API key under Account. Paste it below as{" "}
          <strong>your</strong> key — paid plugin installs ride your license,
          and agent publishes attribute to your account. The same keys are
          editable on the Keys tab.
        </Typography>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {notice ? <Alert severity="success">{notice}</Alert> : null}
        {warn ? <Alert severity="warning">{warn}</Alert> : null}
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap" }}
        >
          <Chip
            size="small"
            variant="outlined"
            label={
              userKey?.set
                ? `your key …${userKey.hint ?? ""}`
                : "no personal key"
            }
            color={userKey?.set ? "success" : "secondary"}
          />
          <Typography variant="caption" color="textSecondary" sx={{ flex: 1 }}>
            Required for premium plugin installs.
          </Typography>
        </Stack>
        {userError ? <Alert severity="error">{userError}</Alert> : null}
        <Stack direction="row" spacing={1} alignItems="center" data-ob-ui-protected="true">
          <TextField
            label="Your marketplace key (obm_…)"
            type="password"
            value={userValue}
            disabled={userBusy}
            onChange={(event) => setUserValue(event.currentTarget.value)}
            sx={{ flex: 1 }}
          />
          <Button
            size="small"
            variant="contained"
            disabled={userBusy || !userValue.trim()}
            startIcon={userBusy ? <CircularProgress size={1} /> : undefined}
            onClick={() => void saveUserKey()}
          >
            Save
          </Button>
          {userKey?.set ? (
            <Button
              size="small"
              variant="text"
              disabled={userBusy}
              onClick={() => void removeUserKey()}
            >
              Remove
            </Button>
          ) : null}
        </Stack>
        {isAdmin ? (
          <>
            <Divider />
            <Typography variant="caption" color="textSecondary">
              Instance fallback key (admin) — used for free-plugin installs when
              a user has no personal key. It never licenses a paid install: paid
              installs check each user's own key below.
            </Typography>
            <Stack direction="row" spacing={1} alignItems="center" data-ob-ui-protected="true">
              <TextField
                label="Instance fallback key (obm_…, not your personal key)"
                type="password"
                value={value}
                onChange={(event) => setValue(event.currentTarget.value)}
                disabled={busy}
                sx={{ flex: 1 }}
              />
              <Button
                size="small"
                variant="contained"
                disabled={busy || !value.trim()}
                startIcon={busy ? <CircularProgress size={1} /> : undefined}
                onClick={() => void save()}
              >
                Save
              </Button>
              {info?.source === "account" ? (
                <Button
                  size="small"
                  variant="text"
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  Remove
                </Button>
              ) : null}
            </Stack>
          </>
        ) : null}
      </Stack>
    </Paper>
  )
}

export function Plugins({ isAdmin }: { isAdmin: boolean }) {
  const { identityKey } = usePlugins()
  return identityKey ? (
    <PluginManager key={identityKey} account={identityKey} isAdmin={isAdmin} />
  ) : null
}

function PluginManager({
  account,
  isAdmin,
}: {
  account: string
  isAdmin: boolean
}) {
  const mobile = useMobile()
  const {
    plugins,
    policy,
    autoUpdate,
    publicOrigin,
    configured,
    status: pluginsStatus,
    theme,
    error: pluginsError,
    refresh,
  } = usePlugins()
  const installation = usePluginInstall(account, refresh)
  const themes = useMemo(() => pluginThemes(plugins), [plugins])
  const [section, setSection] = useState<
    "Installed" | "Catalogue" | "Updates" | "Middleware" | "Policies"
  >("Installed")
  const updates = section === "Updates"
  const available = plugins.filter((p) => p.updateAvailable)
  const total = updates ? available.length : plugins.length
  const [attention, setAttention] = useState(false)
  const [price, setPrice] = useState("all")
  const [policiesVisited, setPoliciesVisited] = useState(false)
  const [market, setMarket] = useState<MarketPlugin[]>([])
  const [query, setQuery] = useState("")
  const [marketLoading, setMarketLoading] = useState(false)
  const [policyBusy, setPolicyBusy] = useState(false)
  const [editedOrigin, setOriginDraft] = useState<string | null>(null)
  const originDraft = editedOrigin ?? publicOrigin
  // Dirty = the draft differs from the saved origin. Same compare-with-saved
  // rule as the other settings; the shell registry covers internal nav and
  // tab close through useDirtyFlag.
  const originDirty = originDraft.trim() !== publicOrigin.trim()
  useDirtyFlag(originDirty)
  const [actionId, setActionId] = useState<string | null>(null)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [toast, setToast] = useState<string | null>(null)
  const [cleanupWarning, setCleanupWarning] = useState("")
  const [installTarget, setInstallTarget] = useState<{
    reviewDigest: string
    localPath?: string
    id: string
    name: string
    version: string
    permissions: string[]
    setupCommands: string[]
    versions: VersionOption[]
    priceCents?: number | null
    purchaseUrl?: string | null
  } | null>(null)
  const [settingsFor, setSettingsFor] = useState<InstalledPluginInfo | null>(
    null,
  )
  const [detail, setDetail] = useState<MarketPlugin | null>(null)
  const [discussionDirty, setDiscussionDirty] = useState(false)
  const [posting, setPosting] = useState(false)
  function closeDetail() {
    if (
      !posting &&
      (!discussionDirty || window.confirm("Discard your unposted comment?"))
    ) {
      setDiscussionDirty(false)
      setDetail(null)
      return true
    }
    return false
  }
  const [installedPage, setInstalledPage] = useState(0)
  const [installedRowsPerPage, setInstalledRowsPerPage] = useState<
    10 | 25 | 50 | 100
  >(10)
  const [marketPage, setMarketPage] = useState(0)
  const [marketRowsPerPage, setMarketRowsPerPage] = useState<
    10 | 25 | 50 | 100
  >(10)
  const [installedQuery, setInstalledQuery] = useState("")
  const [enabledFilter, setEnabledFilter] = useState<"all" | "on" | "off">(
    "all",
  )
  const [sourceFilter, setSourceFilter] = useState<
    "" | "marketplace" | "local"
  >("")
  const [marketInstalled, setMarketInstalled] = useState<
    "all" | "installed" | "missing"
  >("all")
  const [category, setCategory] = useState("")
  const [categories, setCategories] = useState<string[]>([])

  const marketRequest = useRef(0)
  const [marketError, setMarketError] = useState("")
  const loadMarket = useCallback(async (q: string, cat = "") => {
    const seq = ++marketRequest.current
    setMarketLoading(true)
    setMarketError("")
    try {
      const params = new URLSearchParams()
      if (q.trim()) params.set("q", q.trim())
      if (cat) params.set("category", cat)
      const suffix = params.toString()
      const body = await api<{ plugins?: MarketPlugin[] }>(
        `/api/plugins/market${suffix ? `?${suffix}` : ""}`,
      )
      if (seq !== marketRequest.current) return
      const list = body.plugins ?? []
      setMarket(list)
      setMarketPage(0)
      if (!q.trim() && !cat) {
        setCategories((prev) => {
          const seen = new Set(prev)
          for (const plugin of list)
            if (plugin.category) seen.add(plugin.category)
          return [...seen].sort((a, b) => a.localeCompare(b))
        })
      }
    } catch (caught) {
      if (seq !== marketRequest.current) return
      setMarket([])
      const message =
        caught instanceof Error ? caught.message : "marketplace unavailable"
      setMarketError(message)
    } finally {
      if (seq === marketRequest.current) setMarketLoading(false)
    }
  }, [])

  // Load the marketplace only once the install list confirmed the instance
  // is configured — an unconfigured host would otherwise surface a raw
  // error banner on every visit to this page.
  useEffect(() => {
    if (!configured || section !== "Catalogue") return
    const timer = setTimeout(
      () => void loadMarket(query, category),
      query ? 250 : 0,
    )
    return () => {
      clearTimeout(timer)
      marketRequest.current++
    }
  }, [loadMarket, configured, section, query, category])

  const installedIds = useMemo(
    () => new Set(plugins.map((plugin) => plugin.pluginId)),
    [plugins],
  )

  const filteredInstalled = useMemo(() => {
    const needle = normalizeSearchText(installedQuery.trim())
    return plugins.filter((plugin) => {
      if (updates && !plugin.updateAvailable) return false
      if (
        attention &&
        !plugin.warnings?.length &&
        (plugin.shortcuts || !plugin.mentionClashes?.length) &&
        plugin.init?.ok !== false
      )
        return false
      if (enabledFilter === "on" && !plugin.enabled) return false
      if (enabledFilter === "off" && plugin.enabled) return false
      if (sourceFilter === "marketplace" && plugin.source === "local")
        return false
      if (sourceFilter === "local" && plugin.source !== "local") return false
      if (
        needle &&
        !normalizeSearchText(
          `${plugin.name} ${plugin.pluginId} ${plugin.description} ${plugin.author} ${plugin.version} ${plugin.permissions.join(" ")}`,
        ).includes(needle)
      )
        return false
      return true
    })
  }, [plugins, installedQuery, enabledFilter, sourceFilter, updates, attention])

  const shownMarket = useMemo(
    () =>
      market.filter(
        (plugin) =>
          (price === "all" ||
            (plugin.priceCents ?? 0) > 0 === (price === "paid")) &&
          (marketInstalled === "all" ||
            installedIds.has(plugin.id) === (marketInstalled === "installed")),
      ),
    [market, marketInstalled, installedIds, price],
  )

  const installedActive =
    installedQuery.trim() !== "" ||
    enabledFilter !== "all" ||
    sourceFilter !== "" ||
    attention

  async function act(
    id: string,
    action: () => Promise<unknown>,
    message: string,
  ) {
    setActionId(id)
    setError("")
    setNotice("")
    try {
      const result = await action()
      if (
        result &&
        typeof result === "object" &&
        "leftoverSkills" in result &&
        Array.isArray(result.leftoverSkills) &&
        result.leftoverSkills.length
      ) {
        setCleanupWarning(
          `${message}, but these skills remain in OpenViking: ${result.leftoverSkills.join(", ")}.`,
        )
      } else {
        setNotice(message)
        setToast(message)
      }
      await refresh()
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "action failed"
      setError(message)
      setToast(message)
    } finally {
      setActionId(null)
    }
  }

  async function togglePolicy() {
    setPolicyBusy(true)
    setError("")
    setNotice("")
    try {
      await api("/api/plugins/policy", {
        method: "PUT",
        body: JSON.stringify({
          policy: policy === "auto" ? "manual" : "auto",
        }),
      })
      setNotice("policy updated")
      setToast("policy updated")
      await refresh()
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "action failed"
      setError(message)
      setToast(message)
    } finally {
      setPolicyBusy(false)
    }
  }

  async function toggleAutoUpdate() {
    setPolicyBusy(true)
    setError("")
    setNotice("")
    try {
      await api("/api/plugins/policy", {
        method: "PUT",
        body: JSON.stringify({
          autoUpdate: autoUpdate === "stable" ? "off" : "stable",
        }),
      })
      const message = `auto-update ${autoUpdate === "stable" ? "off" : "on for stable versions"}`
      setNotice(message)
      setToast(message)
      await refresh()
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "action failed"
      setError(message)
      setToast(message)
    } finally {
      setPolicyBusy(false)
    }
  }

  async function savePublicOrigin() {
    setPolicyBusy(true)
    setError("")
    setNotice("")
    try {
      await api("/api/plugins/policy", {
        method: "PUT",
        body: JSON.stringify({ publicOrigin: originDraft.trim() }),
      })
      setNotice(
        "public origin updated — ob-plugin endpoint <id> url now reports it",
      )
      setToast("public origin updated")
      await refresh()
      setOriginDraft(null)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "action failed"
      setError(message)
      setToast(message)
    } finally {
      setPolicyBusy(false)
    }
  }

  async function startInstall(
    target: Pick<MarketPlugin, "id" | "version" | "name" | "priceCents">,
    local = false,
  ) {
    setInstallingId(target.id)
    setError("")
    try {
      const review = await reviewRelease(
        target.id,
        local ? undefined : target.version,
      )
      setInstallTarget({
        id: target.id,
        name: review.plugin.name ?? target.name,
        reviewDigest: review.reviewDigest,
        localPath: local ? review.localPath : undefined,
        version: review.version,
        permissions: review.permissions,
        setupCommands: review.setupCommands,
        versions: review.versions,
        priceCents: review.plugin.priceCents ?? target.priceCents,
      })
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : "install failed"
      setError(message)
      setToast(message)
    } finally {
      setInstallingId(null)
    }
  }

  return (
    <Stack
      spacing={2}
      className="ob-plugin-manager"
      sx={{
        width: "100%",
        minWidth: 0,
        overflowWrap: "anywhere",
        containerType: "inline-size",
      }}
    >
      <style>{`@container (max-width: 740px) {
        .ob-plugin-manager table,.ob-plugin-manager tbody,.ob-plugin-manager tr,.ob-plugin-manager td {display:block!important; width:100%!important;min-width:0!important;box-sizing:border-box;white-space:normal!important;text-align:start!important}
        .ob-plugin-manager thead {display:none}
        .ob-plugin-manager tbody tr {padding:8px 0;border-bottom:1px solid currentColor}
        .ob-plugin-manager tbody td {padding:4px 12px!important;border:0!important}
        .ob-plugin-manager tbody td[data-label]::before {content:attr(data-label) ': '}
        .ob-plugin-manager tbody td[data-label] > * {display:inline-flex}
      }`}</style>
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
        {(["Installed", "Catalogue", "Updates", "Middleware", "Policies"] as const).map(
          (name) => (
            <Button
              key={name}
              {...(name === 'Installed' && tourTarget('plugins.installed'))}
              {...(name === 'Catalogue' && tourTarget('plugins.catalogue'))}
              {...(name === 'Updates' && tourTarget('plugins.updates'))}
              size="small"
              aria-pressed={section === name}
              variant={section === name ? "contained" : "outlined"}
              onClick={() => {
                setSection(name)
                setInstalledPage(0)
                if (name === "Policies") setPoliciesVisited(true)
              }}
            >
              {name}
              {name === "Updates" && pluginsStatus === "ready"
                ? ` (${available.length})`
                : ""}
            </Button>
          ),
        )}
      </Stack>
      {installation.panel}
      <MiddlewareSettings active={section === "Middleware"} />
      {cleanupWarning ? (
        <Alert severity="warning" onClose={() => setCleanupWarning("")}>
          {cleanupWarning}
        </Alert>
      ) : null}
      {/* Policy/marketplace rows reflect server state — hidden while the
          install list is still loading so defaults never read as facts. */}
      {section === "Policies" && pluginsStatus === "ready" ? (
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", rowGap: 1 }}
        >
          <Chip size="small" variant="outlined">{`policy: ${policy}`}</Chip>
          {isAdmin ? (
            <Tip title="Automatically install newer approved stable versions of installed plugins">
              <Button
                disabled={policyBusy}
                size="small"
                variant="outlined"
                color={autoUpdate === "stable" ? "primary" : undefined}
                onClick={() => void toggleAutoUpdate()}
              >
                Auto-update: {autoUpdate}
              </Button>
            </Tip>
          ) : null}
          {isAdmin ? (
            <Button
              size="small"
              variant="text"
              disabled={policyBusy}
              startIcon={policyBusy ? <CircularProgress size={1} /> : undefined}
              onClick={() => void togglePolicy()}
            >
              switch to {policy === "auto" ? "manual" : "auto"}
            </Button>
          ) : null}
        </Stack>
      ) : null}
      {pluginsStatus === "error" ? (
        <Alert
          severity="error"
          action={
            <Button size="small" onClick={() => void refresh()}>
              Retry
            </Button>
          }
        >
          {pluginsError || "The installed plugin list did not load."}
        </Alert>
      ) : null}
      {pluginsStatus === "loading" ? (
        <Stack spacing={1} aria-busy="true">
          <Box className="ob-skeleton" sx={{ height: 40, width: 260 }} />
          <output className="ob-sr-status">Loading installed plugins</output>
        </Stack>
      ) : null}
      {section === "Policies" && isAdmin && pluginsStatus === "ready" ? (
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", rowGap: 1 }}
        >
          <TextField
            label="Public origin"
            placeholder="https://open-bot.example.com"
            value={originDraft}
            disabled={policyBusy}
            onChange={(event) => {
              setOriginDraft(event.currentTarget.value)
            }}
            sx={{ minWidth: 0, width: "100%", maxWidth: 420 }}
          />
          <Button
            size="small"
            variant="outlined"
            disabled={policyBusy || !originDirty}
            onClick={() => void savePublicOrigin()}
          >
            save
          </Button>
          <Tip title="Shareable origin for plugin webhook URLs: ob-plugin endpoint <id> url prints it instead of the internal control URL. Empty falls back to OPEN_BOT_PUBLIC_URL on the control plane.">
            <Typography variant="caption" color="text-secondary">
              what ob-plugin endpoint url reports
            </Typography>
          </Tip>
        </Stack>
      ) : null}
      {!configured &&
      pluginsStatus === "ready" &&
      (section === "Catalogue" || section === "Policies") ? (
        <Alert severity="info">
          The marketplace is not configured on this instance. Paste a
          marketplace API key under Keys (admin), or set
          OPEN_BOT_MARKETPLACE_URL and OPEN_BOT_MARKETPLACE_TOKEN on the control
          plane.
        </Alert>
      ) : null}
      {policiesVisited ? (
        <div hidden={section !== "Policies"}>
          <MarketplaceAccount isAdmin={isAdmin} />
        </div>
      ) : null}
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

      {section === "Installed" || updates ? (
        <>
          {!updates && (
            <FloatingPreferences account={account} plugins={plugins} />
          )}
          {!updates && theme && themes.length > 0 && (
            <Box
              sx={{
                display: "flex",
                gap: 1,
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              <Typography variant="subtitle2">Dashboard theme</Typography>
              <select
                aria-label="Dashboard theme"
                value={theme.name}
                style={{
                  maxWidth: "100%",
                  padding: "8px",
                  background: "var(--ob-surface)",
                  color: "var(--ob-text)",
                  border: "1px solid var(--ob-border)",
                  borderRadius: 8,
                }}
                disabled={Boolean(actionId) || pluginsStatus !== "ready"}
                onChange={(event) => {
                  const alias = event.target.value
                  void act(
                    "theme",
                    () =>
                      api("/api/plugins/overrides", {
                        method: "POST",
                        body: JSON.stringify({
                          action: "set",
                          key: "theme",
                          expected: theme.name,
                          alias,
                        }),
                      }),
                    "Theme applied",
                  )
                }}
              >
                <option value="default">Open-bot</option>
                {themes.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                  </option>
                ))}
              </select>
              {theme.undoId && (
                <Button
                  size="small"
                  disabled={Boolean(actionId)}
                  onClick={() =>
                    void act(
                      "theme",
                      () =>
                        api("/api/plugins/overrides", {
                          method: "POST",
                          body: JSON.stringify({
                            action: "undo",
                            undoId: theme.undoId,
                          }),
                        }),
                      "Previous theme restored",
                    )
                  }
                >
                  Undo
                </Button>
              )}
            </Box>
          )}
          <Stack direction="row" alignItems="center" spacing={1}>
            <Typography variant="subtitle2">
              {section} (
              {installedActive
                ? `${filteredInstalled.length} of ${total}`
                : total}
              )
            </Typography>
            <Button size="small" onClick={() => void refresh()}>
              Refresh
            </Button>
          </Stack>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            sx={{ flexWrap: "wrap", rowGap: 1 }}
          >
            <TextField
              label={updates ? "Filter updates" : "Filter installed"}
              value={installedQuery}
              onChange={(event) => {
                setInstalledQuery(event.currentTarget.value)
                setInstalledPage(0)
              }}
              sx={{ flex: 1, minWidth: 180 }}
            />
            {(["all", "on", "off"] as const).map((value) => (
              <Button
                key={value}
                size="small"
                variant={enabledFilter === value ? "contained" : "outlined"}
                onClick={() => {
                  setEnabledFilter(value)
                  setInstalledPage(0)
                }}
              >
                {value === "all"
                  ? "All"
                  : value === "on"
                    ? "Enabled"
                    : "Disabled"}
              </Button>
            ))}
            <Select
              name="source"
              label="Source"
              value={sourceFilter}
              sx={{ minWidth: 160 }}
              onSelect={(next) => {
                setSourceFilter(next as "" | "marketplace" | "local")
                setInstalledPage(0)
              }}
            >
              {[
                <option key="all" value="">
                  All sources
                </option>,
                <option key="marketplace" value="marketplace">
                  Marketplace
                </option>,
                <option key="local" value="local">
                  Local
                </option>,
              ]}
            </Select>
            <Button
              size="small"
              aria-pressed={attention}
              variant={attention ? "contained" : "outlined"}
              onClick={() => {
                setAttention(!attention)
                setInstalledPage(0)
              }}
            >
              Needs attention
            </Button>
            {installedActive ? (
              <Button
                size="small"
                onClick={() => {
                  setAttention(false)
                  setInstalledQuery("")
                  setEnabledFilter("all")
                  setSourceFilter("")
                  setInstalledPage(0)
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </Stack>
          <InstalledTable
            updates={updates}
            blocked={
              installation.busy || !!installingId || pluginsStatus !== "ready"
            }
            plugins={filteredInstalled}
            totalCount={total}
            loaded={pluginsStatus === "ready" || pluginsStatus === "error"}
            error={pluginsError}
            onRetry={() => void refresh()}
            actionId={actionId}
            page={Math.min(
              installedPage,
              Math.max(
                0,
                Math.ceil(filteredInstalled.length / installedRowsPerPage) - 1,
              ),
            )}
            rowsPerPage={installedRowsPerPage}
            onPageChange={setInstalledPage}
            onRowsPerPageChange={setInstalledRowsPerPage}
            onUndoShortcut={(target, undoId) =>
              void act(
                target.pluginId,
                () =>
                  api("/api/plugins/overrides", {
                    method: "POST",
                    body: JSON.stringify({ action: "undo", undoId }),
                  }),
                "Previous shortcut restored",
              )
            }
            onToggle={(target) =>
              void act(
                target.pluginId,
                () =>
                  api(
                    `/api/plugins/installed/${encodeURIComponent(target.pluginId)}/${target.enabled ? "disable" : "enable"}`,
                    { method: "POST" },
                  ),
                `${target.pluginId} ${target.enabled ? "disabled" : "enabled"}`,
              )
            }
            onRemove={(target) =>
              void act(
                target.pluginId,
                () =>
                  api(
                    `/api/plugins/installed/${encodeURIComponent(target.pluginId)}`,
                    { method: "DELETE" },
                  ),
                `${target.pluginId} removed`,
              )
            }
            onSettings={setSettingsFor}
            onReinstall={(target) =>
              void startInstall(
                {
                  id: target.pluginId,
                  name: target.name,
                  version: target.version,
                },
                target.source === "local",
              )
            }
            onRetrySetup={(target) =>
              void act(
                target.pluginId,
                () =>
                  api(
                    `/api/plugins/installed/${encodeURIComponent(target.pluginId)}/setup`,
                    { method: "POST" },
                  ),
                `${target.pluginId} setup re-run`,
              )
            }
            onCompatTest={(target) =>
              void act(
                target.pluginId,
                () =>
                  api(
                    `/api/plugins/installed/${encodeURIComponent(target.pluginId)}/compat-test`,
                    { method: "POST", body: "{}" },
                  ),
                `${target.pluginId} compatibility check finished`,
              )
            }
            onUpdate={(target) => {
              if (target.updateAvailable)
                void startInstall({
                  id: target.pluginId,
                  name: target.name,
                  version: target.updateAvailable,
                })
            }}
          />
        </>
      ) : null}

      {/* Marketplace listing only exists on a configured instance; the
          account card and the info alert above explain how to set it up. */}
      {section === "Catalogue" && configured ? (
        <>
          <Divider />
          <Typography variant="subtitle2">
            Marketplace (
            {marketInstalled !== "all" || price !== "all"
              ? `${shownMarket.length} of ${market.length}`
              : market.length}
            )
          </Typography>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            sx={{ flexWrap: "wrap", rowGap: 1 }}
          >
            <TextField
              label="Search plugins"
              value={query}
              data-ob-tour="plugins.search"
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void loadMarket(query, category)
              }}
              sx={{ flex: 1, minWidth: 180 }}
            />
            <Select
              name="category"
              label="Category"
              value={category}
              sx={{ minWidth: 160 }}
              onSelect={(next) => {
                setCategory(next)
              }}
            >
              {[
                <option key="all" value="">
                  All categories
                </option>,
                ...categories.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                )),
              ]}
            </Select>
            <Button
              variant="outlined"
              disabled={marketLoading}
              startIcon={
                marketLoading ? <CircularProgress size={1} /> : undefined
              }
              onClick={() => void loadMarket(query, category)}
            >
              {marketLoading ? "Searching…" : "Search"}
            </Button>
            <Tip title="Refresh">
              <IconButton
                aria-label="Refresh marketplace"
                disabled={marketLoading}
                onClick={() => void loadMarket(query, category)}
              >
                <RefreshIcon />
              </IconButton>
            </Tip>
          </Stack>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            sx={{ flexWrap: "wrap", rowGap: 1 }}
          >
            <Select
              label="Price"
              name="price"
              value={price}
              onSelect={(next) => {
                setPrice(next)
                setMarketPage(0)
              }}
            >
              {["all", "free", "paid"].map((p) => (
                <option key={p} value={p}>
                  {p === "all" ? "All prices" : p}
                </option>
              ))}
            </Select>
            {(["all", "missing", "installed"] as const).map((value) => (
              <Button
                key={value}
                size="small"
                variant={marketInstalled === value ? "contained" : "outlined"}
                onClick={() => {
                  setMarketInstalled(value)
                  setMarketPage(0)
                }}
              >
                {value === "all"
                  ? "All"
                  : value === "missing"
                    ? "Not installed"
                    : "Installed"}
              </Button>
            ))}
            {query ||
            category ||
            price !== "all" ||
            marketInstalled !== "all" ? (
              <Button
                size="small"
                onClick={() => {
                  setQuery("")
                  setCategory("")
                  setPrice("all")
                  setMarketInstalled("all")
                  setMarketPage(0)
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </Stack>
          {marketLoading ? <LinearProgress variant="indeterminate" /> : null}
          {marketError ? (
            <Alert severity="error">{marketError}</Alert>
          ) : (
            <MarketTable
              blocked={
                installation.busy || !!actionId || pluginsStatus !== "ready"
              }
              market={shownMarket}
              totalCount={market.length}
              loading={marketLoading}
              installingId={installingId}
              installedIds={installedIds}
              page={Math.min(
                marketPage,
                Math.max(
                  0,
                  Math.ceil(shownMarket.length / marketRowsPerPage) - 1,
                ),
              )}
              rowsPerPage={marketRowsPerPage}
              onPageChange={setMarketPage}
              onRowsPerPageChange={setMarketRowsPerPage}
              onInstall={(target) => void startInstall(target)}
              onDiscuss={setDetail}
            />
          )}
        </>
      ) : null}
      {detail ? (
        <AccessibleDialog
          open
          aria-label={detail.name}
          onClose={closeDetail}
          fullWidth
        >
          <Stack spacing={2} sx={{ p: 2, overflowWrap: "anywhere" }}>
            <Typography variant="h6">
              {detail.name} · v{detail.version}
            </Typography>
            <Typography variant="body2">
              {detail.author} · {detail.category} · {detail.status}
            </Typography>
            <Typography variant="body2">{detail.description}</Typography>
            <Typography variant="caption">
              {detail.repo} · {detail.tags?.join(", ")}
            </Typography>
            <Discussion
              pluginId={detail.id}
              onDirty={setDiscussionDirty}
              onBusy={setPosting}
            />
          </Stack>
          <DialogActions>
            <Button disabled={posting} onClick={closeDetail}>
              Close
            </Button>
            <Button
              disabled={
                posting ||
                installation.busy ||
                !!actionId ||
                !!installingId ||
                pluginsStatus !== "ready"
              }
              onClick={() => {
                if (closeDetail()) void startInstall(detail)
              }}
            >
              Review installation
            </Button>
          </DialogActions>
        </AccessibleDialog>
      ) : null}
      {installTarget ? (
        <InstallDialog
          target={installTarget}
          onClose={() => setInstallTarget(null)}
          busy={installation.busy}
          onInstall={(version, reviewDigest) => {
            void installation.install({
              pluginId: installTarget.id,
              reviewDigest,
              ...(installTarget.localPath
                ? { local: true as const }
                : { version }),
            })
            setInstallTarget(null)
          }}
        />
      ) : null}
      {settingsFor ? (
        <PluginSettingsDialog
          plugin={settingsFor}
          onRefresh={refresh}
          onClose={() => setSettingsFor(null)}
        />
      ) : null}
      <Snackbar
        open={toast != null}
        autoHideDuration={4000}
        onClose={() => setToast(null)}
        position={mobile ? "bottom-center" : "bottom-left"}
        message={toast ?? ""}
      />
    </Stack>
  )
}
