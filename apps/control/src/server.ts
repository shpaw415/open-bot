import { publishTab, viewTab } from "./tab-stream-api"
import { unavailable as streamUnavailable } from "./tab-stream"
import { handlePluginProjects } from "./plugin-projects"
import { compactionSettings, contextBudget } from "./context-budget"
import { bloodJob, bloodMetrics } from "./blood"
import { chromeProfileRequest } from "./chrome-profile-api"
import { viewerAllowed as chromeViewerAllowed } from "./chrome-binding"
import { syncInference } from "./plugin-providers"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { join, normalize, sep } from "node:path"
import type { AiConfig } from "@open-bot/ai"
import {
  type CronJob,
  type CronScheduleKind,
  type Db,
  DEFAULT_AGENT_STEP_CAP,
  type ImageProvider,
  type Model3dProvider,
  type System1Provider,
  type User,
  type UserKeyFields,
  type VideoProvider,
  type VikingProvider,
  type VoiceConfig,
  validAgentStepCap,
  vikingProviderReady,
} from "@open-bot/db"
import { handleAdmin } from "./admin"
import { questionAnswer } from "./agent-questions"
import { handleKeys, isKeysRequest, keysTeamLocked } from "./api-keys"
import { desktopAppCatalog, launchDesktopApp } from "./apps"
import { csrfErrorForCookieMutation, handleBackupApi } from "./backup-api"
import { handleCatalogDirs } from "./catalog-dirs"
import {
  type CliId,
  cliProviderById,
  cliProviders,
  filterCliModels,
  isCliProviderId,
} from "./cli-bridge/providers"
import { handleCouncils, isCouncilPath } from "./councils"
import {
  cleanupGuardJobReviews,
  cleanupGuardSharedThread,
  cronModelFields,
  cronPersonaFields,
  cronRunKindGuard,
  fireCronJob,
  GUARD_JOB_RE,
  lessonApproval,
  nextRunMs,
  normalizeCronRun,
  parseCron,
  parseRunKind,
  processCronAnswer,
  resolveGuardAnswerNow,
  supervised,
  UNLIMITED_STEPS_AGENT,
} from "./cron"
import {
  handleDelegationIdle,
  handleDelegations,
  isDelegationsPath,
} from "./delegations"
import { handleDeskFrame } from "./desk-frames"
import { desktopModeEnabled, desktopRequestCheck } from "./desktop-lease"
import type { desktopHistory } from "./nodes/history"
import { type ScalingAdmin, scalingAdmin } from "./nodes/scaling-admin"
import { DesktopProxyTargets } from "./desktop-proxy-target"
import {
  type ChatKeyEntry,
  cleanupOauthStagingHome,
  currentStart,
  desktopPhase,
  disconnectOpencodeProvider,
  enableOpencodeProvider,
  endpoint,
  ensureSharedProjectVolume,
  isRunning,
  opencodeDisabledProviders,
  opencodeExec,
  pendingRestart,
  prepareOauthStagingHome,
  probeCliProviders,
  probeCliProvidersCached,
  restartOpencode,
  spawnCliLogin,
  spawnLogin,
  startDesktop,
  startError,
  stopDesktop,
  syncAgentCap,
  syncChatAuth,
  syncCliAuth,
  syncImageAuth,
  syncModel3dAuth,
  syncOpenAiBrokerConfig,
  syncSystem1,
  syncVideoAuth,
  syncViking,
  syncVikingCodexAuth,
  syncWatchdogConfig,
  writeProjectFile,
} from "./docker"
import {
  basicOpencodeAuth as basic,
  clearModelVariants,
  fetchModelVariants,
  resolveThreadModel,
  storedThreadAgent,
  supportsEffort,
  type ThreadModelChoice,
  validateModelChoice,
} from "./effort"
import { cookieSecure, names, trustProxy, webDist } from "./env"
import { dashboardSessionCurrent, type EventHub, type EventsSocketData, type Upstream } from "./events"
import {
  AUTH_BODY_MAX,
  bodyLimitResponse,
  DEFAULT_JSON_BODY_MAX,
  LARGE_ROUTE_BODY_MAX,
  limitRequestBody,
  readBoundedJson,
  routeBodyLimitBytes,
} from "./body-limit"
import { HttpError, httpErrorResponse } from "./http-error"
import {
  imageAuthReady,
  imageProviderById,
  imageProviderPublic,
  imageProviders,
} from "./image-providers"
import { handleImprovementPost } from "./improvements"
import { bindInferenceHub } from "./inference-restart"
import {
  fillImageFromVault,
  fillModel3dFromVault,
  fillSystem1FromVault,
  fillVideoFromVault,
  fillVikingFromVault,
  imageVaultSlug,
  keyVaultFieldError,
  keyVaultPublic,
  keyVaultSpecById,
  model3dVaultSlug,
  resolveDesktopProviders,
  resolveImageProvider,
  resolveModel3dProvider,
  resolveSystem1,
  resolveVideoProvider,
  resolveVikingProvider,
  system1VaultSlug,
  videoVaultSlug,
} from "./key-vault"
import {
  instanceLanguage,
  isValidLanguage,
  SUPPORTED_LANGUAGES,
} from "./language"
import { oauthCallback } from "./connector-oauth"
import { gatewayBase, grantPath, grantSettings, handleGateway } from "./ai-gateway"
import { handleLlm } from "./llm"
import { providerLoginAccess } from "./provider-login"
import { startLoginBrowser } from "./login-browser"
import {
  createLoginUrlScanner,
  desktopLoginLinks,
  isLocalUrl,
  parseLocalCallbackUrl,
} from "./login-urls"
import { searchSettings, webSearch } from "./web-search"
import { managedModels, managedSettings } from "./managed-ai"
import { handleMcp } from "./mcp"
import { handleMedia, isMediaRequest, pluginThreadImages } from "./media-vault"
import {
  handleMessageMiddleware,
  interceptMessage,
  middlewareEnabled,
  observeMessage,
} from "./message-middleware"
import { serveConversationExport } from "./messages-export"
import { pageMessages, parseMessagePageQuery } from "./messages-page"
import { serveMessageSync } from "./messages-sync"
import { trimDashboardMessages } from "./messages-trim"
import { RetiredModelError, retiredModel, retiredChatModel } from "./model-lifecycle"
import {
  checkSpeechApproval,
  consumeAccountSwitchApproval,
  dashboardApproval,
  mintAccountSwitchApproval,
  releaseAccountSwitchApproval,
} from "./dashboard-approval"
import { effectiveSpeech } from "./speech-auto"
import { queueInventoryRefresh } from "./model-inventory-refresh"
import { incompatibleModel, isRetired, markRetired } from "./model-inventory-service"
import { chatModelDeprecated } from "./model-refresh"
import { handleModelInventory } from "./model-inventory-route"
import {
  model3dAuthReady,
  model3dProviderById,
  model3dProviderPublic,
  model3dProviders,
} from "./model3d-providers"
import {
  codexCatalog,
  modelEfforts,
  openaiOauthBrokerActive,
  type ProviderModel,
} from "./openai-oauth-broker"
import { effectiveProto, insecureRedirect } from "./origin-guard"
import { activePackCronMap, teamPackReferenceView } from "./pack-references"
import { ensureEssentialPacks } from "./pack-sync"
import { bootstrapLoginHash, consumeBootstrap } from "./admin-bootstrap"
import { hashPasswordAsync, randomToken, sha256, verifyPassword } from "./passwords"
import { handlePersonas, personaScope, resolvePersona } from "./personas"
import {
  handlePackDb,
  handlePluginPackDb,
  isPackDbPath,
  isPluginPackDbPath,
} from "./pack-db"
import {
  handlePluginDb,
  handlePluginDbPage,
  isPluginDbPagePath,
  isPluginDbPath,
} from "./plugin-db"
import {
  handlePluginFileHandlers,
  isPluginFileHandlersPath,
} from "./plugin-file-handlers"
import { dispatchPluginLifecycle } from "./plugin-hooks"
import { invokeService } from "./plugin-services/broker"
import { handlePluginInteractions } from "./plugin-interactions"
import { pluginOriginForCronJob, pluginOwnership } from "./plugin-ownership"
import {
  type EmbedFrameSlot,
  type FrameSurfaceHint,
  type HostFrameSurface,
  handlePluginActionBadge,
  handlePluginPagesStatus,
  mintPageEmbedTicket,
  mintPageFrameToken,
  pageServerByToken,
  pageStateFor,
  proxyPluginPage,
  proxyPluginPageFrame,
  redeemPluginPageEmbed,
  resolveDesktopPhase,
  revokeUserPluginPageAccess,
  sameOriginWebSocketAllowed,
  sanitizeAppParams,
  sanitizePluginRest,
  sanitizeTabContextId,
  schedulePluginPageRestart,
  stripReservedObParams,
  uiBuildId,
  wakeDesktopForPage,
  withFrameQuery,
} from "./plugin-pages"
import { forwardableCloseCode } from "./plugin-frame-proxy"
import { updatePluginPresence } from "./plugin-presence"
import {
  inferenceConfig,
  inferenceSettings,
  pluginPrefix,
} from "./plugin-providers"
import { pluginSecretsFor } from "./plugin-secret-store"
import type { RoomSocket } from "./workers/room-gateway"
import { type SiteService, siteMissing } from "./sites"
import { isWorkerPath, missingWorker, workerHttp, type WorkerPilot } from "./workers/http"
import { handlePluginWebhook } from "./plugin-webhooks"
import { handlePlugins, instancePublicOrigin, isSecureSameOriginDashboard } from "./plugins"
import { pauseDeliveryForMessage } from "./plugin-delivery"
import { handleCreatorCapabilities } from "./plugin-creator"
import { handleConfiguration } from "./plugin-configuration"
import { handlePluginStacks, isPluginStacksPath } from "./plugin-stacks"
import {
  pluginVaultKeys,
  resyncPluginsForLanguage,
  resyncPluginsForVaultSlug,
} from "./plugins-apply"
import {
  agentPreviewDaemon,
  mintPreviewFrame,
  previewAccess,
  proxyPreviewFrame,
} from "./preview"
import {
  desktopProcessesOrUnknown,
  desktopProcessHistory,
  desktopProcessLog,
  killDesktopProcess,
  PROCESS_ID_PATTERN,
  stopDesktopProcess,
} from "./processes"
import {
  isProjectManageRequest,
  isSharedProjectPath,
  opencodeFileUrl,
  projectCategory,
  projectDir,
  projectName,
  projectSubpath,
  resolveCustomProjectPath,
  slugifyName,
} from "./projects"
import { prepareDashboardPrompt } from "./prompt-send"
import { sessionBusyTracker } from "./session-busy"
import { parseSessionStatusMap } from "./session-state"
import { withSessionSendLock } from "./session-send-lock"
import { TAIL_MESSAGES } from "./stale-wake"
import {
  desktopReports,
  isReportStatus,
  setReportStatus,
  summarizeByPlugin,
} from "./reports"
import { startReset } from "./reset"
import { ResetApprovals } from "./reset-approvals"
import {
  handleSandbox,
  handleSandboxProfiles,
  isSandboxProfilesRequest,
  isSandboxRequest,
  listSandboxThreads,
  SANDBOX_BROKER_PROVIDER,
  sandboxDaemon,
  touchSandbox,
} from "./sandbox"
import {
  browserModes,
  parseScreenList,
  vncViewPath,
  ensureThreadScreen,
  resolveRootSession,
  screenHeld,
  screenHeldBounded,
  screenReservedOnUpgrade,
  setScreenHold,
} from "./screens"
import { chatModelRequests } from "./chat-model-request"
import { providerSecretsFor } from "./provider-secret-store"
import { passwordRequests } from "./password-manager/requests"
import { secretRequests } from "./secret-requests"
import { handleSetup, initializeSetup, isSetupPath, setupMe } from "./setup"
import { sh } from "./shell"
import {
  handleSkills,
  isSkillsRequest,
  type SkillScopeTarget,
} from "./skills-routes"
import { hardwareStats } from "./stats"
import {
  captureTeamOpenAiRateLimitHeaders,
  LOW_REMAINING_THRESHOLD,
  readSubscriptionUsage,
  refreshSubscriptionUsage,
} from "./subscription-usage"
import {
  activateProviderAccount,
  adoptDesktopOauthAccounts,
  captureAndStoreStagedLogin,
  captureLegacyLoginIntoAccount,
  deleteProviderAccount,
  getPendingSwitchesForUser,
  handleLegacyPersonalLogout,
  listVisibleProviderAccounts,
  refreshAccountsQuota,
  renameProviderAccount,
} from "./provider-accounts/service"
import {
  isOauthProviderId,
  type OauthAccountScope,
  type OauthProviderId,
  sanitizeAccountLabel,
  TEAM_OWNER_USER_ID,
  toPluginProviderAccount,
} from "./provider-accounts/types"
import {
  system1EndpointError,
  system1FieldError,
  system1ProviderById,
  system1ProviderPublic,
  system1Providers,
} from "./system1"
import { teach } from "./teach"
import {
  effectiveUserKey,
  getTeamConfig,
  objectHasAnyField,
  resolveQuota,
  sharedVikingActive,
  teamMode,
  teamWriteLocked,
} from "./team"
import { refreshTeamOpencodeAuth } from "./team-apply"
import { handlePacks } from "./team-packs"
import {
  enqueueThreadDeletions,
  startThreadDeletions,
  threadDeletionStatus,
} from "./thread-deletions"
import { handleThreadDirs } from "./thread-dirs"
import {
  broadcastUpdatedDraftsSince,
  consumeThreadDraft,
  handleThreadDraftFrame,
  handleThreadDraftsHttp,
  sendDraftsHello,
} from "./thread-drafts"
import { askThread, resumeThread, withCoordinators } from "./thread-questions"
import {
  flushThreadQueue,
  handleThreadQueue,
  isThreadQueuePath,
  ordinaryMessageThread,
  pendingQuestionResponse,
  sessionBusy,
} from "./thread-queue"
import { enqueueDelegationMessage } from "./thread-queue-enqueue"
import { recordReviewRequest } from "./plugin-review-progress"
import { splitThread } from "./thread-split"
import {
  cleanupDeletedThread,
  handleOpencodeRead,
  handleThreadRelay,
  handleThreadRelayGrants,
  handleThreads,
  isOpencodeReadRequest,
  isThreadRelayGrantRequest,
  isThreadRelayRequest,
  isThreadRequest,
  type RecentThreadSummary,
  recentRowFromSession,
  relayTargetError,
  visibleRecentThreads,
} from "./threads"
import { handleTours } from "./tours"
import {
  createOpencodeSessionLookup,
  handleUiControl,
  isUiControlPath,
} from "./ui-control"
import {
  registerUiControlHub,
  revokeUiControlSession,
  revokeUiControlUser,
  UiControlHub,
} from "./ui-control-hub"
import { projectTerminal } from "./project-terminal"
import { parseTtyControl, ttyExitFrame, ttySizeOr } from "./tty"
import {
  handleTwoFactor,
  handleTwoFactorLogin,
  isTwoFactorPath,
  type RpInfo,
  startPendingLogin,
  type TwoFactorDeps,
  twoFactorEnabled,
} from "./two-factor"
import {
  getOrCreateVapidKeys,
  listPushSubscriptions,
  removePushSubscription,
  sendWebPushToUser,
  upsertPushSubscription,
  validatePushEndpoint,
  validatePushSubscriptionAsync,
} from "./web-push"
import { patchNotifyPolicy, readNotifyPolicy } from "./notify-policy"
import {
  videoAuthReady,
  videoModelCatalog,
  videoModelLooksLikeImage,
  videoProviderById,
  videoProviderPublic,
  videoProviders,
} from "./video-providers"
import {
  embedCatalogById,
  isVikingEmbedProviderId,
  vikingEmbedCatalogPublic,
  vikingEmbedVaultSlug,
} from "./viking-embedding-catalog"
import {
  failureDetail,
  probeVikingHealth,
  type VikingHealth,
  vikingHealthSummary,
} from "./viking-health"

// The agent route's last health answer per user, and how long it is reused.
const VIKING_HEALTH_AGENT_WINDOW_MS = 15_000
const vikingHealthAgentAnswers = new Map<
  string,
  { at: number; body: ReturnType<typeof vikingHealthSummary> }
>()

import {
  type CompanionSocket,
  handleCompanionContext,
  handleCompanionOffer,
  openCompanionStream,
  prepareCompanionSocket,
} from "./companion"
import { companionTasks } from "./companion-tasks"
import { experiences } from "./experiences"
import {
  listUserProjectsWithShared,
  parseSharedProjectApiId,
  resolveUserProject,
  resolveUserSharedProjectMounts,
  scheduleSharedProjectSync,
  sharedProjectApiId,
  usersWithSharedProjectAccess,
} from "./shared-projects"
import { type DictationSocket, openDictation } from "./stt-stream"
import { handleVikingRestGateway } from "./viking-gateway"
import { handleVikingMcp } from "./viking-mcp"
import {
  OPENCODE_VLM_PROVIDERS,
  supportedVlmProviderIds,
  vikingBackendNames,
} from "./viking-models"
import {
  accessibleVikingProjects,
  assertProjectInput,
  canWriteCompanySpace,
  projectAccountId,
  resolveUserProjectAccess,
  resolveUserBoundProjectRef,
} from "./viking-projects"
import {
  getDesktopVikingRebuildStatus,
  inspectDesktopVikingEmbedding,
  inspectSharedVikingEmbedding,
  invalidateVikingIndexCache,
  startDesktopVikingRebuild,
} from "./viking-rebuild"
import {
  adminApplyWaitMs,
  resolveDesktopSharedVikingMode,
  waitForJob,
} from "./viking-shared"
import { createVikingSkills } from "./viking-skills"
import { VIKING_REBUILD_REQUIRED } from "./viking-startup"
import {
  ensureUpstreamAccountIdentity,
  resolveSharedVikingUpstream,
  resolveVikingTargetForUser,
  vikingEmployeeUserId,
  vikingPersonalSkillsRoot,
} from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { vikingUserKey } from "./viking-user"
import { handleVikingUserRoutes, isVikingUserRoute } from "./viking-user-routes"
import { sttStreaming, voiceLanguageError } from "./voice-catalog"
import { resolvedSpeechProfiles } from "./voice-selection"
import {
  applyVoicePatch,
  canonicalVoiceProviderId,
  defaultVoiceFor,
  normalizeVoiceModel,
  parseSttConfig,
  parseTtsConfig,
  resolveVoiceConfig,
  runStt,
  runTts,
  STT_MAX_BYTES,
  voiceConfigError,
  voiceProviderById,
  voiceProvidersPublic,
  voiceReady,
  voiceSharedFieldsPresent,
  voiceVaultSlug,
} from "./voice-providers"
import {
  serviceSpeech,
  serviceTranscription,
  voiceService,
} from "./voice-service"
import {
  applyWatchdogPatch,
  findingPublic,
  ingestFinding,
  resolveWatchdogConfig,
  watchdogConfigError,
  watchdogContainerPayload,
  watchdogProviderById,
  watchdogProviderPublic,
  watchdogSharedFieldsPresent,
} from "./watchdog"
import {
  agentFilePath,
  safeDesktopFilePath,
  verifyDesktopFilesExist,
  workspaceFileResponse,
} from "./workspace-file"
import { workspaceImagePath, workspaceImageResponse } from "./workspace-image"
import {
  workspaceModel3dPath,
  workspaceModel3dResponse,
} from "./workspace-model3d"
import {
  fetchWorkspaceContent,
  liveWorkspaceKind,
  missingWorkspaceFile,
} from "./workspace-read"
import {
  ADOPT_MAX,
  adoptSessionMedia,
  adoptTarget,
  MEDIA_DIR,
  mediaManifest,
  THUMB_NAME,
} from "./workspace-snapshots"
import { workspaceVideoPath, workspaceVideoResponse } from "./workspace-video"

const PROXY_WS_QUEUE_MAX_MESSAGES = 64
const PROXY_WS_QUEUE_MAX_BYTES = 1024 * 1024
const PROXY_WS_CONNECT_TIMEOUT_MS = 15_000

function safeCloseSocket(
  ws: { close: (code?: number, reason?: string) => void },
  code?: number,
  reason?: string,
) {
  try {
    if (code !== undefined) ws.close(code, reason)
    else ws.close()
  } catch {
    // Already closing or closed.
  }
}

type ProxySocket = {
  previewHeaders?: Record<string, string>
  upstreamHeaders?: Record<string, string>
  kind: "proxy"
  target: string
  upstream: WebSocket | null
  connectTimer?: ReturnType<typeof setTimeout> | null
  queue: (string | Buffer)[]
  queueBytes?: number
  onOpen?: (close: (code?: number, reason?: string) => void) => boolean | void
  onActivity?: () => boolean | void
  onClose?: () => void
}

type LoginSocket = {
  kind: "login"
  sessionId: string
  cols: number
  rows: number
}

type EventsSocket = Required<EventsSocketData>

type SocketData =
  | import("./nodes/screen-socket").ScreenSocket
  | RoomSocket
  | ProxySocket
  | LoginSocket
  | ReturnType<typeof projectTerminal>
  | EventsSocket
  | DictationSocket
  | CompanionSocket

type LoginSocketRef = Pick<
  Bun.ServerWebSocket<unknown>,
  "send" | "getBufferedAmount" | "close"
>

type AccountLoginConfig = {
  scope: OauthAccountScope
  provider: OauthProviderId
  stagingHome: string
  label: string | null
  replaceAccountId: string | null
  activateOnSuccess?: boolean
  cleaned: boolean
}

type ManagedLogin = {
  id: string
  userId: string
  hash: string
  current: () => boolean
  provider?: string
  method?: string
  cli?: CliId
  // Present for isolated multi-account staged logins (`POST /api/providers/accounts/login`).
  accountLogin?: AccountLoginConfig
  socket?: LoginSocketRef
  proc?: ReturnType<typeof spawnLogin>
  finishing?: boolean
  capturing?: boolean
  stopBrowser?: () => void
  urls: string[]
  flush?: ReturnType<typeof setTimeout>
  timer?: ReturnType<typeof setTimeout>
}

function usesPort1455(provider?: string): boolean {
  return provider === "openai" || provider === "codex"
}

function sendLoginFrame(ws: LoginSocketRef, data: string | Uint8Array) {
  try {
    return (
      ws.getBufferedAmount() + data.length <= 2 * 1024 * 1024 &&
      ws.send(data) !== 0
    )
  } catch {
    return false
  }
}

function closeLoginSocket(ws: LoginSocketRef, code: number) {
  try {
    ws.close(code)
  } catch {}
}

class AccountProviderLogins {
  private logins = new Map<string, ManagedLogin>()
  private pendingReservations = new Map<
    string,
    { userId: string; provider?: string; scope: OauthAccountScope }
  >()
  private browsers = new Set<string>()
  constructor(
    private db: Db,
    private hub: EventHub,
  ) {}

  hasConflictingActiveLogin(
    userId: string,
    provider: string | undefined,
    scope: OauthAccountScope = "personal",
  ): boolean {
    for (const r of this.pendingReservations.values()) {
      if (r.userId !== userId) continue
      if (provider && r.provider === provider && r.scope === scope) return true
      if (usesPort1455(provider) && usesPort1455(r.provider)) return true
    }
    for (const s of this.logins.values()) {
      if (s.userId !== userId) continue
      if (s.finishing && !s.capturing) continue
      const sScope = s.accountLogin?.scope ?? "personal"
      if (provider && s.provider === provider && sScope === scope) return true
      if (usesPort1455(provider) && usesPort1455(s.provider)) return true
    }
    return false
  }

  reserve(
    id: string,
    userId: string,
    provider: string | undefined,
    scope: OauthAccountScope,
  ) {
    this.pendingReservations.set(id, { userId, provider, scope })
  }

  releaseReservation(id: string) {
    this.pendingReservations.delete(id)
  }

  private cleanupStaging(login: ManagedLogin): void {
    const staged = login.accountLogin
    if (!staged || staged.cleaned) return
    staged.cleaned = true
    void cleanupOauthStagingHome(login.userId, staged.stagingHome).catch(
      () => {},
    )
  }

  create(
    userId: string,
    hash: string,
    current: () => boolean,
    provider?: string,
    method?: string,
    options?: {
      id?: string
      accountLogin?: AccountLoginConfig
    },
  ) {
    const id = options?.id ?? crypto.randomUUID()
    const login: ManagedLogin = {
      id,
      userId,
      hash,
      current,
      provider,
      method,
      cli: isCliProviderId(provider) ? provider : undefined,
      accountLogin: options?.accountLogin,
      urls: [],
    }
    login.timer = setTimeout(() => this.retire(login), 30_000)
    login.timer.unref()
    this.logins.set(id, login)
    return id
  }

  shutdown() {
    for (const login of this.logins.values()) this.retire(login, 1001)
  }

  find(id: string, userId: string, hash: string) {
    const login = this.logins.get(id)
    if (
      !login ||
      login.userId !== userId ||
      login.hash !== hash ||
      !this.live(login)
    )
      return
    return login
  }

  private live(login: ManagedLogin) {
    if (this.logins.get(login.id) !== login) return false
    if (login.current()) return true
    this.retire(login, 1008)
    return false
  }

  private retire(login: ManagedLogin, code = 1000) {
    if (!this.logins.delete(login.id)) return
    clearTimeout(login.timer)
    clearTimeout(login.flush)
    login.stopBrowser?.()
    login.proc?.close()
    if (!login.capturing) this.cleanupStaging(login)
    if (login.socket) closeLoginSocket(login.socket, code)
  }

  private publish(login: ManagedLogin, data: string | Uint8Array) {
    if (login.socket && !sendLoginFrame(login.socket, data))
      this.retire(login, 1013)
  }

  open(ws: LoginSocketRef, id: string, cols: number, rows: number) {
    const login = this.logins.get(id)
    if (!login || !this.live(login)) return closeLoginSocket(ws, 1008)
    if (login.socket) return closeLoginSocket(ws, 1008)
    login.socket = ws
    clearTimeout(login.timer)
    // The terminal and its viewer can both be quiet while waiting for approval.
    login.timer = setInterval(() => {
      if (!login.capturing) this.live(login)
    }, 2000)
    login.timer.unref()
    const scanner = createLoginUrlScanner()
    const links = (fresh: string[]) => {
      if (fresh.every(isLocalUrl)) return
      login.urls = scanner.urls().filter((u) => !isLocalUrl(u))
      this.publish(
        login,
        JSON.stringify({
          op: "urls",
          urls: login.urls,
          desktop: desktopLoginLinks(login.urls, login.method, login.provider),
        }),
      )
    }
    const onData = (data: Uint8Array) => {
      if (login.finishing || !this.live(login)) return
      clearTimeout(login.flush)
      links(scanner.push(data))
      if (!this.logins.has(id)) return
      login.flush = setTimeout(() => {
        if (!login.finishing && this.live(login)) links(scanner.flush())
      }, 350)
      login.flush.unref()
      this.publish(login, data)
    }
    const stagingHome = login.accountLogin?.stagingHome
    try {
      const proc = login.cli
        ? spawnCliLogin(login.userId, login.cli, {
            ...(stagingHome ? { stagingHome } : {}),
            cols,
            rows,
            onData,
          })
        : spawnLogin(login.userId, {
            provider: login.provider,
            method: login.method,
            ...(stagingHome ? { stagingHome } : {}),
            cols,
            rows,
            onData,
          })
      if (!this.logins.has(id)) {
        proc.close()
        return
      }
      login.proc = proc
      void proc.exited
        .then((code) => this.finish(login, code))
        .catch(() => this.failed(login))
    } catch {
      this.failed(login)
    }
  }

  private failed(login: ManagedLogin) {
    if (!this.live(login)) return
    this.publish(login, ttyExitFrame(1, "login unavailable"))
    this.retire(login, 1011)
  }

  write(ws: LoginSocketRef, id: string, message: string | Buffer) {
    const login = this.logins.get(id)
    if (
      !login?.proc ||
      login.socket !== ws ||
      login.finishing ||
      !this.live(login)
    )
      return
    try {
      if (typeof message !== "string") return login.proc.write(message)
      if (message.length > 256) return this.retire(login, 1009)
      const size = parseTtyControl(message)
      if (size) login.proc.resize(size.cols, size.rows)
    } catch {
      this.failed(login)
    }
  }

  disconnect(ws: LoginSocketRef, id: string) {
    const login = this.logins.get(id)
    if (login?.socket !== ws) return
    if (login.capturing) {
      login.socket = undefined
      return
    }
    this.retire(login)
  }

  async browser(
    login: ManagedLogin,
    key: string,
    req: Request,
    upgrade: (
      target: string,
      active: () => boolean,
      stop: () => void,
    ) => boolean,
  ) {
    const { userId } = login
    const links = desktopLoginLinks(login.urls, login.method, login.provider)
    const link = Object.keys(links).find((url) => links[url] === key)
    if (!link || !login.socket || login.finishing || !this.live(login))
      return Response.json({ error: "inactive login link" }, { status: 404 })
    const notify = () => {
      if (this.live(login) && !login.finishing)
        this.publish(login, JSON.stringify({ op: "browser-error" }))
    }
    if (this.browsers.has(userId)) {
      notify()
      return Response.json(
        { error: "sign-in browser already open" },
        { status: 409 },
      )
    }
    this.browsers.add(userId)
    const starting = startLoginBrowser(userId, link)
    const stop = () => {
      if (login.stopBrowser !== stop) return
      login.stopBrowser = undefined
      void starting
        .then((view) => view.close())
        .catch(() => {})
        .finally(() => this.browsers.delete(userId))
    }
    login.stopBrowser = stop
    const active = () => {
      if (login.stopBrowser !== stop) return false
      if (!this.live(login)) return false
      if (login.accountLogin?.scope === "team") {
        const owner = this.db.userById(userId)
        if (!owner || owner.role !== "admin" || teamMode(this.db) !== "team") {
          this.retire(login, 1008)
          return false
        }
      }
      return true
    }
    try {
      const { target } = await starting
      if (!req.signal.aborted && active() && upgrade(target, active, stop))
        return
    } catch {
      // A browser launch error may contain private desktop details.
    }
    stop()
    notify()
    return Response.json(
      { error: "sign-in browser unavailable" },
      { status: 503 },
    )
  }

  private async finish(login: ManagedLogin, code: number) {
    if (!this.live(login)) return
    login.finishing = true
    login.capturing = true
    clearTimeout(login.flush)
    login.stopBrowser?.()
    let finalCode = code
    let note: string | undefined
    try {
      if (login.accountLogin) {
        if (code === 0) {
          const owner = this.db.userById(login.userId)
          const authOk =
            Boolean(owner) &&
            !owner!.disabled &&
            !owner!.mustChangePassword &&
            !teamWriteLocked(this.db, owner!.role) &&
            (login.accountLogin.scope !== "team" ||
              (owner!.role === "admin" && teamMode(this.db) === "team")) &&
            login.current()
          if (!authOk) {
            finalCode = 1
            note = "Sign-in rejected: account permissions changed during login."
          } else {
            const captured = await captureAndStoreStagedLogin(
              this.db,
              {
                userId: login.userId,
                scope: login.accountLogin.scope,
                provider: login.accountLogin.provider,
                stagingHome: login.accountLogin.stagingHome,
                label: login.accountLogin.label,
                replaceAccountId: login.accountLogin.replaceAccountId,
                activateOnSuccess: login.accountLogin.activateOnSuccess,
              },
              this.hub,
            )
            if (!captured.ok) {
              finalCode = 1
              note = captured.message
            } else if (captured.note) {
              note = captured.note
            }
          }
        }
      } else if (code === 0) {
        const { userId, current } = login
        if (login.cli) {
          const row = this.db.desktop(userId)
          if (row)
            await syncCliAuth(
              userId,
              basic(row.opencodePassword).authorization,
              current,
            ).catch(() => null)
          if (!this.live(login)) return
        }
        if (isOauthProviderId(login.provider)) {
          await captureLegacyLoginIntoAccount(
            this.db,
            userId,
            login.provider,
            this.hub,
          ).catch(() => null)
          if (!this.live(login)) return
        }
        if (!login.cli && teamMode(this.db) === "team") {
          // Team writes require a live admin even if the desktop capture
          // has to wait behind another configuration change.
          void refreshTeamOpencodeAuth(this.db, userId, this.hub, {
            authorized: current,
          }).catch(() =>
            console.warn("Team authentication refresh after login failed"),
          )
        }
        try {
          await restartOpencode(userId, { db: this.db, hub: this.hub, current })
        } catch {
          note = "provider saved, but OpenCode did not restart"
        }
      }
      if (!this.live(login)) return
      this.publish(login, ttyExitFrame(finalCode, note))
    } finally {
      login.capturing = false
      this.cleanupStaging(login)
      this.retire(login)
    }
  }
}

const approvals = new ResetApprovals()
setInterval(() => approvals.sweep(), 60_000).unref?.()

const MAX_PROJECT_FILE_CHARS = 4 * 1024 * 1024

function json(body: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(body, { status, headers })
}

function publicProviderAuth(auth: unknown) {
  if (!auth || typeof auth !== "object") return {}
  const out: Record<string, { type?: string; label?: string }[]> = {}
  for (const [id, methods] of Object.entries(auth as Record<string, unknown>)) {
    if (!Array.isArray(methods)) continue
    out[id] = methods.flatMap((method) => {
      if (!method || typeof method !== "object") return []
      const row = method as Record<string, unknown>
      return [
        {
          ...(typeof row.type === "string" ? { type: row.type } : {}),
          ...(typeof row.label === "string" ? { label: row.label } : {}),
        },
      ]
    })
  }
  return out
}

function cookie(token: string, maxAge: number) {
  const secure = cookieSecure ? "; Secure" : ""
  return `ob_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`
}

function readCookie(req: Request) {
  const raw = req.headers.get("cookie") ?? ""
  const part = raw
    .split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith("ob_session="))
  return part?.slice("ob_session=".length) ?? ""
}

function desktopSessionHash(req: Request) {
  return req.headers.has("x-open-bot-desktop-handle") ? sha256(readCookie(req)) : undefined
}

function userFrom(req: Request, db: Db) {
  const token = readCookie(req)
  if (!token) return null
  const session = db.sessionByHash(sha256(token))
  if (!session || session.expiresAt < Date.now()) return null
  return db.userById(session.userId)
}

// Why a session cookie failed to resolve to a user — surfaced on the 401 so
// the dashboard can say something actionable ("cookie not sent — insecure
// context or blocked cookies") instead of a bare "unauthorized".
function sessionAuthError(req: Request, db: Db): string {
  const token = readCookie(req)
  if (!token) return "no_cookie"
  const session = db.sessionByHash(sha256(token))
  if (!session) return "invalid_session"
  if (session.expiresAt < Date.now()) return "expired_session"
  return "invalid_user"
}

function userFromLlmToken(req: Request, db: Db) {
  const header = req.headers.get("authorization") ?? ""
  if (!/^Bearer\s+/i.test(header)) return null
  const userId = db.userIdByLlmToken(header.replace(/^Bearer\s+/i, ""))
  if (!userId) return null
  const user = db.userById(userId)
  if (!user || user.disabled) return null
  return user
}

/**
 * The passive health answer for GET /api/viking/health — one builder for the
 * dashboard's session route and the agent's LLM-token route (#273). Never
 * wakes a sleeping desktop: OpenViking is a desktop sidecar, so an asleep
 * desktop is a health answer, not something to start.
 */
async function vikingHealthAnswer(
  db: Db,
  userId: string,
): Promise<
  VikingHealth & {
    mode?: "personal" | "shared"
    deployment?: "managed" | "external"
    projectsCount?: number
  }
