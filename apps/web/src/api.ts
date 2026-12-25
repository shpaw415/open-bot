import type { PluginManifest } from "../../../packages/plugin-kit/src/manifest"
import type {
  ImageProviderId,
  Model3dProviderId,
  PublicCatalogSpec,
  System1ProviderId,
  VideoProviderId,
  WatchdogProviderId,
} from "./provider-catalog"
import type { VikingEmbedId, VikingEmbedSpec } from "./viking-embed-catalog"
import type { SttProviderId, TtsProviderId, VoiceSpec } from "./voice-catalog"

export type Me = {
  scalingPilot?: boolean
  desktopModeV1?: boolean
  id: string
  email: string
  role: "admin" | "user"
  mustChangePassword?: boolean
  twoFactorEnabled?: boolean
  /** Host-wide UI language (Config > Langue); plugins receive the same value. */
  language: string
  agentStepCap?: number | null
  agentStepCapDefault?: number
  /** First-run setup wizard state; absent on an older control plane. */
  setup?: {
    assistant?: import("../../../packages/ai/src/guide-names").GuideChoice
    required: boolean
    step?: string
    skipped?: string[]
    voiceMode: "laya" | "browser" | "off"
  }
  desktop?: "starting" | "running" | "sleeping"
  model?: {
    providerID: string | null
    modelID: string | null
    thinkingEffort?: string | null
  } | null
}

export function clientId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// HTTP error carrying the parsed JSON body (402 needsPurchase for paid
// plugins, 409 needsConfirm, …) so callers can react to structured fields.
export class ApiHttpError extends Error {
  status: number
  body: Record<string, unknown>
  constructor(
    message: string,
    status: number,
    body: Record<string, unknown> = {},
  ) {
    super(message)
    this.status = status
    this.body = body
  }
}

// Identical GETs issued in the same task share one request: mount
// effects, the shell and a view often ask for the same list in the same
// tick (personas, models, projects…). A read asked for later is always a
// new round trip — a refetch after a write, a retry, a page coming back
// to the foreground must not be answered by a request that started
// before whatever made it necessary.
let turn = 0
let turnOpen = false
function currentTurn(): number {
  if (!turnOpen) {
    turnOpen = true
    setTimeout(() => {
      turnOpen = false
      turn += 1
    }, 0)
  }
  return turn
}

const inflightGets = new Map<
  string,
  { turn: number; promise: Promise<unknown> }
>()

function singleFlight<T>(path: string, start: () => Promise<T>): Promise<T> {
  const at = currentTurn()
  const running = inflightGets.get(path)
  if (running && running.turn === at) return running.promise as Promise<T>
  const promise = start().finally(() => {
    if (inflightGets.get(path)?.promise === promise) inflightGets.delete(path)
  })
  inflightGets.set(path, { turn: at, promise })
  return promise
}

export type PluginDashboardCommands = Pick<NonNullable<PluginManifest["dashboard"]>,
  "commands" | "contributions" | "modals" | "floating"
>

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase()
  const run = () => request<T>(path, init)
  if (method === "GET") return init?.signal ? run() : singleFlight(path, run)
  const result = await run()
  // Notify open editors only after persistence. Never publish the body or key.
  if (typeof window !== "undefined" && /^\/api\/(keys|image|video|model3d|system1|voice|watchdog\/config|viking|admin\/team(?:\/(?:keys|import))?)$/.test(path)) {
    window.dispatchEvent(new CustomEvent("ob-inventory-change", { detail: path }))
  }
  return result
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  })
  const body = (await response.json().catch(() => ({}))) as T & {
    error?: string
    reason?: string
  }
  if (!response.ok) {
    // Session 401s carry a machine reason — make the message actionable
    // instead of a bare "unauthorized" on every surface.
    const hint =
      response.status === 401 && body.reason === "no_cookie"
        ? " — session cookie not sent (insecure origin or blocked cookies); sign in again"
        : response.status === 401 &&
            (body.reason === "expired_session" ||
              body.reason === "invalid_session")
          ? " — sign in again"
          : ""
    throw new ApiHttpError(
      (body.error ?? response.statusText) + hint,
      response.status,
      body,
    )
  }
  return body
}

/**
 * Single-flight GET for callers that read the status themselves: it
 * rejects with `HTTP <status>` on a non-OK answer instead of parsing an
 * error body (a failed poll means "unavailable right now", never an empty
 * list).
 */
export function getJson<T>(path: string): Promise<T> {
  return singleFlight(path, async () => {
    const response = await fetch(path)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return (await response.json()) as T
  })
}

