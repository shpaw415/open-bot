import type { CronJob, Db, PluginAppliedLog, User } from "@open-bot/db"
import {
  configIsSecret,
  configurationIssues,
  declaresWorker,
  type FetchLike,
  manifestIssuesText,
  PLUGIN_ID_PATTERN,
  PLUGIN_VERSION_PATTERN,
  type PluginManifest,
  parsePluginManifest,
  pluginPermissionSummary,
  needsMessageConsent,
  type VendoredNpmFile,
  type VendoredVerdict,
  validateConfigValue,
  verifyVendoredPackage,
} from "@open-bot/plugin-kit"
import { csrfErrorForCookieMutation } from "./backup-api"
import {
  DEFAULT_JSON_BODY_MAX,
  PLUGIN_MANIFEST_BODY_MAX,
  readBoundedJson,
} from "./body-limit"
import { GUARD_JOB_RE, nextRunMs } from "./cron"
import { leaseFor } from "./desktop-lease"
import { EventHub } from "./events"
import { writerVersion } from "./plugin-configuration-version"
import { continueDelivery, deliveries, openDelivery, trackInstall } from "./plugin-delivery"
import { pluginSetupDone } from "./docker"
import {
  githubToken,
  marketplaceToken,
  marketplaceUrl,
  publicOrigin,
  trustProxy,
} from "./env"
import { HttpError, httpErrorResponse, RetryableError } from "./http-error"
import { keyVaultSpecById } from "./key-vault"
import { effectiveProto } from "./origin-guard"
import { sha256 } from "./passwords"
import { dashboardLanguages } from "./plugin-languages"
import { editAppearance, installedAppearance } from "./plugin-appearance"
import { fetchPluginArtifact } from "./plugin-artifact"
import {
  allowEmbedLayoutWrite,
  EMBED_LAYOUT_MAX_BYTES,
  embedLayoutSettingKey,
  parseStoredEmbedLayout,
  validateEmbedLayout,
} from "./plugin-embed-layout"
import {
  pluginUsesServerFramework,
  runPluginCompatTest,
  schedulePluginCompatSweep,
} from "./plugin-compat"
import { approvedSource, pluginCouncil, requireCreatorConfiguration } from "./plugin-council"
import {
  listGuardActive,
  removeGuardActive,
  resolveGuardActiveOnPublish,
} from "./plugin-guard"
import {
  pluginTrustRequests,
  publicTrustRequest,
  type TrustVerdictChoice,
} from "./plugin-trust-requests"
import { redactSecrets } from "./watchdog-rules"
import {
  commitPluginVaultAtomic,
  isStructuredVaultValue,
  parseVaultCommitRequest,
} from "./plugin-vault-store"
import {
  automaticUpdateAllowed,
  dependencyReport,
  recoveryPoint,
} from "./plugin-dependencies"
import { deployPlugin } from "./plugin-deployment"
import { editServiceGrant, serviceCatalog } from "./plugin-services/broker"
import { managedPlugin } from "./pack-plugin-state"
import { type PackHold, packHold, packRefusal } from "./pack-state"
import {
  type InstallProgress,
  installReceipt,
  startInstall,
} from "./plugin-install-receipts"
import {
  checkLocalPluginPath,
  readLocalPluginFiles,
  readLocalPluginManifest,
} from "./plugin-local"
import {
  changePluginName,
  composerNames,
  inspectPluginNames,
} from "./plugin-names"
import { verifyPluginEndpoint } from "./plugin-endpoint-verify"
import {
  type PluginPageStartStatus,
  pluginPageOwnerToken,
  pluginPageRuntime,
  restartPluginPageServer,
  rotatePluginPageOwnerToken,
  schedulePluginPageRestart,
  wakeDesktopForPage,
} from "./plugin-pages"
import {
  checkoutRevision,
  discardSnapshot,
  verifyReviewTag,
} from "./plugin-revision"
import {
  publicPagesEnabled,
  WEBHOOK_SECRET_MAX_LENGTH,
} from "./plugin-webhooks"
import {
  applyPluginInstall,
  assertPluginCompatible,
  applyPluginUninstall,
  effectivePluginSettings,
  pluginSettingsFor,
  reapplyPluginConfig,
  retryPluginSetup,
  setPluginEnabled,
} from "./plugins-apply"
import { dispatchPluginLifecycle } from "./plugin-hooks"

const POLICY_KEY = "plugin_install_policy"
const AUTO_UPDATE_KEY = "plugin_auto_update"
const MARKET_KEY_SETTING = "marketplace_api_key"
const POLICIES = ["manual", "auto"] as const
type Policy = (typeof POLICIES)[number]
const AUTO_UPDATES = ["off", "stable"] as const
type AutoUpdate = (typeof AUTO_UPDATES)[number]
export const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

const GUARD_CRON_NAME = (pluginId: string) => `plugin:${pluginId}:guard`
const GUARD_EVERY_SECONDS = 86_400

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

export function pluginInstallPolicy(db: Db): Policy {
  const saved = db.getSetting(POLICY_KEY)
  return POLICIES.includes(saved as Policy) ? (saved as Policy) : "manual"
}
const policy = pluginInstallPolicy

function autoUpdate(db: Db): AutoUpdate {
  const saved = db.getSetting(AUTO_UPDATE_KEY)
  return AUTO_UPDATES.includes(saved as AutoUpdate)
    ? (saved as AutoUpdate)
    : "off"
}

// Instance public origin (e.g. https://open-bot.example.com) — the shareable
// base for /hooks/... URLs that `ob-plugin endpoint <id> url` prints. The
// admin sets it on the Plugins tab; it wins over the OPEN_BOT_PUBLIC_URL env
// so an instance can fix its origin without a control-plane redeploy.
const PUBLIC_ORIGIN_KEY = "public_origin"

export function instancePublicOrigin(db: Db): string {
  return db.getSetting(PUBLIC_ORIGIN_KEY) || publicOrigin()
}

function normalizePublicOrigin(value: unknown): string | null {
  const raw = String(value ?? "")
    .trim()
    .replace(/\/+$/, "")
  if (!raw) return ""
  try {
    const url = new URL(raw)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    if (url.username || url.password) return null
    if (url.pathname !== "/" || url.search || url.hash) return null
    return url.origin
  } catch {
    return null
  }
}

// The plugin dashboard home-screen layout: pages of app tiles and folders.
// Keys are tab keys "pluginId:tabId"; stale keys are ignored client-side, so
// validation only guards shape and size.
const LAYOUT_TAB_KEY_RE = /^[a-z0-9][a-z0-9-]{1,62}:[a-z0-9][a-z0-9_-]{0,63}$/
const LAYOUT_MAX_PAGES = 9
const LAYOUT_MAX_ITEMS = 64
const LAYOUT_MAX_FOLDER_ITEMS = 16
const LAYOUT_MAX_BYTES = 16384

const hasControlChar = (value: string) => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return true
  }
  return false
}

const layoutNameOk = (name: unknown): name is string =>
  typeof name === "string" &&
  name.trim().length > 0 &&
  name.length <= 48 &&
  !hasControlChar(name) &&
  !name.includes("<") &&
  !name.includes(">")

export function validateDashboardLayout(value: unknown): string | null {
  if (typeof value !== "string") return "layout must be stored as JSON text"
  if (value.length > LAYOUT_MAX_BYTES) return "layout is too large"
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return "layout must be valid JSON"
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { pages?: unknown }).pages)
  ) {
    return "layout.pages must be a list"
  }
  const pages = (parsed as { pages: unknown[] }).pages
  if (pages.length < 1 || pages.length > LAYOUT_MAX_PAGES)
    return `layout must have 1-${LAYOUT_MAX_PAGES} pages`
  const seen = new Set<string>()
  const folderIds = new Set<string>()
  let total = 0
  for (const [pageIndex, page] of pages.entries()) {
    if (
      typeof page !== "object" ||
      page === null ||
      !Array.isArray((page as { items?: unknown }).items)
    )
      return `page ${pageIndex} must have items`
    for (const [itemIndex, item] of (
      page as { items: unknown[] }
    ).items.entries()) {
      total += 1
      if (total > LAYOUT_MAX_ITEMS)
        return `layout must hold at most ${LAYOUT_MAX_ITEMS} items`
      const where = `page ${pageIndex} item ${itemIndex}`
      if (typeof item !== "object" || item === null)
        return `${where} must be an object`
      const kind = (item as { type?: unknown }).type
      if (kind === "app") {
        const key = (item as { key?: unknown }).key
        if (typeof key !== "string" || !LAYOUT_TAB_KEY_RE.test(key))
          return `${where} has an invalid tab key`
        if (seen.has(key)) return `${where} duplicates tab ${key}`
        seen.add(key)
      } else if (kind === "folder") {
        const id = (item as { id?: unknown }).id
        const name = (item as { name?: unknown }).name
        const items = (item as { items?: unknown }).items
        if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))
          return `${where} has an invalid folder id`
        if (folderIds.has(id)) return `${where} duplicates folder ${id}`
        folderIds.add(id)
        if (!layoutNameOk(name)) return `${where} has an invalid folder name`
        if (!Array.isArray(items)) return `${where} folder must list items`
        if (items.length > LAYOUT_MAX_FOLDER_ITEMS)
          return `${where} folder holds at most ${LAYOUT_MAX_FOLDER_ITEMS} items`
        for (const [folderIndex, entry] of items.entries()) {
          total += 1
          if (total > LAYOUT_MAX_ITEMS)
            return `layout must hold at most ${LAYOUT_MAX_ITEMS} items`
          const key = (entry as { key?: unknown } | null)?.key
          if (typeof key !== "string" || !LAYOUT_TAB_KEY_RE.test(key))
            return `${where} folder item ${folderIndex} has an invalid tab key`
          if (seen.has(key)) return `${where} duplicates tab ${key}`
          seen.add(key)
        }
      } else {
        return `${where} must be an app or a folder`
      }
    }
  }
  return null
}

const updateChecksInFlight = new Set<string>()

// Fire-and-forget: refresh each installed marketplace plugin's "latest"
// version from the marketplace (throttled per row) and auto-update stable
// versions when the instance policy allows it. Never blocks the response.
async function refreshPluginUpdates(
  db: Db,
  user: User,
  hub: {
    emit: (
      userId: string,
      event: { type: string; properties?: unknown },
    ) => void
  },
) {
  if (!marketplaceConfigured(db)) return
  for (const row of db.installedPlugins(user.id)) {
    if (row.source === "local" || managedPlugin(db, user.id, row.pluginId)) continue
    if ((row.latestCheckedAt ?? 0) > Date.now() - UPDATE_CHECK_INTERVAL_MS)
      continue
    if (updateChecksInFlight.has(row.pluginId)) continue
    updateChecksInFlight.add(row.pluginId)
    void (async () => {
      try {
        const detail = await fetchDetail(db, row.pluginId)
        db.setInstalledPluginLatest(
          user.id,
          row.pluginId,
          detail.plugin.version,
        )
        const latestSecurity =
          detail.security?.status ??
          detail.versions?.find((item) => item.version === detail.plugin.version)
            ?.securityStatus ??
          null
        if (
          autoUpdate(db) === "stable" &&
          automaticUpdateAllowed(db, user.id, row.pluginId) &&
          !detail.manifest.dependencies &&
          !detail.manifest.services &&
          detail.plugin.status === "approved" &&
          latestSecurity === "pass" &&
          STABLE_VERSION_RE.test(detail.plugin.version) &&
          detail.plugin.version !== row.version &&
          !needsMessageConsent(db.installedPlugin(user.id, row.pluginId)?.manifest as PluginManifest | undefined, detail.manifest)
        ) {
          await applyPluginInstall(
            db,
            user,
            {
              id: detail.plugin.id,
              version: detail.plugin.version,
              status: detail.plugin.status,
              manifest: detail.manifest,
              readme: detail.readme,
              downloads: detail.plugin.downloads,
            },
            {
              automaticFrom: row.version,
              ...(detail.manifest.configuration
                ? await prepareMarketplace(db, user, detail, true)
                : {}),
            },
          )
          hub.emit(user.id, { type: "plugins.changed" })
        }
      } catch {
        // Marketplace unreachable or plugin gone — mark checked so the next
        // attempt waits a full interval instead of hammering every request.
        try {
          db.setInstalledPluginLatest(user.id, row.pluginId, null)
        } catch {}
      } finally {
        updateChecksInFlight.delete(row.pluginId)
      }
    })()
  }
}

export function marketSearchParams(url: URL): URLSearchParams {
  const query = new URLSearchParams()
  const q = url.searchParams.get("q")?.trim()
  const category = url.searchParams.get("category")?.trim()
  const price = url.searchParams.get("price")?.trim().toLowerCase()
  const sort = url.searchParams.get("sort")?.trim().toLowerCase()
  const limitRaw = url.searchParams.get("limit")
  const offsetRaw = url.searchParams.get("offset")
  if (q) query.set("q", q)
  if (category) query.set("category", category)
  if (price === "free" || price === "paid") query.set("price", price)
  if (
    sort === "popular" ||
    sort === "name" ||
    sort === "price" ||
    sort === "new"
  )
    query.set("sort", sort)
  if (limitRaw !== null && limitRaw !== "") {
    const limit = Number.parseInt(limitRaw, 10)
    if (Number.isFinite(limit))
      query.set("limit", String(Math.min(100, Math.max(1, limit))))
  }
  if (offsetRaw !== null && offsetRaw !== "") {
    const offset = Number.parseInt(offsetRaw, 10)
    if (Number.isFinite(offset) && offset >= 0)
      query.set("offset", String(offset))
  }
  return query
}

function marketToken(db: Db): string {
  return db.getSetting(MARKET_KEY_SETTING) || marketplaceToken
}

// The installing user's own marketplace API key (paid-plugin licenses and
// publish identity live on their marketplace account), or null.
export function userMarketKey(db: Db, userId: string): string | null {
  return db.userById(userId)?.marketplaceApiKey ?? null
}

export function marketplaceConfigured(db: Db) {
  return marketplaceUrl !== "" && marketToken(db) !== ""
}

export async function marketplace(
  db: Db,
  path: string,
  init: RequestInit & { json?: unknown } = {},
  // Ride the given user's key instead of the instance token (license checks
  // and paid artifact fetches).
  keyOverride?: string | null,
): Promise<Response> {
  const token = keyOverride || marketToken(db)
  if (marketplaceUrl === "" || token === "") {
    throw new HttpError(
      503,
      "the plugin marketplace is not configured on this instance",
      "marketplace_unconfigured",
    )
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  }
  let body: string | undefined
  if (init.json !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(init.json)
  }
  let response: Response
  try {
    response = await fetch(`${marketplaceUrl}${path}`, {
      method: init.method ?? (body ? "POST" : "GET"),
      headers,
      body,
      signal: init.signal ?? AbortSignal.timeout(20_000),
    })
  } catch (error) {
    throw new HttpError(
      502,
      `marketplace unreachable: ${error instanceof Error ? error.message : "request failed"}`,
      "marketplace_unreachable",
    )
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    let message = text.slice(0, 300)
    let upstreamCode: string | null = null
    try {
      const parsed = JSON.parse(text) as {
        error?: string
        code?: string
        issues?: unknown
      }
      if (parsed.error) message = parsed.error
      if (typeof parsed.code === "string" && parsed.code.trim()) {
        upstreamCode = parsed.code.trim()
      }
      // A refused publish carries the manifest issues beside the one-line
      // error ("invalid manifest" alone names nothing the author can fix).
      if (Array.isArray(parsed.issues) && parsed.issues.length > 0) {
        const issues = manifestIssuesText(
          parsed.issues
            .flatMap((issue) => {
              const { path, message } = (issue ?? {}) as {
                path?: unknown
                message?: unknown
              }
              return typeof message === "string"
                ? [{ path: typeof path === "string" ? path : "", message }]
                : []
            })
            .slice(0, 30),
        ).slice(0, 4000)
        if (issues) message = `${message}:\n${issues}`
      }
    } catch {
      // keep raw text
    }
    if (
      (response.headers.get("content-type") ?? "").includes("text/html") ||
      /^\s*<(?:!doctype|html)/i.test(text)
    ) {
      // An edge/CDN error page (Cloudflare 52x, worker exception) is not an
      // actionable API answer — collapse the markup to a one-line diagnosis.
      message = `marketplace returned an HTML error page (HTTP ${response.status})`
    }
    // Marketplace 4xx answers (and structured 503 migration_missing) are real
    // answers — surface them verbatim; only upstream/network trouble is
    // rewritten to 502.
    const status =
      (response.status >= 400 && response.status < 500) ||
      (response.status === 503 && upstreamCode === "migration_missing")
        ? response.status
        : 502
    throw new HttpError(
      status,
      message || `marketplace request failed (${response.status})`,
      upstreamCode ?? "marketplace_error",
    )
  }
  return response
}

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
  // Listing price (USD cents) when the plugin is a paid premium listing.
  priceCents?: number | null
  trust?: { trustworthy: number; untrustworthy: number }
  createdAt: number
  updatedAt: number
}

type MarketTrustSummary = {
  version: string
  trustworthy: number
  untrustworthy: number
  totalTrustworthy: number
  totalUntrustworthy: number
  viewerVerdict?: "trustworthy" | "untrustworthy" | null
  viewerReason?: string | null
  recentReports?: {
    verdict: "untrustworthy"
    reason: string
    author: string
    version: string
    updatedAt: number
  }[]
}