> {
  const checkedAt = Date.now()
  const backends = vikingBackendNames(
    resolveVikingProvider(db, userId)?.value ?? null,
  )
  const backendFields: Partial<VikingHealth> = backends
    ? {
        embeddingProvider: backends.embeddingProvider,
        embeddingModel: backends.embeddingModel,
        vlmSource: backends.vlmSource,
        vlmProvider: backends.vlmProvider,
        vlmBackend: backends.vlmBackend,
        vlmModel: backends.vlmModel,
      }
    : {}
  const unreachable = (
    status: VikingHealth["status"],
    detail: string,
    extra: Record<string, unknown> = {},
  ) => ({
    status,
    detail,
    errors: [],
    components: [],
    checkedAt,
    semantic: null,
    ...backendFields,
    ...extra,
  })
  if (sharedVikingActive(db)) {
    const user = db.userById(userId)
    const cfg = getTeamConfig(db).sharedViking
    const projectsCount = user
      ? accessibleVikingProjects(db, user, false).length
      : 0
    const sharedMeta = {
      mode: "shared" as const,
      deployment: cfg.deployment,
      projectsCount,
    }
    try {
      const target = await resolveVikingTargetForUser(
        db,
        userId,
        user?.role ?? "user",
      )
      const peerId = `user-${names(userId).key}`
      const semanticHeaders = await target.headersFor({
        accountId: COMPANY_ACCOUNT_ID,
        actorPeerId: peerId,
      })
      const observerHeaders =
        target.authMode === "trusted"
          ? await target.headersFor({
              accountId: COMPANY_ACCOUNT_ID,
              role: "admin",
            })
          : { "x-api-key": target.rootKey }
      const health = await probeVikingHealth(
        target.baseUrl,
        target.rootKey,
        fetch,
        {
          peerId,
          observerHeaders,
          semanticHeaders,
          sharedMode: true,
        },
      )
      return {
        ...health,
        ...(user?.role !== "admin" ? { components: [] } : {}),
        ...backendFields,
        ...sharedMeta,
      }
    } catch (error) {
      const why = failureDetail(error)
      return unreachable(
        "down",
        `the shared OpenViking server is unreachable${why ? `: ${why}` : ""}`,
        sharedMeta,
      )
    }
  }
  const phase = await desktopPhase(userId)
  if (phase !== "running")
    return unreachable(
      phase === "starting" ? "starting" : "asleep",
      phase === "starting"
        ? "the desktop is starting — OpenViking comes up with it"
        : "OpenViking sleeps with the desktop — start the desktop to bring it up",
    )
  const desktop = db.desktop(userId)
  if (!desktop)
    return unreachable("asleep", "no desktop exists for this user yet")
  try {
    const base = await endpoint(userId, "viking", 1933)
    return {
      ...(await probeVikingHealth(base, desktop.vikingKey, fetch, {
        peerId: `user-${names(userId).key}`,
      })),
      ...backendFields,
    }
  } catch (error) {
    const why = failureDetail(error)
    return unreachable(
      "down",
      `the OpenViking container is unreachable${why ? `: ${why}` : ""}`,
    )
  }
}

async function readJson(req: Request, maxBytes = DEFAULT_JSON_BODY_MAX) {
  return readBoundedJson(req, maxBytes)
}

// Team mode GETs report key state from the resolved (overlay-authoritative)
// value; personal mode keeps the raw saved row.
function hasKey(shared: boolean, saved: string, resolved: string): boolean {
  return shared ? resolved !== "" : saved !== ""
}

const loginHits = new Map<string, number[]>()
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_WINDOW_MAX = 8

function clientIp(req: Request) {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "local"
  )
}

function loginKey(req: Request, email: string) {
  return `${clientIp(req)}\0${email}`
}

function recentLoginHits(key: string) {
  const now = Date.now()
  const recent = (loginHits.get(key) ?? []).filter(
    (at) => now - at < LOGIN_WINDOW_MS,
  )
  loginHits.set(key, recent)
  return recent
}

const loginChecks = new Map<string, number>()
function loginLimited(req: Request, email: string) {
  const key = loginKey(req, email)
  return recentLoginHits(key).length + (loginChecks.get(key) ?? 0) >= LOGIN_WINDOW_MAX
}

function noteLoginFailure(req: Request, email: string) {
  const key = loginKey(req, email)
  const recent = recentLoginHits(key)
  recent.push(Date.now())
  loginHits.set(key, recent)
}

function passwordChangeBlocked(
  user: { mustChangePassword: boolean },
  pathname: string,
) {
  if (!user.mustChangePassword) return false
  return (
    pathname !== "/api/me" &&
    pathname !== "/api/auth/credentials" &&
    pathname !== "/api/auth/logout"
  )
}

// Give up if the desktop does not return response headers within this budget;
// the body stream itself is unbounded once headers arrive.
const PROXY_HEADERS_TIMEOUT = 10_000

// Bun fetch connect failures. Only these are safe to retry: the request never
// reached the desktop, so redelivery cannot duplicate work. "socket connection
// was closed" is deliberately excluded — the request may have been delivered.
const PROXY_CONNECT_ERROR =
  /unable to connect|typo in the url|econnrefused|connection refused|fetch failed/i

async function proxy(
  req: Request,
  targetBase: string,
  strip: string,
  extra?: HeadersInit,
  body?: string,
) {
  const url = new URL(req.url)
  const path = (strip ? url.pathname.replace(strip, "") : url.pathname) || "/"
  const dest = new URL(
    `${path.startsWith("/") ? path : `/${path}`}${url.search}`,
    targetBase,
  )
  const headers = new Headers(req.headers)
  headers.delete("host")
  headers.delete("accept-encoding")
  headers.delete("x-open-bot-message-approval")
  headers.delete("x-open-bot-queue-if-busy")
  if (body !== undefined) headers.delete("content-length")
  if (extra) {
    for (const [key, value] of new Headers(extra)) headers.set(key, value)
  }
  // Never automatically retry non-idempotent methods (POST/PUT/PATCH/DELETE):
  // a mid-flight "fetch failed" after upstream accepted a prompt_async would
  // duplicate the user message.
  const retryable =
    req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS"
  // Synchronous POST /session/:id/message and SSE /event can legitimately hold
  // response headers open longer than 10s; rely on req.signal for those.
  const useHeadersTimeout =
    !(req.method === "POST" && /\/session\/[^/]+\/message$/.test(path)) &&
    path !== "/event"
  const send = () => {
    const abort = new AbortController()
    const timer = useHeadersTimeout
      ? setTimeout(() => abort.abort(), PROXY_HEADERS_TIMEOUT)
      : null
    const signal = req.signal
      ? AbortSignal.any([req.signal, abort.signal])
      : abort.signal
    return fetch(dest, {
      method: req.method,
      headers,
      signal,
      body:
        body !== undefined
          ? body
          : req.method === "GET" || req.method === "HEAD"
            ? undefined
            : req.body,
      duplex: body !== undefined ? undefined : "half",
    } as RequestInit).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }
  let upstream: Response
  try {
    upstream = await send()
  } catch (error) {
    if (
      !retryable ||
      !(error instanceof Error) ||
      !PROXY_CONNECT_ERROR.test(error.message)
    ) {
      throw error
    }
    await Bun.sleep(300)
    upstream = await send()
  }
  const out = new Headers(upstream.headers)
  out.delete("content-encoding")
  out.delete("content-length")
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  })
}

async function createOpencodeSession(
  req: Request,
  base: string,
  auth: HeadersInit,
  db: Db,
  user: User,
  hub?: EventHub,
) {
  const userId = user.id
  const parsed = await readJson(req).catch((err) => {
    if (err instanceof HttpError) throw err
    return {} as Record<string, unknown>
  })
  const raw =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  const personaId =
    typeof raw.personaId === "string" ? raw.personaId.trim() : ""
  if (personaId && !resolvePersona(db, userId, personaId))
    return json({ error: "unknown personality" }, 400)
  let dirId: string | null = null
  if (raw.dirId != null) {
    if (typeof raw.dirId !== "string")
      return json({ error: "dirId must be a string" }, 400)
    if (!db.threadDirById(raw.dirId, userId))
      return json({ error: "unknown folder" }, 400)
    dirId = raw.dirId
  }
  // Project focus: the blank composer can focus the new thread on either a
  // local desktop project (`local:<id>`) or a shared company project before its
  // first prompt, so that prompt already carries the project's guidance.
  let projectId: string | null = null
  if (raw.projectId != null) {
    if (typeof raw.projectId !== "string")
      return json({ error: "projectId must be a string" }, 400)
    const ref = raw.projectId.trim()
    if (ref && ref !== "none") {
      const resolved = resolveUserBoundProjectRef(db, user, ref)
      if ("error" in resolved)
        return json({ error: resolved.error }, resolved.errorStatus)
      projectId = resolved.project.storedId
    }
  }
  // steps:"unlimited" binds the new session to the no-step-cap agent variant
  // (same contract as POST /api/threads); a raw agent field is not accepted —
  // the web speaks the steps semantic, the control plane owns the mapping.
  if (raw.steps !== undefined && raw.steps !== "unlimited")
    return json({ error: 'steps must be "unlimited" or omitted' }, 400)
  // The blank composer's model/effort pick becomes this new thread's own
  // pick (never the desktop default). A team-locked or provably invalid
  // pick is dropped, never blocks creation — the client re-reads the
  // thread's effective model before its first prompt.
  let threadPick: ThreadModelChoice | null = null
  if (raw.model !== undefined || raw.thinkingEffort !== undefined) {
    let providerID: string | null = null
    let modelID: string | null = null
    if (raw.model !== undefined && raw.model !== null) {
      const model = raw.model
      if (typeof model !== "object" || Array.isArray(model))
        return json({ error: "invalid model" }, 400)
      const record = model as Record<string, unknown>
      providerID =
        typeof record.providerID === "string" ? record.providerID : ""
      modelID = typeof record.modelID === "string" ? record.modelID : ""
      if (!providerID || !modelID) return json({ error: "invalid model" }, 400)
    }
    const rawEffort = raw.thinkingEffort
    if (
      rawEffort !== undefined &&
      rawEffort !== null &&
      typeof rawEffort !== "string"
    )
      return json({ error: "invalid thinking effort" }, 400)
    const effort =
      typeof rawEffort === "string" && rawEffort.trim() !== ""
        ? rawEffort.trim()
        : null
    if (effort && effort.length > 32)
      return json({ error: "invalid thinking effort" }, 400)
    if (providerID || effort) threadPick = { providerID, modelID, effort }
    const team = getTeamConfig(db)
    if (
      threadPick &&
      team.mode === "team" &&
      team.lockModelPicker &&
      user.role !== "admin"
    )
      threadPick = null
    if (threadPick) {
      if (retiredChatModel(threadPick.providerID, threadPick.modelID))
        return json({ code: "model_retired", error: "This chat model has retired. Choose another model." }, 409)
      const invalid = await validateModelChoice(db, userId, threadPick)
      if (invalid && threadPick.providerID?.startsWith(pluginPrefix))
        return json({ error: invalid }, 409)
      if (invalid) threadPick = null
    }
  }
  const rest = { ...raw }
  delete rest.personaId
  delete rest.dirId
  delete rest.projectId
  delete rest.draftId
  delete rest.agent
  delete rest.model
  delete rest.thinkingEffort
  if (raw.steps === "unlimited") rest.agent = UNLIMITED_STEPS_AGENT
  // Persona skill scopes ride the session-create body as opencode permission
  // rules — one write, no restart, persisted in opencode.db. Built-in
  // personas apply like any other persona (the Assistant contributes only
  // MCP rules — its skills are locked to all).
  if (personaId) {
    const ruleset = await personaScope(
      db,
      userId,
      resolvePersona(db, userId, personaId),
    )
    if (ruleset && ruleset.length > 0) rest.permission = ruleset
  }
  const headers = new Headers(auth)
  headers.set("content-type", "application/json")
  const upstream = await fetch(new URL("/session", base), {
    method: "POST",
    headers,
    body: JSON.stringify(rest),
  })
  const text = await upstream.text()
  if (upstream.ok && dirId) {
    try {
      const created = JSON.parse(text) as { id?: string }
      if (created.id) db.setThreadDir(userId, created.id, dirId)
    } catch {
      // return the upstream body even if the folder cannot be stored
    }
  }
  if (upstream.ok && personaId) {
    try {
      const created = JSON.parse(text) as { id?: string }
      if (created.id) db.setThreadPersona(userId, created.id, personaId)
    } catch {
      // return the upstream body even if the id cannot be stored
    }
  }
  if (upstream.ok && projectId) {
    try {
      const created = JSON.parse(text) as { id?: string }
      if (created.id) db.setThreadVikingProject(userId, created.id, projectId)
    } catch {
      // return the upstream body even if the binding cannot be stored
    }
  }
  // The step-cap binding is stored, not only sent on the create body:
  // opencode reads a turn's agent off each prompt, and the dashboard's
  // prompts re-apply the stored one (#168) — without this row the
  // « Sans limite d'étapes » checkbox capped every turn after the first.
  const threadAgent = raw.steps === "unlimited" ? UNLIMITED_STEPS_AGENT : null
  if (upstream.ok && (threadPick || threadAgent)) {
    try {
      const created = JSON.parse(text) as { id?: string }
      if (created.id)
        db.setThreadModel({
          userId,
          sessionId: created.id,
          providerId: threadPick?.providerID ?? null,
          modelId: threadPick?.modelID ?? null,
          effort: threadPick?.effort ?? null,
          ...(threadAgent ? { agent: threadAgent } : {}),
        })
    } catch {
      // return the upstream body even if the pick cannot be stored
    }
  }
  if (upstream.ok) {
    consumeThreadDraft(db, userId, raw.draftId, hub)
  }
  return new Response(text, {
    status: upstream.status,
    headers: {
      "content-type":
        upstream.headers.get("content-type") ?? "application/json",
    },
  })
}

async function applySystem1(userId: string, value: System1Provider | null) {
  try {
    const applied = await syncSystem1(userId, value)
    return { ok: true, applied }
  } catch (error) {
    const message = error instanceof Error ? error.message : "apply failed"
    throw new HttpError(
      502,
      `Saved, but the desktop did not receive the provider: ${message}`,
      "system1_apply",
    )
  }
}

async function applyImageAuth(userId: string, value: ImageProvider) {
  try {
    const applied = await syncImageAuth(userId, {
      provider: value.provider,
      accountId: value.accountId,
      token: value.apiKey,
      model: value.model,
    })
    return { ok: true, applied }
  } catch (error) {
    const message = error instanceof Error ? error.message : "apply failed"
    throw new HttpError(
      502,
      `Saved, but the desktop did not receive credentials: ${message}`,
      "image_auth_apply",
    )
  }
}

async function applyVideoAuth(userId: string, value: VideoProvider) {
  try {
    const applied = await syncVideoAuth(userId, {
      provider: value.provider,
      accountId: value.accountId,
      token: value.apiKey,
      model: value.model,
    })
    return { ok: true, applied }
  } catch (error) {
    const message = error instanceof Error ? error.message : "apply failed"
    throw new HttpError(
      502,
      `Saved, but the desktop did not receive credentials: ${message}`,
      "video_auth_apply",
    )
  }
}

async function applyModel3dAuth(userId: string, value: Model3dProvider) {
  try {
    const applied = await syncModel3dAuth(userId, {
      provider: value.provider,
      accountId: value.accountId,
      token: value.apiKey,
      model: value.model,
    })
    return { ok: true, applied }
  } catch (error) {
    const message = error instanceof Error ? error.message : "apply failed"
    throw new HttpError(
      502,
      `Saved, but the desktop did not receive credentials: ${message}`,
      "model3d_auth_apply",
    )
  }
}