export function isTeamLockedError(caught: unknown): boolean {
  return caught instanceof ApiHttpError && caught.body.error === "team_locked"
}

export type TeamMode = "personal" | "team"

export type TeamInfo = {
  mode: TeamMode
  lockModelPicker: boolean
  lockWatchdog: boolean
}

export type QuotaState = {
  limitTokens: number | null
  used: number
  over: boolean
  behavior: "block" | "warn"
}

export type TeamProviderOverlay = {
  // Chat providers are the desktop's live opencode ids, not a static
  // catalog — that one stays a plain string by design.
  chat?: { provider?: string | null; model?: string | null }
  viking?: {
    embedProvider?: VikingEmbedId | null
    embedAccountId?: string | null
    baseURL?: string | null
    apiKey?: string | null
    embedModel?: string | null
    embedDimension?: string | null
    vlmSource?: "custom" | "opencode" | null
    vlmProvider?: string | null
    vlmModel?: string | null
  }
  image?: {
    provider?: ImageProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
  }
  video?: {
    provider?: VideoProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
  }
  model3d?: {
    provider?: Model3dProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
  }
  system1?: {
    provider?: System1ProviderId | null
    endpoint?: string | null
    apiKey?: string | null
    gatewayToken?: string | null
    model?: string | null
    accountId?: string | null
    gatewayId?: string | null
    slug?: string | null
  }
  voice?: {
    sttProvider?: SttProviderId | null
    sttAccountId?: string | null
    sttApiKey?: string | null
    sttModel?: string | null
    ttsProvider?: TtsProviderId | null
    ttsAccountId?: string | null
    ttsApiKey?: string | null
    ttsModel?: string | null
  }
  watchdog?: {
    provider?: WatchdogProviderId | null
    accountId?: string | null
    apiKey?: string | null
    model?: string | null
    baseUrl?: string | null
  }
}

export type SharedVikingDeployment = "managed" | "external"
export type SharedVikingAuthMode = "trusted" | "api_key"
export type CompanyWritePolicy = "admin" | "all"
export type VikingProjectRole = "viewer" | "editor" | "admin"
export type VikingProjectVisibility = "restricted" | "company"

export type SharedVikingConfig = {
  enabled: boolean
  deployment: SharedVikingDeployment
  externalUrl: string | null
  externalAuthMode: SharedVikingAuthMode
  externalRootKey: string | null
  companyWritePolicy: CompanyWritePolicy
  autoRecallProjects: boolean
  memoryMb: number | null
  cpuCores: number | null
}

export type TeamAdminConfig = {
  mode: TeamMode
  lockModelPicker: boolean
  lockWatchdog: boolean
  quotaDefaultTokens: number | null
  quotaBehavior: "block" | "warn"
  sharedViking?: SharedVikingConfig
  providers: TeamProviderOverlay
}

export type TeamConfigPatch = {
  mode?: TeamMode
  lockModelPicker?: boolean
  lockWatchdog?: boolean
  quotaDefaultTokens?: number | null
  quotaBehavior?: "block" | "warn"
  sharedViking?: Partial<SharedVikingConfig>
  providers?: TeamProviderOverlay
}

export type AdminVikingProjectMember = {
  userId: string
  email: string
  userRole: string
  disabled: boolean
  role: VikingProjectRole
  addedBy: string | null
  addedAt: number
}

export type AdminVikingProject = {
  id: string
  slug: string
  name: string
  description: string
  visibility: VikingProjectVisibility
  accountId: string
  uri: string
  desktopPath?: string
  createdBy: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  members: AdminVikingProjectMember[]
}

export type AdminVikingProjectsBody = {
  active: boolean
  deployment: SharedVikingDeployment
  running: boolean | null
  projects: AdminVikingProject[]
}

export type UserVikingProject = {
  id: string
  slug: string
  name: string
  description: string
  visibility: VikingProjectVisibility
  role: VikingProjectRole
  canWrite: boolean
  canDelete: boolean
  canAdmin: boolean
  archived: boolean
  uri: string
}

export type UserVikingProjectsBody = {
  shared: boolean
  deployment: SharedVikingDeployment | null
  companyWrite: boolean
  projects: UserVikingProject[]
}

export type TeamCatalogField = {
  id: string
  label: string
  placeholder: string
  required: boolean
  secret?: boolean
}

export type TeamCatalogEntry = {
  id: string
  label: string
  description: string
  chatProvider: boolean
  fields: TeamCatalogField[]
  usedBy: string[]
}