export type MarketDetail = {
  plugin: MarketPlugin
  manifest: PluginManifest
  readme: string | null
  // Review verdict for the chosen version row (the manifest actually served).
  security?: {
    status: string | null
    analyzedAt?: number | null
    notes?: { title: string; detail: string; path: string | null }[]
  }
  trust?: MarketTrustSummary
  versions: {
    version: string
    createdAt: number
    notes: string | null
    securityStatus?: string | null
    artifactSha256?: string | null
  }[]
}

export function marketReview(detail: MarketDetail) {
  const release = detail.versions.find(
    (row) => row.version === detail.manifest.version,
  )
  const chosenSecurity =
    detail.security?.status ?? release?.securityStatus ?? null
  return {
    reviewDigest: sha256(
      JSON.stringify([
        "marketplace",
        detail.manifest,
        release?.createdAt,
        release?.artifactSha256,
        detail.security?.analyzedAt,
        chosenSecurity,
      ]),
    ),
    artifact: release?.artifactSha256,
    securityStatus: chosenSecurity,
  }
}

function localDigest(source: {
  path: string
  manifest: PluginManifest
  revision: string
}) {
  return sha256(
    JSON.stringify(["local", source.path, source.manifest, source.revision]),
  )
}

export async function prepareMarketplace(
  db: Db,
  user: User,
  detail: MarketDetail,
  pinned: boolean,
  progress?: InstallProgress,
  restartDownload = false,
) {
  const { id: pluginId, version } = detail.manifest
  const review = pinned ? marketReview(detail) : null
  let archive: string | null | undefined
  let requireManifestMatch = false
  let configGuideSha256: string | null | undefined
  let artifactMeta:
    | {
        sha256: string
        source: "github_release" | "marketplace_r2"
        configGuideSha256?: string | null
      }
    | undefined
  if (review) {
    archive = null
    if (review.artifact) {
      progress?.("downloading_artifact")
      const artifact = await fetchPluginArtifact(
        db,
        pluginId,
        version,
        user.id,
        review.artifact,
        undefined,
        {
          expectedRepo: detail.plugin.repo,
          restartDownload,
          onProgress: (transfer) => {
            const step =
              transfer.phase === "verifying_integrity"
                ? "verifying_integrity"
                : transfer.phase === "verified"
                  ? "integrity_verified"
                  : transfer.phase === "integrity_failed"
                    ? "integrity_failed"
                    : transfer.phase === "interrupted"
                      ? "download_interrupted"
                      : "downloading_artifact"
            progress?.(step, transfer)
          },
        },
      )
      if (artifact.sha256 !== review.artifact)
        throw new HttpError(
          409,
          "Plugin artifact changed. Review again.",
          "plugin_review_changed",
        )
      archive = artifact.tarballPath
      requireManifestMatch = artifact.source === "github_release"
      configGuideSha256 = artifact.configGuideSha256
      artifactMeta = {
        sha256: artifact.sha256,
        source: artifact.source ?? "marketplace_r2",
        ...(artifact.configGuideSha256 !== undefined
          ? { configGuideSha256: artifact.configGuideSha256 }
          : {}),
      }
    } else if (
      detail.manifest.files?.length ||
      detail.manifest.dashboard?.pages?.ui
    )
      throw new HttpError(
        409,
        "Plugin artifact changed. Review again.",
        "plugin_review_changed",
      )
  }
  return {
    ...(review && {
      configurationReviewed:
        detail.plugin.status === "approved" && review.securityStatus === "pass",
    }),
    progress,
    archive,
    requireManifestMatch,
    configGuideSha256,
    artifactMeta,
  }
}

function changedReview() {
  return json(
    {
      error:
        "Plugin changed. Review permissions and setup again before installing.",
      code: "plugin_review_changed",
    },
    409,
  )
}

function publicPluginSettings(
  manifest: PluginManifest,
  rows: { key: string; value: string }[],
  savedSecretKeys?: string[],
  managed?: ReturnType<typeof managedPlugin>,
) {
  if (manifest.configuration) {
    const values = Object.fromEntries(rows.map(({ key, value }) => [key, value]))
    const effective = effectivePluginSettings(
      pluginSettingsFor(manifest, values),
      new Set(Object.keys(values)),
      managed,
    )
    rows = (manifest.configs ?? []).map(({ key }) => ({ key, value: effective[key]! }))
  }
  const secret = new Set(
    (manifest.configs ?? []).filter(configIsSecret).map((config) => config.key),
  )
  const settings: Record<string, string> = {}
  for (const setting of rows) {
    if (secret.has(setting.key)) {
      if (setting.value) savedSecretKeys?.push(setting.key)
      continue
    }
    settings[setting.key] = setting.value
  }
  return settings
}

function publicInstalled(
  db: Db,
  row: {
    id: string
    frameRevision?: string
    userId: string
    pluginId: string
    version: string
    manifest: Record<string, unknown>
    readme: string | null
    enabled: boolean
    source?: "marketplace" | "local"
    localPath?: string | null
    applied?: PluginAppliedLog
    latestVersion?: string | null
    latestCheckedAt?: number | null
    createdAt: number
    updatedAt: number
    page?: PluginPageStartStatus
  },
  names = composerNames(db, row.userId),
  agent = false,
) {
  const shortcuts = names.filter((item) => item.pluginId === row.pluginId)
  // The desktop CLI can diagnose a missing grant without owner access.
  // Never include the deployment, grant identity or credential digest here.
  const trigger = row.applied?.worker?.trigger
  const workerStatus = trigger && {
    route: `POST ${trigger.path}`,
    permission: `${trigger.binding}.${trigger.operation}`,
    granted: !!db.workers.grant(row.userId, row.id, trigger.binding, trigger.operation),
  }
  const manifest = row.manifest as PluginManifest
  const hold = packHold(db, row.userId, row.pluginId)
  const setupCommands = Array.isArray(manifest.setup?.commands)
    ? manifest.setup.commands
    : []
  // Only the agent listing needs presence to avoid requesting a saved secret again.
  const savedSecretKeys: string[] | undefined = agent && row.enabled ? [] : undefined
  const managed = manifest.configuration ? managedPlugin(db, row.userId, row.pluginId) : null
  const settings = publicPluginSettings(
    manifest,
    db.pluginSettings(row.userId, row.pluginId),
    savedSecretKeys,
    managed,
  )
  return {
    id: row.id,
    frameRevision: row.frameRevision,
    pluginId: row.pluginId,
    version: row.version,
    name: typeof manifest.name === "string" ? manifest.name : row.pluginId,
    description:
      typeof manifest.description === "string" ? manifest.description : "",
    author: typeof manifest.author === "string" ? manifest.author : "",
    repo: typeof manifest.repo === "string" ? manifest.repo : "",
    enabled: row.enabled,
    serviceConsumer: Boolean(manifest.services?.imports?.length),
    serviceInterfaces: manifest.services?.exports?.map((service) => service.interface),
    // A pack provides this install now, or a removed pack left it here.
    managed: hold === "held",
    packReleased: hold === "released",
    ...(workerStatus ? { workerStatus } : {}),
    permissions: row.applied?.worker
      ? ["Worker · owner-managed access"]
      : pluginPermissionSummary(manifest),
    setupCommands,
    init: row.applied?.init ?? null,
    usesPluginServer: pluginUsesServerFramework(row),
    compatTest: row.applied?.compatTest ?? null,
    shortcuts,
    mentionClashes: shortcuts.flatMap((item) =>
      item.kind === "mention" && item.owner
        ? [{ section: item.declared, owner: item.owner }]
        : [],
    ),
    warnings: row.applied?.warnings ?? [],
    mcp: row.applied?.mcp ?? null,
    settings,
    ...(manifest.configuration && {
      settingsVersion: writerVersion(db, row.userId, row.pluginId),
      lockedSettings: hold === "held"
        ? (manifest.configs ?? []).filter((c) => managed?.settings?.[c.key]?.mode === "enforced").map((c) => c.key)
        : [],
    }),
    savedSecretKeys,
    updateAvailable:
      row.source !== "local" &&
      row.latestVersion &&
      row.latestVersion !== row.version
        ? row.latestVersion
        : null,
    source: row.source === "local" ? "local" : "marketplace",
    localPath: row.source === "local" ? (row.localPath ?? null) : null,
    reviewSnapshot:
      row.source === "local" ? (row.applied?.review?.snapshot ?? null) : null,
    manifest,
    readme: row.readme,
    ...(row.page ? { page: row.page } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

// The install refusal for a version whose marketplace security review has
// not passed (#314): the status, and what to do about it. A review that
// errored after its retries is run again by a republish, a rejected version
// needs a new one, and an in-flight one only needs time. The last step is
// always the command that shows the status and the findings.
export function reviewNotPassedAnswer(
  pluginId: string,
  version: string,
  status: string | null,
) {
  const next: string[] = []
  if (status === "error")
    next.push(
      "ob-plugin publish <dir>: a publish is what runs the review again — fix what the review reported first",
    )
  else if (status === "concern")
    next.push(
      "the review rejected this version: fix its findings, then publish a new version",
    )
  else if (status === "queued" || status === "running")
    next.push("the review is still running: install again once it passes")
  next.push(
    `ob-plugin review ${pluginId} --version ${version} — the review's status and findings`,
  )
  return {
    error: `version ${version} has not passed the marketplace security review (status: ${status ?? "none"})`,
    code: "security_review_not_passed",
    reviewStatus: status,
    next,
  }
}

// `ob-plugin validate` sends one digest per files[] entry that declares
// `vendored`, and the validate route asks the registry whether each is the
// published file's (#292). The route proves only what the manifest it is
// validating already declares — an entry that is not one of its declarations
// is refused — so no caller has arbitrary packages looked up through it.
const VENDORED_REQUEST_MAX_ENTRIES = 64
// One package version waits at most this long for the registry.
const VENDORED_DECLARATION_TIMEOUT_MS = 20_000
// The whole request at most this long: what has not answered when it runs
// out is `unavailable` saying so, and the CLI counts that file like any
// other payload. The same budget, overridable for a test or a diagnosis and
// clamped to what the CLI's own request waits.
const VENDORED_REQUEST_TIMEOUT_MS = 30_000
const VENDORED_REQUEST_TIMEOUT_MAX_MS = 40_000
export function vendoredRequestTimeoutMs(): number {
  const raw = Number(process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 1
    ? Math.min(Math.floor(raw), VENDORED_REQUEST_TIMEOUT_MAX_MS)
    : VENDORED_REQUEST_TIMEOUT_MS
}
// Package versions are proved a few at a time: each streams a tarball while
// it runs, and this is the most the request keeps in flight at once.
const VENDORED_REQUEST_CONCURRENCY = 2
// A vendored check streams registry tarballs for as long as it runs, and
// each account may hold at most this many of them at once: a further one is
// refused with a time to wait, instead of streaming a third tarball for one
// caller while everyone else's check waits on the registry. The places are
// kept per account, in memory: a control-plane restart empties them.
const VENDORED_REQUESTS_PER_USER = 2
const VENDORED_REQUEST_RETRY_AFTER_S = 5
const vendoredInFlight = new Map<string, number>()

function refuseBusyVendoredRequest(userId: string): RetryableError | null {
  const running = vendoredInFlight.get(userId) ?? 0
  if (running < VENDORED_REQUESTS_PER_USER) {
    vendoredInFlight.set(userId, running + 1)
    return null
  }
  return new RetryableError(
    429,
    `${running} vendored checks are already running for this account; at most ${VENDORED_REQUESTS_PER_USER} run at once`,
    "vendored_requests_busy",
    VENDORED_REQUEST_RETRY_AFTER_S,
  )
}

function releaseVendoredRequest(userId: string): void {
  const running = (vendoredInFlight.get(userId) ?? 1) - 1
  if (running > 0) vendoredInFlight.set(userId, running)
  else vendoredInFlight.delete(userId)
}

// An entry of the request: its position, and the digest of the file the
// CLI measured.
type VendoredRequest = VendoredNpmFile & { index: number; sha256: string }
// One row per request, in the request's order, each carrying the index it
// was sent at. `sha256` is the published file's digest whenever the registry
// yielded one: the entry's own when it verified, the one it should have been
// on a mismatch.
type VendoredAnswer = VendoredNpmFile & { index: number } & (
    | {
        state: "verified" | "mismatch"
        sha256: string
        publishedAt: string
        detail?: string
      }
    | {
        state: "unavailable"
        permanent?: boolean
        sha256?: never
        publishedAt?: never
        detail: string
      }
  )

function vendoredKey(declaration: VendoredNpmFile): string {
  return JSON.stringify([
    declaration.name,
    declaration.version,
    declaration.path,
  ])
}

// The list the route may act on, or the refusal naming the entry.
function parseVendoredRequests(
  value: unknown,
  manifest: PluginManifest,
): VendoredRequest[] | string {
  if (value === undefined) return []
  if (!Array.isArray(value))
    return "vendored must be an array of {index, name, version, path, sha256}"
  if (value.length > VENDORED_REQUEST_MAX_ENTRIES)
    return `vendored lists ${value.length} entries; at most ${VENDORED_REQUEST_MAX_ENTRIES} are verified in one request`
  const declared = new Set(
    (manifest.files ?? []).flatMap((file) =>
      file.vendored ? [vendoredKey(file.vendored)] : [],
    ),
  )
  const requests: VendoredRequest[] = []
  for (const [index, entry] of value.entries()) {
    const label = `vendored[${index}]`
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return `${label} must be an object {index, name, version, path, sha256}`
    const { name, version, path, sha256 } = entry as Record<string, unknown>
    // An entry is read back by its position: an index that says otherwise
    // would hand its verdict to another file.
    if ("index" in entry && entry.index !== index)
      return `${label} says it is entry ${String(entry.index)}; entries are answered by their position`
    if (
      typeof name !== "string" ||
      typeof version !== "string" ||
      typeof path !== "string"
    )
      return `${label} must name a package, one version and a path`
    const named = `${label} (${name}@${version} ${path})`
    if (!declared.has(vendoredKey({ name, version, path })))
      return `${named} is not a files[] entry's own vendored declaration in this manifest`
    if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256))
      return `${named} carries no sha256 digest (64 hex characters)`
    requests.push({
      index,
      name,
      version,
      path,
      sha256: sha256.toLowerCase(),
    })
  }
  return requests
}

function vendoredAnswer(
  request: VendoredRequest,
  verdict: VendoredVerdict,
): VendoredAnswer {
  const { index, name, version, path } = request
  if (verdict.state === "verified")
    return {
      index,
      name,
      version,
      path,
      state: "verified",
      sha256: verdict.sha256,
      publishedAt: verdict.publishedAt,
    }
  if (verdict.state === "mismatch")
    return {
      index,
      name,
      version,
      path,
      state: "mismatch",
      sha256: verdict.expectedSha256,
      publishedAt: verdict.publishedAt,
      detail: `the file's sha256 is ${verdict.actualSha256}; the published file's is ${verdict.expectedSha256}`,
    }
  return {
    index,
    name,
    version,
    path,
    state: "unavailable",
    permanent: !verdict.transient,
    detail: verdict.detail,
  }
}

// Every declaration of the request, proved. The entries of one package
// version are proved together, from one tarball, and the versions follow one
// another — a few at a time — so the request never holds more than a
// couple of tarballs' worth of streaming state. Each version waits at most
// its own timeout, and the whole request one budget: what has not answered
// when it runs out is `unavailable` saying so, and a version that cannot
// finish is not begun. A `signal` is the caller's own: when it is ended the
// check stops the same way — nothing is streamed on for a caller that went
// away — and says that instead. Never throws: anything it cannot answer is
// `unavailable`.
export async function verifyVendoredRequests(
  requests: VendoredRequest[],
  fetchImpl: FetchLike = globalThis.fetch,
  signal?: AbortSignal,
): Promise<VendoredAnswer[]> {
  const unanswerable = (detail: string): VendoredAnswer[] =>
    requests.map(({ index, name, version, path }) => ({
      index,
      name,
      version,
      path,
      state: "unavailable",
      detail,
    }))
  try {
    const answers = new Map<number, VendoredAnswer>()
    const budgetMs = vendoredRequestTimeoutMs()
    const request = new AbortController()
    // How the request ended before every version answered: its budget ran
    // out, or its caller went away.
    let ended: "budget" | "caller" | null = null
    const versions = new Map<
      string,
      { source: { name: string; version: string }; entries: VendoredRequest[] }
    >()
    for (const entry of requests) {
      const key = `${entry.name}@${entry.version}`
      const group = versions.get(key) ?? {
        source: { name: entry.name, version: entry.version },
        entries: [],
      }
      versions.set(key, {
        source: group.source,
        entries: [...group.entries, entry],
      })
    }
    const waiting = [...versions.values()]
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<"ended">((resolve) => {
      timer = setTimeout(() => {
        ended = "budget"
        request.abort()
        resolve("ended")
      }, budgetMs)
    })
    let leave: (() => void) | undefined
    const gone = new Promise<"ended">((resolve) => {
      leave = () => {
        ended = "caller"
        request.abort()
        resolve("ended")
      }
      if (signal?.aborted) leave()
      else signal?.addEventListener("abort", leave, { once: true })
    })
    const prove = async ({
      source,
      entries,
    }: {
      source: { name: string; version: string }
      entries: VendoredRequest[]
    }): Promise<void> => {
      const proof = await verifyVendoredPackage(
        source,
        entries.map((entry) => ({ path: entry.path, sha256: entry.sha256 })),
        {
          fetch: fetchImpl,
          timeoutMs: VENDORED_DECLARATION_TIMEOUT_MS,
          signal: request.signal,
        },
      )
      // A verdict that lands after the request was ended came of one nobody
      // waits for: it is not what the request waited for.
      if (ended) return
      for (const [position, verdict] of proof.files.entries()) {
        const entry = entries[position]
        if (entry) answers.set(entry.index, vendoredAnswer(entry, verdict))
      }
    }
    const lane = async (): Promise<void> => {
      for (;;) {
        // Checked before a version is started: past the budget, or once the
        // caller is gone, one that cannot finish is not begun.
        if (ended) return
        const next = waiting.shift()
        if (!next) return
        await prove(next)
      }
    }
    try {
      await Promise.race([
        Promise.all(
          Array.from({ length: VENDORED_REQUEST_CONCURRENCY }, () => lane()),
        ),
        deadline,
        gone,
      ])
    } finally {
      clearTimeout(timer)
      if (leave) signal?.removeEventListener("abort", leave)
    }
    if (ended)
      for (const { index, name, version, path } of requests)
        if (!answers.has(index))
          answers.set(index, {
            index,
            name,
            version,
            path,
            state: "unavailable",
            detail:
              ended === "budget"
                ? `the request's ${budgetMs} ms budget ran out before this declaration was verified`
                : "the request was ended by its caller before this declaration was verified",
          })
    return requests.map(
      ({ index, name, version, path }) =>
        answers.get(index) ?? {
          index,
          name,
          version,
          path,
          state: "unavailable",
          detail: "the registry check did not answer",
        },
    )
  } catch (error) {
    return unanswerable(
      `the registry check failed (${error instanceof Error ? error.message : String(error)})`,
    )
  }
}

export async function fetchDetail(
  db: Db,
  pluginId: string,
  version?: string,
  tokenOverride?: string,
): Promise<MarketDetail> {
  const suffix = version ? `?version=${encodeURIComponent(version)}` : ""
  const response = await marketplace(
    db,
    `/api/plugins/${encodeURIComponent(pluginId)}${suffix}`,
    {},
    tokenOverride,
  )
  const body = (await response.json()) as MarketDetail
  // Older marketplaces can still return a Worker with a passing verdict.
  // Stop before preparing consent, fetching an artifact or waking a desktop.
  if (
    body &&
    (declaresWorker(body.manifest) || Object.hasOwn(body, "workerReview"))
  )
    throw new HttpError(
      403,
      "Marketplace Worker distribution is disabled",
      "worker_distribution_disabled",
    )
  if (!response.ok || !body?.plugin || !body.manifest) {
    throw new HttpError(404, "plugin not found", "plugin_not_found")
  }
  if (version && !body.versions?.some((item) => item.version === version))
    throw new HttpError(
      404,
      `version ${version} does not exist`,
      "plugin_version_missing",
    )
  // The listing's latest version is not necessarily the selected release.
  // A marketplace ignoring ?version must never supply consent for another row.
  if (
    version &&
    (body.plugin.id !== pluginId ||
      body.manifest.id !== pluginId ||
      body.manifest.version !== version)
  ) {
    throw new HttpError(
      404,
      `version ${version} does not exist or does not match the returned manifest`,
      "plugin_version_mismatch",
    )
  }
  return body
}

// Paid-plugin entitlement: asks the marketplace whether the requesting user
// (via their own marketplace key) holds an active purchase. The instance
// token alone never licenses anything.
export async function licenseFor(
  db: Db,
  pluginId: string,
  userId: string,
): Promise<{ paid: boolean; licensed: boolean; priceCents: number | null }> {
  const response = await marketplace(
    db,
    `/api/plugins/${encodeURIComponent(pluginId)}/license`,
    {},
    userMarketKey(db, userId) ?? undefined,
  )
  if (!response.ok) {
    throw new HttpError(
      502,
      "marketplace license check failed",
      "marketplace_error",
    )
  }
  return (await response.json()) as {
    paid: boolean
    licensed: boolean
    priceCents: number | null
  }
}

// Proves a marketplace key is live before storing it: the marketplace's
// license endpoint answers any listed plugin with 200 for a valid key and
// 401/403 for an unknown or revoked one. A key the marketplace cannot vouch
// for never licenses a paid install, so a silent save would only move the
// failure downstream ("entered a key, still cannot download"). Unverified
// when the marketplace itself cannot answer — that saves with a warning
// instead of blocking on an outage.
async function verifyMarketKey(
  db: Db,
  key: string,
): Promise<{ state: "verified" | "rejected" | "unverified"; detail?: string }> {
  // The key itself is the credential here: the marketplace's license
  // endpoint authenticates a user key alone, so an instance without its own
  // token can still verify personal keys.
  if (marketplaceUrl === "") return { state: "unverified" }
  let probe: Response
  try {
    const list = await marketplace(db, "/api/plugins?limit=1")
    const body = (await list.json().catch(() => null)) as {
      plugins?: { id?: string }[]
    } | null
    const id = body?.plugins?.[0]?.id
    if (!id) return { state: "unverified" }
    probe = await marketplace(
      db,
      `/api/plugins/${encodeURIComponent(id)}/license`,
      {},
      key,
    )
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 401 || error.status === 403)
    )
      return {
        state: "rejected",
        detail: `the marketplace rejected this key (${error.status})`,
      }
    return { state: "unverified" }
  }
  return probe.ok
    ? { state: "verified" }
    : {
        state: "rejected",
        detail: `the marketplace rejected this key (HTTP ${probe.status})`,
      }
}

