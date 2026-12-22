import type { Db, InstalledPlugin, User } from "@open-bot/db"
import {
  configIsSecret,
  needsMessageConsent,
  PLUGIN_ID_PATTERN,
  type PluginManifest,
  type PluginStackManifest,
  parseStackAppPage,
  parseStackTour,
  pluginPermissionSummary,
  validateConfigValue,
  validatePluginStackAgainstManifests,
} from "@open-bot/plugin-kit"
import {
  keyOf,
  pluginTourPage,
  type Tour,
} from "../../../packages/plugin-kit/src/tours"
import { validTourTargets } from "../../../packages/plugin-kit/src/plugin-tour-targets"
import { marketplaceUrl } from "./env"
import { HttpError } from "./http-error"
import {
  conflicts,
  dependencyOrder,
  installedGraph,
  isWorkerInstall,
  refusal,
} from "./plugin-dependencies"
import { packHold, packRefusal } from "./pack-state"
import { sha256 } from "./passwords"
import {
  fetchDetail,
  handlePlugins,
  licenseFor,
  type MarketDetail,
  marketReview,
  marketplace,
  marketplaceConfigured,
  pluginInstallPolicy,
  userMarketKey,
  validateDashboardLayout,
} from "./plugins"
import {
  applyPluginUninstall,
  assertPluginCompatible,
  setPluginEnabled,
} from "./plugins-apply"

export type SavedStack = {
  id: string
  manifest: PluginStackManifest
  source: "authored" | "imported"
  createdAt: number
  updatedAt: number
  publishedVersion?: string
}

export type InstalledStack = {
  id: string
  source: "local" | "marketplace" | "imported"
  installedVersion: string
  installedAt: number
  updatedAt: number
  manifest: PluginStackManifest
  selectedPlugins: string[]
  originatedPlugins: string[]
  parsedTours: Tour[]
}

export type StackMemberPreviewStatus =
  | "install"
  | "enable"
  | "already_installed"
  | "team_managed"
  | "unreviewed"
  | "needs_purchase"
  | "needs_market_key"
  | "blocked"

export type StackMemberPreview = {
  pluginId: string
  name: string | null
  requestedVersion: string | null
  resolvedVersion: string | null
  installedVersion: string | null
  optional: boolean
  role: string | null
  status: StackMemberPreviewStatus
  unreviewed: boolean
  needsMessageConsent: boolean
  securityStatus: string | null
  priceCents: number | null
  checkoutUrl: string | null
  permissions: string[]
  setupCommands: string[]
  defaultSettings: Record<string, string>
  reviewDigest: string | null
  trust: MarketDetail["trust"] | null
  error?: string
}

