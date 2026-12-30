import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Divider from "@shpaw415/mui-lite/Divider"
import Paper from "@shpaw415/mui-lite/Paper"
import { LinearProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import Markdown from "react-markdown"
import type {
  PluginStackManifest,
  StackPluginRef,
  StackTourInput,
} from "../../../packages/plugin-kit/src/stack"
import type { Tour } from "../../../packages/plugin-kit/src/tours"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { Chip } from "./chip"
import type { MarketCatalogResponse, MarketPlugin } from "./plugin-catalog"
import Stack from "./stack"
import TextField from "./TextField"

export type SavedStackItem = {
  id: string
  manifest: PluginStackManifest
  source: "authored" | "imported"
  createdAt: number
  updatedAt: number
  publishedVersion?: string
}

export type InstalledStackItem = {
  id: string
  source: "local" | "marketplace" | "imported"
  installedVersion: string
  installedAt: number
  updatedAt: number
  manifest: PluginStackManifest
  selectedPlugins: string[]
  originatedPlugins: string[]
  parsedTours: Tour[]
  drift: {
    status: "ready" | "partial" | "missing"
    missingPlugins: string[]
    disabledPlugins: string[]
  }
}

export type MarketStackItem = {
  id: string
  name: string
  version: string
  description: string
  author: string
  category: string
  tags: string[]
  icon: string | null
  pluginCount: number
  hasTour: boolean
  hasPaid: boolean
  hasUnreviewed: boolean
  downloads: number
}

type StackMemberPreview = {
  pluginId: string
  name: string | null
  requestedVersion: string | null
  resolvedVersion: string | null
  installedVersion: string | null
  optional: boolean
  role: string | null
  status:
    | "install"
    | "enable"
    | "already_installed"
    | "team_managed"
    | "unreviewed"
    | "needs_purchase"
    | "needs_market_key"
    | "blocked"
  unreviewed: boolean
  needsMessageConsent: boolean
  securityStatus: string | null
  priceCents: number | null
  checkoutUrl: string | null
  permissions: string[]
  setupCommands: string[]
  trust?: {
    version: string
    trustworthy: number
    untrustworthy: number
  } | null
  error?: string
}

type StackPreviewPayload = {
  source: "local" | "marketplace" | "imported"
  preview: {
    stack: {
      id: string
      name: string
      version: string
      description: string
      author: string
      icon: string | null
      workflowGuide?: string | null
      layoutFolder?: string | null
      hasTour: boolean
      tourCount: number
    }
    policy: "manual" | "auto"
    stackReviewDigest: string
    members: StackMemberPreview[]
    aggregatedPermissions: string[]
    aggregatedSetupCommands: { pluginId: string; command: string }[]
    hasUnreviewed: boolean
    hasMessageConsent: boolean
    hasPaidUnlicensed: boolean
    hasBlockers: boolean
    requiresConfirmation: boolean
    tours: {
      id: string
      title: Tour["title"]
      stepCount: number
      trigger?: string
    }[]
  }
}

type StackInstallOperation = {
  id: string
  stackId: string
  state: "running" | "completed" | "partial" | "failed" | "unknown"
  steps: {
    pluginId: string
    name: string | null
    version: string | null
    state: "pending" | "skipped" | "running" | "completed" | "failed" | "blocked"
    error?: string
  }[]
  error?: string
  installedStack?: InstalledStackItem
  configPending?: { pluginId: string; name: string; missingKeys: string[] }[]
}

type TourTargetsResponse = {
  plugins: {
    pluginId: string
    name: string
    appPages: { page: string; tabId: string; title: string }[]
    targets: {
      id: string
      page: string
      target: string
      purpose: string
      behavior: string
    }[]
  }[]
  errors: { pluginId: string; error: string }[]
}

function launchTour(tourId: string) {
  window.dispatchEvent(new CustomEvent("ob-tour", { detail: { id: tourId } }))
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
}

function titleText(title: Tour["title"], fr: boolean): string {
  return typeof title === "string" ? title : fr ? title.fr : title.en
}

function formatPrice(cents: number | null | undefined, fr: boolean): string | null {
  if (!cents || cents <= 0) return null
  const amount = (cents / 100).toFixed(2)
  return fr ? `${amount} $ US` : `$${amount}`
}

function memberStatusLabel(
  status: StackMemberPreview["status"],
  fr: boolean,
): string {
  const labels: Record<StackMemberPreview["status"], [string, string]> = {
    install: ["Will install", "À installer"],
    enable: ["Will re-enable", "À réactiver"],
    already_installed: ["Already installed", "Déjà installée"],
    team_managed: ["Managed by team", "Gérée par l’équipe"],
    unreviewed: ["Unreviewed code", "Code non audité"],
    needs_purchase: ["Purchase required", "Achat requis"],
    needs_market_key: ["Marketplace key needed", "Clé catalogue requise"],
    blocked: ["Unavailable", "Indisponible"],
  }
  const pair = labels[status]
  return fr ? pair[1] : pair[0]
}

function stepStateLabel(
  state: StackInstallOperation["steps"][number]["state"],
  fr: boolean,
): string {
  const labels: Record<
    StackInstallOperation["steps"][number]["state"],
    [string, string]
  > = {
    pending: ["Waiting", "En attente"],
    running: ["Installing…", "Installation…"],
    completed: ["Installed", "Installée"],
    skipped: ["Already ready", "Déjà prête"],
    failed: ["Failed", "Échec"],
    blocked: ["Blocked", "Bloquée"],
  }
  const pair = labels[state]
  return fr ? pair[1] : pair[0]
}

function errText(err: unknown, fallback: string): string {
  if (err instanceof ApiHttpError && err.body && typeof err.body === "object") {
    const body = err.body as {
      error?: unknown
      issues?: { path?: unknown; message?: unknown }[]
    }
    const issues = Array.isArray(body.issues)
      ? body.issues
          .filter((i) => i && typeof i.message === "string")
          .slice(0, 6)
          .map((i) =>
            typeof i.path === "string" && i.path
              ? `${i.path}: ${i.message}`
              : String(i.message),
          )
      : []
    if (issues.length > 0) {
      const joined = issues.join("; ")
      const rawLead = typeof body.error === "string" ? body.error.trim() : ""
      const lead =
        rawLead && rawLead !== joined && !rawLead.includes(joined)
          ? `${rawLead} — `
          : ""
      return `${lead}${joined}`
    }
  }
  return err instanceof Error && err.message ? err.message : fallback
}

export function PluginStacks({
  fr = false,
  onPluginsChanged,
}: {
  fr?: boolean
  onPluginsChanged: () => Promise<void>
}) {
  const t = useCallback((en: string, frText: string) => (fr ? frText : en), [fr])
  const detailTitleId = useId()
  const importTitleId = useId()
  const deleteTitleId = useId()
  const uninstallTitleId = useId()

  const [authored, setAuthored] = useState<SavedStackItem[]>([])
  const [installed, setInstalled] = useState<InstalledStackItem[]>([])
  const [marketConfigured, setMarketConfigured] = useState(false)
  const [marketStacks, setMarketStacks] = useState<MarketStackItem[]>([])
  const [marketQuery, setMarketQuery] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [marketHasTour, setMarketHasTour] = useState(false)
  const [marketNote, setMarketNote] = useState("")
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  // Dialog states
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingStack, setEditingStack] = useState<PluginStackManifest | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState("")
  const [importErr, setImportErr] = useState("")
  const [importing, setImporting] = useState(false)
  const [detailManifest, setDetailManifest] =
    useState<PluginStackManifest | null>(null)
  const [previewReq, setPreviewReq] = useState<{
    stackId?: string
    source?: "local" | "marketplace" | "installed"
    manifest?: PluginStackManifest
  } | null>(null)
  const [uninstallTarget, setUninstallTarget] =
    useState<InstalledStackItem | null>(null)
  const [uninstallErr, setUninstallErr] = useState("")
  const [deleteSavedTarget, setDeleteSavedTarget] =
    useState<SavedStackItem | null>(null)
  const [deleteErr, setDeleteErr] = useState("")
  const [removeUniquePlugins, setRemoveUniquePlugins] = useState(false)
  const [busyId, setBusyId] = useState("")

  const loadLocal = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api<{
        authored: SavedStackItem[]
        installed: InstalledStackItem[]
        marketplaceConfigured: boolean
      }>("/api/plugin-stacks")
      setAuthored(res.authored ?? [])
      setInstalled(res.installed ?? [])
      setMarketConfigured(Boolean(res.marketplaceConfigured))
      setError("")
    } catch (err) {
      setError(
        errText(
          err,
          t("Could not load plugin stacks.", "Impossible de charger les packs."),
        ),
      )
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(marketQuery), 200)
    return () => clearTimeout(timer)
  }, [marketQuery])

  const loadMarket = useCallback(
    async (signal?: AbortSignal) => {
      if (!marketConfigured) return
      const params = new URLSearchParams()
      if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim())
      if (marketHasTour) params.set("hasTour", "1")
      try {
        const res = await api<{
          stacks?: MarketStackItem[]
          unavailable?: string
        }>(`/api/plugin-stacks/market?${params.toString()}`, { signal })
        if (signal?.aborted) return
        setMarketStacks(res.stacks ?? [])
        setMarketNote(res.unavailable ?? "")
      } catch (err) {
        if (signal?.aborted) return
        setMarketNote(
          errText(
            err,
            t(
              "Marketplace stacks unavailable.",
              "Packs du catalogue indisponibles.",
            ),
          ),
        )
      }
    },
    [marketConfigured, debouncedQuery, marketHasTour, t],
  )

  useEffect(() => {
    void loadLocal()
  }, [loadLocal])

  useEffect(() => {
    const controller = new AbortController()
    void loadMarket(controller.signal)
    return () => controller.abort()
  }, [loadMarket])

  async function handleExport(id: string) {
    try {
      const manifest = await api<PluginStackManifest>(
        `/api/plugin-stacks/${encodeURIComponent(id)}/export`,
      )
      const blob = new Blob([JSON.stringify(manifest, null, 2)], {
        type: "application/json",
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `${id}.stack.json`
      a.click()
      URL.revokeObjectURL(url)
    } catch (err) {
      setError(
        errText(err, t("Export failed.", "Échec de l’exportation.")),
      )
    }
  }

  async function handlePublish(id: string) {
    setBusyId(id)
    setError("")
    setNotice("")
    try {
      await api(`/api/plugin-stacks/${encodeURIComponent(id)}/publish`, {
        method: "POST",
        body: JSON.stringify({}),
      })
      setNotice(
        t(
          `Published stack "${id}" to the Marketplace.`,
          `Pack « ${id} » publié sur le catalogue.`,
        ),
      )
      await loadLocal()
      await loadMarket()
    } catch (err) {
      setError(
        errText(err, t("Publish failed.", "Échec de la publication.")),
      )
    } finally {
      setBusyId("")
    }
  }

  async function confirmDeleteSaved() {
    if (!deleteSavedTarget) return
    const id = deleteSavedTarget.id
    setBusyId(id)
    setDeleteErr("")
    try {
      await api(`/api/plugin-stacks/${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
      setDeleteSavedTarget(null)
      setNotice(t(`Deleted saved stack "${id}".`, `Pack enregistré « ${id} » supprimé.`))
      await loadLocal()
    } catch (err) {
      setDeleteErr(errText(err, t("Delete failed.", "Échec de la suppression.")))
    } finally {
      setBusyId("")
    }
  }

  async function handleImport() {
    setImportErr("")
    setImporting(true)
    try {
      const parsed = JSON.parse(importText) as PluginStackManifest
      const res = await api<{ stack: SavedStackItem }>(
        "/api/plugin-stacks/import",
        {
          method: "POST",
          body: JSON.stringify({ manifest: parsed }),
        },
      )
      const savedName = res.stack?.manifest?.name ?? parsed.id ?? "stack"
      setImportOpen(false)
      setImportText("")
      setImportErr("")
      setNotice(
        t(`Imported stack "${savedName}".`, `Pack « ${savedName} » importé.`),
      )
      await loadLocal()
    } catch (err) {
      setImportErr(errText(err, t("Import failed.", "Échec de l’importation.")))
    } finally {
      setImporting(false)
    }
  }

  async function handleUninstall() {
    if (!uninstallTarget) return
    setBusyId(uninstallTarget.id)
    setUninstallErr("")
    try {
      const res = await api<{ removedPlugins: string[] }>(
        `/api/plugin-stacks/${encodeURIComponent(uninstallTarget.id)}/uninstall`,
        {
          method: "POST",
          body: JSON.stringify({ removePlugins: removeUniquePlugins }),
        },
      )
      setUninstallTarget(null)
      setRemoveUniquePlugins(false)
      setUninstallErr("")
      setNotice(
        res.removedPlugins.length > 0
          ? t(
              `Removed stack and uninstalled ${res.removedPlugins.length} unique plugin(s).`,
              `Pack supprimé et ${res.removedPlugins.length} extension(s) propre(s) désinstallée(s).`,
            )
          : t("Removed stack.", "Pack supprimé."),
      )
      await loadLocal()
      await onPluginsChanged()
    } catch (err) {
      setUninstallErr(
        errText(err, t("Uninstall failed.", "Échec de la désinstallation.")),
      )
    } finally {
      setBusyId("")
    }
  }

  return (
    <Stack spacing={2.5}>
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        justifyContent="space-between"
        flexWrap="wrap"
      >
        <Box>
          <Typography variant="h6">
            {t("Plugin Stacks", "Packs d’extensions")}
          </Typography>
          <Typography variant="body2" color="textSecondary">
            {t(
              "Bundle published Marketplace plugins for a workflow with an end-to-end guided tour.",
              "Assemblez des extensions du catalogue pour un flux complet avec visite guidée.",
            )}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1}>
          <Button
            variant="outlined"
            size="small"
            onClick={() => {
              setImportErr("")
              setImportOpen(true)
            }}
          >
            {t("Import JSON", "Importer JSON")}
          </Button>
          <Button
            variant="contained"
            size="small"
            onClick={() => {
              setEditingStack(null)
              setEditorOpen(true)
            }}
          >
            {t("Create Stack", "Créer un pack")}
          </Button>
        </Stack>
      </Stack>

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

      {loading ? <LinearProgress /> : null}

      {/* Installed stacks */}
      {installed.length > 0 ? (
        <Stack spacing={1.5}>
          <Typography variant="subtitle1">
            {t("Installed Stacks", "Packs installés")} ({installed.length})
          </Typography>
          {installed.map((item) => {
            const firstTour = item.parsedTours[0]
            const ready = item.drift.status === "ready"
            const issuesList = [
              ...item.drift.missingPlugins.map((p) =>
                t(`${p} (missing)`, `${p} (manquante)`),
              ),
              ...item.drift.disabledPlugins.map((p) =>
                t(`${p} (disabled)`, `${p} (désactivée)`),
              ),
            ]
            return (
              <Paper
                key={item.id}
                variant="outlined"
                sx={{ p: 2, borderRadius: 2 }}
              >
                <Stack
                  direction="row"
                  spacing={1.5}
                  alignItems="flex-start"
                  justifyContent="space-between"
                  flexWrap="wrap"
                >
                  <Box sx={{ flex: 1, minWidth: 220 }}>
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      flexWrap="wrap"
                    >
                      <Typography variant="subtitle1">
                        {item.manifest.icon ? `${item.manifest.icon} ` : ""}
                        {item.manifest.name}
                      </Typography>
                      <Chip size="small" variant="outlined">
                        v{item.installedVersion}
                      </Chip>
                      <Chip size="small" color={ready ? "success" : "warning"}>
                        {ready
                          ? t("Ready", "Prêt")
                          : t("Needs sync", "À resynchroniser")}
                      </Chip>
                      {firstTour ? (
                        <Chip size="small" color="primary" variant="outlined">
                          {t("Guided tour", "Visite guidée")}
                        </Chip>
                      ) : null}
                    </Stack>
                    <Typography
                      variant="body2"
                      color="textSecondary"
                      sx={{ mt: 0.5 }}
                    >
                      {item.manifest.description}
                    </Typography>
                    {issuesList.length > 0 ? (
                      <Typography
                        variant="caption"
                        color="error"
                        sx={{ display: "block", mt: 0.5 }}
                      >
                        {t("Attention: ", "Attention : ")}
                        {issuesList.join(", ")}
                      </Typography>
                    ) : null}
                    <Stack
                      direction="row"
                      spacing={0.5}
                      flexWrap="wrap"
                      sx={{ mt: 1 }}
                    >
                      {item.manifest.plugins.map((p) => (
                        <Chip key={p.pluginId} size="small" variant="outlined">
                          {p.pluginId}
                          {p.optional ? ` (${t("optional", "optionnel")})` : ""}
                        </Chip>
                      ))}
                    </Stack>
                  </Box>
                  <Stack direction="row" spacing={1} flexWrap="wrap">
                    {firstTour && ready ? (
                      <Button
                        size="small"
                        variant="contained"
                        onClick={() => launchTour(firstTour.id)}
                      >
                        {t("Start workflow tour", "Lancer la visite")}
                      </Button>
                    ) : null}
                    {!ready ? (
                      <Button
                        size="small"
                        variant="contained"
                        onClick={() =>
                          setPreviewReq({
                            stackId: item.id,
                            source: "installed",
                          })
                        }
                      >
                        {t("Re-sync", "Resynchroniser")}
                      </Button>
                    ) : null}
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => setDetailManifest(item.manifest)}
                    >
                      {t("Details", "Détails")}
                    </Button>
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => void handleExport(item.id)}
                    >
                      {t("Export", "Exporter")}
                    </Button>
                    <Button
                      size="small"
                      color="error"
                      onClick={() => {
                        setUninstallErr("")
                        setUninstallTarget(item)
                        setRemoveUniquePlugins(false)
                      }}
                    >
                      {t("Remove", "Supprimer")}
                    </Button>
                  </Stack>
                </Stack>
              </Paper>
            )
          })}
        </Stack>
      ) : null}

      {/* Saved / authored stacks */}
      <Stack spacing={1.5}>
        <Typography variant="subtitle1">
          {t("My Saved Stacks", "Mes packs enregistrés")} ({authored.length})
        </Typography>
        {authored.length === 0 ? (
          <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 2 }}>
            <Typography variant="body2" color="textSecondary">
              {t(
                "No custom stacks saved yet. Click Create Stack or ask your agent to compose a stack with ob-stack.",
                "Aucun pack enregistré. Cliquez sur Créer un pack ou demandez à votre agent d’en créer un avec ob-stack.",
              )}
            </Typography>
          </Paper>
        ) : (
          authored.map((item) => (
            <Paper
              key={item.id}
              variant="outlined"
              sx={{ p: 2, borderRadius: 2 }}
            >
              <Stack
                direction="row"
                spacing={1.5}
                alignItems="flex-start"
                justifyContent="space-between"
                flexWrap="wrap"
              >
                <Box sx={{ flex: 1, minWidth: 220 }}>
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    flexWrap="wrap"
                  >
                    <Typography variant="subtitle1">
                      {item.manifest.icon ? `${item.manifest.icon} ` : ""}
                      {item.manifest.name}
                    </Typography>
                    <Chip size="small" variant="outlined">
                      v{item.manifest.version}
                    </Chip>
                    <Chip size="small" variant="outlined">
                      {item.manifest.plugins.length}{" "}
                      {t("plugins", "extensions")}
                    </Chip>
                    {(item.manifest.tours?.length ?? 0) > 0 ? (
                      <Chip size="small" color="primary" variant="outlined">
                        {t("Guided tour", "Visite guidée")}
                      </Chip>
                    ) : null}
                    {item.publishedVersion ? (
                      <Chip size="small" color="success" variant="outlined">
                        {t("Published", "Publié")} v{item.publishedVersion}
                      </Chip>
                    ) : null}
                  </Stack>
                  <Typography
                    variant="body2"
                    color="textSecondary"
                    sx={{ mt: 0.5 }}
                  >
                    {item.manifest.description}
                  </Typography>
                </Box>
                <Stack direction="row" spacing={1} flexWrap="wrap">
                  <Button
                    size="small"
                    variant="contained"
                    onClick={() =>
                      setPreviewReq({ stackId: item.id, source: "local" })
                    }
                  >
                    {t("Install", "Installer")}
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => setDetailManifest(item.manifest)}
                  >
                    {t("Details", "Détails")}
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => {
                      setEditingStack(item.manifest)
                      setEditorOpen(true)
                    }}
                  >
                    {t("Edit", "Modifier")}
                  </Button>
                  {marketConfigured ? (
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={busyId === item.id}
                      onClick={() => void handlePublish(item.id)}
                    >
                      {t("Publish", "Publier")}
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => void handleExport(item.id)}
                  >
                    {t("Export", "Exporter")}
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    disabled={busyId === item.id}
                    onClick={() => {
                      setDeleteErr("")
                      setDeleteSavedTarget(item)
                    }}
                  >
                    {t("Delete", "Supprimer")}
                  </Button>
                </Stack>
              </Stack>
            </Paper>
          ))
        )}
      </Stack>

      <Divider />

      {/* Marketplace Stacks */}
      <Stack spacing={1.5}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="space-between"
          flexWrap="wrap"
        >
          <Typography variant="subtitle1">
            {t("Marketplace Stacks", "Packs du catalogue")}
          </Typography>
          {marketConfigured ? (
            <Stack direction="row" spacing={1} alignItems="center">
              <TextField
                aria-label={t(
                  "Search marketplace stacks",
                  "Rechercher des packs du catalogue",
                )}
                placeholder={t("Search stacks…", "Rechercher un pack…")}
                value={marketQuery}
                onChange={(e) => setMarketQuery(e.currentTarget.value)}
              />
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13,
                }}
              >
                <input
                  type="checkbox"
                  checked={marketHasTour}
                  onChange={(e) => setMarketHasTour(e.target.checked)}
                />
                {t("With tour", "Avec visite")}
              </label>
            </Stack>
          ) : null}
        </Stack>

        {!marketConfigured ? (
          <Typography variant="body2" color="textSecondary">
            {t(
              "Configure the Marketplace URL in Policies to browse and publish community stacks.",
              "Configurez le catalogue dans Politiques pour parcourir et publier des packs communautaires.",
            )}
          </Typography>
        ) : marketNote ? (
          <Alert severity="info">{marketNote}</Alert>
        ) : marketStacks.length === 0 ? (
          <Typography variant="body2" color="textSecondary">
            {t("No matching marketplace stacks.", "Aucun pack correspondant.")}
          </Typography>
        ) : (
          <Stack spacing={1.5}>
            {marketStacks.map((s) => (
              <Paper
                key={s.id}
                variant="outlined"
                sx={{ p: 2, borderRadius: 2 }}
              >
                <Stack
                  direction="row"
                  spacing={1.5}
                  alignItems="flex-start"
                  justifyContent="space-between"
                  flexWrap="wrap"
                >
                  <Box sx={{ flex: 1, minWidth: 220 }}>
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      flexWrap="wrap"
                    >
                      <Typography variant="subtitle1">
                        {s.icon ? `${s.icon} ` : ""}
                        {s.name}
                      </Typography>
                      <Typography variant="caption" color="textSecondary">
                        {t("by", "par")} {s.author} · v{s.version}
                      </Typography>
                      <Chip size="small" variant="outlined">
                        {s.pluginCount} {t("plugins", "extensions")}
                      </Chip>
                      {s.hasTour ? (
                        <Chip size="small" color="primary" variant="outlined">
                          {t("Guided tour", "Visite guidée")}
                        </Chip>
                      ) : null}
                      {s.hasPaid ? (
                        <Chip size="small" color="warning" variant="outlined">
                          {t("Includes paid", "Contient payant")}
                        </Chip>
                      ) : null}
                      {s.hasUnreviewed ? (
                        <Chip size="small" color="warning" variant="outlined">
                          {t("Includes unreviewed", "Contient non vérifié")}
                        </Chip>
                      ) : null}
                    </Stack>
                    <Typography
                      variant="body2"
                      color="textSecondary"
                      sx={{ mt: 0.5 }}
                    >
                      {s.description}
                    </Typography>
                  </Box>
                  <Button
                    size="small"
                    variant="contained"
                    onClick={() =>
                      setPreviewReq({ stackId: s.id, source: "marketplace" })
                    }
                  >
                    {t("Preview & Install", "Aperçu et installer")}
                  </Button>
                </Stack>
              </Paper>
            ))}
          </Stack>
        )}
      </Stack>

      {/* Stack Details & Workflow Guide Dialog */}
      <AccessibleDialog
        open={Boolean(detailManifest)}
        onClose={() => setDetailManifest(null)}
        fullWidth
        aria-labelledby={detailTitleId}
      >
        <DialogTitle id={detailTitleId}>
          {detailManifest
            ? `${detailManifest.icon ? `${detailManifest.icon} ` : ""}${detailManifest.name}`
            : t("Stack details", "Détails du pack")}
        </DialogTitle>
        <DialogContent>
          {detailManifest ? (
            <Stack spacing={1.5}>
              <Typography variant="body2" color="textSecondary">
                {detailManifest.id} · v{detailManifest.version} ·{" "}
                {t("by", "par")} {detailManifest.author}
              </Typography>
              <Typography variant="body2">{detailManifest.description}</Typography>
              {detailManifest.tags.length > 0 ? (
                <Stack direction="row" spacing={0.5} flexWrap="wrap">
                  {detailManifest.tags.map((tag) => (
                    <Chip key={tag} size="small" variant="outlined">
                      #{tag}
                    </Chip>
                  ))}
                </Stack>
              ) : null}
              <Typography variant="subtitle2">
                {t("Plugins", "Extensions")} ({detailManifest.plugins.length})
              </Typography>
              {detailManifest.plugins.map((p) => (
                <Paper
                  key={p.pluginId}
                  variant="outlined"
                  sx={{ p: 1.25, borderRadius: 1.5 }}
                >
                  <Typography variant="subtitle2">
                    {p.pluginId}
                    {p.version ? ` v${p.version}` : ""}
                    {p.optional ? ` (${t("optional", "optionnel")})` : ""}
                  </Typography>
                  {p.role ? (
                    <Typography variant="caption" color="textSecondary">
                      {p.role}
                    </Typography>
                  ) : null}
                </Paper>
              ))}
              {detailManifest.workflowGuide ? (
                <Box>
                  <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
                    {t("Workflow Guide", "Guide du flux")}
                  </Typography>
                  <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 1.5 }}>
                    <Markdown
                      allowedElements={[
                        "p",
                        "h1",
                        "h2",
                        "h3",
                        "strong",
                        "em",
                        "code",
                        "pre",
                        "ul",
                        "ol",
                        "li",
                        "br",
                      ]}
                      unwrapDisallowed
                    >
                      {detailManifest.workflowGuide}
                    </Markdown>
                  </Paper>
                </Box>
              ) : null}
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDetailManifest(null)}>
            {t("Close", "Fermer")}
          </Button>
        </DialogActions>
      </AccessibleDialog>

      {/* Stack Editor Dialog */}
      {editorOpen ? (
        <StackEditorDialog
          initial={editingStack}
          fr={fr}
          onClose={() => setEditorOpen(false)}
          onSaved={async (saved) => {
            setEditorOpen(false)
            setNotice(
              t(
                `Saved stack "${saved.manifest.name}".`,
                `Pack « ${saved.manifest.name} » enregistré.`,
              ),
            )
            await loadLocal()
          }}
        />
      ) : null}

      {/* Import JSON Dialog */}
      <AccessibleDialog
        open={importOpen}
        onClose={
          importing
            ? undefined
            : () => {
                setImportErr("")
                setImportOpen(false)
              }
        }
        suspendEscape={importing}
        fullWidth
        aria-labelledby={importTitleId}
      >
        <DialogTitle id={importTitleId}>
          {t("Import Plugin Stack JSON", "Importer un pack JSON")}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={1.5}>
            {importErr ? <Alert severity="error">{importErr}</Alert> : null}
            <Typography variant="body2" color="textSecondary">
              {t(
                "Paste an exported open-bot.stack.json manifest referencing approved Marketplace plugins.",
                "Collez un manifeste open-bot.stack.json référençant des extensions du catalogue.",
              )}
            </Typography>
            <textarea
              aria-label={t(
                "Stack manifest JSON",
                "Manifeste JSON du pack",
              )}
              rows={10}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder='{"schemaVersion":1,"id":"my-stack",...}'
              style={{
                width: "100%",
                fontFamily: "monospace",
                fontSize: 12,
                padding: 8,
              }}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            disabled={importing}
            onClick={() => {
              setImportErr("")
              setImportOpen(false)
            }}
          >
            {t("Cancel", "Annuler")}
          </Button>
          <Button
            variant="contained"
            disabled={importing || !importText.trim()}
            onClick={() => void handleImport()}
          >
            {importing ? t("Importing…", "Importation…") : t("Import", "Importer")}
          </Button>
        </DialogActions>
      </AccessibleDialog>

      {/* Delete Saved Stack Confirmation */}
      <AccessibleDialog
        open={Boolean(deleteSavedTarget)}
        onClose={
          Boolean(deleteSavedTarget && busyId === deleteSavedTarget.id)
            ? undefined
            : () => {
                setDeleteErr("")
                setDeleteSavedTarget(null)
              }
        }
        suspendEscape={Boolean(deleteSavedTarget && busyId === deleteSavedTarget.id)}
        uiProtected
        fullWidth
        aria-labelledby={deleteTitleId}
      >
        <DialogTitle id={deleteTitleId}>
          {t("Delete Saved Stack", "Supprimer le pack enregistré")}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={1.5}>
            {deleteErr ? <Alert severity="error">{deleteErr}</Alert> : null}
            {deleteSavedTarget ? (
              <Typography variant="body2">
                {t(
                  `Delete saved stack "${deleteSavedTarget.manifest.name}"? Installed plugins are not affected.`,
                  `Supprimer le pack enregistré « ${deleteSavedTarget.manifest.name} » ? Les extensions installées ne seront pas affectées.`,
                )}
              </Typography>
            ) : null}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            disabled={Boolean(deleteSavedTarget && busyId === deleteSavedTarget.id)}
            onClick={() => {
              setDeleteErr("")
              setDeleteSavedTarget(null)
            }}
          >
            {t("Cancel", "Annuler")}
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={busyId === deleteSavedTarget?.id}
            onClick={() => void confirmDeleteSaved()}
          >
            {t("Delete", "Supprimer")}
          </Button>
        </DialogActions>
      </AccessibleDialog>

      {/* Preflight & Install Dialog */}
      {previewReq ? (
        <StackInstallDialog
          request={previewReq}
          fr={fr}
          onClose={() => setPreviewReq(null)}
          onCompleted={async () => {
            await loadLocal()
            await onPluginsChanged()
          }}
        />
      ) : null}

      {/* Uninstall Dialog */}
      <AccessibleDialog
        open={Boolean(uninstallTarget)}
        onClose={
          Boolean(uninstallTarget && busyId === uninstallTarget.id)
            ? undefined
            : () => {
                setUninstallErr("")
                setUninstallTarget(null)
              }
        }
        suspendEscape={Boolean(uninstallTarget && busyId === uninstallTarget.id)}
        uiProtected
        fullWidth
        aria-labelledby={uninstallTitleId}
      >
        <DialogTitle id={uninstallTitleId}>
          {t("Remove Plugin Stack", "Supprimer le pack d’extensions")}
        </DialogTitle>
        <DialogContent>
          {uninstallTarget ? (
            <Stack spacing={1.5}>
              {uninstallErr ? <Alert severity="error">{uninstallErr}</Alert> : null}
              <Typography variant="body2">
                {t(
                  `Remove "${uninstallTarget.manifest.name}" and its workflow tour from your account?`,
                  `Supprimer « ${uninstallTarget.manifest.name} » et sa visite guidée de votre compte ?`,
                )}
              </Typography>
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                  fontSize: 13,
                }}
              >
                <input
                  type="checkbox"
                  checked={removeUniquePlugins}
                  onChange={(e) => setRemoveUniquePlugins(e.target.checked)}
                />
                <span>
                  {t(
                    "Also uninstall plugins that were installed solely by this stack (never removes pre-existing, shared, or Team Pack plugins).",
                    "Désinstaller aussi les extensions installées uniquement par ce pack (conserve les extensions préexistantes, partagées ou gérées par l’équipe).",
                  )}
                </span>
              </label>
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            disabled={Boolean(uninstallTarget && busyId === uninstallTarget.id)}
            onClick={() => {
              setUninstallErr("")
              setUninstallTarget(null)
            }}
          >
            {t("Cancel", "Annuler")}
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={busyId === uninstallTarget?.id}
            onClick={() => void handleUninstall()}
          >
            {t("Remove", "Supprimer")}
          </Button>
        </DialogActions>
      </AccessibleDialog>
    </Stack>
  )
}

function StackEditorDialog({
  initial,
  fr,
  onClose,
  onSaved,
}: {
  initial: PluginStackManifest | null
  fr: boolean
  onClose: () => void
  onSaved: (saved: SavedStackItem) => Promise<void>
}) {
  const t = (en: string, frText: string) => (fr ? frText : en)
  const editorTitleId = useId()
  const [name, setName] = useState(initial?.name ?? "")
  const [id, setId] = useState(initial?.id ?? "")
  const [idTouched, setIdTouched] = useState(Boolean(initial))
  const [version, setVersion] = useState(initial?.version ?? "1.0.0")
  const [author, setAuthor] = useState(initial?.author ?? "open-bot user")
  const [category, setCategory] = useState(initial?.category ?? "productivity")
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(", "))
  const [icon, setIcon] = useState(initial?.icon ?? "")
  const [layoutFolder, setLayoutFolder] = useState(initial?.layoutFolder ?? "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [workflowGuide, setWorkflowGuide] = useState(
    initial?.workflowGuide ?? "",
  )
  const [plugins, setPlugins] = useState<StackPluginRef[]>(
    initial?.plugins ?? [],
  )
  const [defaultsText, setDefaultsText] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (initial?.plugins ?? [])
        .filter((p) => p.defaultSettings)
        .map((p) => [p.pluginId, JSON.stringify(p.defaultSettings)]),
    ),
  )
  const [toursJson, setToursJson] = useState(
    initial?.tours ? JSON.stringify(initial.tours, null, 2) : "",
  )
  const [searchQ, setSearchQ] = useState("")
  const [searchHits, setSearchHits] = useState<MarketPlugin[]>([])
  const [manualPluginId, setManualPluginId] = useState("")
  const [saving, setSaving] = useState(false)
  const [drafting, setDrafting] = useState(false)
  const [err, setErr] = useState("")
  const [validationMsg, setValidationMsg] = useState("")

  async function searchPlugins() {
    setErr("")
    try {
      const res = await api<MarketCatalogResponse>(
        `/api/plugins/market?q=${encodeURIComponent(searchQ.trim())}&limit=10`,
      )
      setSearchHits(res.plugins ?? [])
    } catch (e) {
      setErr(
        errText(
          e,
          t("Marketplace search failed.", "Échec de la recherche dans le catalogue."),
        ),
      )
    }
  }

  function addPlugin(pluginId: string) {
    const clean = pluginId.trim().toLowerCase()
    if (!clean || plugins.some((p) => p.pluginId === clean)) return
    setPlugins([...plugins, { pluginId: clean }])
    setManualPluginId("")
  }

  async function generateTourDraft() {
    if (plugins.length === 0) return
    setDrafting(true)
    setErr("")
    try {
      const ids = plugins.map((p) => p.pluginId).join(",")
      const res = await api<TourTargetsResponse>(
        `/api/plugin-stacks/tour-targets?plugins=${encodeURIComponent(ids)}`,
      )
      const steps: StackTourInput["steps"] = [
        {
          id: "apps-overview",
          page: "/apps",
          title: {
            en: `Welcome to ${name || "your workflow"}`,
            fr: `Bienvenue dans ${name || "votre flux"}`,
          },
          description: {
            en: "This stack bundles your workflow plugins together.",
            fr: "Ce pack réunit les extensions de votre flux de travail.",
          },
        },
      ]
      let idx = 1
      for (const p of res.plugins) {
        if (p.targets.length > 0) {
          const first = p.targets[0]!
          steps.push({
            id: `step-${idx++}`,
            page: first.page,
            target: first.target,
            title: {
              en: `${p.name}: ${first.purpose}`,
              fr: `${p.name} : ${first.purpose}`,
            },
            description: {
              en: first.behavior,
              fr: first.behavior,
            },
          })
        } else if (p.appPages.length > 0) {
          const firstPage = p.appPages[0]!
          steps.push({
            id: `step-${idx++}`,
            page: firstPage.page,
            title: {
              en: `${p.name} (${firstPage.title})`,
              fr: `${p.name} (${firstPage.title})`,
            },
            description: {
              en: `Explore ${p.name} as part of this workflow.`,
              fr: `Découvrez ${p.name} dans le cadre de ce flux de travail.`,
            },
          })
        }
      }
      const draft: StackTourInput[] = [
        {
          id: "workflow",
          version: 1,
          title: {
            en: `${name || "Workflow"} guided tour`,
            fr: `Visite guidée : ${name || "Flux"}`,
          },
          trigger: "install",
          steps,
        },
      ]
      setToursJson(JSON.stringify(draft, null, 2))
      setValidationMsg(
        t(
          `Generated ${steps.length}-step tour draft from ${res.plugins.length} plugin(s).`,
          `Brouillon de visite de ${steps.length} étapes généré depuis ${res.plugins.length} extension(s).`,
        ),
      )
    } catch (e) {
      setErr(
        errText(
          e,
          t(
            "Could not load tour targets.",
            "Impossible de charger les cibles de visite.",
          ),
        ),
      )
    } finally {
      setDrafting(false)
    }
  }

  function buildManifest(): PluginStackManifest {
    let tours: StackTourInput[] | undefined
    if (toursJson.trim()) {
      const parsed = JSON.parse(toursJson) as StackTourInput[] | StackTourInput
      tours = Array.isArray(parsed) ? parsed : [parsed]
    }
    const tags = tagsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    const resolvedPlugins: StackPluginRef[] = plugins.map((entry) => {
      const rawDef = defaultsText[entry.pluginId]?.trim()
      let defaultSettings: Record<string, string> | undefined
      if (rawDef) {
        const parsedDef = JSON.parse(rawDef) as Record<string, string>
        if (parsedDef && typeof parsedDef === "object" && !Array.isArray(parsedDef)) {
          defaultSettings = parsedDef
        } else {
          throw new Error(
            t(
              `Default settings for "${entry.pluginId}" must be a JSON object.`,
              `Les paramètres par défaut de « ${entry.pluginId} » doivent être un objet JSON.`,
            ),
          )
        }
      }
      return {
        ...entry,
        ...(defaultSettings ? { defaultSettings } : { defaultSettings: undefined }),
      }
    })
    return {
      schemaVersion: 1,
      id: (id || slugify(name)).trim(),
      name: name.trim(),
      version: version.trim(),
      description: description.trim(),
      author: author.trim(),
      category: category.trim(),
      tags,
      ...(icon.trim() ? { icon: icon.trim() } : {}),
      ...(layoutFolder.trim() ? { layoutFolder: layoutFolder.trim() } : {}),
      ...(workflowGuide.trim() ? { workflowGuide: workflowGuide.trim() } : {}),
      plugins: resolvedPlugins,
      ...(tours && tours.length > 0 ? { tours } : {}),
    }
  }

  async function handleValidate() {
    setErr("")
    setValidationMsg("")
    try {
      const manifest = buildManifest()
      await api("/api/plugin-stacks/validate", {
        method: "POST",
        body: JSON.stringify({ manifest }),
      })
      setValidationMsg(
        t(
          "Stack manifest and guided tour are valid against Marketplace plugins.",
          "Le manifeste et la visite guidée sont valides par rapport au catalogue.",
        ),
      )
    } catch (e) {
      setErr(
        errText(e, t("Validation failed.", "Échec de la validation.")),
      )
    }
  }

  async function handleSave() {
    setSaving(true)
    setErr("")
    try {
      const manifest = buildManifest()
      const method = initial ? "PUT" : "POST"
      const url = initial
        ? `/api/plugin-stacks/${encodeURIComponent(initial.id)}`
        : "/api/plugin-stacks"
      const res = await api<{ stack: SavedStackItem }>(url, {
        method,
        body: JSON.stringify({ manifest }),
      })
      await onSaved(res.stack)
    } catch (e) {
      setErr(
        errText(
          e,
          t("Could not save stack.", "Impossible d’enregistrer le pack."),
        ),
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <AccessibleDialog
      open
      onClose={saving ? undefined : onClose}
      suspendEscape={saving}
      fullWidth
      aria-labelledby={editorTitleId}
    >
      <DialogTitle id={editorTitleId}>
        {initial
          ? t(`Edit Stack: ${initial.name}`, `Modifier : ${initial.name}`)
          : t("Create Plugin Stack", "Créer un pack d’extensions")}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={1.5}>
        {err ? <Alert severity="error">{err}</Alert> : null}
        {validationMsg ? <Alert severity="success">{validationMsg}</Alert> : null}

        <Stack direction="row" spacing={1}>
          <TextField
            label={t("Name", "Nom")}
            style={{ flex: 1 }}
            value={name}
            onChange={(e) => {
              const v = e.currentTarget.value
              setName(v)
              if (!initial && !idTouched) setId(slugify(v))
            }}
          />
          <TextField
            label="ID"
            disabled={Boolean(initial)}
            value={id}
            onChange={(e) => {
              setIdTouched(true)
              setId(e.currentTarget.value)
            }}
          />
        </Stack>

        <Stack direction="row" spacing={1}>
          <TextField
            label={t("Version", "Version")}
            value={version}
            onChange={(e) => setVersion(e.currentTarget.value)}
          />
          <TextField
            label={t("Category", "Catégorie")}
            value={category}
            onChange={(e) => setCategory(e.currentTarget.value)}
          />
          <TextField
            label={t("Author", "Auteur")}
            value={author}
            onChange={(e) => setAuthor(e.currentTarget.value)}
          />
        </Stack>

        <Stack direction="row" spacing={1}>
          <TextField
            label={t("Icon (emoji)", "Icône (emoji)")}
            value={icon}
            onChange={(e) => setIcon(e.currentTarget.value)}
          />
          <TextField
            label={t("Tags (comma-separated)", "Tags (séparés par virgule)")}
            style={{ flex: 1 }}
            value={tagsText}
            onChange={(e) => setTagsText(e.currentTarget.value)}
          />
        </Stack>

        <TextField
          label={t("Apps folder (optional)", "Dossier Apps (optionnel)")}
          style={{ width: "100%" }}
          value={layoutFolder}
          onChange={(e) => setLayoutFolder(e.currentTarget.value)}
        />

        <TextField
          label={t("Description", "Description")}
          style={{ width: "100%" }}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
        />

        <Divider />

        <Typography variant="subtitle2">
          {t("Marketplace Plugins", "Extensions du catalogue")} ({plugins.length})
        </Typography>

        <Stack direction="row" spacing={1}>
          <TextField
            aria-label={t(
              "Search Marketplace plugins",
              "Chercher des extensions du catalogue",
            )}
            style={{ flex: 1 }}
            placeholder={t("Search Marketplace plugins…", "Chercher une extension…")}
            value={searchQ}
            onChange={(e) => setSearchQ(e.currentTarget.value)}
          />
          <Button
            size="small"
            variant="outlined"
            onClick={() => void searchPlugins()}
          >
            {t("Search", "Chercher")}
          </Button>
        </Stack>

        {searchHits.length > 0 ? (
          <Stack direction="row" spacing={0.5} flexWrap="wrap">
            {searchHits.map((p) => (
              <Button
                key={p.id}
                size="small"
                variant="outlined"
                onClick={() => addPlugin(p.id)}
              >
                + {p.name} ({p.id})
              </Button>
            ))}
          </Stack>
        ) : null}

        <Stack direction="row" spacing={1}>
          <TextField
            aria-label={t("Add plugin by ID", "Ajouter une extension par ID")}
            style={{ flex: 1 }}
            placeholder={t("Or add by plugin ID…", "Ou ajouter par ID…")}
            value={manualPluginId}
            onChange={(e) => setManualPluginId(e.currentTarget.value)}
          />
          <Button
            size="small"
            variant="outlined"
            onClick={() => addPlugin(manualPluginId)}
          >
            {t("Add", "Ajouter")}
          </Button>
        </Stack>

        {plugins.map((entry, idx) => (
          <Paper
            key={entry.pluginId}
            variant="outlined"
            sx={{ p: 1.25, borderRadius: 1.5 }}
          >
            <Stack spacing={1}>
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                justifyContent="space-between"
              >
                <Typography variant="subtitle2">{entry.pluginId}</Typography>
                <Stack direction="row" spacing={1} alignItems="center">
                  <label style={{ fontSize: 12, display: "flex", gap: 4 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(entry.optional)}
                      onChange={(e) =>
                        setPlugins(
                          plugins.map((p, i) =>
                            i === idx
                              ? { ...p, optional: e.target.checked || undefined }
                              : p,
                          ),
                        )
                      }
                    />
                    {t("Optional", "Optionnel")}
                  </label>
                  <Button
                    size="small"
                    color="error"
                    onClick={() => {
                      setPlugins(plugins.filter((_, i) => i !== idx))
                      setDefaultsText((prev) => {
                        const next = { ...prev }
                        delete next[entry.pluginId]
                        return next
                      })
                    }}
                  >
                    {t("Remove", "Retirer")}
                  </Button>
                </Stack>
              </Stack>
              <Stack direction="row" spacing={1}>
                <TextField
                  aria-label={t(
                    `Role for ${entry.pluginId}`,
                    `Rôle de ${entry.pluginId}`,
                  )}
                  style={{ flex: 1 }}
                  placeholder={t("Role in workflow (optional)", "Rôle dans le flux")}
                  value={entry.role ?? ""}
                  onChange={(e) => {
                    const val = e.currentTarget.value
                    setPlugins(
                      plugins.map((p, i) =>
                        i === idx ? { ...p, role: val || undefined } : p,
                      ),
                    )
                  }}
                />
                <TextField
                  aria-label={t(
                    `Pinned version for ${entry.pluginId}`,
                    `Version fixée pour ${entry.pluginId}`,
                  )}
                  placeholder={t("Pin version (optional)", "Version (opt.)")}
                  value={entry.version ?? ""}
                  onChange={(e) => {
                    const val = e.currentTarget.value
                    setPlugins(
                      plugins.map((p, i) =>
                        i === idx ? { ...p, version: val || undefined } : p,
                      ),
                    )
                  }}
                />
              </Stack>
              <TextField
                aria-label={t(
                  `Non-secret default settings JSON for ${entry.pluginId}`,
                  `Paramètres par défaut non secrets (JSON) pour ${entry.pluginId}`,
                )}
                style={{ width: "100%" }}
                placeholder={t(
                  'Default non-secret settings JSON (optional), e.g. {"currency":"USD"}',
                  'Paramètres non secrets par défaut (JSON, opt.), ex. {"currency":"EUR"}',
                )}
                value={defaultsText[entry.pluginId] ?? ""}
                onChange={(e) => {
                  const val = e.currentTarget.value
                  setDefaultsText((prev) => ({ ...prev, [entry.pluginId]: val }))
                }}
              />
            </Stack>
          </Paper>
        ))}

        <Divider />

        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="space-between"
        >
          <Typography variant="subtitle2">
            {t("Workflow Guided Tour (JSON)", "Visite guidée du flux (JSON)")}
          </Typography>
          <Button
            size="small"
            variant="outlined"
            disabled={plugins.length === 0 || drafting}
            onClick={() => void generateTourDraft()}
          >
            {drafting
              ? t("Generating…", "Génération…")
              : t(
                  "Generate draft from plugins",
                  "Générer depuis les extensions",
                )}
          </Button>
        </Stack>
        <textarea
          aria-label={t(
            "Workflow guided tour JSON",
            "JSON de la visite guidée du flux",
          )}
          rows={7}
          value={toursJson}
          onChange={(e) => setToursJson(e.target.value)}
          placeholder='[{"id":"workflow","version":1,"title":"...","trigger":"install","steps":[...]}]'
          style={{
            width: "100%",
            fontFamily: "monospace",
            fontSize: 12,
            padding: 8,
          }}
        />

        <Typography variant="subtitle2">
          {t(
            "Workflow Guide (Markdown, optional)",
            "Guide du flux (Markdown, optionnel)",
          )}
        </Typography>
        <textarea
          aria-label={t(
            "Workflow guide Markdown",
            "Guide du flux en Markdown",
          )}
          rows={4}
          value={workflowGuide}
          onChange={(e) => setWorkflowGuide(e.target.value)}
          placeholder={t("## Workflow overview...", "## Aperçu du flux de travail…")}
          style={{
            width: "100%",
            fontFamily: "monospace",
            fontSize: 12,
            padding: 8,
          }}
        />
      </Stack>
      </DialogContent>

      <DialogActions>
        <Button disabled={saving} onClick={onClose}>
          {t("Cancel", "Annuler")}
        </Button>
        <Button variant="outlined" onClick={() => void handleValidate()}>
          {t("Validate", "Valider")}
        </Button>
        <Button
          variant="contained"
          disabled={saving || plugins.length === 0}
          onClick={() => void handleSave()}
        >
          {saving
            ? t("Saving…", "Enregistrement…")
            : t("Save Stack", "Enregistrer")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function StackInstallDialog({
  request,
  fr,
  onClose,
  onCompleted,
}: {
  request: {
    stackId?: string
    source?: "local" | "marketplace" | "installed"
    manifest?: PluginStackManifest
  }
  fr: boolean
  onClose: () => void
  onCompleted: () => Promise<void>
}) {
  const t = useCallback((en: string, frText: string) => (fr ? frText : en), [fr])
  const installTitleId = useId()
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<StackPreviewPayload | null>(null)
  const [excluded, setExcluded] = useState<string[]>([])
  const [allowUnreviewed, setAllowUnreviewed] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [pollStopped, setPollStopped] = useState(false)
  const [operation, setOperation] = useState<StackInstallOperation | null>(null)
  const [err, setErr] = useState("")
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const loadPreview = useCallback(async () => {
    setLoading(true)
    setErr("")
    try {
      const res = await api<StackPreviewPayload>("/api/plugin-stacks/preview", {
        method: "POST",
        body: JSON.stringify(request),
      })
      if (mounted.current) setData(res)
    } catch (e) {
      if (mounted.current) {
        setErr(
          errText(
            e,
            t("Preview failed.", "Échec de l’aperçu du pack."),
          ),
        )
      }
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [request, t])

  useEffect(() => {
    void loadPreview()
  }, [loadPreview])

  const selectedMembers =
    data?.preview.members.filter((m) => !excluded.includes(m.pluginId)) ?? []
  const activeSelectedMembers = selectedMembers.filter(
    (m) => m.status === "install" || m.status === "unreviewed",
  )
  const selectedPermissions = [
    ...new Set(activeSelectedMembers.flatMap((m) => m.permissions)),
  ]
  const selectedSetupCommands = activeSelectedMembers.flatMap((m) =>
    m.setupCommands.map((command) => ({ pluginId: m.pluginId, command })),
  )
  const selectedHasUnreviewed = selectedMembers.some((m) => m.unreviewed)
  const selectedHasMessageConsent = activeSelectedMembers.some(
    (m) => m.needsMessageConsent,
  )
  const selectedHasBlockers = selectedMembers.some(
    (m) =>
      m.status === "blocked" ||
      m.status === "needs_purchase" ||
      m.status === "needs_market_key",
  )

  async function pollOperation(initial: StackInstallOperation) {
    let current = initial
    let consecutiveErrors = 0
    setPollStopped(false)
    while (current.state === "running" && mounted.current) {
      await new Promise((resolve) => setTimeout(resolve, 600))
      if (!mounted.current) break
      try {
        const poll = await api<{ operation: StackInstallOperation }>(
          `/api/plugin-stacks/install-status/${encodeURIComponent(current.id)}`,
          { cache: "no-store" },
        )
        consecutiveErrors = 0
        current = poll.operation
        if (mounted.current) setOperation(current)
      } catch (e) {
        consecutiveErrors += 1
        if (consecutiveErrors >= 3) {
          if (mounted.current) {
            setPollStopped(true)
            setErr(
              errText(
                e,
                t(
                  "Lost connection while checking installation progress. Click Check status to resume.",
                  "Connexion interrompue pendant le suivi. Cliquez sur Vérifier le statut pour reprendre.",
                ),
              ),
            )
          }
          return
        }
      }
    }
    if (mounted.current && current.state !== "running") {
      await onCompleted()
    }
  }

  async function runInstall() {
    if (!data) return
    setInstalling(true)
    setPollStopped(false)
    setErr("")
    const operationId = `stack-${crypto.randomUUID().slice(0, 24)}`
    try {
      const startRes = await api<{ operation: StackInstallOperation }>(
        "/api/plugin-stacks/install",
        {
          method: "POST",
          body: JSON.stringify({
            ...request,
            operationId,
            stackReviewDigest: data.preview.stackReviewDigest,
            confirm: true,
            allowUnreviewed,
            excludePlugins: excluded,
            async: true,
          }),
        },
      )
      const current = startRes.operation
      if (mounted.current) setOperation(current)
      await pollOperation(current)
    } catch (e) {
      if (mounted.current) {
        setErr(
          errText(e, t("Installation failed.", "Échec de l’installation.")),
        )
      }
    } finally {
      if (mounted.current) setInstalling(false)
    }
  }

  async function resumePoll() {
    if (!operation) return
    setInstalling(true)
    setErr("")
    try {
      await pollOperation(operation)
    } finally {
      if (mounted.current) setInstalling(false)
    }
  }

  const primaryTour =
    operation?.state === "completed"
      ? operation.installedStack?.parsedTours?.[0]
      : undefined

  const busyStarting = installing && !operation
  return (
    <AccessibleDialog
      open
      onClose={busyStarting ? undefined : onClose}
      uiProtected
      suspendEscape={busyStarting}
      fullWidth
      aria-labelledby={installTitleId}
    >
      <DialogTitle id={installTitleId}>
        {data
          ? `${data.preview.stack.icon ? `${data.preview.stack.icon} ` : ""}${data.preview.stack.name}`
          : t("Preview Plugin Stack", "Aperçu du pack")}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={1.5}>
        {loading || (operation?.state === "running" && !pollStopped) ? (
          <LinearProgress />
        ) : null}
        {err ? <Alert severity="error">{err}</Alert> : null}

        {operation ? (
          <Stack spacing={1.5}>
            <Alert
              severity={
                operation.state === "running"
                  ? "info"
                  : operation.state === "completed"
                    ? "success"
                    : operation.state === "partial"
                      ? "warning"
                      : "error"
              }
            >
              {operation.state === "running"
                ? t("Installing stack plugins…", "Installation des extensions du pack…")
                : operation.state === "completed"
                  ? t("Stack installed successfully.", "Pack installé avec succès.")
                  : operation.error ??
                    t(
                      "Stack install finished with issues.",
                      "Installation terminée avec des erreurs.",
                    )}
            </Alert>
            {operation.steps.map((s) => (
              <Stack
                key={s.pluginId}
                direction="row"
                spacing={1}
                alignItems="center"
                justifyContent="space-between"
              >
                <Box>
                  <Typography variant="body2">
                    {s.name ?? s.pluginId} {s.version ? `v${s.version}` : ""}
                  </Typography>
                  {s.error ? (
                    <Typography variant="caption" color="error">
                      {s.error}
                    </Typography>
                  ) : null}
                </Box>
                <Chip
                  size="small"
                  color={
                    s.state === "completed"
                      ? "success"
                      : s.state === "failed"
                        ? "error"
                        : s.state === "running"
                          ? "primary"
                          : undefined
                  }
                >
                  {stepStateLabel(s.state, fr)}
                </Chip>
              </Stack>
            ))}
            {operation.configPending && operation.configPending.length > 0 ? (
              <Alert severity="info">
                {t(
                  `Plugins needing configuration: ${operation.configPending.map((c) => `${c.name} (${c.missingKeys.join(", ")})`).join("; ")}`,
                  `Extensions à configurer : ${operation.configPending.map((c) => `${c.name} (${c.missingKeys.join(", ")})`).join("; ")}`,
                )}
              </Alert>
            ) : null}
          </Stack>
        ) : data ? (
          <>
            <Typography variant="body2" color="textSecondary">
              {data.preview.stack.description}
            </Typography>

            <Typography variant="subtitle2">
              {t("Plugins in this stack", "Extensions du pack")} (
              {data.preview.members.length})
            </Typography>
            {data.preview.members.map((m) => {
              const isExcluded = excluded.includes(m.pluginId)
              const price = formatPrice(m.priceCents, fr)
              return (
                <Paper
                  key={m.pluginId}
                  variant="outlined"
                  sx={{
                    p: 1.25,
                    borderRadius: 1.5,
                    opacity: isExcluded ? 0.55 : 1,
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    justifyContent="space-between"
                  >
                    <Stack direction="row" spacing={1} alignItems="center">
                      {m.optional ? (
                        <input
                          type="checkbox"
                          checked={!isExcluded}
                          aria-label={t(
                            `Include optional plugin ${m.name ?? m.pluginId}`,
                            `Inclure l’extension optionnelle ${m.name ?? m.pluginId}`,
                          )}
                          onChange={(e) =>
                            setExcluded(
                              e.target.checked
                                ? excluded.filter((x) => x !== m.pluginId)
                                : [...excluded, m.pluginId],
                            )
                          }
                        />
                      ) : null}
                      <Box>
                        <Typography variant="subtitle2">
                          {m.name ?? m.pluginId}
                          {m.resolvedVersion ? ` v${m.resolvedVersion}` : ""}
                          {price ? ` · ${price}` : ""}
                        </Typography>
                        {m.role ? (
                          <Typography variant="caption" color="textSecondary">
                            {m.role}
                          </Typography>
                        ) : null}
                        {m.unreviewed && m.trust ? (
                          <Typography
                            variant="caption"
                            color="textSecondary"
                            sx={{ display: "block" }}
                          >
                            {t(
                              `Community trust: ${m.trust.trustworthy} trustworthy · ${m.trust.untrustworthy} untrustworthy`,
                              `Confiance communauté : ${m.trust.trustworthy} fiable · ${m.trust.untrustworthy} non fiable`,
                            )}
                          </Typography>
                        ) : null}
                      </Box>
                    </Stack>
                    <Chip
                      size="small"
                      color={
                        m.status === "install" || m.status === "enable"
                          ? "primary"
                          : m.status === "already_installed" ||
                              m.status === "team_managed"
                            ? "success"
                            : "warning"
                      }
                    >
                      {memberStatusLabel(m.status, fr)}
                    </Chip>
                  </Stack>
                  {m.error ? (
                    <Typography
                      variant="caption"
                      color="error"
                      sx={{ display: "block", mt: 0.5 }}
                    >
                      {m.error}
                    </Typography>
                  ) : null}
                  {m.status === "needs_purchase" && m.checkoutUrl ? (
                    <a
                      href={m.checkoutUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ fontSize: 12, display: "inline-block", marginTop: 4 }}
                    >
                      {t("Buy on Marketplace ↗", "Acheter sur le catalogue ↗")}
                    </a>
                  ) : null}
                </Paper>
              )
            })}

            {selectedPermissions.length > 0 ? (
              <Box>
                <Typography variant="subtitle2">
                  {t("Combined permissions", "Autorisations combinées")}
                </Typography>
                <ul style={{ margin: "4px 0 0 18px", fontSize: 13 }}>
                  {selectedPermissions.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </Box>
            ) : null}

            {selectedHasMessageConsent ? (
              <Alert severity="info">
                {t(
                  "One or more selected plugins request automatic access to chat messages, voice transcripts, or UI control. Installing confirms this consent.",
                  "Une ou plusieurs extensions sélectionnées demandent l’accès automatique aux messages, transcriptions ou au contrôle de l’interface. L’installation vaut confirmation.",
                )}
              </Alert>
            ) : null}

            {selectedSetupCommands.length > 0 ? (
              <Alert severity="warning">
                <Typography variant="subtitle2">
                  {t(
                    "Root setup commands that will run on your desktop:",
                    "Commandes d’installation root exécutées sur votre bureau :",
                  )}
                </Typography>
                <ul style={{ margin: "4px 0 0 18px", fontSize: 12 }}>
                  {selectedSetupCommands.map((s, i) => (
                    <li key={`${s.pluginId}-${i}`}>
                      <strong>{s.pluginId}:</strong> <code>{s.command}</code>
                    </li>
                  ))}
                </ul>
              </Alert>
            ) : null}

            {data.preview.stack.layoutFolder ? (
              <Typography variant="body2" color="textSecondary">
                {t(
                  `Will group stack apps into /apps folder: "${data.preview.stack.layoutFolder}".`,
                  `Regroupera les applications du pack dans le dossier /apps : « ${data.preview.stack.layoutFolder} ».`,
                )}
              </Typography>
            ) : null}

            {data.preview.tours.length > 0 ? (
              <Box>
                <Typography variant="subtitle2">
                  {t("Included workflow tour", "Visite guidée incluse")}
                </Typography>
                {data.preview.tours.map((tour) => (
                  <Typography key={tour.id} variant="body2" color="textSecondary">
                    • {titleText(tour.title, fr)} ({tour.stepCount}{" "}
                    {t("steps", "étapes")})
                  </Typography>
                ))}
              </Box>
            ) : null}

            {selectedHasUnreviewed ? (
              <Alert severity="warning">
                <label
                  style={{ display: "flex", gap: 8, alignItems: "flex-start" }}
                >
                  <input
                    type="checkbox"
                    checked={allowUnreviewed}
                    onChange={(e) => setAllowUnreviewed(e.target.checked)}
                  />
                  <span>
                    {t(
                      "This stack includes a plugin with an incomplete security review. I accept installing it at my own risk.",
                      "Ce pack inclut une extension dont l’analyse de sécurité est incomplète. J’accepte de l’installer à mes risques.",
                    )}
                  </span>
                </label>
              </Alert>
            ) : null}
          </>
        ) : null}
      </Stack>
      </DialogContent>

      <DialogActions>
        <Button disabled={busyStarting} onClick={onClose}>
          {t("Close", "Fermer")}
        </Button>
        {operation ? (
          <>
            {operation.state === "running" && pollStopped ? (
              <Button
                variant="outlined"
                disabled={installing}
                onClick={() => void resumePoll()}
              >
                {t("Check status", "Vérifier le statut")}
              </Button>
            ) : null}
            {operation.state !== "completed" && operation.state !== "running" ? (
              <Button
                variant="outlined"
                onClick={() => {
                  setOperation(null)
                  void loadPreview()
                }}
              >
                {t("Retry failed", "Réessayer")}
              </Button>
            ) : null}
            {primaryTour ? (
              <Button
                variant="contained"
                onClick={() => {
                  onClose()
                  launchTour(primaryTour.id)
                }}
              >
                {t("Start workflow tour", "Lancer la visite")}
              </Button>
            ) : null}
          </>
        ) : (
          <Button
            variant="contained"
            disabled={
              loading ||
              installing ||
              !data ||
              selectedMembers.length === 0 ||
              selectedHasBlockers ||
              (selectedHasUnreviewed && !allowUnreviewed)
            }
            onClick={() => void runInstall()}
          >
            {installing
              ? t("Installing…", "Installation…")
              : t("Install Stack", "Installer le pack")}
          </Button>
        )}
      </DialogActions>
    </AccessibleDialog>
  )
}