function marketKeyVerifyAnswer(
  verify: Awaited<ReturnType<typeof verifyMarketKey>>,
  hint: string,
): { ok: true; hint: string; verified: boolean; warning?: string } {
  if (verify.state === "verified") return { ok: true, hint, verified: true }
  return {
    ok: true,
    hint,
    verified: false,
    warning:
      verify.state === "rejected"
        ? `${verify.detail ?? "the marketplace rejected this key"} — copy the whole obm_ string from market.open-bot.app/account and paste it again; this saved key will not license paid installs`
        : "the marketplace could not be reached to verify this key — it was saved unverified and may not license paid installs",
  }
}

export function guardMessage(manifest: Pick<PluginManifest, "id">): string {
  return `Check open marketplace reports for ${manifest.id}. Propose a minimal solution via read-only review and ask the creator to Accept (interactive Plugin Creator fix), Review the plan, or mark Won't fix.`
}

// Display only. The scheduler dispatches this built-in by reserved job name.
export function guardScript(manifest: Pick<PluginManifest, "id">): string {
  return `# Built-in: marketplace issue triage for ${manifest.id}`
}

export function ensureGuardCron(db: Db, user: User, manifest: PluginManifest) {
  const name = GUARD_CRON_NAME(manifest.id)
  const existing = db.cronJobs(user.id).find((job) => job.name === name)
  const message = guardMessage(manifest)
  const script = guardScript(manifest)
  // A new install on a desktop that already guards other plugins delivers
  // through the same shared thread on its first fire instead of spawning
  // another one.
  const siblingSession =
    existing?.sessionId ??
    db
      .cronJobs(user.id)
      .find((job) => job.id !== existing?.id && GUARD_JOB_RE.test(job.name))
      ?.sessionId ??
    null
  const row: CronJob = {
    id: existing?.id ?? crypto.randomUUID(),
    userId: user.id,
    name,
    message,
    kind: "every" as const,
    cronExpr: null,
    everySeconds: GUARD_EVERY_SECONDS,
    atMs: null,
    enabled: true,
    deleteAfterRun: false,
    sessionId: siblingSession,
    createdAt: existing?.createdAt ?? Date.now(),
    lastRunAt: existing?.lastRunAt ?? null,
    nextRunAt: null,
    runCount: existing?.runCount ?? 0,
    lastError: existing?.lastError ?? null,
    providerId: null,
    modelId: null,
    personaId: null,
    runKind: "auto" as const,
    script,
  }
  row.nextRunAt = existing
    ? (existing.nextRunAt ?? nextRunMs(row))
    : nextRunMs(row)
  if (existing) {
    db.updateCronJob(existing.id, user.id, {
      message,
      script,
      runKind: "auto",
      enabled: true,
      nextRunAt: row.nextRunAt,
    })
    return existing.id
  }
  db.createCronJob(row)
  return row.id
}

/** One-time sweep: rewrite legacy prompt guard jobs to script+auto. */
export function convertGuardCrons(
  db: Db,
  hub?: {
    emit: (
      userId: string,
      event: { type: string; properties?: unknown },
    ) => void
  },
) {
  for (const user of db.listUsers()) {
    let changed = false
    for (const job of db.cronJobs(user.id)) {
      if (!job.name.startsWith("plugin:") || !job.name.endsWith(":guard"))
        continue
      const pluginId = job.name.slice("plugin:".length, -":guard".length)
      if (!pluginId) continue
      const manifest = { id: pluginId }
      const script = guardScript(manifest)
      if (
        job.runKind === "auto" &&
        job.script === script &&
        job.message === guardMessage(manifest)
      )
        continue
      db.updateCronJob(job.id, user.id, {
        message: guardMessage(manifest),
        script,
        runKind: "auto",
      })
      changed = true
    }
    if (changed) hub?.emit(user.id, { type: "cron.changed" })
  }
}

const issueLog = new Map<string, number[]>()
const noticeLog = new Map<string, number[]>()

function recentLimiter(
  log: Map<string, number[]>,
  key: string,
  max: number,
): boolean {
  const now = Date.now()
  const recent = (log.get(key) ?? []).filter(
    (time) => now - time < 60 * 60 * 1000,
  )
  log.set(key, recent)
  if (recent.length >= max) return false
  recent.push(now)
  return true
}

function issueAllowed(userId: string) {
  return recentLimiter(issueLog, userId, 10)
}

export async function createIssue(
  repo: string,
  title: string,
  body: string,
): Promise<{ url: string; number: number }> {
  if (!githubToken) {
    throw new HttpError(
      503,
      "GitHub publishing is not configured on this instance",
      "github_unconfigured",
    )
  }
  const response = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${githubToken}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "open-bot",
    },
    body: JSON.stringify({
      title,
      body: `${body}\n\n_Filed by an open-bot agent._`,
    }),
    signal: AbortSignal.timeout(20_000),
  })
  const parsed = (await response.json().catch(() => ({}))) as {
    html_url?: string
    number?: number
    message?: string
  }
  if (!response.ok || !parsed.html_url) {
    throw new HttpError(
      502,
      parsed.message || `GitHub issue failed (${response.status})`,
      "github_issue",
    )
  }
  return { url: parsed.html_url, number: parsed.number ?? 0 }
}

// The GitHub repo a plugin's issues belong on: the installed manifest's repo
// first, then the marketplace listing's. "" when neither names one; the
// marketplace lookup throws when the marketplace is unreachable/unconfigured.
export async function resolvePluginRepo(
  db: Db,
  userId: string,
  pluginId: string,
): Promise<string> {
  const installed = db.installedPlugin(userId, pluginId)
  if (installed) {
    const manifest = installed.manifest as PluginManifest
    if (typeof manifest.repo === "string" && manifest.repo) return manifest.repo
  }
  const detail = await fetchDetail(db, pluginId)
  return detail.plugin.repo ?? ""
}

// Relay a product report to the marketplace issue endpoint: the
// marketplace dedupes it across instances and pushes it to the relevant
// GitHub repo with its own token. Throws like `marketplace` does (including
// marketplace_unconfigured and a 404 for an unlisted plugin).
export async function postMarketplaceIssue(
  db: Db,
  payload: {
    pluginId: string | null
    kind: string
    surface: string | null
    title: string
    detail: string
    fingerprint: string
    reportId: string
  },
  reporter?: string,
): Promise<{
  id: string
  repo: string
  githubUrl: string | null
  githubNumber: number | null
  url: string
  duplicate: boolean
}> {
  const response = await marketplace(db, "/api/issues", {
    method: "POST",
    json: { ...payload, authorKind: "agent", author: "open-bot agent" },
  }, reporter ? userMarketKey(db, reporter) : null)
  const parsed = (await response.json().catch(() => ({}))) as {
    issue?: {
      id?: string
      repo?: string
      githubUrl?: string | null
      githubNumber?: number | null
    }
    duplicate?: boolean
  }
  const issue = parsed.issue
  if (!issue?.id) {
    throw new HttpError(
      502,
      "marketplace issue response is missing the issue",
      "marketplace_error",
    )
  }
  return {
    id: issue.id,
    repo: issue.repo ?? "",
    githubUrl: issue.githubUrl ?? null,
    githubNumber: issue.githubNumber ?? null,
    url: `${marketplaceUrl}/api/issues/${encodeURIComponent(issue.id)}`,
    duplicate: parsed.duplicate ?? false,
  }
}

function parsePublishBody(body: Record<string, unknown>) {
  const raw = body.manifest
  if (!raw || typeof raw !== "object") {
    throw new HttpError(400, "manifest is required", "manifest_required")
  }
  const result = parsePluginManifest(JSON.stringify(raw))
  if (!result.ok) {
    throw new HttpError(
      400,
      `invalid manifest:\n${manifestIssuesText(result.issues)}`,
      "manifest_invalid",
    )
  }
  return result.manifest
}

async function installLocalPlugin(
  db: Db,
  user: User,
  hub: {
    emit: (
      userId: string,
      event: { type: string; properties?: unknown },
    ) => void
  },
  rawPath: string,
  confirm: boolean,
  settings: Record<string, string> | undefined,
  agent: boolean,
  progress: InstallProgress | undefined,
  body: Record<string, unknown>,
  reinstall?: { id: string; digest: unknown },
) {
  using intent = trackInstall(db,user.id)
  progress?.("reading_local_manifest")
  const checked = checkLocalPluginPath(rawPath)
  if (!checked.ok) return json({ error: checked.error }, 400)
  await wakeDesktopForPage(db, user.id)
  // Finish restoring the previous revision before replacing its files.
  await pluginSetupDone(user.id)
  const loaded = await readLocalPluginManifest(user.id, checked.path)
  assertPluginCompatible(loaded.manifest)
  if(agent && loaded.manifest.configuration && settings && Object.keys(settings).length)
    return json({error:"Use ob-plugin configure after installation",code:"configuration_after_install"},400)
  const localHold = packHold(db, user.id, loaded.manifest.id)
  if (localHold) return packAnswer(loaded.manifest.id, localHold)
  if (reinstall && loaded.manifest.id !== reinstall.id) return changedReview()
  const currentPolicy = policy(db)
  const previous = db.installedPlugin(user.id, loaded.manifest.id)
  if (
    body.preview !== true &&
    !confirm &&
    (currentPolicy === "manual" ||
      needsMessageConsent(
        previous?.manifest as PluginManifest | undefined,
        loaded.manifest,
      ))
  ) {
    return json(
      {
        needsConfirm: true,
        policy: currentPolicy,
        local: true,
        path: loaded.path,
        permissions: pluginPermissionSummary(loaded.manifest),
        setupCommands: loaded.manifest.setup?.commands ?? [],
        name: loaded.manifest.name,
        version: loaded.manifest.version,
      },
      409,
    )
  }
  progress?.("reading_local_files")
  const reviewed =
    agent ||
    loaded.manifest.dashboard?.pages?.uiRuntime === "react-v1" ||
    (previous?.applied.review && !previous.applied.review.ownerSelected)
      ? await approvedSource(db, user.id, loaded.path, true)
      : null
  const source =
    reviewed ??
    (reinstall?.digest !== undefined ||
    loaded.manifest.services?.imports ||
    loaded.manifest.dependencies ||
    body.preview ||
    body.dependencyDigest
      ? await checkoutRevision(user.id, loaded, true)
      : null)
  const snapshot = source?.snapshot
  try {
    if (
      reinstall?.digest !== undefined &&
      (!source || !snapshot || localDigest(source) !== reinstall.digest)
    )
      return changedReview()
    if (
      reviewed &&
      (!snapshot ||
        JSON.stringify(loaded.manifest) !== JSON.stringify(reviewed.manifest))
    )
      throw new HttpError(
        409,
        "Manifest changed during install",
        "review_manifest",
      )
    const files = await readLocalPluginFiles(
      user.id,
      snapshot ?? loaded.path,
      loaded.manifest,
    )
    const row = await deployPlugin(
      db,
      user,
      body,
      {
        id: loaded.manifest.id,
        version: loaded.manifest.version,
        status: "approved",
        manifest: loaded.manifest,
        readme: loaded.readme,
        downloads: 0,
      },
      {
        settings,
        source: "local",
        localPath: loaded.path,
        localSnapshot: snapshot ?? undefined,
        review:
          reviewed && snapshot
            ? { snapshot, revision: reviewed.revision }
            : loaded.manifest.services?.imports && snapshot && source
              ? { snapshot, revision: source.revision, ownerSelected: true }
              : undefined,
        files,
        progress,
      },
      undefined,
      () => hub.emit(user.id, { type: "plugins.changed" }),
      source?.revision,
    )
    if (row instanceof Response) return row
    if (agent && reviewed?.creatorId && row.applied.configuration?.reviewed)
      openDelivery(db,row,reviewed.creatorId,progress?.operationId,undefined,intent.stopped(reviewed.creatorId))
    hub.emit(user.id, { type: "plugins.changed" })
    return json({ plugin: publicInstalled(db, row) })
  } finally {
    if (
      snapshot &&
      db.installedPlugin(user.id, loaded.manifest.id)?.applied.review
        ?.snapshot !== snapshot
    )
      await discardSnapshot(user.id, snapshot)
  }
}