export type TeamKeyState = { slug: string; hasKey: boolean }

export type TeamSecretMarkers = Record<
  string,
  {
    hasKey: boolean
    hasGatewayToken?: boolean
    fields?: Record<string, boolean>
  }
>

export type TeamQuotaUser = {
  userId: string
  email: string
  weeklyTokens: number | null
  used: number
  limitTokens: number | null
  memoryMb: number | null
  diskGb: number | null
  cpuCores: number | null
}

export type VikingIndexEmbedding = {
  model: string
  dimension: number
  provider: string
}

export type VikingEmbeddingMismatch = {
  kind: "dimension" | "model"
  existing: VikingIndexEmbedding
  expected: VikingIndexEmbedding
}

export type VikingRebuildPhase =
  | "idle"
  | "stopping"
  | "starting"
  | "reindexing"
  | "cleaning"
  | "done"
  | "error"

export type VikingRebuildStatus = {
  rebuilding: boolean
  phase: VikingRebuildPhase
  accountsTotal: number
  accountsDone: number
  scanned: number
  rebuilt: number
  failed: number
  warnings: string[]
  backupKept: boolean
  lastError: string | null
  startedAt: number | null
  finishedAt: number | null
}

export type SharedVikingStatus = {
  enabled: boolean
  active: boolean
  deployment: SharedVikingDeployment
  applying: boolean
  phase: "idle" | "syncing" | "restarting"
  running: boolean | null
  lastError: string | null
  lastErrorCode: string | null
  updatedAt: number | null
  indexEmbedding?: VikingIndexEmbedding | null
  embeddingMismatch?: VikingEmbeddingMismatch | null
  rebuild?: VikingRebuildStatus
}

export type TeamAdminBody = {
  config: TeamAdminConfig
  secrets: TeamSecretMarkers
  catalog: TeamCatalogEntry[]
  voiceProviders: VoiceSpec[]
  providerCatalogs: Record<string, PublicCatalogSpec[]>
  vikingEmbedProviders?: VikingEmbedSpec[]
  vikingVlmProviders?: string[]
  keys: TeamKeyState[]
  opencodeAuth?: TeamOpencodeAuthState
  openaiOauth?: TeamOpenAiOauthState
  sharedVikingStatus?: SharedVikingStatus
}

export type TeamOpencodeAuthState = {
  hasAuth: boolean
  providers: string[]
  capturedAt: number | null
}

export type TeamOpenAiOauthState = {
  connected: boolean
  accountId: string | null
  expiresAt: number | null
  capturedAt: number | null
}

export type TeamQuotasBody = {
  default: number | null
  behavior: "block" | "warn"
  hostCores: number | null
  users: TeamQuotaUser[]
}

export type SubscriptionProviderId =
  | "openai"
  | "codex"
  | "claude-code"
  | "antigravity"

export type SubscriptionWindowId = "five_hour" | "weekly"

export type SubscriptionWindow = {
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  windowMinutes?: number | null
  status?: "allowed" | "warning" | "rejected" | null
}

export type SubscriptionUsageSnapshot = {
  provider: SubscriptionProviderId
  label: string
  scope: "personal" | "team"
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  planType?: string | null
  observedAt: number
  source: "passive" | "poll"
  stale?: boolean
  error?: string | null
  accountId?: string | null
  accountRevision?: string | null
  accountLabel?: string | null
}

export type SubscriptionUsageResponse = {
  items: SubscriptionUsageSnapshot[]
  thresholdPercent: number
  refreshedAt: number
}

export type ProviderAccountStatus =
  | "ok"
  | "warning"
  | "critical"
  | "exhausted"
  | "reauth_required"
  | "rate_limited"
  | "error"
  | "unknown"

export type ProviderAccountSummary = {
  accountId: string
  label: string
  provider: SubscriptionProviderId
  scope: "personal" | "team"
  active: boolean
  planType: string | null
  accountHint: string | null
  weeklyRemainingPct: number | null
  shortWindowRemainingPct: number | null
  resetAt: number | null
  weeklyResetAt: number | null
  shortWindowResetAt: number | null
  status: ProviderAccountStatus
  fiveHour: SubscriptionWindow | null
  weekly: SubscriptionWindow | null
  observedAt: number | null
  stale: boolean
  lastErrorCode: string | null
  createdAt: number
  lastUsedAt: number | null
}