async function applyVaultChange(
  user: User,
  db: Db,
  changed: { slug: string; key: string },
  revoke: ChatKeyEntry[] = [],
  hub?: EventHub,
) {
  const applied: Record<string, unknown> = {}
  const image = resolveImageProvider(db, user.id)
  if (image && imageVaultSlug(image.value.provider) === changed.slug) {
    try {
      applied.image = await syncImageAuth(
        user.id,
        image.value.apiKey
          ? {
              provider: image.value.provider,
              accountId: image.value.accountId,
              token: image.value.apiKey,
              model: image.value.model,
            }
          : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing cf-ai setup")) applied.imageError = message
    }
  }
  const video = resolveVideoProvider(db, user.id)
  if (video && videoVaultSlug(video.value.provider) === changed.slug) {
    try {
      applied.video = await syncVideoAuth(
        user.id,
        video.value.apiKey
          ? {
              provider: video.value.provider,
              accountId: video.value.accountId,
              token: video.value.apiKey,
              model: video.value.model,
            }
          : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing video setup")) applied.videoError = message
    }
  }
  const model3d = resolveModel3dProvider(db, user.id)
  if (model3d && model3dVaultSlug(model3d.value.provider) === changed.slug) {
    try {
      applied.model3d = await syncModel3dAuth(
        user.id,
        model3d.value.apiKey
          ? {
              provider: model3d.value.provider,
              accountId: model3d.value.accountId,
              token: model3d.value.apiKey,
              model: model3d.value.model,
            }
          : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing model3d setup")) {
        applied.model3dError = message
      }
    }
  }
  const system1 = resolveSystem1(db, user.id)
  if (system1 && system1VaultSlug(system1.value.provider) === changed.slug) {
    const spec = system1ProviderById(system1.value.provider)
    const usable = Boolean(system1.value.apiKey) || !spec?.keyRequired
    try {
      applied.system1 = await syncSystem1(
        user.id,
        usable ? system1.value : null,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing system1 setup")) {
        applied.system1Error = message
      }
    }
  }
  const watchdog = resolveWatchdogConfig(db, user.id)
  const watchdogSpec = watchdogProviderById(watchdog.value.provider)
  if (watchdogSpec && watchdogSpec.vaultSlug === changed.slug) {
    try {
      // Full payload even when the vault emptied: the toggles must survive.
      applied.watchdog = await syncWatchdogConfig(
        user.id,
        watchdogContainerPayload(watchdog.value),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing watchdog setup")) {
        applied.watchdogError = message
      }
    }
  }
  if (keyVaultSpecById(changed.slug)?.chatProvider) {
    const desktop = db.desktop(user.id)
    if (desktop) {
      try {
        const chat = await syncChatAuth(
          user.id,
          basic(desktop.opencodePassword).authorization,
          changed.key ? [{ slug: changed.slug, key: changed.key }] : [],
          revoke,
        )
        applied.chat = chat
        if (chat.applied) await restartOpencode(user.id, { db, desktop, hub })
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        if (!message.includes("missing chat setup")) {
          applied.chatError = message
        }
      }
    }
  }
  const viking = resolveVikingProvider(db, user.id)
  const vikingSlugs = viking
    ? [
        vikingEmbedVaultSlug(viking.value.embedProvider),
        viking.value.vlmSource === "opencode"
          ? (OPENCODE_VLM_PROVIDERS[viking.value.vlmProvider.trim()]
              ?.vaultSlug ?? "")
          : "",
      ].filter(Boolean)
    : []
  if (viking && vikingSlugs.includes(changed.slug)) {
    const desktop = db.desktop(user.id)
    if (desktop) {
      try {
        const auth = resolveDesktopProviders(db, user.id)
        applied.viking = await syncViking(
          user.id,
          desktop,
          auth.viking,
          auth.chatKeys,
          auth.teamOpencodeAuth,
          db,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        applied.vikingError = message
      }
    }
  }
  const failedVaultResync = await resyncPluginsForVaultSlug(
    db,
    user,
    changed.slug,
  )
  if (failedVaultResync.length > 0) {
    applied.pluginVaultResync = failedVaultResync
  }
  return applied
}

// Plugin-declared vault keys that are not shared provider slugs, rendered as
// Keys-tab catalog entries so every key on the account is managed in one place.
function pluginKeyBySlug(db: Db, userId: string, slug: string) {
  return pluginVaultKeys(db.installedPlugins(userId)).find(
    (key) => key.slug === slug,
  )
}

function pluginKeyCatalog(db: Db, userId: string) {
  return pluginVaultKeys(db.installedPlugins(userId)).map((key) => ({
    id: key.slug,
    label: key.slug,
    description: `API key declared by the ${key.pluginNames.join(", ")} plugin${
      key.pluginNames.length > 1 ? "s" : ""
    }${key.enabled ? "" : " (plugin disabled — the key is kept)"}.`,
    chatProvider: false,
    fields: [
      {
        id: "apiKey",
        label: "API key",
        placeholder: `${key.slug} API key`,
        required: true,
        secret: true,
      },
      {
        id: "accountId",
        label: "Account ID",
        placeholder: "Account ID (optional)",
        required: false,
      },
      {
        id: "baseUrl",
        label: "Base URL",
        placeholder: "Base URL (optional)",
        required: false,
      },
    ],
    usedBy: key.pluginNames.map((name) => `Plugin · ${name}`),
    plugin: true,
    pluginIds: key.pluginIds,
    access: key.access,
    enabled: key.enabled,
  }))
}

// Team mode overlays the chat model: a locked picker forces the team
// {provider, model} on non-admins; otherwise the personal selection wins
// once set and the team value is only the default.
function effectiveSelection(db: Db, user: User) {
  const desktop = db.desktop(user.id)
  const team = getTeamConfig(db)
  const overlay = team.mode === "team" ? team.providers.chat : undefined
  const locked =
    team.mode === "team" && team.lockModelPicker && user.role !== "admin"
  return {
    provider: locked
      ? (overlay?.provider ?? desktop?.selectedProvider ?? null)
      : (desktop?.selectedProvider ?? overlay?.provider ?? null),
    model: locked
      ? (overlay?.model ?? desktop?.selectedModel ?? null)
      : (desktop?.selectedModel ?? overlay?.model ?? null),
  }
}

/**
 * Effective model + effort for one dashboard thread, plus the explicit
 * per-thread pick (`thread`, null halves = desktop default). The team
 * lock wins over any stored pick, mirroring /api/me.
 */
function threadModelPayload(db: Db, user: User, sessionId: string) {
  const desktop = db.desktop(user.id)
  const selection = effectiveSelection(db, user)
  const team = getTeamConfig(db)
  const locked =
    team.mode === "team" && team.lockModelPicker && user.role !== "admin"
  const resolved = resolveThreadModel(
    locked ? null : db.threadModel(user.id, sessionId),
    {
      providerID: selection.provider,
      modelID: selection.model,
      thinkingEffort: desktop?.thinkingEffort ?? null,
    },
  )
  return {
    model: {
      providerID: resolved.providerID,
      modelID: resolved.modelID,
      thinkingEffort: resolved.thinkingEffort,
    },
    thread: resolved.thread
      ? {
          providerID: resolved.thread.providerID,
          modelID: resolved.thread.modelID,
          thinkingEffort: resolved.thread.effort,
        }
      : null,
  }
}

/** Optional `sessionId` on a model/thinking PUT body; "" = desktop-wide. */
function bodySessionId(body: Record<string, unknown>): string | null {
  const raw = body.sessionId
  if (raw === undefined || raw === null || raw === "") return ""
  if (typeof raw !== "string") return null
  return raw.trim()
}

async function skillsClient(
  user: User,
  db: Db,
  wake = true,
  scope: SkillScopeTarget = { kind: "personal" },
) {
  if (sharedVikingActive(db)) {
    const target = await resolveVikingTargetForUser(db, user.id, user.role)
    const accountId =
      scope.kind === "project" ? scope.accountId : COMPANY_ACCOUNT_ID
    const effectiveRole: "admin" | "user" =
      scope.kind === "company"
        ? canWriteCompanySpace(db, user)
          ? "admin"
          : "user"
        : scope.kind === "project"
          ? resolveUserProjectAccess(db, user, scope.slug)?.canWrite
            ? "admin"
            : "user"
          : user.role === "admin"
            ? "admin"
            : "user"
    const headers = await target.headersFor({ accountId, role: effectiveRole })
    const targetUri =
      scope.kind === "personal"
        ? vikingPersonalSkillsRoot(user.id)
        : "viking://agent/skills"
    return createVikingSkills(target.baseUrl, "", fetch, {
      headers,
      targetUri,
    })
  }
  const desktop = wake ? await ensure(user, db) : db.desktop(user.id)
  if (!desktop) throw new Error("desktop record missing")
  const base = await endpoint(user.id, "viking", 1933)
  return createVikingSkills(base, vikingUserKey(desktop.vikingKey))
}

// opencode's address, reused for a moment: one dashboard load routes dozens
// of requests to the same desktop, and each lookup is a docker round trip.
const opencodeBases = new Map<string, { at: number; base: string }>()
const OPENCODE_BASE_TTL_MS = 2_000
async function opencodeBase(userId: string): Promise<string> {
  const hit = opencodeBases.get(userId)
  if (hit && Date.now() - hit.at < OPENCODE_BASE_TTL_MS) return hit.base
  const base = await endpoint(userId, "opencode", 4096)
  opencodeBases.set(userId, { at: Date.now(), base })
  return base
}

function requireDesktop(user: User, db: Db) {
  if (user.disabled) {
    throw new HttpError(403, "account disabled", "disabled")
  }
  const desktop = db.desktop(user.id)
  if (!desktop) throw new Error("desktop record missing")
  return desktop
}

async function ensure(user: User, db: Db) {
  const desktop = requireDesktop(user, db)
  const auth = resolveDesktopProviders(db, user.id)
  await startDesktop(
    user.id,
    desktop,
    auth.viking,
    auth.image,
    auth.system1,
    auth.video,
    auth.model3d,
    auth.chatKeys,
    auth.teamOpencodeAuth,
    resolveDesktopSharedVikingMode(db),
    resolveUserSharedProjectMounts(db, user.id),
    auth.mode,
    db,
  )
  await ensureEssentialPacks(db, user.id)
  opencodeBases.delete(user.id)
  db.touchDesktop(user.id)
  return desktop
}

async function deletionDesktop(db: Db, user: User) {
  const desktop = await ensure(user, db)
  return {
    base: await opencodeBase(user.id),
    headers: basic(desktop.opencodePassword),
  }
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".mp3": "audio/mpeg",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

const STATIC_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
}

function staticPathOk(file: string) {
  const root = webDist.endsWith(sep) ? webDist : `${webDist}${sep}`
  return file === webDist || file.startsWith(root)
}

async function staticFile(pathname: string, requestHeaders?: Headers) {
  const rel = pathname === "/" ? "/index.html" : pathname
  const file = normalize(join(webDist, rel))
  if (!staticPathOk(file)) return new Response("bad path", { status: 400 })
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new Error("missing")
    const ext = file.slice(file.lastIndexOf("."))
    const messageWorker = pathname.startsWith("/message-db/") && ext === ".js"
    const serviceWorker = pathname === "/sw.js"
    const etag = `W/"${info.size}-${info.mtimeMs}"`
    if (
      (messageWorker || serviceWorker) &&
      requestHeaders?.get("if-none-match") === etag
    )
      return new Response(null, {
        status: 304,
        headers: {
          ...STATIC_HEADERS,
          etag,
          "cache-control": "no-cache",
          ...(serviceWorker ? { "service-worker-allowed": "/" } : {}),
        },
      })
    return new Response(createReadStream(file) as unknown as BodyInit, {
      headers: {
        ...STATIC_HEADERS,
        "content-type": types[ext] ?? "application/octet-stream",
        ...(messageWorker || serviceWorker ? { etag } : {}),
        ...(serviceWorker ? { "service-worker-allowed": "/" } : {}),
        "cache-control":
          ext === ".html" || ext === ".mp3" || messageWorker || serviceWorker
            ? "no-cache"
            : "public, max-age=31536000",
      },
    })
  } catch {
    const index = join(webDist, "index.html")
    try {
      await stat(index)
      return new Response(createReadStream(index) as unknown as BodyInit, {
        headers: {
          ...STATIC_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        },
      })
    } catch {
      return new Response("UI is not built", { status: 503 })
    }
  }
}

const pushRateBuckets = new Map<string, number[]>()
function allowPushRate(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
): boolean {
  const cutoff = now - windowMs
  const existing = (pushRateBuckets.get(key) ?? []).filter((ts) => ts > cutoff)
  if (existing.length >= limit) {
    pushRateBuckets.set(key, existing)
    return false
  }
  existing.push(now)
  pushRateBuckets.set(key, existing)
  if (pushRateBuckets.size > 500) {
    for (const [k, list] of pushRateBuckets) {
      if (list.every((ts) => ts <= cutoff)) pushRateBuckets.delete(k)
    }
  }
  return true
}

export function createServer(
  db: Db,
  ai: AiConfig,
  hostname: string,
  hub: EventHub,
  options: {
    port?: number
    idleTimeout?: number
    sites?: SiteService
    historyPilot?: ReturnType<typeof desktopHistory>
    scalingPilot?: ScalingAdmin
    workerPilot?: WorkerPilot
    uiControl?: UiControlHub
    uiControlSessionLookup?: Parameters<typeof handleUiControl>[5]["sessionLookup"]
  } = {},
) {
  const scaling = options.scalingPilot
  if (scaling && (scaling.db !== db || hostname !== "127.0.0.1"))
    throw new Error("Scaling requires its own loopback pilot server")
  const history = options.historyPilot
  if (history && (history.db !== db || history.hub !== hub || hostname !== "127.0.0.1"))
    throw new Error("Desktop history requires its own loopback pilot server")
  const workers = options.workerPilot && workerHttp(db, hub, options.workerPilot)
  bindInferenceHub(db, hub)
  const logins = new AccountProviderLogins(db, hub)
  const uiControl = options.uiControl ?? new UiControlHub()
  const unregisterUiControl = registerUiControlHub(uiControl)
  const uiSessionLookup =
    options.uiControlSessionLookup ??
    createOpencodeSessionLookup(async (userId) => {
      const target = await eventTarget(db, userId)
      if (!target) return null
      return { base: target.base, headers: { authorization: target.auth } }
    })
  const server = Bun.serve<SocketData>({
    port: options.port ?? Number(process.env.PORT ?? 8787),
    idleTimeout: options.idleTimeout,
    hostname,
    maxRequestBodySize: LARGE_ROUTE_BODY_MAX,
    async fetch(rawReq, server) {
      const url = new URL(rawReq.url)
      // The setup token prefix is covered by the stored session hash. Check
      // before dispatch, including upgrades and proxies that bypass api().
      if (rawReq.headers.get("cookie")?.includes("ob_session=setup-") &&
          readCookie(rawReq).startsWith("setup-") &&
          (rawReq.headers.has("upgrade") || url.pathname.startsWith("/desktop/") ||
            (url.pathname.startsWith("/api/") &&
              !["/api/auth/login", "/api/auth/config", "/api/auth/credentials",
                "/api/auth/logout", "/api/me", "/api/build", "/api/health"].includes(url.pathname)))) {
        return json({ error: "password change required" }, 403)
      }
      const sites = options.sites
      const authority = rawReq.headers.get("host")?.toLowerCase().split(":")[0].replace(/\.$/, "")
      if (authority && sites?.siteAuthority(authority)) return siteMissing()
      if (/^\/api\/hosting(?:[/%]|$)/.test(url.pathname)) {
        return sites ? sites.manage(rawReq, server.requestIP(rawReq)?.address) : siteMissing()
      }
      // A closed or missing Worker must terminate here, before page, auth
      // redirect, desktop or WebSocket dispatch. Workers bound their own body.
      if (isWorkerPath(rawReq, url, !!workers)) {
        if (!workers) return missingWorker()
        if (rawReq.headers.has("upgrade")) {
          const upgraded = workers.rooms?.upgrade(
            rawReq,
            server.requestIP(rawReq)?.address,
            (data, headers) => server.upgrade(rawReq, { data, headers }),
          )
          return upgraded ? undefined : missingWorker()
        }
        return workers(rawReq, url, server.requestIP(rawReq)?.address, () =>
          userFrom(rawReq, db),
        )
      }
      const bodyLimit = routeBodyLimitBytes(url.pathname)
      if (
        rawReq.method !== "GET" &&
        rawReq.method !== "HEAD" &&
        rawReq.method !== "OPTIONS"
      ) {
        const contentLength = Number(rawReq.headers.get("content-length") ?? "0")
        if (Number.isFinite(contentLength) && contentLength > bodyLimit) {
          return bodyLimitResponse(bodyLimit)
        }
      }
      const { request: req, tracker: bodyTracker } = limitRequestBody(
        rawReq,
        bodyLimit,
      )
      const holdOpen = () => server?.timeout(rawReq, 0)
      const dispatch = async (): Promise<Response | undefined> => {
        if (url.pathname==="/api/providers/connector-callback" && req.method==="GET") return oauthCallback(url)
        if (url.pathname.startsWith(gatewayBase+"/") && (req.headers.has("authorization") || req.headers.has("x-open-bot-page-token"))) {
          return handleGateway(req,db,ai,async u=>(await connectedModels(u,db,true)).models,undefined,
            uid=>allowPushRate("connector:"+uid,120,60000),holdOpen)
        }
        if (url.pathname.startsWith("/llm/")) {
          holdOpen()
          return await handleLlm(req, url, ai, db, {
            onRateLimitHeaders: (
              headers: Headers,
              meta?: { accountId?: string; revision?: string },
            ) =>
              captureTeamOpenAiRateLimitHeaders(
                db,
                headers,
                hub,
                Date.now(),
                meta,
              ),
          })
        }
        if (url.pathname === "/api/admin/scaling" || url.pathname === "/api/admin/scaling/pause") {
          const cookie = readCookie(req)
          return scalingAdmin(scaling, req, url, cookie ? sha256(cookie) : "", server.port ?? 0)
        }
        // Classic reads the install list before opening a tab. Use its
        // passive path so the pilot never starts updates or local probes.
        if (history?.pages && req.method === "GET" && url.pathname === "/api/plugins/installed")
          url.searchParams.set("preview", "1")
        const framePilot = history?.pages?.handles(url.pathname) ? history.pages
          : history?.preview?.handles(url.pathname) ? history.preview : undefined
        if (framePilot) {
          const cookie = readCookie(req)
          return framePilot.serve(req, url, cookie ? sha256(cookie) : "", server.port ?? 0, holdOpen)
        }
        if (history?.files?.handles(url.pathname)) {
          const cookie = readCookie(req)
          return history.files.serve(req, url, cookie ? sha256(cookie) : "", server.port ?? 0, holdOpen)
        }
        if (history?.wake?.handles(url.pathname) &&
            (!history.screen || url.pathname === "/api/desktop" || url.pathname === "/api/desktop/start" || url.pathname === "/api/desktop/stop")) {
          const cookie = readCookie(req)
          return history.wake.serve(req, url, cookie ? sha256(cookie) : "", server.port ?? 0, holdOpen)
        }
        if (history?.screen?.handles(url.pathname)) {
          const cookie = readCookie(req)
          return history.screen.serve(req, url, cookie ? sha256(cookie) : "", server.port ?? 0, (data) =>
            server.upgrade(rawReq, { data }),
          )
        }
        if (history && (history.handlesMemory(url.pathname) || url.pathname.startsWith("/api/opencode/"))) {
          const cookie = readCookie(req)
          return history.serve(req, url, cookie ? sha256(cookie) : "", rpInfoFor(req, url, db).origin, holdOpen)
        }
        if (url.pathname === "/viking/mcp") {
          holdOpen()
          return await handleVikingMcp(req, url, db, { hub })
        }
        if (url.pathname === "/viking" || url.pathname.startsWith("/viking/")) {
          holdOpen()
          const subpath = url.pathname.slice("/viking".length) || "/"
          return await handleVikingRestGateway(req, url, subpath, db)
        }
        if (
          rawReq.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          url.pathname === "/api/events"
        ) {
          return await eventsUpgrade(rawReq, url, db, server, uiControl)
        }
        if (
          rawReq.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          url.pathname.startsWith("/api/providers/login/")
        ) {
          return await loginTtyUpgrade(rawReq, url, db, server, logins)
        }
        if (
          rawReq.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          url.pathname.startsWith("/api/projects/")
        ) {
          return await termUpgrade(rawReq, url, db, server)
        }
        // Pre-auth by design (the frame token is the capability). Only a
        // navigation of the embed with the person behind it wakes a
        // sleeping desktop (#182): the embed stays open while the person
        // reads, the desktop sleeps under it, and the next load would find
        // nothing to exec into. Same wake the app tab and the webhooks
        // use; that one request holds open through the boot. Everything
        // else the open page asks for — keep-alive, scripts, fetches,
        // sockets, its own script reloads — answers "asleep", so a tab
        // nobody is looking at never keeps a desktop up or brings back one
        // that was stopped on purpose.
        if (url.pathname.startsWith("/api/preview/frame/")) {
          // Preview frames can hold open SSE streams or slow responses; disable
          // the listener idle timeout just like /api/pages/_frame/.
          holdOpen()
          return await proxyPreviewFrame(req, url, server, {
            wake: (userId) => wakeDesktopForPage(db, userId),
            inflight: (userId) => currentStart(userId),
            phase: (userId) => desktopPhase(userId),
            language: instanceLanguage(db),
          })
        }
        if (url.pathname.startsWith("/hooks/")) {
          // Public plugin endpoint: delivery may block on a cold desktop
          // wake; no idle timeout, the handler enforces its own upstream
          // deadline (headers only — streams run after). Nothing answered
          // here may be stored by a proxy in front of the instance.
          holdOpen()
          return (
            (await handlePluginWebhook(req, url, db, server)) ??
            new Response("not found", {
              status: 404,
              headers: { "cache-control": "no-store" },
            })
          )
        }
        if (url.pathname.startsWith("/api/pages/_frame/")) {
          holdOpen()
          return (
            (await proxyPluginPageFrame(req, url, db, hub, server)) ??
            new Response("not found", { status: 404 })
          )
        }
        if (url.pathname.startsWith("/api/pages/_embed/")) {
          return redeemPluginPageEmbed(req, url, db)
        }
        if (url.pathname === "/api/pages/frame" && req.method === "POST") {
          return await api(req, url, db, hub, logins, holdOpen)
        }
        if (url.pathname.startsWith("/api/pages/")) {
          // Plugin pages proxy long-lived responses (SSE); no idle timeout.
          holdOpen()
          const pageUser = userFrom(req, db)
          if (!pageUser) return json({ error: "unauthorized" }, 401)
          if (pageUser.disabled) return json({ error: "account disabled" }, 403)
          if (pageUser.mustChangePassword)
            return json({ error: "password change required" }, 403)
          return (
            (await proxyPluginPage(req, url, db, pageUser, hub, server)) ??
            new Response("not found", { status: 404 })
          )
        }
        if (
          url.pathname === "/api/plugin-action-badge" &&
          req.method === "GET"
        ) {
          const user = userFrom(req, db)
          if (!user) return json({ error: "unauthorized" }, 401)
          return handlePluginActionBadge(db, user, req, url)
        }
        if (url.pathname === "/api/pages") {
          const pageUser = userFrom(req, db)
          if (!pageUser) return json({ error: "unauthorized" }, 401)
          return await handlePluginPagesStatus(db, pageUser)
        }
        if (url.pathname === "/api/build") return json({ build: uiBuildId() })
        // Assigned desktops must never dispatch messages or deletions to local Docker.
        if (
          history &&
          (url.pathname === "/api/thread-deletions" ||
            (isThreadQueuePath(url.pathname) && req.method !== "GET"))
        )
          return json({ error: "Queue unavailable on an assigned desktop", code: "remote_queue_unavailable" }, 409)
        if (url.pathname.startsWith("/api/")) {
          const result = await api(
            req,
            url,
            db,
            hub,
            logins,
            holdOpen,
            server,
            uiControl,
            uiSessionLookup,
            ai,
            history?.wake?.phase,
            !!scaling,
          )
          if (result?.ok && ["PUT", "DELETE", "POST"].includes(req.method) &&
              /^\/api\/(keys|image|video|model3d|system1|voice|watchdog\/config|viking|admin\/team(?:\/(?:keys|import))?)$/.test(url.pathname)) {
            const actor = userFrom(req, db)
            if (actor) queueInventoryRefresh(db,actor.id)
          }
          return result
        }
        if (url.pathname.startsWith("/desktop/"))
          return await desktopProxy(req, url, server, db)
        // A browser landing on the internal http origin would get a login
        // form whose Secure session cookie can never stick (#105): send
        // page loads to the canonical https origin before any form shows.
        if (cookieSecure) {
          const target = insecureRedirect(
            {
              method: req.method,
              pathname: url.pathname,
              search: url.search,
              proto: requestProto(req, url, db),
            },
            instancePublicOrigin(db),
          )
          if (target) return Response.redirect(target, 302)
        }
        return await staticFile(url.pathname, req.headers)
      }
      try {
        const res = await dispatch()
        if (bodyTracker.exceeded) {
          return bodyLimitResponse(bodyLimit)
        }
        return res
      } catch (error) {
        if (bodyTracker.exceeded) {
          return bodyLimitResponse(bodyLimit)
        }
        return httpErrorResponse(error)
      }
    },
    error(error) {
      return httpErrorResponse(error)
    },
    websocket: {
      open(ws) {
        if (ws.data.kind === "assigned-screen") return ws.data.open(ws)
        if (ws.data.kind === "worker-room") return ws.data.open(ws)
        if (ws.data.kind === "dictation") {
          if (!checkSpeechApproval(db, ws.data.userId, ws.data.approval ?? null, "stt", "check")) {
            ws.close(1008, "stale_context")
            return
          }
          ws.data.stream = openDictation(ws, ws.data)
          return
        }
        if (ws.data.kind === "companion") {
          ws.data.stream = openCompanionStream(ws, ws.data)
          return
        }
        if (ws.data.kind === "events") {
          const data = ws.data
          const current = () => dashboardSessionCurrent(db, data)
          if (!uiControl.attachSocket(ws, { ...data, current })) {
            safeCloseSocket(ws, 1013, "too_many_tabs")
            return
          }
          if (!hub.attach(ws, data.userId, current)) {
            uiControl.detachSocket(ws)
            return
          }
          sendDraftsHello(ws, ws.data)
          const { userId } = ws.data
          updatePluginPresence(userId, ws, true, (event) => {
            void dispatchPluginLifecycle(db, userId, event)
          })
          return
        }
        if (ws.data.kind === "login") {
          logins.open(ws, ws.data.sessionId, ws.data.cols, ws.data.rows)
          return
        }
        if (ws.data.kind === "term") return ws.data.open(ws)
        const data = ws.data
        if (data.onActivity?.() === false) {
          safeCloseSocket(ws, 1008, "revoked")
          return
        }
        if (
          data.onOpen?.((code, reason) => safeCloseSocket(ws, code, reason)) ===
          false
        ) {
          safeCloseSocket(ws, 1013, "too many connections")
          return
        }
        // Bun's client accepts request headers in addition to the DOM overload.
        const Socket = WebSocket as typeof WebSocket & {
          new (
            url: string,
            options: { headers: Record<string, string> },
          ): WebSocket
        }
        const headers = data.upstreamHeaders ?? data.previewHeaders
        let upstream: WebSocket
        try {
          upstream = headers
            ? new Socket(data.target, { headers })
            : new WebSocket(data.target)
        } catch {
          data.onClose?.()
          safeCloseSocket(ws, 1011)
          return
        }
        upstream.binaryType = "arraybuffer"
        data.upstream = upstream
        const clearConnectTimer = () => {
          if (data.connectTimer) {
            clearTimeout(data.connectTimer)
            data.connectTimer = null
          }
        }
        data.connectTimer = setTimeout(() => {
          data.connectTimer = null
          data.queue = []
          data.queueBytes = 0
          safeCloseSocket(ws, 1011, "upstream timeout")
          try {
            upstream.close()
          } catch {
            // Already closed.
          }
        }, PROXY_WS_CONNECT_TIMEOUT_MS)
        const stillActive = () => {
          if (data.onActivity?.() !== false) return true
          safeCloseSocket(ws, 1008, "revoked")
          try {
            upstream.close()
          } catch {
            // Already closed.
          }
          return false
        }
        upstream.addEventListener("open", () => {
          clearConnectTimer()
          const pending = data.queue
          data.queue = []
          data.queueBytes = 0
          // Access can change while the upstream handshake is in flight.
          if (!stillActive()) return
          for (const item of pending) {
            try {
              upstream.send(item)
            } catch {
              safeCloseSocket(ws, 1011)
              try {
                upstream.close()
              } catch {
                // Already closed.
              }
              return
            }
          }
        })
        upstream.addEventListener("message", (event) => {
          if (!stillActive()) return
          try {
            ws.send(event.data)
          } catch {
            safeCloseSocket(ws, 1011)
            try {
              upstream.close()
            } catch {
              // Already closed.
            }
          }
        })
        upstream.addEventListener("error", () => {
          clearConnectTimer()
          data.queue = []
          data.queueBytes = 0
          safeCloseSocket(ws, 1011)
        })
        upstream.addEventListener("close", (event) => {
          clearConnectTimer()
          data.queue = []
          data.queueBytes = 0
          const code = forwardableCloseCode(event.code)
          safeCloseSocket(ws, code, code !== undefined ? event.reason : undefined)
        })
      },
      message(ws, message) {
        if (ws.data.kind === "assigned-screen") return ws.data.message(message)
        if (ws.data.kind === "worker-room") return ws.data.message(message)
        if (ws.data.kind === "dictation") {
          if (!checkSpeechApproval(db, ws.data.userId, ws.data.approval ?? null, "stt", "check")) {
            ws.data.stream?.close()
            ws.close(1008, "stale_context")
            return
          }
          return ws.data.stream?.message(message)
        }
        if (ws.data.kind === "companion")
          return ws.data.stream?.message(message)
        if (ws.data.kind === "events") {
          if (typeof message === "string" && message.length <= 2048) {
            try {
              const parsed = JSON.parse(message) as {
                type?: unknown
                properties?: Record<string, unknown>
              }
              if (
                parsed?.type === "presence" &&
                parsed.properties &&
                typeof parsed.properties === "object"
              ) {
                hub.updatePresence?.(ws.data.userId, ws, parsed.properties)
                return
              }
            } catch {}
          }
          if (handleThreadDraftFrame(ws, ws.data, message, db, hub)) return
          uiControl.handleClientFrame(ws, message)
          return
        }
        if (ws.data.kind === "login") {
          logins.write(ws, ws.data.sessionId, message)
          return
        }
        if (ws.data.kind === "term") return ws.data.message(message)
        if (ws.data.onActivity?.() === false) {
          safeCloseSocket(ws, 1008, "revoked")
          try {
            ws.data.upstream?.close()
          } catch {
            // Already closed.
          }
          return
        }
        const upstream = ws.data.upstream
        if (!upstream || upstream.readyState === WebSocket.CONNECTING) {
          const bytes =
            typeof message === "string"
              ? Buffer.byteLength(message)
              : message.byteLength
          const nextBytes = (ws.data.queueBytes ?? 0) + bytes
          if (
            ws.data.queue.length >= PROXY_WS_QUEUE_MAX_MESSAGES ||
            nextBytes > PROXY_WS_QUEUE_MAX_BYTES
          ) {
            ws.data.queue = []
            ws.data.queueBytes = 0
            safeCloseSocket(ws, 1009, "queue overflow")
            try {
              ws.data.upstream?.close()
            } catch {
              // Already closed.
            }
            return
          }
          ws.data.queue.push(message)
          ws.data.queueBytes = nextBytes
          return
        }
        if (upstream.readyState !== WebSocket.OPEN) {
          safeCloseSocket(ws, 1001)
          return
        }
        try {
          upstream.send(message)
        } catch {
          safeCloseSocket(ws, 1011)
        }
      },
      close(ws) {
        if (ws.data.kind === "assigned-screen") return ws.data.close()
        if (ws.data.kind === "worker-room") return ws.data.close()
        if (ws.data.kind === "dictation") return ws.data.stream?.close()
        if (ws.data.kind === "companion") return ws.data.stream?.close()
        if (ws.data.kind === "events") {
          hub.detach(ws)
          uiControl.detachSocket(ws)
          const { userId } = ws.data
          updatePluginPresence(userId, ws, false, (event) => {
            void dispatchPluginLifecycle(db, userId, event)
          })
          return
        }
        if (ws.data.kind === "login") {
          logins.disconnect(ws, ws.data.sessionId)
          return
        }
        if (ws.data.kind === "term") return ws.data.close()
        if (ws.data.connectTimer) {
          clearTimeout(ws.data.connectTimer)
          ws.data.connectTimer = null
        }
        ws.data.onClose?.()
        ws.data.queue = []
        ws.data.queueBytes = 0
        try {
          ws.data.upstream?.close()
        } catch {
          // Already closed.
        }
      },
    },
  })
  const stopDeletions = !history && typeof db.pendingThreadDeletions === "function"
    ? startThreadDeletions(db, hub, deletionDesktop)
    : undefined
  const origStop = server.stop.bind(server)
  server.stop = ((closeActiveConnections?: boolean) => {
    stopDeletions?.()
    logins.shutdown()
    unregisterUiControl()
    workers?.rooms?.shutdown()
    return origStop(closeActiveConnections)
  }) as typeof server.stop
  return server
}

async function existingProjectDir(userId: string, customPath: string) {
  const resolved = await opencodeExec(userId, [
    "sh",
    "-c",
    'p=$(realpath -e -- "$1") && test -d "$p" && printf %s "$p"',
    "ob-project",
    customPath,
  ])
  if (resolved.code !== 0) return { error: "folder does not exist" }
  const canonical = resolveCustomProjectPath(resolved.stdout.trim())
  if (!canonical) return { error: "the folder must be under /home/agent" }
  return { path: canonical }
}

async function handleProjectManage(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
): Promise<Response | null> {
  if (url.pathname === "/api/projects" && req.method === "GET") {
    return json({
      projects: listUserProjectsWithShared(db, user),
      canCreateShared: user.role === "admin" && teamMode(db) === "team",
    })
  }
  if (url.pathname === "/api/projects" && req.method === "POST") {
    const body = await readJson(req)
    if (body.shared === true) {
      if (teamMode(db) !== "team" || user.role !== "admin") {
        return json(
          {
            error:
              "only admins in Team mode can create shared company projects",
          },
          403,
        )
      }
      const rawName = String(body.name ?? "")
      const rawSlug =
        typeof body.slug === "string" && body.slug.trim()
          ? body.slug
          : (slugifyName(rawName) ?? "")
      let parsed: ReturnType<typeof assertProjectInput>
      try {
        parsed = assertProjectInput({
          slug: rawSlug,
          name: rawName,
          description:
            typeof body.description === "string" ? body.description : "",
          visibility: body.visibility === "company" ? "company" : "restricted",
          requireSlug: true,
        })
      } catch (error) {
        if (error instanceof HttpError) {
          return json({ error: error.message, code: error.code }, error.status)
        }
        return json({ error: "invalid project input" }, 400)
      }
      if (!parsed.name)
        return json({ error: "a project name is required" }, 400)
      if (db.vikingProjectBySlug(parsed.slug)) {
        return json(
          { error: `a shared project "${parsed.slug}" already exists` },
          409,
        )
      }
      const now = Date.now()
      const accountId = projectAccountId(parsed.slug)
      const created = db.createVikingProject({
        id: crypto.randomUUID(),
        slug: parsed.slug,
        name: parsed.name,
        description: parsed.description ?? "",
        visibility: parsed.visibility ?? "restricted",
        accountId,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      await ensureSharedProjectVolume(created.slug).catch((error) => {
        console.error(
          `shared project volume init ${created.slug}: ${error instanceof Error ? error.message : error}`,
        )
      })
      if (sharedVikingActive(db)) {
        try {
          const upstream = await resolveSharedVikingUpstream(db)
          await ensureUpstreamAccountIdentity(
            upstream,
            accountId,
            vikingEmployeeUserId(user.id),
            "admin",
          )
        } catch {
          // best-effort: account also provisions lazily on first memory access
        }
      }
      scheduleSharedProjectSync(
        db,
        hub,
        db
          .listUsers()
          .filter((u) => !u.disabled)
          .map((u) => u.id),
      )
      for (const u of db.listUsers()) {
        if (!u.disabled) hub.emit(u.id, { type: "team.changed" })
      }
      const resolved = resolveUserProject(
        db,
        user,
        sharedProjectApiId(created.id),
      )
      return json({ project: resolved })
    }
    let name = projectName(body.name)
    const requested = resolveCustomProjectPath(body.path)
    if (!requested && body.path !== undefined && body.path !== "")
      return json({ error: "the folder must be under /home/agent" }, 400)
    if (requested && isSharedProjectPath(requested)) {
      return json(
        {
          error:
            "folders under /home/agent/workspace/shared are managed as shared company projects",
        },
        400,
      )
    }
    if (!name && !requested)
      return json({ error: "a project name is required" }, 400)
    await ensure(user, db)
    let path = requested
    if (requested) {
      const existing = await existingProjectDir(user.id, requested)
      if ("error" in existing) return json({ error: existing.error }, 400)
      path = existing.path
    }
    if (!name && path) name = projectName(path.split("/").pop())
    if (!name) return json({ error: "a project name is required" }, 400)
    const slug = slugifyName(name)
    if (!slug) return json({ error: "a project name is required" }, 400)
    if (db.projectByName(user.id, name))
      return json({ error: "a project with this name already exists" }, 409)
    const folder = path ?? projectDir(slug)
    if (
      db
        .projects(user.id)
        .some((project) => project.path.replace(/\/+$/g, "") === folder)
    )
      return json({ error: "this folder is already a project" }, 409)
    if (!requested) {
      const made = await opencodeExec(user.id, ["mkdir", "-p", "--", folder])
      if (made.code !== 0)
        return json({ error: "could not create the project directory" }, 502)
    }
    const project = {
      id: crypto.randomUUID(),
      userId: user.id,
      name,
      path: folder,
      createdAt: Date.now(),
    }
    db.createProject(project)
    hub.emit(user.id, { type: "projects.changed" })
    return json({
      project: {
        id: project.id,
        name: project.name,
        path: project.path,
        category: projectCategory(project.path),
        createdAt: project.createdAt,
        shared: false,
        readOnly: false,
      },
    })
  }
  const projectIdMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/)
  if (projectIdMatch && req.method === "DELETE") {
    const id = decodeURIComponent(projectIdMatch[1] ?? "")
    if (parseSharedProjectApiId(id)) {
      return json(
        {
          error:
            "shared company projects are managed in Admin → Team → Company projects",
        },
        403,
      )
    }
    const before = Date.now() - 1
    if (!db.deleteProject(id, user.id)) return json({ error: "not found" }, 404)
    broadcastUpdatedDraftsSince(db, user.id, hub, before)
    hub.emit(user.id, { type: "projects.changed" })
    hub.emit(user.id, { type: "threads.changed" })
    return json({ ok: true })
  }
  if (projectIdMatch && req.method === "PATCH") {
    // Rename in place (#95): the id — and every reference to it — survives;
    // only the display name changes. The folder on disk never moves.
    const id = decodeURIComponent(projectIdMatch[1] ?? "")
    if (parseSharedProjectApiId(id)) {
      return json(
        {
          error:
            "shared company projects are managed in Admin → Team → Company projects",
        },
        403,
      )
    }
    const body = await readJson(req)
    const name = projectName(body.name)
    if (!name) return json({ error: "a project name is required" }, 400)
    const existing = db.projectById(id, user.id)
    if (!existing) return json({ error: "not found" }, 404)
    const clash = db.projectByName(user.id, name)
    if (clash && clash.id !== id)
      return json({ error: "a project with this name already exists" }, 409)
    db.renameProject(id, user.id, name)
    hub.emit(user.id, { type: "projects.changed" })
    hub.emit(user.id, { type: "threads.changed" })
    return json({
      project: {
        id,
        name,
        path: existing.path,
        category: projectCategory(existing.path),
        createdAt: existing.createdAt,
        shared: false,
        readOnly: false,
      },
    })
  }
  return null
}

async function api(
  req: Request,
  url: URL,
  db: Db,
  hub: EventHub,
  logins: AccountProviderLogins,
  holdOpen?: () => void,
  server?: Bun.Server<SocketData>,
  uiControl?: UiControlHub,
  uiSessionLookup?: Parameters<typeof handleUiControl>[5]["sessionLookup"],
  ai?: AiConfig,
  assignedPhase?: (owner: string) => "sleeping" | "starting" | "running",
  scalingPilot = false,
) {
  if (url.pathname === "/api/health") return json({ ok: true })
  if (url.pathname === "/api/auth/config" && req.method === "GET") {
    // Public pre-login facts so the login screen can refuse credential
    // entry on an origin where the Secure session cookie cannot stick,
    // instead of failing after submit (#105).
    const canonicalOrigin = instancePublicOrigin(db)
    return json({
      cookieSecure,
      secureOrigin: !cookieSecure || requestProto(req, url, db) === "https",
      canonicalOrigin: canonicalOrigin || null,
    })
  }
  if (url.pathname === "/api/auth/login" && req.method === "POST") {
    const body = await readJson(req, AUTH_BODY_MAX)
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase()
    const password = String(body.password ?? "")
    if (loginLimited(req, email)) {
      return json({ error: "too many login attempts" }, 429)
    }
    const key = loginKey(req, email)
    const before = db.userByEmail(email)
    loginChecks.set(key, (loginChecks.get(key) ?? 0) + 1)
    let user: User | null
    try {
      const valid = before && await verifyPassword(password, bootstrapLoginHash(before.passwordHash))
      user = valid ? db.userByEmail(email) : null
      if (!user || user.id !== before?.id || user.passwordHash !== before.passwordHash) {
        noteLoginFailure(req, email)
        return json({ error: "invalid login" }, 401)
      }
    } finally {
      const remaining = (loginChecks.get(key) ?? 1) - 1
      if (remaining) loginChecks.set(key, remaining)
      else loginChecks.delete(key)
    }
    if (user.disabled) return json({ error: "account disabled" }, 403)
    const blocked = insecureOriginBlock(req, url, db)
    if (blocked) return blocked
    if (user.passwordHash.startsWith("bootstrap:")) {
      if (twoFactorEnabled(db, user.id)) return json({ error: "invalid login" }, 401)
      return consumeBootstrap(db, user, () => sessionResponse(req, url, db, user))
        ?? json({ error: "invalid login" }, 401)
    }
    // Second factor: no session yet — only a short-lived pending-login
    // challenge the client trades for a TOTP/recovery code or a passkey.
    const pending = startPendingLogin(db, user.id)
    if (pending) {
      return json({
        twoFactorRequired: true,
        challenge: pending.challenge,
        methods: pending.methods,
      })
    }
    return sessionResponse(req, url, db, user)
  }
  if (url.pathname.startsWith("/api/auth/2fa/")) {
    const handled = await handleTwoFactorLogin(
      req,
      url,
      db,
      makeTwoFactorDeps(db),
    )
    if (handled) return handled
  }
  if (url.pathname === "/api/auth/register" && req.method === "POST") {
    const body = await readJson(req, AUTH_BODY_MAX)
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase()
    const password = String(body.password ?? "")
    const code = String(body.code ?? "")
    if (!email || password.length < 8)
      return json({ error: "email and 8+ character password required" }, 400)
    if (!db.inviteAvailable(code)) return json({ error: "invalid invite" }, 400)
    if (db.userByEmail(email))
      return json({ error: "email already registered" }, 409)
    const user = {
      id: crypto.randomUUID(),
      email,
      passwordHash: await hashPasswordAsync(password),
      role: "user" as const,
      createdAt: Date.now(),
      mustChangePassword: false,
      disabled: false,
    }
    const conflict = db.atomic(() => {
      if (db.userByEmail(email)) return json({ error: "email already registered" }, 409)
      if (!db.takeInvite(code)) return json({ error: "invalid invite" }, 400)
      db.createUser(user)
    })
    if (conflict) return conflict
    initializeSetup(db, user.id)
    db.ensureDesktop(freshDesktop(user.id))
    return sessionResponse(req, url, db, user)
  }
  if (url.pathname === "/api/web-search" && req.method === "POST") {
    const agent = userFromLlmToken(req, db)
    if (!agent) return json({ error: "unauthorized" }, 401)
    if (passwordChangeBlocked(agent, url.pathname))
      return json({ error: "password change required" }, 403)
    holdOpen?.()
    return webSearch(req, db, agent.id, () => userFromLlmToken(req, db))
  }
  if (url.pathname === "/api/improvements") {
    const agent = userFromLlmToken(req, db)
    if (!agent) return json({ error: "unauthorized" }, 401)
    return handleImprovementPost(req, db, agent)
  }
  if (url.pathname === "/api/watchdog" && req.method === "POST") {
    const agent = userFromLlmToken(req, db)
    if (!agent) return json({ error: "unauthorized" }, 401)
    const config = db.getWatchdogConfig(agent.id)
    if (!config.enabled) return json({ ok: true, ignored: true })
    const body = (await readJson(req)) as Record<string, unknown>
    const result = await ingestFinding(db, hub, agent.id, body)
    if (!result) return json({ error: "invalid finding" }, 400)
    return json({
      ok: true,
      duplicate: result.duplicate,
      action: result.action,
      stopped: result.stopped,
    })
  }
  // A plugin's page server asking the control plane for its own database
  // (dashboard.database): authenticated by the page token the control plane
  // injects into what it proxies to that server — it names the user's
  // plugin. Neither a session nor the agent token reaches these routes.
  if (
    url.pathname === "/api/plugins/interactions" &&
    (req.headers.has("x-open-bot-page-token") ||
      req.headers.has("authorization"))
  ) {
    return handlePluginInteractions(
      req,
      db,
      hub,
      "token",
      userFromLlmToken(req, db)?.id,
    )
  }
  if (url.pathname === "/api/plugins/services/call") {
    holdOpen?.()
    return invokeService(req, db, undefined, uid => allowPushRate("service-call:" + uid, 60, 60_000))
  }
  const pluginProjects = /^\/api\/plugins\/projects(?:\/([^/]+))?$/.exec(url.pathname)
  if (pluginProjects) {
    return handlePluginProjects(req, pluginProjects[1], db, hub,
      uid => allowPushRate("plugin-projects:" + uid, 60, 60_000))
  }
  // Plugin page-server read-only quota metadata (Plugin API 1.8.0).
  // Strictly page-token authenticated; cookie and bearer headers rejected.
  if (
    url.pathname === "/api/plugins/provider-accounts" &&
    req.method === "GET"
  ) {
    if (req.headers.has("cookie") || req.headers.has("authorization")) {
      return json({ error: "unauthorized" }, 401)
    }
    const token = (req.headers.get("x-open-bot-page-token") ?? "").trim()
    if (!token) return json({ error: "unauthorized" }, 401)
    const caller = pageServerByToken(token)
    if (!caller) return json({ error: "unauthorized" }, 401)
    const owner = db.userById(caller.userId)
    if (!owner || owner.disabled || owner.mustChangePassword) {
      return json({ error: "forbidden" }, 403)
    }
    const installed = db.installedPlugin(caller.userId, caller.pluginId)
    const page = pageStateFor(caller.userId, caller.pluginId)
    const grants = (
      installed?.manifest.permissions as
        | { providerAccounts?: unknown }
        | undefined
    )?.providerAccounts
    if (
      !installed?.enabled ||
      !installed.frameRevision ||
      !page ||
      page.token !== token ||
      page.revision !== installed.frameRevision ||
      !Array.isArray(grants) ||
      !grants.includes("read")
    ) {
      return json({ error: "forbidden" }, 403)
    }
    if (!allowPushRate(`plugin-accounts:${caller.userId}`, 60, 60_000)) {
      return json({ error: "rate_limited" }, 429)
    }
    const providerParam = url.searchParams.get("provider")
    const provider = providerParam
      ? isOauthProviderId(providerParam)
        ? providerParam
        : null
      : undefined
    if (provider === null) {
      return json({ error: "invalid provider" }, 400)
    }
    // Personal scope only; omit accountHint/email and team accounts.
    const list = listVisibleProviderAccounts(
      db,
      { id: owner.id, role: "user" },
      { ...(provider ? { provider } : {}) },
    ).map(toPluginProviderAccount)
    return json({ accounts: list }, 200, { "cache-control": "no-store" })
  }
  if (isPluginDbPagePath(url.pathname)) {
    if (url.pathname.endsWith("/events")) holdOpen?.()
    return handlePluginDbPage(req, url, db, hub)
  }
  if (isPluginFileHandlersPath(url.pathname)) {
    return handlePluginFileHandlers(req, url, db)
  }
  if (isPluginPackDbPath(url.pathname)) {
    if (url.pathname.endsWith("/events")) holdOpen?.()
    const handled = await handlePluginPackDb(req, url, db, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (url.pathname === "/api/agent-config" && req.method === "PUT") {
    const agent = userFromLlmToken(req, db)
    if (!agent) return json({ error: "unauthorized" }, 401)
    const body = await readJson(req)
    const kind = String(body.kind ?? "")
    const model = String(body.model ?? "").trim()
    if (!model) return json({ error: "model is required" }, 400)
    if (kind === "image") {
      const resolved = resolveImageProvider(db, agent.id)
      if (!resolved) return json({ error: "no image provider configured" }, 400)
      if (resolved.value.provider === "cloudflare-workers-ai" && retiredModel(model)) return json({ error: "model_retired" }, 410)
      const raw = db.getRawImageProvider(agent.id)
      if (incompatibleModel(db, agent.id, teamMode(db), "image", resolved.value.provider, model, resolved.value))
        return json({ error: "Choose a compatible model for this provider." }, 400)
      db.setImageProvider(agent.id, { ...(raw ?? resolved.value), model })
      const next = { ...resolved.value, model }
      return json({
        provider: next.provider,
        model: next.model,
        keySource: resolved.keySource,
        ...(await applyImageAuth(agent.id, next)),
      })
    }
    if (kind === "video") {
      const resolved = resolveVideoProvider(db, agent.id)
      if (!resolved) return json({ error: "no video provider configured" }, 400)
      if (videoModelLooksLikeImage(model)) {
        return json(
          { error: `${model} is an image model, not a video model` },
          400,
        )
      }
      const raw = db.getRawVideoProvider(agent.id)
      if (incompatibleModel(db, agent.id, teamMode(db), "video", resolved.value.provider, model, resolved.value))
        return json({ error: "Choose a compatible model for this provider." }, 400)
      db.setVideoProvider(agent.id, { ...(raw ?? resolved.value), model })
      const next = { ...resolved.value, model }
      return json({
        provider: next.provider,
        model: next.model,
        keySource: resolved.keySource,
        ...(await applyVideoAuth(agent.id, next)),
      })
    }
    if (kind === "model3d") {
      const resolved = resolveModel3dProvider(db, agent.id)
      if (!resolved) {
        return json({ error: "no 3d model provider configured" }, 400)
      }
      const raw = db.getRawModel3dProvider(agent.id)
      if (incompatibleModel(db, agent.id, teamMode(db), "model3d", resolved.value.provider, model, resolved.value))
        return json({ error: "Choose a compatible model for this provider." }, 400)
      db.setModel3dProvider(agent.id, { ...(raw ?? resolved.value), model })
      const next = { ...resolved.value, model }
      return json({
        provider: next.provider,
        model: next.model,
        keySource: resolved.keySource,
        ...(await applyModel3dAuth(agent.id, next)),
      })
    }
    return json({ error: "kind must be image, video, or model3d" }, 400)
  }
  if (url.pathname === "/api/tab-stream/publish") {
    const agent = userFromLlmToken(req, db)
    if (req.method !== "POST" || !agent || agent.mustChangePassword || req.headers.has("cookie") ||
        !allowPushRate("tab-publish:" + agent.id, 120, 5000)) return streamUnavailable()
    const data = await readJson(req, 1_401_000)
    if (!data || userFromLlmToken(req, db)?.id !== agent.id) return streamUnavailable()
    return publishTab(db, agent.id, data, async thread => {
      const desktop = db.desktop(agent.id)
      if (!desktop || await desktopPhase(agent.id) !== "running") return false
      const root = await resolveRootSession(await opencodeBase(agent.id), basic(desktop.opencodePassword), thread)
      return root === thread && !await screenReservedOnUpgrade(db, agent.id, thread) &&
        await screenHeldBounded(agent.id, thread) === "free" &&
        !req.signal.aborted && userFromLlmToken(req, db)?.id === agent.id
    })
  }
  // The desktop agent mints a frame for a preview on its own desktop
  // (`ob-preview relay`, #182): the dashboard's route under the LLM token.
  // The same user rule — everything resolves on the token's own desktop,
  // and a sandbox thread never gets a frame — lives in mintPreviewFrame.
  if (url.pathname === "/api/preview/frame" && req.method === "POST") {
    const agent = userFromLlmToken(req, db)
    if (agent) {
      if (passwordChangeBlocked(agent, url.pathname))
        return json({ error: "password change required" }, 403)
      holdOpen?.()
      const active = previewAccess(db, agent.id, null)
      const body = await readJson(req)
      return mintPreviewFrame(
        db,
        agent,
        String(body.sessionId ?? ""),
        () => agentPreviewDaemon(db, agent),
        active,
        req.signal,
      )
    }
  }
  // Agent-only. Never fall through to the cookie-authenticated dashboard.
  if (url.pathname === "/api/blood" && req.method === "POST") {
    const agent = userFromLlmToken(req, db)
    if (!agent || agent.mustChangePassword) return json({ error: "unauthorized" }, 401)
    holdOpen?.()
    const body = await readJson(req, 160_000)
    if (!body || typeof body.sessionId !== "string") return json({error:"invalid_request"},400)
    const sid = body.sessionId
    const authorized = async () => {
      const current = userFromLlmToken(req, db)
      if (!current || current.id !== agent.id || current.mustChangePassword ||
          db.sandboxBySession(sid) || (await desktopPhase(agent.id)) !== "running") return false
      const desktop = db.desktop(agent.id)
      if (!desktop) return false
      const base = await opencodeBase(agent.id)
      const root = await resolveRootSession(base, basic(desktop.opencodePassword), sid)
      if (root !== sid ||
          db.placement.active().some(p => p.owner === agent.id && p.kind === "desktop") ||
          await screenHeldBounded(agent.id, root) !== "free") return false
      const latest = userFromLlmToken(req, db)
      return latest?.id === agent.id && !latest.mustChangePassword && !db.sandboxBySession(sid)
    }
    const reply = await bloodJob(agent.id, body, req.signal, () => authorized().catch(() => false))
    return Response.json(reply, { headers: { "cache-control": "no-store" } })
  }
  const isBackupPath =
    url.pathname.startsWith("/api/backup") ||
    url.pathname.startsWith("/api/reset-requests") ||
    url.pathname.startsWith("/api/reset-ops") ||
    url.pathname === "/api/desktop/reset" ||
    url.pathname === "/api/factory-reset"
  if (isBackupPath) {
    const agent = userFromLlmToken(req, db)
    if (agent) {
      if (passwordChangeBlocked(agent, url.pathname)) {
        return json({ error: "password change required" }, 403)
      }
      const handled = await handleBackupApi(
        req,
        url,
        db,
        hub,
        { actor: agent, scope: "agent" },
        approvals,
      )
      if (handled) return handled
    }
  }
  const isCronPath =
    url.pathname === "/api/cron" || url.pathname.startsWith("/api/cron/")
  const isPersonaPath =
    url.pathname === "/api/personas" ||
    url.pathname.startsWith("/api/personas/")
  const isThreadDirsPath =
    url.pathname === "/api/thread-dirs" ||
    url.pathname.startsWith("/api/thread-dirs/")
  const isCatalogDirsPath = url.pathname.startsWith("/api/catalog/dirs")
  const toursPath = url.pathname === "/api/tours"
  const packsPath = url.pathname === "/api/team-packs"
  const isSkillsPath = isSkillsRequest(url.pathname)
  const isExperienceAgent =
    url.pathname === "/api/experiences/agent" && req.method === "POST"
  const isCouncilsPath = isCouncilPath(url.pathname)
  const isDelegations = isDelegationsPath(url.pathname)
  if (url.pathname === "/api/plugins/creator-capabilities") {
    const agent = req.method === "POST"
    const resolve = () =>
      agent ? userFromLlmToken(req, db) : userFrom(req, db)
    const user = resolve()
    const headers = { "cache-control": "private, no-store" }
    if (
      !user ||
      user.disabled ||
      user.mustChangePassword ||
      (!agent && req.headers.get("x-open-bot-account") !== user.id)
    )
      return json({ error: "unauthorized" }, 403, headers)
    if (
      (agent || url.searchParams.has("draft")) &&
      !allowPushRate(`creator:${user.id}`, 180, 60000)
    )
      return json({ error: "busy" }, 429, headers)
    return handleCreatorCapabilities(req, {
      db,
      user,
      hub,
      current: () => {
        const now = resolve()
        return (
          now?.id === user.id &&
          now.role === user.role &&
          !now.disabled &&
          !now.mustChangePassword
        )
      },
      live: async (id) => {
        const result = await relayTargetError(db, user, id, true)
        return result instanceof Response ? result.status : 200
      },
    })
  }

  const configure = url.pathname.match(/^\/api\/plugins\/installed\/([a-z0-9-]+)\/configuration$/)
  if (configure || url.pathname === "/api/plugins/configuration") {
    const bearer = req.headers.has("authorization")
    const resolve = () => bearer ? userFromLlmToken(req, db) : userFrom(req, db)
    const actor = resolve()
    if (!actor || actor.disabled || actor.mustChangePassword || bearer !== !!configure)
      return json({error:"unauthorized"},403)
    if (!bearer && (req.headers.get("x-open-bot-setup") !== "1" ||
      req.method !== "GET" && !isSecureSameOriginDashboard(req,url)))
      return json({error:"owner required"},403)
    holdOpen?.()
    return handleConfiguration(req,configure?.[1],{
      db,user:actor,hub,sessionHash:bearer?"":sha256(readCookie(req)),
      current:()=>{
        const current=resolve()
        return current?.id===actor.id && current.role===actor.role && !current.disabled && !current.mustChangePassword
      },
      live:async id=>!((await relayTargetError(db,actor,id)) instanceof Response),
      vaultChanged:(slug,key)=>applyVaultChange(actor,db,{slug,key},[],hub),
    })
  }
  const isPluginPath =
    url.pathname === "/api/plugins" || url.pathname.startsWith("/api/plugins/")
  const isStacksPath = isPluginStacksPath(url.pathname)
  const isProjectManage = isProjectManageRequest(url.pathname, req.method)
  const isMedia = isMediaRequest(url.pathname, req.method)
  const isThreadPath = isThreadRequest(url.pathname, req.method)
  // A conversation's agent files one request for its user (`ob-ask`).
  const isAskPath = url.pathname === "/api/ask" && req.method === "POST"
  const isThreadRelayPath = isThreadRelayRequest(url.pathname, req.method)
  const isThreadRelayGrantPath = isThreadRelayGrantRequest(
    url.pathname,
    req.method,
  )
  const isKeysPath = isKeysRequest(url.pathname, req.method)
  const isOpencodeRead = isOpencodeReadRequest(url.pathname, req.method)
  const isVikingUserPath = isVikingUserRoute(url.pathname, req.method)
  // The agent token may list sandbox profiles (to launch with one) and
  // export a sandbox workspace to the desktop (the coordinator retrieving
  // results). Creating/widening profiles stays cookie-only below.
  const isSandboxAgentPath =
    (isSandboxProfilesRequest(url.pathname) && req.method === "GET") ||
    (req.method === "POST" &&
      /^\/api\/sandbox\/[^/]+\/export-to-desktop$/.test(url.pathname))
  if (
    isCronPath ||
    isPersonaPath ||
    isThreadDirsPath ||
    isCatalogDirsPath ||
    toursPath ||
    packsPath ||
    isPackDbPath(url.pathname) ||
    isExperienceAgent ||
    isSkillsPath ||
    isCouncilsPath ||
    isDelegations ||
    isPluginPath ||
    isStacksPath ||
    isProjectManage ||
    isMedia ||
    isThreadPath ||
    isAskPath ||
    isThreadRelayPath ||
    isKeysPath ||
    isOpencodeRead ||
    isSandboxAgentPath ||
    isVikingUserPath ||
    isUiControlPath(url.pathname)
  ) {
    const agent = userFromLlmToken(req, db)
    if (agent) {
      if (passwordChangeBlocked(agent, url.pathname)) {
        return json({ error: "password change required" }, 403)
      }
      // These handlers have bounded upstream calls, but their total can
      // exceed the listener's idle budget. A dropped socket after a mutation
      // landed is an ambiguous receipt, not a failed operation (#185/#170).
      if (
        isSkillsPath ||
        isCouncilsPath ||
        isThreadPath ||
        isOpencodeRead ||
        isProjectManage ||
        isMedia ||
        isAskPath
      )
        holdOpen?.()
      if (isExperienceAgent) {
        holdOpen?.()
        return experiences(req, db, agent, true)
      }
      if (isVikingUserPath) {
        const handled = await handleVikingUserRoutes(req, url, db, agent, hub)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isSandboxAgentPath) {
        if (isSandboxProfilesRequest(url.pathname))
          return handleSandboxProfiles(req, url, db, agent)
        return handleSandbox(req, url, db, agent, hub)
      }
      if (isMedia) {
        const handled = await handleMedia(req, url, db, agent, hub)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isProjectManage) {
        const handled = await handleProjectManage(req, url, db, agent, hub)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isPersonaPath) {
        const handled = handlePersonas(req, url, db, agent)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isThreadDirsPath) {
        const handled = handleThreadDirs(req, url, db, agent, hub)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (toursPath)
        return handleTours(req, url, db, agent, true, (nonce: string) =>
          hub.emit(agent.id, { type: "tours.context", properties: { nonce } }),
        )
      if (isUiControlPath(url.pathname) && uiControl) {
        return handleUiControl(req, url, db, agent, uiControl, {
          agent: true,
          holdOpen,
          sessionLookup: uiSessionLookup,
        })
      }
      if (packsPath) {
        holdOpen?.()
        return handlePacks(req, db, agent, true, hub)
      }
      if (isPackDbPath(url.pathname)) {
        if (url.pathname.endsWith("/events")) holdOpen?.()
        const handled = await handlePackDb(req, url, db, agent, hub, true)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isCatalogDirsPath) {
        const handled = handleCatalogDirs(req, url, db, agent, hub)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isSkillsPath) {
        const handled = await handleSkills(
          req,
          url,
          db,
          agent,
          hub,
          (options) =>
            skillsClient(agent, db, options?.wake !== false, options?.scope),
        )
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isCouncilsPath) {
        const handled = handleCouncils(req, url, db, agent, hub)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isDelegations) {
        const handled = handleDelegations(req, url, db, agent)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isPluginPath) {
        const handled = handlePlugins(req, url, db, agent, hub, holdOpen, true)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isStacksPath) {
        const handled = handlePluginStacks(req, url, db, agent, hub, holdOpen, true)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
      if (isCronPath) return handleCron(req, url, db, agent, hub, holdOpen)
      if (isThreadRelayPath) return handleThreadRelay(req, url, db, agent)
      if (isAskPath) {
        let body: Record<string, unknown>
        try {
          body = await readJson(req)
        } catch (error) {
          if (error instanceof HttpError) throw error
          return json({ error: "invalid json" }, 400)
        }
        return askThread(db, hub, agent.id, body)
      }
      if (isThreadPath) return handleThreads(req, url, db, agent, hub)
      if (isOpencodeRead) return handleOpencodeRead(req, url, db, agent)
      if (isKeysPath) {
        const handled = handleKeys(url, db, agent)
        if (handled) return handled
        return json({ error: "not found" }, 404)
      }
    }
  }
  // The agent token reads the same passive health answer as the dashboard,
  // so a failing openviking_find / openviking_search can be self-diagnosed
  // (#273). No token falls through to the session route below.
  if (url.pathname === "/api/viking/health" && req.method === "GET") {
    const agent = userFromLlmToken(req, db)
    if (agent && passwordChangeBlocked(agent, url.pathname))
      return json({ error: "password change required" }, 403)
    if (agent) {
      // The probe is two upstream calls and one embedding call: an agent
      // asking twice in a row is answered from its last answer, which says
      // when it was checked.
      const last = vikingHealthAgentAnswers.get(agent.id)
      if (last && Date.now() - last.at < VIKING_HEALTH_AGENT_WINDOW_MS)
        return json({ ...last.body, cached: true })
      // Up to 12 s of upstream work: the request must outlive the idle limit.
      holdOpen?.()
      const body = vikingHealthSummary(await vikingHealthAnswer(db, agent.id))
      if (vikingHealthAgentAnswers.size > 500) vikingHealthAgentAnswers.clear()
      vikingHealthAgentAnswers.set(agent.id, { at: Date.now(), body })
      return json(body)
    }
  }
  if (url.pathname.startsWith("/api/passwords/")) {
    const action = url.pathname.slice("/api/passwords/".length)
    if (url.search) return json({ error: "invalid" }, 400)
    if (action === "supply") return passwordRequests.supply(req)
    const bearer = req.headers.has("authorization")
    const current = () => bearer ? userFromLlmToken(req, db) : userFrom(req, db)
    const actor = current()
    if (!actor || actor.disabled || actor.mustChangePassword)
      return json({ error: "unauthorized" }, 401, { "cache-control": "no-store" })
    if (action === "request" || action === "pair" || action === "send") holdOpen?.()
    return passwordRequests.handle(req, action, {
      db,
      owner: actor.id,
      role: bearer ? "desktop" : "dashboard",
      origin: rpInfoFor(req, url, db).origin,
      active: () => {
        const now = current()
        return now?.id === actor.id && !now.disabled && !now.mustChangePassword
      },
      ordinary: async id => !((await relayTargetError(db, actor, id)) instanceof Response),
      changed: sessionId => hub.emit(actor.id, { type: "password.changed", properties: { sessionId } }),
    })
  }
  if (url.pathname.startsWith("/api/secrets/")) {
    const bearer = req.headers.has("authorization")
    const actor = bearer ? userFromLlmToken(req, db) : userFrom(req, db)
    if (!actor || actor.disabled || actor.mustChangePassword)
      return json({ error: "unauthorized" }, 401)
    holdOpen?.()
    const userId = actor.id
    return secretRequests.handle(req, url, {
      userId,
      origin: bearer ? null : rpInfoFor(req, url, db).origin,
      plugins: pluginSecretsFor(db, actor, hub),
      chat: chatModelRequests(
        db,
        userId,
        () => bearer ? userFromLlmToken(req, db) : userFrom(req, db),
        async (user) => (await connectedModels(user, db, true)).models,
        (pick) => syncDefaultChatModel(db, hub, userId, pick.providerID, pick.modelID),
        (sessionId) => hub.emit(userId, { type: "chat.model.changed", properties: { sessionId } }),
      ),
      providers: providerSecretsFor(
        db,
        userId,
        () => {
          const current = bearer ? null : userFrom(req, db)
          return (
            current?.id === userId &&
            !current.disabled &&
            !current.mustChangePassword
          )
        },
        (change) => applyVaultChange(actor, db, change, [], hub),
      ),
      valid: async (id) =>
        !((await relayTargetError(db, actor, id)) instanceof Response),
      changed: (sessionId) =>
        hub.emit(userId, { type: "secret.changed", properties: { sessionId } }),
      wake: (id, text) => {
        try {
          enqueueDelegationMessage(db, userId, id, text, hub, {
            kind: "notice",
            emittedAt: Date.now(),
          })
        } catch {
          console.warn("Secret receipt could not be queued")
        }
      },
    })
  }
  const user = userFrom(req, db)
  const inventory = url.pathname === "/api/model-inventory"
  const workspaceKind = req.method === "GET" ? liveWorkspaceKind(url.pathname) : null
  const authHeaders = inventory || workspaceKind ? { "cache-control": "no-store" } : undefined
  if (!user)
    return json(
      {
        error: "unauthorized",
        reason: sessionAuthError(req, db),
        ...(url.pathname === "/api/me" && { language: instanceLanguage(db) }),
      },
      401,
      authHeaders,
    )
  if (passwordChangeBlocked(user, url.pathname)) {
    return json({ error: "password change required" }, 403, authHeaders)
  }
  if (
    url.pathname === "/api/message-middleware" &&
    (req.method === "GET" || req.method === "PUT")
  )
    return await handleMessageMiddleware(req, db, user.id)
  if (inventory) {
    holdOpen?.()
    return handleModelInventory(req, url, db, user, req.method === "PUT" ? await readJson(req,4096) : undefined)
  }
  // Authenticated desktop calls can wait for the same cold start. Keep the
  // listener alive through that wait without acquiring a desktop here.
  if (
    isSkillsPath ||
    isCouncilsPath ||
    isThreadPath ||
    isOpencodeRead ||
    isMedia ||
    isThreadQueuePath(url.pathname) ||
    /^\/api\/(projects|mcp|providers|models?|thinking|reports|hardware|opencode|desktop)(\/|$)/.test(
      url.pathname,
    ) ||
    url.pathname === "/api/preview/frame" ||
    url.pathname === "/api/personas/skill-catalog" ||
    workspaceKind
  )
    holdOpen?.()
  // Two-factor management is session-only (never the desktop LLM token)
  // and every mutation re-checks the account password inside the handler.
  if (isTwoFactorPath(url.pathname)) {
    const handled = await handleTwoFactor(
      req,
      url,
      db,
      user,
      makeTwoFactorDeps(db),
    )
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  // Sandbox profiles are capability grants: cookie-only, never the
  // agent's LLM token (which may launch with a profile, not widen one).
  if (isSandboxProfilesRequest(url.pathname))
    return handleSandboxProfiles(req, url, db, user, hub)
  if (url.pathname === "/api/sandbox-threads" && req.method === "GET")
    return listSandboxThreads(db, user)
  if (isSandboxRequest(url.pathname))
    return handleSandbox(req, url, db, user, hub)
  // Relay handles are user-minted capabilities: cookie session only,
  // never the desktop LLM token that consumes them.
  if (isThreadRelayGrantPath) return handleThreadRelayGrants(req, url, db, user)
  if (
    isThreadPath &&
    (req.method === "POST" || url.pathname.endsWith("/screen") || url.pathname.endsWith("/parent"))
  )
    return handleThreads(req, url, db, user, hub, { allowDraftConsume: true })
  if (isMedia) {
    const handled = await handleMedia(req, url, db, user, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isPersonaPath) {
    const handled = handlePersonas(req, url, db, user, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isThreadDirsPath) {
    const handled = handleThreadDirs(req, url, db, user, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (url.pathname === "/api/thread-deletions") {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (req.method === "GET") return threadDeletionStatus(db, user.id)
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405)
    const csrf = csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    if (csrf) return json({ error: csrf }, 403)
    const body = await readJson(req).catch((error) => {
      if (error instanceof HttpError) throw error
      return null
    })
    return enqueueThreadDeletions(db, user.id, body?.ids)
  }
  if (url.pathname === "/api/thread-drafts/sync") {
    const handled = await handleThreadDraftsHttp(
      req,
      url,
      db,
      user,
      hub,
      rpInfoFor(req, url, db).origin,
    )
    if (handled) return handled
    return json({ error: "method not allowed" }, 405)
  }
  if (isThreadQueuePath(url.pathname)) {
    const handled = await handleThreadQueue(req, url, db, user, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isSetupPath(url.pathname)) {
    holdOpen?.()
    return handleSetup(req, url, db, user)
  }
  if (toursPath) {
    holdOpen?.()
    return handleTours(req, url, db, user)
  }
  if (isUiControlPath(url.pathname) && uiControl) {
    return handleUiControl(req, url, db, user, uiControl, {
      agent: false,
      expectedOrigin: rpInfoFor(req, url, db).origin,
      holdOpen,
    })
  }
  if (url.pathname === "/api/companion" && req.method === "GET") {
    return handleCompanionOffer(url, db, user)
  }
  if (url.pathname === "/api/companion/ws") {
    if (req.headers.get("origin") !== rpInfoFor(req, url, db).origin) {
      return json({ error: "invalid_origin" }, 403)
    }
    if (!server || req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "websocket_required" }, 400)
    }
    const prepared = await prepareCompanionSocket(url, db, user)
    if (!prepared.ok) return prepared.response
    const ok = server.upgrade(req, { data: prepared.data })
    return ok ? undefined : json({ error: "upgrade_failed" }, 400)
  }
  if (url.pathname === "/api/companion/tasks") {
    holdOpen?.()
    return companionTasks(req, db, user.id, hub)
  }
  if (url.pathname === "/api/companion/context") {
    holdOpen?.()
    return handleCompanionContext(req, db, user)
  }
  if (url.pathname === "/api/team-packs/references" && req.method === "GET") {
    return json(await teamPackReferenceView(db, user.id))
  }
  if (packsPath) {
    holdOpen?.()
    return handlePacks(req, db, user, false, hub)
  }
  if (isCatalogDirsPath) {
    const handled = handleCatalogDirs(req, url, db, user, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  // Passive home/search summary: titled threads from the control-plane DB.
  // Deliberately NO ensure/start — a sleeping desktop stays asleep. Titles
  // arrive as the agent (or the user) names threads, so this is a summary of
  // named conversations, not the full live list. The wider fetch lets the
  // hidden-title filter run BEFORE the visible cap, so worker:/cron-run:
  // noise never shrinks the user-visible list.
  if (url.pathname === "/api/threads/recent" && req.method === "GET") {
    const titled = visibleRecentThreads(db.recentThreadTitles(user.id, 40))
    // Coverage upgrade, strictly passive: when the desktop already runs, the
    // real session list is one local read (never a wake, never an ensure) —
    // an empty control-plane name index then stops masquerading as "no
    // conversations" for accounts whose history predates the index. Asleep
    // or unreachable, the titled rows stand alone and the payload says so
    // ("titles"): the client must treat an empty titled list as "unknown",
    // not "empty history".
    try {
      const phase = await desktopPhase(user.id)
      if (phase === "running") {
        const desktopRow = db.desktop(user.id)
        if (desktopRow) {
          const base = await opencodeBase(user.id)
          const res = await fetch(new URL("/session", base), {
            headers: basic(desktopRow.opencodePassword),
            signal: AbortSignal.timeout(5000),
          })
          if (res.ok) {
            const body: unknown = await res.json()
            if (Array.isArray(body)) {
              const rows = body
                .map(recentRowFromSession)
                .filter((row): row is RecentThreadSummary => row !== null)
                .sort((a, b) => b.createdAt - a.createdAt)
              return json({ threads: rows.slice(0, 5), coverage: "full" })
            }
          }
        }
      }
    } catch {
      // fall through to the titled index — a passive read never errors
    }
    return json({ threads: titled, coverage: "titles" })
  }
  if (isCouncilsPath) {
    const handled = handleCouncils(req, url, db, user, hub)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isDelegations) {
    const handled = handleDelegations(req, url, db, user)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  // The dashboard's routes for a plugin database (a frame's mirror pulls
  // and pushes here), before the rest of the plugin routes.
  if (url.pathname === "/api/tab-stream/view") {
    if (req.method !== "POST" || user.disabled || user.mustChangePassword || req.headers.has("authorization") ||
        csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin) ||
        !allowPushRate("tab-view:" + user.id, 150, 5000)) return streamUnavailable()
    const data = await readJson(req, 4096)
    return data ? viewTab(db, user.id, sha256(readCookie(req)), data) : streamUnavailable()
  }
  if (url.pathname === "/api/plugin-thread-images" && req.method === "GET") {
    desktopRequestCheck(req, user.id, desktopSessionHash(req), url.searchParams.get("plugin"))
    return pluginThreadImages(db, user.id, url.searchParams)
  }
  if (url.pathname === "/api/plugins/interactions")
    return handlePluginInteractions(req, db, hub, "cookie", user.id)
  if (isPackDbPath(url.pathname)) {
    if (url.pathname.endsWith("/events")) holdOpen?.()
    const handled = await handlePackDb(req, url, db, user, hub, false, desktopSessionHash(req))
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isPluginDbPath(url.pathname)) {
    const handled = await handlePluginDb(req, url, db, user, hub, undefined, desktopSessionHash(req))
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isPluginPath) {
    if (url.pathname === "/api/plugins/services" && req.method === "PUT" &&
        !allowPushRate("service-grants:" + user.id, 60, 60_000))
      return json({ error: "too many requests" }, 429)
    const handled = handlePlugins(
      req, url, db, user, hub, holdOpen, false, undefined,
      desktopSessionHash(req),
    )
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (isStacksPath) {
    const handled = handlePluginStacks(req, url, db, user, hub, holdOpen, false)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (url.pathname === "/api/mcp" || url.pathname.startsWith("/api/mcp/")) {
    const handled = await handleMcp(req, url, db, user, hub, ensure)
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  // Only the signed-in user may answer. Desktop tokens are never accepted.
  if (url.pathname.startsWith("/api/questions")) {
    if (user.disabled || req.headers.has("authorization"))
      return json({ error: "forbidden" }, 403)
    // The request history: everything the user answered, refused or let
    // expire, across automations and conversations.
    if (url.pathname === "/api/questions/history" && req.method === "GET") {
      const thread = url.searchParams.get("plansFor")
      if (thread !== null && !/^ses_[\w-]{1,128}$/.test(thread))
        return json({ error: "invalid thread" }, 400)
      const items = db.questionHistory(user.id, thread ?? undefined)
      return json(
        { items: thread ? items : withCoordinators(db, user.id, items) },
        200,
        { "cache-control": "no-store" },
      )
    }
    const claim =
      url.pathname === "/api/questions/claim" && req.method === "POST"
    if (claim || (url.pathname === "/api/questions" && req.method === "GET")) {
      const inbox = db.questionInbox(user.id, claim)
      return json(
        {
          ...inbox,
          questions: withCoordinators(db, user.id, inbox.questions),
        },
        200,
        {
          "cache-control": "no-store",
        },
      )
    }
    if (req.method !== "POST") return json({ error: "not found" }, 404)
    if (
      req.headers.get("content-type")?.split(";")[0] !== "application/json" ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      return json({ error: "forbidden" }, 403)
    const body = await readJson(req)
    if (url.pathname === "/api/questions/history") {
      if (body?.action !== "clear")
        return json({ error: "invalid history action" }, 400)
      db.clearQuestionHistory(user.id)
      hub.emit(user.id, { type: "questions.changed" })
      return json({ ok: true })
    }
    if (url.pathname === "/api/questions/shown") {
      const ids = body?.ids
      if (
        !Array.isArray(ids) ||
        ids.length > 1000 ||
        !ids.every((id) => typeof id === "string")
      )
        return json({ error: "invalid question IDs" }, 400)
      db.markQuestionsShown(user.id, ids)
      return json({ ok: true })
    }
    const match = /^\/api\/questions\/([^/]+)\/answer$/.exec(url.pathname)
    if (!match?.[1]) return json({ error: "not found" }, 404)
    const q = db.userQuestion(match[1], user.id)
    if (!q) return json({ error: "question not found" }, 404)
    const isStructuredGuard =
      q.source === "cron" &&
      q.messageId.startsWith("guard:") &&
      Boolean(q.spec.guard)
    if (isStructuredGuard) {
      if (!body || body.action !== "choice")
        return json({ error: "Choix invalide pour cette alerte." }, 400)
      const decision = questionAnswer(q.spec, body)
      if (!decision || !q.spec.options.includes(decision))
        return json({ error: "Choix invalide pour cette alerte." }, 400)
      holdOpen?.()
      const outcome = await resolveGuardAnswerNow(db, q, decision, hub)
      if ("ok" in outcome) {
        return json({
          ok: true,
          ...(outcome.threadId ? { threadId: outcome.threadId } : {}),
          ...(outcome.openThread ? { openThread: true } : {}),
          ...(outcome.warning ? { warning: outcome.warning } : {}),
        })
      }
      return json({ error: outcome.error }, outcome.status)
    }
    const answer =
      q.source === "cron" &&
      q.messageId.startsWith("guard:") &&
      body.action === "reply"
        ? undefined
        : questionAnswer(q.spec, body)
    if (answer === undefined)
      return json(
        { error: "Réponse invalide. Ne transmettez pas de secret." },
        400,
      )
    const resolved = db.answerQuestion(q.id, user.id, answer)
    if (!resolved)
      return json({ error: "Question déjà traitée ou expirée." }, 409)
    hub.emit(user.id, { type: "questions.changed" })
    if (resolved.source === "display") return json({ ok: true }, 202)
    if (resolved.source === "cron")
      void processCronAnswer(db, resolved, hub).catch(() => {})
    // A conversation's request: an answer becomes the thread's next turn, while
    // a rejection unblocks queued messages and any waiting coordinator.
    else if (resolved.state === "rejected") {
      if (resolved.threadId) {
        void flushThreadQueue(db, hub, user.id, resolved.threadId).catch(() => {})
        void handleDelegationIdle(db, user.id, resolved.threadId, hub).catch(() => {})
      }
    } else void resumeThread(db, hub, resolved).catch(() => {})
    return json({ ok: true }, 202)
  }
  // Native-notification policy (per type, per conversation): session-cookie
  // only — the desktop agent never decides what reaches the user's screen.
  if (url.pathname === "/api/notifications/policy") {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (req.method === "GET") {
      return json(readNotifyPolicy(db, user.id), 200, {
        "cache-control": "no-store",
      })
    }
    if (req.method !== "PUT") return json({ error: "not found" }, 404)
    const csrfError = csrfErrorForCookieMutation(
      req,
      url,
      rpInfoFor(req, url, db).origin,
    )
    if (csrfError) return json({ error: csrfError }, 403)
    if (!allowPushRate(`notify-policy:${user.id}`, 120, 60_000)) {
      return json({ error: "too many requests" }, 429)
    }
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch (err) {
      if (err instanceof HttpError) throw err
      return json({ error: "invalid JSON body" }, 400)
    }
    const result = patchNotifyPolicy(db, user.id, body)
    if (!result.ok) return json({ error: result.error }, result.status)
    // Every open tab of the account follows at once, on every device.
    hub.emit(user.id, { type: "notify.policy", properties: result.policy })
    return json(result.policy, 200, { "cache-control": "no-store" })
  }
  // Browser Web Push (RFC 8291/8292): session-cookie only, never desktop LLM token.
  if (url.pathname.startsWith("/api/push/")) {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (url.pathname === "/api/push/config" && req.method === "GET") {
      const vapid = await getOrCreateVapidKeys(db)
      const subs = listPushSubscriptions(db, user.id)
      return json(
        {
          publicKey: vapid.publicKey,
          count: subs.length,
        },
        200,
        { "cache-control": "no-store" },
      )
    }
    if (req.method !== "POST") return json({ error: "not found" }, 404)
    const csrfError = csrfErrorForCookieMutation(
      req,
      url,
      rpInfoFor(req, url, db).origin,
    )
    if (csrfError) return json({ error: csrfError }, 403)
    if (url.pathname === "/api/push/subscribe") {
      if (!allowPushRate(`sub:${user.id}`, 20, 60_000)) {
        return json({ error: "too many requests" }, 429)
      }
      let body: Record<string, unknown>
      try {
        body = await readJson(req)
      } catch (err) {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid JSON body" }, 400)
      }
      let valid: Awaited<ReturnType<typeof validatePushSubscriptionAsync>>
      try {
        valid = await validatePushSubscriptionAsync(body)
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Invalid subscription" },
          400,
        )
      }
      const subs = upsertPushSubscription(db, user.id, {
        endpoint: valid.endpoint,
        keys: valid.keys,
        userAgent: req.headers.get("user-agent") ?? undefined,
      })
      return json({ ok: true, count: subs.length })
    }
    if (url.pathname === "/api/push/unsubscribe") {
      let body: Record<string, unknown>
      try {
        body = await readJson(req)
      } catch (err) {
        if (err instanceof HttpError) throw err
        return json({ error: "invalid JSON body" }, 400)
      }
      let endpoint: string
      try {
        endpoint = validatePushEndpoint(body?.endpoint)
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Invalid endpoint" },
          400,
        )
      }
      const subs = removePushSubscription(db, user.id, endpoint)
      return json({ ok: true, count: subs.length })
    }
    if (url.pathname === "/api/push/test") {
      if (!allowPushRate(`test:${user.id}`, 5, 60_000)) {
        return json({ error: "too many requests" }, 429)
      }
      holdOpen?.()
      let body: Record<string, unknown> = {}
      try {
        body = await readJson(req)
      } catch (err) {
        if (err instanceof HttpError) throw err
        body = {}
      }
      const endpointRaw =
        typeof body.endpoint === "string" && body.endpoint.trim()
          ? body.endpoint.trim()
          : undefined
      let endpoint: string | undefined
      if (endpointRaw) {
        try {
          endpoint = validatePushEndpoint(endpointRaw)
        } catch (err) {
          return json(
            { error: err instanceof Error ? err.message : "Invalid endpoint" },
            400,
          )
        }
      }
      const id = `test-${Date.now()}`
      const summary = await sendWebPushToUser(
        db,
        user.id,
        {
          id,
          tag: `ob-test:${id}`,
          kind: "test",
          title: "open-bot",
          body:
            instanceLanguage(db) === "en"
              ? "Browser notifications are active on this device."
              : "Les notifications du navigateur sont actives sur cet appareil.",
          url: "/",
          at: Date.now(),
        },
        { endpoint, urgency: "high" },
      )
      return json(
        {
          sent: summary.sent,
          failed: summary.failed,
          pruned: summary.pruned,
        },
        200,
        { "cache-control": "no-store" },
      )
    }
    return json({ error: "not found" }, 404)
  }
  // Only a signed-in dashboard visit consumes results, never a desktop token.
  if (url.pathname === "/api/cron/notices/claim" && req.method === "POST") {
    const results = db.claimCronNotices(user.id)
    if (results.length) {
      hub.emit(user.id, { type: "cron.notices", properties: { viewed: true } })
    }
    return json(results, 200, { "cache-control": "no-store" })
  }
  if (isCronPath) return handleCron(req, url, db, user, hub, holdOpen)
  if (isBackupPath) {
    if (
      url.pathname === "/api/backup/config/test" ||
      url.pathname.startsWith("/api/backup/remote") ||
      url.pathname.endsWith("/upload")
    ) {
      holdOpen?.()
    }
    const handled = await handleBackupApi(
      req,
      url,
      db,
      hub,
      {
        actor: user,
        scope: user.role === "admin" ? "admin" : "user",
        sessionCurrent: () => userFrom(req, db)?.id === user.id,
        origin: rpInfoFor(req, url, db).origin,
      },
      approvals,
    )
    if (handled) return handled
  }
  const adminResetMatch = url.pathname.match(
    /^\/api\/admin\/users\/([^/]+)\/reset-desktop$/,
  )
  if (adminResetMatch && req.method === "POST") {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    const csrfError = csrfErrorForCookieMutation(
      req,
      url,
      rpInfoFor(req, url, db).origin,
    )
    if (csrfError) return json({ error: csrfError }, 403)
    if (user.role !== "admin") return json({ error: "admin only" }, 403)
    const target = db.userById(decodeURIComponent(adminResetMatch[1] ?? ""))
    if (!target) return json({ error: "user not found" }, 404)
    const body = await readJson(req)
    const op = startReset(
      db,
      hub,
      target.id,
      { backup: body.backup !== false },
      user.id,
    )
    return json({ opId: op.id }, 202)
  }
  if (url.pathname === "/api/auth/credentials" && req.method === "POST") {
    if (!user.mustChangePassword)
      return json({ error: "credentials already set" }, 400)
    const body = await readJson(req, AUTH_BODY_MAX)
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase()
    const password = String(body.password ?? "")
    if (!email.includes("@") || password.length < 8) {
      return json({ error: "email and 8+ character password required" }, 400)
    }
    if (password === "changeme") {
      return json({ error: "choose a password other than changeme" }, 400)
    }
    const initial = user.passwordHash.startsWith("bootstrap:")
    if (initial) {
      const blocked = insecureOriginBlock(req, url, db)
      if (blocked) return blocked
    }
    const passwordHash = await hashPasswordAsync(password)
    const response = db.atomic(() => {
      const current = userFrom(req, db)
      if (!current || current.disabled || current.id !== user.id ||
          !current.mustChangePassword || current.passwordHash !== user.passwordHash)
        return json({ error: "credentials no longer current" }, 409)
      const existing = db.userByEmail(email)
      if (existing && existing.id !== user.id)
        return json({ error: "email already registered" }, 409)
      db.setCredentials(user.id, email, passwordHash)
      if (initial) {
        db.deleteUserSessions(user.id)
        return sessionResponse(req, url, db, db.userById(user.id)!)
      }
    })
    if (response) return response
    revokeUiControlUser(user.id)
    const next = db.userById(user.id)
    if (!next) return json({ error: "user missing" }, 500)
    return json(publicUser(next, db))
  }
  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    const token = readCookie(req)
    const session = db.sessionByHash(sha256(token))
    if (session) {
      db.deleteSession(session.id)
      const tokenHash = sha256(token)
      revokeUiControlSession(tokenHash)
      revokeUserPluginPageAccess(session.userId)
      if (session.expiresAt > Date.now())
        void dispatchPluginLifecycle(db, session.userId, "user.logout")
    }
    return json({ ok: true }, 200, { "set-cookie": cookie("", 0) })
  }
  if (url.pathname === "/api/me") {
    const phase = assignedPhase ? assignedPhase(user.id) : await desktopPhase(user.id)
    const desktop = db.desktop(user.id)
    const selection = effectiveSelection(db, user)
    return json({
      id: user.id,
      email: user.email,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
      twoFactorEnabled: twoFactorEnabled(db, user.id),
      language: instanceLanguage(db),
      desktopModeV1: desktopModeEnabled(),
      ...(scalingPilot && user.role === "admin" && !user.disabled && !user.mustChangePassword ? { scalingPilot: true } : {}),
      setup: setupMe(db, user),
      agentStepCap: desktop?.agentStepCap ?? null,
      agentStepCapDefault: DEFAULT_AGENT_STEP_CAP,
      desktop: phase,
      model: desktop
        ? {
            providerID: selection.provider ?? desktop.selectedProvider,
            modelID: selection.model ?? desktop.selectedModel,
            thinkingEffort: desktop.thinkingEffort,
          }
        : null,
    }, 200, assignedPhase || scalingPilot ? { "cache-control": "no-store" } : undefined)
  }
  if (url.pathname === "/api/quota" && req.method === "GET") {
    return json(resolveQuota(db, user.id, Date.now()))
  }
  if (
    (url.pathname === "/api/subscription-usage" && req.method === "GET") ||
    (url.pathname === "/api/subscription-usage/refresh" && req.method === "POST")
  ) {
    if (req.method === "POST") holdOpen?.()
    const read = req.method === "POST" ? refreshSubscriptionUsage : readSubscriptionUsage
    const usage = await read(db, user.id, hub)
    const current = userFrom(req, db)
    const headers = { "cache-control": "no-store" }
    if (current?.id !== user.id || current.disabled || current.mustChangePassword)
      return json({ error: "unauthorized" }, 401, headers)
    return json(usage, 200, headers)
  }
  if (url.pathname.startsWith("/api/admin/")) {
    return handleAdmin(
      req,
      url,
      db,
      user,
      hub,
      holdOpen,
      rpInfoFor(req, url, db).origin,
      () => {
        const current = userFrom(req, db)
        return (
          current?.id === user.id &&
          current.role === "admin" &&
          !current.disabled &&
          !current.mustChangePassword
        )
      },
    )
  }
  if (url.pathname === "/api/invites" && req.method === "POST") {
    if (user.role !== "admin") return json({ error: "admin only" }, 403)
    const code = randomToken().slice(0, 16)
    db.createInvite(code, null)
    return json({ code })
  }
  if (url.pathname === "/api/desktop")
    return json({
      phase: await desktopPhase(user.id),
      error: startError(user.id),
    })
  if (url.pathname === "/api/desktop/start" && req.method === "POST") {
    if ((await desktopPhase(user.id)) !== "running") {
      const desktop = db.desktop(user.id)
      if (!desktop) throw new Error("desktop record missing")
      const auth = resolveDesktopProviders(db, user.id)
      void startDesktop(
        user.id,
        desktop,
        auth.viking,
        auth.image,
        auth.system1,
        auth.video,
        auth.model3d,
        auth.chatKeys,
        auth.teamOpencodeAuth,
        resolveDesktopSharedVikingMode(db),
        resolveUserSharedProjectMounts(db, user.id),
        auth.mode,
        db,
      ).catch(() => {})
      db.touchDesktop(user.id)
    }
    return json({ phase: "starting" })
  }
  if (url.pathname === "/api/desktop/stop" && req.method === "POST") {
    // Wait out an in-flight start first so sleep can never race the containers
    // a start is still creating or health-checking.
    const inflight = currentStart(user.id)
    if (inflight) await inflight.catch(() => {})
    await stopDesktop(user.id)
    opencodeBases.delete(user.id)
    return json({ phase: "sleeping" })
  }
  if (url.pathname === "/api/teach/schedule" && req.method === "POST") {
    // A dedicated route fails closed if an older control plane is still
    // running. Its generic cron endpoint would execute the marker as prose.
    const input = await readJson(req)
    const id = input && bodySessionId(input)
    if (
      !id ||
      db.sandboxBySession(id) ||
      !["supervised", "auto"].includes(input.mode as string)
    )
      return json({ error: "Invalid lesson" }, 400)
    const body =
      typeof input.procedure === "string" ? input.procedure.trim() : ""
    const name = typeof input.name === "string" ? input.name.trim() : ""
    if (
      !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
      !body ||
      body.length > 3200 ||
      body.includes("{{")
    )
      return json({ error: "Check the skill name and fill in all inputs" }, 400)
    const { providerID, modelID } = threadModelPayload(db, user, id).model
    const target = new URL("/api/cron", url)
    const cron = new Request(target, {
      method: "POST",
      body: JSON.stringify({
        name: `Teach · ${name}`,
        kind: "cron",
        cronExpr: input.cronExpr,
        runKind: "prompt",
        personaId: db.threadPersona(user.id, id)?.personaId ?? null,
        providerID,
        modelID,
        message:
          input.mode === "supervised"
            ? supervised + body
            : `[teach:autonomous]\n${body}`,
      }),
    })
    return handleCron(cron, target, db, user, hub, holdOpen)
  }
  if (url.pathname === "/api/teach" && req.method === "POST") {
    holdOpen?.()
    const body = await readJson(req)
    const id = body && bodySessionId(body)
    if (!id || db.sandboxBySession(id))
      return json({ error: "Choose a desktop chat" }, 400)
    return json(
      await teach(
        body,
        user.id,
        threadModelPayload(db, user, id).model,
        req.signal,
        async () => {
          const desktop = await ensure(user, db)
          return {
            base: await opencodeBase(user.id),
            headers: basic(desktop.opencodePassword),
          }
        },
      ),
    )
  }
  if (url.pathname === "/api/preview/frame" && req.method === "POST") {
    const active = previewAccess(db, user.id, sha256(readCookie(req)))
    const body = await readJson(req)
    return mintPreviewFrame(
      db,
      user,
      String(body.sessionId ?? ""),
      async () => {
        const desktop = await ensure(user, db)
        return {
          base: await opencodeBase(user.id),
          headers: basic(desktop.opencodePassword),
        }
      },
      active,
      req.signal,
    )
  }
  const deskLifecycle = /^\/api\/desk-frames\/(renew|retire|embed)$/.test(
    url.pathname,
  )
  if (
    deskLifecycle ||
    (url.pathname === "/api/pages/frame" && req.method === "POST")
  ) {
    if (req.method !== "POST") return json({ error: "not found" }, 404)
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch (error) {
      if (error instanceof HttpError) throw error
      return json({ error: "invalid JSON body" }, 400)
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return json({ error: "bad request" }, 400)
    const rawHostSurface = body.hostSurface
    const rawFrameSurface = body.frameSurface
    const rawEmbedSlot = body.embedSlot
    const hasSurfaceOption =
      rawHostSurface !== undefined ||
      rawFrameSurface !== undefined ||
      rawEmbedSlot !== undefined
    if (
      rawHostSurface !== undefined &&
      rawHostSurface !== "embed" &&
      rawHostSurface !== "dashboard-modal" &&
      rawHostSurface !== "declared-modal"
    ) {
      return json({ error: "bad hostSurface" }, 400)
    }
    if (
      rawFrameSurface !== undefined &&
      rawFrameSurface !== "modal" &&
      rawFrameSurface !== "floating"
    ) {
      return json({ error: "bad frameSurface" }, 400)
    }
    if (rawHostSurface !== undefined && rawFrameSurface !== undefined) {
      return json(
        { error: "hostSurface and frameSurface are mutually exclusive" },
        400,
      )
    }
    if (
      rawEmbedSlot !== undefined &&
      (rawHostSurface !== "embed" ||
        (rawEmbedSlot !== "home" &&
          rawEmbedSlot !== "chat" &&
          rawEmbedSlot !== "chat-inline" &&
          rawEmbedSlot !== "dock" &&
          rawEmbedSlot !== "modal-embed"))
    ) {
      return json({ error: "bad embedSlot" }, 400)
    }
    if (deskLifecycle || Object.hasOwn(body, "desktop")) {
      if (hasSurfaceOption) {
        return json(
          { error: "surface options are not valid for desktop frames" },
          400,
        )
      }
      if (
        user.disabled ||
        req.headers.has("authorization") ||
        csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
      )
        return json({ error: "desktop frame unavailable" }, 403)
      // A burst of mints must not starve existing frames of renewals/retirement.
      const bucket = deskLifecycle ? url.pathname.split("/")[3] : "mint"
      if (!allowPushRate(`desktop-frames:${bucket}:${user.id}`, 180, 60_000))
        return json({ error: "too many requests" }, 429)
      return handleDeskFrame(url, db, user, sha256(readCookie(req)), body)
    }
    if (
      user.disabled ||
      user.mustChangePassword ||
      req.headers.has("authorization") ||
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "frame unavailable" }, 403)
    }
    const pluginId = String(body.pluginId ?? "").trim()
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) {
      return json({ error: "bad plugin id" }, 400)
    }
    const rawRest = sanitizePluginRest(String(body.path ?? "/"))
    if (!rawRest) return json({ error: "bad plugin path" }, 400)
    const rest = rawHostSurface ? stripReservedObParams(rawRest) : rawRest
    const row = db.installedPlugin(user.id, pluginId)
    const manifest = row?.manifest as
      | { dashboard?: { pages?: unknown } }
      | undefined
    if (!row || !row.enabled || !manifest?.dashboard?.pages) {
      return json({ error: "plugin page not found" }, 404)
    }
    if (body.passive !== undefined && typeof body.passive !== "boolean")
      return json({ error: "bad passive flag" }, 400)
    if (body.embed !== undefined && typeof body.embed !== "boolean")
      return json({ error: "bad embed flag" }, 400)
    if (body.embed === true) {
      if (hasSurfaceOption)
        return json(
          { error: "surface options are not valid for embed tickets" },
          400,
        )
      if (body.passive === true)
        return json({ error: "embed cannot be passive" }, 400)
      let paramsJson: string | null = null
      if (body.params !== undefined && body.params !== null) {
        paramsJson = sanitizeAppParams(body.params)
        if (paramsJson === null) return json({ error: "bad params" }, 400)
      }
      const theme =
        body.theme === "light" || body.theme === "dark" ? body.theme : null
      let fromPluginId: string | null = null
      if (body.fromPluginId !== undefined && body.fromPluginId !== null) {
        if (
          typeof body.fromPluginId !== "string" ||
          !/^[a-z0-9][a-z0-9-]{0,63}$/.test(body.fromPluginId)
        ) {
          return json({ error: "bad fromPluginId" }, 400)
        }
        const caller = db.installedPlugin(user.id, body.fromPluginId)
        if (caller?.enabled) fromPluginId = body.fromPluginId
      }
      let tabId = ""
      if (body.tabId !== undefined && body.tabId !== null) {
        if (
          typeof body.tabId !== "string" ||
          !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.tabId)
        ) {
          return json({ error: "bad tabId" }, 400)
        }
        tabId = body.tabId
      }
      const ticket = mintPageEmbedTicket(user.id, pluginId, rest, {
        lang: instanceLanguage(db),
        paramsJson,
        theme,
        fromPluginId,
        tabId,
      })
      return json({
        embedUrl: ticket.embedUrl,
        expiresAt: ticket.expiresAt,
        isolated: ticket.isolated,
      })
    }
    if (!allowPushRate(`pages-frame:mint:${user.id}`, 180, 60_000)) {
      return json({ error: "too many requests" }, 429)
    }
    const hostSurface = rawHostSurface as HostFrameSurface | undefined
    const frameSurface = rawFrameSurface as FrameSurfaceHint | undefined
    const embedSlot = rawEmbedSlot as EmbedFrameSlot | undefined
    const effectivePassive =
      hostSurface === "embed" ? true : body.passive === true
    if (hostSurface === "embed") {
      const phase = await resolveDesktopPhase(user.id)
      if (phase !== "running") {
        return json({ error: "desktop_asleep", phase }, 503)
      }
    }
    const minted = mintPageFrameToken(
      user.id,
      pluginId,
      rest,
      Date.now(),
      undefined,
      effectivePassive,
      false,
      undefined,
      undefined,
      {
        hostSurface, embedSlot, frameSurface,
        viewer: row.frameRevision ? { sessionHash: sha256(readCookie(req)), revision: row.frameRevision } : undefined,
      },
    )
    // The frame URL carries the host-wide language (and, when the shell
    // sends one, the stable per-tab `obtab` context id — #27): the framed
    // document request forwards them to the plugin server (same query
    // pass-through as every proxied request) and the plugin's client JS
    // reads them from location.search — the x-open-bot-language header
    // covers the fetches. Never fail the mint over URL shaping.
    const frameUrl = withFrameQuery(
      minted.frameUrl,
      instanceLanguage(db),
      sanitizeTabContextId(body.tabContextId),
    )
    return json({
      frameUrl,
      contextId: minted.contextId,
      passive: effectivePassive,
      expiresAt: minted.expiresAt,
      isolated: minted.isolated,
    })
  }
  if (url.pathname === "/api/desktop/chrome-profiles") {
    return chromeProfileRequest(
      req,
      url,
      db,
      hub,
      user.id,
      sha256(readCookie(req)),
      rpInfoFor(req, url, db).origin,
      async (id, wake) => {
        if (scalingPilot || assignedPhase?.(user.id))
          throw new HttpError(409, "Local desktop required", "update_required")
        if (!wake && (await desktopPhase(user.id)) !== "running")
          throw new HttpError(409, "Open the screen first", "desktop_sleeping")
        const desktop = wake ? await ensure(user, db) : requireDesktop(user, db)
        const base = await opencodeBase(user.id)
        const res = await fetch(base + "/session/" + encodeURIComponent(id), {
          headers: basic(desktop.opencodePassword),
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        })
        const root = res.ok
          ? ((await res.json().catch(() => null)) as {
              id?: unknown
              parentID?: unknown
            } | null)
          : null
        if (!root || root.id !== id || root.parentID != null)
          throw new HttpError(404, "Desktop chat unavailable", "thread_missing")
        return id
      },
      () => readJson(req, 8192),
    )
  }
  if (url.pathname === "/api/desktop/browser-modes" && req.method === "GET") {
    return json({ ...await browserModes(user.id), ...(user.role === "admin" ? { jobs: bloodMetrics() } : {}) })
  }
  if (url.pathname === "/api/desktop/screen" && req.method === "POST") {
    const body = await readJson(req)
    // Historical handoff cards and view-only refreshes may attach, never provision.
    if (body.observe === true) {
      const desktop = db.desktop(user.id)
      if (!desktop || (await desktopPhase(user.id)) !== "running")
        return json({ sessionId: "", path: "", held: false })
      const root = await resolveRootSession(await opencodeBase(user.id),
        basic(desktop.opencodePassword), String(body.sessionId ?? ""))
      const epoch = db.chrome.binding(user.id, root)?.epoch ?? null
      const listing = await opencodeExec(user.id, ["/opt/open-bot/screen-list.sh"], 3000)
      const rows = listing.code === 0 ? parseScreenList(listing.stdout) : []
      const live = rows.find(row => row.sessionId === root)
      if (!live || !chromeViewerAllowed(db, user.id, root, epoch) || rows.some(row => row !== live && row.display === live.display))
        return json({ sessionId: "", path: "", held: false })
      return json({ sessionId: root, path: vncViewPath(root) + (epoch ? "&epoch=" + epoch : ""), held: !!live.held })
    }
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    const root = await resolveRootSession(
      base,
      basic(desktop.opencodePassword),
      String(body.sessionId ?? ""),
    )
    const screen = await ensureThreadScreen(db, user.id, root, undefined, hub)
    return json({
      sessionId: screen.sessionId,
      path: screen.path,
      host: screen.host,
      held: await screenHeld(user.id, root),
    })
  }
  if (url.pathname === "/api/desktop/screen/live" && req.method === "POST") {
    holdOpen?.()
    const { sessionId, sdp } = await readJson(req)
    if (
      typeof sdp !== "string" ||
      !sdp.startsWith("v=0") ||
      sdp.length > 32768 ||
      typeof sessionId !== "string"
    ) {
      throw new HttpError(400, "Invalid screen offer", "invalid_offer")
    }
    // Direct WebRTC sessions cannot enforce the shared model/quota policy.
    if (getTeamConfig(db).mode === "team")
      throw new HttpError(
        403,
        "Live Assist requires personal mode",
        "team_locked",
      )
    const vault = effectiveUserKey(db, user.id, "openai")
    if (
      !vault?.apiKey ||
      (vault.baseUrl &&
        !/^https:\/\/api\.openai\.com(\/v1)?\/?$/.test(vault.baseUrl))
    ) {
      throw new HttpError(
        400,
        "Set a direct OpenAI API key in Config → Keys",
        "openai_key_required",
      )
    }
    if (await screenReservedOnUpgrade(db, user.id, sessionId) ||
        (await screenHeldBounded(user.id, sessionId)) !== "held")
      throw new HttpError(409, "Take control first", "screen_not_held")
    const form = new FormData()
    form.set("sdp", sdp)
    form.set(
      "session",
      JSON.stringify({
        type: "realtime",
        model: "gpt-realtime",
        output_modalities: ["text"],
        audio: { input: { turn_detection: null } },
      }),
    )
    const answer = await fetch("https://api.openai.com/v1/realtime/calls", {
      method: "POST",
      headers: { Authorization: `Bearer ${vault.apiKey}` },
      body: form,
      redirect: "error",
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(15000)]),
    }).catch(() => null)
    const reply = answer?.ok ? await answer.text() : ""
    if (!reply.startsWith("v=0"))
      throw new HttpError(
        502,
        `OpenAI Realtime unavailable (${answer?.status ?? "connection failed"})`,
        "live_unavailable",
      )
    return json({ sdp: reply })
  }
  if (url.pathname === "/api/desktop/screen/hold" && req.method === "GET") {
    if ((await desktopPhase(user.id)) !== "running") {
      return json({ sessionId: "", held: false })
    }
    const desktop = db.desktop(user.id)
    if (!desktop) return json({ sessionId: "", held: false })
    const base = await opencodeBase(user.id)
    const root = await resolveRootSession(
      base,
      basic(desktop.opencodePassword),
      url.searchParams.get("sessionId") ?? "",
    )
    return json({ sessionId: root, held: await screenHeld(user.id, root) })
  }
  if (url.pathname === "/api/desktop/screen/hold" && req.method === "POST") {
    const body = await readJson(req)
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    const root = await resolveRootSession(
      base,
      basic(desktop.opencodePassword),
      String(body.sessionId ?? ""),
    )
    const screen = await ensureThreadScreen(db, user.id, root, undefined, hub)
    await setScreenHold(user.id, root, screen, db)
    return json({
      sessionId: screen.sessionId,
      path: screen.path,
      held: true,
    })
  }
  if (url.pathname === "/api/desktop/screen/hold" && req.method === "DELETE") {
    const body = await readJson(req)
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    const root = await resolveRootSession(
      base,
      basic(desktop.opencodePassword),
      String(body.sessionId ?? ""),
    )
    await setScreenHold(user.id, root, null, db, hub)
    return json({ sessionId: root, held: false })
  }
  if (url.pathname === "/api/desktop/screen/outcome" && req.method === "GET") {
    const sid = (url.searchParams.get("sessionId") ?? "").trim()
    if (!sid || sid.length > 256 || /\0/.test(sid)) {
      return json({ error: "invalid sessionId" }, 400)
    }
    const row = db.threadScreenOutcome(user.id, sid)
    return json({
      sessionId: sid,
      outcome: row ? { stamp: row.stamp, kind: row.kind } : null,
    })
  }
  if (url.pathname === "/api/desktop/screen/outcome" && req.method === "PUT") {
    const csrfError = csrfErrorForCookieMutation(
      req,
      url,
      rpInfoFor(req, url, db).origin,
    )
    if (csrfError) return json({ error: csrfError }, 403)
    const body = await readJson(req)
    const sid = typeof body.sessionId === "string" ? body.sessionId.trim() : ""
    const stamp = typeof body.stamp === "string" ? body.stamp : ""
    const kind = body.kind
    if (
      !sid ||
      sid.length > 256 ||
      /\0/.test(sid) ||
      !stamp ||
      stamp.length > 512 ||
      /\0/.test(stamp) ||
      (kind !== "done" && kind !== "later")
    ) {
      return json({ error: "invalid screen outcome" }, 400)
    }
    db.setThreadScreenOutcome({
      userId: user.id,
      sessionId: sid,
      stamp,
      kind,
      updatedAt: Date.now(),
    })
    const outcome = { stamp, kind } as const
    hub.emit(user.id, {
      type: "screen.outcome",
      properties: { sessionID: sid, outcome },
    })
    return json({ sessionId: sid, outcome })
  }
  if (
    url.pathname === "/api/desktop/screen/outcome" &&
    req.method === "DELETE"
  ) {
    const csrfError = csrfErrorForCookieMutation(
      req,
      url,
      rpInfoFor(req, url, db).origin,
    )
    if (csrfError) return json({ error: csrfError }, 403)
    const body = await readJson(req)
    const sid = typeof body.sessionId === "string" ? body.sessionId.trim() : ""
    if (!sid || sid.length > 256 || /\0/.test(sid)) {
      return json({ error: "invalid sessionId" }, 400)
    }
    db.clearThreadScreenOutcome(user.id, sid)
    hub.emit(user.id, {
      type: "screen.outcome",
      properties: { sessionID: sid, outcome: null },
    })
    return json({ sessionId: sid, outcome: null })
  }
  if (url.pathname === "/api/desktop/apps" && req.method === "GET") {
    await ensure(user, db)
    const apps = await desktopAppCatalog(user.id)
    return json({ apps: apps.map(({ id, name }) => ({ id, name })) })
  }
  if (url.pathname === "/api/reports" && req.method === "GET") {
    await ensure(user, db)
    const status = url.searchParams.get("status") ?? "all"
    if (status !== "all" && !isReportStatus(status))
      return json({ error: "status must be open, done, wontfix, or all" }, 400)
    const plugin = url.searchParams.get("plugin") ?? ""
    const reports = await desktopReports(user.id, {
      status,
      plugin: plugin || undefined,
    })
    return json({ reports, plugins: summarizeByPlugin(reports) })
  }
  const reportMatch = url.pathname.match(/^\/api\/reports\/([^/]+)$/)
  if (reportMatch && req.method === "PATCH") {
    const body = await readJson(req)
    const status = typeof body.status === "string" ? body.status : ""
    if (!isReportStatus(status))
      return json({ error: "status must be open, done, or wontfix" }, 400)
    let note: string | undefined
    if (body.note !== undefined) {
      if (typeof body.note !== "string")
        return json({ error: "note must be a string" }, 400)
      note = body.note
    }
    await ensure(user, db)
    await setReportStatus(
      user.id,
      decodeURIComponent(reportMatch[1] ?? ""),
      status,
      note,
    )
    hub.emit(user.id, { type: "reports.changed" })
    return json({ ok: true })
  }
  if (url.pathname === "/api/processes" && req.method === "GET") {
    holdOpen?.()
    if (url.searchParams.get("passive") !== "1") await ensure(user, db)
    else if ((await desktopPhase(user.id)) !== "running")
      return json(
        { error: "Bureau en veille. Actualisez pour le démarrer." },
        503,
      )
    const processes = await desktopProcessesOrUnknown(user.id, 8000)
    if (!processes) return json({ error: "Process list unavailable" }, 502)
    return json({ processes }, 200, { "cache-control": "no-store" })
  }
  if (url.pathname === "/api/processes/history" && req.method === "GET") {
    holdOpen?.()
    await ensure(user, db)
    return json({ history: await desktopProcessHistory(user.id) }, 200, {
      "cache-control": "no-store",
    })
  }
  const processAction = url.pathname.match(
    /^\/api\/processes\/([^/]+)\/(log|stop)$/,
  )
  if (
    processAction &&
    req.method === (processAction[2] === "log" ? "GET" : "POST")
  ) {
    const id = processAction[1] ?? ""
    if (!PROCESS_ID_PATTERN.test(id))
      return json({ error: "bad process id" }, 400)
    holdOpen?.()
    await ensure(user, db)
    if (processAction[2] === "log")
      return json(await desktopProcessLog(user.id, id), 200, {
        "cache-control": "no-store",
      })
    const receipt = await stopDesktopProcess(user.id, id)
    hub.emit(user.id, { type: "processes.changed" })
    return json(receipt)
  }
  const processKillMatch = url.pathname.match(/^\/api\/processes\/([^/]+)$/)
  if (processKillMatch && req.method === "DELETE") {
    const processId = processKillMatch[1] ?? ""
    if (!PROCESS_ID_PATTERN.test(processId))
      return json({ error: "bad process id" }, 400)
    holdOpen?.()
    await ensure(user, db)
    await killDesktopProcess(user.id, processId)
    hub.emit(user.id, { type: "processes.changed" })
    return json({ ok: true })
  }
  if (url.pathname === "/api/hardware" && req.method === "GET") {
    if (url.searchParams.get("passive") !== "1") await ensure(user, db)
    else if ((await desktopPhase(user.id)) !== "running")
      return json(
        { error: "Bureau en veille. Actualisez pour le démarrer." },
        503,
      )
    return json(await hardwareStats(user.id, db))
  }
  if (url.pathname === "/api/desktop/apps/launch" && req.method === "POST") {
    const body = await readJson(req)
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    const root = await resolveRootSession(
      base,
      basic(desktop.opencodePassword),
      String(body.sessionId ?? ""),
    )
    const screen = await ensureThreadScreen(db, user.id, root, undefined, hub)
    const launch = await launchDesktopApp(
      user.id,
      root,
      String(body.appId ?? ""),
    )
    return json({ sessionId: screen.sessionId, ...launch })
  }
  if (url.pathname === "/api/keys" && req.method === "GET") {
    const team = getTeamConfig(db)
    const shared = team.mode === "team"
    const catalogSlugs = new Set<string>(
      keyVaultPublic().map((item) => item.id),
    )
    const entry = (key: {
      slug: string
      accountId: string
      gatewayId: string
      gatewaySlug: string
      baseUrl: string
      apiKey: string
      gatewayToken: string
      updatedAt: number
    }) => ({
      slug: key.slug,
      accountId: key.accountId,
      gatewayId: key.gatewayId,
      gatewaySlug: key.gatewaySlug,
      baseUrl: key.baseUrl,
      hasKey: key.apiKey !== "",
      hasGatewayToken: key.gatewayToken !== "",
      updatedAt: key.updatedAt,
    })
    const personal = db
      .getUserKeys(user.id)
      .filter((key) => !key.slug.startsWith("inference:"))
      .filter((key) => !shared || !catalogSlugs.has(key.slug))
      .map(entry)
    const entries = shared
      ? [
          ...db
            .getTeamKeys()
            .filter((key) => catalogSlugs.has(key.slug))
            .map(entry),
          ...personal,
        ]
      : personal
    return json({
      catalog: [...keyVaultPublic(), ...pluginKeyCatalog(db, user.id)],
      entries,
      team: {
        mode: team.mode,
        lockModelPicker: team.lockModelPicker,
        lockWatchdog: team.lockWatchdog,
      },
      sources: {
        viking: resolveVikingProvider(db, user.id)?.keySource ?? null,
        image: resolveImageProvider(db, user.id)?.keySource ?? null,
        video: resolveVideoProvider(db, user.id)?.keySource ?? null,
        model3d: resolveModel3dProvider(db, user.id)?.keySource ?? null,
        system1: resolveSystem1(db, user.id)?.keySource ?? null,
      },
    })
  }
  if (url.pathname === "/api/keys" && req.method === "PUT") {
    const body = await readJson(req)
    const slug = String(body.slug ?? "").trim()
    // Team mode locks only the shared provider slugs; plugin-declared vault
    // slugs stay per-user, so their owner can still manage them here.
    if (keysTeamLocked(db, slug)) {
      return json({ error: "team_locked" }, 403)
    }
    const spec = keyVaultSpecById(slug)
    const pluginKey = spec ? null : pluginKeyBySlug(db, user.id, slug)
    if (!spec && !pluginKey) return json({ error: "unknown key entry" }, 400)
    const current = db.getUserKey(user.id, slug)
    if (pluginKey) {
      // Plugin keys carry only apiKey/accountId/baseUrl (same field set as
      // the per-plugin vault route); gateway fields are shared-spec only.
      const pick = (name: "apiKey" | "accountId" | "baseUrl") =>
        String(body[name] ?? "").trim() || current?.[name] || ""
      const apiKey = pick("apiKey")
      if (apiKey.length > 4096) {
        return json({ error: "apiKey is too long" }, 400)
      }
      const fields: UserKeyFields = {
        apiKey,
        accountId: pick("accountId"),
        gatewayId: "",
        gatewayToken: "",
        gatewaySlug: "",
        baseUrl: pick("baseUrl"),
      }
      if (Object.values(fields).every((value) => value === "")) {
        return json({ error: "at least one field is required" }, 400)
      }
      db.setUserKey(user.id, slug, fields)
      const failedVaultResync = await resyncPluginsForVaultSlug(db, user, slug)
      const applied: Record<string, unknown> = {}
      if (failedVaultResync.length > 0) {
        applied.pluginVaultResync = failedVaultResync
      }
      return json({ ok: true, applied })
    }
    const field = (name: keyof UserKeyFields) =>
      String(body[name] ?? "").trim() || current?.[name] || ""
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
    if (Object.values(fields).every((value) => value === "")) {
      return json({ error: "at least one field is required" }, 400)
    }
    db.setUserKey(user.id, slug, fields)
    const applied = await applyVaultChange(
      user,
      db,
      {
        slug,
        key: fields.apiKey,
      },
      [],
      hub,
    )
    return json({ ok: true, applied })
  }
  if (url.pathname === "/api/keys" && req.method === "DELETE") {
    const slug = url.searchParams.get("slug") ?? ""
    // Same team rule as PUT: shared provider slugs are locked, plugin slugs
    // stay per-user.
    if (keysTeamLocked(db, slug)) {
      return json({ error: "team_locked" }, 403)
    }
    const spec = keyVaultSpecById(slug)
    const pluginKey = spec ? null : pluginKeyBySlug(db, user.id, slug)
    if (!spec && !pluginKey) return json({ error: "unknown key entry" }, 400)
    const current = db.getUserKey(user.id, slug)
    db.clearUserKey(user.id, slug)
    const revoke: ChatKeyEntry[] =
      spec?.chatProvider && current?.apiKey
        ? [{ slug, key: current.apiKey }]
        : []
    const applied = await applyVaultChange(
      user,
      db,
      { slug, key: "" },
      revoke,
      hub,
    )
    return json({ ok: true, applied })
  }
  if (isVikingUserRoute(url.pathname, req.method)) {
    const handled = await handleVikingUserRoutes(req, url, db, user, hub)
    if (handled) return handled
  }
  if (url.pathname === "/api/viking/health" && req.method === "GET") {
    // Passive health read — never wakes a sleeping desktop. Shared with the
    // agent-token route (vikingHealthAnswer). Up to 12 s of upstream work:
    // the request must outlive the idle limit.
    holdOpen?.()
    return json(await vikingHealthAnswer(db, user.id))
  }
  if (url.pathname === "/api/viking/rebuild" && req.method === "GET") {
    const inspected = sharedVikingActive(db)
      ? await inspectSharedVikingEmbedding(db)
      : await inspectDesktopVikingEmbedding(db, user.id)
    return json({
      status: getDesktopVikingRebuildStatus(user.id),
      sharedViking: sharedVikingActive(db),
      ...inspected,
    })
  }
  if (url.pathname === "/api/viking/rebuild" && req.method === "POST") {
    holdOpen?.()
    if (sharedVikingActive(db)) {
      return json(
        {
          error:
            "Memory is shared across the team — an admin can rebuild the shared memory index in Admin → Team → Shared OpenViking.",
          code: "shared_viking_active",
        },
        409,
      )
    }
    let job: Promise<void>
    try {
      job = startDesktopVikingRebuild(db, user.id, hub)
    } catch (error) {
      if (error instanceof HttpError) {
        return json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        )
      }
      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "cannot start memory index rebuild",
        },
        400,
      )
    }
    const settled = await waitForJob(job, adminApplyWaitMs())
    const status = getDesktopVikingRebuildStatus(user.id)
    const inspected = await inspectDesktopVikingEmbedding(db, user.id)
    if (settled && status.lastError) {
      return json(
        {
          ok: false,
          rebuilding: false,
          error: status.lastError,
          status,
          ...inspected,
        },
        502,
      )
    }
    return json({
      ok: true,
      rebuilding: !settled || status.rebuilding,
      status,
      ...inspected,
    })
  }
  if (url.pathname === "/api/viking" && req.method === "GET") {
    const shared = teamMode(db) === "team"
    const sharedInstance = sharedVikingActive(db)
    const saved = db.getVikingProvider(user.id)
    const resolved = resolveVikingProvider(db, user.id)
    const shown = shared ? resolved?.value : saved
    const vaulted = resolved?.keySource === "vault"
    const inspected = sharedInstance
      ? await inspectSharedVikingEmbedding(db)
      : await inspectDesktopVikingEmbedding(db, user.id)
    return json({
      managed: !!resolved?.value.baseURL.includes("/llm/managed/"),
      baseURL: shown?.baseURL ?? "",
      hasKey: hasKey(shared, saved?.apiKey ?? "", resolved?.value.apiKey ?? ""),
      keySource: resolved?.keySource ?? null,
      embedProvider: shown?.embedProvider ?? "",
      embedAccountId: vaulted
        ? (resolved?.value.embedAccountId ?? "")
        : (shown?.embedAccountId ?? ""),
      embedModel: shown?.embedModel ?? "",
      embedDimension: shown?.embedDimension || 1536,
      vlmModel: shown?.vlmModel ?? "",
      vlmSource: shown?.vlmSource ?? "custom",
      vlmProvider: shown?.vlmProvider ?? "",
      supportedVlmProviders: supportedVlmProviderIds(),
      embedProviders: vikingEmbedCatalogPublic(),
      sharedViking: sharedInstance,
      indexEmbedding: inspected.indexEmbedding,
      embeddingMismatch: inspected.embeddingMismatch,
      rebuild: getDesktopVikingRebuildStatus(user.id),
    })
  }
  if (url.pathname === "/api/viking" && req.method === "PUT") {
    holdOpen?.()
    if (teamMode(db) === "team") {
      return json({ error: "team_locked" }, 403)
    }
    const body = await readJson(req)
    const current = db.getRawVikingProvider(user.id)
    const typedKey = String(body.apiKey ?? "").trim()
    const vlmSource = body.vlmSource === "opencode" ? "opencode" : "custom"
    const vlmProvider = String(body.vlmProvider ?? "").trim()
    if (
      vlmSource === "opencode" &&
      !supportedVlmProviderIds().includes(vlmProvider)
    ) {
      return json(
        {
          error: `OpenViking cannot use the OpenCode provider "${vlmProvider || "(none)"}" for its VLM`,
        },
        400,
      )
    }
    const embedProvider = String(body.embedProvider ?? "").trim()
    if (!isVikingEmbedProviderId(embedProvider)) {
      return json(
        {
          error: `Unknown embedding provider "${embedProvider || "(none)"}"`,
        },
        400,
      )
    }
    const entry = embedCatalogById(embedProvider)
    const next: VikingProvider = {
      baseURL:
        entry?.baseMode === "hidden" ? "" : String(body.baseURL ?? "").trim(),
      apiKey:
        entry?.keyMode === "hidden"
          ? ""
          : typedKey ||
            (current?.embedProvider === embedProvider ? current.apiKey : ""),
      embedProvider,
      embedAccountId:
        entry?.accountMode === "hidden"
          ? ""
          : String(body.embedAccountId ?? "").trim(),
      embedModel: String(body.embedModel ?? "").trim(),
      embedDimension: Number(body.embedDimension),
      vlmModel: String(body.vlmModel ?? "").trim(),
      vlmSource,
      vlmProvider: vlmSource === "opencode" ? vlmProvider : "",
    }
    const slug = vikingEmbedVaultSlug(embedProvider)
    const vault = slug ? effectiveUserKey(db, user.id, slug) : null
    const effective = fillVikingFromVault(next, vault)
    const ready: boolean = vikingProviderReady(effective)
    if (!ready) {
      const missing: string[] = []
      if (entry?.accountMode === "required" && !effective.embedAccountId)
        missing.push("account id")
      if (entry?.keyMode === "required" && !effective.apiKey)
        missing.push("API key")
      if (entry?.baseMode === "required" && !effective.baseURL)
        missing.push("base URL")
      if (!effective.embedModel) missing.push("embed model")
      if (!effective.vlmModel)
        missing.push(
          vlmSource === "opencode" ? "VLM provider and model" : "VLM model",
        )
      return json(
        {
          error: `Missing for ${entry?.label ?? "this provider"}: ${missing.join(", ") || "check the form"}`,
        },
        400,
      )
    }
    const credentials = { apiKey: effective.apiKey, accountId: effective.embedAccountId }
    if (incompatibleModel(db, user.id, "personal", "embedding", embedProvider, next.embedModel, credentials) ||
        (vlmSource !== "opencode" && incompatibleModel(db, user.id, "personal", "vlm", embedProvider, next.vlmModel, credentials)))
      return json({ error: "Choose a compatible embedding and vision model." }, 400)
    db.setUserVikingProvider(user.id, next)
    invalidateVikingIndexCache(`desktop:${user.id}`)
    const resolved = resolveVikingProvider(db, user.id)
    const desktop = db.desktop(user.id)
    let applied = false
    let rebuildRequired = false
    let warning: string | undefined
    if (desktop) {
      try {
        const auth = resolveDesktopProviders(db, user.id)
        applied = await syncViking(
          user.id,
          desktop,
          auth.viking,
          auth.chatKeys,
          auth.teamOpencodeAuth,
          db,
        )
      } catch (error) {
        applied = false
        if (
          error instanceof HttpError &&
          error.code === VIKING_REBUILD_REQUIRED
        ) {
          rebuildRequired = true
          warning = error.message
        }
      }
    }
    if (
      !applied &&
      !rebuildRequired &&
      vlmSource === "opencode" &&
      vlmProvider === "openai"
    ) {
      void syncVikingCodexAuth(user.id).catch(() => false)
    }
    invalidateVikingIndexCache(`desktop:${user.id}`)
    const inspected = await inspectDesktopVikingEmbedding(db, user.id)
    return json({
      ok: true,
      applied,
      keySource: resolved?.keySource ?? null,
      ...(rebuildRequired ? { rebuildRequired: true, warning } : {}),
      ...(inspected.indexEmbedding
        ? { indexEmbedding: inspected.indexEmbedding }
        : {}),
      ...(inspected.embeddingMismatch
        ? { embeddingMismatch: inspected.embeddingMismatch }
        : {}),
    })
  }
  if (url.pathname === "/api/image" && req.method === "GET") {
    const saved = db.getImageProvider(user.id)
    const selected =
      imageProviderById(saved?.provider ?? "") ?? imageProviders[0]
    const resolved = resolveImageProvider(db, user.id)
    return json({
      providers: imageProviderPublic(),
      provider: saved?.provider ?? selected?.id ?? "",
      // When the vault fills the credentials, show its account id so the
      // locked field displays what is actually used (not a secret).
      accountId:
        resolved?.keySource === "vault"
          ? resolved.value.accountId
          : (saved?.accountId ?? ""),
      model: saved?.model ?? selected?.defaultModel ?? "",
      hasKey: hasKey(
        teamMode(db) === "team",
        saved?.apiKey ?? "",
        resolved?.value.apiKey ?? "",
      ),
      keySource: resolved?.keySource ?? null,
    })
  }
  if (url.pathname === "/api/image" && req.method === "PUT") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    const body = await readJson(req)
    const current = db.getRawImageProvider(user.id)
    const spec = imageProviderById(String(body.provider ?? "").trim())
    if (!spec) return json({ error: "unsupported image provider" }, 400)
    const typedKey = String(body.apiKey ?? "").trim()
    const next: ImageProvider = {
      provider: spec.id,
      accountId: String(body.accountId ?? "").trim(),
      apiKey: typedKey || (current?.provider === spec.id ? current.apiKey : ""),
      model: String(body.model ?? "").trim() || spec.defaultModel,
    }
    const vault = effectiveUserKey(db, user.id, imageVaultSlug(spec.id))
    if (!imageAuthReady(fillImageFromVault(next, vault))) {
      return json(
        { error: "the fields required by this provider are missing" },
        400,
      )
    }
    if (incompatibleModel(db, user.id, "personal", "image", next.provider, next.model, next))
      return json({ error: "Choose a compatible model for this provider." }, 400)
    db.setImageProvider(user.id, next)
    const resolved = resolveImageProvider(db, user.id)
    return json({
      keySource: resolved?.keySource ?? null,
      ...(await applyImageAuth(user.id, resolved?.value ?? next)),
    })
  }
  if (url.pathname === "/api/image" && req.method === "DELETE") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    db.clearImageProvider(user.id)
    try {
      await syncImageAuth(user.id, null)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing cf-ai setup")) {
        return json(
          {
            error: message || "removed, but the desktop still has credentials",
          },
          502,
        )
      }
    }
    return json({ ok: true })
  }
  if (url.pathname === "/api/voice" && req.method === "GET") {
    const resolved = resolveVoiceConfig(db, user.id)
    const saved = teamMode(db) === "team" ? resolved.value : db.getVoiceConfig(user.id)
    const sttSpec = voiceProviderById(saved.sttProvider)
    const ttsSpec = voiceProviderById(saved.ttsProvider)
    const stt = voiceService(db, user.id, "stt")
    const tts = voiceService(db, user.id, "tts")
    const shared = teamMode(db) === "team"
    const activeStt = stt ? null : effectiveSpeech(db, user.id, teamMode(db), "stt", resolved.value)
    const activeTts = tts ? null : effectiveSpeech(db, user.id, teamMode(db), "tts", resolved.value)
    // Saved rows may still carry the pre-consolidation Cloudflare provider
    // ids and the retired whisper model; the form only speaks canonical
    // ids and catalog models.
    const sttModel = sttSpec
      ? normalizeVoiceModel(sttSpec, saved.sttModel)
      : saved.sttModel
    const ttsModel = ttsSpec
      ? normalizeVoiceModel(ttsSpec, saved.ttsModel)
      : saved.ttsModel
    return json({
      providers: voiceProvidersPublic(resolved.value),
      sttStreaming: sttStreaming(
        !activeStt || resolved.sttSource === "missing"
          ? null
          : parseSttConfig(activeStt),
      ),
      stt: {
        ready: stt ? stt !== "stale" : !!activeStt && voiceReady(activeStt, "stt"),
        override: stt === "stale" ? {} : stt ? { model: stt.model } : null,
        provider: canonicalVoiceProviderId(saved.sttProvider),
        // When the vault fills the credentials, show its account id so the
        // locked field displays what is actually used (account ids are not
        // secret; the key itself never leaves the server).
        accountId: shared ? "" :
          resolved.sttSource === "vault"
            ? resolved.value.sttAccountId
            : saved.sttAccountId,
        model: sttModel,
        hasKey: hasKey(shared, saved.sttApiKey, resolved.value.sttApiKey),
        keySource: (shared ? resolved.value.sttProvider : saved.sttProvider)
          ? resolved.sttSource
          : null,
      },
      tts: {
        ready: tts ? tts !== "stale" : !!activeTts && voiceReady(activeTts, "tts"),
        override: tts === "stale" ? {} : tts ? { model: tts.model } : null,
        provider: canonicalVoiceProviderId(saved.ttsProvider),
        accountId: shared ? "" :
          resolved.ttsSource === "vault"
            ? resolved.value.ttsAccountId
            : saved.ttsAccountId,
        model: ttsModel,
        voice:
          parseTtsConfig(resolved.value)?.voice || saved.ttsVoice || (ttsSpec ? defaultVoiceFor(ttsSpec, ttsModel) : ""),
        hasKey: hasKey(shared, saved.ttsApiKey, resolved.value.ttsApiKey),
        keySource: (shared ? resolved.value.ttsProvider : saved.ttsProvider)
          ? resolved.ttsSource
          : null,
      },
      language: saved.language,
      sttLanguage: saved.sttLanguage ?? saved.language,
      ttsLanguage: saved.language,
    })
  }
  if (url.pathname === "/api/voice" && req.method === "PUT") {
    const body = (await readJson(req)) as Record<string, unknown>
    if (teamWriteLocked(db, user.role) && voiceSharedFieldsPresent(body)) {
      return json({ error: "team_locked" }, 403)
    }
    const preferencesOnly = teamMode(db) === "team" && !voiceSharedFieldsPresent(body)
    const save: Array<() => void> = []
    const { next, error } = applyVoicePatch(db.getVoiceConfig(user.id), body,
      preferencesOnly ? undefined : { db, userId: user.id, save })
    if (error) return json({ error }, 400)
    const sttVault = effectiveUserKey(
      db,
      user.id,
      voiceVaultSlug(next.sttProvider),
    )
    const ttsVault = effectiveUserKey(
      db,
      user.id,
      voiceVaultSlug(next.ttsProvider),
    )
    const filled: VoiceConfig = {
      ...next,
      sttApiKey: next.sttApiKey || sttVault?.apiKey || "",
      sttAccountId: next.sttAccountId || sttVault?.accountId || "",
      ttsApiKey: next.ttsApiKey || ttsVault?.apiKey || "",
      ttsAccountId: next.ttsAccountId || ttsVault?.accountId || "",
    }
    const checked = preferencesOnly
      ? { ...resolveVoiceConfig(db, user.id).value, ttsVoice: next.ttsVoice, language: next.language }
      : resolvedSpeechProfiles(db, user.id, "personal", filled)
    const languageError = voiceLanguageError(checked)
    if (languageError) return json({ error: languageError }, 400)
    if (!preferencesOnly && (
      (next.sttProvider && !voiceReady(checked, "stt")) ||
      (next.ttsProvider && !voiceReady(checked, "tts"))
    )) {
      return json(
        { error: "the fields required by this provider are missing" },
        400,
      )
    }
    const configError = preferencesOnly ? null : voiceConfigError(next)
    if (configError) return json({ error: configError }, 400)
    for (const persist of save) persist()
    db.setVoiceConfig(user.id, next)
    const resolved = resolveVoiceConfig(db, user.id)
    return json({
      sttKeySource: next.sttProvider ? resolved.sttSource : null,
      ttsKeySource: next.ttsProvider ? resolved.ttsSource : null,
      ok: true,
    })
  }
  if (url.pathname === "/api/voice" && req.method === "DELETE") {
    db.clearVoiceConfig(user.id)
    return json({ ok: true })
  }
  if (url.pathname === "/api/watchdog" && req.method === "GET") {
    const saved = db.getWatchdogConfig(user.id)
    const resolved = resolveWatchdogConfig(db, user.id)
    const spec = watchdogProviderById(saved.provider)
    const findings = db.watchdogFindings(user.id, { limit: 200 })
    const shared = teamMode(db) === "team"
    return json({
      providers: watchdogProviderPublic(),
      config: {
        enabled: saved.enabled,
        stopOnHigh: saved.stopOnHigh,
        provider: saved.provider,
        accountId:
          resolved.keySource === "vault"
            ? resolved.value.accountId
            : saved.accountId,
        model: saved.model || spec?.defaultModel || "",
        baseUrl: saved.baseUrl,
        hasKey: hasKey(shared, saved.apiKey, resolved.value.apiKey),
        keySource: (shared ? resolved.value.provider : saved.provider)
          ? resolved.keySource
          : null,
      },
      findings: findings.map(findingPublic),
      unread: findings.filter((row) => row.status === "new").length,
    })
  }
  if (url.pathname === "/api/watchdog/config" && req.method === "PUT") {
    const body = (await readJson(req)) as Record<string, unknown>
    if (teamWriteLocked(db, user.role)) {
      const toggles = objectHasAnyField(body, ["enabled", "stopOnHigh"])
      if (
        watchdogSharedFieldsPresent(body) ||
        (getTeamConfig(db).lockWatchdog && toggles)
      ) {
        return json({ error: "team_locked" }, 403)
      }
    }
    const patched = applyWatchdogPatch(db.getWatchdogConfig(user.id), body)
    if (patched.error) return json({ error: patched.error }, 400)
    const next = patched.next
    const vault = effectiveUserKey(
      db,
      user.id,
      watchdogProviderById(next.provider)?.vaultSlug ?? "",
    )
    const filled = {
      ...next,
      apiKey: next.apiKey || vault?.apiKey || "",
      accountId: next.accountId || vault?.accountId || "",
    }
    const configError = watchdogConfigError(filled)
    if (configError) return json({ error: configError }, 400)
    if (incompatibleModel(db, user.id, "personal", "watchdog", next.provider, next.model, next))
      return json({ error: "Choose a compatible model for this provider." }, 400)
    db.setWatchdogConfig(user.id, next)
    let syncError: string | null = null
    try {
      // Always push the full payload: an empty provider means rules-only,
      // and the daemon must still learn the current toggles.
      const effective =
        getTeamConfig(db).mode === "team"
          ? resolveWatchdogConfig(db, user.id).value
          : filled
      await syncWatchdogConfig(user.id, watchdogContainerPayload(effective))
    } catch (error) {
      syncError = error instanceof Error ? error.message : "sync failed"
    }
    return json({ ok: true, ...(syncError ? { syncError } : {}) })
  }
  if (url.pathname === "/api/watchdog/config" && req.method === "DELETE") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    const current = db.getWatchdogConfig(user.id)
    db.clearWatchdogProvider(user.id)
    try {
      await syncWatchdogConfig(
        user.id,
        watchdogContainerPayload({
          ...current,
          provider: "",
          accountId: "",
          apiKey: "",
          model: "",
          baseUrl: "",
        }),
      )
    } catch {
      // the boot re-sync rewrites the file on the next start
    }
    return json({ ok: true })
  }
  if (
    url.pathname.startsWith("/api/watchdog/findings/") &&
    req.method === "POST"
  ) {
    const id = url.pathname.slice("/api/watchdog/findings/".length)
    const body = (await readJson(req)) as Record<string, unknown>
    const status = String(body.status ?? "")
    if (status !== "reviewed" && status !== "dismissed" && status !== "new") {
      return json({ error: "status must be new, reviewed, or dismissed" }, 400)
    }
    const updated = db.setWatchdogFindingStatus(id, user.id, status)
    if (!updated) return json({ error: "not found" }, 404)
    return json({ ok: true, finding: findingPublic(updated) })
  }
  if (url.pathname === "/api/dashboard-actions" && req.method === "POST") {
    const input = await readJson(req)
    try {
      const review = dashboardApproval(db, user.id, input)
      if (review) return Response.json(review, { headers: { "cache-control": "no-store" } })
    } catch { /* Never include provider configuration in a refusal. */ }
    return json({ error: "unavailable" }, 409)
  }
  const streamStt = url.pathname === "/api/stt/stream" && req.method === "GET"
  if (streamStt || (url.pathname === "/api/stt" && req.method === "POST")) {
    if (
      streamStt &&
      req.headers.get("origin") !== rpInfoFor(req, url, db).origin
    ) {
      return json({ error: "invalid origin" }, 403)
    }
    const protocol = streamStt ? req.headers.get("sec-websocket-protocol") : null
    const approval = protocol?.startsWith("ob-speech.") ? protocol.slice(10) : req.headers.get("x-ob-speech-approval")
    if (!checkSpeechApproval(db, user.id, approval, "stt", streamStt ? "stream" : "post"))
      return json({error: "stale_context"}, 409)
    const service = voiceService(db, user.id, "stt")
    if (service === "stale")
      return json(
        { error: "Select an available STT model in Config → Providers" },
        409,
      )
    const resolved = resolveVoiceConfig(db, user.id)
    const sttLanguage = resolved.value.sttLanguage ?? resolved.value.language
    if (!service && !resolved.value.sttProvider) {
      return json({ error: "configure a speech-to-text provider first" }, 400)
    }
    if (!service && resolved.sttSource === "missing") {
      return json({ error: "the speech-to-text provider has no API key" }, 400)
    }
    const speechScope = teamMode(db)
    const speech = service ? resolved.value : effectiveSpeech(db,user.id,speechScope,"stt",resolved.value)
    if (!speech) {
      const retired = isRetired(db, user.id, speechScope, "stt", resolved.value.sttProvider, resolved.value.sttModel)
      return json({
        error: "This speech model is unavailable. Choose a compatible model in Settings → Providers.",
        code: retired ? "model_retired" : "model_unavailable",
      }, retired ? 410 : 409)
    }
    const sttConfig = parseSttConfig(speech)
    if (!service && !sttConfig) {
      return json(
        {
          error:
            "the speech-to-text provider is missing a required field or model",
        },
        400,
      )
    }
    if (streamStt) {
      if (service || !sttConfig || sttStreaming(sttConfig) === "none")
        return json({ error: "streaming unavailable" }, 400)
      if (
        server?.upgrade(req, {
          ...(protocol && approval && { headers: { "sec-websocket-protocol": protocol } }),
          data: {
            kind: "dictation",
            approval,
            userId: user.id,
            config: sttConfig,
            language: sttLanguage,
          },
        })
      )
        return
      return json({ error: "websocket required" }, 400)
    }
    const form = await req.formData().catch(() => null)
    if (!checkSpeechApproval(db, user.id, approval, "stt", "check"))
      return json({error: "stale_context"}, 409)
    const file = form?.get("audio")
    if (!(file instanceof File)) {
      return json({ error: "audio file is required" }, 400)
    }
    if (file.size > STT_MAX_BYTES) {
      return json({ error: "the recording is too large" }, 413)
    }
    holdOpen?.()
    if (service) {
      try {
        return json({
          text: await serviceTranscription(
            service,
            file,
            sttLanguage,
            req.signal,
          ),
        })
      } catch {
        return json(
          { error: "Transcription failed with the selected STT model" },
          502,
        )
      }
    }
    const audio = new Uint8Array(await file.arrayBuffer())
    if (!checkSpeechApproval(db, user.id, approval, "stt", "check"))
      return json({error: "stale_context"}, 409)
    try {
      const text = await runStt({
        config: sttConfig!,
        language: sttLanguage,
        audio,
        mime: file.type,
      })
      return json({ text })
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (error instanceof RetiredModelError && sttConfig?.provider === "cloudflare-stt") {
        markRetired(db, user.id, speechScope, "stt", sttConfig.provider, error.id, sttConfig.apiKey, sttConfig.accountId)
        return json({ error: error.message, code: "model_retired" }, 410)
      }
      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "transcription failed, try again",
        },
        502,
      )
    }
  }
  if (url.pathname === "/api/tts" && req.method === "POST") {
    const body = (await readJson(req)) as Record<string, unknown>
    const text = String(body.text ?? "")
    if (!text.trim()) return json({ error: "text is required" }, 400)
    if (!checkSpeechApproval(db, user.id, req.headers.get("x-ob-speech-approval"), "tts", "post"))
      return json({error: "stale_context"}, 409)
    const service = voiceService(db, user.id, "tts")
    if (service === "stale")
      return json(
        { error: "Select an available TTS model in Config → Providers" },
        409,
      )
    if (service) {
      holdOpen?.()
      try {
        return await serviceSpeech(service, text, req.signal)
      } catch {
        return json(
          { error: "Speech synthesis failed with the selected TTS model" },
          502,
        )
      }
    }
    const resolved = resolveVoiceConfig(db, user.id)
    if (!resolved.value.ttsProvider) {
      return json({ error: "configure a text-to-speech provider first" }, 400)
    }
    if (resolved.ttsSource === "missing") {
      return json({ error: "the text-to-speech provider has no API key" }, 400)
    }
    const speechScope = teamMode(db)
    const speech = effectiveSpeech(db,user.id,speechScope,"tts",resolved.value)
    if (!speech) {
      const retired = isRetired(db, user.id, speechScope, "tts", resolved.value.ttsProvider, resolved.value.ttsModel)
      return json({
        error: "This speech model is unavailable. Choose a compatible model in Settings → Providers.",
        code: retired ? "model_retired" : "model_unavailable",
      }, retired ? 410 : 409)
    }
    const ttsConfig = parseTtsConfig(speech)
    if (!ttsConfig) {
      return json(
        {
          error:
            "the text-to-speech provider is missing a required field or model",
        },
        400,
      )
    }
    try {
      holdOpen?.()
      const audio = await runTts({
        config: ttsConfig,
        language: resolved.value.language,
        text,
        signal: req.signal,
      })
      return new Response(Buffer.from(audio.bytes), {
        headers: {
          "content-type": audio.mime,
          "cache-control": "no-store",
        },
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (error instanceof RetiredModelError && ttsConfig?.provider === "cloudflare-tts") {
        markRetired(db, user.id, speechScope, "tts", ttsConfig.provider, error.id, ttsConfig.apiKey, ttsConfig.accountId)
        return json({ error: error.message, code: "model_retired" }, 410)
      }
      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "speech synthesis failed, try again",
        },
        502,
      )
    }
  }
  if (url.pathname === "/api/video" && req.method === "GET") {
    const saved = db.getVideoProvider(user.id)
    const selected =
      videoProviderById(saved?.provider ?? "") ?? videoProviders[0]
    const resolved = resolveVideoProvider(db, user.id)
    return json({
      providers: videoProviderPublic(),
      provider: saved?.provider ?? selected?.id ?? "",
      accountId:
        resolved?.keySource === "vault"
          ? resolved.value.accountId
          : (saved?.accountId ?? ""),
      model: saved?.model ?? selected?.defaultModel ?? "",
      hasKey: hasKey(
        teamMode(db) === "team",
        saved?.apiKey ?? "",
        resolved?.value.apiKey ?? "",
      ),
      keySource: resolved?.keySource ?? null,
    })
  }
  if (url.pathname === "/api/video" && req.method === "PUT") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    const body = await readJson(req)
    const current = db.getRawVideoProvider(user.id)
    const spec = videoProviderById(String(body.provider ?? "").trim())
    if (!spec) return json({ error: "unsupported video provider" }, 400)
    const typedKey = String(body.apiKey ?? "").trim()
    const next: VideoProvider = {
      provider: spec.id,
      accountId: String(body.accountId ?? "").trim(),
      apiKey: typedKey || (current?.provider === spec.id ? current.apiKey : ""),
      model: String(body.model ?? "").trim() || spec.defaultModel,
    }
    const vault = effectiveUserKey(db, user.id, videoVaultSlug(spec.id))
    const resolvedNext = fillVideoFromVault(next, vault)
    if (!videoAuthReady(resolvedNext)) {
      return json(
        { error: "the fields required by this provider are missing" },
        400,
      )
    }
    if (videoModelLooksLikeImage(next.model)) {
      return json(
        {
          error: `${next.model} is an image model, not a video model. Pick a video model for ${spec.label} (examples: ${(videoModelCatalog[spec.id] ?? []).join(", ")}).`,
        },
        400,
      )
    }
    if (incompatibleModel(db, user.id, "personal", "video", next.provider, next.model, next))
      return json({ error: "Choose a compatible model for this provider." }, 400)
    db.setVideoProvider(user.id, next)
    const resolved = resolveVideoProvider(db, user.id)
    return json({
      keySource: resolved?.keySource ?? null,
      ...(await applyVideoAuth(user.id, resolved?.value ?? next)),
    })
  }
  if (url.pathname === "/api/video" && req.method === "DELETE") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    db.clearVideoProvider(user.id)
    try {
      await syncVideoAuth(user.id, null)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing video setup")) {
        return json(
          {
            error: message || "removed, but the desktop still has credentials",
          },
          502,
        )
      }
    }
    return json({ ok: true })
  }
  if (url.pathname === "/api/model3d" && req.method === "GET") {
    const saved = db.getModel3dProvider(user.id)
    const selected =
      model3dProviderById(saved?.provider ?? "") ?? model3dProviders[0]
    const resolved = resolveModel3dProvider(db, user.id)
    return json({
      providers: model3dProviderPublic(),
      provider: saved?.provider ?? selected?.id ?? "",
      accountId:
        resolved?.keySource === "vault"
          ? resolved.value.accountId
          : (saved?.accountId ?? ""),
      model: saved?.model ?? selected?.defaultModel ?? "",
      hasKey: hasKey(
        teamMode(db) === "team",
        saved?.apiKey ?? "",
        resolved?.value.apiKey ?? "",
      ),
      keySource: resolved?.keySource ?? null,
    })
  }
  if (url.pathname === "/api/model3d" && req.method === "PUT") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    const body = await readJson(req)
    const current = db.getRawModel3dProvider(user.id)
    const spec = model3dProviderById(String(body.provider ?? "").trim())
    if (!spec) return json({ error: "unsupported 3d model provider" }, 400)
    const typedKey = String(body.apiKey ?? "").trim()
    const next: Model3dProvider = {
      provider: spec.id,
      accountId: String(body.accountId ?? "").trim(),
      apiKey: typedKey || (current?.provider === spec.id ? current.apiKey : ""),
      model: String(body.model ?? "").trim() || spec.defaultModel,
    }
    const vault = effectiveUserKey(db, user.id, model3dVaultSlug(spec.id))
    if (!model3dAuthReady(fillModel3dFromVault(next, vault))) {
      return json(
        { error: "the fields required by this provider are missing" },
        400,
      )
    }
    if (incompatibleModel(db, user.id, "personal", "model3d", next.provider, next.model, next))
      return json({ error: "Choose a compatible model for this provider." }, 400)
    db.setModel3dProvider(user.id, next)
    const resolved = resolveModel3dProvider(db, user.id)
    return json({
      keySource: resolved?.keySource ?? null,
      ...(await applyModel3dAuth(user.id, resolved?.value ?? next)),
    })
  }
  if (url.pathname === "/api/model3d" && req.method === "DELETE") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    db.clearModel3dProvider(user.id)
    try {
      await syncModel3dAuth(user.id, null)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing model3d setup")) {
        return json(
          {
            error: message || "removed, but the desktop still has credentials",
          },
          502,
        )
      }
    }
    return json({ ok: true })
  }
  if (url.pathname === "/api/system1" && req.method === "GET") {
    const saved = db.getSystem1(user.id)
    const selected =
      system1ProviderById(saved?.provider ?? "") ?? system1Providers[0]
    const resolved = resolveSystem1(db, user.id)
    const vaulted = resolved?.keySource === "vault"
    const shared = teamMode(db) === "team"
    return json({
      providers: system1ProviderPublic(),
      provider: saved?.provider ?? selected?.id ?? "",
      endpoint: saved?.endpoint ?? "",
      model: saved?.model ?? selected?.defaultModel ?? "",
      accountId: vaulted ? resolved.value.accountId : (saved?.accountId ?? ""),
      gatewayId: vaulted ? resolved.value.gatewayId : (saved?.gatewayId ?? ""),
      slug: vaulted ? resolved.value.slug || "jev" : (saved?.slug ?? "jev"),
      hasKey: hasKey(shared, saved?.apiKey ?? "", resolved?.value.apiKey ?? ""),
      hasGatewayToken: hasKey(
        shared,
        saved?.gatewayToken ?? "",
        resolved?.value.gatewayToken ?? "",
      ),
      keySource: resolved?.keySource ?? null,
    })
  }
  if (url.pathname === "/api/system1" && req.method === "PUT") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    const body = await readJson(req)
    const current = db.getSystem1(user.id)
    const spec = system1ProviderById(String(body.provider ?? "").trim())
    if (!spec) return json({ error: "unsupported provider" }, 400)
    const endpoint = String(body.endpoint ?? "").trim()
    const accountId = String(body.accountId ?? "").trim()
    const gatewayId = String(body.gatewayId ?? "").trim()
    const slug = String(body.slug ?? "").trim()
    for (const [name, value] of [
      ["account", accountId],
      ["gateway", gatewayId],
      ["slug", slug],
    ] as const) {
      const fieldError = system1FieldError(name, value)
      if (fieldError) return json({ error: fieldError }, 400)
    }
    const typedKey = String(body.apiKey ?? "").trim()
    const typedGateway = String(body.gatewayToken ?? "").trim()
    const next: System1Provider = {
      provider: spec.id,
      endpoint,
      apiKey: typedKey || (current?.provider === spec.id ? current.apiKey : ""),
      gatewayToken: spec.gatewayToken
        ? typedGateway ||
          (current?.provider === spec.id ? current.gatewayToken : "")
        : "",
      model: String(body.model ?? "").trim() || spec.defaultModel,
      accountId,
      gatewayId,
      slug,
    }
    const vault = effectiveUserKey(db, user.id, system1VaultSlug(spec.id))
    const resolvedNext = fillSystem1FromVault(next, vault)
    next.endpoint = resolvedNext.endpoint
    const endpointError = system1EndpointError(spec.id, next.endpoint)
    if (endpointError) return json({ error: endpointError }, 400)
    if (spec.keyRequired && !resolvedNext.apiKey) {
      return json({ error: "API key is required" }, 400)
    }
    if (incompatibleModel(db, user.id, "personal", "system1", next.provider, next.model, next))
      return json({ error: "Choose a compatible model for this provider." }, 400)
    db.setSystem1(user.id, next)
    const resolved = resolveSystem1(db, user.id)
    return json({
      keySource: resolved?.keySource ?? null,
      ...(await applySystem1(user.id, resolved?.value ?? next)),
    })
  }
  if (url.pathname === "/api/system1" && req.method === "DELETE") {
    if (teamWriteLocked(db, user.role)) {
      return json({ error: "team_locked" }, 403)
    }
    db.clearSystem1(user.id)
    try {
      await syncSystem1(user.id, resolveSystem1(db, user.id)?.value ?? null)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (!message.includes("missing system1 setup")) {
        return json(
          {
            error: message || "removed, but the desktop still has the provider",
          },
          502,
        )
      }
    }
    return json({ ok: true })
  }
  const managedProject = await handleProjectManage(req, url, db, user, hub)
  if (managedProject) return managedProject
  const projectRef = url.pathname.match(
    /^\/api\/projects\/([^/]+)\/(files|file)$/,
  )
  if (projectRef && (req.method === "GET" || req.method === "PUT")) {
    const project = resolveUserProject(
      db,
      user,
      decodeURIComponent(projectRef[1] ?? ""),
    )
    if (!project) return json({ error: "not found" }, 404)
    const kind = projectRef[2]
    if (kind === "files" && req.method === "GET") {
      const path = projectSubpath(
        project.path,
        url.searchParams.get("path") || project.path,
      )
      if (!path) return json({ error: "not found" }, 404)
      const desktop = await ensure(user, db)
      const base = await opencodeBase(user.id)
      const upstream = await fetch(
        opencodeFileUrl(base, "list", project.path, path),
        {
          headers: basic(desktop.opencodePassword),
          signal: AbortSignal.timeout(30_000),
        },
      )
      if (!upstream.ok) return json({ error: "listing failed" }, 502)
      return new Response(upstream.body, {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      })
    }
    if (kind === "file" && req.method === "GET") {
      const path = projectSubpath(
        project.path,
        url.searchParams.get("path") ?? "",
      )
      if (!path) return json({ error: "not found" }, 404)
      const desktop = await ensure(user, db)
      const base = await opencodeBase(user.id)
      const upstream = await fetch(
        opencodeFileUrl(base, "content", project.path, path),
        {
          headers: basic(desktop.opencodePassword),
          signal: AbortSignal.timeout(30_000),
        },
      )
      if (!upstream.ok) return json({ error: "not found" }, 404)
      const body = (await upstream.json().catch(() => null)) as {
        type?: unknown
        encoding?: unknown
        content?: unknown
      } | null
      if (!body || typeof body.content !== "string")
        return json({ error: "not found" }, 404)
      if (body.content.length > MAX_PROJECT_FILE_CHARS)
        return json({ error: "file is too large to open" }, 413)
      return json({
        type: body.type,
        encoding: body.encoding,
        content: body.content,
      })
    }
    if (kind === "file" && req.method === "PUT") {
      if (project.readOnly) {
        return json(
          { error: "this shared project is read-only for your role" },
          403,
        )
      }
      const path = projectSubpath(
        project.path,
        url.searchParams.get("path") ?? "",
      )
      if (!path) return json({ error: "not found" }, 404)
      const raw = await req.text()
      if (raw.length > MAX_PROJECT_FILE_CHARS)
        return json({ error: "file is too large to save" }, 413)
      if (raw.includes("\0"))
        return json({ error: "binary files cannot be saved here" }, 400)
      await ensure(user, db)
      await writeProjectFile(user.id, path, new TextEncoder().encode(raw))
      if (project.shared && project.projectId) {
        for (const peerId of usersWithSharedProjectAccess(
          db,
          project.projectId,
        )) {
          if (peerId !== user.id) {
            hub.emit(peerId, {
              type: "project.files",
              properties: { files: [path] },
            })
          }
        }
      }
      return json({ ok: true })
    }
  }
  const projectSearch = url.pathname.match(/^\/api\/projects\/([^/]+)\/search$/)
  if (projectSearch && req.method === "GET") {
    const project = resolveUserProject(
      db,
      user,
      decodeURIComponent(projectSearch[1] ?? ""),
    )
    if (!project) return json({ error: "not found" }, 404)
    await ensure(user, db)
    const find = await opencodeExec(user.id, [
      "sh",
      "-c",
      `find ${shellQuote(project.path)} -type f -not -path '*/.git/*' -not -path '*/node_modules/*' 2>/dev/null | head -n 2000`,
    ])
    const files = find.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(`${project.path}/`))
    return json({ files })
  }
  if (url.pathname === "/api/experiences") {
    holdOpen?.()
    return experiences(req, db, user)
  }
  if (isSkillsRequest(url.pathname)) {
    holdOpen?.()
    const handled = await handleSkills(req, url, db, user, hub, (options) =>
      skillsClient(user, db, options?.wake !== false, options?.scope),
    )
    if (handled) return handled
    return json({ error: "not found" }, 404)
  }
  if (ai && (url.pathname===grantPath || url.pathname.startsWith(gatewayBase+"/"))) {
    if (req.method!=="GET" && req.method!=="POST") return json({error:"invalid method"},405)
    const csrf=csrfErrorForCookieMutation(req,url,rpInfoFor(req,url,db).origin)
    if (csrf) return json({error:csrf},403)
    if (!allowPushRate((url.pathname===grantPath ? "connector-grants:" : "connector:")+user.id,120,60000)) return json({error:"too many requests"},429)
    holdOpen?.()
    const catalog=async (u:User)=>(await connectedModels(u,db,true)).models
    const valid=()=>userFrom(req,db)?.id===user.id
    if (url.pathname===grantPath) return grantSettings(req,db,user,ai,catalog,valid)
    const plugin=req.headers.get("x-open-bot-plugin-id")
    if (!plugin) return json({error:"missing plugin"},403)
    const check=desktopRequestCheck(req,user.id,desktopSessionHash(req),plugin)
    return handleGateway(req,db,ai,catalog,{userId:user.id,plugin,valid:()=>{check?.();return valid()}})
  }
  if (url.pathname === "/api/providers/plugins") {
    if (req.method === "POST") holdOpen?.()
    if (req.method==="POST" && csrfErrorForCookieMutation(req,url,rpInfoFor(req,url,db).origin)) return json({error:"csrf"},403)
    return inferenceSettings(req,db,user,hub,undefined,undefined,sha256(readCookie(req)),()=>userFrom(req,db)?.id===user.id)
  }
  if (url.pathname === "/api/providers" && req.method === "GET") {
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    const headers = basic(desktop.opencodePassword)
    // A non-OK upstream must surface as an error, never as an empty
    // catalog: an empty list reads as "no provider can be added" and
    // hides a broken desktop OpenCode (same rule as connectedModels).
    const providerJson = async (path: string) => {
      const res = await fetch(`${base}${path}`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok)
        throw new HttpError(
          502,
          `provider list failed (${res.status})`,
          "provider_list_failed",
        )
      return res.json()
    }
    const [providers, auth] = await Promise.all([
      providerJson("/provider"),
      providerJson("/provider/auth"),
    ])
    const catalog = (providers?.all ?? [])
      .filter(
        (item: { id?: unknown; name?: unknown }) =>
          typeof item?.id === "string",
      )
      .map((item: { id: string; name?: unknown }) => ({
        id: item.id,
        name: typeof item.name === "string" && item.name ? item.name : item.id,
      }))
    const saved = db.desktop(user.id)
    const selection = effectiveSelection(db, user)
    // CLI subscription providers live outside opencode's provider auth:
    // probe the desktop for each CLI's own login state. A null probe
    // (image predates cli-status.sh) reports unknown, never logged out.
    const cliStatus = await probeCliProviders(user.id).catch(() => null)
    const cliById = new Map((cliStatus ?? []).map((row) => [row.id, row]))
    // Providers disconnected at the config level (see the logout route):
    // the daemon excludes them, but the picker keeps them re-connectable.
    const disabled = await opencodeDisabledProviders(user.id).catch(
      () => [] as string[],
    )
    return json({
      providers: {
        catalog: catalog.filter(
          (p: { id: string }) =>
            p.id !== "open-bot-ai" && !p.id.startsWith(pluginPrefix),
        ),
        connected: (providers?.connected ?? []).filter(
          (id: string) => id !== "open-bot-ai" && !id.startsWith(pluginPrefix),
        ),
        disabled: disabled.filter((id) => !id.startsWith(pluginPrefix)),
      },
      cliProviders: {
        available: cliStatus !== null,
        items: cliProviders.map((provider) => {
          const row = cliById.get(provider.id)
          return {
            id: provider.id,
            label: provider.label,
            description: provider.description,
            installed: row ? row.installed : null,
            loggedIn: row ? row.loggedIn : null,
            account: row?.account ?? null,
            // A CLI that publishes its own catalog (Antigravity) reports
            // what the signed-in plan can use; older images report none.
            loginHint: provider.loginHint ?? null,
            models: (row?.models?.length ? row.models : provider.models).map(
              (model) => ({
                id: model.id,
                name: model.name,
              }),
            ),
          }
        }),
      },
      auth: publicProviderAuth(auth),
      team: {
        mode: teamMode(db),
        // Non-admins in team mode consume the shared provider auth; the
        // login/logout flows are admin-only (same rule as the Keys tab).
        lockedAuth: teamWriteLocked(db, user.role),
      },
      selected: saved
        ? {
            selectedProvider: selection.provider ?? saved.selectedProvider,
            selectedModel: selection.model ?? saved.selectedModel,
            thinkingEffort: saved.thinkingEffort,
            lastActiveAt: saved.lastActiveAt,
          }
        : null,
    })
  }
  if (url.pathname === "/api/providers/accounts" && req.method === "GET") {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    await adoptDesktopOauthAccounts(db, user.id).catch(() => false)
    const providerParam = url.searchParams.get("provider")
    const provider = providerParam
      ? isOauthProviderId(providerParam)
        ? providerParam
        : null
      : undefined
    if (provider === null) return json({ error: "invalid provider" }, 400)
    const now = Date.now()
    const accounts = listVisibleProviderAccounts(db, user, {
      ...(provider ? { provider } : {}),
      now,
    })
    return json(
      {
        accounts,
        pendingSwitches: getPendingSwitchesForUser(
          user.id,
          user.role === "admin" && teamMode(db) === "team",
        ),
        thresholdPercent: LOW_REMAINING_THRESHOLD,
        refreshedAt: now,
      },
      200,
      { "cache-control": "no-store" },
    )
  }
  if (
    url.pathname === "/api/providers/accounts/refresh" &&
    req.method === "POST"
  ) {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    holdOpen?.()
    const body = await readJson(req)
    const provider =
      typeof body.provider === "string" && body.provider
        ? isOauthProviderId(body.provider)
          ? body.provider
          : null
        : undefined
    if (provider === null) return json({ error: "invalid provider" }, 400)
    const accountId =
      typeof body.accountId === "string" && body.accountId
        ? body.accountId
        : undefined
    if (accountId) {
      const target = db.getProviderOauthAccount(accountId)
      const allowedOwner =
        target &&
        ((target.scope === "personal" && target.userId === user.id) ||
          (target.scope === "team" &&
            user.role === "admin" &&
            teamMode(db) === "team"))
      if (!allowedOwner) return json({ error: "not found" }, 404)
    }
    await refreshAccountsQuota(
      db,
      {
        userId: user.id,
        includeTeam: user.role === "admin" && teamMode(db) === "team",
        ...(provider ? { provider } : {}),
        ...(accountId ? { accountId } : {}),
        force: true,
      },
      hub,
    )
    const now = Date.now()
    return json(
      {
        accounts: listVisibleProviderAccounts(db, user, {
          ...(provider ? { provider } : {}),
          now,
        }),
        pendingSwitches: getPendingSwitchesForUser(
          user.id,
          user.role === "admin" && teamMode(db) === "team",
        ),
        thresholdPercent: LOW_REMAINING_THRESHOLD,
        refreshedAt: now,
      },
      200,
      { "cache-control": "no-store" },
    )
  }
  if (
    url.pathname === "/api/providers/accounts/approval" &&
    req.method === "POST"
  ) {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    const body = await readJson(req)
    if (body.op === "release") {
      if (typeof body.token === "string" && body.token.trim()) {
        releaseAccountSwitchApproval(db, user.id, body.token.trim())
      }
      return json({ ok: true }, 200, { "cache-control": "no-store" })
    }
    const minted = mintAccountSwitchApproval(db, user.id, body)
    if (!minted) return json({ error: "forbidden" }, 403)
    return json(minted, 200, { "cache-control": "no-store" })
  }
  if (
    url.pathname === "/api/providers/accounts/login" &&
    req.method === "POST"
  ) {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    if (teamWriteLocked(db, user.role)) {
      return json(
        {
          error:
            "team_locked: providers are managed by the team admin in team mode",
        },
        403,
      )
    }
    const denied = () => json({ error: "login no longer available" }, 403)
    const hash = sha256(readCookie(req))
    const token = db.desktop(user.id)?.llmToken
    if (!token) return denied()
    const baseCurrent = providerLoginAccess(db, user.id, hash, token)
    if (req.signal.aborted || !baseCurrent()) return denied()
    const body = await readJson(req, AUTH_BODY_MAX)
    if (req.signal.aborted || !baseCurrent()) return denied()
    const provider = body.provider
    if (!isOauthProviderId(provider)) {
      return json({ error: "unsupported OAuth provider" }, 400)
    }
    const scope: OauthAccountScope =
      body.scope === "team" ? "team" : "personal"
    if (scope === "team") {
      if (user.role !== "admin") return json({ error: "admin only" }, 403)
      if (teamMode(db) !== "team")
        return json({ error: "team mode is not active" }, 409)
      if (provider !== "openai")
        return json({ error: "team scope supports OpenAI only" }, 400)
    }
    const current =
      scope === "team"
        ? () =>
            baseCurrent() &&
            db.userById(user.id)?.role === "admin" &&
            teamMode(db) === "team"
        : baseCurrent
    const active = () => !req.signal.aborted && current()
    if (!active()) return denied()
    const labelRaw =
      typeof body.label === "string" && body.label.trim() ? body.label : null
    const label = labelRaw ? sanitizeAccountLabel(labelRaw) : null
    if (labelRaw && !label) {
      return json({ error: "Label must be 1–64 valid characters." }, 400)
    }
    const methodRaw =
      typeof body.method === "string" ? body.method.trim() : ""
    if (
      body.method !== undefined &&
      body.method !== null &&
      (typeof body.method !== "string" ||
        methodRaw.length > 128 ||
        /[\x00-\x1f\x7f]/.test(methodRaw))
    ) {
      return json({ error: "invalid login method" }, 400)
    }
    const replaceAccountId =
      typeof body.replaceAccountId === "string" && body.replaceAccountId.trim()
        ? body.replaceAccountId.trim()
        : null
    if (replaceAccountId) {
      const ownerId = scope === "team" ? TEAM_OWNER_USER_ID : user.id
      const existing = db.getProviderOauthAccount(replaceAccountId)
      if (
        !existing ||
        existing.userId !== ownerId ||
        existing.scope !== scope ||
        existing.provider !== provider
      ) {
        return json({ error: "account not found" }, 404)
      }
    }
    if (logins.hasConflictingActiveLogin(user.id, provider, scope)) {
      return json(
        {
          error: "login_in_progress",
          message:
            "Another sign-in for this provider (or loopback port) is already active.",
        },
        409,
      )
    }
    const id = crypto.randomUUID()
    logins.reserve(id, user.id, provider, scope)
    const stagingHome = `/tmp/ob-oauth-login-${id}`
    try {
      await ensure(user, db)
      if (!active()) return denied()
      await prepareOauthStagingHome(user.id, provider, stagingHome)
      if (!active()) {
        void cleanupOauthStagingHome(user.id, stagingHome).catch(() => {})
        return denied()
      }
      logins.create(
        user.id,
        hash,
        current,
        provider,
        methodRaw ||
          (provider === "openai" ? "ChatGPT Pro/Plus (headless)" : undefined),
        {
          id,
          accountLogin: {
            scope,
            provider,
            stagingHome,
            label,
            replaceAccountId,
            activateOnSuccess:
              typeof body.activateOnSuccess === "boolean"
                ? body.activateOnSuccess
                : undefined,
            cleaned: false,
          },
        },
      )
      return json({ id })
    } catch (err) {
      void cleanupOauthStagingHome(user.id, stagingHome).catch(() => {})
      throw err
    } finally {
      logins.releaseReservation(id)
    }
  }
  const accountActionMatch =
    /^\/api\/providers\/accounts\/([^/]+)(?:\/(activate))?$/.exec(url.pathname)
  if (accountActionMatch) {
    const accountId = decodeURIComponent(accountActionMatch[1] ?? "")
    const action = accountActionMatch[2] ?? ""
    const isPatch = req.method === "PATCH" && !action
    const isDelete = req.method === "DELETE" && !action
    const isActivate = req.method === "POST" && action === "activate"
    if (!isPatch && !isDelete && !isActivate) {
      return json({ error: "method not allowed" }, 405)
    }
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    if (teamWriteLocked(db, user.role)) {
      return json(
        {
          error:
            "team_locked: providers are managed by the team admin in team mode",
        },
        403,
      )
    }

    const isPluginApproval =
      isActivate && req.headers.has("x-ob-account-switch-approval")
    let pluginApprovalValid = false
    if (isPluginApproval) {
      // Unconditionally consume the single-use token on every plugin-approved
      // activation attempt (even if force=true, missing, or team-scoped).
      const token = (
        req.headers.get("x-ob-account-switch-approval") ?? ""
      ).trim()
      pluginApprovalValid = consumeAccountSwitchApproval(
        db,
        user.id,
        token,
        accountId,
      )
    }

    if (isActivate) {
      holdOpen?.()
      const body = await readJson(req)
      if (isPluginApproval) {
        if (body.force === true) {
          return json(
            { error: "Plugin switches cannot force-interrupt active turns." },
            400,
          )
        }
        if (!pluginApprovalValid) {
          return json({ error: "stale_context" }, 409)
        }
      }
      const existing = db.getProviderOauthAccount(accountId)
      if (!existing) {
        return json(
          { error: isPluginApproval ? "stale_context" : "not found" },
          isPluginApproval ? 409 : 404,
        )
      }
      const scope = existing.scope as OauthAccountScope
      if (isPluginApproval && scope !== "personal") {
        return json({ error: "stale_context" }, 409)
      }
      if (scope === "team") {
        if (user.role !== "admin") return json({ error: "not found" }, 404)
        if (teamMode(db) !== "team")
          return json({ error: "team mode is not active" }, 409)
      } else if (existing.userId !== user.id) {
        return json(
          { error: isPluginApproval ? "stale_context" : "not found" },
          isPluginApproval ? 409 : 404,
        )
      }
      const res = await activateProviderAccount(
        db,
        {
          userId: user.id,
          scope,
          accountId,
          force: body.force === true && !isPluginApproval,
        },
        hub,
      )
      return json(res, 200, { "cache-control": "no-store" })
    }

    const existing = db.getProviderOauthAccount(accountId)
    if (!existing) return json({ error: "not found" }, 404)
    const scope = existing.scope as OauthAccountScope
    if (scope === "team") {
      // Uniform 404 for non-admins so team account UUIDs cannot be probed.
      if (user.role !== "admin") return json({ error: "not found" }, 404)
      if (teamMode(db) !== "team")
        return json({ error: "team mode is not active" }, 409)
    } else if (existing.userId !== user.id) {
      return json({ error: "not found" }, 404)
    }

    if (isPatch) {
      const body = await readJson(req)
      if (typeof body.label !== "string") {
        return json({ error: "Label must be a string." }, 400)
      }
      const updated = renameProviderAccount(
        db,
        {
          userId: user.id,
          scope,
          accountId,
          label: body.label,
        },
        hub,
      )
      return json({ account: updated }, 200, { "cache-control": "no-store" })
    }
    if (isDelete) {
      holdOpen?.()
      const res = await deleteProviderAccount(
        db,
        { userId: user.id, scope, accountId },
        hub,
      )
      return json(res, 200, { "cache-control": "no-store" })
    }
  }
  if (url.pathname === "/api/providers/login" && req.method === "POST") {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    if (teamWriteLocked(db, user.role)) {
      return json(
        {
          error:
            "team_locked: providers are managed by the team admin in team mode",
        },
        403,
      )
    }
    const denied = () => json({ error: "login no longer available" }, 403)
    const hash = sha256(readCookie(req))
    const token = db.desktop(user.id)?.llmToken
    if (!token) return denied()
    const current = providerLoginAccess(db, user.id, hash, token)
    const active = () => !req.signal.aborted && current()
    if (!active()) return denied()
    const body = await readJson(req, AUTH_BODY_MAX)
    if (!active()) return denied()
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      (body.provider != null &&
        (typeof body.provider !== "string" || body.provider.includes("\0"))) ||
      (body.method != null &&
        (typeof body.method !== "string" || body.method.includes("\0")))
    )
      return json({ error: "invalid login options" }, 400)
    const provider = body.provider || undefined
    const method = body.method || undefined
    if (provider?.startsWith(pluginPrefix))
      return json({ error: "plugin managed" }, 409)
    if (logins.hasConflictingActiveLogin(user.id, provider, "personal")) {
      return json(
        {
          error: "login_in_progress",
          message:
            "Another sign-in for this provider (or loopback port) is already active.",
        },
        409,
      )
    }
    const reservationId = crypto.randomUUID()
    logins.reserve(reservationId, user.id, provider, "personal")
    try {
      await ensure(user, db)
      if (!active()) return denied()
      // A disconnected provider is excluded by the daemon until re-enabled.
      if (provider && !isCliProviderId(provider)) {
        await enableOpencodeProvider(user.id, provider, active).catch(
          () => false,
        )
        if (!active()) return denied()
        if (provider === "openai" && teamMode(db) === "team") {
          await syncOpenAiBrokerConfig(user.id, false, active).catch(
            () => false,
          )
          if (!active()) return denied()
        }
      }
      const id = logins.create(user.id, hash, current, provider, method, {
        id: reservationId,
      })
      return json({ id })
    } finally {
      logins.releaseReservation(reservationId)
    }
  }
  if (
    /^\/api\/providers\/login\/[^/]+\/callback$/.test(url.pathname) &&
    req.method === "POST"
  ) {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    const id = decodeURIComponent(url.pathname.split("/")[4] ?? "")
    const hash = sha256(readCookie(req))
    const session = logins.find(id, user.id, hash)
    if (!session) return json({ error: "not found" }, 404)
    if (
      session.accountLogin?.scope === "team" &&
      (user.role !== "admin" || teamMode(db) !== "team")
    ) {
      return json({ error: "forbidden" }, 403)
    }
    if (!session.socket || session.finishing)
      return json({ error: "login is not active — start the login again" }, 409)
    const body = await readJson(req, AUTH_BODY_MAX)
    if (
      req.signal.aborted ||
      session.finishing ||
      logins.find(id, user.id, hash) !== session
    )
      return json({ error: "login is no longer active" }, 409)
    const parsed = parseLocalCallbackUrl(body?.url)
    if (!parsed.ok) return json({ error: parsed.error }, 400)
    const container = names(user.id).opencode
    const relay = await sh(
      [
        "docker",
        "exec",
        container,
        "curl",
        "-sS",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "--max-time",
        "10",
        parsed.url,
      ],
      undefined,
      15_000,
    )
    if (relay.code === 7)
      return json(
        {
          error:
            "no login server is waiting inside the desktop — restart the login",
        },
        409,
      )
    if (relay.code !== 0)
      return json(
        {
          error:
            relay.stderr.trim().slice(0, 200) ||
            "could not reach the login server inside the desktop",
        },
        502,
      )
    const status = Number(relay.stdout.trim()) || 0
    return json({ delivered: true, status })
  }
  if (url.pathname === "/api/providers/logout" && req.method === "POST") {
    if (user.disabled) return json({ error: "account disabled" }, 403)
    if (
      csrfErrorForCookieMutation(req, url, rpInfoFor(req, url, db).origin)
    ) {
      return json({ error: "csrf" }, 403)
    }
    if (teamWriteLocked(db, user.role)) {
      return json(
        {
          error:
            "team_locked: providers are managed by the team admin in team mode",
        },
        403,
      )
    }
    const body = await readJson(req)
    if (String(body.provider).startsWith(pluginPrefix))
      return json({ error: "plugin managed" }, 409)
    const desktop = await ensure(user, db)
    if (isCliProviderId(body.provider)) {
      // CLI subscription logout: the CLI drops its own credential, then
      // the auth sync revokes the dummy bridge key so the provider
      // leaves the model picker.
      const provider = cliProviderById(body.provider)
      if (!provider) return json({ error: "unknown provider" }, 400)
      const result = await opencodeExec(user.id, [
        provider.bin,
        ...provider.logoutArgs,
      ])
      if (result.code === 0) {
        if (isOauthProviderId(body.provider)) {
          await handleLegacyPersonalLogout(
            db,
            user.id,
            body.provider,
            hub,
          ).catch(() => {})
        }
        const synced = await syncCliAuth(
          user.id,
          basic(desktop.opencodePassword).authorization,
        ).catch(() => null)
        if (synced?.applied) {
          await restartOpencode(user.id, { db, desktop, hub })
        }
      }
      return json({
        ok: result.code === 0,
        output: result.stdout || result.stderr,
      })
    }
    const providerId = String(body.provider ?? "")
    const result = await opencodeExec(user.id, [
      "opencode",
      "auth",
      "logout",
      providerId,
    ])
    if (result.code !== 0) {
      // Providers connected through opencode.json config or an env var
      // have no auth.json entry: `opencode auth logout` exits 1 with
      // "Unknown configured provider" and the provider stays connected.
      // Disconnect it at the config level instead.
      const disconnected = await disconnectOpencodeProvider(
        user.id,
        providerId,
      ).catch(() => false)
      if (!disconnected) {
        return json({
          ok: false,
          output: result.stdout || result.stderr,
        })
      }
      if (isOauthProviderId(providerId)) {
        await handleLegacyPersonalLogout(db, user.id, providerId, hub).catch(
          () => {},
        )
      }
      let note: string | undefined
      try {
        await restartOpencode(user.id, { db, desktop, hub })
        if (pendingRestart(user.id)) {
          note =
            "provider disconnected — OpenCode restarts once running threads finish"
        }
      } catch {
        note = "provider disconnected, but OpenCode did not restart"
      }
      return json({ ok: true, output: result.stdout || result.stderr, note })
    }
    let note: string | undefined
    if (isOauthProviderId(providerId)) {
      await handleLegacyPersonalLogout(db, user.id, providerId, hub).catch(
        () => {},
      )
    }
    if (user.role === "admin" && teamMode(db) === "team") {
      await refreshTeamOpencodeAuth(db, user.id, hub).catch(
        (error: unknown) => {
          console.error(
            `team opencode auth refresh after logout failed: ${
              error instanceof Error ? error.message : error
            }`,
          )
        },
      )
    }
    // The daemon caches its provider list until it restarts, so without a
    // restart the removed provider keeps reporting connected (same reason
    // finishLogin restarts after a login).
    try {
      await restartOpencode(user.id, { db, desktop, hub })
      if (pendingRestart(user.id)) {
        note =
          "provider removed — OpenCode restarts once running threads finish"
      }
    } catch {
      note = "provider removed, but OpenCode did not restart"
    }
    return json({
      ok: true,
      output: result.stdout || result.stderr,
      note,
    })
  }
  if (url.pathname === "/api/web-search/settings") {
    holdOpen?.()
    return searchSettings(req, db, user.id, () => userFrom(req, db))
  }
  if (url.pathname === "/api/managed-ai") {
    const response = await managedSettings(req, db, user)
    if (response.ok && req.method === "PUT") {
      const targets = teamMode(db) === "team" ? db.listUsers().filter(u => !u.disabled) : [user]
      for (const target of targets) {
        if (db.desktop(target.id)) void syncInference(db, target.id, undefined, hub)
          .catch(() => console.warn("Managed catalog refresh deferred until desktop startup"))
      }
    }
    return response
  }
  if (url.pathname === "/api/agent-cap" && req.method === "GET") {
    const desktop = db.desktop(user.id)
    return json({
      stepCap: desktop?.agentStepCap ?? null,
      defaultStepCap: DEFAULT_AGENT_STEP_CAP,
      effectiveStepCap: desktop?.agentStepCap ?? DEFAULT_AGENT_STEP_CAP,
    })
  }
  if (url.pathname === "/api/agent-cap" && req.method === "PUT") {
    const body = await readJson(req)
    const raw = (body as { stepCap?: unknown }).stepCap
    if (raw !== null && !validAgentStepCap(raw)) {
      return json(
        { error: "stepCap must be an integer between 1 and 100000, or null" },
        400,
      )
    }
    db.updateDesktopAgentStepCap(user.id, raw)
    let applied = false
    let note: string | undefined
    try {
      applied = await syncAgentCap(user.id, raw, {
        db,
        desktop: db.desktop(user.id),
        hub,
      })
    } catch (error: unknown) {
      note = error instanceof Error ? error.message : "agent cap sync failed"
    }
    return json({
      ok: true,
      stepCap: raw,
      defaultStepCap: DEFAULT_AGENT_STEP_CAP,
      effectiveStepCap: raw ?? DEFAULT_AGENT_STEP_CAP,
      applied,
      ...(note ? { note } : {}),
      ...(!applied && !note
        ? {
            note: "saved — applies when the desktop next starts",
          }
        : {}),
    })
  }
  if (url.pathname === "/api/language" && req.method === "PUT") {
    const body = await readJson(req)
    if (!isValidLanguage(body.language)) {
      return json(
        { error: "unsupported language", supported: SUPPORTED_LANGUAGES },
        400,
      )
    }
    db.setSetting("language", body.language)
    for (const account of db.listUsers())
      if (!account.disabled) hub.emit(account.id, { type: "language.changed" })
    // Fan out: every enabled plugin's config file gains the new language.
    // Sync failures stay pending (the queue flushes at desktop-up) and are
    // reported instead of failing the save.
    const failed = await resyncPluginsForLanguage(db, user)
    for (const row of db.installedPlugins(user.id)) {
      if (
        !row.enabled ||
        failed.includes(row.pluginId) ||
        !(row.manifest as { dashboard?: { pages?: unknown } }).dashboard?.pages
      )
        continue
      // Deferred + coalesced like a settings save — restarting inline would
      // kill nothing today, but the save response must never wait on it.
      schedulePluginPageRestart(db, user.id, row, hub)
    }
    return json({
      ok: true,
      language: body.language,
      ...(failed.length
        ? {
            configSync: `pending — ${failed.join(", ")}; the config syncs when the desktop next comes up`,
          }
        : {}),
    })
  }
  if (url.pathname === "/api/thread-model" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId") ?? ""
    if (!sessionId) return json({ error: "sessionId required" }, 400)
    return json(threadModelPayload(db, user, sessionId))
  }
  if (url.pathname === "/api/model" && req.method === "PUT") {
    const body = await readJson(req)
    const providerID = String(body.providerID ?? "")
    const modelID = String(body.modelID ?? "")
    if (!providerID || !modelID)
      return json({ error: "provider and model required" }, 400)
    if (
      providerID.startsWith(pluginPrefix) &&
      !Object.hasOwn(
        inferenceConfig(db, user)[providerID]?.models ?? {},
        modelID,
      )
    )
      return json({ error: "Plugin provider unavailable" }, 403)
    const team = getTeamConfig(db)
    if (team.mode === "team" && team.lockModelPicker && user.role !== "admin") {
      return json({ error: "team_locked" }, 403)
    }
    if (retiredChatModel(providerID, modelID))
      return json({ code: "model_retired", error: "This chat model has retired. Choose another model." }, 409)
    const rawEffort = body.thinkingEffort
    if (
      rawEffort !== undefined &&
      rawEffort !== null &&
      typeof rawEffort !== "string"
    )
      return json({ error: "invalid thinking effort" }, 400)
    const explicitEffort =
      typeof rawEffort === "string" && rawEffort.trim() !== ""
        ? rawEffort.trim()
        : null
    if (explicitEffort && explicitEffort.length > 32)
      return json({ error: "invalid thinking effort" }, 400)
    const sessionId = bodySessionId(body)
    if (sessionId === null)
      return json({ error: "sessionId must be a string" }, 400)
    // An account preference survives desktop sleep. Only a thread change or
    // an explicit effort needs a live desktop before we can save it.
    const desktop = sessionId || explicitEffort
      ? await ensure(user, db)
      : requireDesktop(user, db)
    if (sessionId) {
      // Per-thread pick (composer on an open thread): only this thread's
      // row changes — no desktop default write, no opencode.json rewrite,
      // no restart. The thread's own effort carries over while the new
      // model supports it; no effort pick stays "desktop default".
      const current = resolveThreadModel(db.threadModel(user.id, sessionId), {
        providerID: desktop.selectedProvider,
        modelID: desktop.selectedModel,
        thinkingEffort: desktop.thinkingEffort,
      })
      let effort: string | null =
        explicitEffort ?? current.thread?.effort ?? null
      if (effort) {
        clearModelVariants(user.id)
        try {
          const variants = await fetchModelVariants(user.id, desktop)
          if (!supportsEffort(variants, providerID, modelID, effort))
            effort = null
        } catch {
          if (explicitEffort)
            return json({ error: "could not verify thinking effort" }, 502)
        }
      }
      db.setThreadModel({
        userId: user.id,
        sessionId,
        providerId: providerID,
        modelId: modelID,
        effort,
      })
      return json({ ok: true, ...threadModelPayload(db, user, sessionId) })
    }
    // An explicit effort is validated against the new model; a saved one is
    // carried over only while the new model still supports it.
    let effort: string | null = explicitEffort
    const carried = effort ?? desktop.thinkingEffort
    if (carried) {
      clearModelVariants(user.id)
      try {
        const variants = await fetchModelVariants(user.id, desktop)
        if (!supportsEffort(variants, providerID, modelID, carried))
          effort = null
      } catch {
        if (explicitEffort)
          return json({ error: "could not verify thinking effort" }, 502)
        effort = desktop.thinkingEffort
      }
    }
    db.setModel(user.id, providerID, modelID)
    db.setThinkingEffort(user.id, effort)
    // The preference is committed. Report a failed live update separately,
    // just as we do for an approved default change through ob-config.
    const synced = await syncDefaultChatModel(
      db, hub, user.id, providerID, modelID,
    ).catch(() => false)
    if (synced) return json({ ok: true })
    const saved = db.desktop(user.id)
    if (saved?.selectedProvider !== providerID || saved.selectedModel !== modelID)
      return json({ error: "Default model changed", code: "model_changed" }, 409)
    return json({ ok: true, desktopSyncPending: true })
  }
  if (url.pathname === "/api/thinking" && req.method === "PUT") {
    const body = await readJson(req)
    const rawEffort = body.effort
    if (rawEffort !== undefined && typeof rawEffort !== "string")
      return json({ error: "effort must be a string" }, 400)
    const effort =
      rawEffort && rawEffort.trim() !== "" ? rawEffort.trim() : null
    if (effort && effort.length > 32)
      return json({ error: "invalid thinking effort" }, 400)
    const sessionId = bodySessionId(body)
    if (sessionId === null)
      return json({ error: "sessionId must be a string" }, 400)
    const desktop = await ensure(user, db)
    if (sessionId) {
      // Per-thread effort: validated against the thread's effective model
      // (its own pick, else the desktop default) and stored on its row
      // only — the desktop-wide effort is untouched.
      const current = resolveThreadModel(db.threadModel(user.id, sessionId), {
        providerID: desktop.selectedProvider,
        modelID: desktop.selectedModel,
        thinkingEffort: desktop.thinkingEffort,
      })
      if (!current.providerID || !current.modelID)
        return json({ error: "pick a default model first" }, 400)
      if (effort) {
        clearModelVariants(user.id)
        try {
          const variants = await fetchModelVariants(user.id, desktop)
          if (
            !supportsEffort(
              variants,
              current.providerID,
              current.modelID,
              effort,
            )
          )
            return json(
              { error: "model does not support this thinking effort" },
              400,
            )
        } catch {
          return json({ error: "could not verify thinking effort" }, 502)
        }
      }
      const providerId = current.thread?.providerID ?? null
      const modelId = current.thread?.modelID ?? null
      // A step-cap binding outlives the model halves: clearing an effort
      // must not drop it (#168). setThreadModel keeps an omitted agent.
      const bound = storedThreadAgent(db.threadModel(user.id, sessionId))
      if (!providerId && !effort && !bound)
        db.clearThreadModel(user.id, sessionId)
      else
        db.setThreadModel({
          userId: user.id,
          sessionId,
          providerId,
          modelId,
          effort,
        })
      return json({ ok: true, ...threadModelPayload(db, user, sessionId) })
    }
    const selection = effectiveSelection(db, user)
    const provider = selection.provider ?? desktop.selectedProvider
    const model = selection.model ?? desktop.selectedModel
    if (!provider || !model)
      return json({ error: "pick a default model first" }, 400)
    if (effort) {
      clearModelVariants(user.id)
      try {
        const variants = await fetchModelVariants(user.id, desktop)
        if (!supportsEffort(variants, provider, model, effort))
          return json(
            { error: "model does not support this thinking effort" },
            400,
          )
      } catch {
        return json({ error: "could not verify thinking effort" }, 502)
      }
    }
    db.setThinkingEffort(user.id, effort)
    return json({ ok: true })
  }
  if (url.pathname === "/api/models" && req.method === "GET") {
    const passive = url.searchParams.get("passive") === "1"
    if (passive) {
      const phase = await desktopPhase(user.id)
      if (phase !== "running")
        return json({ error: "desktop_asleep", phase }, 503)
    }
    return json(await connectedModels(user, db, passive, { context: true }))
  }
  if (workspaceKind) {
    const checkWindow = desktopRequestCheck(
      req, user.id, desktopSessionHash(req), req.headers.get("x-open-bot-plugin-id"),
    )
    const raw = url.searchParams.get("path") ?? ""
    const path = {
      image: workspaceImagePath,
      video: workspaceVideoPath,
      model3d: workspaceModel3dPath,
      file: agentFilePath,
    }[workspaceKind](raw)
    if (!path) return missingWorkspaceFile()
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    // The cookie or the desktop credentials may have been revoked during
    // startup or a slow file transfer. A window lease is an additional check.
    const current = () => {
      checkWindow?.()
      const actor = userFrom(req, db)
      if (req.signal.aborted || actor?.id !== user.id || actor.disabled || actor.mustChangePassword)
        return false
      const live = db.desktop(user.id)
      return live?.opencodePassword === desktop.opencodePassword &&
        live.llmToken === desktop.llmToken
    }
    if (!current()) return missingWorkspaceFile()
    // Only generic files can be outside ~/workspace. OpenCode needs the
    // containing directory to resolve those files.
    const source = workspaceKind === "file"
      ? opencodeFileUrl(base, "content", path.slice(0, path.lastIndexOf("/")) || "/", path)
      : `${base}/file/content?path=${encodeURIComponent(path)}`
    const upstream = await fetchWorkspaceContent(
      source,
      basic(desktop.opencodePassword),
      workspaceKind,
      req.signal,
    )
    if (!upstream || !current()) return missingWorkspaceFile()
    const result = workspaceKind === "file"
      ? workspaceFileResponse(raw, upstream.payload)
      : {
          image: workspaceImageResponse,
          video: workspaceVideoResponse,
          model3d: workspaceModel3dResponse,
        }[workspaceKind](upstream.payload)
    return result ?? missingWorkspaceFile()
  }
  if (url.pathname === "/api/workspace/files/exists" && req.method === "POST") {
    const check = desktopRequestCheck(
      req, user.id, desktopSessionHash(req), req.headers.get("x-open-bot-plugin-id"),
    )
    const body = (await readJson(req)) as { paths?: unknown }
    if (!Array.isArray(body.paths) || body.paths.length === 0) {
      return json({ error: "paths required", code: "invalid_request" }, 400)
    }
    // Reject invalid/unsafe paths before waking or touching the desktop.
    if (
      body.paths.length > 16 ||
      body.paths.some(
        (item) => typeof item !== "string" || !safeDesktopFilePath(item),
      )
    ) {
      return json(
        {
          ok: false,
          exists: false,
          error: "the file does not exists",
          code: "file_not_found",
        },
        404,
      )
    }
    check?.()
    await ensure(user, db)
    check?.()
    const files = await verifyDesktopFilesExist(body.paths, (args) =>
      opencodeExec(user.id, args, 10_000),
    )
    check?.()
    if (!files.ok) {
      return json(
        { ok: false, exists: false, error: files.error, code: files.code },
        files.code === "file_not_found" ? 404 : 503,
      )
    }
    return json({ ok: true, exists: true })
  }
  if (url.pathname === "/api/workspace/snapshots" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId") ?? ""
    if (!sessionId) return json({ error: "sessionId required" }, 400)
    return json({ media: mediaManifest(db, user.id, sessionId) }, 200, {
      "cache-control": "private, no-store",
    })
  }
  if (url.pathname === "/api/workspace/snapshots" && req.method === "POST") {
    // The dashboard lists the media its loaded window shows; the ones
    // without a snapshot are adopted in the background and answer from the
    // store on the next load. The current manifest comes back at once.
    let body: unknown = {}
    try {
      body = await readJson(req)
    } catch (error) {
      // Too large stays the server's own answer; unreadable JSON is a
      // request that named nothing.
      if (error instanceof HttpError) throw error
    }
    const sessionId = (body as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== "string" || !sessionId)
      return json({ error: "sessionId required" }, 400)
    const listed = (body as { media?: unknown }).media
    const targets = (Array.isArray(listed) ? listed : [])
      .slice(0, ADOPT_MAX)
      .map((row) =>
        adoptTarget(
          (row as { messageId?: unknown } | null)?.messageId,
          (row as { path?: unknown } | null)?.path,
        ),
      )
      .filter((row) => row !== null)
    const queued = adoptSessionMedia(db, user.id, sessionId, targets)
    return json({ media: mediaManifest(db, user.id, sessionId), queued })
  }
  const snapshotRef = url.pathname.match(
    /^\/api\/workspace\/snapshot\/([^/]+)(?:\/.*)?$/,
  )
  if (snapshotRef && req.method === "GET") {
    const id = decodeURIComponent(snapshotRef[1] ?? "")
    const row = id ? db.workspaceMedia(id, user.id) : null
    if (!row) return missingWorkspaceFile()
    const thumbnail = url.pathname.endsWith(`/snapshot/${id}/${THUMB_NAME}`)
    const file = Bun.file(
      thumbnail ? `${join(MEDIA_DIR, row.id)}.thumb` : join(MEDIA_DIR, row.id),
    )
    if (!file.size || (!thumbnail && file.size !== row.bytes))
      return missingWorkspaceFile()
    return new Response(file, {
      headers: {
        "content-type": thumbnail ? "image/webp" : row.mime,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      },
    })
  }
  if (url.pathname.startsWith("/api/opencode/")) {
    // Desktop picker requests are bound to one window. Only forward the
    // directory query and daemon credentials, never the handle or cookie.
    if (url.pathname === "/api/opencode/file" && req.method === "GET" &&
        req.headers.has("x-open-bot-desktop-handle")) {
      const check = desktopRequestCheck(
        req, user.id, desktopSessionHash(req), req.headers.get("x-open-bot-plugin-id"),
      )
      const desktop = await ensure(user, db)
      const base = await opencodeBase(user.id)
      check?.()
      const listing = await proxy(
        new Request(req.url, { signal: req.signal }), base, "/api/opencode",
        basic(desktop.opencodePassword),
      )
      check?.()
      return listing
    }
    // Guaranteed-passive read (?passive=1): refuses to start or wake
    // anything, server-side — there is no probe/list race where the phase
    // changes between a client probe and the real call. The header search
    // (and any other passive reader) uses this route.
    if (url.searchParams.get("passive") === "1" && req.method === "GET") {
      // Exports must go through session routing and the export projection.
      if (/^\/api\/opencode\/session\/[^/]+\/export$/.test(url.pathname))
        return json({ error: "passive export unavailable" }, 400)
      const phase = await desktopPhase(user.id)
      if (phase !== "running") return json({ error: "desktop_asleep" }, 503)
      const row = db.desktop(user.id)
      if (!row) throw new Error("desktop record missing")
      const base = await opencodeBase(user.id)
      const auth = basic(row.opencodePassword)
      if (url.pathname === "/api/opencode/session/status")
        return serveSessionStatus(req, base, auth, user.id)
      return proxy(req, base, "/api/opencode", auth)
    }
    // Sandbox sessions route to their own container daemon, with no
    // desktop wake and none of the desktop prompt preparation (spec §7).
    const sbxRef = url.pathname.match(
      /^\/api\/opencode\/session\/([^/]+)(\/.*)?$/,
    )
    if (sbxRef) {
      const sbxId = decodeURIComponent(sbxRef[1] ?? "")
      if ((sbxRef[2]==="/abort" && req.method==="POST") || (!sbxRef[2] && req.method==="DELETE"))
        pauseDeliveryForMessage(db,user.id,sbxId,Date.now())
      const sbxRow = db.sandboxBySession(sbxId)
      if (sbxRow) {
        if (sbxRow.userId !== user.id) return json({ error: "not found" }, 404)
        const suffix = sbxRef[2] ?? ""
        if (suffix === "/split")
          return json({ error: "sandbox threads cannot be split" }, 400)
        if (suffix === "" && req.method === "DELETE") {
          await cleanupDeletedThread(db, user.id, sbxId)
          hub.emit(user.id, { type: "threads.changed" })
          return json({ deleted: true })
        }
        const daemon = await sandboxDaemon(db, user.id, sbxId)
        if (!daemon)
          return json(
            { error: "sandbox is not running", code: "sandbox_gone" },
            410,
          )
        const sbxAuth = basic(daemon.password)
        if (req.method === "GET" && suffix === "/export")
          return serveConversationExport(req, daemon.base, sbxAuth, sbxId)
        if (req.method === "POST" && suffix === "/message/sync") {
          const saved = db.threadScreenOutcome(user.id, sbxId)
          return serveMessageSync(
            req,
            daemon.base,
            sbxAuth,
            sbxId,
            saved ? { stamp: saved.stamp, kind: saved.kind } : null,
            undefined,
            { userId: user.id, kind: "sandbox" },
          )
        }
        if (
          req.method === "POST" &&
          (suffix === "/prompt_async" || suffix === "/message")
        ) {
          const parsed = await readJson(req, 32 * 1024 * 1024).catch((err) => {
            if (err instanceof HttpError) throw err
            return {} as Record<string, unknown>
          })
          const outbound: Record<string, unknown> = {
            ...(parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? parsed
              : {}),
          }
          const wantedModel = (
            outbound.model as { modelID?: unknown } | undefined
          )?.modelID
          outbound.agent = "sandbox"
          outbound.model = {
            providerID: SANDBOX_BROKER_PROVIDER,
            modelID: wantedModel === "small" ? "small" : "chat",
          }
          delete outbound.system
          return withSessionSendLock(user.id, sbxId, async () => {
            if ((await sessionBusy({ base: daemon.base, headers: sbxAuth }, sbxId)) !== false)
              return json({ code: "sandbox_busy", error: "Sandbox is busy or unavailable. Try again when idle." }, 409)
            touchSandbox(db, sbxRow.id)
            return proxy(req, daemon.base, "/api/opencode", sbxAuth, JSON.stringify(outbound))
          })
        }
        if (req.method === "GET" && suffix === "/message") {
          const pageQuery = parseMessagePageQuery(url.searchParams)
          const upstream = await fetch(
            new URL(
              `${url.pathname.replace("/api/opencode", "")}${pageQuery ? "" : url.search}`,
              daemon.base,
            ),
            { headers: sbxAuth, signal: AbortSignal.timeout(30_000) },
          ).catch(() => null)
          if (upstream?.ok) {
            const parsedMsg: unknown = await upstream.json().catch(() => null)
            if (Array.isArray(parsedMsg)) {
              if (!pageQuery) return json(trimDashboardMessages(parsedMsg))
              const page = pageMessages(parsedMsg, pageQuery)
              if (!page)
                return json(
                  {
                    error: "unknown before cursor",
                    code: "message_cursor_unknown",
                  },
                  400,
                )
              return json({
                ...page,
                messages: trimDashboardMessages(page.messages),
              })
            }
          }
          if (pageQuery) return json({ error: "message list failed" }, 502)
        }
        return proxy(req, daemon.base, "/api/opencode", sbxAuth)
      }
    }
    const desktop = await ensure(user, db)
    const base = await opencodeBase(user.id)
    const auth = basic(desktop.opencodePassword)
    if (req.method === "GET" && sbxRef?.[2] === "/export")
      return serveConversationExport(
        req, base, auth, decodeURIComponent(sbxRef[1]), hub.harnessSteps(user.id),
      )
    if (url.pathname === "/api/opencode/session/status" && req.method === "GET")
      return serveSessionStatus(req, base, auth, user.id)
    const messageSync = url.pathname.match(
      /^\/api\/opencode\/session\/([^/]+)\/message\/sync$/,
    )
    if (messageSync && req.method === "POST") {
      const syncId = decodeURIComponent(messageSync[1] ?? "")
      const saved = db.threadScreenOutcome(user.id, syncId)
      return serveMessageSync(
        req,
        base,
        auth,
        syncId,
        saved ? { stamp: saved.stamp, kind: saved.kind } : null,
        hub.harnessSteps(user.id),
        { userId: user.id, kind: "desktop" },
      )
    }
    if (url.pathname === "/api/opencode/session" && req.method === "POST")
      return createOpencodeSession(req, base, auth, db, user, hub)
    // Split: a new thread ending at the selected message (inclusive),
    // source untouched. Resolved onto opencode's fork in thread-split.ts;
    // intercepted here because the generic proxy has no /split upstream.
    const splitRef = url.pathname.match(
      /^\/api\/opencode\/session\/([^/]+)\/split$/,
    )
    if (splitRef && req.method === "POST") {
      const id = decodeURIComponent(splitRef[1] ?? "")
      const parsed = await readJson(req).catch((err) => {
        if (err instanceof HttpError) throw err
        return {} as Record<string, unknown>
      })
      const body =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : {}
      const res = await splitThread({
        db,
        userId: user.id,
        base,
        headers: auth,
        sessionId: id,
        body,
      })
      if (res.ok) hub.emit(user.id, { type: "threads.changed" })
      return res
    }
    const sessionRef = url.pathname.match(/^\/api\/opencode\/session\/([^/]+)$/)
    if (sessionRef && req.method === "DELETE") {
      const id = decodeURIComponent(sessionRef[1] ?? "")
      const res = await proxy(req, base, "/api/opencode", auth)
      if (res.ok) await cleanupDeletedThread(db, user.id, id)
      return res
    }
    if (sessionRef && req.method === "PATCH") {
      const id = decodeURIComponent(sessionRef[1] ?? "")
      const raw = await req.text()
      let parsed: { title?: unknown } | null = null
      try {
        parsed = JSON.parse(raw) as { title?: unknown }
      } catch {
        parsed = null
      }
      const title =
        parsed && typeof parsed.title === "string" ? parsed.title.trim() : ""
      if (title) {
        const root = await resolveRootSession(base, auth, id).catch(() => id)
        db.setThreadTitle({
          userId: user.id,
          sessionId: root,
          title,
          author: "user",
          createdAt: Date.now(),
        })
      }
      return proxy(req, base, "/api/opencode", auth, raw)
    }
    const prompted = url.pathname.match(
      /^\/api\/opencode\/session\/([^/]+)\/(?:prompt_async|message)$/,
    )
    if (prompted && req.method === "POST") {
      const promptedId = decodeURIComponent(prompted[1] ?? "")
      const isPromptAsync = url.pathname.endsWith("/prompt_async")
      const queueIfBusy =
        isPromptAsync && req.headers.get("x-open-bot-queue-if-busy") === "1"
      const questionPending = () => pendingQuestionResponse(db, user.id, promptedId)
      const threadBusy = async () => {
        if (!queueIfBusy) return null
        if (
          db.threadQueueHeadId(user.id, promptedId) !== null ||
          (await sessionBusy({ base, headers: auth }, promptedId)) === true
        ) {
          return json(
            {
              error: "La conversation est occupée ou a des messages en attente.",
              code: "thread_busy",
            },
            409,
          )
        }
        return null
      }
      // A conversation waiting on its user's answer takes no other prompt:
      // the answer is its next turn (thread-questions.ts).
      const pendingBefore = questionPending()
      if (pendingBefore) return pendingBefore
      const busyBefore = await threadBusy()
      if (busyBefore) return busyBefore
      const parsed = await readJson(req, 32 * 1024 * 1024).catch((err) => {
        if (err instanceof HttpError) throw err
        return {} as Record<string, unknown>
      })
      const body =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : {}
      const parts = Array.isArray(body.parts) ? body.parts : []
      const authored = parts.filter(
        (part) =>
          part?.type === "text" &&
          typeof part.text === "string" &&
          !part.synthetic &&
          !part.ignored,
      )
      const text = authored.map((part) => part.text).join("\n")
      let deliveredText: string | undefined
      const approval = req.headers.get("x-open-bot-message-approval")
      if (
        text.trim() &&
        (approval || middlewareEnabled(db, user.id)) &&
        (await ordinaryMessageThread(db, user.id, promptedId, {
          base,
          headers: auth,
        }))
      ) {
        const result = await interceptMessage(
          db,
          user.id,
          promptedId,
          text,
          ["message.beforeSend", "message.beforeDispatch"],
          req.headers.get("x-open-bot-message-approval") ?? undefined,
          { trustedInternal: false },
        )
        if (result.response) return result.response
        deliveredText = result.text
        if (result.text !== text) {
          const [first, ...rest] = authored
          first.text = result.text
          const replaced = new Set(rest)
          body.parts = parts.filter((part) => !replaced.has(part))
        }
      }
      if (approval && deliveredText === undefined)
        return json({ error: "Review expired. Submit again." }, 409)
      const dispatch = async () => {
        const pendingNow = questionPending()
        if (pendingNow) return pendingNow
        const busyNow = await threadBusy()
        if (busyNow) return busyNow
        const outbound = await prepareDashboardPrompt(
          db,
          user,
          desktop.opencodePassword,
          base,
          auth,
          promptedId,
          body,
        )
        const pendingAfterPreparation = questionPending()
        if (pendingAfterPreparation) return pendingAfterPreparation
        let response: Response | undefined
        try {
          const sentAt = Date.now()
          response = await proxy(
            req,
            base,
            "/api/opencode",
            auth,
            JSON.stringify(outbound),
          )
          if (response.ok && text.trim())
            recordReviewRequest(db, user.id, promptedId, sentAt)
          return response
        } finally {
          if (deliveredText !== undefined)
            void observeMessage(
              db,
              user.id,
              promptedId,
              response?.ok ? "message.afterSend" : "message.error",
              deliveredText,
            )
        }
      }
      return isPromptAsync
        ? withSessionSendLock(user.id, promptedId, dispatch)
        : dispatch()
    }
    const messageList = url.pathname.match(
      /^\/api\/opencode\/session\/([^/]+)\/message$/,
    )
    if (messageList && req.method === "GET") {
      // The dashboard polls this on every stream tick; tool parts can carry
      // megabytes of read output and base64 attachments the chat never
      // renders, so slim them before the payload crosses to the browser.
      // Paged asks (?limit/&before, see messages-page.ts) additionally
      // ship only the requested window of a long thread; the paging
      // params are ours, never forwarded to opencode.
      const pageQuery = parseMessagePageQuery(url.searchParams)
      const upstream = await fetch(
        new URL(
          `${url.pathname.replace("/api/opencode", "")}${pageQuery ? "" : url.search}`,
          base,
        ),
        {
          headers: auth,
          signal: req.signal
            ? AbortSignal.any([req.signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        },
      ).catch(() => null)
      if (upstream?.ok) {
        const parsed: unknown = await upstream.json().catch(() => null)
        if (Array.isArray(parsed)) {
          const live = hub.harnessSteps(user.id)
          if (!pageQuery) return json(trimDashboardMessages(parsed, undefined, live))
          const page = pageMessages(parsed, pageQuery)
          if (!page)
            return json(
              {
                error: "unknown before cursor",
                code: "message_cursor_unknown",
              },
              400,
            )
          // Trim only the slice that crosses to the browser.
          return json({
            ...page,
            messages: trimDashboardMessages(page.messages, undefined, live),
          })
        }
      }
      // A paged ask must not fall through to the generic proxy: it would
      // forward our params upstream and return a shape the caller did
      // not ask for. The legacy full-list path keeps its proxy fallback.
      if (pageQuery) return json({ error: "message list failed" }, 502)
    }
    return proxy(req, base, "/api/opencode", auth)
  }
  return json({ error: "not found" }, 404)
}

export async function serveSessionStatus(
  req: Request,
  base: string,
  auth: Record<string, string>,
  userId: string,
  tracker = sessionBusyTracker,
): Promise<Response> {
  const snapshotSeq = tracker.snapshotToken()
  const upstream = await proxy(req, base, "/api/opencode", auth)
  if (!upstream.ok) return upstream
  const text = await upstream.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return new Response(text, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    })
  }
  const map = parseSessionStatusMap(parsed)
  if (!map) {
    return new Response(text, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    })
  }
  const enriched = await tracker.reconcileStatusMap(userId, map, {
    snapshotSeq,
    fetchMessages: async (sessionId) => {
      const res = await fetch(
        `${base}/session/${encodeURIComponent(sessionId)}/message?limit=${TAIL_MESSAGES}`,
        {
          headers: auth,
          signal: AbortSignal.timeout(2_500),
        },
      ).catch(() => null)
      if (!res?.ok) return null
      return res.json().catch(() => null)
    },
  })
  return json(enriched)
}

