import type { Db, Role, User, UserKeyFields } from "@open-bot/db"
import { validCpuCores, validDiskGb, validMemoryMb } from "@open-bot/db"
import {
  cleanupDepartedEmployeeViking,
  handleAdminViking,
} from "./admin-viking"
import {
  applyDesktopCpuLimit,
  applyDesktopMemoryLimit,
  captureOpencodeAuth,
  desktopPhase,
  destroyDesktop,
  hostCpuCores,
  stopDesktop,
} from "./docker"
import type { EventHub } from "./events"
import { imageProviderById, imageProviderPublic } from "./image-providers"
import { handleAdminImprovements } from "./improvements"
import {
  keyVault,
  keyVaultFieldError,
  keyVaultPublic,
  keyVaultSpecById,
} from "./key-vault"
import { backgroundInventory } from "./maintenance"
import {
  deleteUserVault,
  MAX_VAULT_CAP_MB,
  pruneMediaVault,
  VAULT_CAP_KEY,
  vaultCapMb,
} from "./media-vault"
import { model3dProviderById, model3dProviderPublic } from "./model3d-providers"
import {
  getTeamOpenAiOauth,
  teamOpenAiOauthPublic,
} from "./openai-oauth-broker"
import { randomToken } from "./passwords"
import { deleteUserPluginDatabases } from "./plugin-db"
import { deleteUserPushSubscriptions } from "./web-push"
import { revokeUserPluginPageAccess } from "./plugin-pages"
import { protectedVault } from "./protected-vault"
import { cancelPendingSwitchesForUser } from "./provider-accounts/service"
import { destroyUserSandboxes } from "./sandbox"
import { passwordRequests } from "./password-manager/requests"
import { secretRequests } from "./secret-requests"
import {
  changeDiskSettings,
  desktopDiskMaxGb,
  DISK_CAP_KEY,
  DISK_POLICY_KEY,
  diskPolicy,
  MAX_DISK_CAP_GB,
  requireUnmanagedStorage,
  validPolicy,
} from "./disk-policy"
import { system1ProviderById, system1ProviderPublic } from "./system1"
import {
  announceTeamChange,
  getTeamConfig,
  getTeamOpencodeAuth,
  redactTeamConfig,
  saveTeamConfig,
  setTeamOpencodeAuth,
  sharedVikingActive,
  type TeamConfig,
  type TeamProviderOverlay,
  teamOpencodeAuthPublic,
  vikingOverlayFromProvider,
  weeklyLimit,
  weeklyWindowStart,
} from "./team"
import {
  applyTeamChange,
  disconnectTeamOpenAiOauth,
  ingestAdminOpenAiOauth,
  invalidateTeamCapture,
  refreshTeamOpencodeAuth,
  stageLegacyTeamAuth,
  stripBrokerOpenAiEntries,
  type TeamApplyOptions,
  teamKeysPublic,
  teamReceipt,
} from "./team-apply"
import { revokeUiControlUser } from "./ui-control-hub"
import { handleUpdates } from "./updates"
import { dayLabel, fillDays, usageDays, utcDay } from "./usage"
import {
  LOW_REMAINING_THRESHOLD,
  readTeamSubscriptionUsage,
} from "./subscription-usage"
import { videoProviderById, videoProviderPublic } from "./video-providers"
import {
  vikingEmbedCatalogPublic,
  vikingEmbedVaultSlug,
} from "./viking-embedding-catalog"
import { supportedVlmProviderIds } from "./viking-models"
import { getSharedVikingFullStatus } from "./viking-rebuild"
import {
  adminApplyWaitMs,
  resolveSharedVikingSpec,
  scheduleSharedVikingJob,
  waitForJob,
} from "./viking-shared"
import { voiceProviderForKind, voiceProvidersPublic } from "./voice-catalog"
import {
  watchdogProviderById,
  watchdogProviderPublic,
} from "./watchdog-catalog"
import {
  deleteUserMedia,
  MAX_MEDIA_CAP_MB,
  MEDIA_CAP_KEY,
  mediaCapMb,
  pruneWorkspaceMedia,
} from "./workspace-snapshots"

const kinds = ["chat", "small", "embed", "vlm"] as const

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

function report(body: unknown) {
  return Response.json(body, { headers: { "cache-control": "no-store" } })
}

async function readJson(req: Request) {
  return (await req.json().catch(() => ({}))) as Record<string, unknown>
}