export type ProviderAccountsResponse = {
  accounts: ProviderAccountSummary[]
  pendingSwitches: Record<string, string>
  thresholdPercent: number
  refreshedAt: number
}

export type AccountSwitchResult = {
  status: "completed" | "pending_drain" | "queued_for_boot"
  account: ProviderAccountSummary
  pendingSwitchAccountId?: string
  note?: string
}

export function fetchQuota(): Promise<QuotaState> {
  return api<QuotaState>("/api/quota")
}

export function fetchSubscriptionUsage(signal?: AbortSignal): Promise<SubscriptionUsageResponse> {
  return api<SubscriptionUsageResponse>("/api/subscription-usage", { signal })
}

export function refreshSubscriptionUsage(signal?: AbortSignal): Promise<SubscriptionUsageResponse> {
  return api<SubscriptionUsageResponse>("/api/subscription-usage/refresh", {
    method: "POST",
    signal,
  })
}

export function fetchProviderAccounts(
  provider?: SubscriptionProviderId,
): Promise<ProviderAccountsResponse> {
  const qs = provider ? `?provider=${encodeURIComponent(provider)}` : ""
  return api<ProviderAccountsResponse>(`/api/providers/accounts${qs}`)
}

export function refreshProviderAccounts(opts?: {
  provider?: SubscriptionProviderId
  accountId?: string
}): Promise<ProviderAccountsResponse> {
  return api<ProviderAccountsResponse>("/api/providers/accounts/refresh", {
    method: "POST",
    body: JSON.stringify(opts ?? {}),
  })
}

export function startProviderAccountLogin(input: {
  provider: SubscriptionProviderId
  scope?: "personal" | "team"
  label?: string
  replaceAccountId?: string
  activateOnSuccess?: boolean
  method?: string
}): Promise<{ id: string }> {
  return api<{ id: string }>("/api/providers/accounts/login", {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export function activateProviderAccount(
  accountId: string,
  opts?: { force?: boolean; approvalToken?: string },
): Promise<AccountSwitchResult> {
  const headers: Record<string, string> = {}
  if (opts?.approvalToken !== undefined) {
    headers["x-ob-account-switch-approval"] = opts.approvalToken
  }
  return api<AccountSwitchResult>(
    `/api/providers/accounts/${encodeURIComponent(accountId)}/activate`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ ...(opts?.force ? { force: true } : {}) }),
    },
  )
}