export type StackInstallPreview = {
  stack: {
    id: string
    name: string
    version: string
    description: string
    author: string
    icon: string | null
    workflowGuide: string | null
    layoutFolder: string | null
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

export type StackInstallStepState =
  | "pending"
  | "skipped"
  | "running"
  | "completed"
  | "failed"
  | "blocked"

export type StackInstallStep = {
  pluginId: string
  name: string | null
  version: string | null
  state: StackInstallStepState
  originated: boolean
  error?: string
}

export type StackInstallReceipt = {
  id: string
  fingerprint?: string
  stackId: string
  source: "local" | "marketplace" | "imported"
  epoch: string
  state: "running" | "completed" | "partial" | "failed" | "unknown"
  startedAt: number
  updatedAt: number
  steps: StackInstallStep[]
  error?: string
  installedStack?: InstalledStack
  configPending?: { pluginId: string; name: string; missingKeys: string[] }[]
}

export type StackDeps = {
  fetchPluginDetail?: (
    db: Db,
    pluginId: string,
    version?: string,
    tokenOverride?: string,
  ) => Promise<MarketDetail>
  marketplaceCall?: (
    db: Db,
    path: string,
    init?: RequestInit & { json?: unknown },
    keyOverride?: string | null,
  ) => Promise<Response>
  checkLicense?: (
    db: Db,
    pluginId: string,
    userId: string,
  ) => Promise<{ paid: boolean; licensed: boolean; priceCents: number | null }>
  installOnePlugin?: (args: {
    db: Db
    user: User
    hub: HubLike
    agent: boolean
    detail: MarketDetail
    reviewDigest: string
    confirm: boolean
    allowUnreviewed: boolean
    settings?: Record<string, string>
  }) => Promise<{ ok: true; plugin: InstalledPlugin } | { ok: false; error: string }>
  enableOnePlugin?: (
    db: Db,
    user: User,
    row: InstalledPlugin,
  ) => Promise<void>
  uninstallOnePlugin?: (
    db: Db,
    user: User,
    row: InstalledPlugin,
  ) => Promise<unknown>
  recordMarketplaceInstall?: (db: Db, stackId: string) => Promise<void>
}

export type HubLike = {
  emit: (
    userId: string,
    event: { type: string; properties?: unknown },
  ) => void
}

const MAX_SAVED_STACKS = 64
const MAX_INSTALLED_STACKS = 64
const MAX_RECEIPTS = 24
const RECEIPT_EPOCH = crypto.randomUUID()
const activeInstalls = new WeakMap<Db, Map<string, string>>()

const savedKey = (userId: string) => `plugin_stacks:${userId}`
const installedKey = (userId: string) => `plugin_stack_installs:${userId}`
const receiptsKey = (userId: string) => `plugin_stack_receipts:${userId}`

function readJson<T>(db: Db, key: string, fallback: T): T {
  const raw = db.getSetting(key)
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function activeMapFor(db: Db): Map<string, string> {
  let map = activeInstalls.get(db)
  if (!map) {
    map = new Map()
    activeInstalls.set(db, map)
  }
  return map
}

function markTourKeysSeen(db: Db, userId: string, keys: string[]): string[] {
  if (keys.length === 0) return []
  const storageKey = `tour:${userId}`
  const state = readJson<{
    auto: boolean
    progress: Record<string, unknown>
    seen: string[]
  }>(db, storageKey, { auto: true, progress: {}, seen: [] })
  const seen = new Set(state.seen ?? [])
  const added: string[] = []
  for (const k of keys) {
    if (!seen.has(k)) {
      seen.add(k)
      added.push(k)
    }
  }
  if (added.length > 0) {
    state.seen = [...seen].slice(-500)
    db.setSetting(storageKey, JSON.stringify(state))
  }
  return added
}

function unmarkTourKeysSeen(db: Db, userId: string, keys: string[]): void {
  if (keys.length === 0) return
  const storageKey = `tour:${userId}`
  const state = readJson<{
    auto: boolean
    progress: Record<string, unknown>
    seen: string[]
  }>(db, storageKey, { auto: true, progress: {}, seen: [] })
  const drop = new Set(keys)
  state.seen = (state.seen ?? []).filter((k) => !drop.has(k))
  db.setSetting(storageKey, JSON.stringify(state))
}

export function readSavedStacks(db: Db, userId: string): SavedStack[] {
  return readJson<SavedStack[]>(db, savedKey(userId), [])
}

export function writeSavedStacks(
  db: Db,
  userId: string,
  stacks: SavedStack[],
): void {
  db.setSetting(savedKey(userId), JSON.stringify(stacks.slice(-MAX_SAVED_STACKS)))
}

export function readInstalledStacks(db: Db, userId: string): InstalledStack[] {
  return readJson<InstalledStack[]>(db, installedKey(userId), [])
}

export function writeInstalledStacks(
  db: Db,
  userId: string,
  stacks: InstalledStack[],
): void {
  db.setSetting(
    installedKey(userId),
    JSON.stringify(stacks.slice(-MAX_INSTALLED_STACKS)),
  )
}

export function readStackReceipts(
  db: Db,
  userId: string,
): StackInstallReceipt[] {
  return readJson<StackInstallReceipt[]>(db, receiptsKey(userId), [])
}

function saveStackReceipt(
  db: Db,
  userId: string,
  receipt: StackInstallReceipt,
): void {
  const rows = readStackReceipts(db, userId).filter((r) => r.id !== receipt.id)
  rows.push(receipt)
  db.setSetting(receiptsKey(userId), JSON.stringify(rows.slice(-MAX_RECEIPTS)))
}

export function publicStackReceipt(
  receipt: StackInstallReceipt,
): Omit<StackInstallReceipt, "fingerprint" | "epoch"> {
  const { fingerprint: _, epoch: __, ...rest } = receipt
  return rest
}

export function getStackReceipt(
  db: Db,
  userId: string,
  id: string,
): StackInstallReceipt | null {
  const receipt = readStackReceipts(db, userId).find((r) => r.id === id)
  if (!receipt) return null
  if (receipt.state === "running" && receipt.epoch !== RECEIPT_EPOCH) {
    receipt.state = "unknown"
    receipt.error =
      "control plane restarted during stack installation; inspect installed plugins before retrying"
    saveStackReceipt(db, userId, receipt)
  }
  return receipt
}

export function stackDriftStatus(db: Db, userId: string, stack: InstalledStack) {
  const installed = installedGraph(db.installedPlugins(userId))
  const missingPlugins: string[] = []
  const disabledPlugins: string[] = []
  for (const pid of stack.selectedPlugins) {
    const row = installed.get(pid)
    if (!row) missingPlugins.push(pid)
    else if (!row.enabled) disabledPlugins.push(pid)
  }
  const status =
    missingPlugins.length === stack.selectedPlugins.length
      ? "missing"
      : missingPlugins.length > 0 || disabledPlugins.length > 0
        ? "partial"
        : "ready"
  return { status, missingPlugins, disabledPlugins }
}

/**
 * Resolve all member plugin manifests from installed plugins or Marketplace
 * so a stack can be validated before saving or publishing.
 */
export async function resolveStackManifests(
  db: Db,
  userId: string,
  stack: PluginStackManifest,
  deps: StackDeps = {},
): Promise<{
  details: Map<string, MarketDetail>
  manifests: Map<string, Pick<PluginManifest, "id" | "configs" | "dashboard">>
  missing: string[]
}> {
  const fetchPluginDetail = deps.fetchPluginDetail ?? fetchDetail
  const details = new Map<string, MarketDetail>()
  const manifests = new Map<
    string,
    Pick<PluginManifest, "id" | "configs" | "dashboard">
  >()
  const missing: string[] = []
  const token = userMarketKey(db, userId) ?? undefined

  for (const ref of stack.plugins) {
    try {
      const detail = await fetchPluginDetail(db, ref.pluginId, ref.version, token)
      details.set(ref.pluginId, detail)
      manifests.set(ref.pluginId, detail.manifest)
    } catch {
      const local = db.installedPlugin(userId, ref.pluginId)
      if (
        local &&
        local.source === "marketplace" &&
        (!ref.version || local.version === ref.version)
      ) {
        manifests.set(ref.pluginId, local.manifest as PluginManifest)
      } else {
        missing.push(ref.pluginId)
      }
    }
  }
  return { details, manifests, missing }
}

export async function previewStackInstall(
  db: Db,
  user: User,
  stack: PluginStackManifest,
  deps: StackDeps = {},
): Promise<{
  preview: StackInstallPreview
  details: Map<string, MarketDetail>
  parsedTours: Tour[]
}> {
  const fetchPluginDetail = deps.fetchPluginDetail ?? fetchDetail
  const checkLicense = deps.checkLicense ?? licenseFor
  const currentPolicy = pluginInstallPolicy(db)
  const token = userMarketKey(db, user.id) ?? undefined
  const members: StackMemberPreview[] = []
  const details = new Map<string, MarketDetail>()
  const manifests = new Map<string, PluginManifest>()
  const permSet = new Set<string>()
  const setupList: { pluginId: string; command: string }[] = []

  for (const ref of stack.plugins) {
    const installed = db.installedPlugin(user.id, ref.pluginId)
    const hold = packHold(db, user.id, ref.pluginId)
    // An install a removed pack left behind can neither be enabled nor
    // replaced in place (pack-state.ts), so the stack says so instead of
    // skipping it as the team's or offering to switch it on.
    const released =
      hold === "released" ? packRefusal(ref.pluginId, hold).message : undefined
    let detail: MarketDetail | null = null
    let fetchError: string | undefined
    try {
      detail = await fetchPluginDetail(db, ref.pluginId, ref.version, token)
    } catch (err) {
      fetchError = err instanceof Error ? err.message : "plugin not found"
    }

    if (!detail) {
      if (hold === "held") {
        if (installed) manifests.set(ref.pluginId, installed.manifest as PluginManifest)
        members.push({
          pluginId: ref.pluginId,
          name: (installed?.manifest as PluginManifest | undefined)?.name ?? ref.pluginId,
          requestedVersion: ref.version ?? null,
          resolvedVersion: installed?.version ?? null,
          installedVersion: installed?.version ?? null,
          optional: Boolean(ref.optional),
          role: ref.role ?? null,
          status: "team_managed",
          unreviewed: false,
          needsMessageConsent: false,
          securityStatus: null,
          priceCents: null,
          checkoutUrl: null,
          permissions: [],
          setupCommands: [],
          defaultSettings: {},
          reviewDigest: null,
          trust: null,
        })
      } else if (
        !released &&
        installed &&
        installed.source === "marketplace" &&
        (!ref.version || installed.version === ref.version)
      ) {
        manifests.set(ref.pluginId, installed.manifest as PluginManifest)
        members.push({
          pluginId: ref.pluginId,
          name: (installed.manifest as PluginManifest).name ?? ref.pluginId,
          requestedVersion: ref.version ?? null,
          resolvedVersion: installed.version,
          installedVersion: installed.version,
          optional: Boolean(ref.optional),
          role: ref.role ?? null,
          status: installed.enabled ? "already_installed" : "enable",
          unreviewed: false,
          needsMessageConsent: false,
          securityStatus: null,
          priceCents: null,
          checkoutUrl: null,
          permissions: [],
          setupCommands: [],
          defaultSettings: {},
          reviewDigest: null,
          trust: null,
        })
      } else {
        members.push({
          pluginId: ref.pluginId,
          name: (installed?.manifest as PluginManifest | undefined)?.name ?? null,
          requestedVersion: ref.version ?? null,
          resolvedVersion: null,
          installedVersion: installed?.version ?? null,
          optional: Boolean(ref.optional),
          role: ref.role ?? null,
          status: "blocked",
          unreviewed: false,
          needsMessageConsent: false,
          securityStatus: null,
          priceCents: null,
          checkoutUrl: null,
          permissions: [],
          setupCommands: [],
          defaultSettings: {},
          reviewDigest: null,
          trust: null,
          error: released ?? fetchError ?? "plugin unavailable on marketplace",
        })
      }
      continue
    }

    details.set(ref.pluginId, detail)
    manifests.set(ref.pluginId, detail.manifest)
    const rev = marketReview(detail)
    const perms = pluginPermissionSummary(detail.manifest)
    const setups = detail.manifest.setup?.commands ?? []
    const validDefaults: Record<string, string> = {}
    let settingsError: string | undefined
    if (ref.defaultSettings) {
      for (const [k, v] of Object.entries(ref.defaultSettings)) {
        const cfg = detail.manifest.configs?.find((c) => c.key === k)
        if (!cfg || configIsSecret(cfg) || !validateConfigValue(cfg, v).ok) {
          settingsError = `invalid default setting "${k}"`
          break
        }
        validDefaults[k] = v
      }
    }

    let status: StackMemberPreviewStatus = "install"
    let error: string | undefined
    const isUnreviewed = rev.securityStatus === "unreviewed"
    const msgConsent = needsMessageConsent(
      installed?.manifest as PluginManifest | undefined,
      detail.manifest,
    )
    const checkoutUrl =
      (detail.plugin.priceCents ?? 0) > 0 && marketplaceUrl
        ? `${marketplaceUrl}/plugins/${encodeURIComponent(ref.pluginId)}`
        : null

    if (settingsError) {
      status = "blocked"
      error = settingsError
    } else {
      try {
        assertPluginCompatible(detail.manifest)
      } catch (err) {
        status = "blocked"
        error = err instanceof Error ? err.message : "incompatible plugin"
      }
    }

    if (installed && isWorkerInstall(installed)) {
      status = "blocked"
      error = "A Worker occupies this plugin ID"
    } else if (hold === "held") {
      status = "team_managed"
      error = undefined
    } else if (hold === "released") {
      status = "blocked"
      error = released
    } else if (
      installed &&
      installed.source === "marketplace" &&
      (!ref.version || installed.version === ref.version)
    ) {
      status = installed.enabled ? "already_installed" : "enable"
      error = undefined
    } else if (status !== "blocked") {
      if (detail.plugin.status !== "approved" && currentPolicy !== "auto") {
        status = "blocked"
        error = "plugin is not approved on the marketplace"
      } else if (!isUnreviewed && rev.securityStatus !== "pass") {
        status = "blocked"
        error = `security review status is "${rev.securityStatus ?? "pending"}"`
      } else {
        // Check paid entitlement independently of unreviewed status so a paid+unreviewed
        // plugin accurately reports purchase blockers before install begins.
        if ((detail.plugin.priceCents ?? 0) > 0) {
          if (!userMarketKey(db, user.id)) {
            status = "needs_market_key"
            error =
              "link your Marketplace account key in Plugins → Policies to verify purchase"
          } else {
            try {
              const lic = await checkLicense(db, ref.pluginId, user.id)
              if (lic.paid && !lic.licensed) {
                status = "needs_purchase"
                error = "purchase required on the marketplace before installing"
              }
            } catch (err) {
              status = "blocked"
              error =
                err instanceof Error ? err.message : "license check failed"
            }
          }
        }
        if (status === "install" && isUnreviewed) {
          status = "unreviewed"
        }
      }
    }

    const activeInstall = status === "install" || status === "unreviewed"
    if (activeInstall) {
      for (const p of perms) permSet.add(p)
      for (const command of setups)
        setupList.push({ pluginId: ref.pluginId, command })
    }

    members.push({
      pluginId: ref.pluginId,
      name: detail.plugin.name,
      requestedVersion: ref.version ?? null,
      resolvedVersion: detail.manifest.version,
      installedVersion: installed?.version ?? null,
      optional: Boolean(ref.optional),
      role: ref.role ?? null,
      status,
      unreviewed: isUnreviewed && (activeInstall || status === "needs_purchase" || status === "needs_market_key"),
      needsMessageConsent: activeInstall && msgConsent,
      securityStatus: rev.securityStatus,
      priceCents: detail.plugin.priceCents ?? null,
      checkoutUrl,
      permissions: perms,
      setupCommands: setups,
      defaultSettings: validDefaults,
      reviewDigest: rev.reviewDigest,
      trust: detail.trust ?? null,
      ...(error ? { error } : {}),
    })
  }

  const parsedTours: Tour[] = []
  for (const rawTour of stack.tours ?? []) {
    try {
      parsedTours.push(parseStackTour(rawTour, stack.id, manifests))
    } catch {
      // Tour may reference an unavailable optional member; preview still lists it
    }
  }

  const order = dependencyOrder(
    new Map(
      [...manifests].map(([id, manifest]) => [id, { manifest, enabled: true }]),
    ),
  )
  const rank = new Map(order.map((id, index) => [id, index]))
  members.sort(
    (a, b) =>
      (rank.get(a.pluginId) ?? order.length) -
      (rank.get(b.pluginId) ?? order.length),
  )
  const digestPayload = [
    "stack-preview-v2",
    stack.id,
    stack.version,
    stack.layoutFolder ?? null,
    stack.workflowGuide ?? null,
    stack.tours ?? [],
    members.map((m) => [
      m.pluginId,
      m.resolvedVersion,
      m.status,
      m.unreviewed,
      m.needsMessageConsent,
      m.reviewDigest,
      m.securityStatus,
      m.defaultSettings,
    ]),
  ]
  const stackReviewDigest = sha256(JSON.stringify(digestPayload))
  const needsInstall = members.some(
    (m) => m.status === "install" || m.status === "unreviewed",
  )
  const hasUnreviewed = members.some((m) => m.unreviewed)
  const hasMessageConsent = members.some((m) => m.needsMessageConsent)
  const hasPaidUnlicensed = members.some(
    (m) => m.status === "needs_purchase" || m.status === "needs_market_key",
  )
  const hasBlockers = members.some(
    (m) =>
      !m.optional &&
      (m.status === "blocked" ||
        m.status === "needs_purchase" ||
        m.status === "needs_market_key"),
  )

  return {
    preview: {
      stack: {
        id: stack.id,
        name: stack.name,
        version: stack.version,
        description: stack.description,
        author: stack.author,
        icon: stack.icon ?? null,
        workflowGuide: stack.workflowGuide ?? null,
        layoutFolder: stack.layoutFolder ?? null,
        hasTour: (stack.tours?.length ?? 0) > 0,
        tourCount: stack.tours?.length ?? 0,
      },
      policy: currentPolicy,
      stackReviewDigest,
      members,
      aggregatedPermissions: [...permSet],
      aggregatedSetupCommands: setupList,
      hasUnreviewed,
      hasMessageConsent,
      hasPaidUnlicensed,
      hasBlockers,
      requiresConfirmation:
        hasUnreviewed ||
        hasMessageConsent ||
        (needsInstall && currentPolicy === "manual"),
      tours: (stack.tours ?? []).map((t) => ({
        id: `stack.${stack.id}.${t.id}`,
        title: t.title,
        stepCount: t.steps.length,
        trigger: t.trigger,
      })),
    },
    details,
    parsedTours,
  }
}

async function defaultInstallOnePlugin(args: {
  db: Db
  user: User
  hub: HubLike
  agent: boolean
  detail: MarketDetail
  reviewDigest: string
  confirm: boolean
  allowUnreviewed: boolean
  settings?: Record<string, string>
}): Promise<{ ok: true; plugin: InstalledPlugin } | { ok: false; error: string }> {
  const payload: Record<string, unknown> = {
    pluginId: args.detail.plugin.id,
    version: args.detail.manifest.version,
    reviewDigest: args.reviewDigest,
    confirm: args.confirm,
    ...(args.allowUnreviewed ? { allowUnreviewed: true } : {}),
    ...(args.settings && Object.keys(args.settings).length > 0
      ? { settings: args.settings }
      : {}),
  }
  const internalReq = new Request("http://internal/api/plugins/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
  const url = new URL(internalReq.url)
  const res = await handlePlugins(
    internalReq,
    url,
    args.db,
    args.user,
    args.hub,
    undefined,
    args.agent,
  )
  if (!res) return { ok: false, error: "plugin install handler unavailable" }
  const body = (await res.json().catch(() => ({}))) as {
    error?: string
  }
  if (!res.ok) {
    return {
      ok: false,
      error: body.error ?? `install failed (HTTP ${res.status})`,
    }
  }
  const installed = args.db.installedPlugin(args.user.id, args.detail.plugin.id)
  if (!installed) {
    return { ok: false, error: "plugin did not persist after install" }
  }
  return { ok: true, plugin: installed }
}

/**
 * Safely adds app tabs from a stack into a named folder on page 0 of the user's
 * `/apps` dashboard layout, conforming strictly to `validateDashboardLayout`.
 * Best-effort: never throws or aborts an already-completed stack install.
 */
export function ensureLayoutFolder(
  db: Db,
  userId: string,
  folderName: string,
  pluginIds: string[],
): boolean {
  try {
    const tabKeys: string[] = []
    for (const pid of pluginIds) {
      const row = db.installedPlugin(userId, pid)
      if (!row?.enabled) continue
      const tabs = (row.manifest as PluginManifest).dashboard?.tabs ?? []
      for (const tab of tabs) {
        if (tab?.kind === "app" && tab.id) tabKeys.push(`${pid}:${tab.id}`)
      }
    }
    if (tabKeys.length === 0) return false

    type LayoutFolder = {
      type: "folder"
      id: string
      name: string
      items: { key: string }[]
    }
    type LayoutItem = { type: "app"; key: string } | LayoutFolder
    type LayoutDoc = { pages: { items: LayoutItem[] }[] }

    let doc: LayoutDoc = { pages: [{ items: [] }] }
    const raw = db.dashboardLayout(userId)
    if (raw && validateDashboardLayout(raw) === null) {
      doc = JSON.parse(raw) as LayoutDoc
    }

    const placed = new Set<string>()
    let existingFolder: LayoutFolder | null = null
    let totalCount = 0
    for (const page of doc.pages) {
      for (const entry of page.items) {
        totalCount += 1
        if (entry.type === "app") {
          placed.add(entry.key)
        } else if (entry.type === "folder") {
          for (const child of entry.items) {
            placed.add(child.key)
            totalCount += 1
          }
          if (entry.name.toLowerCase() === folderName.toLowerCase()) {
            existingFolder = entry
          }
        }
      }
    }

    const unplaced = tabKeys.filter((k) => !placed.has(k))
    if (unplaced.length === 0) return false

    if (existingFolder) {
      const folderRoom = Math.max(0, 16 - existingFolder.items.length)
      const totalRoom = Math.max(0, 64 - totalCount)
      const take = unplaced.slice(0, Math.min(folderRoom, totalRoom))
      if (take.length === 0) return false
      existingFolder.items.push(...take.map((key) => ({ key })))
    } else {
      // Creating a folder uses 1 item slot + 1 slot per child tab
      const totalRoom = Math.max(0, 64 - totalCount - 1)
      const take = unplaced.slice(0, Math.min(16, totalRoom))
      if (take.length === 0) return false
      doc.pages[0]!.items.push({
        type: "folder",
        id: `stack-${sha256(folderName).slice(0, 10)}`,
        name: folderName,
        items: take.map((key) => ({ key })),
      })
    }

    const encoded = JSON.stringify(doc)
    if (validateDashboardLayout(encoded) !== null) return false
    db.setDashboardLayout(userId, encoded)
    return true
  } catch {
    return false
  }
}

function collectPendingConfigKeys(
  db: Db,
  userId: string,
  pluginIds: string[],
): { pluginId: string; name: string; missingKeys: string[] }[] {
  const out: { pluginId: string; name: string; missingKeys: string[] }[] = []
  for (const pid of pluginIds) {
    const row = db.installedPlugin(userId, pid)
    if (!row) continue
    const manifest = row.manifest as PluginManifest
    const settings = new Map(
      db.pluginSettings(userId, pid).map((s) => [s.key, s.value]),
    )
    const missingKeys: string[] = []
    for (const cfg of manifest.configs ?? []) {
      const val = settings.get(cfg.key) ?? cfg.def ?? ""
      if (!val) missingKeys.push(cfg.key)
    }
    if (missingKeys.length > 0) {
      out.push({ pluginId: pid, name: manifest.name, missingKeys })
    }
  }
  return out
}

export async function runStackInstall(args: {
  db: Db
  user: User
  hub: HubLike
  agent: boolean
  stack: PluginStackManifest
  source: "local" | "marketplace" | "imported"
  operationId: string
  stackReviewDigest: string
  confirm: boolean
  allowUnreviewed: boolean
  excludePlugins?: string[]
  asyncMode?: boolean
  deps?: StackDeps
}): Promise<
  | { ok: true; status: 200 | 202; receipt: StackInstallReceipt }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const {
    db,
    user,
    hub,
    agent,
    stack,
    source,
    operationId,
    stackReviewDigest,
    confirm,
    allowUnreviewed,
    asyncMode = false,
    deps = {},
  } = args

  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(operationId)) {
    return { ok: false, status: 400, body: { error: "invalid operationId" } }
  }

  const excludePlugins = [...new Set(args.excludePlugins ?? [])].sort()
  const fingerprint = sha256(
    JSON.stringify([
      stack.id,
      stack.version,
      source,
      stackReviewDigest,
      confirm,
      allowUnreviewed,
      excludePlugins,
    ]),
  )

  // Deduplicate replays using operationId before starting any mutation.
  const prior = getStackReceipt(db, user.id, operationId)
  if (prior) {
    if (prior.fingerprint && prior.fingerprint !== fingerprint) {
      return {
        ok: false,
        status: 409,
        body: {
          error: "operationId already used for a different stack install request",
          code: "operation_conflict",
        },
      }
    }
    return {
      ok: true,
      status: prior.state === "running" ? 202 : 200,
      receipt: prior,
    }
  }

  const active = activeMapFor(db)
  if (active.has(user.id)) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "another stack installation is already running for this account",
        code: "install_busy",
        activeOperationId: active.get(user.id),
      },
    }
  }

  const { preview, details } = await previewStackInstall(db, user, stack, deps)
  if (preview.stackReviewDigest !== stackReviewDigest) {
    return {
      ok: false,
      status: 409,
      body: {
        error:
          "stack preview changed since review — refresh preview and confirm again",
        code: "stack_review_changed",
        preview,
      },
    }
  }

  const excludeSet = new Set(excludePlugins)
  for (const m of preview.members) {
    if (excludeSet.has(m.pluginId) && !m.optional) {
      return {
        ok: false,
        status: 400,
        body: {
          error: `cannot exclude required plugin "${m.pluginId}"`,
        },
      }
    }
  }

  const selectedMembers = preview.members.filter(
    (m) => !excludeSet.has(m.pluginId),
  )
  if (selectedMembers.length === 0) {
    return {
      ok: false,
      status: 400,
      body: { error: "select at least one plugin to install" },
    }
  }

  const blocked = selectedMembers.filter(
    (m) =>
      m.status === "blocked" ||
      m.status === "needs_purchase" ||
      m.status === "needs_market_key",
  )
  if (blocked.length > 0) {
    return {
      ok: false,
      status: 409,
      body: {
        error: `Cannot install stack because ${blocked.map((b) => `${b.pluginId} (${b.error ?? b.status})`).join("; ")}`,
        code: "stack_blocked",
        blocked,
        preview,
      },
    }
  }

  const existingPlugins = db.installedPlugins(user.id)
  const projected = installedGraph(existingPlugins)
  const changing = new Set<string>()
  for (const member of selectedMembers) {
    const id = member.pluginId
    if (
      member.status === "already_installed" ||
      member.status === "team_managed"
    )
      continue
    const manifest =
      member.status === "enable"
        ? projected.get(id)?.manifest
        : details.get(id)?.manifest
    if (!manifest) continue
    const current = projected.get(id)
    if (
      current &&
      current.manifest.version !== manifest.version &&
      (!current.enabled ||
        existingPlugins.some((row) =>
          Object.hasOwn(
            (row.manifest as PluginManifest).dependencies ?? {},
            id,
          ),
        ))
    )
      return {
        ok: false,
        status: 409,
        body: {
          code: "dependency_review",
          error: `Review the update to ${id}@${manifest.version} and enable it in Plugins before installing this stack.`,
        },
      }
    changing.add(id)
    projected.set(id, { manifest, enabled: true })
  }
  const issues = conflicts(projected, changing)
  if (issues.length)
    return {
      ok: false,
      status: 409,
      body: {
        error:
          refusal(issues).message +
          ". Resolve the dependencies in Plugins before installing this stack.",
        code: "dependency_conflict",
      },
    }
  const selectedUnreviewed = selectedMembers.filter((m) => m.unreviewed)
  if (selectedUnreviewed.length > 0) {
    if (agent) {
      return {
        ok: false,
        status: 403,
        body: {
          error: `This stack includes unreviewed plugin(s) (${selectedUnreviewed.map((m) => m.pluginId).join(", ")}) that cannot be installed by the desktop agent. Confirm installation in the Dashboard (Plugins → Stacks).`,
          code: "human_only",
          unreviewedPlugins: selectedUnreviewed.map((m) => m.pluginId),
          preview,
        },
      }
    }
    if (!allowUnreviewed || !confirm) {
      return {
        ok: false,
        status: 409,
        body: {
          error:
            "This stack includes unreviewed plugin(s); review permissions and explicitly acknowledge unreviewed code before installing.",
          code: "unreviewed_plugin",
          needsConfirm: true,
          needsUnreviewedConfirm: true,
          preview,
        },
      }
    }
  }

  const selectedNeedsMessageConsent = selectedMembers.some(
    (m) => m.needsMessageConsent,
  )
  const willInstall = selectedMembers.some(
    (m) => m.status === "install" || m.status === "unreviewed",
  )
  if (
    !confirm &&
    (selectedNeedsMessageConsent || (willInstall && preview.policy === "manual"))
  ) {
    return {
      ok: false,
      status: 409,
      body: {
        error: selectedNeedsMessageConsent
          ? "explicit confirmation required because a plugin reads chat messages"
          : "manual confirmation required to install plugins in this stack",
        needsConfirm: true,
        policy: preview.policy,
        preview,
      },
    }
  }

  // Re-check receipt idempotency & lock after async preview before mutating.
  const priorAfterPreview = getStackReceipt(db, user.id, operationId)
  if (priorAfterPreview) {
    if (
      priorAfterPreview.fingerprint &&
      priorAfterPreview.fingerprint !== fingerprint
    ) {
      return {
        ok: false,
        status: 409,
        body: {
          error: "operationId already used for a different stack install request",
          code: "operation_conflict",
        },
      }
    }
    return {
      ok: true,
      status: priorAfterPreview.state === "running" ? 202 : 200,
      receipt: priorAfterPreview,
    }
  }
  if (active.has(user.id)) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "another stack installation is already running for this account",
        code: "install_busy",
        activeOperationId: active.get(user.id),
      },
    }
  }
  active.set(user.id, operationId)

  const receipt: StackInstallReceipt = {
    id: operationId,
    fingerprint,
    stackId: stack.id,
    source,
    epoch: RECEIPT_EPOCH,
    state: "running",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    steps: selectedMembers.map((m) => ({
      pluginId: m.pluginId,
      name: m.name,
      version: m.resolvedVersion,
      state:
        m.status === "already_installed" || m.status === "team_managed"
          ? "skipped"
          : "pending",
      originated: false,
    })),
  }
  saveStackReceipt(db, user.id, receipt)

  const execute = async () => {
    const suppressedTourKeys: string[] = []
    try {
      const installOne = deps.installOnePlugin ?? defaultInstallOnePlugin
      const enableOne =
        deps.enableOnePlugin ??
        (async (database: Db, u: User, row: InstalledPlugin) => {
          await setPluginEnabled(database, u, row, true)
        })
      const existingRecord = readInstalledStacks(db, user.id).find(
        (s) => s.id === stack.id,
      )
      const originatedSet = new Set<string>(
        existingRecord?.originatedPlugins ?? [],
      )
      const newlyInstalledPlugins: InstalledPlugin[] = []
      let failedCount = 0

      const stackHasInstallTour = Boolean(
        stack.tours?.some((t) => t.trigger === "install"),
      )

      for (const [idx, member] of selectedMembers.entries()) {
        const step = receipt.steps[idx]!
        if (step.state === "skipped") continue

        step.state = "running"
        receipt.updatedAt = Date.now()
        saveStackReceipt(db, user.id, receipt)

        if (member.status === "enable") {
          const row = db.installedPlugin(user.id, member.pluginId)
          if (!row) {
            step.state = "failed"
            step.error = "plugin disappeared before re-enable"
            failedCount++
          } else {
            try {
              await enableOne(db, user, row)
              step.state = "completed"
            } catch (err) {
              step.state = "failed"
              step.error =
                err instanceof Error ? err.message : "could not enable plugin"
              failedCount++
            }
          }
          receipt.updatedAt = Date.now()
          saveStackReceipt(db, user.id, receipt)
          continue
        }

        const detail = details.get(member.pluginId)
        if (!detail || !member.reviewDigest) {
          step.state = "failed"
          step.error = "missing resolved plugin release"
          failedCount++
          receipt.updatedAt = Date.now()
          saveStackReceipt(db, user.id, receipt)
          continue
        }

        const existedBefore = member.installedVersion !== null
        const existingSettings = new Map(
          db.pluginSettings(user.id, member.pluginId).map((s) => [s.key, s.value]),
        )
        const defaultsToApply: Record<string, string> = {}
        for (const [k, v] of Object.entries(member.defaultSettings)) {
          if (!existingSettings.has(k) || existingSettings.get(k) === "") {
            defaultsToApply[k] = v
          }
        }

        const res = await installOne({
          db,
          user,
          hub,
          agent,
          detail,
          reviewDigest: member.reviewDigest,
          confirm: confirm || preview.policy === "auto",
          allowUnreviewed: member.unreviewed && allowUnreviewed,
          settings: defaultsToApply,
        })
        if (res.ok) {
          step.state = "completed"
          if (!existedBefore) {
            step.originated = true
            originatedSet.add(member.pluginId)
            newlyInstalledPlugins.push(res.plugin)
            // Suppress member plugin's install trigger immediately while other
            // members are still installing so it never pops over StackInstallDialog.
            if (stackHasInstallTour) {
              const pluginTours = (res.plugin.applied?.tours ?? []) as Tour[]
              const keys = pluginTours
                .filter((pt) => pt.trigger === "install")
                .map(keyOf)
              if (keys.length > 0) {
                suppressedTourKeys.push(...markTourKeysSeen(db, user.id, keys))
              }
            }
          }
        } else {
          step.state = "failed"
          step.error = res.error
          failedCount++
        }
        receipt.updatedAt = Date.now()
        saveStackReceipt(db, user.id, receipt)
      }

      const completedOrSkipped = receipt.steps.filter(
        (s) => s.state === "completed" || s.state === "skipped",
      ).length

      if (completedOrSkipped === 0) {
        unmarkTourKeysSeen(db, user.id, suppressedTourKeys)
        receipt.state = "failed"
        receipt.error = `${failedCount} plugin(s) failed to install`
        receipt.updatedAt = Date.now()
        saveStackReceipt(db, user.id, receipt)
        return
      }

      // Build final parsedTours from actually installed & enabled plugins only.
      const finalManifests = new Map<string, PluginManifest>()
      for (const pid of selectedMembers.map((m) => m.pluginId)) {
        const row = db.installedPlugin(user.id, pid)
        if (row) finalManifests.set(pid, row.manifest as PluginManifest)
      }
      const finalTours: Tour[] = []
      for (const rawTour of stack.tours ?? []) {
        try {
          finalTours.push(parseStackTour(rawTour, stack.id, finalManifests))
        } catch {
          // Tour references a plugin that failed to install; omit until re-synced
        }
      }

      const now = Date.now()
      const installedStack: InstalledStack = {
        id: stack.id,
        source,
        installedVersion: stack.version,
        installedAt: existingRecord?.installedAt ?? now,
        updatedAt: now,
        manifest: stack,
        selectedPlugins: selectedMembers.map((m) => m.pluginId),
        originatedPlugins: [...originatedSet],
        parsedTours: finalTours,
      }

      const allInstalled = readInstalledStacks(db, user.id).filter(
        (s) => s.id !== stack.id,
      )
      allInstalled.push(installedStack)
      writeInstalledStacks(db, user.id, allInstalled)

      if (stack.layoutFolder) {
        ensureLayoutFolder(
          db,
          user.id,
          stack.layoutFolder,
          selectedMembers.map((m) => m.pluginId),
        )
      }

      // If any member failed or no install-triggered stack tour survived against
      // the selected/installed plugins, restore any member install-tour keys we
      // provisionally suppressed during the install loop.
      if (
        suppressedTourKeys.length > 0 &&
        (failedCount > 0 || !finalTours.some((t) => t.trigger === "install"))
      ) {
        unmarkTourKeysSeen(db, user.id, suppressedTourKeys)
      }

      if (source === "marketplace" && failedCount === 0) {
        const record =
          deps.recordMarketplaceInstall ??
          (async (database: Db, id: string) => {
            if (!marketplaceConfigured(database)) return
            const callMarket = deps.marketplaceCall ?? marketplace
            await callMarket(
              database,
              `/api/stacks/${encodeURIComponent(id)}/install`,
              { method: "POST" },
            ).catch(() => {})
          })
        void record(db, stack.id).catch(() => {})
      }

      receipt.state = failedCount === 0 ? "completed" : "partial"
      if (failedCount > 0) {
        receipt.error = `${failedCount} plugin(s) failed to install`
      }
      receipt.installedStack = installedStack
      receipt.configPending = collectPendingConfigKeys(
        db,
        user.id,
        selectedMembers.map((m) => m.pluginId),
      )
      receipt.updatedAt = Date.now()
      saveStackReceipt(db, user.id, receipt)
      hub.emit(user.id, { type: "plugins.changed" })
    } catch (err) {
      if (suppressedTourKeys.length > 0) {
        try {
          unmarkTourKeysSeen(db, user.id, suppressedTourKeys)
        } catch {}
      }
      receipt.state = "failed"
      receipt.error = err instanceof Error ? err.message : "install failed"
      receipt.updatedAt = Date.now()
      saveStackReceipt(db, user.id, receipt)
    } finally {
      if (active.get(user.id) === operationId) active.delete(user.id)
    }
  }

  if (asyncMode) {
    void execute()
    return { ok: true, status: 202, receipt }
  }
  await execute()
  return { ok: true, status: 200, receipt }
}