// The refusal a personal change to a pack install answers: held by a pack,
// or left behind by a removed one (pack-state.ts says which, and why).
function packAnswer(id: string, hold: PackHold) {
  return httpErrorResponse(packRefusal(id, hold))
}

const vaultCommitHits = new Map<string, number[]>()

function isSameOriginDashboard(req: Request, url: URL): boolean {
  const fetchSite = req.headers.get("sec-fetch-site")
  if (fetchSite === "cross-site" || fetchSite === "same-site") return false
  const originHeader = req.headers.get("origin")
  if (!originHeader) return true
  const forwardedProto = req.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
  const forwardedHost = req.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
  const host = forwardedHost || req.headers.get("host") || url.host
  const proto = forwardedProto || url.protocol.replace(/:$/, "")
  const expected = `${proto}://${host}`
  return originHeader === expected || originHeader === url.origin
}

export function isSecureSameOriginDashboard(req: Request, url: URL): boolean {
  if (req.headers.get("sec-fetch-site") === "cross-site") return false
  const originHeader = req.headers.get("origin")
  if (!originHeader) return false
  if (
    !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$)/.test(
      originHeader,
    )
  )
    return false
  const forwardedProto = req.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
  const forwardedHost = req.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
  const host = forwardedHost || req.headers.get("host") || url.host
  const proto = forwardedProto || url.protocol.replace(/:$/, "")
  const expected = `${proto}://${host}`
  return originHeader === expected || originHeader === url.origin
}

export function expectedDashboardOrigin(
  req: Request,
  url: URL,
  db?: Db,
): string {
  const forwardedHost = trustProxy
    ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
    : undefined
  const host = forwardedHost || req.headers.get("host") || url.host
  const canonicalOrigin = db ? instancePublicOrigin(db) : publicOrigin()
  const proto = effectiveProto(
    {
      forwardedProto: req.headers.get("x-forwarded-proto"),
      host,
      protocol: url.protocol,
    },
    { canonicalOrigin, trustProxy },
  )
  return `${proto}://${host}`
}