export function renameProviderAccount(
  accountId: string,
  label: string,
): Promise<{ account: ProviderAccountSummary }> {
  return api<{ account: ProviderAccountSummary }>(
    `/api/providers/accounts/${encodeURIComponent(accountId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ label }),
    },
  )
}

export function deleteProviderAccount(
  accountId: string,
): Promise<{ deleted: true; wasActive: boolean }> {
  return api<{ deleted: true; wasActive: boolean }>(
    `/api/providers/accounts/${encodeURIComponent(accountId)}`,
    {
      method: "DELETE",
    },
  )
}

export function mintAccountSwitchApproval(input: {
  pluginId: string
  installId: string
  revision: string
  provider: SubscriptionProviderId
  accountId: string
}): Promise<{ token: string; expiresAt: number }> {
  return api<{ token: string; expiresAt: number }>(
    "/api/providers/accounts/approval",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  )
}

export function releaseAccountSwitchApproval(token: string): Promise<{ ok: true }> {
  return api<{ ok: true }>("/api/providers/accounts/approval", {
    method: "POST",
    body: JSON.stringify({ op: "release", token }),
  })
}

export function fetchTeamAdmin(): Promise<TeamAdminBody> {
  return api<TeamAdminBody>("/api/admin/team")
}

export function saveTeamAdminConfig(patch: TeamConfigPatch): Promise<{
  config: TeamAdminConfig
  secrets: TeamSecretMarkers
  applying?: boolean
  sharedVikingApplying?: boolean
  sharedVikingError?: string
  sharedVikingErrorCode?: string
  sharedVikingStatus?: SharedVikingStatus
}> {
  return api<{
    config: TeamAdminConfig
    secrets: TeamSecretMarkers
    applying?: boolean
    sharedVikingApplying?: boolean
    sharedVikingError?: string
    sharedVikingErrorCode?: string
    sharedVikingStatus?: SharedVikingStatus
  }>("/api/admin/team", {
    method: "PUT",
    body: JSON.stringify(patch),
  })
}

export function saveTeamAdminKey(payload: Record<string, string>): Promise<{
  keys: TeamKeyState[]
  applying?: boolean
  sharedVikingStatus?: SharedVikingStatus
}> {
  return api<{
    keys: TeamKeyState[]
    applying?: boolean
    sharedVikingStatus?: SharedVikingStatus
  }>("/api/admin/team/keys", {
    method: "PUT",
    body: JSON.stringify(payload),
  })
}

export function importTeamAdmin(): Promise<{
  providerAuthImported?: boolean
  config: TeamAdminConfig
  secrets: TeamSecretMarkers
  keys: TeamKeyState[]
  opencodeAuth?: TeamOpencodeAuthState
  openaiOauth?: TeamOpenAiOauthState
  sharedVikingStatus?: SharedVikingStatus
  applying?: boolean
}> {
  return api<{
    config: TeamAdminConfig
    secrets: TeamSecretMarkers
    keys: TeamKeyState[]
    opencodeAuth?: TeamOpencodeAuthState
    openaiOauth?: TeamOpenAiOauthState
    sharedVikingStatus?: SharedVikingStatus
    applying?: boolean
  }>("/api/admin/team/import", { method: "POST" })
}

export function fetchTeamQuotas(): Promise<TeamQuotasBody> {
  return api<TeamQuotasBody>("/api/admin/team/quotas")
}

export function syncTeamOpencodeAuth(): Promise<{
  opencodeAuth: TeamOpencodeAuthState & { applied: number; failed: number }
  openaiOauth?: TeamOpenAiOauthState
}> {
  return api<{
    opencodeAuth: TeamOpencodeAuthState & { applied: number; failed: number }
    openaiOauth?: TeamOpenAiOauthState
  }>("/api/admin/team/opencode-auth/sync", { method: "POST" })
}

export function disconnectTeamOpenAiOauth(): Promise<{
  openaiOauth: TeamOpenAiOauthState
  applied: number
  failed: number
}> {
  return api<{
    openaiOauth: TeamOpenAiOauthState
    applied: number
    failed: number
  }>("/api/admin/team/openai-oauth", { method: "DELETE" })
}

export function saveTeamUserQuota(
  userId: string,
  weeklyTokens: number | null,
  limits?: {
    memoryMb?: number | null
    diskGb?: number | null
    cpuCores?: number | null
  },
): Promise<{
  ok: boolean
  weeklyTokens: number | null
  memoryMb: number | null
  diskGb: number | null
  cpuCores: number | null
  memoryApplied: boolean | null
  cpuApplied: boolean | null
}> {
  return api("/api/admin/team/quota", {
    method: "PUT",
    body: JSON.stringify({ userId, weeklyTokens, ...limits }),
  })
}

export function fetchAdminVikingProjects(): Promise<AdminVikingProjectsBody> {
  return api<AdminVikingProjectsBody>("/api/admin/team/viking/projects")
}

export function createAdminVikingProject(body: {
  slug: string
  name: string
  description?: string
  visibility?: VikingProjectVisibility
}): Promise<{ project: AdminVikingProject; upstreamProvisioned: boolean }> {
  return api("/api/admin/team/viking/projects", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

export function updateAdminVikingProject(
  id: string,
  body: {
    name?: string
    description?: string
    visibility?: VikingProjectVisibility
    archived?: boolean
  },
): Promise<{ project: AdminVikingProject }> {
  return api(`/api/admin/team/viking/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  })
}

export function deleteAdminVikingProject(
  id: string,
): Promise<{ ok: boolean; upstreamDeleted: boolean }> {
  return api(`/api/admin/team/viking/projects/${encodeURIComponent(id)}`, {
    method: "DELETE",
  })
}

export function setAdminVikingProjectMember(
  projectId: string,
  userId: string,
  role: VikingProjectRole,
): Promise<{ project: AdminVikingProject }> {
  return api(
    `/api/admin/team/viking/projects/${encodeURIComponent(projectId)}/members`,
    {
      method: "PUT",
      body: JSON.stringify({ userId, role }),
    },
  )
}

