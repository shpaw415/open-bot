import { WorkersShortcut } from "./Workers"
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
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import "./plugins.css"
import AccessibleDialog, { DialogActions } from "./AccessibleDialog"
import { api } from "./api"
import { searchParam, usePaneNav } from "./back-nav"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { useMobile } from "./hooks"
import {
  BugReportIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DeleteIcon,
  RefreshIcon,
  SearchIcon,
  StoreIcon,
} from "./icons"
import { MiddlewareSettings } from "./middleware-settings"
import { FloatingPreferences } from "./PluginFloating"
import { PluginStacks } from "./PluginStacks"
import {
  CatalogEmptyState,
  type CatalogFacet,
  CatalogGrid,
  type CatalogInstallFilter,
  CatalogPagination,
  type CatalogPrice,
  CatalogSkeleton,
  type CatalogSort,
  CatalogToolbar,
  catalogCopy,
  type MarketCatalogResponse,
  MarketDetailDialog,
  type MarketPlugin,
  type PluginSectionKey,
  PluginTabs,
  parsePluginSection,
} from "./plugin-catalog"
import { PluginServices } from "./plugin-services"
import { PluginDependencies } from "./plugin-dependencies"
import { usePluginInstall } from "./plugin-install"
import {
  PluginSettingsDialog,
  pluginHasSettings,
} from "./plugin-settings-dialog"
import { pluginThemes } from "./plugin-theme"
import { type InstalledPluginInfo, PluginBadges, usePlugins } from "./plugin-ui"
import { packInstall } from "./pack-install"
import { PARAM_PLUGINS_TAB } from "./routes"
import { normalizeSearchText } from "./search"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

type VersionOption = { version: string; stability: "stable" | "dev" }

const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function isDevVersion(version: string): boolean {
  return !STABLE_VERSION_PATTERN.test(version)
}