export async function uninstallStack(
  db: Db,
  user: User,
  hub: HubLike,
  stackId: string,
  options: { removePlugins?: boolean; deps?: StackDeps } = {},
): Promise<{
  ok: true
  stackId: string
  removedPlugins: string[]
  keptPlugins: { pluginId: string; reason: string }[]
}> {
  if (activeMapFor(db).has(user.id)) {
    throw new HttpError(
      409,
      "a stack installation is currently running for this account",
      "install_busy",
    )
  }
  const all = readInstalledStacks(db, user.id)
  const target = all.find((s) => s.id === stackId)
  if (!target) {
    throw new HttpError(
      404,
      `installed stack "${stackId}" not found`,
      "stack_not_found",
    )
  }
  const remaining = all.filter((s) => s.id !== stackId)
  writeInstalledStacks(db, user.id, remaining)

  const removedPlugins: string[] = []
  const keptPlugins: { pluginId: string; reason: string }[] = []

  if (options.removePlugins) {
    const sharedByOtherStack = new Set<string>()
    for (const other of remaining) {
      for (const pid of other.selectedPlugins) sharedByOtherStack.add(pid)
    }
    const originated = new Set(target.originatedPlugins)
    const uninstallOne = options.deps?.uninstallOnePlugin ?? applyPluginUninstall

    for (const pid of target.selectedPlugins) {
      if (!originated.has(pid)) {
        keptPlugins.push({
          pluginId: pid,
          reason: "already installed before this stack",
        })
        continue
      }
      if (sharedByOtherStack.has(pid)) {
        keptPlugins.push({
          pluginId: pid,
          reason: "still used by another installed stack",
        })
        continue
      }
      // A pack's install stays; one a removed pack left behind goes like any
      // other the stack originated.
      if (packHold(db, user.id, pid) === "held") {
        keptPlugins.push({
          pluginId: pid,
          reason: "managed by a Team Pack",
        })
        continue
      }
      const row = db.installedPlugin(user.id, pid)
      if (!row) continue
      try {
        await uninstallOne(db, user, row)
        removedPlugins.push(pid)
      } catch (err) {
        keptPlugins.push({
          pluginId: pid,
          reason: err instanceof Error ? err.message : "uninstall failed",
        })
      }
    }
  } else {
    for (const pid of target.selectedPlugins) {
      keptPlugins.push({ pluginId: pid, reason: "stack removed only" })
    }
  }

  hub.emit(user.id, { type: "plugins.changed" })
  return { ok: true, stackId, removedPlugins, keptPlugins }
}