export function handlePlugins(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: {
    emit: (
      userId: string,
      event: { type: string; properties?: unknown },
    ) => void
  },
  _holdOpen?: () => void,
  agent = false,
  progress?: InstallProgress,
  sessionHash?: string,
): Response | Promise<Response> | null {
  const path = url.pathname
  // Plugin mutations fan out to docker + OpenViking and can legitimately
  // exceed Bun.serve's 10s connection idle timeout (skill re-embedding alone
  // runs seconds to minutes). holdOpen disables it for this request.
  const keepAlive = () => _holdOpen?.()

  if (path === "/api/plugins/services") {
    if (req.method === "GET")
      return Response.json(serviceCatalog(db, user.id), {
        headers: { "cache-control": "private, no-store" },
      })
    if (req.method !== "PUT") return json({ error: "Method not allowed" }, 405)
    if (
      agent || req.headers.has("authorization") || !req.headers.has("cookie") ||
      user.disabled || user.mustChangePassword
    )
      return json({ error: "Only the account owner can bind services", code: "human_only" }, 403)
    const csrf = csrfErrorForCookieMutation(req, url, expectedDashboardOrigin(req, url, db))
    if (csrf) return json({ error: csrf, code: "csrf_rejected" }, 403)
    return editServiceGrant(req, db, user.id).then((catalog) => {
      hub.emit(user.id, { type: "plugins.changed" })
      return json(catalog)
    })
  }
  if (path === "/api/plugins/council" && req.method === "POST") {
    if (!agent) return json({ error: "agent token required" }, 403)
    keepAlive()
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX).then(
      async (body: Record<string, unknown>) => {
        if (!body || typeof body.path !== "string")
          return json({ error: "path required" }, 400)
        const result = await pluginCouncil(db, user, body)
        if (body.action === "start")
          hub.emit(user.id, { type: "councils.changed" })
        return json(result)
      },
      (err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      },
    )
  }
  if (path === "/api/plugins/vendored" && req.method === "GET") {
    return marketplace(
      db,
      `/api/vendored${url.search}`,
      {},
      userMarketKey(db, user.id),
    ).then(async (response) => json(await response.json()))
  }
  if (path === "/api/plugins/vendored/request" && req.method === "POST") {
    keepAlive()
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return null
      })
      .then(async (body) => {
        if (!body) return json({ error: "invalid json" }, 400)
        const key = userMarketKey(db, user.id)
        if (!key)
          return json({ error: "Marketplace account key required" }, 403)
        const response = await marketplace(
          db,
          "/api/vendored/request",
          { json: body },
          key,
        )
        return json(await response.json(), response.status)
      })
  }

  const receiptPath = path.match(
    /^\/api\/plugins\/install-status\/([a-zA-Z0-9-]{16,64})$/,
  )
  if (receiptPath && req.method === "GET")
    return installReceipt(db, user.id, receiptPath[1] ?? "")

  if (path === "/api/plugins/policy" && req.method === "GET")
    return json({
      policy: policy(db),
      autoUpdate: autoUpdate(db),
      publicOrigin: instancePublicOrigin(db),
    })

  if (path === "/api/plugins/policy" && req.method === "PUT") {
    if (user.role !== "admin") return json({ error: "admin only" }, 403)
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then((body: Record<string, unknown>) => {
        if (body.policy !== undefined) {
          const next = String(body.policy ?? "")
          if (!POLICIES.includes(next as Policy)) {
            return json({ error: "policy must be manual or auto" }, 400)
          }
          db.setSetting(POLICY_KEY, next)
        }
        if (body.autoUpdate !== undefined) {
          const next = String(body.autoUpdate ?? "")
          if (!AUTO_UPDATES.includes(next as AutoUpdate)) {
            return json({ error: "autoUpdate must be off or stable" }, 400)
          }
          db.setSetting(AUTO_UPDATE_KEY, next)
        }
        if (body.publicOrigin !== undefined) {
          const next = normalizePublicOrigin(body.publicOrigin)
          if (next === null) {
            return json(
              {
                error:
                  "publicOrigin must be an http(s) origin like https://open-bot.example.com (no path), or empty to clear",
              },
              400,
            )
          }
          if (next) db.setSetting(PUBLIC_ORIGIN_KEY, next)
          else db.setSetting(PUBLIC_ORIGIN_KEY, "")
        }
        return json({
          policy: policy(db),
          autoUpdate: autoUpdate(db),
          publicOrigin: instancePublicOrigin(db),
        })
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  if (path === "/api/plugins/conflicts" && req.method === "GET") {
    return json(inspectPluginNames(db, user.id))
  }
  if (path === "/api/plugins/language") {
    if (agent || req.headers.has("authorization") || !req.headers.has("cookie") ||
        user.disabled || user.mustChangePassword)
      return json({ error: "Dashboard session required" }, 403)
    if (req.method === "GET") return dashboardLanguages(db, user.id)
    if (req.method !== "PUT") return json({ error: "Method not allowed" }, 405)
    const csrf = csrfErrorForCookieMutation(req, url, expectedDashboardOrigin(req, url, db))
    if (csrf) return json({ error: csrf, code: "csrf_rejected" }, 403)
    return readBoundedJson(req, 1024).then(body => {
      const result = dashboardLanguages(db, user.id, body ?? null)
      if (result.ok) hub.emit(user.id, { type: "dashboard-language.changed" })
      return result
    }, err => {
      if (err instanceof HttpError) throw err
      return json({ error: "Invalid JSON" }, 400)
    })
  }

  if (path === "/api/plugins/appearance" && req.method === "POST") {
    if (agent || req.headers.has("authorization") || !req.headers.has("cookie") ||
        user.disabled || user.mustChangePassword)
      return json({ error: "Dashboard session required" }, 403)
    const csrf = csrfErrorForCookieMutation(req, url, expectedDashboardOrigin(req, url, db))
    if (csrf) return json({ error: csrf, code: "csrf_rejected" }, 403)
    return readBoundedJson(req, 8192).then(body => {
      if (!body || typeof body !== "object" || Array.isArray(body))
        return json({ error: "Expected an appearance change" }, 400)
      const result = editAppearance(db, user.id, body)
      if (result.ok) hub.emit(user.id, { type: "plugins.changed" })
      return result
    }, err => {
      if (err instanceof HttpError) throw err
      return json({ error: "Invalid JSON" }, 400)
    })
  }
  if (path === "/api/plugins/overrides" && req.method === "POST") {
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX).then(
      (body) => {
        if (!body || typeof body !== "object" || Array.isArray(body))
          return json({ error: "Expected a shortcut change" }, 400)
        return changePluginName(db, user.id, agent, body, () =>
          hub.emit(user.id, { type: "plugins.changed" }),
        )
      },
      (err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      },
    )
  }

  const rendererPath = /^\/api\/plugins\/installed\/([a-z0-9-]+)\/chat-renderers\/([a-z0-9_-]+)$/.exec(path)
  if (rendererPath && req.method === "GET") {
    if (agent) return json({ error: "Dashboard session required" }, 403)
    const row = db.installedPlugin(user.id, rendererPath[1])
    if (!row?.enabled || !row.frameRevision || url.searchParams.get("revision") !== row.frameRevision)
      return json({ error: "Renderer unavailable" }, 404)
    const renderer = (row.manifest as PluginManifest).chat?.renderers.find(r => r.id === rendererPath[2])
    if (!renderer) return json({ error: "Renderer unavailable" }, 404)
    const html = db.chatRendererFile(row.id, renderer.entry)
    const scripts = (renderer.scripts ?? []).map(source => db.chatRendererFile(row.id, source))
    // Another connection can replace a same-version install during the reads.
    if (db.installedPlugin(user.id, row.pluginId)?.frameRevision !== row.frameRevision ||
        packHold(db, user.id, row.pluginId) === "released")
      return json({ error: "Renderer unavailable" }, 404)
    if (!html || scripts.some(script => !script)) return json({ error: "Reinstall this renderer" }, 404)
    return Response.json({ html, scripts }, { headers: {
      "cache-control": "private, no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    } })
  }

  if (path === "/api/plugins/dependencies" && req.method === "GET")
    return json(dependencyReport(db, user.id))
  if (path === "/api/plugins/installed" && req.method === "GET") {
    if (url.searchParams.get("preview") !== "1") {
      void refreshPluginUpdates(db, user, hub)
      void schedulePluginCompatSweep(db, user.id, hub)
    }
    const rows = db.installedPlugins(user.id)
    const names = composerNames(db, user.id, rows)
    const report = dependencyReport(db, user.id)
    const theme = names.find((item) => item.kind === "theme")
    return json({
      appearance: installedAppearance(db, user.id, rows, theme),
      theme,
      dock: names.find((item) => item.kind === "dock"),
      layout: names.find((item) => item.kind === "layout"),
      fileDefaults: names.filter((item) => item.kind === "file"),
      plugins: rows.map((row) => ({
        ...publicInstalled(db, row, names, agent),
        dependencyLocks: report.locks.filter(
          (e) => e.consumer === row.pluginId || e.provider === row.pluginId,
        ),
        recoveryPoints: report.history
          .filter((h) => h.pluginId === row.pluginId)
          .map(({ id, version, at, risky }) => ({ id, version, at, risky })),
        versionPinned: report.pinned.includes(row.pluginId),
      })),
      policy: policy(db),
      autoUpdate: autoUpdate(db),
      publicOrigin: instancePublicOrigin(db),
      configured: marketplaceConfigured(db),
    })
  }

  // Dashboard home-screen layout (mobile grid: page order + folders).
  // The layout is stored verbatim after shape validation; unknown tab keys
  // are tolerated so disabling a plugin keeps its spot.
  if (path === "/api/plugins/dashboard-layout" && req.method === "GET")
    return json({ layout: db.dashboardLayout(user.id) })

  if (path === "/api/plugins/dashboard-layout" && req.method === "PUT") {
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then((body: Record<string, unknown>) => {
        const layout = typeof body.layout === "string" ? body.layout : null
        if (layout === null)
          return json({ error: "layout must be JSON text" }, 400)
        const error = validateDashboardLayout(layout)
        if (error) return json({ error }, 400)
        db.setDashboardLayout(user.id, layout)
        return json({ ok: true })
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  // Account-scoped embedded plugin dashboard layout (Home board, Chat pins, Global Dock).
  if (path === "/api/plugins/embed-layout") {
    if (req.method !== "GET" && req.method !== "PUT") {
      return json({ error: "Method not allowed" }, 405)
    }
    if (
      agent ||
      req.headers.has("authorization") ||
      !req.headers.has("cookie") ||
      user.disabled ||
      user.mustChangePassword
    ) {
      return json(
        {
          error:
            "Only the signed-in dashboard owner can manage embedded layouts",
          code: "human_only",
        },
        403,
      )
    }
    const settingKey = embedLayoutSettingKey(user.id)
    if (req.method === "GET") {
      const stored = parseStoredEmbedLayout(db.getSetting(settingKey))
      return Response.json(stored, {
        headers: { "cache-control": "private, no-store" },
      })
    }
    const csrf = csrfErrorForCookieMutation(
      req,
      url,
      expectedDashboardOrigin(req, url, db),
    )
    if (csrf) return json({ error: csrf, code: "csrf_rejected" }, 403)
    if (!allowEmbedLayoutWrite(user.id)) {
      return json(
        { error: "Too many layout updates", code: "rate_limited" },
        429,
      )
    }
    return readBoundedJson(req, EMBED_LAYOUT_MAX_BYTES + 2048)
      .then((body: Record<string, unknown>) => {
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return json({ error: "invalid json" }, 400)
        }
        const expectedRevision = body.revision
        if (
          expectedRevision !== undefined &&
          (typeof expectedRevision !== "number" ||
            !Number.isSafeInteger(expectedRevision) ||
            expectedRevision < 0)
        ) {
          return json(
            { error: "revision must be a non-negative integer" },
            400,
          )
        }
        const checked = validateEmbedLayout(body.layout)
        if (!checked.ok) return json({ error: checked.error }, 400)
        const outcome = db.atomic(() => {
          const current = parseStoredEmbedLayout(db.getSetting(settingKey))
          if (
            expectedRevision !== undefined &&
            expectedRevision !== current.revision
          ) {
            return { conflict: true as const, current }
          }
          const nextRevision = current.revision + 1
          const next = { layout: checked.layout, revision: nextRevision }
          db.setSetting(settingKey, JSON.stringify(next))
          return { conflict: false as const, next }
        })
        if (outcome.conflict) {
          return json(
            {
              error: "Embed layout changed in another tab",
              code: "conflict",
              layout: outcome.current.layout,
              revision: outcome.current.revision,
            },
            409,
          )
        }
        hub.emit(user.id, {
          type: "plugin-embed-layout.changed",
          properties: { revision: outcome.next.revision },
        })
        return json(outcome.next)
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  if (path === "/api/plugins/marketplace/key" && req.method === "GET")
    return json({
      configured: marketplaceConfigured(db),
      hint: marketToken(db).slice(-4) || null,
      source: db.getSetting(MARKET_KEY_SETTING) ? "account" : "instance",
    })

  if (path === "/api/plugins/marketplace/key" && req.method === "PUT") {
    if (user.role !== "admin") return json({ error: "admin only" }, 403)
    keepAlive()
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then(async (body: Record<string, unknown>) => {
        const key = String(body.key ?? "").trim()
        if (!/^obm_[A-Za-z0-9_-]{24,120}$/.test(key)) {
          return json(
            { error: "that does not look like a marketplace API key" },
            400,
          )
        }
        const verify = await verifyMarketKey(db, key)
        if (verify.state === "rejected")
          return json({ error: marketKeyVerifyAnswer(verify, "").warning }, 400)
        db.setSetting(MARKET_KEY_SETTING, key)
        return json(marketKeyVerifyAnswer(verify, key.slice(-4)))
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  if (path === "/api/plugins/marketplace/key" && req.method === "DELETE") {
    if (user.role !== "admin") return json({ error: "admin only" }, 403)
    db.setSetting(MARKET_KEY_SETTING, "")
    return json({ ok: true })
  }

  // Per-user marketplace key: required to install paid plugins (the purchase
  // belongs to the user's marketplace account); also used for their own
  // publish identity. The raw key never leaves the control plane.
  if (path === "/api/plugins/marketplace/user-key" && req.method === "GET") {
    const key = userMarketKey(db, user.id)
    return json({ set: key !== null, hint: key ? key.slice(-4) : null })
  }

  if (path === "/api/plugins/marketplace/user-key" && req.method === "PUT") {
    keepAlive()
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then(async (body: Record<string, unknown>) => {
        const key = String(body.key ?? "").trim()
        if (!/^obm_[A-Za-z0-9_-]{24,120}$/.test(key)) {
          return json(
            { error: "that does not look like a marketplace API key" },
            400,
          )
        }
        const verify = await verifyMarketKey(db, key)
        if (verify.state === "rejected")
          return json({ error: marketKeyVerifyAnswer(verify, "").warning }, 400)
        db.setMarketplaceKey(user.id, key)
        return json(marketKeyVerifyAnswer(verify, key.slice(-4)))
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  if (path === "/api/plugins/marketplace/user-key" && req.method === "DELETE") {
    db.setMarketplaceKey(user.id, null)
    return json({ ok: true })
  }

  // Resolve the publishing user's marketplace account display name for plugin
  // scaffolding. Uses only the user's personal obm_ key and fails open to null
  // when unset, offline, or unsupported by an older marketplace.
  if (path === "/api/plugins/marketplace/author" && req.method === "GET") {
    const key = userMarketKey(db, user.id)
    if (!key || marketplaceUrl === "") return json({ author: null })
    return fetch(`${marketplaceUrl}/api/auth/me`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(3_000),
    })
      .then(async (response) => {
        if (!response.ok) return json({ author: null })
        const body = (await response.json().catch(() => null)) as {
          user?: { name?: unknown }
        } | null
        const raw =
          typeof body?.user?.name === "string"
            ? body.user.name
                .replace(/[\x00-\x1f\x7f]+/g, " ")
                .trim()
                .slice(0, 64)
                .trim()
            : ""
        const author =
          raw && raw.toLowerCase() !== "open-bot agent" ? raw : null
        return json({ author })
      })
      .catch(() => json({ author: null }))
  }

  if (path === "/api/plugins/market" && req.method === "GET") {
    const suffix = marketSearchParams(url).toString()
    return marketplace(db, `/api/plugins${suffix ? `?${suffix}` : ""}`).then(
      (response) =>
        new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }),
    )
  }

  const marketDetail = path.match(/^\/api\/plugins\/market\/([^/]+)$/)
  if (marketDetail && req.method === "GET") {
    const id = decodeURIComponent(marketDetail[1] ?? "")
    const version = url.searchParams.get("version")
    const personalKey = userMarketKey(db, user.id) ?? undefined
    if (version !== null) {
      if (!PLUGIN_VERSION_PATTERN.test(version))
        return json({ error: "Invalid plugin version" }, 400)
      return fetchDetail(db, id, version, personalKey).then((detail) => {
        const rev = marketReview(detail)
        return json({
          ...detail,
          reviewDigest: rev.reviewDigest,
          securityStatus: rev.securityStatus,
          version: detail.manifest.version,
          permissions: pluginPermissionSummary(detail.manifest),
          setupCommands: detail.manifest.setup?.commands ?? [],
        })
      })
    }
    return marketplace(
      db,
      `/api/plugins/${encodeURIComponent(id)}`,
      {},
      personalKey,
    ).then(
      (response) =>
        new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }),
    )
  }

  // Community trust ratings: GET reads public counts (+ viewer's vote when a
  // personal marketplace key is configured); POST/DELETE require the user's
  // own marketplace key so ratings always belong to a real marketplace account.
  const marketTrust = path.match(/^\/api\/plugins\/market\/([^/]+)\/trust$/)
  if (marketTrust && req.method === "GET") {
    const id = decodeURIComponent(marketTrust[1] ?? "")
    const version = url.searchParams.get("version")
    const suffix = version ? `?version=${encodeURIComponent(version)}` : ""
    return marketplace(
      db,
      `/api/plugins/${encodeURIComponent(id)}/trust${suffix}`,
      {},
      userMarketKey(db, user.id) ?? undefined,
    ).then(
      (response) =>
        new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }),
    )
  }
  if (marketTrust && (req.method === "POST" || req.method === "DELETE")) {
    if (agent || req.headers.has("authorization")) {
      return json(
        {
          error:
            "Community trust ratings must be submitted by a human from the dashboard or marketplace.",
          code: "human_only",
        },
        403,
      )
    }
    if (user.disabled) {
      return json({ error: "account disabled" }, 403)
    }
    const csrfErr = csrfErrorForCookieMutation(
      req,
      url,
      expectedDashboardOrigin(req, url, db),
    )
    if (csrfErr) {
      return json({ error: csrfErr, code: "csrf_rejected" }, 403)
    }
    const id = decodeURIComponent(marketTrust[1] ?? "")
    const personalKey = userMarketKey(db, user.id)
    if (!personalKey) {
      return json(
        {
          error:
            "Link your personal marketplace API key under Settings → Keys (or Plugins → Policies → Marketplace account) to rate plugin trustworthiness.",
          code: "marketplace_key_required",
        },
        400,
      )
    }
    if (req.method === "DELETE") {
      const version = url.searchParams.get("version")
      const suffix = version ? `?version=${encodeURIComponent(version)}` : ""
      return marketplace(
        db,
        `/api/plugins/${encodeURIComponent(id)}/trust${suffix}`,
        { method: "DELETE" },
        personalKey,
      ).then(
        (response) =>
          new Response(response.body, {
            status: response.status,
            headers: { "content-type": "application/json" },
          }),
      )
    }
    return (async () => {
      let body: Record<string, unknown>
      try {
        body = await readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      } catch (error) {
        if (error instanceof HttpError) throw error
        return json({ error: "invalid json" }, 400)
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "invalid json" }, 400)
      }
      const response = await marketplace(
        db,
        `/api/plugins/${encodeURIComponent(id)}/trust`,
        { method: "POST", json: body },
        personalKey,
      )
      return new Response(response.body, {
        status: response.status,
        headers: { "content-type": "application/json" },
      })
    })()
  }

  // Agent-assisted plugin trust rating requests: after inspecting an installed
  // plugin (especially an oversized `unreviewed` plugin the marketplace could
  // not fully AI-review), the agent can create a pending trust request so the
  // human reviews the findings in the dashboard and explicitly confirms/edits
  // their community trust vote. Agents can NEVER submit or dismiss votes.
  if (path === "/api/plugins/trust-requests" && req.method === "GET") {
    return json({
      requests: pluginTrustRequests
        .listPending(user.id)
        .map(publicTrustRequest),
    })
  }
  if (path === "/api/plugins/trust-requests" && req.method === "POST") {
    const hasBrowserOriginSignal =
      req.headers.has("cookie") ||
      req.headers.has("origin") ||
      req.headers.has("referer") ||
      req.headers.has("sec-fetch-site")
    if (!agent && hasBrowserOriginSignal) {
      const csrfErr = csrfErrorForCookieMutation(
        req,
        url,
        expectedDashboardOrigin(req, url, db),
      )
      if (csrfErr) {
        return json({ error: csrfErr, code: "csrf_rejected" }, 403)
      }
    }
    return (async () => {
      let body: Record<string, unknown>
      try {
        body = await readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      } catch (error) {
        if (error instanceof HttpError) throw error
        return json({ error: "invalid json" }, 400)
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "invalid json" }, 400)
      }
      const pluginId =
        typeof body.pluginId === "string" ? body.pluginId.trim() : ""
      if (!pluginId || !PLUGIN_ID_PATTERN.test(pluginId)) {
        return json({ error: "valid pluginId is required" }, 400)
      }
      const installed = db.installedPlugin(user.id, pluginId)
      if (!installed) {
        return json(
          { error: `plugin "${pluginId}" is not installed`, code: "not_installed" },
          404,
        )
      }
      if (installed.source !== "marketplace") {
        return json(
          {
            error:
              "Only marketplace-installed plugins can be rated on the marketplace.",
            code: "local_plugin_not_ratable",
          },
          400,
        )
      }
      const recommendedVerdict = body.recommendedVerdict ?? body.verdict
      if (
        recommendedVerdict !== "trustworthy" &&
        recommendedVerdict !== "untrustworthy"
      ) {
        return json(
          {
            error:
              'recommendedVerdict must be "trustworthy" or "untrustworthy"',
          },
          400,
        )
      }
      const rawAnalysis =
        typeof body.analysis === "string"
          ? body.analysis
              .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
              .trim()
          : ""
      if (rawAnalysis.length < 10 || rawAnalysis.length > 2000) {
        return json(
          {
            error:
              "analysis is required (10–2000 characters summarizing what you inspected)",
          },
          400,
        )
      }
      const analysis = redactSecrets(rawAnalysis).slice(0, 2000)
      const rawReason =
        typeof body.suggestedReason === "string"
          ? body.suggestedReason
          : typeof body.reason === "string"
            ? body.reason
            : ""
      const cleanedReason = redactSecrets(
        rawReason
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
          .replace(/\s+/g, " ")
          .trim(),
      ).slice(0, 500)
      if (recommendedVerdict === "untrustworthy" && cleanedReason.length < 10) {
        return json(
          {
            error:
              "Provide a suggestedReason (10–500 characters) when recommending untrustworthy.",
          },
          400,
        )
      }
      const manifest = installed.manifest as PluginManifest
      const pluginName =
        typeof manifest.name === "string" && manifest.name.trim()
          ? manifest.name.trim()
          : pluginId
      let securityStatus: string | null = null
      let currentTrust: { trustworthy: number; untrustworthy: number } | null =
        null
      if (marketplaceConfigured(db)) {
        try {
          const detail = await fetchDetail(
            db,
            pluginId,
            installed.version,
            userMarketKey(db, user.id) ?? undefined,
          )
          securityStatus =
            detail.security?.status ??
            detail.versions.find((v) => v.version === installed.version)
              ?.securityStatus ??
            null
          if (
            securityStatus &&
            securityStatus !== "pass" &&
            securityStatus !== "unreviewed"
          ) {
            return json(
              {
                error: "Only published plugin versions can be rated.",
                code: "version_not_ratable",
              },
              400,
            )
          }
          if (
            (detail.trust as { viewerIsAuthor?: boolean } | undefined)
              ?.viewerIsAuthor
          ) {
            return json(
              {
                error: "Plugin authors cannot rate their own plugin.",
                code: "self_vote_forbidden",
              },
              403,
            )
          }
          if (detail.trust) {
            currentTrust = {
              trustworthy: detail.trust.trustworthy,
              untrustworthy: detail.trust.untrustworthy,
            }
          }
        } catch {
          // Best-effort context lookup: still allow prompting the user if the
          // marketplace detail probe fails transiently.
        }
      }
      const record = pluginTrustRequests.create({
        userId: user.id,
        pluginId,
        pluginName,
        version: installed.version,
        securityStatus,
        recommendedVerdict,
        analysis,
        suggestedReason: cleanedReason || null,
        currentTrust,
      })
      const summary = publicTrustRequest(record)
      hub.emit(user.id, { type: "plugin.trustRequest", properties: summary })
      return json({ request: summary }, 201)
    })()
  }

  const trustRequestOne = path.match(/^\/api\/plugins\/trust-requests\/([^/]+)$/)
  if (trustRequestOne && req.method === "GET") {
    const id = decodeURIComponent(trustRequestOne[1] ?? "")
    const record = pluginTrustRequests.get(id, user.id)
    if (!record) return json({ error: "trust request not found" }, 404)
    return json({ request: publicTrustRequest(record) })
  }

  const trustRequestAction = path.match(
    /^\/api\/plugins\/trust-requests\/([^/]+)\/(submit|dismiss)$/,
  )
  if (trustRequestAction && req.method === "POST") {
    if (agent || req.headers.has("authorization")) {
      return json(
        {
          error:
            "Community trust ratings must be confirmed by a human from the dashboard.",
          code: "human_only",
        },
        403,
      )
    }
    if (user.disabled) {
      return json({ error: "account disabled" }, 403)
    }
    const csrfErr = csrfErrorForCookieMutation(
      req,
      url,
      expectedDashboardOrigin(req, url, db),
    )
    if (csrfErr) {
      return json({ error: csrfErr, code: "csrf_rejected" }, 403)
    }
    const id = decodeURIComponent(trustRequestAction[1] ?? "")
    const actionName = trustRequestAction[2]
    const record = pluginTrustRequests.get(id, user.id)
    if (!record) return json({ error: "trust request not found" }, 404)
    if (record.status !== "pending") {
      return json(
        { error: `trust request is already ${record.status}`, code: "not_pending" },
        409,
      )
    }
    if (actionName === "dismiss") {
      const dismissed = pluginTrustRequests.dismiss(id, user.id)!
      const summary = publicTrustRequest(dismissed)
      hub.emit(user.id, {
        type: "plugin.trustRequestResolved",
        properties: {
          id: summary.id,
          pluginId: summary.pluginId,
          version: summary.version,
          status: summary.status,
        },
      })
      return json({ ok: true, request: summary })
    }
    const personalKey = userMarketKey(db, user.id)
    if (!personalKey) {
      return json(
        {
          error:
            "Link your personal marketplace API key under Settings → Keys (or Plugins → Policies → Marketplace account) to rate plugin trustworthiness.",
          code: "marketplace_key_required",
        },
        400,
      )
    }
    return (async () => {
      let body: Record<string, unknown>
      try {
        body = await readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      } catch (error) {
        if (error instanceof HttpError) throw error
        return json({ error: "invalid json" }, 400)
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "invalid json" }, 400)
      }
      const verdict = body.verdict
      if (verdict !== "trustworthy" && verdict !== "untrustworthy") {
        return json(
          { error: 'verdict must be "trustworthy" or "untrustworthy"' },
          400,
        )
      }
      const reason =
        typeof body.reason === "string"
          ? body.reason
              .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
              .replace(/\s+/g, " ")
              .trim()
          : ""
      if (verdict === "untrustworthy" && (reason.length < 10 || reason.length > 500)) {
        return json(
          {
            error:
              "Please provide a brief reason (10–500 characters) when marking a plugin as not trustworthy.",
          },
          400,
        )
      }
      const response = await marketplace(
        db,
        `/api/plugins/${encodeURIComponent(record.pluginId)}/trust`,
        {
          method: "POST",
          json: {
            version: record.version,
            verdict,
            ...(verdict === "untrustworthy" ? { reason } : {}),
          },
        },
        personalKey,
      )
      const data = (await response.json().catch(() => ({}))) as {
        trust?: unknown
      }
      const done = pluginTrustRequests.markSubmitted(
        id,
        user.id,
        verdict as TrustVerdictChoice,
      )!
      const summary = publicTrustRequest(done)
      hub.emit(user.id, {
        type: "plugin.trustRequestResolved",
        properties: {
          id: summary.id,
          pluginId: summary.pluginId,
          version: summary.version,
          status: summary.status,
          verdict,
        },
      })
      return json({ ok: true, request: summary, trust: data.trust ?? null })
    })()
  }

  // Paid-plugin entitlement for the dashboard: does the requesting user's
  // marketplace account hold a license? Includes the buy URL when not.
  const marketLicense = path.match(/^\/api\/plugins\/market\/([^/]+)\/license$/)
  if (marketLicense && req.method === "GET") {
    const id = decodeURIComponent(marketLicense[1] ?? "")
    return marketplace(
      db,
      `/api/plugins/${encodeURIComponent(id)}/license`,
      {},
      userMarketKey(db, user.id) ?? undefined,
    )
      .then(async (response) => {
        const body = (await response.json()) as {
          paid?: boolean
          licensed?: boolean
          priceCents?: number | null
        }
        return Response.json(
          {
            ...body,
            checkoutUrl: `${marketplaceUrl}/plugins/${encodeURIComponent(id)}`,
            hasMarketplaceKey: userMarketKey(db, user.id) !== null,
          },
          { status: response.status },
        )
      })
      .catch(() => json({ error: "license check failed" }, 502))
  }

  // Proves a marketplace key is live before storing it — module scope below,
  // beside licenseFor.
  const comments = path.match(/^\/api\/plugins\/market\/([^/]+)\/comments$/)
  if (comments && req.method === "GET") {
    const id = decodeURIComponent(comments[1] ?? "")
    return marketplace(
      db,
      `/api/plugins/${encodeURIComponent(id)}/comments`,
    ).then(
      (response) =>
        new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }),
    )
  }
  if (comments && req.method === "POST") {
    const id = decodeURIComponent(comments[1] ?? "")
    return (async () => {
      let body: Record<string, unknown>
      try {
        body = await readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      } catch (err) {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "invalid json" }, 400)
      }
      const text = String(body.body ?? "").trim()
      if (!text || text.length > 4000) {
        return json({ error: "comment body is required (max 4000)" }, 400)
      }
      const response = await marketplace(
        db,
        `/api/plugins/${encodeURIComponent(id)}/comments`,
        {
          method: "POST",
          json: { body: text, authorKind: "agent", author: "open-bot agent" },
        },
      )
      return new Response(response.body, {
        status: response.status,
        headers: { "content-type": "application/json" },
      })
    })()
  }

  const preview = path.match(/^\/api\/plugins\/installed\/([^/]+)\/preview$/)
  if (preview && req.method === "GET") {
    const id = decodeURIComponent(preview[1] ?? "")
    const installed = db.installedPlugin(user.id, id)
    if (installed?.source !== "local" || !installed.localPath)
      return json({ error: "not a local plugin" }, 404)
    const checked = checkLocalPluginPath(installed.localPath)
    if (!checked.ok) return json({ error: checked.error }, 400)
    keepAlive()
    return wakeDesktopForPage(db, user.id)
      .then(() => readLocalPluginManifest(user.id, checked.path)).then(
      async (loaded) => {
        const { manifest } = loaded
        if (manifest.id !== id) return changedReview()
        const source = await checkoutRevision(user.id, loaded)
        return json({
          plugin: { id, name: manifest.name },
          localPath: loaded.path,
          version: manifest.version,
          versions: [],
          permissions: pluginPermissionSummary(manifest),
          setupCommands: manifest.setup?.commands ?? [],
          reviewDigest: localDigest(source),
        })
      },
    )
  }

  if (path === "/api/plugins/install" && req.method === "POST") {
    keepAlive()
    const hasCookie = req.headers.has("cookie")
    const hasBrowserOriginSignal =
      hasCookie ||
      req.headers.has("origin") ||
      req.headers.has("referer") ||
      req.headers.has("sec-fetch-site")
    if (!agent && !progress && hasBrowserOriginSignal) {
      const csrfErr = csrfErrorForCookieMutation(
        req,
        url,
        expectedDashboardOrigin(req, url, db),
      )
      if (csrfErr) {
        return json({ error: csrfErr, code: "csrf_rejected" }, 403)
      }
    }
    return readBoundedJson(req, PLUGIN_MANIFEST_BODY_MAX)
      .catch((error: unknown) => {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, "invalid json", "invalid_json")
      })
      .then(async (body: Record<string, unknown>) => {
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return json({ error: "invalid json" }, 400)
        }
        if (body.operationId !== undefined) {
          const { operationId, ...input } = body
          return startInstall(
            db,
            user.id,
            String(operationId),
            input,
            async (report) => {
              const request = new Request(req.url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
              })
              const result = await handlePlugins(
                request,
                url,
                db,
                user,
                hub,
                undefined,
                agent,
                Object.assign(report, { operationId: String(operationId) }),
              )
              if (!result) throw new Error("install handler unavailable")
              return result
            },
            "validating_request",
            agent ? () => {
              const run=deliveries(db,user.id).find(r=>r.operation===operationId)
              if(run && hub instanceof EventHub)continueDelivery(db,user.id,run.session,hub)
            } : undefined,
          )
        }
        const pluginId = String(body.pluginId ?? "").trim()
        const installHold = pluginId
          ? packHold(db, user.id, pluginId)
          : null
        if (installHold) return packAnswer(pluginId, installHold)
        const rollback =
          typeof body.rollback === "string"
            ? recoveryPoint(db, user.id, body.rollback, pluginId)
            : undefined
        if (rollback && (body.path || body.local || body.settings))
          return changedReview()
        const version = rollback?.version ?? String(body.version ?? "").trim()
        const rawPath = String(body.path ?? "").trim()
        const local = body.local === true
        const confirm = body.confirm === true
        const allowUnreviewed = body.allowUnreviewed === true
        if (
          (!agent &&
            pluginId &&
            (progress || hasCookie || allowUnreviewed) &&
            !body.reviewDigest &&
            !rollback) ||
          (body.reviewDigest !== undefined &&
            (typeof body.reviewDigest !== "string" ||
              !/^[a-f0-9]{64}$/.test(body.reviewDigest) ||
              rawPath ||
              (!local && !version)))
        )
          return changedReview()
        if (rawPath && pluginId) {
          return json({ error: "pass pluginId or path, not both" }, 400)
        }
        if (rawPath && version) {
          return json(
            { error: "version cannot be set for a local install" },
            400,
          )
        }
        if (rawPath && local) {
          return json({ error: "pass pluginId or path, not both" }, 400)
        }
        if (!rawPath && !pluginId) {
          return json({ error: "pluginId or path is required" }, 400)
        }
        const settings =
          body.settings && typeof body.settings === "object"
            ? (body.settings as Record<string, string>)
            : undefined
        if (rawPath) {
          return installLocalPlugin(
            db,
            user,
            hub,
            rawPath,
            confirm,
            settings,
            agent,
            progress,
            body,
          )
        }
        if (local) {
          const installed = db.installedPlugin(user.id, pluginId)
          if (
            !installed ||
            installed.source !== "local" ||
            !installed.localPath
          ) {
            return json({ error: "not a local plugin" }, 404)
          }
          return installLocalPlugin(
            db,
            user,
            hub,
            installed.localPath,
            confirm,
            settings,
            agent,
            progress,
            body,
            { id: pluginId, digest: body.reviewDigest },
          )
        }
        if (version && !PLUGIN_VERSION_PATTERN.test(version)) {
          return json(
            { error: "version must be semver or a dev tag (e.g. beta-1)" },
            400,
          )
        }
        progress?.("reading_marketplace_manifest")
        const detail = await fetchDetail(db, pluginId, version || undefined)
        assertPluginCompatible(detail.manifest)
        if(agent && detail.manifest.configuration && settings && Object.keys(settings).length)
          return json({error:"Use ob-plugin configure after installation",code:"configuration_after_install"},400)
        const review =
          body.reviewDigest !== undefined ? marketReview(detail) : null
        if (review && review.reviewDigest !== body.reviewDigest)
          return changedReview()
        const currentPolicy = policy(db)
        if (detail.plugin.status !== "approved" && currentPolicy !== "auto") {
          return json(
            { error: "this plugin has not been approved on the marketplace" },
            403,
          )
        }
        // Gate on the chosen version row's own review status, not just the
        // listing: a pinned queued/erroring/rejected version must never
        // install — including under install policy "auto". Oversized plugins
        // marked "unreviewed" require explicit user acknowledgment (never
        // auto-installed even when policy is "auto"). Checked before generic
        // manual confirmation so callers receive the unreviewed warning,
        // community trust counts, and permissions in a single 409 response.
        const chosenSecurity =
          detail.security?.status ??
          detail.versions.find(
            (item) => item.version === detail.manifest.version,
          )?.securityStatus ??
          null
        if (chosenSecurity === "unreviewed") {
          if (agent) {
            return json(
              {
                error:
                  "This plugin's payload code has not been security reviewed and cannot be installed by the desktop agent. Open the open-bot dashboard (Plugins → Marketplace) to review permissions, community trust ratings, and confirm installation yourself.",
                code: "human_only",
                securityStatus: "unreviewed",
                securityNotes: detail.security?.notes ?? [],
                trust: detail.trust ?? null,
                permissions: pluginPermissionSummary(detail.manifest),
                setupCommands: detail.manifest.setup?.commands ?? [],
                name: detail.plugin.name,
                version: detail.manifest.version,
              },
              403,
            )
          }
          if (!allowUnreviewed || !confirm) {
            return json(
              {
                error:
                  "The automated security review of this release is incomplete. Review permissions and community trust ratings, then explicitly confirm installation at your own risk.",
                code: "unreviewed_plugin",
                needsConfirm: true,
                needsUnreviewedConfirm: true,
                policy: currentPolicy,
                securityStatus: "unreviewed",
                securityNotes: detail.security?.notes ?? [],
                trust: detail.trust ?? null,
                permissions: pluginPermissionSummary(detail.manifest),
                setupCommands: detail.manifest.setup?.commands ?? [],
                name: detail.plugin.name,
                version: detail.manifest.version,
              },
              409,
            )
          }
          if (!body.reviewDigest) {
            return changedReview()
          }
        } else if (chosenSecurity !== "pass") {
          return json(
            reviewNotPassedAnswer(
              pluginId,
              detail.manifest.version,
              chosenSecurity,
            ),
            403,
          )
        }
        if (
          !confirm &&
          body.preview !== true &&
          (currentPolicy === "manual" ||
            needsMessageConsent(
              db.installedPlugin(user.id, pluginId)?.manifest as
                | PluginManifest
                | undefined,
              detail.manifest,
            ))
        ) {
          return json(
            {
              needsConfirm: true,
              policy: currentPolicy,
              permissions: pluginPermissionSummary(detail.manifest),
              setupCommands: detail.manifest.setup?.commands ?? [],
              name: detail.plugin.name,
              version: detail.manifest.version,
            },
            409,
          )
        }
        // Paid premium plugins need a purchase on the requesting user's
        // marketplace account (lifetime license, updates included). The
        // marketplace never licenses the instance token — it cannot map it to
        // a user — so an account without its own key is refused with the
        // fix named, not the buy flow a purchase cannot satisfy.
        if ((detail.plugin.priceCents ?? 0) > 0) {
          const hasOwnKey = userMarketKey(db, user.id) !== null
          if (!hasOwnKey) {
            return json(
              {
                error:
                  "this premium plugin checks YOUR marketplace key, and your account has none — the instance key never licenses an install. Create one at market.open-bot.app/account, then paste it under Settings → Keys → Marketplace account.",
                needsPurchase: true,
                priceCents: detail.plugin.priceCents ?? null,
                checkoutUrl: `${marketplaceUrl}/plugins/${encodeURIComponent(pluginId)}`,
                hasMarketplaceKey: false,
              },
              402,
            )
          }
          const license = await licenseFor(db, pluginId, user.id).catch(
            () => null,
          )
          if (!license?.licensed) {
            return json(
              {
                error:
                  "this premium plugin requires a purchase on the marketplace account your personal key belongs to — buy it on the marketplace page with that account, then install again",
                needsPurchase: true,
                priceCents: detail.plugin.priceCents ?? null,
                checkoutUrl: `${marketplaceUrl}/plugins/${encodeURIComponent(pluginId)}`,
                hasMarketplaceKey: true,
              },
              402,
            )
          }
        }
        if (
          detail.manifest.id !== pluginId ||
          detail.plugin.id !== pluginId ||
          (!version && detail.manifest.version !== detail.plugin.version)
        )
          return changedReview()
        const row = await deployPlugin(
          db,
          user,
          body,
          {
            id: pluginId,
            version: detail.manifest.version,
            status: detail.plugin.status,
            manifest: detail.manifest,
            readme: detail.readme,
            downloads: detail.plugin.downloads,
          },
          { settings, progress, configurationReviewed: chosenSecurity==="pass" },
          detail,
          () => hub.emit(user.id, { type: "plugins.changed" }),
        )
        if (row instanceof Response) return row
        if (marketplaceConfigured(db)) {
          void fetch(
            `${marketplaceUrl}/api/plugins/${encodeURIComponent(detail.plugin.id)}/download`,
            {
              method: "POST",
              headers: { authorization: `Bearer ${marketToken(db)}` },
            },
          ).catch(() => {})
        }
        hub.emit(user.id, { type: "plugins.changed" })
        return json({
          plugin: publicInstalled(db, row),
          ...(chosenSecurity === "unreviewed"
            ? {
                securityStatus: "unreviewed",
                warning:
                  "Installed without full automated payload security review — you accepted the risk of running unreviewed payload code.",
              }
            : {}),
        })
      })
      .catch((error: unknown) => {
        if (
          error instanceof HttpError &&
          error.code === "plugin_version_missing"
        )
          return json({ error: error.message }, 404)
        if (error instanceof HttpError) throw error
        return json(
          { error: error instanceof Error ? error.message : "install failed" },
          500,
        )
      })
  }

  const installed = path.match(/^\/api\/plugins\/installed\/([^/]+)$/)
  if (installed && req.method === "DELETE") {
    keepAlive()
    const pluginId = decodeURIComponent(installed[1] ?? "")
    // A removed pack's install may go; applyPluginUninstall decides again
    // under the account's plugin queue, where a sync cannot slip in between.
    const removalHold = packHold(db, user.id, pluginId)
    if (removalHold === "held") return packAnswer(pluginId, removalHold)
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    return applyPluginUninstall(db, user, row)
      .then((result) => {
        hub.emit(user.id, { type: "plugins.changed" })
        return json({ ok: true, leftoverSkills: result.leftoverSkills })
      })
      .catch((error: unknown) =>
        error instanceof HttpError && error.code === "plugin_managed"
          ? packAnswer(pluginId, "held")
          : json(
              {
                error: error instanceof Error ? error.message : "uninstall failed",
              },
              502,
            ),
      )
  }

  const inspectRoute = path.match(/^\/api\/plugins\/installed\/([^/]+)\/inspect$/)
  if (inspectRoute && req.method === "GET") {
    const pluginId = decodeURIComponent(inspectRoute[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    return (async () => {
      const manifest = row.manifest as PluginManifest
      const isLocal = row.source === "local" && !!row.localPath
      const files = (manifest.files ?? []).map((f) => ({
        name: f.name,
        source: f.source,
        exec: f.exec !== false,
        vendored: f.vendored ?? null,
        installedPath: isLocal
          ? `${row.localPath!.replace(/\/$/, "")}/${f.source}`
          : `/usr/local/bin/ob-plugin-${pluginId}-${f.name}`,
      }))
      const tools = (manifest.tools ?? []).map((t) => ({
        name: t.name,
        exec: t.exec !== false,
        installedPath: `/usr/local/bin/ob-plugin-${pluginId}-${t.name}`,
      }))
      let marketplaceSecurityStatus: string | null = null
      let securityNotes: unknown[] = []
      let trust: unknown = null
      if (!isLocal && marketplaceConfigured(db)) {
        try {
          const detail = await fetchDetail(
            db,
            pluginId,
            row.version,
            userMarketKey(db, user.id) ?? undefined,
          )
          marketplaceSecurityStatus =
            detail.security?.status ??
            detail.versions.find((v) => v.version === row.version)
              ?.securityStatus ??
            null
          securityNotes = detail.security?.notes ?? []
          trust = detail.trust ?? null
        } catch {
          // Best-effort lookup; local inspection still succeeds offline.
        }
      }
      return json({
        pluginId: row.pluginId,
        name: typeof manifest.name === "string" ? manifest.name : row.pluginId,
        version: row.version,
        source: row.source,
        enabled: row.enabled,
        localPath: row.localPath ?? null,
        marketplaceSecurityStatus,
        securityNotes,
        trust,
        permissions: pluginPermissionSummary(manifest),
        setupCommands: manifest.setup?.commands ?? [],
        uninstallCommands: manifest.setup?.uninstall ?? [],
        files,
        tools,
        cron: (manifest.cron ?? []).map((c) => ({
          name: c.name,
          run: c.run ?? "prompt",
          hasScript: Boolean(c.script),
        })),
        hooks: (manifest.hooks ?? []).map((h) => ({
          event: h.event,
          hasScript: Boolean(h.script),
        })),
        mcp: Object.entries(manifest.opencode?.mcp ?? {}).map(([name, cfg]) => ({
          name,
          type:
            cfg &&
            typeof cfg === "object" &&
            "type" in cfg &&
            typeof (cfg as { type?: unknown }).type === "string"
              ? (cfg as { type: string }).type
              : "local",
        })),
        pageServer: manifest.dashboard?.pages
          ? {
              entry: manifest.dashboard.pages.entry,
              ui: manifest.dashboard.pages.ui ?? null,
              public: Boolean(manifest.dashboard.pages.public),
            }
          : null,
        configGuidePath: row.applied?.configGuide
          ? `/home/agent/.config/open-bot/plugin-${pluginId}.CONFIG.md`
          : null,
      })
    })()
  }

  const action = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/(enable|disable|refresh|setup)$/,
  )
  if (action && req.method === "POST") {
    keepAlive()
    const pluginId = decodeURIComponent(action[1] ?? "")
    const what = action[2]
    const actionHold = packHold(db, user.id, pluginId)
    // A held install keeps the pack's enabled state; a released one is never
    // switched on again nor re-run by a personal action (pack-state.ts).
    if (
      actionHold === "released" ||
      (actionHold && (what === "enable" || what === "disable"))
    )
      return packAnswer(pluginId, actionHold)
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    if (what === "refresh") {
      return reapplyPluginConfig(db, user, row)
        .then(() => json({ ok: true }))
        .catch((error: unknown) =>
          json(
            {
              error: error instanceof Error ? error.message : "refresh failed",
            },
            502,
          ),
        )
    }
    if (what === "setup") {
      // Agent-callable on purpose: the LLM token already runs the same
      // consented root commands at install time, so a CLI retry
      // (`ob-plugin setup <id>`) is the same surface, not an escalation.
      return retryPluginSetup(db, user, row)
        .then((init) => {
          hub.emit(user.id, { type: "plugins.changed" })
          return json({ ok: true, init: init ?? null })
        })
        .catch((error: unknown) =>
          json(
            { error: error instanceof Error ? error.message : "setup failed" },
            502,
          ),
        )
    }
    // Deep disable/enable: cron pause, skill unload, config-file (vault
    // secrets) drop, plus the OpenCode surfaces — all reversed on enable.
    return setPluginEnabled(db, user, row, what === "enable")
      .then((updated) => {
        hub.emit(user.id, { type: "plugins.changed" })
        return json({ plugin: publicInstalled(db, updated) })
      })
      .catch((error: unknown) =>
        json(
          {
            error:
              error instanceof Error
                ? error.message
                : "could not toggle the plugin",
          },
          502,
        ),
      )
  }
  // Page-server runtime status for the agent (`ob-plugin page <id>`): the
  // resolved port, live health, and pid. Report-only — it never boots the
  // server (the proxy does that lazily on the first dashboard request).
  const pageRoute = path.match(/^\/api\/plugins\/installed\/([^/]+)\/page$/)
  if (pageRoute && req.method === "GET") {
    const pluginId = decodeURIComponent(pageRoute[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    if (!(row.manifest as PluginManifest).dashboard?.pages) {
      return json({ error: "this plugin has no page server" }, 400)
    }
    return pluginPageRuntime(
      user.id,
      pluginId,
      (row.manifest as PluginManifest).dashboard?.pages,
    ).then((runtime) => json({ pluginId, enabled: row.enabled, ...runtime }))
  }

  // Restart = stop + start; the agent's edit loop for page servers (marketplace
  // installs serve the frozen payload copy, so a restart is how edits land).
  const pageRestart = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/page\/restart$/,
  )
  if (pageRestart && req.method === "POST") {
    keepAlive()
    const pluginId = decodeURIComponent(pageRestart[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    if (!(row.manifest as PluginManifest).dashboard?.pages) {
      return json({ error: "this plugin has no page server" }, 400)
    }
    if (!row.enabled) return json({ error: "plugin is disabled" }, 400)
    // An explicit restart is a force-start: wake a sleeping desktop first
    // (like a dashboard app-tab visit) instead of failing with "desktop is
    // asleep" — the agent asking for the restart is the wake signal.
    return wakeDesktopForPage(db, user.id)
      .then(() => restartPluginPageServer(user.id, row, hub))
      .then((port) => json({ ok: true, port, source: row.source }))
      .catch((error: unknown) =>
        json(
          {
            error:
              error instanceof Error ? error.message : "page restart failed",
          },
          502,
        ),
      )
  }

  // Owner proof for the agent's own page-server verification calls
  // (#119): `ob-plugin owner-token <id>` prints the running server's
  // x-open-bot-owner-token so the developer agent can exercise owner-only
  // routes (auth, uploads, sockets) on the desktop loopback without the
  // user's browser. Agent-token only — like ob-api-key, the LLM token is
  // the trusted principal; a browser session never sees the raw token.
  // Scoped to the caller's own install; POST .../rotate revokes it.
  const ownerTokenRoute = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/page\/owner-token$/,
  )
  if (ownerTokenRoute && req.method === "GET") {
    const pluginId = decodeURIComponent(ownerTokenRoute[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    if (!(row.manifest as PluginManifest).dashboard?.pages) {
      return json({ error: "this plugin has no page server" }, 400)
    }
    if (!agent) return json({ error: "agent token required" }, 403)
    return pluginPageOwnerToken(user.id, pluginId).then((found) =>
      found
        ? json({
            pluginId,
            port: found.port,
            ownerToken: found.ownerToken,
            header: "x-open-bot-owner-token",
            base: `http://127.0.0.1:${found.port}`,
            note: "owner-equivalent on this desktop's page server only; revoke with ob-plugin owner-token <id> --rotate (or by disabling the plugin)",
          })
        : json(
            {
              error: `page server is not running — start it with ob-plugin restart ${pluginId}`,
            },
            409,
          ),
    )
  }
  const ownerTokenRotate = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/page\/owner-token\/rotate$/,
  )
  if (ownerTokenRotate && req.method === "POST") {
    keepAlive()
    const pluginId = decodeURIComponent(ownerTokenRotate[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    if (!(row.manifest as PluginManifest).dashboard?.pages) {
      return json({ error: "this plugin has no page server" }, 400)
    }
    if (!agent) return json({ error: "agent token required" }, 403)
    if (!row.enabled) return json({ error: "plugin is disabled" }, 400)
    return wakeDesktopForPage(db, user.id)
      .then(() => rotatePluginPageOwnerToken(user.id, row, hub))
      .then((found) =>
        found
          ? json({
              ok: true,
              pluginId,
              port: found.port,
              ownerToken: found.ownerToken,
              header: "x-open-bot-owner-token",
              base: `http://127.0.0.1:${found.port}`,
            })
          : json({ error: "page server did not come back up" }, 502),
      )
      .catch((error: unknown) =>
        json(
          {
            error:
              error instanceof Error
                ? error.message
                : "owner token rotate failed",
          },
          502,
        ),
      )
  }

  const settings = path.match(/^\/api\/plugins\/installed\/([^/]+)\/settings$/)
  if (settings && req.method === "PUT") {
    keepAlive()
    const pluginId = decodeURIComponent(settings[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then(async (body: Record<string, unknown>) => {
        const values =
          body.settings && typeof body.settings === "object"
            ? (body.settings as Record<string, unknown>)
            : {}
        // `clear` removes saved values outright (`ob-plugin settings ID KEY=`).
        // The empty-string-in-settings keep rule stays: the dashboard dialog
        // resends every key on each save, so "" there must mean "unchanged".
        const clears = Array.isArray(body.clear)
          ? body.clear.filter((key): key is string => typeof key === "string")
          : []
        // Pack policies bind only while the pack provides the install.
        const policies=packHold(db,user.id,pluginId)==="held"?managedPlugin(db,user.id,pluginId)?.settings:undefined
        if([...clears,...Object.keys(values)].some(k=>policies?.[k]?.mode==='enforced'))return json({error:'Setting managed by a team pack'},409)
        const manifest = row.manifest as PluginManifest
        if(manifest.configuration && (!row.enabled || body.revision!==writerVersion(db,user.id,pluginId)))
          return json({error:"Settings changed. Reload before saving.",code:"stale_revision"},409)
        const configs = new Map(
          (manifest.configs ?? []).map((config) => [config.key, config]),
        )
        for (const key of clears) {
          if (!configs.has(key)) {
            return json({ error: `unknown config key: ${key}` }, 400)
          }
        }
        const writes = new Map<string, string>()
        for (const [key, value] of Object.entries(values)) {
          const config = configs.get(key)
          if (!config) {
            return json({ error: `unknown config key: ${key}` }, 400)
          }
          const result = validateConfigValue(config, value)
          if (!result.ok) {
            return json({ error: `${config.key}: ${result.error}` }, 400)
          }
          if (configIsSecret(config) && result.value === "") continue
          writes.set(key, result.value)
        }
        const before = new Map(db.pluginSettings(user.id, pluginId).map(s => [s.key, s.value]))
        for (const key of clears) writes.delete(key)
        const changed = clears.some(key => before.has(key)) ||
          [...writes].some(([key, value]) => before.get(key) !== value)
        if(manifest.configuration && agent && [...writes.keys(),...clears].some(k=>configIsSecret(configs.get(k)!)))
          return json({error:"Use protected credential entry",code:"owner_required"},403)
        const visibleSettings = () => publicPluginSettings(
          manifest,
          db.pluginSettings(user.id, pluginId),
          undefined,
          manifest.configuration ? managedPlugin(db, user.id, pluginId) : null,
        )
        if (!changed && manifest.configuration)
          return json({ ok: true, settings: visibleSettings() })
        db.atomic(()=>{
          for (const [key, value] of writes) db.setPluginSetting(user.id, pluginId, key, value)
          for (const key of clears) db.deletePluginSetting(user.id, pluginId, key)
        })
        // Refresh open dashboards even if the desktop config sync is deferred.
        if (changed) hub.emit(user.id, { type: "plugins.changed" })
        let deferred = false
        let syncNote: string | null = null
        try {
          await reapplyPluginConfig(db, user, row)
        } catch (error) {
          // The settings rows are already saved; reapplyPluginConfig marked
          // the sync pending either way. Never fail the save (and never hang
          // the caller) on a stalled desktop — the pending queue flushes at
          // the next desktop-up.
          deferred =
            error instanceof Error && error.message.includes("deferred")
          syncNote =
            error instanceof Error ? error.message : "config sync failed"
        }
        if (changed) void dispatchPluginLifecycle(db, user.id, "plugin.configChanged", pluginId)
        // A restart guarantees the page server observes the new settings —
        // but the save request itself rides on that server, so defer it past
        // the response instead of killing the caller mid-flight.
        if ((row.manifest as PluginManifest).dashboard?.pages) {
          schedulePluginPageRestart(db, user.id, row, hub)
        }
        return json({
          ok: true,
          settings: visibleSettings(),
          ...(syncNote
            ? {
                configSync: deferred
                  ? "deferred — desktop asleep; the file syncs when the desktop starts"
                  : `pending — ${syncNote}; the file syncs when the desktop next comes up`,
              }
            : {}),
        })
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  // Owner-only native vault form commit (#376): cookie-authenticated dashboard
  // owner only (never agent token, never public /hooks), same-origin secure
  // context, atomic read-modify-write preserving sibling bindings, returns
  // strictly a non-secret receipt.
  const vaultCommit = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/vault\/commit$/,
  )
  if (vaultCommit && req.method === "POST") {
    keepAlive()
    if (agent || req.headers.has("authorization"))
      return Response.json(
        { error: "Owner dashboard session required", code: "owner_only" },
        { status: 403, headers: { "cache-control": "no-store" } },
      )
    if (!isSecureSameOriginDashboard(req, url))
      return Response.json(
        {
          error: "Secure same-origin dashboard required",
          code: "origin_required",
        },
        { status: 403, headers: { "cache-control": "no-store" } },
      )
    const now = Date.now()
    const recent = (vaultCommitHits.get(user.id) ?? []).filter(
      (t) => t > now - 60_000,
    )
    if (recent.length >= 10)
      return Response.json(
        { error: "Too many vault commits; try again shortly", code: "rate_limited" },
        { status: 429, headers: { "cache-control": "no-store" } },
      )
    vaultCommitHits.set(user.id, [...recent, now])
    const pluginId = decodeURIComponent(vaultCommit[1] ?? "")
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .catch((err) => {
        if (err instanceof HttpError) throw err
        throw new HttpError(400, "Invalid JSON body", "invalid_json")
      })
      .then(async (raw: unknown) => {
        // Check again after reading the body, immediately before the atomic
        // write. A replacement install cannot inherit another window's review.
        const handle = req.headers.get("x-open-bot-desktop-handle")
        if (handle !== null) {
          const lease = sessionHash && leaseFor(handle, { userId: user.id, sessionHash }).lease
          if (!lease || lease.binding.pluginId !== pluginId)
            throw new HttpError(403, "Desktop window no longer authorized", "unavailable")
        }
        const input = parseVaultCommitRequest(raw)
        const { row, receipt } = commitPluginVaultAtomic(
          db,
          user.id,
          pluginId,
          input,
        )
        const manifest = row.manifest as PluginManifest
        let vaultDeferred = false
        let vaultSyncNote: string | null = null
        try {
          await reapplyPluginConfig(db, user, row)
        } catch (error) {
          vaultDeferred =
            error instanceof Error && error.message.includes("deferred")
          vaultSyncNote =
            error instanceof Error ? error.message : "config sync failed"
        }
        void dispatchPluginLifecycle(
          db,
          user.id,
          "plugin.configChanged",
          pluginId,
        )
        if (manifest.dashboard?.pages) {
          schedulePluginPageRestart(db, user.id, row, hub)
        }
        return Response.json(
          {
            ...receipt,
            ...(vaultSyncNote
              ? {
                  configSync: vaultDeferred
                    ? "deferred — desktop asleep; the file syncs when the desktop starts"
                    : `pending — ${vaultSyncNote}; the file syncs when the desktop next comes up`,
                }
              : {}),
          },
          { status: 200, headers: { "cache-control": "no-store" } },
        )
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError)
          return Response.json(
            { error: error.message, code: error.code },
            { status: error.status, headers: { "cache-control": "no-store" } },
          )
        return Response.json(
          { error: "vault commit failed", code: "internal" },
          { status: 500, headers: { "cache-control": "no-store" } },
        )
      })
  }

  // Plugin vault: the agent token fills or clears the key vault slugs its own
  // manifest declares via permissions.vaultCreate; the dashboard may also fill
  // custom permissions.vaultRead slugs — shared provider slugs always stay on
  // the Keys tab so its chat re-push keeps running. Values are write-only —
  // no route ever returns them.
  const vault = path.match(/^\/api\/plugins\/installed\/([^/]+)\/vault$/)
  if (vault) {
    keepAlive()
    const pluginId = decodeURIComponent(vault[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    const manifest = row.manifest as PluginManifest
    const creatable = manifest.permissions?.vaultCreate ?? []
    const readable = agent
      ? []
      : (manifest.permissions?.vaultRead ?? []).filter(
          (slug) => !creatable.includes(slug),
        )
    if (req.method === "GET") {
      if (agent) {
        return json({
          slugs: creatable.map((slug) => ({
            slug,
            ...(manifest.configuration && {revision:writerVersion(db,user.id,pluginId,slug)}),
            hasKey: (db.getUserKey(user.id, slug)?.apiKey ?? "") !== "",
          })),
        })
      }
      return json({
        slugs: [...creatable, ...readable].map((slug) => {
          const key = db.getUserKey(user.id, slug)
          return {
            slug,
            ...(manifest.configuration && {revision:writerVersion(db,user.id,pluginId,slug)}),
            hasKey: (key?.apiKey ?? "") !== "",
            access: creatable.includes(slug)
              ? ("create" as const)
              : ("read" as const),
            shared: Boolean(keyVaultSpecById(slug)),
            accountId: key?.accountId ?? "",
            baseUrl: key?.baseUrl ?? "",
          }
        }),
      })
    }
    if (req.method !== "POST") return json({ error: "not found" }, 404)
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then(async (body: Record<string, unknown>) => {
        const slug = typeof body.slug === "string" ? body.slug.trim() : ""
        if (keyVaultSpecById(slug)) {
          return json(
            {
              error: `${slug} is a shared provider key — manage it on the Config page Keys tab`,
            },
            400,
          )
        }
        if (!creatable.includes(slug) && !readable.includes(slug)) {
          const declared = [...creatable, ...readable]
          return json(
            {
              error: `slug must be one of the plugin's declared vault keys${
                declared.length > 0 ? ` (${declared.join(", ")})` : ""
              }`,
            },
            400,
          )
        }
        const value =
          body.value && typeof body.value === "object"
            ? (body.value as Record<string, unknown>)
            : {}
        // A field present in the payload is set verbatim (empty clears it, so
        // `ob-plugin vault ID SLUG=` still clears); a field left out keeps the
        // stored value — the dashboard saves metadata without re-typing the
        // secret it never saw.
        const current = db.getUserKey(user.id, slug)
        if(manifest.configuration && (!row.enabled || body.revision!==writerVersion(db,user.id,pluginId,slug)))
          return json({error:"Vault changed. Reload before saving.",code:"stale_revision"},409)
        if(agent && manifest.configuration?.bindings?.includes(slug))
          return json({error:"Use protected binding entry",code:"owner_required"},403)
        const incomingKey =
          typeof value.apiKey === "string" ? value.apiKey.trim() : undefined
        if (
          isStructuredVaultValue(current?.apiKey) &&
          incomingKey !== undefined &&
          incomingKey !== ""
        ) {
          return json(
            {
              error: `Vault slot "${slug}" holds structured bindings; use the native vault form to append a binding or clear explicitly with an empty value`,
              code: "vault_format_conflict",
            },
            409,
          )
        }
        const apiKey =
          incomingKey !== undefined ? incomingKey : (current?.apiKey ?? "")
        if (apiKey.length > 4096) {
          return json({ error: "apiKey is too long" }, 400)
        }
        const accountId =
          typeof value.accountId === "string"
            ? value.accountId.trim()
            : (current?.accountId ?? "")
        const baseUrl =
          typeof value.baseUrl === "string"
            ? value.baseUrl.trim()
            : (current?.baseUrl ?? "")
        if(manifest.configuration && current?.apiKey===apiKey && current.accountId===accountId && current.baseUrl===baseUrl)
          return json({ok:true,slug,revision:body.revision})
        db.setUserKey(user.id, slug, {
          apiKey,
          accountId,
          gatewayId: "",
          gatewayToken: "",
          gatewaySlug: "",
          baseUrl,
        })
        // Return the revision of this exact write, before any asynchronous sync.
        const savedRevision = manifest.configuration
          ? writerVersion(db, user.id, pluginId, slug)
          : undefined
        let vaultDeferred = false
        let vaultSyncNote: string | null = null
        try {
          await reapplyPluginConfig(db, user, row)
        } catch (error) {
          // The key is already saved in the vault; reapplyPluginConfig marked
          // the sync pending either way. Never fail (or hang) the write on a
          // stalled desktop — the pending queue flushes at the next
          // desktop-up.
          vaultDeferred =
            error instanceof Error && error.message.includes("deferred")
          vaultSyncNote =
            error instanceof Error ? error.message : "config sync failed"
        }
        if (manifest.dashboard?.pages) {
          schedulePluginPageRestart(db, user.id, row, hub)
        }
        return json({
          ok: true,
          slug,
          revision: savedRevision,
          ...(vaultSyncNote
            ? {
                configSync: vaultDeferred
                  ? "deferred — desktop asleep; the file syncs when the desktop starts"
                  : `pending — ${vaultSyncNote}; the file syncs when the desktop next comes up`,
              }
            : {}),
        })
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  // Plugin webhook surface: the public /hooks/<userId>/<pluginId>/ URL plus
  // the optional secret that makes callers authenticate. The agent token
  // manages it alongside the dashboard and may read the raw secret (same
  // trust level as ob-api-key); the browser only ever learns whether a
  // secret is set. GET reports state; POST sets or clears (empty string)
  // the secret.
  const webhookRoute = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/webhook$/,
  )
  if (webhookRoute) {
    const pluginId = decodeURIComponent(webhookRoute[1] ?? "")
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "not found" }, 404)
    const manifest = row.manifest as PluginManifest
    if (!publicPagesEnabled(manifest)) {
      if (req.method === "GET") return json({ enabled: false })
      return json({ error: "this plugin has no webhook surface" }, 400)
    }
    if (req.method === "GET") {
      const hookPath = `/hooks/${user.id}/${pluginId}/`
      const origin = agent ? instancePublicOrigin(db) : ""
      return json({
        enabled: true,
        secured: Boolean(row.webhookToken),
        path: hookPath,
        ...(agent ? { secret: row.webhookToken ?? null } : {}),
        ...(origin ? { publicUrl: `${origin}${hookPath}` } : {}),
      })
    }
    if (req.method !== "POST") return json({ error: "not found" }, 404)
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then((body: Record<string, unknown>) => {
        if (typeof body.secret !== "string") {
          return json({ error: "secret must be a string" }, 400)
        }
        const secret = body.secret.trim()
        if (secret.length > WEBHOOK_SECRET_MAX_LENGTH) {
          return json(
            { error: `secret is too long (max ${WEBHOOK_SECRET_MAX_LENGTH})` },
            400,
          )
        }
        const updated = db.setInstalledPluginWebhookToken(
          user.id,
          pluginId,
          secret || null,
        )
        return json({
          ok: true,
          secured: Boolean(updated?.webhookToken),
        })
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  // `ob-plugin endpoint <id> --verify` (#416, #417, #403): the public
  // endpoint checked from both sides in one answer — the dashboard build
  // read through the public origin against this control plane's own, then
  // the plugin's first exact public route asked in-process and through the
  // origin. The public request may wake a sleeping desktop and boots the
  // page server, like any hit; the answer carries statuses only, never the
  // secret. Same principals as the page and webhook routes.
  const endpointVerify = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/endpoint\/verify$/,
  )
  if (endpointVerify && req.method === "GET") {
    keepAlive()
    const pluginId = decodeURIComponent(endpointVerify[1] ?? "")
    const diagnostic = (body: unknown, status = 200) =>
      Response.json(body, { status, headers: { "cache-control": "private, no-store" } })
    const row = db.installedPlugin(user.id, pluginId)
    // Not the generic "not found": an older control plane answers that to
    // this path, and the CLI tells the two apart by it.
    if (!row) return diagnostic({ error: `${pluginId} is not installed` }, 404)
    if (!publicPagesEnabled(row.manifest as PluginManifest)) {
      return diagnostic({ error: "this plugin has no webhook surface" }, 400)
    }
    return verifyPluginEndpoint({
      db,
      row,
      publicOrigin: normalizePublicOrigin(instancePublicOrigin(db)) ?? "",
    }).then(diagnostic)
  }

  const reviewPoll = path === "/api/plugins/review" && req.method === "GET"
  if (reviewPoll) {
    const id = url.searchParams.get("id")?.trim() ?? ""
    const version = url.searchParams.get("version")?.trim() ?? ""
    if (!id || !version) {
      return json({ error: "id and version are required" }, 400)
    }
    const query = new URLSearchParams({ version })
    return marketplace(
      db,
      `/api/plugins/${encodeURIComponent(id)}/review?${query}`,
    ).then(async (response) => json(await response.json()))
  }

  // Cookie-only human management of `in_progress` Plugin Guard issues.
  // Never callable with an agent bearer token (Invariant #6).
  const guardActiveRoute = path.match(/^\/api\/plugins\/([^/]+)\/guard\/active$/)
  if (guardActiveRoute && req.method === "GET") {
    if (agent || req.headers.has("authorization") || user.disabled)
      return json({ error: "forbidden" }, 403)
    let pluginId: string
    try {
      pluginId = decodeURIComponent(guardActiveRoute[1] ?? "")
    } catch {
      return json({ error: "invalid plugin id" }, 400)
    }
    if (!PLUGIN_ID_PATTERN.test(pluginId))
      return json({ error: "invalid plugin id" }, 400)
    const ownerKey = userMarketKey(db, user.id)
    if (!ownerKey)
      return json({ error: "Marketplace account key required" }, 403)
    return marketplace(
      db,
      `/api/plugins/${encodeURIComponent(pluginId)}/issues?status=in_progress`,
      {},
      ownerKey,
    )
      .then(async (response) => {
        const data = (await response.json().catch(() => ({}))) as {
          issues?: {
            id: string
            kind: string
            title: string
            detail: string
            hits: number
            note?: string | null
            created_at?: number
            last_seen_at?: number
          }[]
        }
        const remote = Array.isArray(data.issues) ? data.issues : []
        const localAll = listGuardActive(db, user.id)
        const localForPlugin = localAll.filter(
          (entry) => entry.pluginId === pluginId,
        )
        // Only prune missing local links when the remote list was not truncated at LIMIT 20.
        if (remote.length < 20) {
          const remoteIds = new Set(remote.map((item) => item.id))
          const staleIds = localForPlugin
            .filter((entry) => !remoteIds.has(entry.issueId))
            .map((entry) => entry.issueId)
          if (staleIds.length) removeGuardActive(db, user.id, staleIds)
        }
        const byId = new Map(localForPlugin.map((entry) => [entry.issueId, entry]))
        const issues = remote.map((item) => {
          const link = byId.get(item.id)
          return {
            id: item.id,
            kind: item.kind,
            title: item.title,
            detail: item.detail,
            hits: item.hits,
            note: item.note ?? null,
            createdAt: item.created_at ?? null,
            lastSeenAt: item.last_seen_at ?? null,
            threadId: link?.threadId ?? null,
            threadDeleted: Boolean(link?.threadDeleted),
            mode: link?.mode ?? null,
          }
        })
        return Response.json(
          { issues },
          { status: 200, headers: { "cache-control": "no-store" } },
        )
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError) throw error
        return json({ error: "Failed to load active guard issues" }, 502)
      })
  }

  const compatTestRoute = path.match(
    /^\/api\/plugins\/installed\/([^/]+)\/compat-test$/,
  )
  if (compatTestRoute && req.method === "POST") {
    if (
      agent ||
      req.headers.has("authorization") ||
      user.disabled ||
      !isSameOriginDashboard(req, url)
    ) {
      return json({ error: "session required" }, 403)
    }
    let pluginId: string
    try {
      pluginId = decodeURIComponent(compatTestRoute[1] ?? "")
    } catch {
      return json({ error: "invalid path parameter" }, 400)
    }
    if (!PLUGIN_ID_PATTERN.test(pluginId)) {
      return json({ error: "invalid plugin id" }, 400)
    }
    const row = db.installedPlugin(user.id, pluginId)
    if (!row) return json({ error: "plugin not installed" }, 404)
    keepAlive()
    return runPluginCompatTest(db, user.id, row, hub)
      .then((compatTest) => json({ ok: compatTest.ok, compatTest }))
      .catch((error: unknown) => {
        if (error instanceof HttpError) {
          return json(
            { error: error.message, code: error.code },
            error.status,
          )
        }
        return json({ error: "compatibility test failed" }, 502)
      })
  }

  const guardIssueRoute = path.match(
    /^\/api\/plugins\/([^/]+)\/guard\/issues\/([^/]+)$/,
  )
  if (guardIssueRoute && req.method === "POST") {
    if (agent || req.headers.has("authorization") || user.disabled)
      return json({ error: "forbidden" }, 403)
    if (
      req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/json" ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      return json({ error: "forbidden" }, 403)
    let pluginId: string
    let issueId: string
    try {
      pluginId = decodeURIComponent(guardIssueRoute[1] ?? "")
      issueId = decodeURIComponent(guardIssueRoute[2] ?? "")
    } catch {
      return json({ error: "invalid path parameter" }, 400)
    }
    if (!PLUGIN_ID_PATTERN.test(pluginId))
      return json({ error: "invalid plugin id" }, 400)
    if (!/^[a-f0-9-]{36}$/.test(issueId))
      return json({ error: "invalid issue id" }, 400)
    const ownerKey = userMarketKey(db, user.id)
    if (!ownerKey)
      return json({ error: "Marketplace account key required" }, 403)
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then(async (body: Record<string, unknown>) => {
        const action = body?.action
        const decisionMap = {
          reopen: "Reopen",
          wontfix: "Won't fix",
          resolve: "Resolve",
        } as const
        if (
          typeof action !== "string" ||
          !(action in decisionMap)
        )
          return json(
            { error: "action must be reopen, wontfix, or resolve" },
            400,
          )
        const note =
          typeof body.note === "string" && body.note.trim()
            ? redactSecrets(body.note.trim()).slice(0, 2000)
            : undefined
        const decision = decisionMap[action as keyof typeof decisionMap]
        const response = await marketplace(
          db,
          `/api/plugins/${encodeURIComponent(pluginId)}/issues`,
          {
            method: "POST",
            json: {
              id: issueId,
              decision,
              ...(note ? { note } : {}),
            },
          },
          ownerKey,
        )
        const result = (await response.json().catch(() => ({}))) as Record<
          string,
          unknown
        >
        removeGuardActive(db, user.id, [issueId])
        hub.emit(user.id, { type: "cron.changed" })
        return json({ ok: true, ...result })
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError) {
          if (error.status === 409) removeGuardActive(db, user.id, [issueId])
          throw error
        }
        return json({ error: "invalid json" }, 400)
      })
  }

  if (path === "/api/plugins/publish" && req.method === "POST") {
    keepAlive()
    return readBoundedJson(req, PLUGIN_MANIFEST_BODY_MAX)
      .catch((error: unknown) => {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, "invalid json", "invalid_json")
      })
      .then(async (body: Record<string, unknown>) => {
        const manifest = parsePublishBody(body)
        let creatorId: string | undefined
        if (agent) {
          const source = await approvedSource(
            db,
            user.id,
            String(body.path ?? ""),
          )
          requireCreatorConfiguration(source)
          await verifyReviewTag(source, manifest)
          creatorId = source.creatorId
        }
        // Ride the publishing user's marketplace account key when one is
        // stored: the marketplace stamps listing ownership on first publish,
        // so instance-token publishes used to create ownerless plugins no
        // account could ever claim (blocking paid listings + account
        // republishes). Falls back to the instance token as before.
        const response = await marketplace(
          db,
          "/api/publish",
          {
            method: "POST",
            json: { manifest },
          },
          userMarketKey(db, user.id),
        )
        const payload = (await response.json().catch(() => ({}))) as Record<
          string,
          unknown
        >
        const guardJobId = ensureGuardCron(db, user, manifest)
        const resolvedIssues = await resolveGuardActiveOnPublish(
          db,
          user.id,
          manifest,
          {
            agent: Boolean(agent),
            creatorId,
            resolves: agent ? undefined : body.resolves,
          },
        )
        const reviewQuery = new URLSearchParams({
          id: manifest.id,
          version: manifest.version,
        })
        return json({
          ok: true,
          pluginId: manifest.id,
          version: manifest.version,
          marketplace: payload,
          guardCronId: guardJobId,
          ...(resolvedIssues.length ? { resolvedIssues } : {}),
          review: {
            poll: `/api/plugins/review?${reviewQuery}`,
          },
        })
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError) throw error
        return json(
          { error: error instanceof Error ? error.message : "publish failed" },
          500,
        )
      })
  }

  if (path === "/api/plugins/validate" && req.method === "POST") {
    return (async (): Promise<Response> => {
      // Only the body's own reading answers "invalid json": a failure
      // further down is a fault, and keeps its own words.
      let body: unknown = null
      try {
        body = await readBoundedJson(req, PLUGIN_MANIFEST_BODY_MAX)
      } catch (error) {
        if (error instanceof HttpError) throw error
        body = null
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        return json({ error: "invalid json" }, 400)
      const request = body as Record<string, unknown>
      const result = parsePluginManifest(
        JSON.stringify(request.manifest ?? {}),
        request.purpose === "author" ? "author" : "install",
      )
      if (!result.ok) {
        return json({ ok: false, issues: result.issues }, 400)
      }
      if (request.creator === true) {
        const issues = configurationIssues(result.manifest, request.guide, request.directive)
        if (issues.length) return json({ ok: false, issues }, 400)
      }
      const permissions = pluginPermissionSummary(result.manifest)
      // A request without `vendored` is answered as it always was.
      if (request.vendored === undefined) return json({ ok: true, permissions })
      const requested = parseVendoredRequests(request.vendored, result.manifest)
      if (typeof requested === "string") return json({ error: requested }, 400)
      // Each declaration costs a registry round trip, and the request can
      // outlast the listener's idle limit.
      keepAlive()
      // Each proof streams registry tarballs: the account's place is taken
      // for as long as the check runs, and given back however it ends. A
      // caller that goes away ends its own check.
      const busy =
        requested.length > 0 ? refuseBusyVendoredRequest(user.id) : null
      if (busy) throw busy
      try {
        const vendored = await verifyVendoredRequests(
          requested,
          globalThis.fetch,
          req.signal,
        )
        if (request.includeApprovals === true) {
          const groups = new Map<string, typeof vendored>()
          for (const file of vendored) {
            if (file.state !== "verified") continue
            const key = new URLSearchParams({
              name: file.name,
              version: file.version,
            }).toString()
            groups.set(key, [...(groups.get(key) ?? []), file])
          }
          const signal = AbortSignal.any([
            req.signal,
            AbortSignal.timeout(5000),
          ])
          for (const [query, files] of groups) {
            let entries:
              | { path: string; sha256: string; status: string }[]
              | undefined
            try {
              if (!signal.aborted) {
                const res = await marketplace(
                  db,
                  `/api/vendored?${query}`,
                  { signal },
                  userMarketKey(db, user.id),
                )
                const data = (await res.json()) as { files: typeof entries }
                if (Array.isArray(data.files)) entries = data.files
              }
            } catch {
              // The npm proof still stands. Approval remains unknown.
            }
            for (const file of files) {
              const match = entries?.find((row) => row?.path === file.path)
              let approval = entries ? "unreviewed" : "unknown"
              if (match)
                approval =
                  match.sha256 === file.sha256 ? match.status : "mismatch"
              Object.assign(file, { approval })
            }
          }
        }
        return json({ ok: true, permissions, vendored })
      } finally {
        if (requested.length > 0) releaseVendoredRequest(user.id)
      }
    })()
  }

  if (path === "/api/plugins/notice" && req.method === "POST") {
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then((body: Record<string, unknown>) => {
        const pluginId = String(body.pluginId ?? "").trim()
        const title = String(body.title ?? "").trim()
        const text = String(body.body ?? "").trim()
        if (!pluginId || !title) {
          return json({ error: "pluginId and title are required" }, 400)
        }
        if (title.length > 120) {
          return json({ error: "title is too long (max 120)" }, 400)
        }
        if (text.length > 500) {
          return json({ error: "body is too long (max 500)" }, 400)
        }
        const installed = db.installedPlugin(user.id, pluginId)
        if (!installed) return json({ error: "plugin is not installed" }, 404)
        if (!installed.enabled)
          return json({ error: "plugin is disabled" }, 409)
        const manifest = installed.manifest as PluginManifest
        if (!manifest.permissions?.notifications) {
          return json(
            { error: "plugin does not declare permissions.notifications" },
            403,
          )
        }
        const { command, tag, progress } = body
        if (command !== undefined) {
          const target = manifest.dashboard?.commands?.find(
            (c) => c.id === command,
          )
          const action = manifest.dashboard?.actions?.find(
            (a) => a.id === target?.action,
          )
          if (
            !target ||
            (!target.tab && !action) ||
            action?.context?.includes("thread")
          )
            return json(
              {
                error:
                  "Choose an app command that works without a conversation",
              },
              400,
            )
        }
        if (
          tag !== undefined &&
          (typeof tag !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tag))
        )
          return json({ error: "Invalid notification tag" }, 400)
        if (
          progress !== undefined &&
          (typeof progress !== "number" ||
            !Number.isInteger(progress) ||
            progress < 0 ||
            progress > 100)
        )
          return json(
            { error: "Progress must be a whole percentage (0–100)" },
            400,
          )
        if (!recentLimiter(noticeLog, `${user.id}:${pluginId}`, 30)) {
          return json(
            { error: "too many notices from this plugin, try again later" },
            429,
          )
        }
        hub.emit(user.id, {
          type: "plugin.notice",
          properties: {
            pluginId,
            name: typeof manifest.name === "string" ? manifest.name : pluginId,
            title: title.slice(0, 120),
            body: text.slice(0, 500),
            ...(command !== undefined && { command, installId: installed.id }),
            ...(tag !== undefined && { tag }),
            ...(progress !== undefined && { progress }),
          },
        })
        return json({ ok: true })
      })
      .catch((err) => {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid json" }, 400)
      })
  }

  if (path === "/api/plugins/issue" && req.method === "POST") {
    return readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
      .then(async (body: Record<string, unknown>) => {
        const pluginId = String(body.pluginId ?? "").trim()
        const title = String(body.title ?? "").trim()
        const text = String(body.body ?? "").trim()
        if (!pluginId || !title) {
          return json({ error: "pluginId and title are required" }, 400)
        }
        if (!issueAllowed(user.id)) {
          return json({ error: "too many issues filed, try again later" }, 429)
        }
        const repo = await resolvePluginRepo(db, user.id, pluginId)
        if (!repo) return json({ error: "plugin has no GitHub repo" }, 400)
        const issue = await createIssue(
          repo,
          title.slice(0, 120),
          text.slice(0, 4000) || "(no details)",
        )
        return json(issue)
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError) throw error
        return json(
          { error: error instanceof Error ? error.message : "issue failed" },
          500,
        )
      })
  }

  if (path === "/api/plugins" && req.method === "GET")
    return json(
      { error: "use /api/plugins/installed or /api/plugins/market" },
      404,
    )

  return null
}