export function accountActionError(
  actorId: string,
  target: { id: string; role: Role; disabled: boolean },
  action: "delete" | "disable" | "demote",
  enabledAdmins: number,
) {
  if (action === "delete" && actorId === target.id)
    return "cannot delete yourself"
  if (action === "disable" && actorId === target.id)
    return "cannot disable yourself"
  const removesAdmin =
    target.role === "admin" &&
    !target.disabled &&
    (action === "delete" || action === "disable" || action === "demote")
  if (removesAdmin && enabledAdmins <= 1) return "cannot remove the last admin"
  return null
}

function emptyKind() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 }
}

// Import source: the admin's own provider setups become the shared overlay.
// ttsVoice/voiceLanguage and the watchdog toggles stay per-user and are
// never copied. Provider ids resolve through the catalogs (legacy voice
// ids canonicalize); an unrecognized stored id imports as unset instead of
// poisoning the overlay.
function providerOverlayFromUser(db: Db, userId: string): TeamProviderOverlay {
  const overlay: TeamProviderOverlay = {}
  const desktop = db.desktop(userId)
  if (
    desktop &&
    !desktop.selectedProvider?.startsWith("obp-") &&
    (desktop.selectedProvider || desktop.selectedModel)
  ) {
    overlay.chat = {
      provider: desktop.selectedProvider,
      model: desktop.selectedModel,
    }
  }
  const image = db.getRawImageProvider(userId)
  if (image) {
    overlay.image = {
      provider: imageProviderById(image.provider)?.id ?? null,
      accountId: image.accountId,
      apiKey: image.apiKey,
      model: image.model,
    }
  }
  const video = db.getRawVideoProvider(userId)
  if (video) {
    overlay.video = {
      provider: videoProviderById(video.provider)?.id ?? null,
      accountId: video.accountId,
      apiKey: video.apiKey,
      model: video.model,
    }
  }
  const model3d = db.getRawModel3dProvider(userId)
  if (model3d) {
    overlay.model3d = {
      provider: model3dProviderById(model3d.provider)?.id ?? null,
      accountId: model3d.accountId,
      apiKey: model3d.apiKey,
      model: model3d.model,
    }
  }
  const system1 = db.getSystem1(userId)
  if (system1) {
    overlay.system1 = {
      provider: system1ProviderById(system1.provider)?.id ?? null,
      endpoint: system1.endpoint,
      apiKey: system1.apiKey,
      gatewayToken: system1.gatewayToken,
      model: system1.model,
      accountId: system1.accountId,
      gatewayId: system1.gatewayId,
      slug: system1.slug,
    }
  }
  const voice = db.getVoiceConfig(userId)
  if (voice.sttProvider || voice.ttsProvider) {
    overlay.voice = {
      sttProvider: voiceProviderForKind(voice.sttProvider, "stt")?.id ?? null,
      sttAccountId: voice.sttAccountId,
      sttApiKey: voice.sttApiKey,
      sttModel: voice.sttModel,
      ttsProvider: voiceProviderForKind(voice.ttsProvider, "tts")?.id ?? null,
      ttsAccountId: voice.ttsAccountId,
      ttsApiKey: voice.ttsApiKey,
      ttsModel: voice.ttsModel,
    }
  }
  const watchdog = db.getWatchdogConfig(userId)
  if (watchdog.provider) {
    overlay.watchdog = {
      provider: watchdogProviderById(watchdog.provider)?.id ?? null,
      accountId: watchdog.accountId,
      apiKey: watchdog.apiKey,
      model: watchdog.model,
      baseUrl: watchdog.baseUrl,
    }
  }
  const viking = db.getRawVikingProvider(userId) ?? db.getVikingProvider(userId)
  if (viking) {
    const slug = vikingEmbedVaultSlug(viking.embedProvider)
    const vault = slug ? db.getUserKey(userId, slug) : null
    overlay.viking = vikingOverlayFromProvider(viking, vault)
  }
  return overlay
}

type Receipt = ReturnType<typeof teamReceipt> & {
  applying: boolean
  interrupted?: boolean
}
const latest = new WeakMap<Db, Receipt>()
function lastApply(db: Db) {
  const current = latest.get(db)
  if (current) return current
  const raw = db.getSetting("team_apply_receipt")
  if (!raw) return null
  try {
    const {
      applied,
      unchanged,
      pending,
      failed,
      sharedFailed,
      applying,
      interrupted,
    } = JSON.parse(raw)
    if (
      ![applied, unchanged, pending, failed].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      )
    )
      return null
    return {
      applied,
      unchanged,
      pending,
      failed,
      sharedFailed: !!sharedFailed,
      applying: false,
      interrupted: !!applying || !!interrupted,
    }
  } catch {
    return null
  }
}