const CRON_LOOKAHEAD_MS = 4 * 366 * 24 * 60 * 60 * 1000

async function syncDefaultChatModel(
  db: Db,
  hub: EventHub,
  userId: string,
  providerID: string,
  modelID: string,
) {
  // Subscription login relaunches OpenCode just before the picker opens.
  // Retry only the config update, never the login, DB save or restart.
  const desktop = db.desktop(userId)
  if (!desktop) return false
  const current = () => {
    const saved = db.desktop(userId)
    return saved?.llmToken === desktop.llmToken &&
      saved.selectedProvider === providerID && saved.selectedModel === modelID
  }
  for (const delay of [0, 500]) {
    if (delay) await Bun.sleep(delay)
    if (!(await isRunning(names(userId).opencode)) || !current()) return false
    const result = await opencodeExec(userId, [
      "sh",
      "-c",
      `set -eu
dir="$HOME/.config/opencode"
tmp=$(mktemp "$dir/.model.XXXXXX")
trap 'rm -f "$tmp"' EXIT
jq -e --arg model "$1" '.model = $model | .small_model = $model' "$dir/opencode.json" > "$tmp"
mv "$tmp" "$dir/opencode.json"`,
      "set-model",
      `${providerID}/${modelID}`,
    ], 15_000).catch(() => null)
    if (result?.code !== 0) continue
    if (!current()) return false
    await restartOpencode(userId, { db, hub })
    return current()
  }
  return false
}