/**
 * Inspect tourable app tabs & declared `dashboard.tourTargets` across a set of
 * marketplace/installed plugin IDs so users or agents can author a workflow tour.
 */
export async function discoverStackTourTargets(
  db: Db,
  userId: string,
  pluginIds: string[],
  deps: StackDeps = {},
) {
  const fetchPluginDetail = deps.fetchPluginDetail ?? fetchDetail
  const token = userMarketKey(db, userId) ?? undefined
  const results: {
    pluginId: string
    name: string
    source: "installed" | "marketplace"
    appPages: { page: string; tabId: string; title: string }[]
    targets: {
      id: string
      page: string
      target: string
      purpose: string
      behavior: string
      action: string
      risk: string
      requires?: string[]
    }[]
  }[] = []
  const errors: { pluginId: string; error: string }[] = []

  for (const pid of [...new Set(pluginIds)].slice(0, 20)) {
    if (!PLUGIN_ID_PATTERN.test(pid)) {
      errors.push({ pluginId: pid, error: "invalid plugin id" })
      continue
    }
    const installed = db.installedPlugin(userId, pid)
    let manifest: PluginManifest | null = null
    let source: "installed" | "marketplace" = "installed"
    if (installed && !isWorkerInstall(installed)) {
      manifest = installed.manifest as PluginManifest
    } else {
      try {
        const detail = await fetchPluginDetail(db, pid, undefined, token)
        manifest = detail.manifest
        source = "marketplace"
      } catch (err) {
        errors.push({
          pluginId: pid,
          error: err instanceof Error ? err.message : "not found",
        })
        continue
      }
    }
    const appTabs = (manifest.dashboard?.tabs ?? []).filter(
      (t) => t?.kind === "app" && typeof t.id === "string",
    )
    const appPages = appTabs.map((t) => ({
      page: `/${pid}:${t.id}`,
      tabId: t.id,
      title: t.title,
    }))
    const targets: (typeof results)[number]["targets"] = []
    const rawTargets = manifest.dashboard?.tourTargets
    if (
      appTabs.length > 0 &&
      validTourTargets(
        rawTargets,
        appTabs.map((t) => t.id),
      )
    ) {
      for (const t of rawTargets) {
        targets.push({
          id: `plugin.${pid}.${t.target}`,
          page: pluginTourPage(pid, t.page),
          target: t.target,
          purpose: t.purpose,
          behavior: t.behavior,
          action: t.action,
          risk: t.risk,
          ...(t.requires?.length ? { requires: t.requires } : {}),
        })
      }
    }
    results.push({
      pluginId: pid,
      name: manifest.name,
      source,
      appPages,
      targets,
    })
  }
  return { plugins: results, errors }
}