function publicReceipt(
  counts: ReturnType<typeof teamReceipt>,
  applying = false,
): Receipt {
  const { applied, unchanged, pending, failed, sharedFailed } = counts
  return { applied, unchanged, pending, failed, sharedFailed, applying }
}

function recordApply(
  db: Db,
  counts: ReturnType<typeof teamReceipt>,
  applying = false,
) {
  const receipt = publicReceipt(counts, applying)
  latest.set(db, receipt)
  db.setSetting("team_apply_receipt", JSON.stringify(receipt))
  return receipt
}

async function trackedAuthApply<
  T extends ReturnType<typeof teamReceipt> | null,
>(db: Db, run: () => Promise<T>) {
  const receipt = recordApply(db, teamReceipt([]), true)
  try {
    const result = await run()
    if (result) Object.assign(receipt, publicReceipt(result))
    return { result, receipt }
  } finally {
    if (receipt.applying) {
      receipt.applying = false
      receipt.interrupted = true
    }
    if (latest.get(db) === receipt)
      db.setSetting("team_apply_receipt", JSON.stringify(receipt))
  }
}

async function scheduleApply(
  db: Db,
  hub: EventHub | undefined,
  options: TeamApplyOptions,
) {
  const receipt: Receipt = recordApply(db, teamReceipt([]), true)
  const afterSync = async (sharedFailed = false) => {
    try {
      const results = await applyTeamChange(db, hub, {
        ...options,
        skipSharedViking: true,
        sharedVikingFailed: sharedFailed,
      })
      Object.assign(receipt, teamReceipt(results, sharedFailed))
    } catch {
      receipt.interrupted = true
    } finally {
      receipt.applying = false
      if (latest.get(db) === receipt)
        db.setSetting("team_apply_receipt", JSON.stringify(receipt))
    }
  }
  const job =
    options.slugs && !sharedVikingActive(db)
      ? afterSync()
      : scheduleSharedVikingJob(db, { hub, afterSync })
  await waitForJob(job, adminApplyWaitMs())
  return receipt
}