async function connectedModels(
  user: User,
  db: Db,
  passive = false,
  options?: { context: boolean },
) {
  // A desktop can stop after the phase check. Never start it on a passive read.
  const desktop = passive ? db.desktop(user.id) : await ensure(user, db)
  if (!desktop) throw new Error("desktop record missing")
  const base = await opencodeBase(user.id)
  // /provider probes every configured provider's auth; while the daemon is
  // restarting (an in-place relaunch) it can hang past any client deadline
  // and surface as a transport error (#279). Bound it and answer a
  // retryable 504 the CLIs re-request instead of a dropped socket.
  const settings = options?.context
    ? compactionSettings(base, basic(desktop.opencodePassword))
    : undefined
  let response: Response
  try {
    response = await fetch(`${base}/provider`, {
      headers: basic(desktop.opencodePassword),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new HttpError(
      504,
      "provider list timed out — the desktop's OpenCode may be restarting; retry shortly",
      "provider_list_timeout",
    )
  }
  if (!response.ok) {
    throw new HttpError(
      502,
      `provider list failed (${response.status})`,
      "provider_list_failed",
    )
  }
  const body = (await response.json()) as {
    all?: {
      id?: string
      models?: Record<string, ProviderModel & { status?: string; limit?: unknown }>
    }[]
    connected?: unknown
  }
  const plugins = inferenceConfig(db, user)
  const connected = Array.isArray(body.connected)
    ? body.connected.filter(
        (id): id is string =>
          typeof id === "string" &&
          (!id.startsWith(pluginPrefix) || !!plugins[id]),
      )
    : []
  const connectedSet = new Set(connected)
  const catalog =
    connectedSet.has("openai") && openaiOauthBrokerActive(db)
      ? await codexCatalog(db)
      : undefined
  const compaction = await settings
  const models: {
    budget?: ReturnType<typeof contextBudget>
    providerID: string
    modelID: string
    name?: string
    variants: string[]
    deprecated?: boolean
  }[] = []
  for (const provider of body.all ?? []) {
    if (!provider.id || !connectedSet.has(provider.id)) continue
    for (const [modelID, info] of Object.entries(provider.models ?? {})) {
      if (
        provider.id.startsWith(pluginPrefix) &&
        !Object.hasOwn(plugins[provider.id].models, modelID)
      )
        continue
      if (retiredChatModel(provider.id, modelID) || retiredChatModel(provider.id, info?.api?.id))
        continue
      const variants = modelEfforts(
        modelID,
        info,
        provider.id === "openai" ? catalog : undefined,
      )
      if (!variants) continue
      models.push({
        providerID: provider.id,
        modelID,
        name: info?.name,
        ...(compaction && {
          budget: contextBudget(info?.limit, compaction, isCliProviderId(provider.id)),
        }),
        ...(chatModelDeprecated(user.id, provider.id, modelID, info?.status) && { deprecated: true }),
        variants,
      })
    }
  }
  models.sort((a, b) =>
    `${a.providerID}/${a.modelID}`.localeCompare(
      `${b.providerID}/${b.modelID}`,
    ),
  )
  // CLI subscription providers read "connected" in opencode even while
  // logged out (keyless custom providers); gate them on the real CLI
  // login state so the picker never offers a dead subscription model.
  const gated = models.some((model) => isCliProviderId(model.providerID))
    ? filterCliModels(
        models,
        await probeCliProvidersCached(user.id).catch(() => null),
      )
    : models
  if (!connectedSet.has("open-bot-ai")) return { models: gated, connected }
  const managed = await managedModels(db, user.id).catch((): string[] => [])
  return {
    models: gated.filter(
      (m) => m.providerID !== "open-bot-ai" || managed.includes(m.modelID),
    ),
    connected: connected.filter(
      (id) => id !== "open-bot-ai" || managed.length > 0,
    ),
  }
}

async function handleCron(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
  holdOpen?: () => void,
) {
  const idMatch = url.pathname.match(/^\/api\/cron\/([^/]+)(\/run)?$/)

  if (url.pathname === "/api/cron/notices" && req.method === "GET")
    return json(db.recentCronNotices(user.id, 20))

  if (url.pathname === "/api/cron/notices/view" && req.method === "POST") {
    const body = await readJson(req)
    const id = String(body.id ?? "").trim()
    if (!id) return json({ error: "id is required" }, 400)
    db.viewCronNotice(id, user.id)
    hub.emit(user.id, { type: "cron.notices", properties: { viewed: true } })
    return json({ ok: true })
  }

  if (url.pathname === "/api/cron/models" && req.method === "GET") {
    holdOpen?.()
    return json(await connectedModels(user, db))
  }

  if (url.pathname === "/api/cron" && req.method === "GET") {
    const ownership = pluginOwnership(db, user.id)
    const packCron = activePackCronMap(db, user.id)
    return json(
      db.cronJobs(user.id).map((job) => {
        const plugin = pluginOriginForCronJob(ownership, job.name)
        const packMeta = packCron.get(job.id)
        return {
          ...job,
          ...(plugin ? { plugin } : {}),
          ...(packMeta
            ? {
                teamPack: packMeta.packName,
                ...(packMeta.rawName.toLowerCase() !== job.name.toLowerCase()
                  ? { aliases: [packMeta.rawName] }
                  : {}),
              }
            : {}),
        }
      }),
    )
  }

  if (url.pathname === "/api/cron" && req.method === "POST") {
    const body = await readJson(req)
    const name = String(body.name ?? "").trim()
    if (!name) return json({ error: "name is required" }, 400)
    const kind = body.kind as CronScheduleKind | undefined
    let cronExpr: string | null = null
    let everySeconds: number | null = null
    let atMs: number | null = null
    let deleteAfterRun = false
    if (kind === "cron") {
      cronExpr = String(body.cronExpr ?? "").trim()
      try {
        parseCron(cronExpr)
      } catch (error) {
        return json(
          {
            error:
              error instanceof Error
                ? `invalid cron expression: ${error.message}`
                : "invalid cron expression",
          },
          400,
        )
      }
    } else if (kind === "every") {
      everySeconds = Number(body.everySeconds)
      if (
        !Number.isInteger(everySeconds) ||
        everySeconds < 60 ||
        everySeconds > 31_536_000
      )
        return json(
          { error: "everySeconds must be an integer between 60 and 31536000" },
          400,
        )
    } else if (kind === "at") {
      atMs = Number(body.atMs)
      if (
        !Number.isInteger(atMs) ||
        atMs < Date.now() ||
        atMs > Date.now() + CRON_LOOKAHEAD_MS
      )
        return json({ error: "atMs must be a future time within 4 years" }, 400)
      deleteAfterRun = true
    } else {
      return json({ error: "kind must be cron, every, or at" }, 400)
    }
    const runKind =
      body.runKind === undefined ? "prompt" : parseRunKind(body.runKind)
    if (!runKind)
      return json(
        { error: "runKind must be prompt, script, both, or auto" },
        400,
      )
    // A deferred thread post is minted by `ob-thread post --at` alone.
    const reserved = cronRunKindGuard(null, body)
    if (reserved)
      return json({ error: reserved, code: "run_kind_reserved" }, 400)
    const normalized = normalizeCronRun({
      runKind,
      message: String(body.message ?? ""),
      script:
        body.script == null || body.script === "" ? null : String(body.script),
    })
    if ("error" in normalized) return json({ error: normalized.error }, 400)
    const job: CronJob = {
      id: crypto.randomUUID(),
      userId: user.id,
      name: name.slice(0, 80),
      message: normalized.message,
      kind,
      cronExpr,
      everySeconds,
      atMs,
      enabled: true,
      deleteAfterRun,
      sessionId: null,
      createdAt: Date.now(),
      lastRunAt: null,
      nextRunAt: null,
      runCount: 0,
      lastError: null,
      providerId: null,
      modelId: null,
      personaId: null,
      runKind,
      script: normalized.script,
    }
    const model = cronModelFields(body)
    if ("error" in model) return json({ error: model.error }, 400)
    if (!("omitted" in model)) {
      job.providerId = model.providerId
      job.modelId = model.modelId
    }
    const persona = cronPersonaFields(body, (id) =>
      Boolean(resolvePersona(db, user.id, id)),
    )
    if ("error" in persona) return json({ error: persona.error }, 400)
    if (!("omitted" in persona)) job.personaId = persona.personaId
    job.nextRunAt = nextRunMs(job)
    try {
      const approval = lessonApproval(job)
      if (
        (approval || job.message.startsWith("[teach:autonomous]")) &&
        job.nextRunAt === null
      )
        return json({ error: "Schedule has no next run" }, 400)
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "Invalid lesson" },
        400,
      )
    }
    db.createCronJob(job)
    hub.emit(user.id, { type: "cron.changed" })
    return json(job, 201)
  }

  if (idMatch && !idMatch[2] && req.method === "PATCH") {
    const job = db.cronJobById(decodeURIComponent(idMatch[1] ?? ""), user.id)
    if (!job) return json({ error: "job not found" }, 404)
    const body = await readJson(req)
    // A deferred post stays a one-shot post, and nothing else becomes one.
    const reserved = cronRunKindGuard(job, body)
    if (reserved)
      return json({ error: reserved, code: "run_kind_reserved" }, 400)
    const changes: {
      name?: string
      message?: string
      enabled?: boolean
      nextRunAt?: number | null
      providerId?: string | null
      modelId?: string | null
      personaId?: string | null
      runKind?: CronJob["runKind"]
      script?: string | null
      kind?: CronJob["kind"]
      cronExpr?: string | null
      everySeconds?: number | null
      atMs?: number | null
      deleteAfterRun?: boolean
    } = {}
    let scheduleTouched = false
    if (body.kind !== undefined) {
      const kind = body.kind as CronScheduleKind
      if (kind === "cron") {
        const cronExpr = String(body.cronExpr ?? "").trim()
        try {
          parseCron(cronExpr)
        } catch (error) {
          return json(
            {
              error:
                error instanceof Error
                  ? `invalid cron expression: ${error.message}`
                  : "invalid cron expression",
            },
            400,
          )
        }
        changes.kind = "cron"
        changes.cronExpr = cronExpr
        changes.everySeconds = null
        changes.atMs = null
        changes.deleteAfterRun = false
      } else if (kind === "every") {
        const everySeconds = Number(body.everySeconds)
        if (
          !Number.isInteger(everySeconds) ||
          everySeconds < 60 ||
          everySeconds > 31_536_000
        )
          return json(
            {
              error: "everySeconds must be an integer between 60 and 31536000",
            },
            400,
          )
        changes.kind = "every"
        changes.cronExpr = null
        changes.everySeconds = everySeconds
        changes.atMs = null
        changes.deleteAfterRun = false
      } else if (kind === "at") {
        const atMs = Number(body.atMs)
        if (
          !Number.isInteger(atMs) ||
          atMs < Date.now() ||
          atMs > Date.now() + CRON_LOOKAHEAD_MS
        )
          return json(
            { error: "atMs must be a future time within 4 years" },
            400,
          )
        changes.kind = "at"
        changes.cronExpr = null
        changes.everySeconds = null
        changes.atMs = atMs
        changes.deleteAfterRun = true
      } else {
        return json({ error: "kind must be cron, every, or at" }, 400)
      }
      scheduleTouched = true
    }
    if (body.name !== undefined) {
      const name = String(body.name ?? "").trim()
      if (!name) return json({ error: "name cannot be empty" }, 400)
      changes.name = name.slice(0, 80)
    }
    if (
      body.runKind !== undefined ||
      body.message !== undefined ||
      body.script !== undefined
    ) {
      const runKind =
        body.runKind === undefined ? job.runKind : parseRunKind(body.runKind)
      if (!runKind)
        return json(
          { error: "runKind must be prompt, script, both, or auto" },
          400,
        )
      const message =
        body.message === undefined ? job.message : String(body.message ?? "")
      const script =
        body.script === undefined
          ? job.script
          : body.script == null
            ? null
            : String(body.script)
      const normalized = normalizeCronRun({ runKind, message, script })
      if ("error" in normalized) return json({ error: normalized.error }, 400)
      changes.runKind = runKind
      changes.message = normalized.message
      changes.script = normalized.script
    }
    if (body.enabled !== undefined) {
      changes.enabled = Boolean(body.enabled)
    }
    // The next run follows the merged job: a schedule change (or an enable)
    // recomputes from the new kind/expr/interval, not the pre-PATCH row.
    if (scheduleTouched || body.enabled !== undefined) {
      changes.nextRunAt = nextRunMs({ ...job, ...changes } as CronJob)
    }
    const model = cronModelFields(body)
    if ("error" in model) return json({ error: model.error }, 400)
    if (!("omitted" in model)) {
      changes.providerId = model.providerId
      changes.modelId = model.modelId
    }
    const persona = cronPersonaFields(body, (id) =>
      Boolean(resolvePersona(db, user.id, id)),
    )
    if ("error" in persona) return json({ error: persona.error }, 400)
    if (!("omitted" in persona)) changes.personaId = persona.personaId
    try {
      if (
        !lessonApproval({ ...job, ...changes }) &&
        job.message.startsWith(supervised)
      )
        return json(
          {
            error:
              "Cannot remove approval from a supervised lesson. Create a separate automation.",
          },
          400,
        )
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "Invalid lesson" },
        400,
      )
    }
    const updated = db.updateCronJob(job.id, user.id, changes)
    hub.emit(user.id, { type: "cron.changed" })
    return json(updated)
  }

  if (idMatch && !idMatch[2] && req.method === "DELETE") {
    const jobId = decodeURIComponent(idMatch[1] ?? "")
    const job = db.cronJobById(jobId, user.id)
    if (job && GUARD_JOB_RE.test(job.name)) {
      await cleanupGuardJobReviews(db, user.id, job.id).catch(() => {})
    }
    const removed = db.deleteCronJob(jobId, user.id)
    if (!removed) return json({ error: "job not found" }, 404)
    if (job && GUARD_JOB_RE.test(job.name)) {
      // Last guard gone → the shared thread (and its screen) goes with it.
      void cleanupGuardSharedThread(db, user.id, [job.sessionId ?? ""]).catch(
        () => {},
      )
    }
    hub.emit(user.id, { type: "cron.changed" })
    return json({ ok: true })
  }

  if (idMatch?.[2] === "/run" && req.method === "POST") {
    // Firing a job starts the desktop and prompts a session — well past the
    // connection idle timeout.
    holdOpen?.()
    const job = db.cronJobById(decodeURIComponent(idMatch[1] ?? ""), user.id)
    if (!job) return json({ error: "job not found" }, 404)
    const error = await fireCronJob(db, job, true, hub)
    if (error) return json({ ok: false, error }, 502)
    return json({ ok: true })
  }

  return json({ error: "not found" }, 404)
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function eventsUpgrade(
  req: Request,
  url: URL,
  db: Db,
  server: Bun.Server<SocketData>,
  uiControl: UiControlHub,
): Promise<Response | undefined> {
  if (req.headers.get("origin") !== rpInfoFor(req, url, db).origin) {
    return json({ error: "invalid_origin" }, 403)
  }
  const token = readCookie(req)
  const tokenHash = token ? sha256(token) : ""
  const session = tokenHash ? db.sessionByHash(tokenHash) : null
  if (!session || session.expiresAt <= Date.now())
    return json({ error: "unauthorized" }, 401)
  const user = db.userById(session.userId)
  if (!user) return json({ error: "unauthorized" }, 401)
  if (user.disabled) return json({ error: "account disabled" }, 403)
  if (user.mustChangePassword) {
    return json({ error: "password change required" }, 403)
  }
  if (!uiControl.canAttach(user.id)) {
    return json({ error: "too many event connections" }, 429)
  }
  const tabId = `tab_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`
  const ok = server.upgrade(req, {
    data: {
      kind: "events",
      userId: user.id,
      tabId,
      sessionTokenHash: tokenHash,
      sessionExpiresAt: session.expiresAt,
    },
  })
  return ok ? undefined : new Response("upgrade failed", { status: 400 })
}