export function removeAdminVikingProjectMember(
  projectId: string,
  userId: string,
): Promise<{ ok: boolean }> {
  return api(
    `/api/admin/team/viking/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  )
}

export function testAdminSharedViking(body: {
  url?: string
  authMode?: SharedVikingAuthMode
  rootKey?: string
}): Promise<{
  ok: boolean
  health: boolean
  adminOk: boolean
  accounts: number | null
  error?: string
}> {
  return api("/api/admin/team/viking/test", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

export function fetchAdminSharedVikingStatus(): Promise<SharedVikingStatus> {
  return api<SharedVikingStatus>("/api/admin/team/viking/status")
}

export function restartAdminSharedViking(): Promise<{
  ok: boolean
  running: boolean
  applying?: boolean
  status?: SharedVikingStatus
}> {
  return api("/api/admin/team/viking/restart", { method: "POST" })
}

export function rebuildAdminSharedViking(): Promise<{
  ok: boolean
  rebuilding: boolean
  rebuild: VikingRebuildStatus
  status?: SharedVikingStatus
}> {
  return api("/api/admin/team/viking/rebuild", { method: "POST" })
}

export function fetchDesktopVikingRebuildStatus(): Promise<{
  status: VikingRebuildStatus
  sharedViking?: boolean
  indexEmbedding?: VikingIndexEmbedding | null
  embeddingMismatch?: VikingEmbeddingMismatch | null
}> {
  return api("/api/viking/rebuild")
}

export function rebuildDesktopVikingIndex(): Promise<{
  ok: boolean
  rebuilding: boolean
  status: VikingRebuildStatus
  indexEmbedding?: VikingIndexEmbedding | null
  embeddingMismatch?: VikingEmbeddingMismatch | null
}> {
  return api("/api/viking/rebuild", { method: "POST" })
}

export function importAdminUserViking(body: {
  userId: string
  includeSkills?: boolean
  includeResources?: boolean
  targetProjectSlug?: string | null
}): Promise<{
  userId: string
  skillsImported: string[]
  skillsSkipped: string[]
  resourcesImported: string[]
  resourcesFailed: string[]
}> {
  return api("/api/admin/team/viking/import-user", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

export function fetchUserVikingProjects(): Promise<UserVikingProjectsBody> {
  return api<UserVikingProjectsBody>("/api/viking/projects")
}

export type ThreadProjectKind = "team" | "local"

export type ThreadVikingProjectBinding = {
  sessionId: string
  project: {
    id: string
    slug: string
    name: string
    archived: boolean
    kind?: ThreadProjectKind
    path?: string
  }
}

export function fetchUserThreadVikingProjects(): Promise<{
  shared: boolean
  threads: ThreadVikingProjectBinding[]
}> {
  return api("/api/viking/thread-projects")
}

export function fetchThreadVikingProject(sessionId: string): Promise<{
  shared: boolean
  project: {
    id: string
    slug: string
    name: string
    kind?: ThreadProjectKind
    path?: string
    archived?: boolean
    role: VikingProjectRole | null
    canWrite: boolean
    uri: string | null
  } | null
  /** The project is the thread's folder's, not its own binding. */
  inherited?: boolean
  folder?: {
    id: string
    name: string
    project: {
      slug: string
      name: string
      kind?: ThreadProjectKind
      path?: string
      role: VikingProjectRole | null
      canWrite: boolean
      archived: boolean
    }
  } | null
}> {
  return api(`/api/threads/${encodeURIComponent(sessionId)}/viking-project`)
}

export function setThreadVikingProject(
  sessionId: string,
  project: string | null,
): Promise<{
  ok: boolean
  project: {
    id: string
    slug: string
    name: string
    kind?: ThreadProjectKind
    path?: string
    archived?: boolean
    role: VikingProjectRole | null
    canWrite: boolean
    uri: string | null
  } | null
}> {
  return api(`/api/threads/${encodeURIComponent(sessionId)}/viking-project`, {
    method: "PUT",
    body: JSON.stringify({ project }),
  })
}

export type DesktopStatus = {
  provisioning?: {
    stage: "queued" | "provisioning" | "prepared"
    validForMs: number
  }
  phase: "starting" | "running" | "sleeping"
  error?: string
}

let waking: Promise<void> | undefined

/** Explicit actions only. Share the boot, never the operation that follows it. */
export function ensureDesktopReady(): Promise<void> {
  waking ??= (async () => {
    const status = await api<DesktopStatus>("/api/desktop", {
      signal: AbortSignal.timeout(15_000),
    })
    if (status.phase === "running") return
    if (status.phase === "sleeping") {
      await api("/api/desktop/start", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
      })
    }
    await waitForDesktop()
  })().finally(() => {
    waking = undefined
  })
  return waking
}

export async function waitForDesktop(timeoutMs = 330_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const status = await api<DesktopStatus>("/api/desktop", {
      signal: AbortSignal.timeout(15_000),
    })
    if (status.error) throw new Error(status.error)
    if (status.phase === "running") return
    if (Date.now() > deadline)
      throw new Error("desktop did not start in time, try again")
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}