export async function handleAdmin(
  req: Request,
  url: URL,
  db: Db,
  actor: User,
  hub?: EventHub,
  holdOpen?: () => void,
  expectedOrigin?: string | null,
  currentAdmin?: () => boolean,
) {
  if (actor.role !== "admin" || actor.disabled || actor.mustChangePassword)
    return json({ error: "admin only" }, 403)
  const retired = () => req.signal.aborted || (currentAdmin && !currentAdmin())
  if (url.pathname === "/api/admin/updates") return handleUpdates(req, url)
  if (url.pathname === "/api/admin/settings" && req.method === "GET") {
    return json({
      mediaSnapshotCapMb: mediaCapMb(db),
      mediaSnapshotUsedBytes: db.workspaceMediaUsedBytes(),
      mediaVaultCapMb: vaultCapMb(db),
      mediaVaultUsedBytes: db.mediaVaultUsedBytes(),
      desktopDiskMaxGb: desktopDiskMaxGb(db),
      desktopDiskPolicy: diskPolicy(db),
    })
  }
  if (url.pathname === "/api/admin/settings" && req.method === "PUT") {
    const body = await readJson(req)
    const disk = body.desktopDiskMaxGb
    const policy = body.desktopDiskPolicy
    if (
      disk !== undefined &&
      (typeof disk !== "number" ||
        !Number.isInteger(disk) ||
        disk < 0 ||
        disk > MAX_DISK_CAP_GB)
    )
      return json(
        {
          error: `desktopDiskMaxGb must be an integer between 0 and ${MAX_DISK_CAP_GB}`,
        },
        400,
      )
    if (policy !== undefined && !validPolicy(policy))
      return json(
        { error: "desktopDiskPolicy must be monitor, warn or block" },
        400,
      )
    const media = [
      [
        "mediaSnapshotCapMb",
        MEDIA_CAP_KEY,
        MAX_MEDIA_CAP_MB,
        pruneWorkspaceMedia,
      ],
      ["mediaVaultCapMb", VAULT_CAP_KEY, MAX_VAULT_CAP_MB, pruneMediaVault],
    ] as const
    for (const [key, , max] of media) {
      const value = body[key]
      if (
        value !== undefined &&
        (typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > max)
      )
        return json(
          { error: `${key} must be an integer between 0 and ${max}` },
          400,
        )
    }
    if (disk !== undefined || policy !== undefined) {
      holdOpen?.()
      await changeDiskSettings(
        db,
        { desktopDiskPolicy: policy, desktopDiskMaxGb: disk },
        retired,
        () => {
          if (disk !== undefined) db.setSetting(DISK_CAP_KEY, String(disk))
          if (policy !== undefined) db.setSetting(DISK_POLICY_KEY, policy)
        },
      )
    } else if (!media.some(([key]) => key in body))
      return json({ error: "nothing to update" }, 400)
    if (retired()) return json({ error: "admin only" }, 403)
    for (const [key, setting, , prune] of media) {
      if (!(key in body)) continue
      db.setSetting(setting, String(body[key]))
      prune(db)
    }
    return json({
      mediaSnapshotCapMb: mediaCapMb(db),
      mediaSnapshotUsedBytes: db.workspaceMediaUsedBytes(),
      mediaVaultCapMb: vaultCapMb(db),
      mediaVaultUsedBytes: db.mediaVaultUsedBytes(),
      desktopDiskMaxGb: desktopDiskMaxGb(db),
      desktopDiskPolicy: diskPolicy(db),
    })
  }
  if (url.pathname === "/api/admin/users" && req.method === "GET") {
    const inventory = await backgroundInventory().catch(() => undefined)
    if (retired()) return json({ error: "admin only" }, 403)
    const users = db.listUsers()
    const phases = []
    // Bound fallback inspections if the daemon cannot provide a snapshot.
    for (let i = 0; i < users.length; i += 8) {
      const batch = await Promise.all(
        users.slice(i, i + 8).map(async (row) => ({
          ...row,
          desktop: await desktopPhase(row.id, inventory),
        })),
      )
      if (retired()) return json({ error: "admin only" }, 403)
      phases.push(...batch)
    }
    return report({ users: phases })
  }
  if (url.pathname === "/api/admin/usage" && req.method === "GET") {
    const days = usageDays(url.searchParams.get("days"))
    const userId = url.searchParams.get("userId") || undefined
    const now = Date.now()
    const since = utcDay(now) - (days - 1) * 86_400_000
    const rows = db.usageGrouped(since, userId)
    const totals = emptyKind()
    const byKind = new Map(kinds.map((kind) => [kind, emptyKind()]))
    const daily = new Map<
      number,
      Map<
        string,
        {
          email: string
          byKind: Record<string, ReturnType<typeof emptyKind>>
        }
      >
    >()
    for (const day of fillDays(now, days)) daily.set(day, new Map())
    for (const row of rows) {
      totals.promptTokens += row.promptTokens
      totals.completionTokens += row.completionTokens
      totals.totalTokens += row.totalTokens
      totals.calls += row.calls
      const kindBucket = byKind.get(row.kind as (typeof kinds)[number])
      if (kindBucket) {
        kindBucket.promptTokens += row.promptTokens
        kindBucket.completionTokens += row.completionTokens
        kindBucket.totalTokens += row.totalTokens
        kindBucket.calls += row.calls
      }
      const bucket = daily.get(row.day) ?? new Map()
      daily.set(row.day, bucket)
      const user = bucket.get(row.userId) ?? {
        email: row.email ?? row.userId,
        byKind: Object.fromEntries(kinds.map((kind) => [kind, emptyKind()])),
      }
      const slot = user.byKind[row.kind] ?? emptyKind()
      slot.promptTokens += row.promptTokens
      slot.completionTokens += row.completionTokens
      slot.totalTokens += row.totalTokens
      slot.calls += row.calls
      user.byKind[row.kind] = slot
      bucket.set(row.userId, user)
    }
    return report({
      days,
      totals,
      subscriptionUsage: readTeamSubscriptionUsage(db),
      subscriptionThreshold: LOW_REMAINING_THRESHOLD,
      byKind: kinds.map((kind) => ({ kind, ...byKind.get(kind) })),
      daily: [...daily.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([day, users]) => ({
          day: dayLabel(day),
          users: [...users.entries()].map(([id, user]) => ({
            userId: id,
            email: user.email,
            byKind: user.byKind,
          })),
        })),
    })
  }
  if (url.pathname === "/api/admin/invites" && req.method === "GET") {
    return json({ invites: db.listInvites() })
  }
  if (url.pathname === "/api/admin/invites" && req.method === "POST") {
    const code = randomToken().slice(0, 16)
    db.createInvite(code, null)
    return json({ code })
  }
  const inviteMatch = url.pathname.match(/^\/api\/admin\/invites\/([^/]+)$/)
  if (inviteMatch && req.method === "DELETE") {
    const code = decodeURIComponent(inviteMatch[1] ?? "")
    if (!db.revokeInvite(code)) return json({ error: "invite not found" }, 404)
    return json({ ok: true })
  }
  const vikingAdmin = await handleAdminViking(
    req,
    url,
    db,
    actor,
    hub,
    holdOpen,
    expectedOrigin,
  )
  if (vikingAdmin) return vikingAdmin
  if (url.pathname === "/api/admin/team/apply" && req.method === "GET")
    return json({ receipt: lastApply(db) })
  if (url.pathname === "/api/admin/team/apply" && req.method === "POST") {
    holdOpen?.()
    const current = lastApply(db)
    const receipt = current?.applying
      ? current
      : await scheduleApply(db, hub, { configChanged: true })
    return json({ receipt, applying: receipt.applying })
  }
  if (url.pathname === "/api/admin/team" && req.method === "GET") {
    const { config, secrets } = redactTeamConfig(getTeamConfig(db))
    return json({
      config,
      secrets,
      catalog: keyVaultPublic(),
      receipt: lastApply(db),
      // The admin provider sections render from the same catalogs as the
      // per-user Config forms (fields/models per provider).
      voiceProviders: voiceProvidersPublic(),
      providerCatalogs: {
        image: imageProviderPublic(),
        video: videoProviderPublic(),
        model3d: model3dProviderPublic(),
        system1: system1ProviderPublic(),
        watchdog: watchdogProviderPublic(),
      },
      vikingEmbedProviders: vikingEmbedCatalogPublic(),
      vikingVlmProviders: supportedVlmProviderIds(),
      keys: teamKeysPublic(db),
      opencodeAuth: teamOpencodeAuthPublic(getTeamOpencodeAuth(db)),
      openaiOauth: teamOpenAiOauthPublic(getTeamOpenAiOauth(db)),
      sharedVikingStatus: await getSharedVikingFullStatus(db),
    })
  }
  if (
    url.pathname === "/api/admin/team/openai-oauth" &&
    req.method === "DELETE"
  ) {
    holdOpen?.()
    const { result, receipt } = await trackedAuthApply(db, () =>
      disconnectTeamOpenAiOauth(db, hub),
    )
    return json({ ...result, receipt })
  }
  if (
    url.pathname === "/api/admin/team/opencode-auth/sync" &&
    req.method === "POST"
  ) {
    holdOpen?.()
    const { result: refreshed, receipt } = await trackedAuthApply(db, () =>
      refreshTeamOpencodeAuth(db, actor.id, hub, { allowSleeping: true }),
    )
    if (!refreshed) {
      return json(
        {
          error:
            "could not read provider auth from your desktop — check your provider login and synchronize again",
        },
        409,
      )
    }
    return json({
      opencodeAuth: refreshed,
      receipt,
      openaiOauth: refreshed.openaiOauth,
    })
  }
  if (url.pathname === "/api/admin/team" && req.method === "PUT") {
    holdOpen?.()
    const body = (await readJson(req)) as Partial<TeamConfig> & {
      sharedViking?: Partial<TeamConfig["sharedViking"]>
    }
    const previous = getTeamConfig(db)
    if (body.mode !== undefined) stageLegacyTeamAuth(db)
    let saved: TeamConfig
    try {
      saved = saveTeamConfig(db, body)
    } catch (error) {
      return json(
        {
          error: error instanceof Error ? error.message : "invalid team config",
        },
        400,
      )
    }
    if (
      saved.mode === "team" &&
      saved.sharedViking.enabled &&
      saved.sharedViking.deployment === "managed"
    ) {
      try {
        resolveSharedVikingSpec(db)
      } catch (error) {
        db.setSetting("team_config", JSON.stringify(previous))
        return json(
          {
            error:
              error instanceof Error
                ? error.message
                : "shared OpenViking configuration is incomplete",
          },
          400,
        )
      }
    }
    const bodyKeys = Object.keys(body)
    if (saved.mode !== previous.mode) invalidateTeamCapture(db)
    const quotaOnly = bodyKeys.every(
      (key) => key === "quotaDefaultTokens" || key === "quotaBehavior",
    )
    const locksOnly =
      !quotaOnly &&
      bodyKeys.length > 0 &&
      bodyKeys.every(
        (key) => key === "lockModelPicker" || key === "lockWatchdog",
      )
    const providerKeys =
      body.providers && typeof body.providers === "object"
        ? Object.keys(body.providers)
        : []
    const vikingOnly =
      !quotaOnly &&
      !locksOnly &&
      bodyKeys.length > 0 &&
      bodyKeys.every(
        (key) =>
          key === "sharedViking" ||
          (key === "providers" &&
            providerKeys.length > 0 &&
            providerKeys.every((section) => section === "viking")),
      )
    let receipt: Receipt | undefined
    if (locksOnly) {
      announceTeamChange(db, hub)
    } else if (!quotaOnly) {
      receipt = await scheduleApply(db, hub, {
        configChanged: !vikingOnly,
        vikingOnly,
      })
      announceTeamChange(db, hub)
    }
    const { config, secrets } = redactTeamConfig(saved)
    const sharedVikingStatus = await getSharedVikingFullStatus(db)
    const applying = receipt?.applying
    const sharedVikingError =
      !applying && sharedVikingStatus.lastError
        ? sharedVikingStatus.lastError
        : undefined
    const sharedVikingErrorCode =
      !applying && sharedVikingStatus.lastErrorCode
        ? sharedVikingStatus.lastErrorCode
        : undefined
    return json({
      config,
      secrets,
      sharedVikingStatus,
      receipt,
      ...(applying
        ? {
            applying: true,
            sharedVikingApplying: sharedVikingStatus.applying,
          }
        : {}),
      ...(sharedVikingError ? { sharedVikingError } : {}),
      ...(sharedVikingErrorCode ? { sharedVikingErrorCode } : {}),
    })
  }
  if (
    url.pathname === "/api/admin/team/keys" &&
    (req.method === "PUT" || req.method === "DELETE")
  ) {
    holdOpen?.()
    const body = await readJson(req)
    const slug = String(body.slug ?? "").trim()
    if (!keyVaultSpecById(slug))
      return json({ error: "unknown key entry" }, 400)
    const current = db.getTeamKey(slug)
    const remove = req.method === "DELETE"
    const field = (name: keyof UserKeyFields) =>
      remove ? "" : String(body[name] ?? "").trim() || current?.[name] || ""
    const fields: UserKeyFields = {
      apiKey: field("apiKey"),
      accountId: field("accountId"),
      gatewayId: field("gatewayId"),
      gatewayToken: field("gatewayToken"),
      gatewaySlug: field("gatewaySlug"),
      baseUrl: field("baseUrl"),
    }
    for (const name of ["gatewayId", "gatewaySlug"] as const) {
      const error = keyVaultFieldError(slug, name, fields[name])
      if (error) return json({ error }, 400)
    }
    if (!remove && Object.values(fields).every((value) => value === "")) {
      return json({ error: "at least one field is required" }, 400)
    }
    if (fields.apiKey && db.userIdByLlmToken(fields.apiKey))
      return json({ error: "invalid provider key" }, 400)
    invalidateTeamCapture(db)
    stageLegacyTeamAuth(db)
    db.setTeamKey(slug, fields)
    if (remove) {
      const snapshot = getTeamOpencodeAuth(db)
      if (snapshot && Object.hasOwn(snapshot.entries, slug)) {
        delete snapshot.entries[slug]
        setTeamOpencodeAuth(db, snapshot.entries)
      }
    }
    const receipt =
      getTeamConfig(db).mode === "team"
        ? await scheduleApply(db, hub, { slugs: [slug], opencodeAuth: remove })
        : undefined
    return json({
      keys: teamKeysPublic(db),
      opencodeAuth: teamOpencodeAuthPublic(getTeamOpencodeAuth(db)),
      receipt,
      ...(receipt?.applying ? { applying: true } : {}),
      sharedVikingStatus: await getSharedVikingFullStatus(db),
    })
  }
  if (url.pathname === "/api/admin/team/import" && req.method === "POST") {
    holdOpen?.()
    const current = invalidateTeamCapture(db)
    const capturedAuth = await captureOpencodeAuth(actor.id, {
      allowSleeping: true,
    }).catch(() => null)
    if (!current())
      return json({ error: "team settings changed; retry import" }, 409)
    stageLegacyTeamAuth(db)
    for (const spec of keyVault) {
      const key = db.getUserKey(actor.id, spec.id)
      if (!key || (key.apiKey && db.userIdByLlmToken(key.apiKey))) continue
      const { userId: _userId, ...fields } = key
      db.setTeamKey(spec.id, fields)
    }
    if (capturedAuth) {
      const adminDesktop = db.desktop(actor.id)
      ingestAdminOpenAiOauth(db, capturedAuth, adminDesktop?.llmToken, actor.id)
      setTeamOpencodeAuth(
        db,
        stripBrokerOpenAiEntries(db, capturedAuth, adminDesktop?.llmToken),
      )
    }
    const saved = saveTeamConfig(db, {
      mode: "team",
      providers: providerOverlayFromUser(db, actor.id),
    })
    const receipt = await scheduleApply(db, hub, { configChanged: true })
    announceTeamChange(db, hub)
    const { config, secrets } = redactTeamConfig(saved)
    return json({
      config,
      secrets,
      keys: teamKeysPublic(db),
      providerAuthImported: capturedAuth !== null,
      opencodeAuth: teamOpencodeAuthPublic(getTeamOpencodeAuth(db)),
      openaiOauth: teamOpenAiOauthPublic(getTeamOpenAiOauth(db)),
      sharedVikingStatus: await getSharedVikingFullStatus(db),
      receipt,
      ...(receipt.applying ? { applying: true } : {}),
    })
  }
  if (url.pathname === "/api/admin/team/quotas" && req.method === "GET") {
    const hostCores = await hostCpuCores().catch(() => null)
    if (retired()) return json({ error: "admin only" }, 403)
    const { quotaDefaultTokens, quotaBehavior } = getTeamConfig(db)
    const users = db
      .teamQuotaRows(weeklyWindowStart(Date.now()))
      .map((row) => ({
        ...row,
        limitTokens: weeklyLimit(row.weeklyTokens, quotaDefaultTokens),
      }))
    return report({
      default: quotaDefaultTokens,
      behavior: quotaBehavior,
      hostCores,
      users,
    })
  }
  if (url.pathname === "/api/admin/team/quota" && req.method === "PUT") {
    holdOpen?.()
    const body = await readJson(req)
    if (retired()) return json({ error: "admin only" }, 403)
    const userId = String(body.userId ?? "").trim()
    if (!db.userById(userId)) return json({ error: "user not found" }, 404)
    const raw = body.weeklyTokens
    if (
      raw !== null &&
      (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0)
    ) {
      return json(
        { error: "weeklyTokens must be a non-negative integer or null" },
        400,
      )
    }
    const memoryRaw = body.memoryMb
    if (
      memoryRaw !== undefined &&
      memoryRaw !== null &&
      !validMemoryMb(memoryRaw)
    ) {
      return json(
        {
          error: `memoryMb must be an integer between 512 and 65536, or null`,
        },
        400,
      )
    }
    const diskRaw = body.diskGb
    if (diskRaw !== undefined && diskRaw !== null && !validDiskGb(diskRaw)) {
      return json(
        { error: "diskGb must be a non-negative integer, or null" },
        400,
      )
    }
    const cpuRaw = body.cpuCores
    if (cpuRaw !== undefined && cpuRaw !== null && !validCpuCores(cpuRaw)) {
      return json(
        {
          error: "cpuCores must be a number of at least 0.5, or null",
        },
        400,
      )
    }
    if (cpuRaw !== undefined && cpuRaw !== null) {
      let hostCores: number
      try {
        hostCores = await hostCpuCores()
      } catch (error) {
        if (retired()) return json({ error: "admin only" }, 403)
        return json(
          {
            error: `could not read the host CPU count: ${
              error instanceof Error ? error.message : error
            }`,
          },
          500,
        )
      }
      if (retired()) return json({ error: "admin only" }, 403)
      if (!db.userById(userId)) return json({ error: "user not found" }, 404)
      if ((cpuRaw as number) > hostCores) {
        return json(
          {
            error: `cpuCores cannot exceed the host's ${hostCores} cores`,
          },
          400,
        )
      }
    }
    const save = () => {
      db.setUserQuota(userId, raw as number | null)
      if ("memoryMb" in body || "diskGb" in body || "cpuCores" in body) {
        db.updateDesktopLimits(userId, {
          ...("memoryMb" in body
            ? { memoryMb: memoryRaw as number | null }
            : {}),
          ...("diskGb" in body ? { diskGb: diskRaw as number | null } : {}),
          ...("cpuCores" in body ? { cpuCores: cpuRaw as number | null } : {}),
        })
      }
    }
    if ("diskGb" in body)
      await changeDiskSettings(
        db,
        { userId, diskGb: diskRaw as number | null },
        retired,
        save,
      )
    else save()
    let memoryApplied: boolean | null = null
    if ("memoryMb" in body) {
      try {
        memoryApplied = await applyDesktopMemoryLimit(
          userId,
          memoryRaw as number | null,
        )
      } catch (error) {
        if (retired()) return json({ error: "admin only" }, 403)
        return json(
          {
            error: `saved, but the running desktop could not be retuned: ${
              error instanceof Error ? error.message : error
            }`,
          },
          500,
        )
      }
      if (retired()) return json({ error: "admin only" }, 403)
      if (!db.userById(userId)) return json({ error: "user not found" }, 404)
    }
    let cpuApplied: boolean | null = null
    if ("cpuCores" in body) {
      try {
        cpuApplied = await applyDesktopCpuLimit(userId, cpuRaw as number | null)
      } catch (error) {
        if (retired()) return json({ error: "admin only" }, 403)
        return json(
          {
            error: `saved, but the running desktop could not be retuned: ${
              error instanceof Error ? error.message : error
            }`,
          },
          500,
        )
      }
      if (retired()) return json({ error: "admin only" }, 403)
      if (!db.userById(userId)) return json({ error: "user not found" }, 404)
    }
    const desktop = db.desktop(userId)
    return json({
      ok: true,
      weeklyTokens: db.getUserQuota(userId)?.weeklyTokens ?? null,
      memoryMb: desktop?.memoryMb ?? null,
      diskGb: desktop?.diskGb ?? null,
      cpuCores: desktop?.cpuCores ?? null,
      memoryApplied,
      cpuApplied,
    })
  }
  const improvement = await handleAdminImprovements(req, url, db)
  if (improvement) return improvement
  const userMatch = url.pathname.match(
    /^\/api\/admin\/users\/([^/]+)(?:\/(disable|enable|reset-password))?$/,
  )
  if (!userMatch) return json({ error: "not found" }, 404)
  const target = db.userById(decodeURIComponent(userMatch[1] ?? ""))
  if (!target) return json({ error: "user not found" }, 404)
  const action = userMatch[2]
  if (req.method === "POST" && action === "disable") {
    holdOpen?.()
    const error = accountActionError(
      actor.id,
      target,
      "disable",
      db.enabledAdminCount(),
    )
    if (error) return json({ error }, 400)
    db.setDisabled(target.id, true)
    db.deleteUserSessions(target.id)
    cancelPendingSwitchesForUser(target.id)
    revokeUserPluginPageAccess(target.id)
    revokeUiControlUser(target.id)
    hub?.forget(target.id)
    await stopDesktop(target.id)
    return json({ ok: true })
  }
  if (req.method === "POST" && action === "enable") {
    db.setDisabled(target.id, false)
    return json({ ok: true })
  }
  if (req.method === "POST" && action === "reset-password") {
    db.forcePasswordReset(target.id)
    db.deleteUserSessions(target.id)
    revokeUserPluginPageAccess(target.id)
    revokeUiControlUser(target.id)
    return json({ ok: true })
  }
  if (req.method === "PATCH" && !action) {
    const body = await readJson(req)
    const role =
      body.role === "admin" ? "admin" : body.role === "user" ? "user" : ""
    if (!role) return json({ error: "role must be admin or user" }, 400)
    if (role === "user") {
      const error = accountActionError(
        actor.id,
        target,
        "demote",
        db.enabledAdminCount(),
      )
      if (error) return json({ error }, 400)
    }
    db.setRole(target.id, role)
    return json({ ok: true })
  }
  if (req.method === "DELETE" && !action) {
    holdOpen?.()
    const error = accountActionError(
      actor.id,
      target,
      "delete",
      db.enabledAdminCount(),
    )
    if (error) return json({ error }, 400)
    await requireUnmanagedStorage(db, [target.id])
    if (retired()) return json({ error: "admin only" }, 403)
    const fresh = db.userById(target.id)
    if (!fresh) return json({ error: "user not found" }, 404)
    const conflict = accountActionError(
      actor.id,
      fresh,
      "delete",
      db.enabledAdminCount(),
    )
    if (conflict) return json({ error: conflict }, 400)
    await destroyUserSandboxes(db, target.id)
    await destroyDesktop(target.id)
    await cleanupDepartedEmployeeViking(db, target.id)
    deleteUserMedia(db, target.id)
    deleteUserVault(db, target.id)
    deleteUserPluginDatabases(target.id)
    deleteUserPushSubscriptions(db, target.id)
    revokeUserPluginPageAccess(target.id)
    revokeUiControlUser(target.id)
    hub?.forget(target.id)
    secretRequests.clear(target.id)
    passwordRequests.clear(target.id)
    cancelPendingSwitchesForUser(target.id)
    protectedVault.clear(target.id)
    db.deleteUser(target.id)
    return json({ ok: true })
  }
  return json({ error: "not found" }, 404)
}