/** Best-effort upstream for the event hub; null while the desktop is not running. */
export async function eventTarget(
  db: Db,
  userId: string,
): Promise<Upstream | null> {
  const desktop = db.desktop(userId)
  if (!desktop) return null
  if ((await desktopPhase(userId)) !== "running") return null
  try {
    const base = await endpoint(userId, "opencode", 4096)
    return { base, auth: basic(desktop.opencodePassword).authorization }
  } catch {
    return null
  }
}

async function loginTtyUpgrade(
  req: Request,
  url: URL,
  db: Db,
  server: Bun.Server<SocketData>,
  logins: AccountProviderLogins,
): Promise<Response | undefined> {
  const match = url.pathname.match(
    /^\/api\/providers\/login\/([^/]+)\/(?:tty|browser\/([a-f0-9]{64}))$/,
  )
  if (!match) return json({ error: "not found" }, 404)
  const user = userFrom(req, db)
  if (!user) return json({ error: "unauthorized" }, 401)
  if (
    user.disabled ||
    user.mustChangePassword ||
    teamWriteLocked(db, user.role) ||
    !sameOriginWebSocketAllowed(req, url, instancePublicOrigin(db))
  )
    return json({ error: "forbidden" }, 403)
  const session = logins.find(match[1] ?? "", user.id, sha256(readCookie(req)))
  if (!session) return json({ error: "not found" }, 404)
  if (
    session.accountLogin?.scope === "team" &&
    (user.role !== "admin" || teamMode(db) !== "team")
  )
    return json({ error: "forbidden" }, 403)
  if (match[2]) {
    server.timeout(req, 60)
    return logins.browser(session, match[2], req, (target, onActivity, onClose) =>
      server.upgrade(req, {
        data: {
          kind: "proxy",
          target,
          upstream: null,
          queue: [],
          onActivity,
          onClose,
        },
      }),
    )
  }
  if (session.socket) return json({ error: "login already attached" }, 409)
  const ok = server.upgrade(req, {
    data: {
      kind: "login",
      sessionId: session.id,
      cols: ttySizeOr(url.searchParams.get("cols"), 80),
      rows: ttySizeOr(url.searchParams.get("rows"), 24),
    },
  })
  return ok ? undefined : new Response("upgrade failed", { status: 400 })
}