function PluginHeader({
  plugin,
  fr = false,
}: {
  plugin: {
    name: string
    pluginId: string
    version: string
    source?: "marketplace" | "local"
  }
  fr?: boolean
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
          {fr ? "(locale)" : "(local)"}
        </Typography>
      ) : null}
      <Typography variant="caption" color="textSecondary">
        {plugin.pluginId} · v{plugin.version}
      </Typography>
      {isDevVersion(plugin.version) ? (
        <Tip
          title={
            fr
              ? "Version de développement — réinstallez la même version pour récupérer les correctifs republiés"
              : "Development build — reinstall the same version to pick up republished fixes"
          }
        >
          <Chip size="small" color="warning" variant="outlined">
            {fr ? "dév" : "dev"}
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
  securityStatus?: string | null
  security?: { status?: string | null }
  trust?: {
    version: string
    trustworthy: number
    untrustworthy: number
  } | null
  permissions: string[]
  setupCommands: string[]
  versions: VersionOption[]
}
async function reviewRelease(id: string, version?: string, fr = false) {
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
    throw new Error(
      fr
        ? "Impossible de vérifier les autorisations de cette version."
        : "Could not verify permissions for this version.",
    )
  return review
}

function InstallDialog({
  target,
  onClose,
  onInstall,
  onOpenPolicies,
  busy,
  fr,
}: {
  target: {
    reviewDigest: string
    localPath?: string
    id: string
    name: string
    version: string
    securityStatus?: string | null
    trust?: {
      version: string
      trustworthy: number
      untrustworthy: number
    } | null
    permissions: string[]
    setupCommands: string[]
    versions: VersionOption[]
    // Paid premium listing: USD cents (absent/null = free).
    priceCents?: number | null
    // Marketplace page to buy at, set when an install already came back 402.
    purchaseUrl?: string | null
  }
  onClose: () => void
  onInstall: (
    version: string,
    reviewDigest: string,
    allowUnreviewed?: boolean,
  ) => void
  onOpenPolicies?: () => void
  busy: boolean
  fr: boolean
}) {
  const installTitleId = useId()
  const [version, setVersion] = useState(target.version)
  const [digest, setDigest] = useState(target.reviewDigest)
  const [securityStatus, setSecurityStatus] = useState<string | null>(
    target.securityStatus ?? null,
  )
  const [trust, setTrust] = useState(target.trust ?? null)
  const [acceptedRisk, setAcceptedRisk] = useState(false)
  const [permissions, setPermissions] = useState(target.permissions)
  const [setupCommands, setSetupCommands] = useState(target.setupCommands)
  const [checking, setChecking] = useState(false)
  const [checkingLicense, setCheckingLicense] = useState(false)
  const [error, setError] = useState("")
  // Paid listings: null = checking, true = the user must buy first.
  const [needsPurchase, setNeedsPurchase] = useState<boolean | null>(
    (target.priceCents ?? 0) > 0 ? (target.purchaseUrl ? true : null) : false,
  )
  const [licenseConfirmed, setLicenseConfirmed] = useState(false)
  const [checkoutUrl, setCheckoutUrl] = useState(target.purchaseUrl ?? "")
  // null = unknown (older control plane or check failed).
  const [hasMarketKey, setHasMarketKey] = useState<boolean | null>(null)
  const [licenseNote, setLicenseNote] = useState("")
  const dev = isDevVersion(version)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const checkLicense = useCallback(
    async (manual = false) => {
      if ((target.priceCents ?? 0) <= 0) return
      setCheckingLicense(true)
      if (manual) setLicenseNote("")
      try {
        const license = await api<{
          paid?: boolean
          licensed?: boolean
          priceCents?: number | null
          checkoutUrl?: string
          hasMarketplaceKey?: boolean
          error?: string
        }>(`/api/plugins/market/${encodeURIComponent(target.id)}/license`, {
          cache: "no-store",
        })
        if (!mountedRef.current) return
        setCheckoutUrl(license.checkoutUrl ?? target.purchaseUrl ?? "")
        setNeedsPurchase(!license.licensed)
        setLicenseConfirmed(Boolean(license.licensed))
        setHasMarketKey(license.hasMarketplaceKey ?? null)
        if (manual && !license.licensed) {
          setLicenseNote(
            fr
              ? "Aucune licence trouvée pour votre clé marketplace. Finalisez l’achat puis réessayez."
              : "No license found yet for your marketplace key. Complete checkout, then try again.",
          )
        }
      } catch {
        // On initial auto-check, fail open so install surfaces the real server
        // error; on explicit manual re-check, keep the purchase alert visible
        // and explain that the check failed.
        if (!mountedRef.current) return
        setLicenseConfirmed(false)
        if (manual) {
          setLicenseNote(
            fr
              ? "Impossible de vérifier votre licence pour le moment. Veuillez réessayer."
              : "Could not check your license right now. Please try again.",
          )
        } else {
          setNeedsPurchase(false)
        }
      } finally {
        if (mountedRef.current) setCheckingLicense(false)
      }
    },
    [target.id, target.priceCents, target.purchaseUrl, fr],
  )

  // Paid listings: check the requesting user's marketplace license so the
  // dialog can offer the purchase flow before hitting the install gate.
  useEffect(() => {
    void checkLicense(false)
  }, [checkLicense])

  useEffect(() => {
    setError("")
    setAcceptedRisk(false)
    if (version === target.version) {
      setPermissions(target.permissions)
      setDigest(target.reviewDigest)
      setSetupCommands(target.setupCommands)
      setSecurityStatus(target.securityStatus ?? null)
      setTrust(target.trust ?? null)
      setChecking(false)
      return
    }
    let alive = true
    setChecking(true)
    reviewRelease(target.id, version, fr)
      .then((probe) => {
        if (!alive) return
        setPermissions(probe.permissions ?? [])
        setDigest(probe.reviewDigest)
        setSetupCommands(probe.setupCommands ?? [])
        setSecurityStatus(
          probe.securityStatus ?? probe.security?.status ?? null,
        )
        setTrust(probe.trust ?? null)
      })
      .catch(() => {
        if (alive) {
          setSecurityStatus(null)
          setTrust(null)
          setAcceptedRisk(false)
          setError(
            fr
              ? "Impossible de vérifier cette version. Choisissez une autre version ou rouvrez la fenêtre."
              : "Could not verify this version. Select another release or reopen the dialog.",
          )
        }
      })
      .finally(() => {
        if (alive) setChecking(false)
      })
    return () => {
      alive = false
    }
  }, [version, target, fr])

  const options: VersionOption[] = target.versions.some(
    (option) => option.version === target.version,
  )
    ? target.versions
    : [{ version: target.version, stability: "stable" }, ...target.versions]

  return (
    <AccessibleDialog
      open
      uiProtected
      suspendEscape={busy}
      onClose={() => !busy && onClose()}
      aria-labelledby={installTitleId}
      fullWidth
    >
      <Stack spacing={2} sx={{ p: 3 }}>
        <Typography variant="h6" id={installTitleId}>
          {fr ? `Installer ${target.name} ?` : `Install ${target.name}?`}
        </Typography>
        {busy || checking || checkingLicense ? (
          <LinearProgress variant="indeterminate" />
        ) : null}
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", rowGap: 1 }}
        >
          {target.localPath ? (
            <span>
              {fr ? "Locale" : "Local"} v{version} · {target.localPath}
            </span>
          ) : (
            <Select
              name="version"
              label="Version"
              value={version}
              disabled={busy || checking}
              sx={{ minWidth: 180, flex: "1 1 180px" }}
              onSelect={(next) => {
                if (next !== version) {
                  setChecking(true)
                  setDigest("")
                  setPermissions([])
                  setSetupCommands([])
                  setSecurityStatus(null)
                  setTrust(null)
                  setAcceptedRisk(false)
                  setVersion(next)
                }
              }}
            >
              {options.map((option) => (
                <option key={option.version} value={option.version}>
                  v{option.version}
                  {option.stability === "dev"
                    ? fr
                      ? " (dév)"
                      : " (dev)"
                    : ""}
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
            {fr
              ? "Version de développement — destinée aux tests. Elle n’apparaît pas dans la recherche du marketplace ; republiez le même tag et réinstallez ici pour récupérer les correctifs."
              : "Development build — for stress-testing and staging. It stays out of marketplace search; republish the same tag and reinstall here to pick up fixes."}
          </Alert>
        ) : null}
        {securityStatus === "unreviewed" && !target.localPath ? (
          <Alert severity="warning">
            <Stack spacing={1}>
              <Typography variant="body2">
                {fr
                  ? "L’analyse de sécurité de cette version est incomplète. Vérifiez les autorisations et les commandes d’installation. Vous l’installez à vos risques."
                  : "This plugin has not been fully reviewed for security. Check the permissions and setup commands. Install at your own risk."}
              </Typography>
              {trust ? (
                <Typography variant="caption" color="textSecondary">
                  {fr
                    ? `Confiance communautaire (v${trust.version}) : 👍 ${trust.trustworthy} fiable · 🚩 ${trust.untrustworthy} signalé non fiable`
                    : `Community trust (v${trust.version}): 👍 ${trust.trustworthy} trustworthy · 🚩 ${trust.untrustworthy} not trustworthy`}
                </Typography>
              ) : null}
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                  cursor: "pointer",
                  fontSize: 13,
                  fontWeight: 500,
                }}
              >
                <input
                  type="checkbox"
                  checked={acceptedRisk}
                  onChange={(e) => setAcceptedRisk(e.target.checked)}
                  style={{ marginTop: 3 }}
                />
                <span>
                  {fr
                    ? "Je comprends que cette extension n’a pas été entièrement revue pour la sécurité et je l’installe à mes risques."
                    : "I understand this plugin has not been fully security reviewed and I want to install it at my own risk."}
                </span>
              </label>
            </Stack>
          </Alert>
        ) : null}
        <PluginBadges permissions={permissions} />
        {needsPurchase ? (
          <Alert severity="warning">
            <Stack spacing={1}>
              <Typography variant="body2">
                {fr
                  ? `${target.name} est une extension payante — $${((target.priceCents ?? 0) / 100).toFixed(2)} en paiement unique sur le marketplace (licence à vie, mises à jour incluses). Achetez-la avec votre compte marketplace, puis revérifiez votre licence ici.`
                  : `${target.name} is a premium plugin — $${((target.priceCents ?? 0) / 100).toFixed(2)} one-time on the marketplace (lifetime license, updates included). Buy it with your marketplace account, then re-check your license here.`}
              </Typography>
              {hasMarketKey === false ? (
                <Alert
                  severity="error"
                  action={
                    onOpenPolicies ? (
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => {
                          onClose()
                          onOpenPolicies()
                        }}
                      >
                        {fr ? "Ouvrir Politiques" : "Open Policies"}
                      </Button>
                    ) : undefined
                  }
                >
                  {fr ? (
                    <>
                      Ce compte n’a pas de clé marketplace personnelle — les
                      installations payantes vérifient <strong>votre</strong>{" "}
                      clé et jamais la clé d’instance. Créez-en une sur
                      market.open-bot.app/account et collez-la dans Politiques →
                      Compte marketplace.
                    </>
                  ) : (
                    <>
                      This account has no personal marketplace key — paid
                      installs check <strong>your</strong> key and never the
                      instance key, so the install is refused even if a purchase
                      exists elsewhere. Create one at
                      market.open-bot.app/account and paste it under Policies →
                      Marketplace account (or Settings → Keys).
                    </>
                  )}
                </Alert>
              ) : null}
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                sx={{ flexWrap: "wrap", rowGap: 1 }}
              >
                <Button
                  size="small"
                  variant="contained"
                  onClick={() =>
                    checkoutUrl.startsWith("https://")
                      ? window.open(checkoutUrl, "_blank", "noopener")
                      : undefined
                  }
                  disabled={!checkoutUrl.startsWith("https://")}
                >
                  {fr ? "Acheter sur le marketplace" : "Buy on the marketplace"}
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={checkingLicense || busy}
                  startIcon={
                    checkingLicense ? <CircularProgress size={1} /> : undefined
                  }
                  onClick={() => void checkLicense(true)}
                >
                  {checkingLicense
                    ? fr
                      ? "Vérification…"
                      : "Checking…"
                    : fr
                      ? "Revérifier la licence"
                      : "Re-check license"}
                </Button>
              </Stack>
              {licenseNote ? (
                <Typography
                  variant="caption"
                  color="textSecondary"
                  role="status"
                >
                  {licenseNote}
                </Typography>
              ) : null}
              <Typography variant="caption" color="textSecondary">
                {fr
                  ? "Les installations payantes vérifient le compte associé à votre clé personnelle dans Politiques → Compte marketplace."
                  : "Paid installs check the marketplace account your personal key belongs to — set it under Policies → Marketplace account."}
              </Typography>
            </Stack>
          </Alert>
        ) : null}
        {setupCommands.length > 0 ? (
          <>
            <Typography variant="caption" color="textSecondary">
              {fr
                ? "Configuration — ces commandes shell s’exécutent en root dans votre bureau à l’installation puis à chaque démarrage :"
                : "Setup — these shell commands run as root in your desktop at install and again on every desktop start:"}
            </Typography>
            <Box
              Element="pre"
              tabIndex={0}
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
          {fr
            ? "Les extensions peuvent ajouter des compétences, personnalités, tâches planifiées, onglets et outils bureau. Vous pouvez les supprimer à tout moment depuis cette page."
            : "Plugins can add skills, personalities, scheduled jobs, dashboard tabs, and desktop tools. Remove them any time from this page."}
        </Typography>
        {busy ? (
          <Typography variant="caption" color="textSecondary">
            {securityStatus === "unreviewed" && !target.localPath
              ? fr
                ? "Téléchargement de la version non vérifiée et application sur votre bureau — cela peut prendre une minute."
                : "Downloading the unreviewed release and applying it to your desktop — this can take a minute."
              : fr
                ? "Téléchargement de la version vérifiée et application sur votre bureau — cela peut prendre une minute."
                : "Downloading the reviewed release and applying it to your desktop — this can take a minute."}
          </Typography>
        ) : null}
        {error ? <Alert severity="error">{error}</Alert> : null}
      </Stack>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {fr ? "Fermer" : "Close"}
        </Button>
        <Button
          variant="contained"
          disabled={
            busy ||
            checking ||
            checkingLicense ||
            !digest ||
            !!error ||
            needsPurchase !== false ||
            (securityStatus === "unreviewed" &&
              !target.localPath &&
              !acceptedRisk)
          }
          startIcon={busy ? <CircularProgress size={1} /> : undefined}
          onClick={() =>
            onInstall(
              version,
              digest,
              securityStatus === "unreviewed" && !target.localPath
                ? acceptedRisk
                : undefined,
            )
          }
        >
          {needsPurchase === null || checkingLicense
            ? fr
              ? "Vérification de la licence…"
              : "Checking license…"
            : busy
              ? fr
                ? "Installation…"
                : "Installing…"
              : (target.priceCents ?? 0) > 0 && licenseConfirmed
                ? fr
                  ? "Installer (licence active)"
                  : "Install (licensed)"
                : fr
                  ? "Installer"
                  : "Install"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function InstalledPluginRow({
  plugin,
  fr,
  actions,
  children,
}: {
  plugin: InstalledPluginInfo
  fr: boolean
  actions: ReactNode
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const label = fr ? "Détails" : "Details"
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon

  return (
    <>
      <TableRow hover>
        <TableCell>
          <PluginHeader plugin={plugin} fr={fr} />
          <Button
            type="button"
            size="small"
            variant="text"
            aria-label={`${label} – ${plugin.name}`}
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            startIcon={<Chevron width={16} height={16} aria-hidden="true" />}
            onClick={() => setExpanded((open) => !open)}
          >
            {label}
          </Button>
          {actions}
        </TableCell>
        {children}
      </TableRow>
      {expanded ? (
        <TableRow>
          <TableCell colSpan={5}>
            <Stack id={detailsId} className="ob-installed-details" spacing={1}>
              {plugin.description ? <div>{plugin.description}</div> : null}
              <Typography variant="body2" color="textSecondary">
                {plugin.author} · {plugin.localPath || plugin.repo}
              </Typography>
              <PluginBadges permissions={plugin.permissions} />
              {plugin.warnings?.length ? (
                <Alert severity="warning">{plugin.warnings.join(" · ")}</Alert>
              ) : null}
              {plugin.setupCommands?.length ? (
                <pre style={{ whiteSpace: "pre-wrap" }}>
                  {plugin.setupCommands.join("\n")}
                </pre>
              ) : null}
              {plugin.readme ? (
                <details>
                  <summary>README</summary>
                  <div style={{ whiteSpace: "pre-wrap" }}>{plugin.readme}</div>
                </details>
              ) : null}
            </Stack>
          </TableCell>
        </TableRow>
      ) : null}
    </>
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
  onRollback,
  onBrowseCatalog,
  browseCatalogLabel,
  fr = false,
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
  onRollback?: (pluginId: string, rollback: string) => void
  onBrowseCatalog?: () => void
  browseCatalogLabel?: string
  fr?: boolean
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
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ p: 1.5, flexWrap: "wrap", rowGap: 1 }}
        >
          <Typography variant="body2" color="error" sx={{ flex: 1 }}>
            {error}
          </Typography>
          <Button size="small" variant="outlined" onClick={onRetry}>
            {fr ? "Réessayer" : "Retry"}
          </Button>
        </Stack>
      ) : null}
      <TableContainer sx={{ overflowX: "auto" }}>
        <Table className="ob-installed-table" size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>{fr ? "Extension" : "Plugin"}</TableCell>
              <TableCell>Description</TableCell>
              <TableCell>{fr ? "État" : "Status"}</TableCell>
              <TableCell align="center">{fr ? "Activée" : "Enabled"}</TableCell>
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
                  <Stack
                    direction="row"
                    spacing={1.5}
                    alignItems="center"
                    sx={{ flexWrap: "wrap", py: 1 }}
                  >
                    <Typography variant="body2" color="textSecondary">
                      {error
                        ? fr
                          ? "Impossible de charger la liste des extensions installées."
                          : "The install list could not be loaded."
                        : totalCount > 0
                          ? fr
                            ? "Aucune extension installée ne correspond aux filtres."
                            : "No installed plugins match the filters."
                          : updates
                            ? fr
                              ? "Aucune mise à jour disponible."
                              : "No available updates."
                            : fr
                              ? "Aucune extension de bureau installée."
                              : "No desktop plugins installed."}
                    </Typography>
                    {!error && totalCount === 0 && !updates && onBrowseCatalog ? (
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={onBrowseCatalog}
                      >
                        {browseCatalogLabel ||
                          (fr ? "Parcourir le catalogue" : "Browse catalog")}
                      </Button>
                    ) : null}
                  </Stack>
                </TableCell>
              </TableRow>
            ) : (
              visible.map((plugin) => {
                const rowBusy = blocked || !!actionId
                const pack = packInstall(plugin, fr)
                return (
                  <InstalledPluginRow
                    key={plugin.id}
                    plugin={plugin}
                    fr={fr}
                    actions={
                      <>
                        {pluginHasSettings(plugin) ? (
                          <Button
                            size="small"
                            variant="text"
                            disabled={rowBusy}
                            data-ob-tour="plugin.settings"
                            data-tour-owner={plugin.pluginId}
                            onClick={() => onSettings(plugin)}
                          >
                            {fr ? "Paramètres" : "Settings"}
                          </Button>
                        ) : null}
                        {plugin.updateAvailable ? (
                          <Tip
                            title={
                              pack?.updateTitle ??
                              (fr
                                ? `Nouvelle version stable disponible — met à jour vers v${plugin.updateAvailable} (relance la configuration et réapplique chaque surface)`
                                : `New stable version available — updates to v${plugin.updateAvailable} (re-runs setup and re-applies every surface)`)
                            }
                          >
                            <Button
                              size="small"
                              variant="outlined"
                              color="primary"
                              disabled={rowBusy || !!pack}
                              onClick={() => onUpdate(plugin)}
                              sx={{ ml: 1 }}
                            >
                              {fr
                                ? `mettre à jour vers v${plugin.updateAvailable}`
                                : `update to v${plugin.updateAvailable}`}
                            </Button>
                          </Tip>
                        ) : null}
                      </>
                    }
                  >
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
                      <PluginServices plugin={plugin} fr={fr} />
                      <PluginDependencies
                        plugin={plugin}
                        fr={fr}
                        busy={rowBusy}
                        onRollback={onRollback}
                      />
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
                                    {label ||
                                      (fr
                                        ? "Disponible dans la recherche"
                                        : "Available in search")}
                                  </strong>
                                </>
                              ) : fr ? (
                                <>
                                  Utilisez <strong>{label}</strong> dans le
                                  chat.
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
                                aria-label={
                                  fr
                                    ? `Annuler la modification du raccourci ${label}`
                                    : `Undo shortcut change for ${label}`
                                }
                                onClick={() => onUndoShortcut(plugin, undoId)}
                              >
                                {fr ? "Annuler" : "Undo"}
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
                            .map((clash) =>
                              fr
                                ? `@${clash.section} déjà utilisée par ${clash.owner}`
                                : `@${clash.section} already claimed by ${clash.owner}`,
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
                            {fr
                              ? `${plugin.warnings.length} avertissement${plugin.warnings.length === 1 ? "" : "s"} d’installation`
                              : `${plugin.warnings.length} install warning${plugin.warnings.length === 1 ? "" : "s"}`}
                          </Typography>
                        </Tip>
                      ) : null}
                      {plugin.init && !plugin.init.ok ? (
                        <Tip
                          title={
                            fr
                              ? `Les commandes de configuration ont échoué — cliquez pour les relancer (journal : ~/.open-bot/plugin-init/${plugin.pluginId}.log)`
                              : `Setup commands failed at install or boot — click to re-run them (log: ~/.open-bot/plugin-init/${plugin.pluginId}.log)`
                          }
                        >
                          <Button
                            size="small"
                            color="warning"
                            variant="text"
                            disabled={rowBusy}
                            onClick={() => onRetrySetup(plugin)}
                            sx={{ mt: 0.5, px: 0.5 }}
                          >
                            {fr
                              ? "échec config — relancer"
                              : "setup failed — retry"}
                          </Button>
                        </Tip>
                      ) : null}
                      {plugin.compatTest && !plugin.compatTest.ok ? (
                        <Stack
                          direction="row"
                          spacing={0.5}
                          sx={{
                            mt: 0.5,
                            flexWrap: "wrap",
                            alignItems: "center",
                          }}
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
                              {fr
                                ? "échec compat. — relancer"
                                : "compat check failed — re-run"}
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
                              {fr ? "signaler un problème" : "report issue"}
                            </Button>
                          ) : null}
                        </Stack>
                      ) : null}
                    </TableCell>
                    <TableCell data-label={fr ? "État" : "Status"}>
                      <Stack
                        direction="row"
                        spacing={0.5}
                        sx={{ flexWrap: "wrap", rowGap: 0.5 }}
                      >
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
                          label={
                            plugin.enabled
                              ? fr
                                ? "activée"
                                : "on"
                              : fr
                                ? "désactivée"
                                : "off"
                          }
                        />
                        {plugin.init && !plugin.init.ok ? (
                          <Chip
                            size="small"
                            color="warning"
                            variant="outlined"
                            label={fr ? "échec config" : "setup failed"}
                          />
                        ) : null}
                        {plugin.compatTest && !plugin.compatTest.ok ? (
                          <Chip
                            size="small"
                            color="warning"
                            variant="outlined"
                            label={fr ? "échec compat." : "compat failed"}
                          />
                        ) : null}
                        {pack ? (
                          <Tip title={pack.chip.title}>
                            <Chip
                              size="small"
                              variant="outlined"
                              color={pack.chip.color}
                              label={pack.chip.label}
                            />
                          </Tip>
                        ) : null}
                        {actionId === plugin.pluginId ? (
                          <CircularProgress size={1} />
                        ) : null}
                      </Stack>
                    </TableCell>
                    <TableCell
                      align="center"
                      data-label={fr ? "Activée" : "Enabled"}
                    >
                      <Tip
                        title={
                          pack?.switchTitle ??
                          (plugin.enabled
                            ? fr
                              ? "Désactiver"
                              : "Disable"
                            : fr
                              ? "Activer"
                              : "Enable")
                        }
                      >
                        <Switch
                          checked={plugin.enabled}
                          disabled={rowBusy || !!pack}
                          aria-label={
                            plugin.enabled
                              ? fr
                                ? `Désactiver ${plugin.name}`
                                : `Disable ${plugin.name}`
                              : fr
                                ? `Activer ${plugin.name}`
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
                        className="ob-installed-actions"
                        sx={{ justifyContent: "flex-end" }}
                      >
                        <Tip
                          title={
                            pack?.updateTitle ??
                            (plugin.source === "local"
                              ? fr
                                ? `Réinstaller depuis ${plugin.localPath ?? "le dossier local"} — relit le dossier et relance la configuration`
                                : `Re-install from ${plugin.localPath ?? "the local path"} — re-read the directory and re-run setup`
                              : isDevVersion(plugin.version)
                                ? fr
                                  ? `Réinstaller v${plugin.version} — retélécharge la version et relance la configuration pour récupérer les correctifs dév`
                                  : `Re-install v${plugin.version} — re-pull the release and re-run setup to pick up republished dev fixes`
                                : fr
                                  ? `Réinstaller v${plugin.version} — retélécharge la version et relance la configuration`
                                  : `Re-install v${plugin.version} — re-pull the release and re-run setup`)
                          }
                        >
                          <IconButton
                            size="small"
                            aria-label={
                              fr
                                ? `Réinstaller ${plugin.name}`
                                : `Re-install ${plugin.name}`
                            }
                            disabled={rowBusy || !!pack}
                            onClick={() => onReinstall(plugin)}
                          >
                            <RefreshIcon />
                          </IconButton>
                        </Tip>
                        {/* An install a removed pack left behind keeps this one
                            control: removing it is how its owner installs a
                            personal copy. */}
                        <Tip
                          title={
                            pack?.removeTitle ??
                            (fr ? `Supprimer ${plugin.name}` : `Remove ${plugin.name}`)
                          }
                        >
                          <IconButton
                            size="small"
                            aria-label={
                              fr
                                ? `Supprimer ${plugin.name}`
                                : `Remove ${plugin.name}`
                            }
                            disabled={rowBusy || plugin.managed === true}
                            onClick={() => setConfirmId(plugin.id)}
                          >
                            <DeleteIcon />
                          </IconButton>
                        </Tip>
                      </Stack>
                    </TableCell>
                  </InstalledPluginRow>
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
              {fr ? `Supprimer ${removal.name} ?` : `Remove ${removal.name}?`}
            </Typography>
            <PluginHeader plugin={removal} fr={fr} />
            <div id={warning}>
              <Alert severity="warning">
                {fr
                  ? "La suppression de cette extension efface définitivement sa base de données synchronisée et toutes ses données. Cette action est irréversible."
                  : "Removing this plugin permanently deletes its synced database and all data in it. This cannot be undone."}
                {removal.manifest.dashboard?.database
                  ? `${fr ? " Tables : " : " Tables: "}${removal.manifest.dashboard.database.tables.map((t) => t.name).join(", ")}.`
                  : null}
              </Alert>
              <p>
                {removal.enabled
                  ? fr
                    ? "Désactivez-la plutôt pour conserver ses paramètres et sa base de données."
                    : "Disable instead to keep settings and the database."
                  : fr
                    ? "Laissez-la désactivée pour conserver ses paramètres et sa base de données."
                    : "Leave it disabled to keep settings and the database."}
                {removal.packReleased ? (
                  <>
                    {" "}
                    {fr
                      ? "Si un pack d’équipe vous la fournit à nouveau, elle sera réactivée avec ses données."
                      : "If a team pack provides it to you again, it will be switched back on with its data."}
                  </>
                ) : null}
              </p>
            </div>
            <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
              <Button onClick={() => setConfirmId(null)}>
                {fr ? "Annuler" : "Cancel"}
              </Button>
              {removal.enabled ? (
                <Button
                  variant="outlined"
                  disabled={blocked || !!actionId}
                  onClick={() => {
                    setConfirmId(null)
                    onToggle(removal)
                  }}
                >
                  {fr ? "Désactiver plutôt" : "Disable instead"}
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
                {fr ? "Supprimer définitivement" : "Remove permanently"}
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
          labelRowsPerPage={fr ? "Lignes par page :" : "Rows per page:"}
          labelDisplayedRows={({ from, to, count }) =>
            fr ? `${from}–${to} sur ${count}` : `${from}–${to} of ${count}`
          }
          getItemAriaLabel={(type) =>
            fr
              ? type === "previous"
                ? "Page précédente"
                : type === "next"
                  ? "Page suivante"
                  : type === "first"
                    ? "Première page"
                    : "Dernière page"
              : type === "previous"
                ? "Go to previous page"
                : type === "next"
                  ? "Go to next page"
                  : type === "first"
                    ? "Go to first page"
                    : "Go to last page"
          }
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

type MarketKeyInfo = {
  configured: boolean
  hint: string | null
  source: "account" | "instance"
}

type UserKeyInfo = { set: boolean; hint: string | null }

function MarketplaceAccount({
  isAdmin,
  fr,
}: {
  isAdmin: boolean
  fr: boolean
}) {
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
        fr
          ? "Clé d’instance enregistrée — vos installations payantes utilisent toujours votre clé personnelle ci-dessus."
          : "Instance fallback key saved — your own paid installs still need your personal key above.",
      )
      if (body?.warning) setWarn(body.warning)
      void refresh()
      await load()
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’enregistrement."
            : "Failed to save.",
      )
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
      setNotice(
        fr ? "Clé API marketplace supprimée." : "Marketplace API key removed.",
      )
      void refresh()
      await load()
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de la suppression."
            : "Failed to remove.",
      )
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
          ? fr
            ? "Votre clé marketplace a été enregistrée, mais le marketplace n’a pas pu la vérifier — consultez l’avertissement."
            : "Your marketplace key was saved, but the marketplace did not verify it — see the warning."
          : fr
            ? "Votre clé marketplace est enregistrée — les installations payantes l’utiliseront."
            : "Your marketplace key is saved — paid installs will use it.",
      )
      if (body?.warning) setWarn(body.warning)
      void refresh()
      await load()
    } catch (caught) {
      setUserError(
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’enregistrement."
            : "Failed to save.",
      )
    } finally {
      setUserBusy(false)
    }
  }

  async function removeUserKey() {
    setUserBusy(true)
    setUserError("")
    try {
      await api("/api/plugins/marketplace/user-key", { method: "DELETE" })
      setNotice(
        fr
          ? "Votre clé marketplace a été supprimée."
          : "Your marketplace key was removed.",
      )
      void refresh()
      await load()
    } catch (caught) {
      setUserError(
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de la suppression."
            : "Failed to remove.",
      )
    } finally {
      setUserBusy(false)
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={1}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", rowGap: 0.5 }}
        >
          <Typography variant="subtitle2" sx={{ flex: 1 }}>
            {fr ? "Compte marketplace" : "Marketplace account"}
          </Typography>
          {info?.configured ? (
            <Chip
              size="small"
              variant="outlined"
              label={
                info.source === "account"
                  ? `${fr ? "Clé API" : "API key"} …${info.hint ?? ""}`
                  : fr
                    ? "jeton d’instance"
                    : "instance token"
              }
            />
          ) : (
            <Chip size="small" variant="outlined">
              {fr ? "non configuré" : "not configured"}
            </Chip>
          )}
        </Stack>
        <Typography variant="body2" color="textSecondary">
          {fr ? (
            <>
              Connectez-vous sur{" "}
              <a
                href="https://market.open-bot.app/account"
                target="_blank"
                rel="noreferrer"
              >
                market.open-bot.app
              </a>{" "}
              et créez une clé API dans Account. Collez-la ci-dessous comme{" "}
              <strong>votre</strong> clé — les extensions payantes utilisent
              votre licence et les publications d’agent sont attribuées à votre
              compte. Ces clés sont aussi modifiables dans Clés API.
            </>
          ) : (
            <>
              Sign in at{" "}
              <a
                href="https://market.open-bot.app/account"
                target="_blank"
                rel="noreferrer"
              >
                market.open-bot.app
              </a>{" "}
              and create an API key under Account. Paste it below as{" "}
              <strong>your</strong> key — paid plugin installs ride your
              license, and agent publishes attribute to your account. The same
              keys are editable on the Keys tab.
            </>
          )}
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
                ? `${fr ? "votre clé" : "your key"} …${userKey.hint ?? ""}`
                : fr
                  ? "aucune clé personnelle"
                  : "no personal key"
            }
            color={userKey?.set ? "success" : "secondary"}
          />
          <Typography variant="caption" color="textSecondary" sx={{ flex: 1 }}>
            {fr
              ? "Requise pour installer des extensions payantes."
              : "Required for premium plugin installs."}
          </Typography>
        </Stack>
        {userError ? <Alert severity="error">{userError}</Alert> : null}
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", rowGap: 1 }}
          data-ob-ui-protected="true"
        >
          <TextField
            label={
              fr
                ? "Votre clé marketplace (obm_…)"
                : "Your marketplace key (obm_…)"
            }
            type="password"
            value={userValue}
            disabled={userBusy}
            onChange={(event) => setUserValue(event.currentTarget.value)}
            sx={{ flex: "1 1 200px", minWidth: 0 }}
          />
          <Button
            size="small"
            variant="contained"
            disabled={userBusy || !userValue.trim()}
            startIcon={userBusy ? <CircularProgress size={1} /> : undefined}
            onClick={() => void saveUserKey()}
          >
            {fr ? "Enregistrer" : "Save"}
          </Button>
          {userKey?.set ? (
            <Button
              size="small"
              variant="text"
              disabled={userBusy}
              onClick={() => void removeUserKey()}
            >
              {fr ? "Supprimer" : "Remove"}
            </Button>
          ) : null}
        </Stack>
        {isAdmin ? (
          <>
            <Divider />
            <Typography variant="caption" color="textSecondary">
              {fr
                ? "Clé d’instance (admin) — utilisée pour parcourir le catalogue et installer des extensions gratuites lorsqu’un utilisateur n’a pas de clé personnelle. Elle n’accorde jamais de licence payante."
                : "Instance fallback key (admin) — used to browse the catalog and for free-plugin installs when a user has no personal key. It never licenses a paid install."}
            </Typography>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              sx={{ flexWrap: "wrap", rowGap: 1 }}
              data-ob-ui-protected="true"
            >
              <TextField
                label={
                  fr
                    ? "Clé d’instance (obm_…, distincte de votre clé personnelle)"
                    : "Instance fallback key (obm_…, not your personal key)"
                }
                type="password"
                value={value}
                onChange={(event) => setValue(event.currentTarget.value)}
                disabled={busy}
                sx={{ flex: "1 1 200px", minWidth: 0 }}
              />
              <Button
                size="small"
                variant="contained"
                disabled={busy || !value.trim()}
                startIcon={busy ? <CircularProgress size={1} /> : undefined}
                onClick={() => void save()}
              >
                {fr ? "Enregistrer" : "Save"}
              </Button>
              {info?.source === "account" ? (
                <Button
                  size="small"
                  variant="text"
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  {fr ? "Supprimer" : "Remove"}
                </Button>
              ) : null}
            </Stack>
          </>
        ) : null}
      </Stack>
    </Paper>
  )
}

const CATALOG_PAGE_SIZE = 12

function parseSort(raw: string): CatalogSort {
  return raw === "new" || raw === "name" || raw === "price" ? raw : "popular"
}

function parsePrice(raw: string): CatalogPrice {
  return raw === "free" || raw === "paid" ? raw : "all"
}

function parseInstallFilter(raw: string): CatalogInstallFilter {
  return raw === "missing" || raw === "installed" ? raw : "all"
}

function parsePageIndex(raw: string): number {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 1 ? n - 1 : 0
}

export function Plugins({
  isAdmin,
  language,
  onWorkers,
  onAppearance,
}: {
  onWorkers?: () => void
  onAppearance?: () => void
  isAdmin: boolean
  language?: string
}) {
  const { identityKey } = usePlugins()
  return identityKey ? (
    <PluginManager
      key={identityKey}
      account={identityKey}
      onWorkers={onWorkers}
      onAppearance={onAppearance}
      isAdmin={isAdmin}
      language={language}
    />
  ) : null
}

function PluginManager({
  account,
  isAdmin,
  language,
  onWorkers,
  onAppearance,
}: {
  onWorkers?: () => void
  onAppearance?: () => void
  account: string
  isAdmin: boolean
  language?: string
}) {
  const fr = language === "fr"
  const copy = catalogCopy(fr)
  const tabsId = useId()
  const mobile = useMobile()
  const paneNav = usePaneNav()
  const { pushSearch } = paneNav
  const locationSearch = paneNav.search
  const section = parsePluginSection(
    searchParam(locationSearch, PARAM_PLUGINS_TAB),
  )

  const {
    plugins: allPlugins,
    policy,
    autoUpdate,
    publicOrigin,
    configured,
    status: pluginsStatus,
    theme,
    error: pluginsError,
    refresh,
  } = usePlugins()
  const plugins = useMemo(
    () => allPlugins.filter((plugin) => !plugin.manifest?.worker),
    [allPlugins],
  )
  const installation = usePluginInstall(account, refresh, fr)
  const installPanelRef = useRef<HTMLDivElement>(null)
  const catalogTopRef = useRef<HTMLDivElement>(null)
  const catalogSearchRef = useRef<HTMLInputElement>(null)
  const installedFilterRef = useRef<HTMLInputElement>(null)
  const lastInstallId = useRef<string | null>(installation.activeId)
  useEffect(() => {
    if (
      installation.activeId &&
      installation.activeId !== lastInstallId.current
    ) {
      const reduced =
        typeof matchMedia === "function" &&
        matchMedia("(prefers-reduced-motion: reduce)").matches
      installPanelRef.current?.scrollIntoView?.({
        behavior: reduced ? "instant" : "smooth",
        block: "nearest",
      })
    }
    lastInstallId.current = installation.activeId
  }, [installation.activeId])

  const themes = useMemo(() => pluginThemes(plugins), [plugins])
  const updates = section === "updates"
  const available = plugins.filter((p) => p.updateAvailable)
  const total = updates ? available.length : plugins.length
  const [attention, setAttention] = useState(false)
  const [policiesVisited, setPoliciesVisited] = useState(
    () => section === "policies",
  )
  useEffect(() => {
    if (section === "policies") setPoliciesVisited(true)
  }, [section])

  // Single source of truth: URL search params drive all catalog filters &
  // pagination so Back/Forward, external navigation, and reload stay in sync.
  const urlQuery = searchParam(locationSearch, "q")
  const category = searchParam(locationSearch, "cat").toLowerCase()
  const price = parsePrice(searchParam(locationSearch, "price"))
  const sort = parseSort(searchParam(locationSearch, "sort"))
  const marketInstalled = parseInstallFilter(
    searchParam(locationSearch, "install"),
  )
  const marketPage = parsePageIndex(searchParam(locationSearch, "page"))

  // Local input draft only for responsive typing; re-syncs whenever URL `q` or
  // active section changes (also cancelling any pending debounce on Back/Forward)
  // without eating trailing spaces mid-typing.
  const [queryInput, setQueryInput] = useState(urlQuery)
  const queryInputRef = useRef(queryInput)
  queryInputRef.current = queryInput
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
    if (section !== "catalogue") {
      setQueryInput("")
    } else if (queryInputRef.current.trim() !== urlQuery) {
      setQueryInput(urlQuery)
    }
  }, [urlQuery, section, locationSearch])
  useEffect(
    () => () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    },
    [],
  )

  const handleQueryInput = useCallback(
    (next: string) => {
      setQueryInput(next)
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
      const trimmed = next.trim()
      searchTimerRef.current = setTimeout(
        () => {
          searchTimerRef.current = null
          pushSearch({ q: trimmed || null, page: null }, { replace: true })
        },
        trimmed ? 250 : 0,
      )
    },
    [pushSearch],
  )

  const [market, setMarket] = useState<MarketPlugin[]>([])
  const [marketTotal, setMarketTotal] = useState(0)
  const [loadedSliceScope, setLoadedSliceScope] = useState<
    "paged" | "wide" | null
  >(null)
  const [loadedServerPage, setLoadedServerPage] = useState<number | null>(null)
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | null>(null)
  const [facets, setFacets] = useState<CatalogFacet[]>([])
  const [facetsFromServer, setFacetsFromServer] = useState(false)
  const [catalogLoadedOnce, setCatalogLoadedOnce] = useState(false)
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
    securityStatus?: string | null
    trust?: {
      version: string
      trustworthy: number
      untrustworthy: number
    } | null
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
  const [installedPage, setInstalledPage] = useState(0)
  const [installedRowsPerPage, setInstalledRowsPerPage] = useState<
    10 | 25 | 50 | 100
  >(10)
  const [installedQuery, setInstalledQuery] = useState("")
  const [enabledFilter, setEnabledFilter] = useState<"all" | "on" | "off">(
    "all",
  )
  const [sourceFilter, setSourceFilter] = useState<
    "" | "marketplace" | "local"
  >("")

  const selectSection = useCallback(
    (next: PluginSectionKey) => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
      setInstalledPage(0)
      if (next === "policies") setPoliciesVisited(true)
      pushSearch({
        [PARAM_PLUGINS_TAB]: next === "installed" ? null : next,
        ...(next !== "catalogue"
          ? {
              q: null,
              cat: null,
              price: null,
              sort: null,
              install: null,
              page: null,
            }
          : {}),
      })
    },
    [pushSearch],
  )

  const clearCatalogFilters = useCallback(() => {
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
    setQueryInput("")
    pushSearch({
      q: null,
      cat: null,
      price: null,
      install: null,
      page: null,
    })
    catalogSearchRef.current?.focus()
  }, [pushSearch])

  const applyTagSearch = useCallback(
    (tag: string) => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
      setQueryInput(tag)
      pushSearch({ q: tag || null, page: null })
    },
    [pushSearch],
  )

  const marketRequest = useRef(0)
  const [marketError, setMarketError] = useState("")
  const loadMarket = useCallback(
    async (opts: {
      q: string
      cat: string
      price: CatalogPrice
      sort: CatalogSort
      installFilter: CatalogInstallFilter
      page: number
    }) => {
      const seq = ++marketRequest.current
      setMarketLoading(true)
      setMarketError("")
      try {
        const params = new URLSearchParams()
        if (opts.q.trim()) params.set("q", opts.q.trim())
        if (opts.cat) params.set("category", opts.cat)
        if (opts.price !== "all") params.set("price", opts.price)
        if (opts.sort !== "popular") params.set("sort", opts.sort)
        if (opts.installFilter === "all") {
          params.set("limit", String(CATALOG_PAGE_SIZE))
          if (opts.page > 0)
            params.set("offset", String(opts.page * CATALOG_PAGE_SIZE))
        } else {
          // Client-side installed/missing filter needs a wider slice from the server.
          params.set("limit", "100")
        }
        const suffix = params.toString()
        const body = await api<MarketCatalogResponse>(
          `/api/plugins/market${suffix ? `?${suffix}` : ""}`,
        )
        if (seq !== marketRequest.current) return
        const list = body.plugins ?? []
        const resolvedTotal =
          typeof body.total === "number" && Number.isFinite(body.total)
            ? body.total
            : list.length
        setMarket(list)
        setMarketTotal(resolvedTotal)
        setLoadedSliceScope(opts.installFilter === "all" ? "paged" : "wide")
        setLoadedServerPage(opts.installFilter === "all" ? opts.page : 0)
        setLoadedQueryKey(
          JSON.stringify([
            opts.q.trim(),
            opts.cat,
            opts.price,
            opts.sort,
            opts.installFilter,
            opts.installFilter === "all" ? opts.page : 0,
          ]),
        )
        if (Array.isArray(body.facets)) {
          setFacets(body.facets)
          setFacetsFromServer(true)
        } else if (
          !opts.q.trim() &&
          !opts.cat &&
          opts.price === "all" &&
          opts.page === 0
        ) {
          const counts = new Map<string, number>()
          for (const plugin of list) {
            if (plugin.category) {
              const slug = plugin.category.toLowerCase()
              counts.set(slug, (counts.get(slug) ?? 0) + 1)
            }
          }
          setFacets(
            [...counts.entries()]
              .map(([cat, count]) => ({ category: cat, count }))
              .sort(
                (a, b) =>
                  b.count - a.count || a.category.localeCompare(b.category),
              ),
          )
          setFacetsFromServer(false)
        }
        setCatalogLoadedOnce(true)
      } catch (caught) {
        if (seq !== marketRequest.current) return
        const message =
          caught instanceof Error
            ? caught.message
            : fr
              ? "Marketplace indisponible"
              : "Marketplace unavailable"
        setMarketError(message)
      } finally {
        if (seq === marketRequest.current) setMarketLoading(false)
      }
    },
    [fr],
  )

  // Fetch immediately whenever URL-driven catalog state changes (search input
  // is already debounced before updating URL `q`, so clicks never incur delay).
  const serverPage = marketInstalled === "all" ? marketPage : 0
  useEffect(() => {
    if (!configured || section !== "catalogue") return
    void loadMarket({
      q: urlQuery,
      cat: category,
      price,
      sort,
      installFilter: marketInstalled,
      page: serverPage,
    })
    return () => {
      marketRequest.current++
    }
  }, [
    loadMarket,
    configured,
    section,
    urlQuery,
    category,
    price,
    sort,
    marketInstalled,
    serverPage,
  ])

  const handleImmediateSearch = useCallback(() => {
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
    const trimmed = queryInput.trim()
    if (trimmed !== urlQuery || marketPage !== 0) {
      pushSearch({ q: trimmed || null, page: null }, { replace: true })
    } else {
      void loadMarket({
        q: trimmed,
        cat: category,
        price,
        sort,
        installFilter: marketInstalled,
        page: 0,
      })
    }
  }, [
    queryInput,
    urlQuery,
    marketPage,
    pushSearch,
    loadMarket,
    category,
    price,
    sort,
    marketInstalled,
  ])

  const installedById = useMemo(
    () => new Map(plugins.map((plugin) => [plugin.pluginId, plugin])),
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

  const shownMarket = useMemo(() => {
    if (marketInstalled === "all") return market
    return market.filter(
      (plugin) =>
        installedById.has(plugin.id) === (marketInstalled === "installed"),
    )
  }, [market, marketInstalled, installedById])

  // Symmetric guard against flashing a stale slice (in either direction:
  // paged->wide or wide->paged) or an out-of-range empty page while refetching.
  const desiredSliceScope = marketInstalled === "all" ? "paged" : "wide"
  const switchingInstallScope =
    section === "catalogue" &&
    loadedSliceScope !== null &&
    loadedSliceScope !== desiredSliceScope

  const currentQueryKey = JSON.stringify([
    urlQuery.trim(),
    category,
    price,
    sort,
    marketInstalled,
    serverPage,
  ])
  const staleQuery =
    section === "catalogue" &&
    loadedQueryKey !== null &&
    loadedQueryKey !== currentQueryKey
  const staleEmptySlice = staleQuery && market.length === 0

  const catalogTotalItems =
    marketInstalled === "all" ? marketTotal : shownMarket.length
  const catalogTotalPages = Math.max(
    1,
    Math.ceil(catalogTotalItems / CATALOG_PAGE_SIZE),
  )

  // Recover automatically if URL ?page= exceeds available pages (only once the
  // current query's own response has landed, never using a prior query's total).
  const clampingPage =
    section === "catalogue" &&
    catalogLoadedOnce &&
    !marketLoading &&
    !marketError &&
    !switchingInstallScope &&
    !staleQuery &&
    marketPage > catalogTotalPages - 1
  useEffect(() => {
    if (clampingPage) {
      pushSearch(
        { page: catalogTotalPages > 1 ? String(catalogTotalPages) : null },
        { replace: true },
      )
    }
  }, [clampingPage, catalogTotalPages, pushSearch])

  const catalogPendingSkeleton =
    !catalogLoadedOnce ||
    clampingPage ||
    switchingInstallScope ||
    staleEmptySlice

  const hideTransientCount =
    marketError !== "" ||
    catalogPendingSkeleton ||
    staleQuery ||
    (marketInstalled === "all" &&
      loadedServerPage !== null &&
      loadedServerPage !== serverPage)

  const effectiveMarketPage = Math.min(marketPage, catalogTotalPages - 1)
  const visibleCatalog =
    marketInstalled === "all"
      ? shownMarket
      : shownMarket.slice(
          effectiveMarketPage * CATALOG_PAGE_SIZE,
          effectiveMarketPage * CATALOG_PAGE_SIZE + CATALOG_PAGE_SIZE,
        )
  const catalogRangeStart =
    visibleCatalog.length === 0
      ? 0
      : effectiveMarketPage * CATALOG_PAGE_SIZE + 1
  const catalogRangeEnd =
    visibleCatalog.length === 0
      ? 0
      : Math.min(
          catalogTotalItems,
          effectiveMarketPage * CATALOG_PAGE_SIZE + visibleCatalog.length,
        )

  // Avoid contradicting facet counts when client-side install filtering is active.
  const canDeriveClientFacets =
    !switchingInstallScope &&
    marketInstalled !== "all" &&
    !category &&
    marketTotal <= market.length
  const displayedFacets = useMemo(() => {
    if (!canDeriveClientFacets) return facets
    const counts = new Map<string, number>()
    for (const plugin of shownMarket) {
      if (plugin.category) {
        const slug = plugin.category.toLowerCase()
        counts.set(slug, (counts.get(slug) ?? 0) + 1)
      }
    }
    return [...counts.entries()]
      .map(([cat, count]) => ({ category: cat, count }))
      .sort(
        (a, b) => b.count - a.count || a.category.localeCompare(b.category),
      )
  }, [canDeriveClientFacets, facets, shownMarket])

  const hideFacetCounts =
    (marketInstalled !== "all" && !canDeriveClientFacets) ||
    (!facetsFromServer && marketTotal > market.length)

  const facetsTotal = useMemo(() => {
    if (hideFacetCounts) return null
    if (displayedFacets.length === 0) return null
    return displayedFacets.reduce((sum, item) => sum + item.count, 0)
  }, [displayedFacets, hideFacetCounts])

  const catalogFiltersActive =
    urlQuery.trim() !== "" ||
    category !== "" ||
    price !== "all" ||
    marketInstalled !== "all"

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
          fr
            ? `${message}, mais ces compétences restent dans OpenViking : ${result.leftoverSkills.join(", ")}.`
            : `${message}, but these skills remain in OpenViking: ${result.leftoverSkills.join(", ")}.`,
        )
      } else {
        setNotice(message)
        setToast(message)
      }
      await refresh()
    } catch (caught) {
      const message =
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’action."
            : "Action failed."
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
      const msg = fr ? "Politique mise à jour." : "Policy updated."
      setNotice(msg)
      setToast(msg)
      await refresh()
    } catch (caught) {
      const message =
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’action."
            : "Action failed."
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
      const message = fr
        ? `Mises à jour automatiques ${autoUpdate === "stable" ? "désactivées" : "activées pour les versions stables"}.`
        : `Auto-update ${autoUpdate === "stable" ? "off" : "on for stable versions"}.`
      setNotice(message)
      setToast(message)
      await refresh()
    } catch (caught) {
      const message =
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’action."
            : "Action failed."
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
        fr
          ? "Origine publique mise à jour — ob-plugin endpoint <id> url l’affiche désormais."
          : "Public origin updated — ob-plugin endpoint <id> url now reports it.",
      )
      setToast(fr ? "Origine publique mise à jour." : "Public origin updated.")
      await refresh()
      setOriginDraft(null)
    } catch (caught) {
      const message =
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’action."
            : "Action failed."
      setError(message)
      setToast(message)
    } finally {
      setPolicyBusy(false)
    }
  }

  async function startInstall(
    target: Pick<MarketPlugin, "id" | "version" | "name" | "priceCents">,
    local = false,
    silent = false,
  ): Promise<string | null> {
    setInstallingId(target.id)
    if (!silent) setError("")
    try {
      const review = await reviewRelease(
        target.id,
        local ? undefined : target.version,
        fr,
      )
      setInstallTarget({
        id: target.id,
        name: review.plugin.name ?? target.name,
        reviewDigest: review.reviewDigest,
        localPath: local ? review.localPath : undefined,
        version: review.version,
        securityStatus:
          review.securityStatus ?? review.security?.status ?? null,
        trust: review.trust ?? null,
        permissions: review.permissions,
        setupCommands: review.setupCommands,
        versions: review.versions,
        priceCents: review.plugin.priceCents ?? target.priceCents,
      })
      return null
    } catch (caught) {
      const message =
        caught instanceof Error
          ? caught.message
          : fr
            ? "Échec de l’installation"
            : "Install failed"
      if (!silent) {
        setError(message)
        setToast(message)
      }
      return message
    } finally {
      setInstallingId(null)
    }
  }

  return (
    <Stack spacing={2} className="ob-plugin-manager">
      <PluginTabs
        idPrefix={tabsId}
        section={section}
        onSelect={selectSection}
        installedCount={plugins.length}
        updatesCount={available.length}
        countsReady={pluginsStatus === "ready"}
        fr={fr}
      />
      <div ref={installPanelRef}>{installation.panel}</div>
      {cleanupWarning ? (
        <Alert severity="warning" onClose={() => setCleanupWarning("")}>
          {cleanupWarning}
        </Alert>
      ) : null}
      {pluginsStatus === "error" ? (
        <Alert
          severity="error"
          action={
            <Button size="small" onClick={() => void refresh()}>
              {copy.retry}
            </Button>
          }
        >
          {pluginsError ||
            (fr
              ? "Impossible de charger la liste des extensions installées."
              : "The installed plugin list did not load.")}
        </Alert>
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

      <div
        role="tabpanel"
        id={`${tabsId}-panel-${section}`}
        aria-labelledby={`${tabsId}-tab-${section}`}
        tabIndex={0}
        className="ob-plugins-tabpanel"
      >
        <h2 className="ob-sr-status">{copy.tabs[section]}</h2>
        <Stack spacing={2}>
          <MiddlewareSettings active={section === "middleware"} />
          {section === "stacks" ? (
            <PluginStacks fr={fr} onPluginsChanged={refresh} />
          ) : null}

          {pluginsStatus === "loading" && section !== "stacks" ? (
            section === "catalogue" ? (
              <CatalogSkeleton count={6} fr={fr} />
            ) : (
              <Stack spacing={1} aria-busy="true">
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 40, width: 260 }}
                />
                <output className="ob-sr-status">
                  {fr
                    ? "Chargement des extensions installées"
                    : "Loading installed plugins"}
                </output>
              </Stack>
            )
          ) : null}

          {/* Policy/marketplace rows reflect server state — hidden while the
              install list is still loading so defaults never read as facts. */}
          {section === "policies" && pluginsStatus === "ready" ? (
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              sx={{ flexWrap: "wrap", rowGap: 1 }}
            >
              <Chip size="small" variant="outlined">
                {fr
                  ? `politique : ${policy === "auto" ? "auto" : "manuelle"}`
                  : `policy: ${policy}`}
              </Chip>
              {isAdmin ? (
                <Tip
                  title={
                    fr
                      ? "Installer automatiquement les nouvelles versions stables approuvées des extensions installées"
                      : "Automatically install newer approved stable versions of installed plugins"
                  }
                >
                  <Button
                    disabled={policyBusy}
                    size="small"
                    variant="outlined"
                    color={autoUpdate === "stable" ? "primary" : undefined}
                    onClick={() => void toggleAutoUpdate()}
                  >
                    {fr ? "Mises à jour auto :" : "Auto-update:"}{" "}
                    {autoUpdate === "stable"
                      ? fr
                        ? "stables"
                        : "stable"
                      : fr
                        ? "désactivées"
                        : "off"}
                  </Button>
                </Tip>
              ) : null}
              {isAdmin ? (
                <Button
                  size="small"
                  variant="text"
                  disabled={policyBusy}
                  startIcon={
                    policyBusy ? <CircularProgress size={1} /> : undefined
                  }
                  onClick={() => void togglePolicy()}
                >
                  {fr
                    ? `passer en mode ${policy === "auto" ? "manuel" : "auto"}`
                    : `switch to ${policy === "auto" ? "manual" : "auto"}`}
                </Button>
              ) : null}
            </Stack>
          ) : null}

          {section === "policies" && isAdmin && pluginsStatus === "ready" ? (
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              sx={{ flexWrap: "wrap", rowGap: 1 }}
            >
              <TextField
                label={fr ? "Origine publique" : "Public origin"}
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
                {fr ? "Enregistrer" : "Save"}
              </Button>
              <Tip
                title={
                  fr
                    ? "Origine partageable pour les URL de webhook des extensions : ob-plugin endpoint <id> url l’affiche à la place de l’URL interne."
                    : "Shareable origin for plugin webhook URLs: ob-plugin endpoint <id> url prints it instead of the internal control URL. Empty falls back to OPEN_BOT_PUBLIC_URL on the control plane."
                }
              >
                <Typography variant="caption" color="textSecondary">
                  {fr
                    ? "utilisée par ob-plugin endpoint url"
                    : "what ob-plugin endpoint url reports"}
                </Typography>
              </Tip>
            </Stack>
          ) : null}

          {!configured && pluginsStatus === "ready" && section === "policies" ? (
            <Alert severity="info">
              {isAdmin
                ? fr
                  ? "Le marketplace n’est pas configuré sur cette instance. Collez une clé d’instance ci-dessous ou définissez OPEN_BOT_MARKETPLACE_URL et OPEN_BOT_MARKETPLACE_TOKEN sur le serveur."
                  : "The marketplace is not configured on this instance. Paste an instance fallback key below, or set OPEN_BOT_MARKETPLACE_URL and OPEN_BOT_MARKETPLACE_TOKEN on the control plane."
                : copy.unconfiguredBodyMember}
            </Alert>
          ) : null}

          {policiesVisited ? (
            <div hidden={section !== "policies"}>
              <MarketplaceAccount isAdmin={isAdmin} fr={fr} />
            </div>
          ) : null}

          {section === "installed" || updates ? (
            <>
              {!updates && onAppearance && <Button onClick={onAppearance}>{fr ? "Personnaliser l’apparence" : "Customize appearance"}</Button>}
              {!updates && isAdmin && onWorkers && <WorkersShortcut fr={fr} onClick={onWorkers} />}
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
                  <Typography variant="subtitle2">
                    {fr ? "Thème du tableau de bord" : "Dashboard theme"}
                  </Typography>
                  <select
                    aria-label={
                      fr ? "Thème du tableau de bord" : "Dashboard theme"
                    }
                    className="ob-theme-select"
                    value={theme.name}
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
                        fr ? "Thème appliqué" : "Theme applied",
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
                          fr
                            ? "Thème précédent restauré"
                            : "Previous theme restored",
                        )
                      }
                    >
                      {fr ? "Annuler" : "Undo"}
                    </Button>
                  )}
                </Box>
              )}
              <Stack direction="row" alignItems="center" spacing={1}>
                <Typography variant="subtitle2">
                  {updates || plugins.length === allPlugins.length
                    ? copy.tabs[section]
                    : fr ? "Extensions de bureau" : "Desktop plugins"} (
                  {installedActive
                    ? copy.filteredOfTotal(filteredInstalled.length, total)
                    : total}
                  )
                </Typography>
                <Button size="small" onClick={() => void refresh()}>
                  {fr ? "Actualiser" : "Refresh"}
                </Button>
              </Stack>
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                sx={{ flexWrap: "wrap", rowGap: 1 }}
              >
                <TextField
                  label={
                    updates
                      ? fr
                        ? "Filtrer les mises à jour"
                        : "Filter updates"
                      : fr
                        ? "Filtrer les extensions installées"
                        : "Filter installed"
                  }
                  value={installedQuery}
                  SlotProps={{ input: { ref: installedFilterRef } }}
                  onChange={(event) => {
                    setInstalledQuery(event.currentTarget.value)
                    setInstalledPage(0)
                  }}
                  sx={{ flex: "1 1 180px", minWidth: 0 }}
                />
                {(["all", "on", "off"] as const).map((value) => (
                  <Button
                    key={value}
                    size="small"
                    aria-pressed={enabledFilter === value}
                    variant={enabledFilter === value ? "contained" : "outlined"}
                    onClick={() => {
                      setEnabledFilter(value)
                      setInstalledPage(0)
                    }}
                  >
                    {value === "all"
                      ? fr
                        ? "Toutes"
                        : "All"
                      : value === "on"
                        ? fr
                          ? "Activées"
                          : "Enabled"
                        : fr
                          ? "Désactivées"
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
                      {fr ? "Toutes les sources" : "All sources"}
                    </option>,
                    <option key="marketplace" value="marketplace">
                      Marketplace
                    </option>,
                    <option key="local" value="local">
                      {fr ? "Locale" : "Local"}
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
                  {fr ? "À vérifier" : "Needs attention"}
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
                      installedFilterRef.current?.focus()
                    }}
                  >
                    {copy.clearFilters}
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
                    Math.ceil(filteredInstalled.length / installedRowsPerPage) -
                      1,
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
                    fr
                      ? "Raccourci précédent restauré"
                      : "Previous shortcut restored",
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
                    `${target.pluginId} ${target.enabled ? (fr ? "désactivée" : "disabled") : fr ? "activée" : "enabled"}`,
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
                    `${target.pluginId} ${fr ? "supprimée" : "removed"}`,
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
                    `${target.pluginId} ${fr ? "configuration relancée" : "setup re-run"}`,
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
                    `${target.pluginId} ${fr ? "vérification de compatibilité terminée" : "compatibility check finished"}`,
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
                onRollback={(pluginId, rollback) =>
                  void installation.install({ pluginId, rollback })
                }
                onBrowseCatalog={() => selectSection("catalogue")}
                browseCatalogLabel={copy.browseCatalog}
                fr={fr}
              />
            </>
          ) : null}

          {section === "catalogue" &&
          pluginsStatus === "ready" &&
          !configured ? (
            <CatalogEmptyState
              icon={<StoreIcon />}
              title={copy.unconfiguredTitle}
              body={
                isAdmin
                  ? copy.unconfiguredBodyAdmin
                  : copy.unconfiguredBodyMember
              }
              action={
                isAdmin ? (
                  <Button
                    variant="contained"
                    size="small"
                    onClick={() => selectSection("policies")}
                  >
                    {copy.configureMarketplace}
                  </Button>
                ) : undefined
              }
            />
          ) : null}

          {section === "catalogue" && configured ? (
            <Stack spacing={1.5} ref={catalogTopRef}>
              <CatalogToolbar
                query={queryInput}
                onQueryChange={handleQueryInput}
                onImmediateSearch={handleImmediateSearch}
                sort={sort}
                onSortChange={(next) => {
                  if (searchTimerRef.current) {
                    clearTimeout(searchTimerRef.current)
                    searchTimerRef.current = null
                  }
                  pushSearch(
                    {
                      q: queryInputRef.current.trim() || null,
                      sort: next === "popular" ? null : next,
                      page: null,
                    },
                    { replace: true },
                  )
                }}
                price={price}
                onPriceChange={(next) => {
                  if (searchTimerRef.current) {
                    clearTimeout(searchTimerRef.current)
                    searchTimerRef.current = null
                  }
                  pushSearch(
                    {
                      q: queryInputRef.current.trim() || null,
                      price: next === "all" ? null : next,
                      page: null,
                    },
                    { replace: true },
                  )
                }}
                installFilter={marketInstalled}
                onInstallFilterChange={(next) => {
                  if (searchTimerRef.current) {
                    clearTimeout(searchTimerRef.current)
                    searchTimerRef.current = null
                  }
                  pushSearch(
                    {
                      q: queryInputRef.current.trim() || null,
                      install: next === "all" ? null : next,
                      page: null,
                    },
                    { replace: true },
                  )
                }}
                category={category}
                onCategoryChange={(next) => {
                  if (searchTimerRef.current) {
                    clearTimeout(searchTimerRef.current)
                    searchTimerRef.current = null
                  }
                  pushSearch({
                    q: queryInputRef.current.trim() || null,
                    cat: next || null,
                    page: null,
                  })
                }}
                facets={displayedFacets}
                totalAll={facetsTotal}
                hideCounts={hideFacetCounts}
                loading={marketLoading}
                searchInputRef={catalogSearchRef}
                onRefresh={() =>
                  void loadMarket({
                    q: urlQuery,
                    cat: category,
                    price,
                    sort,
                    installFilter: marketInstalled,
                    page: serverPage,
                  })
                }
                fr={fr}
              />

              {marketLoading && !catalogPendingSkeleton ? (
                <LinearProgress variant="indeterminate" />
              ) : null}

              <div className="ob-catalog-summary">
                <output
                  className="ob-catalog-count"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  {!hideTransientCount
                    ? catalogTotalItems > 0 && visibleCatalog.length > 0
                      ? catalogTotalPages > 1
                        ? copy.showingRange(
                            catalogRangeStart,
                            catalogRangeEnd,
                            catalogTotalItems,
                          )
                        : copy.showingCount(catalogTotalItems)
                      : copy.showingCount(0)
                    : ""}
                </output>
                {!marketError &&
                !catalogPendingSkeleton &&
                catalogFiltersActive ? (
                  <Button
                    size="small"
                    variant="text"
                    onClick={clearCatalogFilters}
                  >
                    {copy.clearFilters}
                  </Button>
                ) : null}
              </div>

              {!catalogPendingSkeleton &&
              !marketLoading &&
              marketInstalled !== "all" &&
              marketTotal > 100 &&
              marketTotal > market.length ? (
                <Alert severity="info">{copy.cappedNote(marketTotal)}</Alert>
              ) : null}

              {marketError ? (
                <CatalogEmptyState
                  icon={<BugReportIcon />}
                  errorTone
                  title={copy.errorTitle}
                  body={marketError}
                  action={
                    <Button
                      variant="outlined"
                      size="small"
                      onClick={() =>
                        void loadMarket({
                          q: urlQuery,
                          cat: category,
                          price,
                          sort,
                          installFilter: marketInstalled,
                          page: serverPage,
                        })
                      }
                    >
                      {copy.retry}
                    </Button>
                  }
                />
              ) : catalogPendingSkeleton ? (
                <CatalogSkeleton count={6} fr={fr} />
              ) : visibleCatalog.length === 0 ? (
                <CatalogEmptyState
                  icon={catalogFiltersActive ? <SearchIcon /> : <StoreIcon />}
                  title={
                    catalogFiltersActive
                      ? copy.noMatchesTitle
                      : copy.emptyCatalogTitle
                  }
                  body={
                    catalogFiltersActive
                      ? copy.noMatchesBody
                      : copy.emptyCatalogBody
                  }
                  action={
                    catalogFiltersActive ? (
                      <Button
                        variant="outlined"
                        size="small"
                        onClick={clearCatalogFilters}
                      >
                        {copy.clearFilters}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  <CatalogGrid
                    plugins={visibleCatalog}
                    installedById={installedById}
                    blocked={
                      installation.busy ||
                      !!actionId ||
                      pluginsStatus !== "ready"
                    }
                    installingId={installingId}
                    refreshing={marketLoading}
                    onDetails={setDetail}
                    onInstall={(target) => void startInstall(target)}
                    onUpdate={(target) => {
                      if (target.updateAvailable)
                        void startInstall({
                          id: target.pluginId,
                          name: target.name,
                          version: target.updateAvailable,
                        })
                    }}
                    onSettings={setSettingsFor}
                    onTagClick={applyTagSearch}
                    fr={fr}
                  />
                  <CatalogPagination
                    page={effectiveMarketPage}
                    totalPages={catalogTotalPages}
                    startItem={catalogRangeStart}
                    endItem={catalogRangeEnd}
                    totalItems={catalogTotalItems}
                    disabled={marketLoading}
                    onPageChange={(nextPage) => {
                      pushSearch({
                        page: nextPage > 0 ? String(nextPage + 1) : null,
                      })
                      const reduced =
                        typeof matchMedia === "function" &&
                        matchMedia("(prefers-reduced-motion: reduce)").matches
                      catalogTopRef.current?.scrollIntoView?.({
                        behavior: reduced ? "instant" : "smooth",
                        block: "start",
                      })
                    }}
                    fr={fr}
                  />
                </>
              )}
            </Stack>
          ) : null}
        </Stack>
      </div>

      {detail ? (
        <MarketDetailDialog
          key={detail.id}
          plugin={detail}
          installed={installedById.get(detail.id)}
          blocked={
            installation.busy ||
            !!actionId ||
            !!installingId ||
            pluginsStatus !== "ready"
          }
          onClose={() => setDetail(null)}
          onOpenPolicies={() => {
            setDetail(null)
            selectSection("policies")
          }}
          onTrustChanged={(pluginId, nextTrust) => {
            const summary = {
              trustworthy: nextTrust.trustworthy,
              untrustworthy: nextTrust.untrustworthy,
            }
            setDetail((prev) =>
              prev && prev.id === pluginId ? { ...prev, trust: summary } : prev,
            )
            setMarket((prev) =>
              prev.map((item) =>
                item.id === pluginId ? { ...item, trust: summary } : item,
              ),
            )
          }}
          onInstall={(target) => startInstall(target, false, true)}
          onInstallVersion={(target, version) =>
            startInstall(
              {
                id: target.id,
                name: target.name,
                version,
                priceCents: target.priceCents,
              },
              false,
              true,
            )
          }
          onSettings={setSettingsFor}
          onTagClick={applyTagSearch}
          fr={fr}
        />
      ) : null}
      {installTarget ? (
        <InstallDialog
          key={`${installTarget.id}:${installTarget.version}`}
          target={installTarget}
          onClose={() => setInstallTarget(null)}
          onOpenPolicies={() => selectSection("policies")}
          busy={installation.busy}
          fr={fr}
          onInstall={(version, reviewDigest, allowUnreviewed) => {
            void installation.install({
              pluginId: installTarget.id,
              reviewDigest,
              ...(allowUnreviewed ? { allowUnreviewed: true } : {}),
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