/**
 * Compute live stack tours for GET /api/tours. Keeps tours visible even when
 * a member plugin is disabled/missing, annotating `missingPlugins` so the UI
 * can show a clear re-sync action instead of silently vanishing.
 * Filters out tours whose host steps target controls unavailable to this user.
 */
export function installedStackTours(
  db: Db,
  userId: string,
  installedPlugins: InstalledPlugin[],
  hostTargetAllowed?: (page: string, name: string) => boolean,
): Tour[] {
  const installed = installedGraph(installedPlugins)
  const out: Tour[] = []
  for (const stack of readInstalledStacks(db, userId)) {
    for (const tour of stack.parsedTours ?? []) {
      const referenced = new Set<string>()
      let hostBlocked = false
      for (const step of tour.steps) {
        const app = parseStackAppPage(step.page)
        if (app) {
          referenced.add(app.pluginId)
        } else if (hostTargetAllowed) {
          const targets = [step.target ?? "page", ...(step.targets ?? [])]
          if (!targets.every((name) => hostTargetAllowed(step.page, name))) {
            hostBlocked = true
            break
          }
        }
      }
      if (hostBlocked) continue
      const missingPlugins = [...referenced].filter(
        (pid) => !installed.get(pid)?.enabled,
      )
      out.push({
        ...tour,
        group: "stack",
        stack: stack.id,
        ...(missingPlugins.length > 0
          ? { missingPlugins, trigger: undefined }
          : {}),
      })
    }
  }
  return out
}

export async function validateStackWithResolution(
  db: Db,
  userId: string,
  stack: PluginStackManifest,
  deps: StackDeps = {},
) {
  const { manifests, missing } = await resolveStackManifests(
    db,
    userId,
    stack,
    deps,
  )
  if (missing.length > 0) {
    return {
      ok: false as const,
      issues: missing.map((pluginId) => ({
        path: "plugins",
        message: `plugin "${pluginId}" was not found on the marketplace`,
      })),
    }
  }
  return validatePluginStackAgainstManifests(stack, manifests)
}