async function termUpgrade(
  req: Request,
  url: URL,
  db: Db,
  server: Bun.Server<SocketData>,
) {
  const user = userFrom(req, db)
  if (!user) return json({ error: "unauthorized" }, 401)
  if (
    user.disabled || user.mustChangePassword ||
    !sameOriginWebSocketAllowed(req, url, instancePublicOrigin(db))
  ) return json({ error: "forbidden" }, 403)
  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/terminal$/)
  if (!match) return json({ error: "not found" }, 404)
  const project = resolveUserProject(
    db,
    user,
    decodeURIComponent(match[1] ?? ""),
  )
  if (!project) return json({ error: "not found" }, 404)
  const sessionHash = sha256(readCookie(req))
  const desktop = await ensure(user, db)
  const data = projectTerminal(
    db,
    user.id,
    sessionHash,
    desktop.llmToken,
    project,
    ttySizeOr(url.searchParams.get("cols"), 80),
    ttySizeOr(url.searchParams.get("rows"), 24),
  )
  if (req.signal.aborted || !data.current())
    return json({ error: "terminal unavailable" }, 403)
  return server.upgrade(req, { data })
    ? undefined
    : new Response("upgrade failed", { status: 400 })
}

function freshDesktop(userId: string) {
  return {
    userId,
    llmToken: randomToken(),
    opencodePassword: randomToken(),
    vikingKey: randomToken(),
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  }
}

function publicUser(user: User, db: Db) {
  const selection = effectiveSelection(db, user)
  return {
    language: instanceLanguage(db),
    desktopModeV1: desktopModeEnabled(),
    setup: setupMe(db, user),
    model: { providerID: selection.provider, modelID: selection.model },
    id: user.id,
    email: user.email,
    role: user.role,
    mustChangePassword: user.mustChangePassword,
  }
}

// The scheme this request really arrived over (#105): x-forwarded-proto
// counts only from explicitly trusted proxy infrastructure or on the
// configured canonical host — a spoofed header on the internal origin
// must not mint a session there.
function requestProto(req: Request, url: URL, db: Db): string {
  return effectiveProto(
    {
      forwardedProto: req.headers.get("x-forwarded-proto"),
      host: req.headers.get("host"),
      protocol: url.protocol,
    },
    { canonicalOrigin: instancePublicOrigin(db), trustProxy },
  )
}

function insecureOriginBlock(req: Request, url: URL, db: Db): Response | null {
  // With COOKIE_SECURE=1 the browser drops the session cookie on insecure
  // origins — a login there "succeeds" and then every later request 401s.
  // Refuse at login time with the actual cause instead. Browser page
  // loads never get this far on a configured instance: they redirect to
  // the canonical https origin first, and the login screen blocks
  // credential entry pre-submit via /api/auth/config (#105).
  if (cookieSecure && requestProto(req, url, db) !== "https") {
    const canonicalOrigin = instancePublicOrigin(db)
    return json(
      {
        error:
          "insecure origin — this dashboard sets Secure-only session cookies, so sign-in cannot stick; open it over https",
        reason: "insecure_origin",
        ...(canonicalOrigin ? { canonicalOrigin } : {}),
      },
      403,
    )
  }
  return null
}

// WebAuthn relying party for the origin this request really arrived on:
// passkeys bind to the hostname the user is browsing, so the RP id is
// that hostname (a passkey enrolled on one host name cannot answer on
// another — inherent to WebAuthn, surfaced in the Account UI copy).
function rpInfoFor(req: Request, url: URL, db: Db): RpInfo {
  const host = req.headers.get("host") || url.host
  let hostname = url.hostname
  try {
    hostname = new URL(`http://${host}`).hostname || hostname
  } catch {
    // keep url.hostname
  }
  return {
    rpId: hostname,
    origin: `${requestProto(req, url, db)}://${host}`,
  }
}

function makeTwoFactorDeps(db: Db): TwoFactorDeps {
  return {
    sessionCurrent: (req, id) => userFrom(req, db)?.id === id,
    finishLogin: (req, url, user) => sessionResponse(req, url, db, user),
    limited: loginLimited,
    noteFailure: noteLoginFailure,
    rpFor: (req, url) => rpInfoFor(req, url, db),
  }
}

function sessionResponse(req: Request, url: URL, db: Db, user: User) {
  const blocked = insecureOriginBlock(req, url, db)
  if (blocked) return blocked
  db.ensureDesktop(freshDesktop(user.id))
  const setup = user.passwordHash.startsWith("bootstrap:")
  const ttl = setup ? 15 * 60 : 30 * 24 * 60 * 60
  const token = (setup ? "setup-" : "") + randomToken()
  db.createSession({
    id: crypto.randomUUID(),
    userId: user.id,
    tokenHash: sha256(token),
    expiresAt: Date.now() + ttl * 1000,
  })
  if (!setup) void dispatchPluginLifecycle(db, user.id, "user.login")
  return json(publicUser(user, db), 200, {
    "set-cookie": cookie(token, ttl),
  })
}

const desktopProxyTargets = new DesktopProxyTargets({ endpoint })

async function desktopProxy(
  req: Request,
  url: URL,
  server: Bun.Server<SocketData>,
  db: Db,
) {
  const user = userFrom(req, db)
  if (!user) return json({ error: "unauthorized" }, 401)
  if (user.disabled) throw new HttpError(403, "account disabled", "disabled")
  db.touchDesktop(user.id)
  const view = url.pathname.startsWith("/desktop/view")
  const role = view ? "computer" : "opencode"
  const port = view ? 6080 : 7681
  const resolve = () =>
    desktopProxyTargets.get(user.id, role, port, () => ensure(user, db))
  const targetPath = view
    ? url.pathname.replace("/desktop/view", "") || "/"
    : url.pathname
  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    let search = url.search
    let onActivity: (() => boolean) | undefined
    if (view) {
      const thread = url.searchParams.get("token") ?? ""
      const browser = sha256(readCookie(req))
      if (targetPath !== "/websockify" || !/^[\w-]{1,128}$/.test(thread) ||
          url.searchParams.getAll("token").length !== 1)
        return json({ error: "invalid_screen" }, 400)
      // The upstream only needs the regular screen token. Keep the
      // dashboard request binding on this side of the proxy.
      search = "?token=" + thread
      const epoch = url.searchParams.get("epoch")
      if (
        url.searchParams.getAll("epoch").length > 1 ||
        url.searchParams.has("login") ||
        (epoch !== null &&
          (req.headers.has("authorization") ||
            req.headers.get("origin") !== rpInfoFor(req, url, db).origin))
      )
        return json({ error: "invalid_screen" }, 403)
      onActivity = () =>
        (epoch === null ||
          db.dashboardSessionActive(user.id, browser, Date.now())) &&
        chromeViewerAllowed(db, user.id, thread, epoch)
      if (await screenReservedOnUpgrade(db, user.id, thread) || !onActivity())
        return json({ error: "invalid_screen" }, 403)
    }
    const wsBase = (await resolve()).replace(/^http/, "ws")
    const ok = server.upgrade(req, {
      data: {
        kind: "proxy",
        target: `${wsBase}${targetPath}${search}`,
        onActivity,
        upstream: null,
        queue: [],
      },
    })
    return ok ? undefined : new Response("upgrade failed", { status: 400 })
  }
  let base = await resolve()
  let response: Response
  try {
    response = await proxy(req, base, view ? "/desktop/view" : "")
  } catch (error) {
    desktopProxyTargets.invalidate(user.id, role, port)
    if (
      !(
        ["GET", "HEAD"].includes(req.method) &&
        error instanceof Error &&
        PROXY_CONNECT_ERROR.test(error.message)
      )
    )
      throw error
    base = await resolve()
    response = await proxy(req, base, view ? "/desktop/view" : "")
  }
  if (!view) return response
  const headers = new Headers(response.headers)
  headers.set("cache-control", "no-cache")
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
